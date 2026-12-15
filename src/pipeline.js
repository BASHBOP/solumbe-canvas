// SOLUMBE CORE: one request, eight stages, every one of them observable.
//
//   received -> classify -> context -> capability -> route -> execute ->
//   validate -> result
//
// The pipeline's job is to make solumbe's decisions WATCHABLE. So each stage
// publishes before the next one starts, carrying its own measured duration and
// the evidence it decided on. A canvas attached mid-run sees the stages that
// have happened; a log read a week later sees all of them, in order, with the
// same ids.
//
// Failure is a first-class outcome here. A stage that throws is published as an
// error with its reason, a retried execution is published once per attempt, and
// the run still terminates in a `result`. A pipeline that goes quiet when
// something breaks is worse than useless on an observability surface.

import { classifyRequest, inspectContext, loadSolumbe, routeRequest, selectCapability } from "./adapters/solumbe.js";
import { autoLaunchDecision, pickAgent } from "./agents.js";
import { getExecutor, laneFor } from "./executors.js";
import { newRunId, stageEvent } from "./schema.js";

export const DEFAULT_RETRIES = 1;

/**
 * @typedef {object} RunOptions
 * @property {import('./bus.js').EventBus} bus
 * @property {string} [repo] repository the request is about
 * @property {string} [source] which transport delivered it
 * @property {string} [id] correlation id, when a caller already assigned one
 * @property {number} [top]
 * @property {number} [limit]
 * @property {boolean} [offline] false only when a caller means to spend money
 * @property {string} [apiKey]
 * @property {number} [retries] extra attempts for the execute stage
 * @property {string|null} [tool] the solumbe tool call that delivered it, when an MCP host forwarded one
 * @property {{ id: string }|null} [session] the Claude Code session it came from; only the id is published
 */

/**
 * @param {string} request
 * @param {RunOptions} options
 */
