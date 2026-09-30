import assert from "node:assert/strict";
import test from "node:test";

import { getExecutor, resetExecutors } from "../src/executors.js";
import { anthropicExecutor, buildPrompt, enableLiveLanes, MODEL_BY_TIER } from "../src/live.js";

test.afterEach(() => resetExecutors());

const input = {
  request: "fix the cookie",
  intent: { action: "fix" },
  context: { summary: { topFiles: [{ path: "src/auth/session.js" }], riskPaths: ["auth"] } },
  routing: { tier: "premium" },
};

const okResponse = (/** @type {any} */ body) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });

test("tokens come from reported usage and cost stays null", async () => {
  /** @type {any} */
  let sent;
  const fetchImpl = /** @type {any} */ (
    async (/** @type {string} */ _url, /** @type {any} */ init) => {
      sent = init;
      return okResponse({
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "plan" }],
        usage: { input_tokens: 120, output_tokens: 30 },
        stop_reason: "end_turn",
      });
    }
  );
  const result = await anthropicExecutor("reasoning", { apiKey: "k", fetchImpl })(input);
  assert.equal(result.kind, "model");
  assert.equal(result.tokens, 150);
  assert.equal(result.costUsd, null, "no price was returned, so no cost is claimed");
  assert.equal(JSON.parse(sent.body).model, MODEL_BY_TIER.premium, "the routed tier picks the model");
  assert.equal(sent.headers["x-api-key"], "k");
  assert.equal(result.requestedModel, MODEL_BY_TIER.premium);
  assert.equal(result.engine, "claude-opus-5-5", "engine is what the API reported, not what was asked for");
});

test("missing usage is null tokens, never zero", async () => {
  const fetchImpl = /** @type {any} */ (async () => okResponse({ content: [{ type: "text", text: "x" }] }));
  const result = await anthropicExecutor("fast", { apiKey: "k", fetchImpl })({ ...input, routing: { tier: "cheap" } });
  assert.equal(result.tokens, null);
});

test("an API error throws with the status and never the key", async () => {
  const fetchImpl = /** @type {any} */ (async () => ({ ok: false, status: 429, statusText: "Too Many", text: async () => "rate limited" }));
  await assert.rejects(anthropicExecutor("fast", { apiKey: "sk-secret", fetchImpl })(input), (error) => {
    assert.match(String(error), /429/);
    assert.doesNotMatch(String(error), /sk-secret/);
    return true;
  });
});

test("the prompt carries paths and risk flags but no file contents", () => {
  const prompt = buildPrompt(input);
  assert.match(prompt, /src\/auth\/session\.js/);
  assert.match(prompt, /auth/);
  assert.match(prompt, /contents not shown/);
});

test("enabling live lanes without a key refuses instead of staying simulated", () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    assert.throws(() => enableLiveLanes(), /ANTHROPIC_API_KEY/);
    assert.equal(getExecutor("fast").simulated, true);
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
  }
});

test("enabling live lanes marks both model lanes as not simulated", () => {
  enableLiveLanes({ apiKey: "k", fetchImpl: /** @type {any} */ (async () => okResponse({})) });
  assert.equal(getExecutor("fast").simulated, false);
  assert.equal(getExecutor("reasoning").simulated, false);
  assert.equal(getExecutor("deterministic").simulated, false);
});

test("only non-retryable client errors are marked so", async () => {
  const failWith = (/** @type {number} */ status) =>
    anthropicExecutor("fast", { apiKey: "k", fetchImpl: /** @type {any} */ (async () => ({ ok: false, status, statusText: "x", text: async () => "" })) })(
      input,
    ).catch((error) => error);
  assert.equal((await failWith(401)).retryable, false, "a bad key will not fix itself");
  assert.equal((await failWith(429)).retryable, true, "rate limits are worth retrying");
  assert.equal((await failWith(529)).retryable, true, "overload is worth retrying");
});
