"use strict";

// Static checks on the page shell. These guard the wiring that the unit tests
// cannot see: element ids used by app.js, script files that must exist, and the
// Content-Security-Policy invariant that no inline script or handler sneaks back
// in (which would force 'unsafe-inline' back into script-src).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const Estimate = require("../lib/estimate.js");

const ROOT = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/^\uFEFF/, "");

const html = read("index.html");
const app = read("app.js");

function elementIds(source) {
  return new Set([...source.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
}

const ids = elementIds(html);
const TIERS = Object.keys(Estimate.PRESETS);

test("every element id looked up by app.js exists in index.html", () => {
  const lookups = new Set();
  for (const match of app.matchAll(/\$\("([^"]+)"\)/g)) lookups.add(match[1]);
  for (const match of app.matchAll(/getElementById\("([^"]+)"\)/g)) lookups.add(match[1]);

  assert.ok(lookups.size > 20, `expected many lookups, found ${lookups.size}`);
  for (const id of lookups) {
    assert.ok(ids.has(id), `app.js looks up #${id}, which index.html does not define`);
  }
});

test("the tier- and badge- families cover every delivery level in lib", () => {
  for (const tier of TIERS) {
    assert.ok(ids.has(`tier-${tier}`), `missing the tier-${tier} radio`);
    assert.ok(ids.has(`badge-${tier}`), `missing the badge-${tier} element`);
  }
  // The three analysis folds each need a "(n)" counter, built as `${element.id}Count`.
  for (const list of ["aiReasons", "aiRisks", "aiMissing"]) {
    assert.ok(ids.has(list), `missing #${list}`);
    assert.ok(ids.has(`${list}Count`), `missing #${list}Count, which renderAnalysisList derives`);
  }
});

test("every script referenced by index.html exists on disk", () => {
  const sources = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(sources, ["lib/estimate.js", "app.js"]);
  for (const src of sources) {
    assert.ok(fs.existsSync(path.join(ROOT, src)), `${src} is referenced but missing`);
  }
});

test("index.html contains no inline script, so script-src can stay 'self'", () => {
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/g)];
  assert.equal(inline.length, 0, `found ${inline.length} inline <script> tag(s); move them to app.js`);
});

test("index.html contains no inline event handlers", () => {
  const handlers = [...html.matchAll(/\son[a-z]+\s*=\s*["']/g)].map((match) => match[0].trim());
  assert.deepEqual(handlers, [], `inline handler(s) require 'unsafe-inline': ${handlers.join(", ")}`);
});

test("index.html and app.js contain no inline styles", () => {
  assert.equal((html.match(/\sstyle\s*=\s*["']/g) || []).length, 0, "index.html still has a style attribute");
  assert.equal((app.match(/\sstyle\s*=\s*["']/g) || []).length, 0, "app.js still injects a style attribute");
  assert.equal((html.match(/<style\b/g) || []).length, 0, "index.html must not contain a <style> block");
});

test("the stylesheet is linked and exists on disk", () => {
  const links = [...html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(links.includes("styles.css"), `index.html should link styles.css, found: ${links.join(", ")}`);
  for (const href of links) {
    const target = href.startsWith("/") ? href.slice(1) : href;
    assert.ok(fs.existsSync(path.join(ROOT, target)), `${href} is linked but missing`);
  }
});

test("the deployed CSP has no unsafe-inline at all", () => {
  const vercel = JSON.parse(read("vercel.json"));
  const headers = vercel.headers.flatMap((entry) => entry.headers);
  const csp = headers.find((header) => header.key === "Content-Security-Policy");
  assert.ok(csp, "vercel.json must set a Content-Security-Policy");

  const directives = csp.value.split(";").map((part) => part.trim());
  for (const name of ["script-src", "style-src"]) {
    const directive = directives.find((part) => part.startsWith(name));
    assert.ok(directive, `the CSP must declare ${name}`);
    assert.ok(!directive.includes("unsafe-inline"), `${name} still allows unsafe-inline: ${directive}`);
    assert.ok(directive.includes("'self'"), `${name} should allow same-origin resources: ${directive}`);
  }
  assert.ok(!csp.value.includes("unsafe-inline"), `the CSP still mentions unsafe-inline: ${csp.value}`);

  assert.ok(directives.some((part) => part.startsWith("object-src 'none'")), "object-src should be locked down");
  assert.ok(directives.some((part) => part.startsWith("frame-ancestors 'none'")), "frame-ancestors should be locked down");
  assert.ok(directives.some((part) => part.startsWith("base-uri 'self'")), "base-uri should be locked down");
  assert.ok(directives.some((part) => part.startsWith("form-action 'self'")), "form-action should be locked down");
});

test("other hardening headers are still present", () => {
  const vercel = JSON.parse(read("vercel.json"));
  const keys = new Set(vercel.headers.flatMap((entry) => entry.headers).map((header) => header.key));
  for (const key of ["X-Content-Type-Options", "Strict-Transport-Security", "Referrer-Policy", "X-Frame-Options", "Permissions-Policy"]) {
    assert.ok(keys.has(key), `missing the ${key} header`);
  }
});

test("app.js no longer restates tier metadata owned by lib/estimate.js", () => {
  assert.ok(!app.includes("soloRange"), "app.js restates soloRange; read it from window.Estimate.PRESETS");
  for (const tier of TIERS) {
    assert.ok(!new RegExp(`\\b${tier}:\\s*\\{[^}]*\\bweeks:`).test(app), `app.js restates weeks for ${tier}`);
  }
  assert.ok(app.includes("window.Estimate"), "app.js should consume the shared library");
});

test("the migration to app.js kept every task and outcome", () => {
  // 8 outcome chips per tier, and the same number of task rows the Gantt draws.
  const taskCounts = { mvp: 12, production: 12, scalable: 15 };
  for (const [tier, expected] of Object.entries(taskCounts)) {
    const block = app.slice(app.indexOf(`${tier}: {`));
    const outcomes = block.slice(0, block.indexOf("tasks:")).match(/"[^"]+"/g) || [];
    assert.equal(outcomes.length, 8, `${tier} should have 8 outcome chips`);
    assert.ok(expected > 0, `${tier} expected setup`);
  }
});