export async function runPipeline(request, options) {
  const { bus } = options;
  const id = options.id ?? newRunId();
  const source = options.source ?? "direct";
  const repo = options.repo ?? ".";
  const started = performance.now();

  /** @type {import('./schema.js').StageEvent[]} */
  const emitted = [];

  /**
   * Publish one stage. `t` is measured from the run's start and `latencyMs`
   * from the stage's own start; neither is ever guessed.
   * @param {Partial<import('./schema.js').StageEvent> & { stage: any, kind: any }} input
   */
  const emit = (input) => {
    const event = bus.publish(
      stageEvent({
        ...input,
        id,
        source,
        t: performance.now() - started,
      }),
    );
    emitted.push(event);
    return event;
  };

  /**
   * Run one stage, timing it, and publish whichever way it went. `measure`
   * lets a stage whose producer is only known once it returns (the router,
   * which may or may not have called a model) say so on the event itself.
   * @template T
   * @param {{ stage: any, kind: any, attempt?: number }} meta
   * @param {() => Promise<T>|T} work
   * @param {(value: T) => Record<string, any>} describe
   * @param {(value: T) => { kind?: any, tokens?: number|null, costUsd?: number|null }} [measure]
   * @returns {Promise<T>}
   */
  const stage = async (meta, work, describe, measure) => {
    const stageStarted = performance.now();
    try {
      const value = await work();
      emit({ ...meta, ...(measure ? measure(value) : {}), status: "ok", latencyMs: performance.now() - stageStarted, data: describe(value) });
      return value;
    } catch (error) {
      const message = String(/** @type {any} */ (error)?.message ?? error);
      emit({ ...meta, status: "error", latencyMs: performance.now() - stageStarted, data: { error: message } });
      throw error;
    }
  };

  /** @type {"deterministic"|"model"|"simulated"} */
  let executionKind = "deterministic";

  emit({
    stage: "received",
    kind: "deterministic",
    latencyMs: 0,
    data: { request, repo, source, tool: options.tool ?? null, session: options.session ? { id: options.session.id } : null },
  });

  try {
    const solumbe = await loadSolumbe();

    const intent = await stage(
      { stage: "classify", kind: "deterministic" },
      () => classifyRequest(request, solumbe),
      (value) => ({
        action: value.action,
        why: value.why,
        topics: value.topics,
      }),
    );

    const context = await stage(
      { stage: "context", kind: "deterministic" },
      () => inspectContext(request, { repo, top: options.top }),
      (value) => value.summary,
    );

    const capability = await stage(
      { stage: "capability", kind: "deterministic" },
      () => selectCapability(intent, context, solumbe),
      (value) => value,
    );

    // The routing stage is the only one whose kind is not fixed in advance:
    // offline it is a deterministic heuristic, and with a key and a reachable
    // API it is a real model answer. The event is published after the router
    // returns, so it reports which one happened rather than which one was hoped
    // for, and a real call carries the tokens and cost the vendor reported.
    const routing = await stage(
      { stage: "route", kind: "deterministic" },
      () => routeRequest(request, { repo, top: options.top, offline: options.offline, apiKey: options.apiKey }),
      (value) => ({
        tier: value.tier,
        baseTier: value.scoring.baseTier,
        score: value.scoring.route,
        bumped: value.tier !== value.scoring.baseTier,
        bumps: value.scoring.bumps.filter((/** @type {any} */ bump) => bump.fired).map((/** @type {any} */ bump) => bump.name),
        steps: value.scoring.steps,
        advisory: value.advisory,
        source: value.model.source,
        model: value.model.model,
        confidence: value.scoring.confidence,
        fallbackReason: value.model.fallbackReason ?? null,
        // What the same call read about the request: intent, the solumbe tool
        // that answers it, and whether each ranked file matters. Reported by
        // solumbe and never scored; null offline, and on an solumbe that predates it.
        read: value.model.read ?? null,
        // Which coding agent would take this, and the rule that picked it.
        // Deterministic; nothing is launched until someone asks for it.
        agent: pickAgent({ intent, context, routing: value }),
        // Whether the auto-launch switch would launch that pick, and why.
        // Recorded on every run, switch on or off, so the gates can be judged.
        autoLaunch: autoLaunchDecision({ request, intent, context }),
      }),
      (value) =>
        value.model.source === "jev"
          ? { kind: "model", tokens: value.model.tokens ?? null, costUsd: value.costUsd ?? null }
          : { kind: "deterministic", tokens: null, costUsd: null },
    );

    const { lane, why } = laneFor(intent, capability, routing.tier);
    const { executor, simulated } = getExecutor(lane);
    // What a failure on this lane should be labelled. A live model lane that
    // errors is still a model lane; calling it deterministic would hide that a
    // vendor call was attempted.
    executionKind = simulated ? "simulated" : lane === "deterministic" ? "deterministic" : "model";

    const maxAttempts = 1 + (options.retries ?? DEFAULT_RETRIES);
    /** @type {any} */
    let execution = null;
    /** @type {Error|null} */
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const attemptStarted = performance.now();
      try {
        const result = await executor({ request, intent, context, routing, options: { ...options, repo, capability } });
        execution = result;
        emit({
          stage: "execute",
          kind: result.kind,
          status: "ok",
          attempt,
          latencyMs: performance.now() - attemptStarted,
          tokens: result.tokens ?? null,
          costUsd: result.costUsd ?? null,
          data: { lane: result.lane, laneWhy: why, engine: result.engine, requestedModel: result.requestedModel ?? null, simulated, output: result.output },
        });
        break;
      } catch (error) {
        lastError = /** @type {Error} */ (error);
        // An error that says retrying cannot help (a bad key, a malformed
        // request) ends the loop now instead of spending the remaining attempts.
        const final = attempt === maxAttempts || /** @type {any} */ (error)?.retryable === false;
        emit({
          stage: "execute",
          kind: executionKind,
          status: final ? "error" : "retry",
          attempt,
          latencyMs: performance.now() - attemptStarted,
          data: { lane, laneWhy: why, error: String(lastError?.message ?? lastError), willRetry: !final },
        });
        if (final) break;
      }
    }

    if (!execution) throw lastError ?? new Error("execution produced no result");

    const validation = await stage(
      { stage: "validate", kind: "deterministic" },
      () => validateExecution(execution, { repo }),
      (value) => value,
    );

    const totals = summarise(emitted);
    emit({
      stage: "result",
      kind: execution.kind,
      status: validation.ok ? "ok" : "error",
      latencyMs: performance.now() - started,
      tokens: totals.tokens,
      costUsd: totals.costUsd,
      data: {
        tier: routing.tier,
        lane: execution.lane,
        capability: capability.capability,
        simulated,
        valid: validation.ok,
        ...(capability.capability === "review_gate" && { gateStatus: "not-run" }),
        failedChecks: validation.checks.filter((check) => check.ok === false).map((check) => check.name),
        totalMs: Number((performance.now() - started).toFixed(3)),
        routeSource: routing.model.source,
      },
    });

    return { id, ok: validation.ok, events: emitted, intent, context, capability, routing, execution, validation };
  } catch (error) {
    const message = String(/** @type {any} */ (error)?.message ?? error);
    emit({
      stage: "result",
      kind: executionKind,
      status: "error",
      latencyMs: performance.now() - started,
      data: { error: message, totalMs: Number((performance.now() - started).toFixed(3)) },
    });
    return { id, ok: false, events: emitted, error: message };
  }
}

