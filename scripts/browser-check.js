#!/usr/bin/env node
"use strict";

// End-to-end browser check. Serves the project with the exact headers from
// vercel.json, loads it in headless Chrome/Edge, and asserts that:
//
//   1. the page boots and renders the Gantt chart;
//   2. the Content-Security-Policy produces no violation;
//   3. the external stylesheet is actually applied (proving `style-src 'self'`
//      did not block it).
//
// Point 3 matters because a blocked stylesheet is invisible to a DOM assertion:
// the markup would still be correct while the page rendered unstyled.
//
// The page reports itself by POSTing to /_report instead of being read through
// `--dump-dom`. That flag never reached its dump condition on GitHub's runners
// (it produced no output at all, with or without a virtual time budget), and
// depending on a browser's own exit is fragile anyway. Reporting back also
// distinguishes "the page never loaded" from "the browser never exited", which
// `--dump-dom` cannot.
//
// Usage:  node scripts/browser-check.js [--screenshots] [--require-browser]
// Skips with exit code 0 when no Chromium browser is found, unless
// --require-browser is given (used in CI, where Chrome is preinstalled).

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/^\uFEFF/, "");

const Estimate = require(path.join(ROOT, "lib/estimate.js"));

const ARGS = new Set(process.argv.slice(2));
const TAKE_SCREENSHOTS = ARGS.has("--screenshots");
const REQUIRE_BROWSER = ARGS.has("--require-browser");

const REPORT_WAIT_MS = 40_000;
const REPORT_GRACE_MS = 1_500;

const IN_ACTIONS = process.env.GITHUB_ACTIONS === "true";

// GitHub surfaces these on the check run, so a failure explains itself through
// the annotations API even when the job log is not readable.
function annotate(message) {
  if (!IN_ACTIONS) return;
  const escaped = String(message).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  console.log(`::error::${escaped}`);
}

// A browser's stderr tail is often the only clue when it misbehaves.
function stderrTail(text, lines = 6) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-lines)
    .join(" | ")
    .slice(0, 900);
}

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

// Injected as the first script in <head>, so it observes everything after it,
// including a violation caused by the stylesheet itself. It reports on each
// milestone separately: if only DOMContentLoaded arrives, a subresource hung and
// the resource list says which.
const PROBE = `
(function () {
  var violations = [];
  var errors = [];
  var sent = {};

  window.addEventListener("securitypolicyviolation", function (event) {
    violations.push(event.violatedDirective + " blocked " + (event.blockedURI || "inline"));
  });
  window.addEventListener("error", function (event) {
    errors.push(event.message || String(event.error));
  });

  function send(source) {
    if (sent[source]) return;
    sent[source] = true;
    var axis = document.querySelector(".axis");
    var payload = {
      source: source,
      readyState: document.readyState,
      violations: violations,
      errors: errors,
      axisDisplay: axis ? getComputedStyle(axis).display : "missing",
      axisColumns: axis ? getComputedStyle(axis).gridTemplateColumns : "missing",
      sheetCount: document.styleSheets.length,
      resources: performance.getEntriesByType("resource").map(function (entry) {
        return entry.name + " (" + Math.round(entry.duration) + "ms)";
      }),
      html: document.documentElement ? document.documentElement.outerHTML : ""
    };
    var body = JSON.stringify(payload);
    try {
      if (navigator.sendBeacon && navigator.sendBeacon("/_report", body)) return;
    } catch (error) {}
    try { fetch("/_report", { method: "POST", body: body, keepalive: true }); } catch (error) {}
  }

  // app.js is deferred, so it has already run by DOMContentLoaded: the chart is
  // rendered and the stylesheet has been applied.
  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", function () { send("DOMContentLoaded"); });
  } else {
    send("already-" + document.readyState);
  }
  window.addEventListener("load", function () { send("load"); });
  setTimeout(function () { send("timer"); }, 3000);
})();
`;

