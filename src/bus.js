// The realtime event bus: fan-out to live subscribers, append to a durable log.
//
// Both halves matter and they fail differently. A dropped subscriber costs a
// canvas its live update and nothing more; a dropped append costs the run its
// only evidence. So the append is synchronous and the fan-out is defensive: a
// subscriber that throws is removed, never allowed to take a run down with it.
//
// The buffer exists because a canvas opened at 14:03 should still see the run
// that started at 14:02. It is bounded: a long-running server holds the last N
// stages in memory and everything else in the log, where replay can reach it.

import fs from "node:fs";
import path from "node:path";

import { maskDeep } from "../public/mask.js";
import { invalidReason, SCHEMA_VERSION } from "./schema.js";

export const DEFAULT_BUFFER = 500;

export class EventBus {
  /**
   * @param {{ logPath?: string|null, buffer?: number }} [options]
   */
  constructor(options = {}) {
    this.logPath = options.logPath ?? null;
    this.bufferSize = options.buffer ?? DEFAULT_BUFFER;
    /** @type {import('./schema.js').StageEvent[]} */
    this.recent = [];
    /** @type {Set<(event: import('./schema.js').StageEvent) => void>} */
    this.subscribers = new Set();
    this.seq = 0;
    /** Counts of what went wrong, surfaced by the canvas rather than swallowed. */
    this.dropped = { subscribers: 0, appends: 0 };
    if (this.logPath) fs.mkdirSync(path.dirname(path.resolve(this.logPath)), { recursive: true });
  }

  /**
   * Mask, stamp a sequence number, persist, then fan out. Persisting first means a
   * subscriber can never observe an event the log does not have. Masking comes
   * first of all: the log, the backfill buffer, the event stream and the WebSocket
   * all hold the masked event, never what the agent produced. (The agent's own
   * input and its worktree are not touched: this is the record, not the run.)
   * @param {import('./schema.js').StageEvent} event
   * @returns {import('./schema.js').StageEvent}
   */
  publish(event) {
    this.seq += 1;
    const stamped = { ...maskDeep(event), seq: this.seq };

    if (this.logPath) {
      try {
        fs.appendFileSync(this.logPath, `${JSON.stringify(stamped)}\n`);
      } catch {
        // A full or read-only disk must not stop the pipeline; it is counted
        // and the canvas says the log is incomplete.
        this.dropped.appends += 1;
      }
    }

    this.recent.push(stamped);
    if (this.recent.length > this.bufferSize) this.recent.splice(0, this.recent.length - this.bufferSize);

    for (const subscriber of this.subscribers) {
      try {
        subscriber(stamped);
      } catch {
        this.subscribers.delete(subscriber);
        this.dropped.subscribers += 1;
      }
    }
    return stamped;
  }

  /**
   * @param {(event: import('./schema.js').StageEvent) => void} handler
   * @param {{ backfill?: boolean }} [options]
   * @returns {() => void} unsubscribe
   */
  subscribe(handler, options = {}) {
    if (options.backfill) {
      for (const event of [...this.recent]) {
        try {
          handler(event);
        } catch {
          this.dropped.subscribers += 1;
          return () => {};
        }
      }
    }
    this.subscribers.add(handler);
    return () => this.subscribers.delete(handler);
  }
}

/**
 * Read a JSONL stage log. Invalid lines are skipped and counted with their
 * reason rather than thrown: one truncated line at the tail of a log being
 * written live is normal, and it should not cost a reader the other 9,000.
 * @param {string} file
 * @returns {{ events: import('./schema.js').StageEvent[], skipped: { line: number, reason: string }[], version: number }}
 */
export function readLog(file) {
  /** @type {import('./schema.js').StageEvent[]} */
  const events = [];
  /** @type {{ line: number, reason: string }[]} */
  const skipped = [];
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`cannot read stage log ${file}: ${/** @type {any} */ (error)?.message ?? error}`);
  }
  const lines = raw.split("\n");
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    /** @type {any} */
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skipped.push({ line: index + 1, reason: "not JSON" });
      return;
    }
    const reason = invalidReason(parsed);
    if (reason) {
      skipped.push({ line: index + 1, reason });
      return;
    }
    // A log written before masking existed may hold a secret; it is masked on the way out too.
    events.push(maskDeep(parsed));
  });
  return { events, skipped, version: SCHEMA_VERSION };
}
