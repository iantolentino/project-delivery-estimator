"use strict";

// Tests for the serverless Gemini handler. Nothing here performs a network call:
// `globalThis.fetch` is replaced with a stub for every test and restored after.

const test = require("node:test");
const assert = require("node:assert/strict");
const Estimate = require("../lib/estimate.js");

process.env.GEMINI_API_KEY = "test-key";
process.env.GEMINI_MODEL = "test-model";

const HANDLER_PATH = require.resolve("../api/analyze.js");

// The handler caches its rate-limit buckets on globalThis, so a fresh module
// instance is loaded whenever a test needs an empty window.
function freshHandler() {
  delete globalThis.__deliveryEstimatorRateBuckets;
  delete require.cache[HANDLER_PATH];
  return require(HANDLER_PATH);
}

let ipCounter = 0;
function nextIp() {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

function mockResponse() {
  return {
    statusCode: null,
    headers: {},
    payload: undefined,
    setHeader(key, value) {
      this.headers[String(key).toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
}

function mockRequest({ method = "POST", body = {}, headers = {} } = {}) {
  return {
    method,
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { host: "estimator.example", "x-forwarded-for": nextIp(), ...headers },
  };
}

const VALID_ANALYSIS = {
  complexity: "complex",
  delivery_level: "scalable",
  confidence: 78,
  duration_low_weeks: 26,
  duration_high_weeks: 38,
  recommended_contingency: 20,
  summary: "A complex build.",
  reasons: ["Payments add time", "Integrations add time"],
  risks: ["Scope growth", "Third-party delays"],
  missing_specifications: ["User counts", "Report formats"],
  suggested_scope: "Core workflows and reporting.",
};

function geminiBody(analysis = VALID_ANALYSIS) {
  return {
    steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(analysis) }] }],
  };
}

// Replaces fetch and records every call. Returns { calls, restore }.
function stubFetch(responder) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return responder(calls.length);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function okResponse(payload) {
  return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
}

function errorResponse(status, payload) {
  return { ok: false, status, text: async () => JSON.stringify(payload) };
}

const VALID_BODY = { project_name: "Branch Inventory", description: "A web-based inventory system with roles and reports." };

test("rejects non-POST requests with 405 and an Allow header", async () => {
  const handler = freshHandler();
  const response = mockResponse();
  await handler(mockRequest({ method: "GET" }), response);
  assert.equal(response.statusCode, 405);
  assert.equal(response.headers.allow, "POST");
});

test("rejects a cross-site Sec-Fetch-Site value", async () => {
  const handler = freshHandler();
  const response = mockResponse();
  await handler(mockRequest({ body: VALID_BODY, headers: { "sec-fetch-site": "cross-site" } }), response);
  assert.equal(response.statusCode, 403);
});

test("rejects an Origin that does not match the Host", async () => {
  const handler = freshHandler();
  const response = mockResponse();
  await handler(mockRequest({ body: VALID_BODY, headers: { origin: "https://evil.example" } }), response);
  assert.equal(response.statusCode, 403);
});

test("allows a same-origin request that omits Sec-Fetch-Site", async () => {
  const handler = freshHandler();
  const { restore } = stubFetch(() => okResponse(geminiBody()));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY, headers: { origin: "https://estimator.example" } }), response);
    assert.equal(response.statusCode, 200);
  } finally {
    restore();
  }
});

test("rejects malformed JSON with 400", async () => {
  const handler = freshHandler();
  const response = mockResponse();
  await handler(mockRequest({ body: "{not json" }), response);
  assert.equal(response.statusCode, 400);
});

test("validates the project name and description length", async () => {
  const handler = freshHandler();

  const shortName = mockResponse();
  await handler(mockRequest({ body: { project_name: "A", description: "long enough description" } }), shortName);
  assert.equal(shortName.statusCode, 422);

  const shortDescription = mockResponse();
  await handler(mockRequest({ body: { project_name: "Valid", description: "short" } }), shortDescription);
  assert.equal(shortDescription.statusCode, 422);

  const longDescription = mockResponse();
  await handler(mockRequest({ body: { project_name: "Valid", description: "d".repeat(5001) } }), longDescription);
  assert.equal(longDescription.statusCode, 422);
});

test("returns 503 when the API key is not configured", async () => {
  const handler = freshHandler();
  const saved = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);
    assert.equal(response.statusCode, 503);
  } finally {
    process.env.GEMINI_API_KEY = saved;
  }
});

