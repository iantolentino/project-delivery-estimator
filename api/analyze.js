const Estimate = require("../lib/estimate.js");

// Single source of truth: these enums, the allowed contingency values, and the
// duration guardrails all come from lib/estimate.js, so the serverless function
// and the browser validator cannot drift apart.
const ALLOWED_COMPLEXITY = new Set(Object.keys(Estimate.COMPLEXITY_OPTIONS));
const ALLOWED_LEVELS = new Set(Object.keys(Estimate.PRESETS));
const DELIVERY_LABELS = {
  mvp: "MVP recommended",
  production: "Production-ready recommended",
  scalable: "Scalable recommended",
};
const CONTINGENCY_OPTIONS = new Set(Estimate.BUFFER_OPTIONS);
const DURATION_BOUNDS = Estimate.DURATION_BOUNDS;

// ---- Rate limiting ----
// This window lives in the memory of a single serverless instance, so it is a
// courtesy throttle rather than a hard guarantee: instances do not share state
// and a cold start clears it. It is bounded so a long-lived instance cannot grow
// without limit, and it is only charged once a request is known to be valid and
// non-cross-site, so malformed traffic cannot exhaust a caller's allowance.
// A durable limit needs a shared store (for example Vercel KV or Upstash Redis).

const RATE_LIMIT_WINDOW_MS = 3_600_000;
const RATE_LIMIT_MAX_REQUESTS = 10;
const RATE_LIMIT_MAX_CLIENTS = 5_000;

const buckets = globalThis.__deliveryEstimatorRateBuckets || new Map();
globalThis.__deliveryEstimatorRateBuckets = buckets;

function send(response, status, payload) {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("X-Content-Type-Options", "nosniff");
  return response.status(status).json(payload);
}

function cleanList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item).trim().slice(0, 220))
    .filter(Boolean)
    .slice(0, 5);
}

function clientKey(request) {
  const forwarded = String(request.headers["x-forwarded-for"] || "");
  const first = forwarded.split(",")[0].trim();
  return first || String(request.headers["x-real-ip"] || "").trim() || "unknown";
}

function isRateLimited(request) {
  const client = clientKey(request);
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const recent = (buckets.get(client) || []).filter((time) => time > cutoff);

  if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
    buckets.set(client, recent);
    return true;
  }

  recent.push(now);
  buckets.set(client, recent);

  // Drop clients whose window has fully expired so the map cannot grow forever.
  if (buckets.size > RATE_LIMIT_MAX_CLIENTS) {
    for (const [key, times] of buckets) {
      const kept = times.filter((time) => time > cutoff);
      if (kept.length === 0) buckets.delete(key);
      else buckets.set(key, kept);
    }
  }
  return false;
}

// Browsers send Sec-Fetch-Site, but it can be absent (older clients, some
// proxies) and the header is client-controlled, so Origin is checked as well and
// compared against the Host the request actually arrived on.
function isCrossSite(request) {
  const site = String(request.headers["sec-fetch-site"] || "").toLowerCase();
  if (site && !["same-origin", "same-site", "none"].includes(site)) return true;

  const origin = String(request.headers.origin || "").trim();
  if (!origin) return false;
  try {
    return new URL(origin).host !== String(request.headers.host || "").trim();
  } catch (error) {
    return true;
  }
}


