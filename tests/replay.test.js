import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { EventBus } from "../src/bus.js";
import { fromUsageLog, replayLog, replayUsage } from "../src/replay.js";
import { stageEvent } from "../src/schema.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "solumbe-canvas-replay-"));

function writeStageLog(dir) {
  const file = path.join(dir, "canvas.jsonl");
  const lines = [
    stageEvent({ id: "run_a", stage: "received", kind: "deterministic", t: 0, source: "http" }),
    stageEvent({ id: "run_a", stage: "route", kind: "deterministic", t: 12, source: "http" }),
    stageEvent({ id: "run_a", stage: "result", kind: "simulated", t: 40, source: "http" }),
  ];
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}

test("a replay re-emits every recorded stage, marked as a replay", async () => {
  const file = writeStageLog(tmp());
  const bus = new EventBus();
  /** @type {any[]} */
  const seen = [];
  bus.subscribe((event) => seen.push(event));
  const outcome = await replayLog(file, { bus, speed: 0 });

  assert.equal(outcome.replayed, 3);
  assert.deepEqual(
    seen.map((event) => event.stage),
    ["received", "route", "result"],
  );
  assert.ok(
    seen.every((event) => event.source.startsWith("replay:")),
    "a replayed event must never be mistaken for a live one",
  );
  assert.equal(seen[0].source, "replay:http");
});

test("replayed events keep their original timings and ids", async () => {
  const file = writeStageLog(tmp());
  const bus = new EventBus();
  const outcome = await replayLog(file, { bus, speed: 0 });
  assert.equal(outcome.replayed, 3);
  assert.deepEqual(
    bus.recent.map((event) => event.t),
    [0, 12, 40],
  );
  assert.equal(new Set(bus.recent.map((event) => event.id)).size, 1);
});

test("a paced replay waits between stages", async () => {
  const file = writeStageLog(tmp());
  const bus = new EventBus();
  const started = Date.now();
  // 40ms of recorded gaps at 4x is ~10ms: enough to prove pacing happens
  // without making the suite slow.
  await replayLog(file, { bus, speed: 4 });
  assert.ok(Date.now() - started >= 8, "a paced replay should not finish instantly");
});

test("solumbe's usage log maps onto runs, and says what it cannot know", () => {
  const dir = tmp();
  const file = path.join(dir, "usage.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ v: 1, ts: 1_700_000_000_000, surface: "cli", cmd: "gate", outcome: "ok", durationMs: 812, signals: { verdict: "PASS" } }),
      JSON.stringify({ v: 1, ts: 1_700_000_100_000, surface: "mcp", cmd: "context_pack", outcome: "error", error: "ENOENT", durationMs: 41 }),
    ].join("\n"),
  );

  const mapped = fromUsageLog(file);
  assert.equal(mapped.runs, 2);
  assert.deepEqual(
    mapped.events.map((event) => event.stage),
    ["received", "result", "received", "result"],
  );

  const [, firstResult, , secondResult] = mapped.events;
  assert.equal(firstResult.latencyMs, 812);
  assert.equal(firstResult.status, "ok");
  assert.equal(secondResult.status, "error");
  assert.equal(secondResult.data.error, "ENOENT");

  // The mapping is lossy, and it is the record that says so.
  assert.deepEqual(firstResult.data.notRecorded, ["tier", "lane", "tokens", "costUsd"]);
  assert.equal(firstResult.tokens, null);
  assert.equal(firstResult.costUsd, null);
  assert.ok(mapped.events.every((event) => event.source.startsWith("solumbe-usage:")));
});

test("usage replay publishes onto the bus", () => {
  const dir = tmp();
  const file = path.join(dir, "usage.jsonl");
  fs.writeFileSync(file, `${JSON.stringify({ v: 1, ts: Date.now(), surface: "cli", cmd: "route", outcome: "ok", durationMs: 120 })}\n`);
  const bus = new EventBus();
  const mapped = replayUsage({ bus, file });
  assert.equal(mapped.runs, 1);
  assert.equal(bus.recent.length, 2);
});

test("a missing usage log explains how to turn capture on", () => {
  assert.throws(() => fromUsageLog("/nope/usage.jsonl"), /solumbe telemetry on/);
});

test("usage skips malformed and newer records and honors a zero limit", () => {
  const file = path.join(tmp(), "usage.jsonl");
  fs.writeFileSync(file, ["null", '{"ts":"invalid"}', '{"v":2}', '{"v":1,"cmd":"impact","outcome":"ok","ts":123}'].join("\n"));
  const result = fromUsageLog(file);
  assert.equal(result.runs, 1);
  assert.equal(result.unmapped.unparseable, 2);
  assert.equal(result.unmapped.newerSchema, 1);
  assert.equal(fromUsageLog(file, { limit: 0 }).runs, 0);
});
