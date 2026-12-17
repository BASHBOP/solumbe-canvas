import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EventBus } from "../src/bus.js";
import { registerExecutor, resetExecutors } from "../src/executors.js";
import { runPipeline, summarise, validateExecution } from "../src/pipeline.js";
import { PIPELINE_STAGES } from "../src/schema.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/sample-repo");

test.afterEach(() => resetExecutors());

test("a run emits every stage, in order, under one id", async () => {
  const bus = new EventBus();
  const result = await runPipeline("add a receipt email to billing", { bus, repo });
  assert.equal(result.ok, true);
  const ids = new Set(result.events.map((event) => event.id));
  assert.equal(ids.size, 1, "every stage of a run shares its correlation id");
  assert.deepEqual(
    result.events.map((event) => event.stage),
    PIPELINE_STAGES,
  );
  assert.ok(
    result.events.every((event, index) => index === 0 || event.t >= result.events[index - 1].t),
    "t never goes backwards within a run",
  );
});

test("a risk-flagged request is bumped a tier, and the canvas is told why", async () => {
  const bus = new EventBus();
  const result = await runPipeline("fix the session cookie in auth middleware", { bus, repo });
  const route = result.events.find((event) => event.stage === "route");
  assert.equal(route?.data.bumped, true);
  assert.deepEqual(route?.data.bumps, ["risk path"]);
  assert.equal(route?.data.tier, "premium");
  assert.equal(route?.data.advisory, true, "the router must never claim to be more than advisory");
});

test("the offline router says it is offline rather than implying a model answered", async () => {
  const bus = new EventBus();
  const result = await runPipeline("add a receipt email to billing", { bus, repo });
  const route = result.events.find((event) => event.stage === "route");
  assert.equal(route?.data.source, "offline");
  assert.equal(route?.data.confidence, null, "an offline estimate carries no confidence to report");
});

/**
 * A TypeSafe reply for the route call, stubbed on globalThis.fetch, which is
 * where solumbe's client reaches the network. Answers every question it is sent,
 * so the same stub serves an solumbe with or without the request read.
 */
function stubJev(t) {
  const realFetch = globalThis.fetch;
  /** @type {any[]} */
  const calls = [];
  globalThis.fetch = /** @type {any} */ (
    async (/** @type {any} */ _url, /** @type {any} */ init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      /** @type {Record<string, any>} */
      const answers = {};
      for (const [key, question] of Object.entries(/** @type {Record<string, any>} */ (body.questions))) {
        if (question.type === "score") answers[key] = { type: "score", score: 0.2, confidence: 0.9, probabilities: [0.85, 0.1, 0.05] };
        else if (question.type === "noul") answers[key] = { type: "noul", noul: 0.1 };
        else answers[key] = { type: "choice", choice: key === "read_intent" ? "add" : "context_pack", confidence: 0.92, probabilities: {} };
      }
      return { ok: true, json: async () => ({ model: "jev-test", usage: { input_tokens: 1000 }, answers }) };
    }
  );
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  return calls;
}

test("a route that called the model is labelled a model stage, with what it billed", async (t) => {
  const calls = stubJev(t);
  const bus = new EventBus();
  const result = await runPipeline("add a receipt email to billing", { bus, repo, offline: false, apiKey: "test-key" });
  const route = result.events.find((event) => event.stage === "route");
  assert.equal(calls.length, 1, "one call for the route, whatever it asks");
  assert.equal(route?.data.source, "jev");
  assert.equal(route?.kind, "model", "a vendor call really happened, so the stage says model");
  assert.equal(route?.tokens, 1000);
  assert.equal(route?.costUsd, 0.000042);
  const totals = summarise(result.events);
  assert.ok((totals.tokens ?? 0) >= 1000, "the run's totals include what the router spent");
});

// Only an solumbe that asks the read questions can report a read. The published
// release the scheduled CI installs may predate it, and says so by skipping.
const readSupported = Boolean(await import("@bashbop/solumbe/src/lib/jev.js").catch(() => null));

test(
  "the route stage carries the request read that rode the same call",
  { skip: !readSupported && "installed solumbe predates the request read" },
  async (t) => {
    stubJev(t);
    const bus = new EventBus();
    const result = await runPipeline("add a receipt email to billing", { bus, repo, offline: false, apiKey: "test-key" });
    const read = result.events.find((event) => event.stage === "route")?.data.read;
    assert.equal(read?.intent?.choice, "add");
    assert.equal(read?.intent?.accepted, true);
    assert.ok(Array.isArray(read?.relevance));
  },
);

test("an offline route has no read and bills nothing", async () => {
  const bus = new EventBus();
  const result = await runPipeline("add a receipt email to billing", { bus, repo });
  const route = result.events.find((event) => event.stage === "route");
  assert.equal(route?.kind, "deterministic");
  assert.equal(route?.data.read, null);
  assert.equal(route?.tokens, null, "not measured, never zero");
});

test("a request solumbe can answer outright never reaches a model lane", async () => {
  const bus = new EventBus();
  const result = await runPipeline("explain how the auth middleware reads a session", { bus, repo });
  const execute = result.events.find((event) => event.stage === "execute");
  assert.equal(execute?.data.lane, "deterministic");
  assert.equal(execute?.kind, "deterministic");
  assert.equal(execute?.data.simulated, false);
  assert.equal(execute?.tokens, null, "a deterministic answer bills nothing");
});

test("a simulated lane is labelled simulated, never model", async () => {
  const bus = new EventBus();
  const result = await runPipeline("fix the session cookie in auth middleware", { bus, repo });
  const execute = result.events.find((event) => event.stage === "execute");
  assert.equal(execute?.kind, "simulated");
  assert.equal(execute?.data.output.simulated, true);
  assert.equal(execute?.tokens, null);
  assert.equal(execute?.costUsd, null);
});

