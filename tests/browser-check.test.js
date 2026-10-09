"use strict";

// Tests the browser harness's dump parsing. Running the browser itself is
// environment dependent, so these cover the logic that decides pass or fail: if
// the parsing were wrong, the harness would report success on a broken page.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const HARNESS = path.join(__dirname, "..", "scripts", "browser-check.js");
const { attribute, browserArgs, countClass, hasDocument, hasHidden, textOf, titleOf, findBrowser } = require(HARNESS);

// Mirrors how Chrome serialises the real page: custom properties written through
// the CSSOM show up in the dump, and the probe reports through data attributes.
const DUMP = [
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
  '<div id="csp-probe" data-violations="[]" data-errors="[]" data-axis-display="grid"',
  ' data-axis-columns="78.6px 78.6px" data-sheet-count="1">PROBE_OK</div>',
  "</body></html>",
].join("\n");

test("countClass counts exact class attributes", () => {
  assert.equal(countClass(DUMP, "task-row"), 2);
  assert.equal(countClass(DUMP, "chart-head"), 1);
  assert.equal(countClass(DUMP, "chart"), 1);
  assert.equal(countClass(DUMP, "missing"), 0);

  // A bar carrying extra classes must not be counted as a bare "bar": the row
  // count would silently drift if this matched substrings.
  assert.equal(countClass(DUMP, "bar"), 0);
  assert.equal(countClass(DUMP, "bar critical"), 1);
});

test("titleOf reads the document title", () => {
  assert.equal(titleOf(DUMP), "Branch Inventory System — Delivery Timeline");
  assert.equal(titleOf("<html><head></head></html>"), null);
});

test("textOf reads an element's text and tolerates attributes", () => {
  assert.equal(textOf(DUMP, "durationValue"), "6–10 months");
  assert.equal(textOf(DUMP, "aiDifficulty"), "complex");
  assert.equal(textOf(DUMP, "missing"), null);
});

test("hasHidden distinguishes the hidden attribute from a similar one", () => {
  assert.equal(hasHidden(DUMP, "estimateOutput"), false);
  assert.equal(hasHidden('<div id="estimateOutput" hidden="">x</div>', "estimateOutput"), true);
  assert.equal(hasHidden('<div id="estimateOutput" hidden>x</div>', "estimateOutput"), true);
  assert.equal(hasHidden('<div id="estimateOutput" data-hidden="1">x</div>', "estimateOutput"), false);
  assert.equal(hasHidden('<div id="estimateOutput" aria-hidden="true">x</div>', "estimateOutput"), false);
});

test("attribute reads the probe report", () => {
  assert.equal(attribute(DUMP, "violations"), "[]");
  assert.equal(attribute(DUMP, "errors"), "[]");
  assert.equal(attribute(DUMP, "axis-display"), "grid");
  assert.equal(attribute(DUMP, "axis-columns"), "78.6px 78.6px");
  assert.equal(attribute(DUMP, "sheet-count"), "1");
  assert.equal(attribute(DUMP, "missing"), null);
});

test("attribute decodes the HTML entities Chrome escapes", () => {
  const dump = '<div id="csp-probe" data-errors="[&quot;boom&quot;,&amp;more]"></div>';
  assert.equal(attribute(dump, "errors"), '["boom",&more]');
});

test("attribute still works when the probe id is not the first attribute", () => {
  const dump = '<div data-sheet-count="2" id="csp-probe"></div>';
  assert.equal(attribute(dump, "sheet-count"), "2");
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

test("hasDocument accepts a complete dump and rejects a truncated one", () => {
  assert.equal(hasDocument("<!DOCTYPE html><html><body>x</body></html>"), true);
  assert.equal(hasDocument("<!DOCTYPE html><html><body>x</body></html>\n"), true);
  assert.equal(hasDocument("<!DOCTYPE html><html><body>x"), false);
  assert.equal(hasDocument(""), false);
  assert.equal(hasDocument(null), false);
  assert.equal(hasDocument("not a document"), false);
});

test("the browser args switch off the services that stop --dump-dom exiting", () => {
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
