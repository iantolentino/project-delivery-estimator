"use strict";

// Tests the browser harness's parsing and report-selection logic. Running a
// browser is environment dependent, so these cover the code that decides pass or
// fail: if it were wrong, the harness would report success on a broken page.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const HARNESS = path.join(__dirname, "..", "scripts", "browser-check.js");
const { browserArgs, countClass, findBrowser, hasHidden, loadPage, pickReport, startServer, textOf, titleOf } = require(HARNESS);

// Mirrors how Chrome serialises the real page: custom properties written through
// the CSSOM appear in the markup the page reports back.
const REPORT_HTML = [
  "<!DOCTYPE html><html lang=\"en\"><head>",
  "<title>Branch Inventory System — Delivery Timeline</title>",
  '<link rel="stylesheet" href="styles.css"></head><body>',
  '<div id="estimateOutput">',
  '<span id="durationValue">6–10 months</span>',
  '<span id="aiDifficulty">complex</span>',
  '<div class="chart">',
  '<div class="chart-head"><span>Workstream</span><div class="axis" style="--weeks: 32;"></div></div>',
  '<div class="task-row"><div class="task-info"></div>',
  '<div class="track" aria-label="Requirements: Month 1">',
  '<span class="bar critical" style="--start: 0%; --span: 12.5%;"></span></div></div>',
  '<div class="task-row"><div class="task-info"></div></div>',
  "</div>",
  "</body></html>",
].join("\n");

test("countClass counts exact class attributes", () => {
  assert.equal(countClass(REPORT_HTML, "task-row"), 2);
  assert.equal(countClass(REPORT_HTML, "chart-head"), 1);
  assert.equal(countClass(REPORT_HTML, "chart"), 1);
  assert.equal(countClass(REPORT_HTML, "missing"), 0);

  // A bar carrying extra classes must not be counted as a bare "bar": the row
  // count would silently drift if this matched substrings.
  assert.equal(countClass(REPORT_HTML, "bar"), 0);
  assert.equal(countClass(REPORT_HTML, "bar critical"), 1);
});

test("titleOf reads the document title", () => {
  assert.equal(titleOf(REPORT_HTML), "Branch Inventory System — Delivery Timeline");
  assert.equal(titleOf("<html><head></head></html>"), null);
});

test("textOf reads an element's text and tolerates attributes", () => {
  assert.equal(textOf(REPORT_HTML, "durationValue"), "6–10 months");
  assert.equal(textOf(REPORT_HTML, "aiDifficulty"), "complex");
  assert.equal(textOf(REPORT_HTML, "missing"), null);
});

test("hasHidden distinguishes the hidden attribute from a similar one", () => {
  assert.equal(hasHidden(REPORT_HTML, "estimateOutput"), false);
  assert.equal(hasHidden('<div id="estimateOutput" hidden="">x</div>', "estimateOutput"), true);
  assert.equal(hasHidden('<div id="estimateOutput" hidden>x</div>', "estimateOutput"), true);
  assert.equal(hasHidden('<div id="estimateOutput" data-hidden="1">x</div>', "estimateOutput"), false);
  assert.equal(hasHidden('<div id="estimateOutput" aria-hidden="true">x</div>', "estimateOutput"), false);
});

test("pickReport prefers the report taken latest in the page's life", () => {
  const domReady = { source: "DOMContentLoaded" };
  const loaded = { source: "load" };
  const timer = { source: "timer" };
  const already = { source: "already-complete" };

  assert.equal(pickReport([domReady]), domReady);
  assert.equal(pickReport([domReady, loaded]), loaded);
  assert.equal(pickReport([loaded, domReady]), loaded);
  assert.equal(pickReport([timer, domReady, loaded]), loaded);
  assert.equal(pickReport([domReady, timer]), timer);
  assert.equal(pickReport([already, domReady]), domReady);
  assert.equal(pickReport([]), null);

  // An unparseable report is still a report: it must not be dropped, or the
  // failure would look like the page never loaded.
  const unparseable = { source: "unparseable", parseError: "{" };
  assert.equal(pickReport([unparseable]), unparseable);
});