function browserCandidates() {
  return [
    process.env.CHROME_PATH,
    process.env["PROGRAMFILES"] && path.join(process.env["PROGRAMFILES"], "Google/Chrome/Application/chrome.exe"),
    process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Google/Chrome/Application/chrome.exe"),
    process.env["PROGRAMFILES"] && path.join(process.env["PROGRAMFILES"], "Microsoft/Edge/Application/msedge.exe"),
    process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Microsoft/Edge/Application/msedge.exe"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe"),
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/opt/google/chrome/chrome",
    "/snap/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ].filter(Boolean);
}

function findBrowser() {
  for (const candidate of browserCandidates()) {
    if (fs.existsSync(candidate)) return candidate;
  }

  // Last resort: whatever is on PATH.
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    const which = spawnSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf8" });
    const found = which.status === 0 && which.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0];
    if (found && fs.existsSync(found)) return found;
  }
  return null;
}

// The flag set Puppeteer and Playwright use for headless CI, plus the container
// flags. Without it, headless Chrome keeps background services alive -- GCM
// registration, the optimization guide's model loader, keychain and dbus
// lookups -- which is what the job's stderr showed before these were added.
function browserArgs(profile) {
  return [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--no-service-autorun",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-breakpad",
    "--disable-client-side-phishing-detection",
    "--disable-component-extensions-with-background-pages",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-domain-reliability",
    "--disable-extensions",
    "--disable-hang-monitor",
    "--disable-ipc-flooding-protection",
    "--disable-notifications",
    "--disable-popup-blocking",
    "--disable-prompt-on-repost",
    "--disable-sync",
    "--metrics-recording-only",
    "--password-store=basic",
    "--use-mock-keychain",
    "--disable-features=AudioServiceOutOfProcess,MediaRouter,OptimizationGuideModelDownloading,OptimizationHints,Translate,CalculateNativeWinOcclusion",
  ];
}

// Set while a page load is waiting for its report.
let reportSink = null;

function startServer() {
  const headers = JSON.parse(read("vercel.json")).headers.flatMap((entry) => entry.headers);
  const indexHtml = read("index.html");

  // Insert the probe before the stylesheet link so it observes everything after it.
  const marker = '<link rel="stylesheet" href="styles.css">';
  if (!indexHtml.includes(marker)) throw new Error("index.html no longer links styles.css");
  const probedHtml = indexHtml.replace(marker, `<script src="/_probe.js"></script>\n  ${marker}`);

  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    // "/" is the page under test, so it must resolve to the probed index.html.
    const pathname = url.pathname === "/" ? "/index.html" : url.pathname;

    for (const header of headers) response.setHeader(header.key, header.value);
    response.setHeader("Cache-Control", "no-store");

    if (request.method === "POST" && pathname === "/_report") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (reportSink) reportSink(body);
        response.writeHead(204);
        response.end();
      });
      return;
    }

    if (pathname === "/_probe.js") {
      response.writeHead(200, { "Content-Type": CONTENT_TYPES[".js"] });
      response.end(PROBE);
      return;
    }

    if (pathname === "/index.html") {
      response.writeHead(200, { "Content-Type": CONTENT_TYPES[".html"] });
      response.end(probedHtml);
      return;
    }

    const full = path.resolve(ROOT, `.${pathname}`);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("not found");
      return;
    }
    response.writeHead(200, { "Content-Type": CONTENT_TYPES[path.extname(full)] || "application/octet-stream" });
    fs.createReadStream(full).pipe(response);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

// Output is redirected to files rather than captured through pipes. A browser
// keeps helper processes alive that can inherit a stdout pipe, and a piped
// spawnSync then blocks waiting for a handle that never closes.
let scratchDir = os.tmpdir();
let runCounter = 0;

