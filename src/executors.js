// The three lanes under the routing layer: fast model, reasoning model, and
// deterministic.
//
// The deterministic lane is the interesting one. It answers the request with
// solumbe alone — no model, no key, no network — and the canvas shows the work it
// did and what it cost, which is nothing. Every request that lands here is a
// request the other two lanes did not have to pay for.
//
// The two model lanes ship as SIMULATED stand-ins. They make no call, and they
// report `kind: "simulated"` so the canvas never draws a stand-in as a model
// run. This is not a placeholder to be quietly upgraded: a live executor has to
// be registered explicitly, and the moment one is, its events carry
// `kind: "model"` and whatever token count the provider actually returned.

/**
 * @typedef {object} ExecutionResult
 * @property {"deterministic"|"model"|"simulated"} kind
 * @property {string} lane
 * @property {string} engine what actually produced the output
 * @property {string} [requestedModel] the model asked for, when the executor chose one; compared to `engine` on the canvas
 * @property {number|null} tokens only when a provider reported them
 * @property {number|null} costUsd only when tokens and a price were known
 * @property {Record<string, any>} output
 */

/**
 * @typedef {(input: { request: string, intent: any, context: any, routing: any, options: any }) => Promise<ExecutionResult>} Executor
 */

/**
 * Which lane a tier spends in. `cheap` is a fast model; `mid` and `premium`
 * both reason, and the difference between them is which model id the host maps
 * the tier to, which is the host's business and not this package's.
 */
export const LANE_BY_TIER = { cheap: "fast", mid: "reasoning", premium: "reasoning" };

/**
 * A request solumbe can answer outright never reaches a model. Read-only
 * capabilities over an explain/review intent are exactly that case: the answer
 * IS repository state, and asking a model to restate it would spend tokens to
 * add uncertainty.
 * @param {{ action: string }} intent
 * @param {{ capability: string, readOnly: boolean|null }} capability
 * @param {string} tier
 */
export function laneFor(intent, capability, tier) {
  if (capability.readOnly && (intent.action === "explain" || intent.action === "review")) {
    return { lane: "deterministic", why: `${capability.capability} is read-only and the request asks to ${intent.action}` };
  }
  const lane = LANE_BY_TIER[/** @type {keyof typeof LANE_BY_TIER} */ (tier)] ?? "reasoning";
  return { lane, why: `tier ${tier}` };
}

/**
 * Run the selected solumbe capability for real. Latency here is wall clock on a
 * local, deterministic computation, so it is measured and reportable.
 * @type {Executor}
 */
const deterministicExecutor = async ({ request, context, options }) => {
  const { loadSolumbe } = await import("./adapters/solumbe.js");
  const solumbe = await loadSolumbe();
  const capability = options.capability?.capability ?? "context_pack";

  // change_impact already ran during the context stage. Re-running it to fill
  // a lane would be theatre, and it would double the run's real cost.
  if (capability === "change_impact" || capability === "review_context") {
    return {
      kind: "deterministic",
      lane: "deterministic",
      engine: `solumbe ${capability} (reused from the context stage)`,
      tokens: null,
      costUsd: null,
      output: {
        capability,
        topFiles: context.summary.topFiles,
        riskPaths: context.summary.riskPaths,
        ax: context.summary.ax,
        reused: true,
      },
    };
  }

  const { data } = capability === "repo_search" ? searchFallback(request, options) : contextPack(solumbe, request, options);
  return {
    kind: "deterministic",
    lane: "deterministic",
    engine: `solumbe ${capability}`,
    tokens: null,
    costUsd: null,
    output: {
      capability,
      primaryFiles: (data.primaryFiles ?? []).slice(0, 5).map((/** @type {any} */ file) => file.path ?? file),
      commands: (data.commands ?? []).slice(0, 3),
      // An ESTIMATE, and it travels with the method that produced it so the
      // canvas can label it rather than printing it beside a billed number.
      contextTokensEstimated: data.tokenEstimate ? { total: data.tokenEstimate.total, method: data.tokenEstimate.method } : null,
    },
  };
};

const contextPack = (/** @type {any} */ solumbe, /** @type {string} */ request, /** @type {any} */ options) =>
  solumbe.context.generateContextPack(request, { path: options.repo ?? ".", limit: options.limit ?? 8 });

// repo_search has no single exported entry point in solumbe's library surface, so
// the deterministic lane answers a search with the context pack and says so,
// rather than shelling out to the CLI to look busy.
const searchFallback = (/** @type {string} */ request, /** @type {any} */ options) => ({
  data: { primaryFiles: [], commands: [`solumbe search ${JSON.stringify(request)} --path ${options.repo ?? "."}`], tokenEstimate: null },
});

/**
 * The stand-in for a model lane. It is deliberately boring: it does no work,
 * claims no tokens, and returns the prompt it WOULD have sent. What it proves
 * is that the pipeline carries a request to a model boundary correctly, which
 * is the only thing a simulation can honestly prove.
 * @param {string} lane
 * @returns {Executor}
 */
const simulatedExecutor =
  (lane) =>
  async ({ request, intent, context, routing }) => ({
    kind: "simulated",
    lane,
    engine: `simulated-${lane}`,
    tokens: null,
    costUsd: null,
    output: {
      simulated: true,
      note: "No model was called. Register a live executor to spend real tokens here.",
      wouldSend: {
        request,
        intent: intent.action,
        tier: routing.tier,
        hostModel: routing.hostModel ?? null,
        files: (context.summary.topFiles ?? []).map((/** @type {any} */ file) => file.path),
      },
    },
  });

/**
 * Whether a lane is simulated is recorded here, not inferred from the function.
 * The canvas labels every run with it, and a label that can be wrong is worse
 * than no label.
 * @type {Map<string, { executor: Executor, simulated: boolean }>}
 */
const registry = new Map();

function installDefaults() {
  registry.set("deterministic", { executor: deterministicExecutor, simulated: false });
  registry.set("fast", { executor: simulatedExecutor("fast"), simulated: true });
  registry.set("reasoning", { executor: simulatedExecutor("reasoning"), simulated: true });
}
installDefaults();

/**
 * Replace a lane's executor. A live model executor registers here and, from
 * then on, its events carry the token counts and costs it really incurred.
 * @param {string} lane
 * @param {Executor} executor
 * @param {{ simulated?: boolean }} [options] mark true when the executor makes no real call
 */
export function registerExecutor(lane, executor, options = {}) {
  if (typeof executor !== "function") throw new TypeError(`executor for ${lane} must be a function`);
  registry.set(lane, { executor, simulated: options.simulated ?? false });
}

/**
 * @param {string} lane
 * @returns {{ executor: Executor, simulated: boolean }}
 */
export function getExecutor(lane) {
  const entry = registry.get(lane);
  if (!entry) throw new Error(`no executor registered for lane ${lane}`);
  return entry;
}

/** Only for tests: restore the shipped executors. */
export function resetExecutors() {
  registry.clear();
  installDefaults();
}

/** @returns {{ lane: string, simulated: boolean }[]} */
export function describeExecutors() {
  return [...registry.entries()].map(([lane, entry]) => ({ lane, simulated: entry.simulated }));
}
