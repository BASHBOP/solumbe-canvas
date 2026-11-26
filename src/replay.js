// Replay. Two sources, one canvas.
//
//   1. A canvas stage log, re-emitted with the timing it originally had. This
//      is what makes an incident reviewable: the run is not described after the
//      fact, it happens again, at its real pace, on the same surface.
//   2. solumbe's own usage log (~/.solumbe/usage.jsonl), mapped onto stage events.
//      That log predates this package and was never designed for it, so the
//      mapping is lossy in ways that are recorded per run rather than smoothed
//      over: a usage record knows a command, an outcome and a duration, and it
//      does not know which lane, tier or token count was involved. Those come
//      back `null`, and the canvas draws them as "not recorded".
//
// Nothing here calls a model or reaches the network. A replay is a pure
// function of a file.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readLog } from "./bus.js";
import { stageEvent } from "./schema.js";

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Re-emit a recorded stage log.
 * @param {string} file
 * @param {{ bus: import('./bus.js').EventBus, speed?: number, signal?: AbortSignal }} options
 *   `speed` 0 replays instantly, 1 is real time, 4 is four times faster.
 */
export async function replayLog(file, options) {
  const { events, skipped } = readLog(file);
  const speed = options.speed ?? 0;
  let last = 0;

  for (const event of events) {
    if (options.signal?.aborted) break;
    if (speed > 0) {
      // Recorded `t` is per-run, so a multi-run log would rewind between runs.
      // Waiting only on forward gaps keeps a replay monotonic without
      // inventing a timeline the log does not have.
      const gap = event.t - last;
      if (gap > 0) await sleep(gap / speed);
      last = event.t;
    }
    options.bus.publish({ ...event, source: `replay:${event.source}` });
  }

  return { replayed: events.length, skipped, file };
}

/** solumbe's local usage log, the one `solumbe telemetry on` writes. */
export function usageLogPath(env = process.env) {
  return env.SOLUMBE_USAGE_LOG ?? env.SOLUMBE_TELEMETRY_PATH ?? path.join(os.homedir(), ".solumbe", "usage.jsonl");
}

/**
 * Map solumbe usage records onto canvas stage events.
 *
 * Each usage record becomes a two-stage run: `received` (what was asked of
 * solumbe) and `result` (how it went, and how long it took). Inventing the six
 * stages in between would produce a convincing picture of decisions that were
 * never recorded, which is the exact failure this package exists to avoid.
 * @param {string} [file]
 * @param {{ limit?: number }} [options]
 */
export function fromUsageLog(file = usageLogPath(), options = {}) {
  /** @type {import('./schema.js').StageEvent[]} */
  const events = [];
  const unmapped = { missingDuration: 0, newerSchema: 0, unparseable: 0 };

  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(
      `no solumbe usage log at ${file}: ${/** @type {any} */ (error)?.message ?? error}\n` +
        "Enable capture with `solumbe telemetry on`, run a few commands, then retry.",
    );
  }

  const lines = raw.split("\n").filter((line) => line.trim());
  const selected = options.limit === 0 ? [] : options.limit === undefined ? lines : lines.slice(-options.limit);

  selected.forEach((line, index) => {
    /** @type {any} */
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      unmapped.unparseable += 1;
      return;
    }
    // solumbe stamps its own schema version; a record from a newer solumbe may mean
    // something different by the same field name, so it is counted, not read.
    if (!record || typeof record !== "object" || Array.isArray(record) || !Number.isFinite(new Date(record.ts ?? Date.now()).getTime())) {
      unmapped.unparseable += 1;
      return;
    }
    if (typeof record.v === "number" && record.v > 1) {
      unmapped.newerSchema += 1;
      return;
    }
    if (typeof record.durationMs !== "number") unmapped.missingDuration += 1;

    const id = `usage_${record.ts ?? index}_${index}`;
    const ts = new Date(record.ts ?? Date.now()).toISOString();
    const surface = record.surface ?? "cli";

    events.push(
      stageEvent({
        id,
        stage: "received",
        kind: "deterministic",
        status: "ok",
        ts,
        t: 0,
        latencyMs: 0,
        source: `solumbe-usage:${surface}`,
        data: { request: record.cmd ?? "(unnamed command)", argsShape: record.argsShape ?? null, repo: record.repo ?? null },
      }),
    );

    events.push(
      stageEvent({
        id,
        stage: "result",
        kind: "deterministic",
        status: record.outcome === "ok" ? "ok" : "error",
        ts,
        t: record.durationMs ?? 0,
        latencyMs: record.durationMs ?? null,
        source: `solumbe-usage:${surface}`,
        data: {
          capability: record.cmd ?? null,
          outcome: record.outcome ?? null,
          error: record.error ?? null,
          signals: record.signals ?? null,
          solumbeVersion: record.solumbeVersion ?? null,
          // Said plainly, once per run, so the canvas can render the gap
          // instead of leaving a viewer to assume these were zero.
          notRecorded: ["tier", "lane", "tokens", "costUsd"],
        },
      }),
    );
  });

  return { events, unmapped, file, runs: events.length / 2 };
}

/**
 * Publish mapped usage events onto a bus.
 * @param {{ bus: import('./bus.js').EventBus, file?: string, limit?: number }} options
 */
export function replayUsage(options) {
  const mapped = fromUsageLog(options.file, { limit: options.limit });
  for (const event of mapped.events) options.bus.publish(event);
  return mapped;
}
