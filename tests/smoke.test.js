"use strict";

// Runtime smoke test for the browser bundle. `lib/estimate.js` and `app.js` are
// executed in a fresh V8 context with a minimal DOM stub, so a runtime error in
// the page's startup path (readQuery + render) fails the build instead of only
// showing up in a browser.
//
// Buffer is deliberately NOT provided: that forces the browser branch of the URL
// codec (TextEncoder + btoa) instead of the Node Buffer branch.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/^\uFEFF/, "");

// The shared module, loaded in this realm so the chart expectations below can be
// derived from it rather than hardcoded.
const Estimate = require(path.join(ROOT, "lib", "estimate.js"));

// Values mirror the defaults already selected in index.html.
const INITIAL_VALUES = {
  projectName: "",
  projectBrief: "",
  startDate: "",
  complexity: "standard",
  team: "solo",
  buffer: "15",
};

// Elements that carry the `hidden` attribute in index.html.
const INITIALLY_HIDDEN = new Set([
  "aiResult",
  "aiDemoPill",
  "estimateOutput",
  "badge-mvp",
  "badge-production",
  "badge-scalable",
]);

function stubElement(id) {
  return {
    id,
    value: INITIAL_VALUES[id] ?? "",
    checked: false,
    hidden: INITIALLY_HIDDEN.has(id),
    disabled: false,
    className: "",
    textContent: "",
    innerHTML: "",
    children: [],
    // Records every attribute so a test can prove no inline style attribute was
    // used: under `style-src 'self'` a style attribute would be dropped by the
    // browser, so the page must go through the CSSOM instead.
    attrs: {},
    style: {
      properties: {},
      setProperty(name, value) {
        this.properties[name] = String(value);
      },
      getPropertyValue(name) {
        return Object.prototype.hasOwnProperty.call(this.properties, name) ? this.properties[name] : "";
      },
    },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    },
    removeAttribute() {},
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    blur() {},
    append(...nodes) {
      this.children.push(...nodes);
    },
    appendChild(node) {
      this.children.push(node);
      return node;
    },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

// Depth-first walk so a whole rendered subtree can be inspected.
function walk(node, visit) {
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}

function createPage(search = "", { tier = "production" } = {}) {
  const elements = new Map();
  // The real page syncs the tier radios from the query, which a stub cannot do,
  // so the selected tier is injected instead.
  let selectedTier = tier;

  const document = {
    title: "",
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, stubElement(id));
      return elements.get(id);
    },
    querySelector(selector) {
      if (selector === 'input[name="tier"]:checked') return { value: selectedTier };
      return null;
    },
    querySelectorAll(selector) {
      if (selector === 'input[name="tier"]') {
        return ["mvp", "production", "scalable"].map((tier) => stubElement(`radio-${tier}`));
      }
      return [];
    },
    createElement: (tag) => stubElement(tag),
    createElementNS: (_ns, tag) => stubElement(tag),
  };

  const recorded = { url: null };
  const sandbox = {
    document,
    location: { search, pathname: "/", protocol: "https:" },
    history: { replaceState(_state, _title, url) { recorded.url = url; } },
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    btoa: (value) => Buffer.from(value, "binary").toString("base64"),
    atob: (value) => Buffer.from(value, "base64").toString("binary"),
    console,
    setTimeout,
    clearTimeout,
    fetch: async () => { throw new Error("the smoke test must not perform network calls"); },
  };
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(read("lib/estimate.js"), sandbox, { filename: "lib/estimate.js" });
  vm.runInContext(read("app.js"), sandbox, { filename: "app.js" });

  return { sandbox, document, elements, recorded };
}

test("the page boots, defaults its start date, and renders the default estimate", () => {
  const { sandbox, document } = createPage();

  assert.ok(sandbox.Estimate, "lib/estimate.js should expose window.Estimate");

  const get = (id) => document.getElementById(id);

  assert.match(get("startDate").value, /^\d{4}-\d{2}-\d{2}$/, "render should seed a start date");

  // Tier metadata must come from lib/estimate.js.
  assert.equal(get("mvpEstimate").textContent, "10–14 weeks");
  assert.equal(get("productionEstimate").textContent, "4–6 months");
  assert.equal(get("scalableEstimate").textContent, "6–10 months");

  // Defaults: production tier, standard complexity, solo team.
  assert.equal(get("durationValue").textContent, "4–6 months");
  assert.match(get("durationNote").textContent, /Working plan/);
  assert.match(get("durationNote").textContent, /Production-ready/);
  assert.match(get("durationNote").textContent, /solo dev/);
  assert.equal(get("targetDate").textContent.length > 0, true);
  assert.equal(get("safeDate").textContent.length > 0, true);
  assert.match(get("timelineCaption").textContent, /Production-ready/);

  assert.equal(get("chart").children.length, 13, "the Gantt chart should render 1 header + 12 rows");
  assert.match(get("outcomeList").innerHTML, /<li>/, "outcome chips should render");
  assert.match(get("assumptionList").innerHTML, /<li>/);
  assert.equal(document.title, "New System — Delivery Timeline");
});