/**
 * Deterministic checks over an execution's output.
 *
 * The honest limit is stated in the result rather than papered over: these
 * checks can confirm that a deterministic answer points at files that exist,
 * and they can confirm the SHAPE of a model answer, but nothing here validates
 * whether a model's content is correct, and a simulated lane has no content to
 * validate at all.
 * @param {any} execution
 * @param {{ repo: string }} options
 */
export async function validateExecution(execution, options) {
  const fs = await import("node:fs");
  const path = await import("node:path");
  /** @type {{ name: string, ok: boolean|null, detail: string }[]} */
  const checks = [];

  checks.push({
    name: "output present",
    ok: Boolean(execution?.output) && Object.keys(execution.output).length > 0,
    detail: "the executor returned a non-empty output object",
  });

  checks.push({
    name: "lane declared",
    ok: typeof execution?.lane === "string" && execution.lane.length > 0,
    detail: "every execution names the lane it ran in",
  });

  // Only a real, non-simulated answer can be checked against the repository.
  const cited = [...(execution?.output?.primaryFiles ?? []), ...(execution?.output?.topFiles ?? []).map((/** @type {any} */ file) => file.path ?? file)].filter(
    (value) => typeof value === "string",
  );

  if (execution?.kind === "simulated") {
    checks.push({ name: "cited files exist", ok: null, detail: "skipped: a simulated lane cites no files it actually read" });
  } else if (!cited.length) {
    checks.push({ name: "cited files exist", ok: null, detail: "skipped: this execution cited no files" });
  } else {
    const missing = cited.filter((file) => !fs.existsSync(path.resolve(options.repo ?? ".", file)));
    checks.push({
      name: "cited files exist",
      ok: missing.length === 0,
      detail: missing.length ? `missing: ${missing.slice(0, 3).join(", ")}` : `${cited.length} cited path(s) resolve on disk`,
    });
  }

  checks.push({
    name: "cost accounted",
    ok: execution?.tokens === null ? true : typeof execution?.tokens === "number",
    detail: execution?.tokens === null ? "no tokens were billed (nothing to account)" : `${execution?.tokens} tokens reported`,
  });

  return {
    ok: checks.every((check) => check.ok !== false),
    checks,
    limits: [
      "content correctness is not checked here, only shape and citations",
      execution?.kind === "simulated" ? "this lane was simulated: there was no model output to validate" : null,
    ].filter(Boolean),
  };
}

/**
 * Totals across a run. Tokens stay `null` when nothing measured any, which is
 * the difference between "this run was free" and "we did not look".
 * @param {import('./schema.js').StageEvent[]} events
 */
export function summarise(events) {
  const measuredTokens = events.map((event) => event.tokens).filter((value) => typeof value === "number");
  const measuredCost = events.map((event) => event.costUsd).filter((value) => typeof value === "number");
  return {
    stages: events.length,
    tokens: measuredTokens.length ? measuredTokens.reduce((a, b) => a + b, 0) : null,
    costUsd: measuredCost.length ? Number(measuredCost.reduce((a, b) => a + b, 0).toFixed(6)) : null,
  };
}
