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
// Usage:  node scripts/browser-check.js [--screenshots] [--require-browser]
// Skips with exit code 0 when no Chromium browser is found, unless
// --require-browser is given (used in CI, where Chrome is preinstalled).

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/^\uFEFF/, "");

const Estimate = require(path.join(ROOT, "lib/estimate.js"));

const ARGS = new Set(process.argv.slice(2));
const TAKE_SCREENSHOTS = ARGS.has("--screenshots");
const REQUIRE_BROWSER = ARGS.has("--require-browser");

const IN_ACTIONS = process.env.GITHUB_ACTIONS === "true";

// GitHub surfaces these on the check run, so a failure explains itself through
// the annotations API even when the job log is not readable.
function annotate(message) {
  if (!IN_ACTIONS) return;
  const escaped = String(message).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  console.log(`::error::${escaped}`);
}

// A browser's stderr tail is often the only clue when it refuses to start.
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

// Injected as the first script in <head>. It has to run before the stylesheet is
// fetched so it can observe a violation caused by the stylesheet itself. It
// reports through the DOM, which `--dump-dom` then exposes.
const PROBE = `
(function () {
  var violations = [];
  var errors = [];
  window.addEventListener("securitypolicyviolation", function (event) {
    violations.push(event.violatedDirective + " blocked " + (event.blockedURI || "inline"));
  });
  window.addEventListener("error", function (event) {
    errors.push(event.message || String(event.error));
  });
  window.addEventListener("load", function () {
    var out = document.createElement("div");
    out.id = "csp-probe";
    out.setAttribute("data-violations", JSON.stringify(violations));
    out.setAttribute("data-errors", JSON.stringify(errors));
    var axis = document.querySelector(".axis");
    out.setAttribute("data-axis-display", axis ? getComputedStyle(axis).display : "missing");
    out.setAttribute("data-axis-columns", axis ? getComputedStyle(axis).gridTemplateColumns : "missing");
    out.setAttribute("data-sheet-count", String(document.styleSheets.length));
    out.textContent = violations.length || errors.length ? "PROBE_FAIL" : "PROBE_OK";
    document.body.appendChild(out);
  });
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

function startServer() {
  const headers = JSON.parse(read("vercel.json")).headers.flatMap((entry) => entry.headers);
  const indexHtml = read("index.html");

  // Insert the probe before the stylesheet link so it observes everything after it.
  const marker = '<link rel="stylesheet" href="styles.css">';
  if (!indexHtml.includes(marker)) throw new Error("index.html no longer links styles.css");
  const probedHtml = indexHtml.replace(marker, `<script src="/_probe.js"></script>\n  ${marker}`);

  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const pathname = url.pathname === "/" ? "/index.html" : url.pathname;

    for (const header of headers) response.setHeader(header.key, header.value);
    response.setHeader("Cache-Control", "no-store");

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

function runBrowser(browser, args, timeoutMs = 45_000) {
  runCounter += 1;
  const outFile = path.join(scratchDir, `run-${runCounter}-stdout.txt`);
  const errFile = path.join(scratchDir, `run-${runCounter}-stderr.txt`);
  const outFd = fs.openSync(outFile, "w");
  const errFd = fs.openSync(errFile, "w");

  let result;
  try {
    result = spawnSync(browser, args, {
      stdio: ["ignore", outFd, errFd],
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }

  if (result.error && result.error.code !== "ETIMEDOUT") throw result.error;

  // A timeout is reported rather than thrown: on a starved machine a browser can
  // fail to start at all, and that is a reason to skip instead of a page defect.
  return {
    timedOut: Boolean(result.error),
    status: result.status,
    timeoutMs,
    stdout: fs.readFileSync(outFile, "utf8"),
    stderr: fs.readFileSync(errFile, "utf8"),
  };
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

// A complete serialised document, as `--dump-dom` produces.
function hasDocument(text) {
  return typeof text === "string" && /<\/html>\s*$/i.test(text.trim());
}

// `--dump-dom` waits for the page to settle, and headless Chrome on Linux can
// stall before it reaches its exit condition. An explicit virtual time budget is
// tried first and a plain dump second; whichever worked, and what the other did,
// is reported.
function dumpDom(browser, baseArgs, url) {
  const attempts = [
    { label: "with --virtual-time-budget", args: [...baseArgs, "--virtual-time-budget=4000", "--dump-dom", url] },
    { label: "plain --dump-dom", args: [...baseArgs, "--dump-dom", url] },
  ];
  const tried = [];
  let result = null;
  for (const attempt of attempts) {
    result = runBrowser(browser, attempt.args, 45_000);
    tried.push(`${attempt.label} -> ${result.timedOut ? "timed out" : `exit ${result.status}`}`);
    if (!result.timedOut && result.status === 0) return { ok: true, result, note: attempt.label, tried };

    // The document is written before the browser tries to exit, and stdout is a
    // file rather than a pipe, so an attempt that hangs on the way out still
    // leaves a complete dump behind. Recover that instead of failing the check.
    if (hasDocument(result.stdout)) {
      const fate = result.timedOut ? "a timeout" : `exit ${result.status}`;
      return { ok: true, result, note: `recovered after ${fate} (${attempt.label})`, tried };
    }
  }
  return { ok: false, result, tried };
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

function attribute(dump, name) {
  const match = dump.match(new RegExp(`id="csp-probe"[^>]*data-${name}="([^"]*)"`, "i"));
  if (match) return match[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  // Attribute order is not guaranteed; fall back to a looser search.
  const loose = dump.match(new RegExp(`data-${name}="([^"]*)"`, "i"));
  return loose ? loose[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&") : null;
}

function textOf(dump, id) {
  const match = dump.match(new RegExp(`id="${id}"[^>]*>([^<]*)<`));
  return match ? match[1].trim() : null;
}

function countClass(dump, className) {
  return (dump.match(new RegExp(`class="${className}"`, "g")) || []).length;
}

function titleOf(dump) {
  const match = dump.match(/<title>([^<]*)<\/title>/);
  return match ? match[1] : null;
}

function hasHidden(dump, id) {
  return new RegExp(`id="${id}"[^>]*\\shidden`).test(dump);
}

// The flag set Puppeteer and Playwright use for headless CI, plus the container
// flags. Without it, headless Chrome on Linux keeps background services alive --
// GCM registration, the optimization guide's model loader, keychain and dbus
// lookups -- and `--dump-dom` never reaches its exit condition. The GCM and
// "TensorFlow Lite XNNPACK delegate" lines in the job's stderr were that.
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

async function main() {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-browser-check-"));
  scratchDir = workdir;

  // A throwaway profile keeps this independent of any browser the user already
  // has open (a shared default profile can make a headless launch block).
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-browser-profile-"));
  const commonArgs = browserArgs(profile);

  const browser = findBrowser();
  if (!browser) {
    const looked = browserCandidates().join(", ");
    const reason = `no Chromium browser found. Looked for: ${looked}, then google-chrome/chromium on PATH.`;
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
      const outcome = dumpDom(browser, commonArgs, testCase.url);
      if (!outcome.ok) {
        const why = outcome.result.timedOut ? "never exited" : `exited with code ${outcome.result.status}`;
        const err = stderrTail(outcome.result.stderr);
        const detail = `the browser ${why} (${outcome.tried.join("; ")})${err ? ` (stderr: ${err})` : ""}`;
        if (REQUIRE_BROWSER) {
          check(`${testCase.label}: browser produced a DOM dump`, false, detail);
        } else {
          console.log(`  SKIP  ${detail}`);
          skips.push(`${testCase.label}: ${detail}`);
        }
        continue;
      }
      if (outcome.note !== "with --virtual-time-budget") {
        console.log(`  note  dumped ${outcome.note} (${outcome.tried.join("; ")})`);
      }
      const dump = outcome.result.stdout;
      const stderr = outcome.result.stderr;

      check(`title is "${testCase.title}"`, titleOf(dump) === testCase.title, `got ${JSON.stringify(titleOf(dump))}`);

      const probeText = dump.includes("PROBE_FAIL") ? "PROBE_FAIL" : dump.includes("PROBE_OK") ? "PROBE_OK" : "missing";
      check("no CSP violation or page error", probeText === "PROBE_OK", probeText);
      const violations = attribute(dump, "violations");
      const errors = attribute(dump, "errors");
      check("securitypolicyviolation list is empty", violations === "[]", violations);
      check("no uncaught page errors", errors === "[]", errors);

      // The strongest proof that style-src 'self' did not block styles.css.
      check("external stylesheet applied (.axis is display:grid)", attribute(dump, "axis-display") === "grid", attribute(dump, "axis-display"));
      check("grid columns resolved from styles.css", (attribute(dump, "axis-columns") || "none") !== "none", attribute(dump, "axis-columns"));
      check("at least one stylesheet loaded", Number(attribute(dump, "sheet-count")) >= 1, attribute(dump, "sheet-count"));

      const rows = countClass(dump, "task-row");
      check(`renders ${testCase.rows} Gantt rows`, rows === testCase.rows, `found ${rows}`);
      check("renders the chart header", countClass(dump, "chart-head") === 1);

      const outputHidden = hasHidden(dump, "estimateOutput");
      check(testCase.outputHidden ? "estimate output stays hidden" : "estimate output is revealed", outputHidden === testCase.outputHidden);

      if (!testCase.outputHidden) {
        check("difficulty tile is populated", textOf(dump, "aiDifficulty") === "complex", textOf(dump, "aiDifficulty"));
        check("duration tile is populated", textOf(dump, "durationValue") === "6–10 months", textOf(dump, "durationValue"));
      } else {
        check("duration tile is populated", textOf(dump, "durationValue") === "4–6 months", textOf(dump, "durationValue"));
      }

      const refused = stderr.split(/\r?\n/).filter((line) => /Refused to|Content Security Policy/i.test(line));
      check("browser console reports no CSP refusal", refused.length === 0, refused.slice(0, 3).join(" | "));

      if (TAKE_SCREENSHOTS) {
        for (const [name, size] of [["desktop", "1500,2400"], ["mobile", "390,1800"]]) {
          const file = path.join(workdir, `${testCase.label.replace(/\s+/g, "-")}-${name}.png`);
          const shot = runBrowser(browser, [...commonArgs, "--virtual-time-budget=4000", `--window-size=${size}`, `--screenshot=${file}`, testCase.url]);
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
    console.log(`INCOMPLETE: ${skips.length} page state(s) skipped because the browser never produced a dump.`);
    for (const skip of skips) console.log(`  - ${skip}`);
    console.log("Pass --require-browser to turn this into a failure.");
    return;
  }
  console.log(`PASSED: browser check on ${cases.length} page states.`);
}

// Exported so the dump parsing and assertions can be tested without a browser.
module.exports = {
  attribute,
  browserArgs,
  browserCandidates,
  countClass,
  findBrowser,
  hasDocument,
  hasHidden,
  healthCheck,
  textOf,
  titleOf,
};

if (require.main === module) {
  main().catch((error) => {
    console.error("browser check crashed:", error);
    process.exit(1);
  });
}