function outputFiles(label) {
  runCounter += 1;
  return {
    out: path.join(scratchDir, `${label}-${runCounter}-stdout.txt`),
    err: path.join(scratchDir, `${label}-${runCounter}-stderr.txt`),
  };
}

function runBrowser(browser, args, timeoutMs = 45_000) {
  const files = outputFiles("run");
  const outFd = fs.openSync(files.out, "w");
  const errFd = fs.openSync(files.err, "w");

  let result;
  try {
    result = spawnSync(browser, args, { stdio: ["ignore", outFd, errFd], timeout: timeoutMs, killSignal: "SIGKILL" });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }

  if (result.error && result.error.code !== "ETIMEDOUT") throw result.error;

  return {
    timedOut: Boolean(result.error),
    status: result.status,
    timeoutMs,
    stdout: fs.readFileSync(files.out, "utf8"),
    stderr: fs.readFileSync(files.err, "utf8"),
  };
}

// Loads a URL and waits for the page to POST its report. The browser is killed as
// soon as the report arrives, so its own exit behaviour is irrelevant.
function loadPage(browser, baseArgs, url) {
  const files = outputFiles("load");
  const outFd = fs.openSync(files.out, "w");
  const errFd = fs.openSync(files.err, "w");
  const child = spawn(browser, [...baseArgs, url], { stdio: ["ignore", outFd, errFd] });

  const reports = [];
  return new Promise((resolve) => {
    let settled = false;
    let graceTimer = null;

    const finish = (timedOut, spawnError) => {
      if (settled) return;
      settled = true;
      reportSink = null;
      if (graceTimer) clearTimeout(graceTimer);
      clearTimeout(hardTimer);
      try {
        child.kill("SIGKILL");
      } catch (error) {
        /* already gone */
      }
      fs.closeSync(outFd);
      fs.closeSync(errFd);
      resolve({
        timedOut,
        spawnError: spawnError || null,
        reports,
        best: pickReport(reports),
        stdout: fs.readFileSync(files.out, "utf8"),
        stderr: fs.readFileSync(files.err, "utf8"),
      });
    };

    const hardTimer = setTimeout(() => finish(true), REPORT_WAIT_MS);
    child.on("error", (error) => finish(false, error.message));

    reportSink = (body) => {
      try {
        reports.push(JSON.parse(body));
      } catch (error) {
        reports.push({ source: "unparseable", parseError: body.slice(0, 200) });
      }
      clearTimeout(hardTimer);
      // A later, more complete report may still be coming; take it if it does.
      if (!graceTimer) graceTimer = setTimeout(() => finish(false), REPORT_GRACE_MS);
    };
  });
}

// Prefer the report taken latest in the page's life.
function pickReport(reports) {
  const rank = (report) => {
    const source = String(report.source || "");
    if (source === "load") return 5;
    if (source === "timer") return 4;
    if (source === "DOMContentLoaded") return 3;
    if (source.startsWith("already-")) return 2;
    return 1;
  };
  return reports.slice().sort((a, b) => rank(b) - rank(a))[0] || null;
}

// `chrome --version` is the cheapest possible browser launch. If that does not
// come back, nothing else will, so the check skips with a real diagnosis instead
// of burning a timeout on every page state.
function healthCheck(browser, baseArgs = []) {
  const result = runBrowser(browser, [...baseArgs, "--version"], 30_000);
  const stderr = stderrTail(result.stderr);
  if (result.timedOut) {
    return {
      ok: false,
      reason: `the browser did not report its version within ${result.timeoutMs / 1000}s, so it cannot start${stderr ? ` (stderr: ${stderr})` : ""}`,
    };
  }
  if (result.status !== 0) {
    return { ok: false, reason: `"--version" exited with code ${result.status}${stderr ? ` (stderr: ${stderr})` : ""}` };
  }
  const version = result.stdout.trim() || result.stderr.trim();
  if (!version) return { ok: false, reason: '"--version" produced no output' };
  return { ok: true, version };
}

