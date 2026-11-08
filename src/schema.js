// The stage-event schema. One record per pipeline stage, appended to a log and
// fanned out to the canvas.
//
// Two rules the whole package inherits from solumbe, and neither is decoration:
//
//   1. A number is either MEASURED or it is `null`. There is no estimated
//      latency, no assumed token count, no derived cost standing in for a
//      billed one. `null` renders as "not measured" on the canvas, never as 0.
//   2. Every stage says what KIND of thing produced it. `deterministic` came
//      out of solumbe and is replayable from repository state; `model` came from
//      a vendor call that really happened; `simulated` came from a stand-in
//      that made no call at all. Collapsing the last two is how a demo starts
//      lying about what it proved.
//
// The log is append-only JSONL over a versioned record, so a canvas built
// against v1 can refuse a v2 line instead of misreading it.

/** Bump when a field changes meaning. Readers refuse a version they predate. */
export const SCHEMA_VERSION = 1;

/**
 * The pipeline, in order. A run emits these left to right; it may stop early on
 * an error, and it may repeat `execute` when a retry fires, but it never
 * reorders. The canvas draws this list as a track, so order is a contract.
 */
export const PIPELINE_STAGES = /** @type {const} */ ([
  "received", // an event arrived from a transport
  "classify", // what is being asked for
  "context", // what the repository says that request touches
  "capability", // which solumbe capability answers it
  "route", // which model tier, and which coding agent, should spend on it
  "execute", // the capability ran
  "validate", // the output was checked
  "result", // terminal record for the run
]);

/**
 * Every stage a record may carry. `agent` is not part of a pipeline run: it is
 * published later, only when someone launches a coding agent for a finished
 * run, once per step the agent takes, under the same run id.
 */
export const STAGES = /** @type {const} */ ([...PIPELINE_STAGES, "agent"]);

/** What produced a stage's payload. See rule 2 above. */
export const KINDS = /** @type {const} */ (["deterministic", "model", "simulated"]);

export const STATUSES = /** @type {const} */ (["ok", "error", "retry", "skipped"]);

/**
 * @typedef {object} StageEvent
 * @property {number} v schema version
 * @property {number} seq monotonic within a producer, for ordering a replay
 * @property {string} id correlation id shared by every stage of one run
 * @property {(typeof STAGES)[number]} stage
 * @property {(typeof KINDS)[number]} kind
 * @property {(typeof STATUSES)[number]} status
 * @property {string} ts ISO timestamp
 * @property {number} t milliseconds since the run started, measured
 * @property {number|null} latencyMs this stage's own duration, measured
 * @property {number|null} tokens only when a provider reported them
 * @property {number|null} costUsd only when tokens and a price were both known
 * @property {number} attempt 1 for a first try, 2+ after a retry
 * @property {string} source transport or producer the run came from
 * @property {Record<string, any>} data stage payload
 */

const STAGE_SET = new Set(STAGES);
const KIND_SET = new Set(KINDS);
const STATUS_SET = new Set(STATUSES);

let counter = 0;

/**
 * Correlation id for one run through the pipeline. Random suffix so two
 * producers writing the same log cannot collide, counter so a single producer's
 * ids sort in creation order.
 * @returns {string}
 */
export function newRunId() {
  counter += 1;
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `run_${stamp}_${String(counter).padStart(3, "0")}_${rand}`;
}

/**
 * Build a stage event. Numeric fields default to `null` rather than 0 so an
 * unmeasured value can never be mistaken for a measured zero.
 * @param {Partial<StageEvent> & { id: string, stage: (typeof STAGES)[number], kind: (typeof KINDS)[number] }} input
 * @returns {StageEvent}
 */
export function stageEvent(input) {
  const now = Date.now();
  return {
    v: SCHEMA_VERSION,
    seq: input.seq ?? 0,
    id: input.id,
    stage: input.stage,
    kind: input.kind,
    status: input.status ?? "ok",
    ts: input.ts ?? new Date(now).toISOString(),
    t: round(input.t ?? 0),
    latencyMs: typeof input.latencyMs === "number" ? round(input.latencyMs) : null,
    tokens: input.tokens ?? null,
    costUsd: input.costUsd ?? null,
    attempt: input.attempt ?? 1,
    source: input.source ?? "unknown",
    data: input.data ?? {},
  };
}

/**
 * Validate a record read back from a log or a socket. Returns the reason it is
 * unusable, or null when it is fine. Reading returns reasons rather than
 * throwing because one bad line in a long log should be skipped and counted,
 * not fatal.
 * @param {any} record
 * @returns {string|null}
 */
export function invalidReason(record) {
  if (!record || typeof record !== "object") return "not an object";
  if (record.v !== SCHEMA_VERSION) return `schema v${record.v} (this reader is v${SCHEMA_VERSION})`;
  if (typeof record.id !== "string" || !record.id) return "missing id";
  if (!STAGE_SET.has(record.stage)) return `unknown stage ${JSON.stringify(record.stage)}`;
  if (!KIND_SET.has(record.kind)) return `unknown kind ${JSON.stringify(record.kind)}`;
  if (!STATUS_SET.has(record.status)) return `unknown status ${JSON.stringify(record.status)}`;
  if (typeof record.t !== "number" || Number.isNaN(record.t)) return "t is not a number";
  for (const field of ["latencyMs", "tokens", "costUsd"]) {
    const value = record[field];
    if (value !== null && (typeof value !== "number" || Number.isNaN(value))) return `${field} is neither a number nor null`;
  }
  return null;
}

const round = (/** @type {number} */ value) => Number(Number(value).toFixed(3));
