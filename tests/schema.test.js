import assert from "node:assert/strict";
import test from "node:test";

import { invalidReason, newRunId, SCHEMA_VERSION, stageEvent, STAGES } from "../src/schema.js";

test("an unmeasured number is null, never zero", () => {
  const event = stageEvent({ id: "run_1", stage: "route", kind: "deterministic" });
  assert.equal(event.tokens, null);
  assert.equal(event.costUsd, null);
  assert.equal(event.latencyMs, null);
  // t defaults to 0 because "0ms since the run started" is a real measurement.
  assert.equal(event.t, 0);
});

test("a measured zero survives as zero", () => {
  const event = stageEvent({ id: "run_1", stage: "received", kind: "deterministic", latencyMs: 0, tokens: 0 });
  assert.equal(event.latencyMs, 0);
  assert.equal(event.tokens, 0);
});

test("valid events pass, and every stage name is accepted", () => {
  for (const stage of STAGES) {
    assert.equal(invalidReason(stageEvent({ id: "run_1", stage, kind: "deterministic" })), null, `stage ${stage} should validate`);
  }
});

test("a record from a different schema version is refused, not coerced", () => {
  const event = { ...stageEvent({ id: "run_1", stage: "result", kind: "model" }), v: SCHEMA_VERSION + 1 };
  assert.match(String(invalidReason(event)), /schema v/);
});

test("nonsense is rejected with a reason", () => {
  assert.equal(invalidReason(null), "not an object");
  assert.match(String(invalidReason({ ...stageEvent({ id: "x", stage: "route", kind: "deterministic" }), stage: "invent" })), /unknown stage/);
  assert.match(String(invalidReason({ ...stageEvent({ id: "x", stage: "route", kind: "deterministic" }), kind: "vibes" })), /unknown kind/);
  assert.match(String(invalidReason({ ...stageEvent({ id: "x", stage: "route", kind: "deterministic" }), tokens: "many" })), /neither a number nor null/);
});

test("run ids are unique across a burst", () => {
  const ids = new Set(Array.from({ length: 500 }, () => newRunId()));
  assert.equal(ids.size, 500);
});