test("the chart is built with CSSOM writes and no inline style attributes", () => {
  const { document } = createPage();
  const chart = document.getElementById("chart");

  // Default state is the production tier: 12 task rows plus the header.
  assert.equal(chart.children.length, 13);
  const [head, firstRow] = chart.children;
  assert.equal(head.className, "chart-head");

  const axis = head.children[1];
  assert.equal(axis.className, "axis");
  // production + standard complexity + solo team -> a 20 week plan.
  assert.equal(axis.style.getPropertyValue("--weeks"), "20");
  assert.equal(axis.children.length, 20, "the axis needs one grid cell per week");

  assert.equal(firstRow.className, "task-row");
  assert.equal(firstRow.style.getPropertyValue("--phase-color"), "var(--planning)");
  assert.equal(firstRow.children.length, 2);

  const [info, track] = firstRow.children;
  assert.equal(info.className, "task-info");
  assert.equal(info.children[0].children[1].className, "task-name");
  assert.equal(info.children[0].children[1].textContent, "Requirements gathering and scope lock");

  assert.equal(track.className, "track");
  assert.equal(track.style.getPropertyValue("--weeks"), "20");
  assert.equal(track.getAttribute("aria-label"), "Requirements gathering and scope lock: Month 1");

  const bar = track.children[0];
  assert.equal(bar.className, "bar critical");
  assert.equal(bar.style.getPropertyValue("--start"), "0%");
  assert.equal(bar.style.getPropertyValue("--span"), "12.5%");
  assert.equal(bar.getAttribute("role"), "img");
  assert.equal(bar.getAttribute("aria-label"), "Critical path. Month 1");

  // The rendered subtree must contain no style attribute: `style-src 'self'`
  // makes a browser drop one, which would silently break the chart layout.
  walk(chart, (node) => {
    assert.ok(
      !Object.prototype.hasOwnProperty.call(node.attrs, "style"),
      `${node.className || node.id} used an inline style attribute`,
    );
  });
});

test("the production tier is scaled by the complexity and team factors", () => {
  const { document, sandbox } = createPage();
  const get = (id) => document.getElementById(id);

  // Complex (×1.25) with a dedicated team (×0.6): [16, 24] -> [12, 18].
  get("complexity").value = "complex";
  get("team").value = "dedicated";
  vm.runInContext("render();", sandbox);

  const scaled = sandbox.Estimate.adjustedRange(
    sandbox.Estimate.PRESETS.production,
    sandbox.Estimate.COMPLEXITY_OPTIONS.complex,
    sandbox.Estimate.TEAM_OPTIONS.dedicated,
  );
  assert.deepEqual([...scaled], [12, 18]);
  assert.equal(get("durationValue").textContent, "3–4.5 months");
  assert.match(get("durationNote").textContent, /3\+ devs/);
});

test("a shared link restores state through the browser URL codec", () => {
  // No Buffer in the sandbox, so this exercises the TextEncoder + btoa branch.
  const { sandbox } = createPage();
  const Estimate = sandbox.Estimate;

  const state = {
    project: "Café System — 日本語",
    start: "2026-10-05",
    tier: "scalable",
    complexity: "complex",
    team: "small",
    buffer: 20,
    hasAnalysis: true,
    isDemo: true,
    brief: "Handles café orders — 🚀",
    analysis: {
      demo: true,
      complexity: "complex",
      delivery_level: "scalable",
      confidence: 74,
      duration_low_weeks: 24,
      duration_high_weeks: 40,
      recommended_contingency: 20,
      summary: "Ünïcode — ✓",
      reasons: ["a", "b"],
      risks: ["x", "y"],
      missing_specifications: ["m"],
      suggested_scope: "p",
    },
  };

  const query = Estimate.encodeStateToQuery(state);
  assert.doesNotMatch(query.split("&").find((part) => part.startsWith("ai=")) || "", /[+/]/, "the ai payload must be URL-safe");

  const decoded = Estimate.decodeStateFromQuery(new URLSearchParams(query));
  assert.equal(decoded.project, state.project);
  assert.equal(decoded.brief, state.brief);
  assert.equal(decoded.tier, "scalable");
  assert.equal(decoded.analysis.summary, "Ünïcode — ✓");
  assert.equal(decoded.analysis.duration_high_weeks, 40);
});

