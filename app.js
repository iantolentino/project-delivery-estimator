    const presetContent = {
      mvp: {
        outcomes: [
          "Approved core scope", "Primary user flows", "Responsive interface", "Core database and API",
          "Authentication and roles", "Essential security controls", "QA and client UAT", "Production deployment"
        ],
        tasks: [
          ["Planning", "Requirements gathering and scope lock", "PM / BA", 0, 1, true],
          ["Planning", "Technical approach and architecture", "Tech Lead", .5, 1.5, true],
          ["Design", "UI/UX wireframes and approved screens", "Designer", .75, 2.25, false],
          ["Build", "Database schema and migrations", "Developer", 1.25, 2.25, false],
          ["Build", "Core backend and API development", "Developer", 1.75, 4.75, true],
          ["Build", "Authentication and role management", "Developer", 2.25, 4, false],
          ["Build", "Frontend build and integration", "Developer", 2.5, 5.5, true],
          ["Assurance", "Input validation and access controls", "Developer", 3.75, 5.75, false],
          ["Assurance", "Internal QA and bug fixing", "Dev / QA", 5.25, 6.5, true],
          ["Assurance", "User acceptance testing", "Stakeholders", 6.5, 7.25, true],
          ["Release", "Production deployment", "Developer", 7.25, 7.55, true],
          ["Release", "Launch monitoring and support", "Developer", 7.55, 8, false]
        ]
      },
      production: {
        outcomes: [
          "Approved functional scope", "Complete UI/UX system", "Production database and APIs", "Role-based access control",
          "Security hardening", "Regression and browser QA", "Stakeholder UAT", "Monitoring and launch support"
        ],
        tasks: [
          ["Planning", "Requirements gathering and scope lock", "PM / BA", 0, 1.5, true],
          ["Planning", "Technical stack and architecture decision", "Tech Lead", .75, 2, true],
          ["Design", "UI/UX wireframes, prototype, and approval", "Designer", 1, 3, false],
          ["Build", "Database schema, migrations, and seed data", "Developer", 1.5, 3.25, false],
          ["Build", "Core backend and API development", "Developer", 2.5, 7, true],
          ["Build", "Authentication and role management", "Developer", 3, 5.25, false],
          ["Build", "Frontend build and API integration", "Developer", 3.25, 8, true],
          ["Assurance", "Validation, access control, and encryption", "Developer", 4, 8.5, false],
          ["Assurance", "Internal QA, regression, and bug fixing", "Dev / QA", 7.5, 9.5, true],
          ["Assurance", "User acceptance testing and sign-off", "Stakeholders", 9.5, 10.5, true],
          ["Release", "Production deployment and verification", "Developer", 10.5, 11, true],
          ["Release", "Post-launch monitoring and support", "Developer", 11, 12, false]
        ]
      },
      scalable: {
        outcomes: [
          "Production-ready application", "Modular scalable architecture", "Performance and load validation", "Centralized logs and monitoring",
          "Security threat review", "Backup and recovery plan", "Release automation", "Stabilization and handover"
        ],
        tasks: [
          ["Planning", "Discovery, scope, and success metrics", "PM / BA", 0, 2, true],
          ["Planning", "Architecture, capacity, and integration design", "Tech Lead", 1, 3.25, true],
          ["Design", "UI/UX system, prototypes, and approval", "Designer", 1.5, 4, false],
          ["Build", "Data model, migrations, and indexing plan", "Developer", 2.5, 4.5, false],
          ["Build", "Core backend, APIs, and integrations", "Dev Team", 3.5, 10, true],
          ["Build", "Authentication, permissions, and audit trail", "Developer", 4, 7, false],
          ["Build", "Frontend build and API integration", "Dev Team", 4.5, 11, true],
          ["Assurance", "Threat review, validation, and encryption", "Security / Dev", 5.5, 11.5, false],
          ["Build", "Caching, queues, and performance tuning", "Tech Lead / Dev", 8.5, 12, false],
          ["Build", "Logging, monitoring, backup, and recovery", "DevOps / Dev", 9.5, 13, false],
          ["Assurance", "Automated, regression, and integration QA", "QA / Dev", 10.5, 13.5, true],
          ["Assurance", "Load, resilience, and security testing", "QA / Tech Lead", 12, 14.5, true],
          ["Assurance", "User acceptance testing and sign-off", "Stakeholders", 14.5, 16, true],
          ["Release", "Production rollout and verification", "DevOps / Dev", 16, 16.75, true],
          ["Release", "Stabilization, documentation, and handover", "Project Team", 16.75, 18, false]
        ]
      }
    };

    const phaseColors = {
      Planning: "var(--planning)", Design: "var(--design)", Build: "var(--build)",
      Assurance: "var(--assurance)", Release: "var(--release)"
    };

    // This file keeps only presentation data: the outcome chips and the task bars
    // for each tier. Tier names, tier week ranges, complexity factors, and team
    // factors come from lib/estimate.js so this page, the serverless function, and
    // the tests cannot drift apart.
    const {
      PRESETS, COMPLEXITY_OPTIONS: complexityOptions, TEAM_OPTIONS: teamOptions,
      localDate, isoDate, addDays, nextMonday, formatDate, formatDuration, formatRange,
      formatRelativeRange, adjustedRange, demoAnalysis,
      encodeStateToQuery, decodeStateFromQuery, BUFFER_LABELS,
    } = window.Estimate;

    const presets = Object.fromEntries(
      Object.entries(presetContent).map(([tier, content]) => [tier, { ...PRESETS[tier], ...content }])
    );

    // Publish the merged tiers on the shared namespace the page already reads
    // from, so the task lists and phase colours can be inspected (and asserted
    // against) the same way the rest of the estimator's data is.
    window.Estimate.presets = presets;

    const $ = (id) => document.getElementById(id);
    let hasAnalysis = false;
    let aiEstimate = null;
    let isDemoAnalysis = false;
    let lastAnalysisResult = null;
    const controls = [$("projectName"), $("startDate"), $("complexity"), $("team"), $("buffer")];

    function selectedTier() {
      return document.querySelector('input[name="tier"]:checked').value;
    }

    function estimateRangeForTier(tier, complexity, team) {
      const aiRangeIsActive = aiEstimate
        && aiEstimate.delivery_level === tier
        && aiEstimate.complexity === $("complexity").value;
      const baseRange = aiRangeIsActive
        ? [aiEstimate.duration_low_weeks, aiEstimate.duration_high_weeks]
        : adjustedRange(presets[tier], complexity, team);
      return baseRange.map((weeks) => Math.ceil(weeks * (aiRangeIsActive ? team.factor : 1) * 2) / 2);
    }

    function readQuery() {
      const state = decodeStateFromQuery(new URLSearchParams(location.search));
      if (state.project) $("projectName").value = state.project;
      if (state.start) $("startDate").value = state.start;
      if (state.tier) $("tier-" + state.tier).checked = true;
      if (state.complexity) $("complexity").value = state.complexity;
      if (state.team) $("team").value = state.team;
      if (state.buffer) $("buffer").value = String(state.buffer);
      hasAnalysis = state.hasAnalysis;
      isDemoAnalysis = state.isDemo;
      if (state.brief) $("projectBrief").value = state.brief.slice(0, 5000);
      if (state.analysis) {
        try {
          applyAnalysis(state.analysis);
        } catch (error) {
          hasAnalysis = false;
        }
      }
    }

    function updateQuery() {
      const queryString = encodeStateToQuery({
        project: $("projectName").value.trim() || "New System",
        start: $("startDate").value,
        tier: selectedTier(),
        complexity: $("complexity").value,
        team: $("team").value,
        buffer: Number($("buffer").value),
        hasAnalysis,
        isDemo: isDemoAnalysis,
        brief: $("projectBrief").value.trim().slice(0, 2000),
        analysis: lastAnalysisResult,
      });
      try {
        history.replaceState(null, "", `${location.pathname}?${queryString}`);
      } catch (error) {
        // Local file previews can block URL updates; hosted copies support them.
      }
    }

    function calculate() {
      const preset = presets[selectedTier()];
      const complexity = complexityOptions[$("complexity").value];
      const team = teamOptions[$("team").value];
      const buffer = Number($("buffer").value);
      const [lowDuration, highDuration] = estimateRangeForTier(selectedTier(), complexity, team);
      const duration = Math.ceil(((lowDuration + highDuration) / 2) * 2) / 2;
      const bufferedDuration = Math.ceil(duration * (1 + buffer / 100) * 2) / 2;
      const safeDuration = Math.max(highDuration, bufferedDuration);
      const startDate = localDate($("startDate").value);
      const target = addDays(startDate, Math.round(duration * 7) - 1);
      const safe = addDays(startDate, Math.round(safeDuration * 7) - 1);
      return { preset, complexity, team, buffer, lowDuration, highDuration, duration, safeDuration, startDate, target, safe, scale: duration / preset.weeks };
    }

    function chartElement(tag, className, text) {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    }

    // The chart is built as real DOM nodes, and its per-row values are written
    // through the CSSOM (element.style.setProperty). A policy without
    // 'unsafe-inline' forbids inline style attributes in markup but still allows
    // CSSOM writes, so custom properties must be set this way.
    function renderChart(estimate) {
      const displayWeeks = Math.ceil(estimate.duration);
      const useMonths = estimate.duration >= 12;
      const tickStep = useMonths ? 4 : displayWeeks <= 14 ? 1 : 2;

      const axis = chartElement("div", "axis");
      axis.style.setProperty("--weeks", String(displayWeeks));
      for (let index = 0; index < displayWeeks; index += 1) {
        const label = index % tickStep === 0
          ? (useMonths ? `Month ${Math.floor(index / 4) + 1}` : `Week ${index + 1}`)
          : "";
        axis.appendChild(chartElement("span", null, label));
      }

      const head = chartElement("div", "chart-head");
      head.append(chartElement("span", null, "Workstream"), axis);

      const rows = estimate.preset.tasks.map((task) => {
        const [phase, name, , baseStart, baseEnd, critical] = task;
        const start = baseStart * estimate.scale;
        const end = Math.min(baseEnd * estimate.scale, estimate.duration);
        const relativeRange = formatRelativeRange(start, end, useMonths);
        const startPercent = (start / displayWeeks) * 100;
        const widthPercent = ((end - start) / displayWeeks) * 100;

        const row = chartElement("div", "task-row");
        if (phaseColors[phase]) row.style.setProperty("--phase-color", phaseColors[phase]);

        const info = chartElement("div", "task-info");
        const infoText = chartElement("div");
        infoText.append(
          chartElement("span", "task-phase", phase),
          chartElement("span", "task-name", name),
          chartElement("span", "mobile-range", relativeRange),
        );
        info.appendChild(infoText);

        const track = chartElement("div", "track");
        track.style.setProperty("--weeks", String(displayWeeks));
        track.setAttribute("aria-label", `${name}: ${relativeRange}`);

        const bar = chartElement("span", critical ? "bar critical" : "bar");
        bar.style.setProperty("--start", `${startPercent}%`);
        bar.style.setProperty("--span", `${widthPercent}%`);
        bar.setAttribute("role", "img");
        bar.setAttribute("aria-label", `${critical ? "Critical path. " : ""}${relativeRange}`);
        track.appendChild(bar);

        row.append(info, track);
        return row;
      });

      $("chart").replaceChildren(head, ...rows);
    }

    function render() {
      if (!$("startDate").value) $("startDate").value = isoDate(nextMonday());
      $("estimateOutput").hidden = !hasAnalysis;
      $("aiIntake").hidden = hasAnalysis && !$("aiResult").hidden;
      const estimate = calculate();
      const project = $("projectName").value.trim() || "New System";

      document.title = `${project} — Delivery Timeline`;
      $("pageTitle").textContent = `${project} Delivery Timeline`;
      $("mvpEstimate").textContent = formatRange(...estimateRangeForTier("mvp", estimate.complexity, estimate.team));
      $("productionEstimate").textContent = formatRange(...estimateRangeForTier("production", estimate.complexity, estimate.team));
      $("scalableEstimate").textContent = formatRange(...estimateRangeForTier("scalable", estimate.complexity, estimate.team));
      $("durationValue").textContent = formatRange(estimate.lowDuration, estimate.highDuration);
      $("durationNote").textContent = `${aiEstimate ? "AI estimate" : "Working plan"} · ${estimate.duration} weeks · ${estimate.preset.name} · ${estimate.team.label}`;
      $("targetDate").textContent = formatDate(estimate.target);
      $("safeDate").textContent = formatDate(estimate.safe);
      $("safeNote").textContent = `Upper estimate or +${estimate.buffer}% contingency`;
      $("timelineCaption").textContent = `${formatDuration(estimate.duration)} working plan · ${estimate.preset.name}`;
      $("includedHeading").textContent = `Included in ${estimate.preset.name}`;
      $("outcomeList").innerHTML = estimate.preset.outcomes.map((item) => `<li>${item}</li>`).join("");
      $("assumptionList").innerHTML = [
        `Team: ${estimate.team.label}`,
        "Requirements approved before build",
        "Feedback within 2 business days",
        "Access and credentials ready when needed",
        "Scope changes estimated separately"
      ].map((item) => `<li>${item}</li>`).join("");

      renderChart(estimate);
      updateQuery();
    }

    function renderAnalysisList(element, items) {
      element.replaceChildren(...items.map((item) => {
        const entry = document.createElement("li");
        entry.textContent = item;
        return entry;
      }));
      const count = document.getElementById(`${element.id}Count`);
      if (count) count.textContent = `(${items.length})`;
      const fold = element.closest("details");
      if (fold) fold.hidden = items.length === 0;
      if (element.id === "aiReasons" && aiEstimate) {
        ["mvp", "production", "scalable"].forEach((tier) => {
          const badge = $("badge-" + tier);
          if (badge) badge.hidden = tier !== aiEstimate.delivery_level;
        });
      }
    }

    const DEMO_DELAY_MS = 900;

    function applyAnalysis(result) {
      isDemoAnalysis = Boolean(result.demo);
      const aiLowDuration = Number(result.duration_low_weeks);
      const aiHighDuration = Number(result.duration_high_weeks);
      if (!Number.isFinite(aiLowDuration) || !Number.isFinite(aiHighDuration) || aiLowDuration > aiHighDuration) {
        throw new Error("The analysis returned an invalid duration estimate. Please try again.");
      }
      aiEstimate = {
        complexity: result.complexity,
        delivery_level: result.delivery_level,
        duration_low_weeks: aiLowDuration,
        duration_high_weeks: aiHighDuration,
        confidence: Math.max(0, Math.min(100, Number(result.confidence) || 0)),
      };
      lastAnalysisResult = result;
      $("complexity").value = result.complexity;
      $("tier-" + result.delivery_level).checked = true;
      if ([10, 15, 20, 30].includes(Number(result.recommended_contingency))) {
        $("buffer").value = String(result.recommended_contingency);
      }
      $("aiDemoPill").hidden = !isDemoAnalysis;
      $("aiDifficulty").textContent = result.complexity;
      $("aiDuration").textContent = formatRange(aiEstimate.duration_low_weeks, aiEstimate.duration_high_weeks);
      $("aiConfidence").textContent = `${result.confidence}%`;
      $("aiBuffer").textContent = `+${result.recommended_contingency}% ${BUFFER_LABELS[result.recommended_contingency] || ""}`.trim();
      $("aiSummary").textContent = result.summary;
      $("aiScope").textContent = result.suggested_scope;
      renderAnalysisList($("aiReasons"), result.reasons);
      renderAnalysisList($("aiRisks"), result.risks);
      renderAnalysisList($("aiMissing"), result.missing_specifications || []);
      $("aiResult").hidden = false;
      hasAnalysis = true;
      render();
    }

    async function analyzeProject() {
      const projectName = $("projectName").value.trim();
      const description = $("projectBrief").value.trim();
      if (projectName.length < 2) {
        $("aiStatus").textContent = "Enter the project name first.";
        $("projectName").focus();
        return;
      }
      if (description.length < 10) {
        $("aiStatus").textContent = "Add at least 10 characters describing the project.";
        $("projectBrief").focus();
        return;
      }

      if (location.protocol === "file:") {
        runDemoAnalysis();
        return;
      }

      const button = $("analyzeProject");
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      button.textContent = "Analyzing…";
      $("aiStatus").classList.add("loading");
      $("aiStatus").textContent = "Analyzing…";

      try {
        const response = await fetch("/api/analyze", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({
            project_name: projectName,
            description,
            ...(savedAiKey() ? { gemini_key: savedAiKey() } : {})
          })
        });
        const result = await response.json();
        if (!response.ok && result.code === "invalid_key" && savedAiKey()) {
          // The saved backup key was rejected (expired or revoked): forget it and ask for a new one.
          forgetAiKey("Your saved Gemini key no longer works — it may have expired. Paste a new key.");
        }
        if (!response.ok) throw new Error(result.error || "Analysis failed.");

        applyAnalysis(result);
        $("aiStatus").classList.remove("loading");
        $("aiStatus").textContent = description.length < 40
          ? "Applied — review missing details below."
          : "Applied to the timeline.";
        if (isDemoAnalysis) $("aiStatus").textContent = "Demo analysis applied — not sent to Gemini.";
        render();
      } catch (error) {
        $("aiStatus").classList.remove("loading");
        $("aiStatus").textContent = error.message || "Unable to analyze the project.";
      } finally {
        button.disabled = false;
        button.removeAttribute("aria-busy");
        button.textContent = "Analyze project";
      }
    }

    async function runDemoAnalysis() {
      const projectName = $("projectName").value.trim();
      const description = $("projectBrief").value.trim();
      if (projectName.length < 2) {
        $("aiStatus").textContent = "Enter the project name first.";
        $("projectName").focus();
        return;
      }
      if (description.length < 10) {
        $("aiStatus").textContent = "Add at least 10 characters describing the project.";
        $("projectBrief").focus();
        return;
      }
      const button = $("demoAnalysis");
      button.disabled = true;
      button.textContent = "Analyzing…";
      $("aiStatus").classList.add("loading");
      $("aiStatus").textContent = "Analyzing (local demo)…";
      await new Promise((resolve) => setTimeout(resolve, DEMO_DELAY_MS));
      try {
        applyAnalysis(demoAnalysis(projectName, description));
        $("aiStatus").classList.remove("loading");
        $("aiStatus").textContent = "Demo analysis applied — not sent to Gemini.";
      } catch (error) {
        $("aiStatus").classList.remove("loading");
        $("aiStatus").textContent = error.message || "Demo analysis failed.";
      } finally {
        button.disabled = false;
        button.textContent = "Try demo analysis";
      }
    }

    function editProject() {
      hasAnalysis = false;
      aiEstimate = null;
      isDemoAnalysis = false;
      lastAnalysisResult = null;
      $("aiDemoPill").hidden = true;
      ["mvp", "production", "scalable"].forEach((tier) => { $("badge-" + tier).hidden = true; });
      $("aiResult").hidden = true;
      $("aiIntake").hidden = false;
      $("aiStatus").classList.remove("loading");
      $("aiStatus").textContent = "Update the project details, then analyze again.";
      render();
      $("projectName").focus();
    }

    function svgElement(tag, attributes) {
      const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
      return element;
    }

    function buildGanttSvg(estimate) {
      const labelWidth = 250;
      const trackWidth = 920;
      const rowHeight = 38;
      const headHeight = 46;
      const displayWeeks = Math.ceil(estimate.duration);
      const useMonths = estimate.duration >= 12;
      const width = labelWidth + trackWidth;
      const height = headHeight + estimate.preset.tasks.length * rowHeight;
      const phaseFill = {
        Planning: "#2563eb", Design: "#7c3aed", Build: "#0891b2",
        Assurance: "#d97706", Release: "#059669",
      };
      const svg = svgElement("svg", {
        viewBox: `0 0 ${width} ${height}`,
        width,
        height,
        xmlns: "http://www.w3.org/2000/svg",
      });
      for (let week = 0; week <= displayWeeks; week++) {
        const x = labelWidth + (week / displayWeeks) * trackWidth;
        svg.appendChild(svgElement("line", { x1: x, y1: headHeight - 10, x2: x, y2: height, stroke: "#e4e4e7", "stroke-width": 1 }));
      }
      for (let week = 0; week < displayWeeks; week++) {
        if (useMonths && week % 4 !== 0) continue;
        if (!useMonths && displayWeeks > 14 && week % 2 !== 0) continue;
        const text = svgElement("text", { x: labelWidth + (week / displayWeeks) * trackWidth + 5, y: 18, "font-size": 11, fill: "#71717a", "font-family": "Arial, sans-serif" });
        text.textContent = useMonths ? `Month ${Math.floor(week / 4) + 1}` : `Week ${week + 1}`;
        svg.appendChild(text);
      }
      estimate.preset.tasks.forEach((task, index) => {
        const [phase, name, , baseStart, baseEnd, critical] = task;
        const y = headHeight + index * rowHeight;
        svg.appendChild(svgElement("line", { x1: 0, y1: y, x2: width, y2: y, stroke: "#e4e4e7", "stroke-width": 1 }));
        const phaseText = svgElement("text", { x: 0, y: y + 15, "font-size": 9, fill: "#71717a", "font-family": "Arial, sans-serif", "font-weight": "bold", "letter-spacing": "0.06em" });
        phaseText.textContent = phase.toUpperCase();
        svg.appendChild(phaseText);
        const nameText = svgElement("text", { x: 0, y: y + 30, "font-size": 12, fill: "#09090b", "font-family": "Arial, sans-serif", "font-weight": "600" });
        nameText.textContent = name;
        svg.appendChild(nameText);
        const start = baseStart * estimate.scale;
        const end = Math.min(baseEnd * estimate.scale, estimate.duration);
        const barX = labelWidth + (start / displayWeeks) * trackWidth;
        const barWidth = Math.max(((end - start) / displayWeeks) * trackWidth, 8);
        svg.appendChild(svgElement("rect", { x: barX, y: y + 9, width: barWidth, height: 20, rx: 5, fill: phaseFill[phase] || "#09090b" }));
        if (critical) {
          svg.appendChild(svgElement("circle", { cx: barX + barWidth - 10, cy: y + 19, r: 3, fill: "#ffffff" }));
        }
      });
      return { svg, width, height };
    }

    async function exportPng() {
      const button = $("exportPng");
      button.disabled = true;
      button.textContent = "Exporting…";
      try {
        const estimate = calculate();
        const project = $("projectName").value.trim() || "New System";
        const scale = 2;
        const width = 1200;
        const { svg, width: svgWidth, height: svgHeight } = buildGanttSvg(estimate);
        const chartWidth = width - 80;
        const chartHeight = Math.round(svgHeight * (chartWidth / svgWidth));
        const canvas = document.createElement("canvas");
        canvas.width = width * scale;
        canvas.height = (180 + chartHeight + 64) * scale;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas is not supported in this browser.");
        ctx.scale(scale, scale);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, 180 + chartHeight + 64);
        ctx.fillStyle = "#09090b";
        ctx.font = "700 26px Arial, sans-serif";
        ctx.fillText(`${project} — Delivery Estimate`, 40, 56);
        ctx.fillStyle = "#71717a";
        ctx.font = "12px Arial, sans-serif";
        ctx.fillText(`Generated ${formatDate(new Date())} · planning estimate, not a fixed-price commitment`, 40, 78);
        const stats = [
          ["Delivery level", estimate.preset.name],
          ["Duration", formatRange(estimate.lowDuration, estimate.highDuration)],
          ["Target date", formatDate(estimate.target)],
          ["Safe date", formatDate(estimate.safe)],
        ];
        stats.forEach(([label, value], index) => {
          const x = 40 + index * 285;
          ctx.fillStyle = "#f4f4f5";
          ctx.fillRect(x, 96, 265, 62);
          ctx.fillStyle = "#71717a";
          ctx.font = "700 10px Arial, sans-serif";
          ctx.fillText(label.toUpperCase(), x + 14, 116);
          ctx.fillStyle = "#09090b";
          ctx.font = "700 20px Arial, sans-serif";
          ctx.fillText(value, x + 14, 144);
        });
        const image = await new Promise((resolve) => {
          const element = new Image();
          element.onload = () => resolve(element);
          element.onerror = () => resolve(null);
          element.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
        });
        if (!image) throw new Error("Unable to render the chart.");
        ctx.drawImage(image, 40, 180, chartWidth, chartHeight);
        ctx.fillStyle = "#71717a";
        ctx.font = "11px Arial, sans-serif";
        ctx.fillText(`Team: ${estimate.team.label} · Complexity: ${estimate.complexity.label} · Contingency +${estimate.buffer}% · White dot marks critical path`, 40, 180 + chartHeight + 40);
        const link = document.createElement("a");
        const slug = project.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "delivery-estimate";
        link.download = `${slug}-estimate.png`;
        link.href = canvas.toDataURL("image/png");
        link.click();
      } catch (error) {
        button.textContent = "Export failed";
        setTimeout(() => { button.textContent = "Export PNG"; }, 2000);
        return;
      } finally {
        button.disabled = false;
        if (button.textContent === "Exporting…") button.textContent = "Export PNG";
      }
      button.textContent = "Export PNG";
    }

    controls.forEach((control) => control.addEventListener("input", render));
    document.querySelectorAll('input[name="tier"]').forEach((control) => control.addEventListener("change", render));
    // ---------- Add AI key (backup Gemini key, kept in this browser only) ----------
    const AI_KEY_STORE = "pde_gemini_key";
    function savedAiKey() {
      try { return localStorage.getItem(AI_KEY_STORE) || ""; } catch (error) { return ""; }
    }
    function showAiKeyState(message, warn) {
      const has = Boolean(savedAiKey());
      $("addAiKey").classList.toggle("has-key", has);
      $("addAiKey").textContent = has ? "AI key saved" : "Add AI key";
      $("removeAiKey").hidden = !has;
      $("aiKeyInput").placeholder = has ? "Paste a new key to replace the saved one" : "Paste a new Gemini API key";
      $("aiKeyNote").classList.toggle("warn", Boolean(warn));
      $("aiKeyNote").textContent = message || (has
        ? "A key is saved in this browser and is used instead of the server key. It is never shown on the page."
        : "Use this if the analysis stops working. The key is kept in this browser only, never shown on the page, and used instead of the server key.");
    }
    function forgetAiKey(message) {
      try { localStorage.removeItem(AI_KEY_STORE); } catch (error) { /* storage blocked */ }
      $("aiKeyPanel").hidden = false;
      $("addAiKey").setAttribute("aria-expanded", "true");
      showAiKeyState(message, true);
    }
    $("addAiKey").addEventListener("click", () => {
      const open = $("aiKeyPanel").hidden;
      $("aiKeyPanel").hidden = !open;
      $("addAiKey").setAttribute("aria-expanded", String(open));
      if (open) $("aiKeyInput").focus();
    });
    $("saveAiKey").addEventListener("click", () => {
      const key = $("aiKeyInput").value.trim();
      if (!key) {
        showAiKeyState("Paste a Gemini API key first.", true);
        $("aiKeyInput").focus();
        return;
      }
      try { localStorage.setItem(AI_KEY_STORE, key); } catch (error) {
        showAiKeyState("This browser blocked saving the key.", true);
        return;
      }
      $("aiKeyInput").value = "";
      showAiKeyState("Key saved. Analyze project now uses it.");
    });
    $("aiKeyInput").addEventListener("keydown", (event) => { if (event.key === "Enter") $("saveAiKey").click(); });
    $("removeAiKey").addEventListener("click", () => {
      try { localStorage.removeItem(AI_KEY_STORE); } catch (error) { /* storage blocked */ }
      showAiKeyState("Saved key removed. The server key is used again.");
    });
    showAiKeyState();

    $("analyzeProject").addEventListener("click", analyzeProject);
    $("exportPng").addEventListener("click", exportPng);
    $("demoAnalysis").addEventListener("click", runDemoAnalysis);
    $("editProject").addEventListener("click", editProject);

    readQuery();
    render();
