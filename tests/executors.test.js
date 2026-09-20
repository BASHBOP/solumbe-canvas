import assert from "node:assert/strict";
import test from "node:test";

import { describeExecutors, getExecutor, laneFor, LANE_BY_TIER, registerExecutor, resetExecutors } from "../src/executors.js";

test.afterEach(() => resetExecutors());

test("a read-only capability over an explain or review request skips the models", () => {
  for (const action of ["explain", "review"]) {
    const outcome = laneFor({ action }, { capability: "repo_search", readOnly: true }, "premium");
    assert.equal(outcome.lane, "deterministic", `${action} should stay deterministic even at the premium tier`);
    assert.match(outcome.why, /read-only/);
  }
});

test("a write-shaped request follows its tier", () => {
  assert.equal(laneFor({ action: "fix" }, { capability: "change_impact", readOnly: true }, "cheap").lane, "fast");
  assert.equal(laneFor({ action: "add" }, { capability: "context_pack", readOnly: true }, "mid").lane, "reasoning");
  assert.equal(laneFor({ action: "migrate" }, { capability: "change_impact", readOnly: true }, "premium").lane, "reasoning");
});

test("an unknown tier reasons rather than guessing cheap", () => {
  assert.equal(laneFor({ action: "fix" }, { capability: "change_impact", readOnly: false }, "nonsense").lane, "reasoning");
  assert.deepEqual(Object.keys(LANE_BY_TIER), ["cheap", "mid", "premium"]);
});

test("the shipped model lanes declare themselves simulated", () => {
  const described = describeExecutors();
  assert.deepEqual(
    described,
    [
      { lane: "deterministic", simulated: false },
      { lane: "fast", simulated: true },
      { lane: "reasoning", simulated: true },
    ],
  );
});

test("a registered live executor is not simulated, and replaces the stand-in", async () => {
  const executor = async () => ({ kind: "model", lane: "fast", engine: "test", tokens: 10, costUsd: 0.0001, output: {} });
  registerExecutor("fast", executor, { simulated: false });
  const entry = getExecutor("fast");
  assert.equal(entry.simulated, false);
  assert.equal((await entry.executor(/** @type {any} */ ({}))).kind, "model");

  resetExecutors();
  assert.equal(getExecutor("fast").simulated, true, "reset restores the shipped stand-in");
});

test("a non-function executor is refused at registration", () => {
  assert.throws(() => registerExecutor("fast", /** @type {any} */ ("not a function")), /must be a function/);
});

test("an unknown lane is an error, not a silent default", () => {
  assert.throws(() => getExecutor("telepathy"), /no executor registered/);
});