test("a page loaded from a shared link renders without throwing", () => {
  const Estimate = createPage().sandbox.Estimate;
  const query = Estimate.encodeStateToQuery({
    project: "Branch Inventory",
    start: "2026-11-02",
    tier: "scalable",
    complexity: "complex",
    team: "solo",
    buffer: 20,
    hasAnalysis: true,
    isDemo: true,
    brief: "Inventory and sales for three branches.",
    analysis: Estimate.demoAnalysis("Branch Inventory", "A web-based inventory and sales system for three branches with barcode scanning."),
  });

  const { document, sandbox } = createPage(`?${query}`);
  const get = (id) => document.getElementById(id);

  assert.equal(get("projectName").value, "Branch Inventory");
  assert.equal(get("startDate").value, "2026-11-02");
  assert.equal(document.title, "Branch Inventory — Delivery Timeline");
  assert.equal(get("estimateOutput").hidden, false, "the estimate output should be revealed");
  assert.equal(get("aiResult").hidden, false, "the analysis panel should be restored");
  assert.equal(get("aiDemoPill").hidden, false, "the Demo pill should show for a demo analysis");
  assert.match(get("durationNote").textContent, /AI estimate/);
  void sandbox;
});

test("a corrupt ai payload degrades to the timeline instead of throwing", () => {
  const { document, sandbox, recorded } = createPage("?v=2&ready=1&ai=!!!not-base64!!!&project=Recovered");
  const get = (id) => document.getElementById(id);

  // The project name still restores and the timeline stays usable.
  assert.equal(get("projectName").value, "Recovered");
  assert.equal(get("estimateOutput").hidden, false);

  // No analysis could be decoded, so the recommendation panel stays closed and
  // the intake form is offered again.
  assert.equal(get("aiResult").hidden, true, "a corrupt payload must not reopen the analysis panel");
  assert.equal(get("aiIntake").hidden, false, "the intake form should be offered again");
  assert.equal(get("aiDemoPill").hidden, true);
  assert.match(get("durationNote").textContent, /Working plan/);

  // The rewritten URL drops the unusable payload, so the link self-heals.
  assert.ok(recorded.url, "render should rewrite the URL");
  assert.doesNotMatch(recorded.url, /ready=1/, `the corrupt payload should be dropped: ${recorded.url}`);
  assert.doesNotMatch(recorded.url, /ai=/, `the corrupt payload should be dropped: ${recorded.url}`);
  assert.match(recorded.url, /project=Recovered/);
  void sandbox;
});

// ---------------------------------------------------------------------------
// Chart geometry matrix
//
// renderChart was rewritten from a template-literal innerHTML string into DOM
// nodes whose custom properties are written through the CSSOM, because a policy
// without unsafe-inline makes the browser ignore a style attribute. These cases
// pin that rewrite against the original arithmetic for every tier and for both
// axis modes, with expectations derived from lib/estimate.js.
// ---------------------------------------------------------------------------

const percent = (value) => Number(String(value).replace("%", ""));

const CHART_CASES = [
  { tier: "mvp", complexity: "simple", team: "solo" },
  { tier: "mvp", complexity: "complex", team: "solo" },
  { tier: "mvp", complexity: "standard", team: "small" },
  { tier: "production", complexity: "standard", team: "solo" },
  { tier: "production", complexity: "complex", team: "dedicated" },
  { tier: "scalable", complexity: "simple", team: "small" },
  { tier: "scalable", complexity: "complex", team: "dedicated" },
];