test("sends the documented Interactions request and normalizes a good reply", async () => {
  const handler = freshHandler();
  const { calls, restore } = stubFetch(() => okResponse(geminiBody()));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);

    assert.equal(response.statusCode, 200);
    assert.equal(response.payload.complexity, "complex");
    assert.equal(response.payload.delivery_level, "scalable");
    assert.equal(response.payload.delivery_label, "Scalable recommended");
    assert.equal(response.payload.duration_low_weeks, 26);
    assert.equal(response.payload.duration_high_weeks, 38);
    assert.equal(response.payload.recommended_contingency, 20);

    // Contract checks for the v1 Interactions API.
    const [call] = calls;
    assert.equal(call.url, "https://generativelanguage.googleapis.com/v1/interactions");
    assert.equal(call.options.method, "POST");
    assert.equal(call.options.headers["x-goog-api-key"], "test-key");
    assert.equal(call.body.model, "test-model");
    assert.match(call.body.input, /Branch Inventory/);
    assert.equal(call.body.store, false, "stored interactions must be opted out");
    assert.ok(!Array.isArray(call.body.response_format), "response_format should be the documented object form");
    assert.equal(call.body.response_format.type, "text");
    assert.equal(call.body.response_format.mime_type, "application/json");
    assert.equal(call.body.response_format.schema.type, "object");
    assert.ok(call.body.response_format.schema.required.includes("delivery_level"));
  } finally {
    restore();
  }
});

test("the JSON schema derives its enums and limits from lib/estimate.js", async () => {
  const handler = freshHandler();
  const { calls, restore } = stubFetch(() => okResponse(geminiBody()));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);

    const { properties } = calls[0].body.response_format.schema;
    assert.deepEqual(properties.complexity.enum, Object.keys(Estimate.COMPLEXITY_OPTIONS));
    assert.deepEqual(properties.delivery_level.enum, Object.keys(Estimate.PRESETS));
    assert.deepEqual(properties.recommended_contingency.enum, [...Estimate.BUFFER_OPTIONS].sort((a, b) => a - b));
    assert.equal(properties.duration_low_weeks.minimum, Estimate.DURATION_LIMITS.min);
    assert.equal(properties.duration_high_weeks.maximum, Estimate.DURATION_LIMITS.max);
    for (const key of ["reasons", "risks", "missing_specifications"]) {
      assert.equal(properties[key].maxItems, Estimate.ANALYSIS_LIMITS.listItems, `${key}.maxItems`);
    }
    assert.deepEqual(
      [...calls[0].body.response_format.schema.required].sort(),
      ["complexity", "confidence", "delivery_level", "duration_high_weeks", "duration_low_weeks",
        "missing_specifications", "reasons", "recommended_contingency", "risks", "suggested_scope", "summary"],
    );
  } finally {
    restore();
  }
});

test("reads only the last model_output step, ignoring a prose preamble", async () => {
  const handler = freshHandler();
  const { restore } = stubFetch(() => okResponse({
    steps: [
      { type: "thinking", content: [{ type: "text", text: "Considering the requirements..." }] },
      { type: "model_output", content: [{ type: "text", text: "Here is the recommendation you asked for:" }] },
      { type: "model_output", content: [{ type: "text", text: JSON.stringify(VALID_ANALYSIS) }] },
    ],
  }));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.payload.delivery_level, "scalable");
  } finally {
    restore();
  }
});

test("clamps a reply whose durations fall outside the tier guardrails", async () => {
  const handler = freshHandler();
  const { restore } = stubFetch(() => okResponse(geminiBody({ ...VALID_ANALYSIS, duration_low_weeks: 5, duration_high_weeks: 900 })));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);
    assert.equal(response.statusCode, 200);
    // scalable bounds are [20.5, 50]
    assert.equal(response.payload.duration_low_weeks, 20.5);
    assert.equal(response.payload.duration_high_weeks, 50);
  } finally {
    restore();
  }
});

test("rejects an incomplete recommendation with 502", async () => {
  const handler = freshHandler();
  const { restore } = stubFetch(() => okResponse(geminiBody({ ...VALID_ANALYSIS, reasons: ["only one"] })));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);
    assert.equal(response.statusCode, 502);
  } finally {
    restore();
  }
});

test("reports a non-JSON model reply as unreadable rather than unreachable", async () => {
  const handler = freshHandler();
  const { restore } = stubFetch(() => okResponse({ steps: [{ type: "model_output", content: [{ type: "text", text: "not json at all" }] }] }));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);
    assert.equal(response.statusCode, 502);
    assert.match(response.payload.error, /unreadable recommendation/i);
  } finally {
    restore();
  }
});

test("maps upstream status codes to actionable messages", async () => {
  const cases = [
    [429, /quota or rate limit/i],
    [401, /API key/i],
    [404, /GEMINI_MODEL/],
  ];
  for (const [status, pattern] of cases) {
    const handler = freshHandler();
    const { restore } = stubFetch(() => errorResponse(status, { error: { message: "upstream detail" } }));
    try {
      const response = mockResponse();
      await handler(mockRequest({ body: VALID_BODY }), response);
      assert.equal(response.statusCode, 502);
      assert.match(response.payload.error, pattern);
    } finally {
      restore();
    }
  }
});

test("survives an upstream body that is not JSON", async () => {
  const handler = freshHandler();
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 502, text: async () => "<html>Bad Gateway</html>" });
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);
    assert.equal(response.statusCode, 502);
  } finally {
    globalThis.fetch = original;
  }
});