test("a failing executor is retried, and every attempt is published", async () => {
  let calls = 0;
  registerExecutor(
    "reasoning",
    async () => {
      calls += 1;
      if (calls === 1) throw new Error("upstream 503");
      return { kind: "model", lane: "reasoning", engine: "test-model", tokens: 120, costUsd: 0.0005, output: { text: "ok" } };
    },
    { simulated: false },
  );

  const bus = new EventBus();
  const result = await runPipeline("fix the session cookie in auth middleware", { bus, repo });
  const attempts = result.events.filter((event) => event.stage === "execute");
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].status, "retry");
  assert.equal(attempts[0].data.error, "upstream 503");
  assert.equal(attempts[0].data.willRetry, true);
  assert.equal(attempts[1].status, "ok");
  assert.equal(attempts[1].attempt, 2);
  assert.equal(result.ok, true);
});

test("an executor that never succeeds still terminates in a result", async () => {
  registerExecutor("reasoning", async () => {
    throw new Error("still down");
  });
  const bus = new EventBus();
  const result = await runPipeline("fix the session cookie in auth middleware", { bus, repo, retries: 1 });
  assert.equal(result.ok, false);
  const last = result.events.at(-1);
  assert.equal(last?.stage, "result");
  assert.equal(last?.status, "error");
  assert.match(String(last?.data.error), /still down/);
});

test("the execute event carries both the requested model and the one that answered", async () => {
  registerExecutor(
    "reasoning",
    async () => ({ kind: "model", lane: "reasoning", engine: "model-b", requestedModel: "model-a", tokens: 5, costUsd: null, output: { text: "ok" } }),
    { simulated: false },
  );
  const result = await runPipeline("fix the session cookie in auth middleware", { bus: new EventBus(), repo });
  const execute = result.events.find((event) => event.stage === "execute");
  assert.equal(execute?.data.engine, "model-b");
  assert.equal(execute?.data.requestedModel, "model-a");
});

test("a non-retryable error stops after one attempt instead of spending the rest", async () => {
  let calls = 0;
  registerExecutor(
    "reasoning",
    async () => {
      calls += 1;
      throw Object.assign(new Error("401 invalid key"), { retryable: false });
    },
    { simulated: false },
  );
  const bus = new EventBus();
  const result = await runPipeline("fix the session cookie in auth middleware", { bus, repo, retries: 3 });
  assert.equal(calls, 1);
  const attempts = result.events.filter((event) => event.stage === "execute");
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, "error");
  assert.equal(attempts[0].data.willRetry, false);
});

test("a failed live model lane is labelled model on execute and result, not deterministic", async () => {
  registerExecutor(
    "reasoning",
    async () => {
      throw new Error("upstream down");
    },
    { simulated: false },
  );
  const bus = new EventBus();
  const result = await runPipeline("fix the session cookie in auth middleware", { bus, repo, retries: 0 });
  const execute = result.events.filter((event) => event.stage === "execute");
  assert.equal(execute[0].kind, "model");
  assert.equal(result.events.at(-1)?.kind, "model");
});

test("measured tokens and cost reach the result; unmeasured ones stay null", async () => {
  registerExecutor(
    "reasoning",
    async () => ({ kind: "model", lane: "reasoning", engine: "test-model", tokens: 300, costUsd: 0.00126, output: { text: "done" } }),
    {
      simulated: false,
    },
  );
  const bus = new EventBus();
  const result = await runPipeline("fix the session cookie in auth middleware", { bus, repo });
  const final = result.events.at(-1);
  assert.equal(final?.tokens, 300);
  assert.equal(final?.costUsd, 0.00126);

  const empty = summarise([]);
  assert.equal(empty.tokens, null, "no measurement is null, not zero");
  assert.equal(empty.costUsd, null);
});

test("validation checks citations against the real repository", async () => {
  const good = await validateExecution(
    { kind: "deterministic", lane: "deterministic", tokens: null, output: { primaryFiles: ["src/auth/session.js"] } },
    { repo },
  );
  assert.equal(good.ok, true);

  const bad = await validateExecution(
    { kind: "deterministic", lane: "deterministic", tokens: null, output: { primaryFiles: ["src/auth/ghost.js"] } },
    { repo },
  );
  assert.equal(bad.ok, false);
  assert.match(String(bad.checks.find((check) => check.name === "cited files exist")?.detail), /missing/);
});

test("validation refuses to grade a simulated lane instead of passing it", async () => {
  const outcome = await validateExecution({ kind: "simulated", lane: "fast", tokens: null, output: { simulated: true } }, { repo });
  const citation = outcome.checks.find((check) => check.name === "cited files exist");
  assert.equal(citation?.ok, null, "skipped, not passed");
  assert.ok(outcome.limits.some((limit) => /simulated/.test(String(limit))));
});

test("repository search returns the fixture middleware with ranking evidence", async () => {
  const run = await runPipeline("where is the auth middleware", { repo, bus: new EventBus() });
  const execution = run.events.find((event) => event.stage === "execute")?.data;
  assert.equal(execution?.engine, "solumbe context_pack");
  assert.equal(execution.output.matches[0].path, "src/auth/middleware.js");
  assert.ok(execution.output.matches[0].reasons.length);
});

test("preparing a review request records that the task diff gate has not run", async () => {
  const run = await runPipeline("review this change", { repo, bus: new EventBus() });
  assert.equal(run.events.at(-1)?.data.gateStatus, "not-run");
});