module.exports = async function handler(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return send(response, 405, { error: "Only POST requests are allowed." });
  }

  if (isCrossSite(request)) {
    return send(response, 403, { error: "Cross-site requests are not allowed." });
  }

  let body;
  try {
    body = typeof request.body === "string" ? JSON.parse(request.body) : request.body || {};
  } catch (error) {
    return send(response, 400, { error: "Invalid JSON request." });
  }
  const projectName = String(body.project_name || "").trim().slice(0, 80);
  const description = String(body.description || "").trim();
  if (projectName.length < 2) {
    return send(response, 422, { error: "Enter a project name." });
  }
  if (description.length < 10 || description.length > 5000) {
    return send(response, 422, { error: "Describe the project using 10 to 5,000 characters." });
  }

  // Optional backup key from the page's "Add AI key" button. Used for this one
  // request only; never stored or logged.
  const visitorKey = typeof body.gemini_key === "string" ? body.gemini_key.trim() : "";
  if (visitorKey && (visitorKey.length > 200 || !/^[A-Za-z0-9_\-.]+$/.test(visitorKey))) {
    return send(response, 401, { error: "That Gemini API key is not valid. Paste a new key.", code: "invalid_key" });
  }
  const apiKey = visitorKey || String(process.env.GEMINI_API_KEY || "").trim();
  const model = String(process.env.GEMINI_MODEL || "gemini-3.6-flash").trim();
  if (!apiKey) {
    return send(response, 503, { error: "Gemini is not configured on the server." });
  }

  // Charged only once the request is well formed, non-cross-site, and the service
  // is configured, so malformed or hostile traffic cannot burn the allowance.
  if (isRateLimited(request)) {
    return send(response, 429, { error: "Hourly AI analysis limit reached. Please try again later." });
  }

  const schema = {
    type: "object",
    properties: {
      complexity: { type: "string", enum: [...ALLOWED_COMPLEXITY] },
      delivery_level: { type: "string", enum: [...ALLOWED_LEVELS] },
      confidence: { type: "integer", minimum: 0, maximum: 100 },
      duration_low_weeks: { type: "number", minimum: Estimate.DURATION_LIMITS.min, maximum: Estimate.DURATION_LIMITS.max },
      duration_high_weeks: { type: "number", minimum: Estimate.DURATION_LIMITS.min, maximum: Estimate.DURATION_LIMITS.max },
      recommended_contingency: { type: "integer", enum: [...CONTINGENCY_OPTIONS].sort((a, b) => a - b) },
      summary: { type: "string" },
      reasons: { type: "array", items: { type: "string" }, minItems: 2, maxItems: Estimate.ANALYSIS_LIMITS.listItems },
      risks: { type: "array", items: { type: "string" }, minItems: 2, maxItems: Estimate.ANALYSIS_LIMITS.listItems },
      missing_specifications: { type: "array", items: { type: "string" }, minItems: 2, maxItems: Estimate.ANALYSIS_LIMITS.listItems },
      suggested_scope: { type: "string" },
    },
    required: ["complexity", "delivery_level", "confidence", "duration_low_weeks", "duration_high_weeks", "recommended_contingency", "summary", "reasons", "risks", "missing_specifications", "suggested_scope"],
  };

  const instructions = `You are a senior software estimator helping a solo developer assess a proposed information system.
Classify complexity as exactly simple, standard, or complex. Recommend exactly one delivery level: mvp, production, or scalable.
Consider workflows, user roles, integrations, data sensitivity, payments, real-time features, mobile or offline needs, reporting, migration, compliance, expected scale, and ambiguity. Identify 2 to 5 missing specifications that could materially change the estimate; do not invent answers for unknowns.
Be conservative and never promise a deadline. Short specifications are allowed, but missing detail should lower confidence and be called out in missing_specifications. Estimate duration_low_weeks and duration_high_weeks for a solo developer before any team-size adjustment. Use these realistic guardrails: MVP is normally 10-14 weeks, production-ready is normally 16-24 weeks (4-6 months), and scalable is normally 24-40 weeks (6-10 months). A simple scope may be lower but never below 8.5, 13.5, or 20.5 weeks respectively; a complex scope may be higher but never above 17.5, 30, or 50 weeks respectively. Choose recommended_contingency as 10 for stable, 15 for normal, 20 for evolving, or 30 for high-uncertainty scope.
Return concise, client-safe language in the requested JSON schema.`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);

  try {
    const geminiResponse = await fetch("https://generativelanguage.googleapis.com/v1/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        model,
        input: `${instructions}\n\nProject: ${projectName}\n\nSpecification:\n${description}`,
        // The documented form is a single ResponseFormat object (an array is also
        // accepted). `store: false` keeps client project briefs out of the stored
        // interaction history, which the Interactions API keeps by default.
        response_format: { type: "text", mime_type: "application/json", schema },
        store: false,
      }),
      signal: controller.signal,
    });

    const rawBody = await geminiResponse.text();
    let geminiPayload = null;
    try {
      geminiPayload = JSON.parse(rawBody);
    } catch (error) {
      geminiPayload = null;
    }

    if (!geminiResponse.ok) {
      const detail = geminiPayload?.error?.message || rawBody.slice(0, 300) || "Unknown error";
      console.error("Gemini analysis failed", geminiResponse.status, detail);
      if (geminiResponse.status === 429) {
        return send(response, 502, { error: "Gemini quota or rate limit reached. Please try again later." });
      }
      if (visitorKey && (geminiResponse.status === 401 || geminiResponse.status === 403 || (geminiResponse.status === 400 && /api.?key/i.test(detail)))) {
        return send(response, 401, { error: "Gemini rejected your saved API key. Paste a new key.", code: "invalid_key" });
      }
      if (geminiResponse.status === 401 || geminiResponse.status === 403) {
        return send(response, 502, { error: "Gemini rejected the API key. Check GEMINI_API_KEY for this deployment." });
      }
      if (geminiResponse.status === 404) {
        return send(response, 502, { error: `The configured Gemini model is unavailable. Check GEMINI_MODEL (currently "${model}").` });
      }
      if (geminiResponse.status === 400) {
        return send(response, 502, { error: "Gemini rejected the analysis request. Check the server logs for the response detail." });
      }
      return send(response, 502, { error: "Gemini could not complete the analysis. Check the API key, model, and account limits." });
    }

    if (!geminiPayload) {
      console.error("Gemini returned a non-JSON response", geminiResponse.status);
      return send(response, 502, { error: "Gemini returned an unreadable response. Please try again." });
    }

    // Read only the LAST model_output step. Gemini may emit more than one (for
    // example a prose preamble followed by the JSON), and joining every text part
    // in the interaction would concatenate that preamble onto the payload and make
    // JSON.parse throw.
    const outputSteps = (geminiPayload.steps || []).filter((step) => step.type === "model_output");
    const content = (outputSteps.at(-1)?.content || [])
      .filter((part) => part.type === "text")
      .map((part) => part.text || "")
      .join("");

    let analysis;
    try {
      analysis = JSON.parse(content);
    } catch (error) {
      console.error("Gemini returned content that is not JSON", content.slice(0, 300));
      return send(response, 502, { error: "Gemini returned an unreadable recommendation. Please try again." });
    }
    const complexity = String(analysis.complexity || "").toLowerCase();
    const deliveryLevel = String(analysis.delivery_level || "").toLowerCase();
    const reasons = cleanList(analysis.reasons);
    const risks = cleanList(analysis.risks);
    const missingSpecifications = cleanList(analysis.missing_specifications);
    const durationBounds = DURATION_BOUNDS[deliveryLevel];
    const rawLowDuration = Number(analysis.duration_low_weeks);
    const rawHighDuration = Number(analysis.duration_high_weeks);
    const recommendedContingency = Number(analysis.recommended_contingency);

    if (!ALLOWED_COMPLEXITY.has(complexity) || !ALLOWED_LEVELS.has(deliveryLevel) || !durationBounds || !Number.isFinite(rawLowDuration) || !Number.isFinite(rawHighDuration) || rawLowDuration > rawHighDuration || !CONTINGENCY_OPTIONS.has(recommendedContingency) || reasons.length < 2 || risks.length < 2 || missingSpecifications.length < 2) {
      return send(response, 502, { error: "Gemini returned an incomplete recommendation. Please try again." });
    }

    const roundHalf = (value) => Math.round(value * 2) / 2;
    const lowDuration = roundHalf(Math.max(durationBounds[0], Math.min(durationBounds[1], rawLowDuration)));
    const highDuration = roundHalf(Math.max(lowDuration, Math.min(durationBounds[1], rawHighDuration)));

    return send(response, 200, {
      complexity,
      delivery_level: deliveryLevel,
      delivery_label: DELIVERY_LABELS[deliveryLevel],
      confidence: Math.max(0, Math.min(100, Number.parseInt(analysis.confidence, 10) || 0)),
      duration_low_weeks: lowDuration,
      duration_high_weeks: highDuration,
      recommended_contingency: recommendedContingency,
      summary: String(analysis.summary || "").trim().slice(0, 600),
      reasons,
      risks,
      missing_specifications: missingSpecifications,
      suggested_scope: String(analysis.suggested_scope || "").trim().slice(0, 800),
    });
  } catch (error) {
    console.error("Gemini analysis request failed", error?.name || "Error");
    return send(response, 502, { error: "Unable to reach Gemini. Please try again." });
  } finally {
    clearTimeout(timeout);
  }
};