test("rate limits valid requests after the hourly allowance", async () => {
  const handler = freshHandler();
  const { calls, restore } = stubFetch(() => okResponse(geminiBody()));
  const headers = { "x-forwarded-for": "198.51.100.7" };
  try {
    for (let index = 0; index < 10; index += 1) {
      const response = mockResponse();
      await handler(mockRequest({ body: VALID_BODY, headers }), response);
      assert.equal(response.statusCode, 200, `request ${index + 1} should succeed`);
    }
    const limited = mockResponse();
    await handler(mockRequest({ body: VALID_BODY, headers }), limited);
    assert.equal(limited.statusCode, 429);
    assert.equal(calls.length, 10, "the limited request must not reach Gemini");
  } finally {
    restore();
  }
});

test("malformed requests do not consume the hourly allowance", async () => {
  const handler = freshHandler();
  const { restore } = stubFetch(() => okResponse(geminiBody()));
  const headers = { "x-forwarded-for": "198.51.100.8" };
  try {
    for (let index = 0; index < 15; index += 1) {
      const response = mockResponse();
      await handler(mockRequest({ body: "{broken", headers }), response);
      assert.equal(response.statusCode, 400);
    }
    const valid = mockResponse();
    await handler(mockRequest({ body: VALID_BODY, headers }), valid);
    assert.equal(valid.statusCode, 200, "rejected requests must not burn the quota");
  } finally {
    restore();
  }
});

test("rate-limit buckets do not grow without bound", async () => {
  const handler = freshHandler();
  const { restore } = stubFetch(() => okResponse(geminiBody()));
  try {
    for (let index = 0; index < 60; index += 1) {
      const response = mockResponse();
      await handler(mockRequest({ body: VALID_BODY, headers: { "x-forwarded-for": `10.0.0.${index}` } }), response);
      assert.equal(response.statusCode, 200);
    }
    const buckets = globalThis.__deliveryEstimatorRateBuckets;
    assert.ok(buckets instanceof Map);
    assert.equal(buckets.size, 60);
    // Every tracked client is still inside its window, so nothing is stale yet.
    for (const times of buckets.values()) assert.equal(times.length, 1);
  } finally {
    restore();
  }
});

test("the response carries the no-store and nosniff headers", async () => {
  const handler = freshHandler();
  const { restore } = stubFetch(() => okResponse(geminiBody()));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.match(response.headers["content-type"], /application\/json/);
  } finally {
    restore();
  }
});

// ---------- Backup key from the page's "Add AI key" button ----------

test("uses the visitor's saved key instead of the server key", async () => {
  const handler = freshHandler();
  const { calls, restore } = stubFetch(() => okResponse(geminiBody()));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: { ...VALID_BODY, gemini_key: "AIzaVisitorKey_123-abc" } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(calls[0].options.headers["x-goog-api-key"], "AIzaVisitorKey_123-abc");
    assert.equal(calls[0].body.gemini_key, undefined, "the key is never forwarded in the Gemini body");
  } finally {
    restore();
  }
});

test("works with a visitor key even when the server key is missing", async () => {
  const saved = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const handler = freshHandler();
  const { calls, restore } = stubFetch(() => okResponse(geminiBody()));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: { ...VALID_BODY, gemini_key: "AIzaVisitorKey" } }), response);
    assert.equal(response.statusCode, 200);
    assert.equal(calls.length, 1);
  } finally {
    restore();
    process.env.GEMINI_API_KEY = saved;
  }
});

test("reports a rejected visitor key as invalid_key so the page asks for a new one", async () => {
  for (const [status, message] of [[401, "unauthorized"], [403, "forbidden"], [400, "API key not valid. Please pass a valid API key."]]) {
    const handler = freshHandler();
    const { restore } = stubFetch(() => errorResponse(status, { error: { message } }));
    try {
      const response = mockResponse();
      await handler(mockRequest({ body: { ...VALID_BODY, gemini_key: "AIzaExpiredKey" } }), response);
      assert.equal(response.statusCode, 401, `status ${status}`);
      assert.equal(response.payload.code, "invalid_key");
      assert.doesNotMatch(JSON.stringify(response.payload), /AIzaExpiredKey/);
    } finally {
      restore();
    }
  }
});

test("rejects a malformed visitor key without calling Gemini", async () => {
  const handler = freshHandler();
  const { calls, restore } = stubFetch(() => okResponse(geminiBody()));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: { ...VALID_BODY, gemini_key: "bad key <script>" } }), response);
    assert.equal(response.statusCode, 401);
    assert.equal(response.payload.code, "invalid_key");
    assert.equal(calls.length, 0);
  } finally {
    restore();
  }
});

test("a bad server key (no visitor key) keeps the original error", async () => {
  const handler = freshHandler();
  const { restore } = stubFetch(() => errorResponse(401, { error: { message: "unauthorized" } }));
  try {
    const response = mockResponse();
    await handler(mockRequest({ body: VALID_BODY }), response);
    assert.equal(response.statusCode, 502);
    assert.equal(response.payload.code, undefined);
  } finally {
    restore();
  }
});
