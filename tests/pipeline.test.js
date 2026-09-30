import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EventBus } from "../src/bus.js";
import { registerExecutor, resetExecutors } from "../src/executors.js";
import { runPipeline, summarise, validateExecution } from "../src/pipeline.js";
import { STAGES } from "../src/schema.js";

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
    STAGES,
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