test("the harness marker it injects the probe before still exists in index.html", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8").replace(/^\uFEFF/, "");
  assert.ok(
    html.includes('<link rel="stylesheet" href="styles.css">'),
    "browser-check.js injects its probe before this exact tag; update both together",
  );
  assert.ok(html.includes("<script src=\"app.js\" defer></script>"), "the harness assumes app.js is deferred");
});

test("findBrowser resolves without throwing", () => {
  const browser = findBrowser();
  assert.ok(browser === null || typeof browser === "string");
  if (typeof browser === "string") assert.ok(fs.existsSync(browser), `${browser} should exist`);
});

test("the browser args switch off the background services that stall a headless run", () => {
  const args = browserArgs("/tmp/profile");
  for (const flag of [
    "--headless=new",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-component-update",
    "--password-store=basic",
    "--use-mock-keychain",
  ]) {
    assert.ok(args.includes(flag), `the args should include ${flag}`);
  }
  assert.ok(args.includes("--user-data-dir=/tmp/profile"), "the throwaway profile must be used");
  assert.ok(
    args.some((arg) => arg.startsWith("--disable-features=") && arg.includes("OptimizationGuideModelDownloading")),
    "the optimization guide downloads a model, which keeps the browser busy",
  );
});

test("the server injects the probe before the stylesheet and sends the deployed CSP", async () => {
  const { server, port } = await startServer();
  try {
    const origin = `http://127.0.0.1:${port}`;
    const response = await fetch(`${origin}/`);
    const html = await response.text();
    const marker = '<link rel="stylesheet" href="styles.css">';

    assert.ok(html.includes("/_probe.js"), "the probe script must be injected");
    assert.ok(html.includes(marker), "the stylesheet link must survive injection");
    assert.ok(html.indexOf("/_probe.js") < html.indexOf(marker), "the probe must be in place before the stylesheet");

    const vercel = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "vercel.json"), "utf8"));
    const csp = vercel.headers.flatMap((entry) => entry.headers).find((header) => header.key === "Content-Security-Policy");
    assert.equal(response.headers.get("content-security-policy"), csp.value, "the harness must serve the deployed CSP");

    const probe = await fetch(`${origin}/_probe.js`).then((r) => r.text());
    assert.ok(probe.includes("/_report"), "the probe must report back to the harness");
    assert.ok(probe.includes("securitypolicyviolation"), "the probe must watch for CSP violations");
  } finally {
    server.close();
  }
});

test("loadPage delivers a page's report to the harness", async () => {
  const { server, port } = await startServer();
  try {
    // Node stands in for the browser: it fetches the page and POSTs a report
    // exactly as the injected probe does. This exercises the whole path that
    // decides pass or fail, which a real browser run cannot do in every
    // environment.
    const script = [
      "const url = process.argv[1];",
      "fetch(url)",
      "  .then((response) => response.text())",
      "  .then((html) => fetch(new URL('/_report', url), {",
      "    method: 'POST',",
      "    body: JSON.stringify({ source: 'load', readyState: 'complete', violations: [], errors: [],",
      "      axisDisplay: 'grid', axisColumns: '78.6px', sheetCount: 1, resources: [url], html }),",
      "  }))",
      "  .catch((error) => { console.error(error); process.exit(1); });",
    ].join("\n");

    const outcome = await loadPage(process.execPath, ["-e", script], `http://127.0.0.1:${port}/`);

    assert.ok(outcome.best, `a report should have arrived (stderr: ${outcome.stderr})`);
    assert.equal(outcome.best.source, "load");
    assert.equal(outcome.best.axisDisplay, "grid");
    assert.equal(outcome.best.axisColumns, "78.6px");
    assert.equal(outcome.reports.length, 1, "one post must produce exactly one report");
    // The static title, since this stand-in fetches the markup without running
    // app.js, which is what retitles the page to include the project name.
    assert.equal(titleOf(outcome.best.html), "System Delivery Timeline");
    assert.ok(outcome.best.html.includes('id="chart"'), "the report must carry the real page");
  } finally {
    server.close();
  }
});
