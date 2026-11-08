import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { EventBus, readLog } from "../src/bus.js";
import { stageEvent } from "../src/schema.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "solumbe-canvas-"));
const event = (stage = "received") => stageEvent({ id: "run_1", stage, kind: "deterministic" });

test("publish stamps a monotonic sequence", () => {
  const bus = new EventBus();
  const first = bus.publish(event());
  const second = bus.publish(event("classify"));
  assert.equal(first.seq, 1);
  assert.equal(second.seq, 2);
});

test("events are appended to the log before subscribers see them", () => {
  const dir = tmp();
  const logPath = path.join(dir, "canvas.jsonl");
  const bus = new EventBus({ logPath });
  /** @type {number[]} */
  const linesAtDelivery = [];
  bus.subscribe(() => linesAtDelivery.push(fs.readFileSync(logPath, "utf8").trim().split("\n").length));
  bus.publish(event());
  bus.publish(event("classify"));
  assert.deepEqual(linesAtDelivery, [1, 2]);
});

test("a throwing subscriber is dropped, not allowed to break the publish", () => {
  const bus = new EventBus();
  bus.subscribe(() => {
    throw new Error("canvas exploded");
  });
  /** @type {any[]} */
  const seen = [];
  bus.subscribe((received) => seen.push(received));
  assert.doesNotThrow(() => bus.publish(event()));
  bus.publish(event("classify"));
  assert.equal(seen.length, 2);
  assert.equal(bus.dropped.subscribers, 1);
  assert.equal(bus.subscribers.size, 1);
});

test("backfill replays the buffer to a late subscriber", () => {
  const bus = new EventBus();
  bus.publish(event());
  bus.publish(event("classify"));
  /** @type {string[]} */
  const seen = [];
  bus.subscribe((received) => seen.push(received.stage), { backfill: true });
  assert.deepEqual(seen, ["received", "classify"]);
});

test("the buffer is bounded", () => {
  const bus = new EventBus({ buffer: 3 });
  for (let index = 0; index < 10; index += 1) bus.publish(event());
  assert.equal(bus.recent.length, 3);
  assert.equal(bus.recent.at(-1)?.seq, 10);
});

test("readLog skips unusable lines with reasons and keeps the rest", () => {
  const dir = tmp();
  const logPath = path.join(dir, "canvas.jsonl");
  const good = JSON.stringify(stageEvent({ id: "run_1", stage: "route", kind: "deterministic" }));
  const newer = JSON.stringify({ ...JSON.parse(good), v: 99 });
  fs.writeFileSync(logPath, `${good}\nnot json\n${newer}\n${good}\n`);
  const result = readLog(logPath);
  assert.equal(result.events.length, 2);
  assert.equal(result.skipped.length, 2);
  assert.match(result.skipped[0].reason, /not JSON/);
  assert.match(result.skipped[1].reason, /schema v99/);
});

test("reading a missing log explains itself", () => {
  assert.throws(() => readLog("/nope/does-not-exist.jsonl"), /cannot read stage log/);
});