const failures = [];
const skips = [];
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok    ${label}`);
  } else {
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
    failures.push(label);
    annotate(`${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function titleOf(html) {
  const match = String(html).match(/<title>([^<]*)<\/title>/);
  return match ? match[1] : null;
}

function textOf(html, id) {
  const match = String(html).match(new RegExp(`id="${id}"[^>]*>([^<]*)<`));
  return match ? match[1].trim() : null;
}

function countClass(html, className) {
  return (String(html).match(new RegExp(`class="${className}"`, "g")) || []).length;
}

function hasHidden(html, id) {
  return new RegExp(`id="${id}"[^>]*\\shidden`).test(String(html));
}

async function main() {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-browser-check-"));
  scratchDir = workdir;

  // A throwaway profile keeps this independent of any browser the user already
  // has open (a shared default profile can make a headless launch block).
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-browser-profile-"));
  const commonArgs = browserArgs(profile);

  const browser = findBrowser();
  if (!browser) {
    const reason = `no Chromium browser found. Looked for: ${browserCandidates().join(", ")}, then google-chrome/chromium on PATH.`;
    annotate(reason);
    if (REQUIRE_BROWSER) {
      console.error(`FAILED: ${reason}`);
      process.exit(1);
    }
    console.log(`SKIP: ${reason}`);
    return;
  }

  const health = healthCheck(browser, ["--no-sandbox", "--disable-dev-shm-usage"]);
  if (!health.ok) {
    const message = `browser is not usable: ${health.reason}`;
    annotate(`${message} (resolved from ${browser})`);
    if (REQUIRE_BROWSER) {
      console.error(`FAILED: ${message}`);
      process.exit(1);
    }
    console.log(`SKIP: ${message}`);
    console.log("      Point CHROME_PATH at a working Chromium build and retry.");
    return;
  }
  console.log(`Browser: ${browser} (${health.version})`);

  const { server, port } = await startServer();
  const base = `http://127.0.0.1:${port}/`;

  const brief = "A web-based inventory and sales system for three branches, with user roles, purchase orders, barcode scanning, reports, email notifications, and accounting integration.";
  const demo = Estimate.demoAnalysis("Branch Inventory System", brief);
  const shared = `?${Estimate.encodeStateToQuery({
    project: "Branch Inventory System",
    start: "2026-11-02",
    tier: demo.delivery_level,
    complexity: demo.complexity,
    team: "solo",
    buffer: demo.recommended_contingency,
    hasAnalysis: true,
    isDemo: true,
    brief,
    analysis: demo,
  })}`;

  const cases = [
    { label: "intake page", url: base, rows: 12, title: "New System — Delivery Timeline", outputHidden: true },
    { label: "shared link", url: base + shared, rows: 15, title: "Branch Inventory System — Delivery Timeline", outputHidden: false },
  ];

  try {
    for (const testCase of cases) {
      console.log(`\n${testCase.label}: ${testCase.url.slice(0, 80)}${testCase.url.length > 80 ? "…" : ""}`);
      const outcome = await loadPage(browser, commonArgs, testCase.url);

      if (!outcome.best) {
        const err = stderrTail(outcome.stderr);
        const why = outcome.spawnError
          ? `the browser could not be started (${outcome.spawnError})`
          : `the page never reported back within ${REPORT_WAIT_MS / 1000}s`;
        const detail = `${why}${err ? ` (stderr: ${err})` : ""}`;
        if (REQUIRE_BROWSER) {
          check(`${testCase.label}: the page reported back`, false, detail);
        } else {
          console.log(`  SKIP  ${detail}`);
          skips.push(`${testCase.label}: ${detail}`);
        }
        continue;
      }

      const report = outcome.best;
      const sources = outcome.reports.map((entry) => entry.source).join(", ");
      console.log(`  info  reported on ${report.source} (readyState ${report.readyState}); reports: ${sources}`);

      if (!outcome.reports.some((entry) => entry.source === "load")) {
        const note = `the load event never fired; resources: ${(report.resources || []).join(", ") || "none recorded"}`;
        console.log(`  info  ${note}`);
        annotate(`${testCase.label}: ${note}`);
      }

      const html = report.html || "";
      check(`title is "${testCase.title}"`, titleOf(html) === testCase.title, `got ${JSON.stringify(titleOf(html))}`);
      check("no CSP violation", (report.violations || []).length === 0, (report.violations || []).join(" | "));
      check("no uncaught page errors", (report.errors || []).length === 0, (report.errors || []).join(" | "));

      // The strongest proof that style-src 'self' did not block styles.css.
      check("external stylesheet applied (.axis is display:grid)", report.axisDisplay === "grid", report.axisDisplay);
      check("grid columns resolved from styles.css", (report.axisColumns || "none") !== "none", report.axisColumns);
      check("at least one stylesheet loaded", Number(report.sheetCount) >= 1, String(report.sheetCount));

      const rows = countClass(html, "task-row");
      check(`renders ${testCase.rows} Gantt rows`, rows === testCase.rows, `found ${rows}`);
      check("renders the chart header", countClass(html, "chart-head") === 1);

      const outputHidden = hasHidden(html, "estimateOutput");
      check(
        testCase.outputHidden ? "estimate output stays hidden" : "estimate output is revealed",
        outputHidden === testCase.outputHidden,
      );

      if (!testCase.outputHidden) {
        check("difficulty tile is populated", textOf(html, "aiDifficulty") === "complex", textOf(html, "aiDifficulty"));
        check("duration tile is populated", textOf(html, "durationValue") === "6–10 months", textOf(html, "durationValue"));
      } else {
        check("duration tile is populated", textOf(html, "durationValue") === "4–6 months", textOf(html, "durationValue"));
      }

      const refused = outcome.stderr.split(/\r?\n/).filter((line) => /Refused to|Content Security Policy/i.test(line));
      check("browser console reports no CSP refusal", refused.length === 0, refused.slice(0, 3).join(" | "));

      if (TAKE_SCREENSHOTS) {
        for (const [name, size] of [["desktop", "1500,2400"], ["mobile", "390,1800"]]) {
          const file = path.join(workdir, `${testCase.label.replace(/\s+/g, "-")}-${name}.png`);
          const shot = runBrowser(browser, [...commonArgs, `--virtual-time-budget=4000`, `--window-size=${size}`, `--screenshot=${file}`, testCase.url]);
          if (fs.existsSync(file)) console.log(`  shot  ${file}`);
          else console.log(`  shot  ${name} failed: ${shot.timedOut ? "timed out" : `exit ${shot.status}`}`);
        }
      }
    }
  } finally {
    server.close();
  }

  if (TAKE_SCREENSHOTS) console.log(`\nScreenshots in ${workdir}`);

  console.log("");
  if (failures.length) {
    console.error(`FAILED: ${failures.length} check(s) failed:`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  if (skips.length) {
    console.log(`INCOMPLETE: ${skips.length} page state(s) produced no report.`);
    for (const skip of skips) console.log(`  - ${skip}`);
    console.log("Pass --require-browser to turn this into a failure.");
    return;
  }
  console.log(`PASSED: browser check on ${cases.length} page states.`);
}

// Exported so the reporting logic can be tested without a browser. `loadPage`
// takes the browser command as an argument, so a test can pass Node itself and
// still exercise the whole serve-report-assert path.
module.exports = {
  browserArgs,
  browserCandidates,
  countClass,
  findBrowser,
  hasHidden,
  healthCheck,
  loadPage,
  pickReport,
  startServer,
  textOf,
  titleOf,
};

if (require.main === module) {
  main().catch((error) => {
    console.error("browser check crashed:", error);
    process.exit(1);
  });
}