for (const { tier, complexity, team } of CHART_CASES) {
  test(`chart geometry for ${tier}/${complexity}/${team} matches lib/estimate.js`, () => {
    const query = Estimate.encodeStateToQuery({
      project: "Matrix",
      start: "2026-01-05",
      tier,
      complexity,
      team,
      buffer: 15,
      hasAnalysis: false,
    });
    const { document, sandbox } = createPage(`?${query}`, { tier });

    // The task lists and phase colours belong to app.js; the tier ranges and
    // factors belong to lib/estimate.js. Both are read from the page's own
    // namespace so this oracle cannot drift from either.
    const E = sandbox.Estimate;
    const preset = E.presets[tier];
    const [low, high] = E.adjustedRange(
      preset,
      E.COMPLEXITY_OPTIONS[complexity],
      E.TEAM_OPTIONS[team],
    );
    // Mirrors app.js: the midpoint rounded to a half week. The buffer changes the
    // committed and safe dates, not the timeline duration, so it plays no part.
    const duration = Math.ceil(((low + high) / 2) * 2) / 2;
    const displayWeeks = Math.ceil(duration);
    const useMonths = duration >= 12;
    const scale = duration / preset.weeks;

    const chart = document.getElementById("chart");
    const [head, ...rows] = chart.children;

    assert.equal(chart.children.length, 1 + preset.tasks.length, "one row per preset task");
    assert.equal(head.className, "chart-head");
    assert.equal(head.children[0].textContent, "Workstream");

    // Axis: one grid cell per week, with a label on every tick step.
    const axis = head.children[1];
    assert.equal(axis.className, "axis");
    assert.equal(Number(axis.style.getPropertyValue("--weeks")), displayWeeks);
    assert.equal(axis.children.length, displayWeeks, "one axis cell per week");

    const tickStep = useMonths ? 4 : displayWeeks <= 14 ? 1 : 2;
    axis.children.forEach((cell, index) => {
      const expected = index % tickStep === 0
        ? (useMonths ? `Month ${Math.floor(index / 4) + 1}` : `Week ${index + 1}`)
        : "";
      assert.equal(cell.textContent, expected, `axis cell ${index} of ${displayWeeks}`);
    });

    preset.tasks.forEach((task, index) => {
      const [phase, name, , baseStart, baseEnd, critical] = task;
      const label = `${tier}/${complexity}/${team} row ${index} (${name})`;

      const row = rows[index];
      assert.equal(row.className, "task-row", label);
      assert.equal(row.style.getPropertyValue("--phase-color"), `var(--${phase.toLowerCase()})`, label);
      assert.equal(row.children.length, 2, label);

      const [info, track] = row.children;
      assert.equal(info.className, "task-info", label);
      const parts = info.children[0].children;
      // Spread into a local array: deepEqual compares prototypes, and these
      // objects come from the VM realm.
      assert.deepEqual(
        [...parts.map((part) => part.className)],
        ["task-phase", "task-name", "mobile-range"],
        label,
      );
      assert.equal(parts[0].textContent, phase, label);
      assert.equal(parts[1].textContent, name, label);

      const startWeeks = baseStart * scale;
      const endWeeks = Math.min(baseEnd * scale, duration);
      const relativeRange = Estimate.formatRelativeRange(startWeeks, endWeeks, useMonths);
      const startPercent = (startWeeks / displayWeeks) * 100;
      const spanPercent = ((endWeeks - startWeeks) / displayWeeks) * 100;

      assert.equal(parts[2].textContent, relativeRange, label);
      assert.equal(track.className, "track", label);
      assert.equal(track.style.getPropertyValue("--weeks"), String(displayWeeks), label);
      assert.equal(track.getAttribute("aria-label"), `${name}: ${relativeRange}`, label);

      const bar = track.children[0];
      assert.equal(bar.className, critical ? "bar critical" : "bar", label);
      assert.equal(bar.getAttribute("role"), "img", label);
      assert.equal(
        bar.getAttribute("aria-label"),
        `${critical ? "Critical path. " : ""}${relativeRange}`,
        label,
      );

      const actualStart = percent(bar.style.getPropertyValue("--start"));
      const actualSpan = percent(bar.style.getPropertyValue("--span"));
      assert.ok(Math.abs(actualStart - startPercent) < 1e-9, `${label}: --start was ${actualStart}, expected ${startPercent}`);
      assert.ok(Math.abs(actualSpan - spanPercent) < 1e-9, `${label}: --span was ${actualSpan}, expected ${spanPercent}`);
      assert.ok(actualSpan > 0, `${label}: the bar must have a positive width`);
      assert.ok(actualStart + actualSpan <= 100 + 1e-9, `${label}: the bar must not overflow the track`);
    });

    walk(chart, (node) => {
      assert.ok(
        !Object.prototype.hasOwnProperty.call(node.attrs, "style"),
        `${tier}/${complexity}/${team}: ${node.className} used an inline style attribute`,
      );
    });
  });
}
