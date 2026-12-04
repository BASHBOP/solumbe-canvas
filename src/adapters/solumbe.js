// The read-only adapter into solumbe.
//
// This package is an OBSERVER of solumbe, not a participant in it. Everything
// here calls solumbe's exported functions, reads what comes back, and writes
// nothing solumbe will later read. That is the same boundary the model router
// draws in docs/18-model-routing: a surface that watches the gate must never
// become an input to it.
//
// solumbe is imported lazily so that a canvas can boot, serve its page and
// explain the problem when solumbe is missing, instead of dying at import time
// with a resolver stack trace.

import { createRequire } from "node:module";

export function solumbeVersion() {
  return String(createRequire(import.meta.url)("@bashbop/solumbe/package.json").version);
}

/** @type {any} */
let cached = null;

/**
 * @returns {Promise<any>}
 */
export async function loadSolumbe() {
  if (cached) return cached;
  try {
    const [impact, ax, route, mcp, context] = await Promise.all([
      import("@bashbop/solumbe/src/lib/impact.js"),
      import("@bashbop/solumbe/src/lib/ax.js"),
      import("@bashbop/solumbe/src/lib/model-route.js"),
      import("@bashbop/solumbe/src/lib/mcp.js"),
      import("@bashbop/solumbe/src/lib/context-engine.js"),
    ]);
    cached = { impact, ax, route, mcp, context };
    return cached;
  } catch (error) {
    throw new Error(
      `solumbe could not be loaded: ${/** @type {any} */ (error)?.message ?? error}\n` +
        "The canvas reads solumbe's own libraries. Install it (`npm i @bashbop/solumbe`) " +
        "or link a checkout (`npm run link:solumbe`).",
    );
  }
}

/** Only for tests: drop the memoised modules. */
export function resetSolumbe() {
  cached = null;
}

/**
 * Verbs solumbe's own request surface sees most, mapped to the action the rest of
 * the pipeline branches on. A request matching nothing is `change`, which is
 * the honest default: something is being altered, we cannot say what kind.
 */
const ACTIONS = [
  { action: "fix", words: ["fix", "bug", "broken", "fails", "failing", "error", "regression", "crash", "why"] },
  { action: "add", words: ["add", "implement", "introduce", "create", "support", "new"] },
  { action: "migrate", words: ["migrate", "upgrade", "port", "move", "rename", "refactor", "rework"] },
  { action: "remove", words: ["remove", "delete", "drop", "deprecate", "clean"] },
  { action: "explain", words: ["explain", "how", "what", "where", "understand", "document", "docs"] },
  { action: "review", words: ["review", "gate", "merge", "ship", "release", "approve"] },
];

/**
 * Classify a request using solumbe's own tokenizer, so the canvas and solumbe agree
 * on what a word is. Deterministic and explainable: every classification
 * carries the terms that produced it.
 * @param {string} request
 * @param {any} solumbe
 */
export function classifyRequest(request, solumbe) {
  const text = String(request ?? "").toLowerCase();
  const weighted = solumbe.impact.weightedQueryTerms(request);
  const terms = [...weighted.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, 8)
    .map(([term, weight]) => ({ term, weight }));

  /** @type {string[]} */
  const matched = [];
  let action = "change";
  for (const candidate of ACTIONS) {
    const hits = candidate.words.filter((word) => new RegExp(`\\b${word}`, "i").test(text));
    if (hits.length && action === "change") {
      action = candidate.action;
      matched.push(...hits);
    }
  }

  return {
    action,
    why: matched.length ? `matched ${matched.slice(0, 3).join(", ")}` : "no action verb matched; defaulted to change",
    topics: terms.map((entry) => entry.term).slice(0, 5),
    terms,
  };
}

/**
 * The repository half: what solumbe believes this request touches. One impact
 * pass, reused downstream so the pipeline never pays for it twice.
 * @param {string} request
 * @param {{ repo?: string, top?: number }} [options]
 */
export async function inspectContext(request, options = {}) {
  const solumbe = await loadSolumbe();
  const repo = options.repo ?? ".";
  const top = options.top ?? 8;
  const impact = solumbe.impact.generateImpact(request, { path: repo, top }).data;
  const ax = solumbe.ax.generateAxScore(request, { path: repo, top, impact });
  const signals = solumbe.route.signalsFrom(impact, ax);
  return {
    impact,
    ax,
    signals,
    summary: {
      repo: signals.repoName,
      ax: signals.ax,
      containment: signals.containment,
      owners: signals.owners,
      candidates: signals.candidates,
      moduleSpread: signals.moduleSpread,
      riskPaths: signals.riskPaths,
      topFiles: (impact.topFiles ?? []).slice(0, 5).map((/** @type {any} */ file) => ({
        path: file.path,
        kind: file.kind,
        why: (file.reasons ?? []).slice(0, 2),
      })),
    },
  };
}

/**
 * Which solumbe capability answers this request. The mapping is a judgement and
 * says so; what is NOT a judgement is the catalog it draws from — every name
 * returned is checked against solumbe's real MCP tool list, so this cannot drift
 * into recommending a tool that no longer exists.
 */
const CAPABILITY_BY_ACTION = {
  fix: "change_impact",
  add: "context_pack",
  migrate: "change_impact",
  remove: "change_impact",
  explain: "repo_search",
  review: "review_gate",
  change: "context_pack",
};

const FALLBACK_CAPABILITY = "context_pack";

/**
 * @param {{ action: string }} intent
 * @param {{ summary: { riskPaths: string[] } }} context
 * @param {any} solumbe
 */
export function selectCapability(intent, context, solumbe) {
  const catalog = new Map(solumbe.mcp.tools.map((/** @type {any} */ tool) => [tool.name, tool]));
  let name = CAPABILITY_BY_ACTION[/** @type {keyof typeof CAPABILITY_BY_ACTION} */ (intent.action)] ?? FALLBACK_CAPABILITY;
  let why = `action "${intent.action}"`;

  // A request that already implicates a risk-flagged path wants the review
  // surface, whatever its verb said: "tidy the login copy" is still auth.
  if ((context.summary.riskPaths ?? []).length && name === "context_pack") {
    name = "review_context";
    why = `risk flags present (${context.summary.riskPaths.join(", ")})`;
  }

  let fellBack = false;
  if (!catalog.has(name)) {
    fellBack = true;
    why = `${name} is not in this solumbe's tool catalog; fell back`;
    name = FALLBACK_CAPABILITY;
  }

  const tool = catalog.get(name);
  return {
    capability: name,
    why,
    fellBack,
    readOnly: tool?.annotations?.readOnlyHint ?? null,
    title: tool?.title ?? null,
    catalogSize: catalog.size,
  };
}

/**
 * The JEV / model-selection layer. Offline by default and labelled as such:
 * `source` is "offline" when no model was called, and the canvas prints that
 * word rather than implying a calibrated probability it never received.
 * @param {string} request
 * @param {{ repo?: string, top?: number, offline?: boolean, apiKey?: string }} [options]
 */
export async function routeRequest(request, options = {}) {
  const solumbe = await loadSolumbe();
  const result = await solumbe.route.generateRoute(request, {
    path: options.repo ?? ".",
    top: options.top ?? 8,
    // Offline unless a caller explicitly opts into a vendor call AND supplies a
    // key. The default must never spend money because a page was open.
    offline: options.offline !== false,
    apiKey: options.apiKey,
  });
  // Provider errors may echo credentials. Only a local diagnostic belongs in task history.
  if (options.apiKey && result.model?.fallbackReason) result.model.fallbackReason = "Online analysis unavailable; used local routing.";
  return result;
}
