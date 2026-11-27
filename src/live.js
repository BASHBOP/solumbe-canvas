// The live model lanes: real Anthropic Messages API calls behind the same
// executor contract the simulated stand-ins use.
//
// Opt-in only. Nothing imports this unless `--live` is passed, and enabling it
// requires ANTHROPIC_API_KEY, so a process left running can never spend money
// it was not explicitly told to spend.
//
// Two honesty rules carry over from the schema:
//   - `tokens` is what the API reported in `usage`, never an estimate.
//   - `costUsd` stays `null`. The API returns no price, and a number derived
//     from a price list would be an estimate standing in for a billed figure.
//
// What leaves the machine: the request text, the classified intent, and the
// repository-relative PATHS (and risk flags) of the files the context stage
// picked. No file contents are read or sent.

import { registerExecutor } from "./executors.js";

const API_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";
const TIMEOUT_MS = 60_000;
const MAX_TOKENS = 1024;

/** The tier the router picked decides the model; lanes only decide the kind of work. */
export const MODEL_BY_TIER = {
  cheap: "claude-haiku-4-5-20251001",
  mid: "claude-sonnet-5",
  premium: "claude-opus-5-5",
};

/**
 * @param {{ request: string, intent: any, context: any }} input
 * @returns {string}
 */
export function buildPrompt({ request, intent, context }) {
  const files = (context?.summary?.topFiles ?? []).map((/** @type {any} */ file) => `- ${file.path ?? file}`);
  const risks = context?.summary?.riskPaths ?? [];
  return [
    `Request: ${request}`,
    `Classified action: ${intent?.action ?? "unknown"}`,
    files.length ? `Files solumbe flagged as most relevant (paths only, contents not shown):\n${files.join("\n")}` : "No files were flagged as relevant.",
    risks.length ? `Risk flags: ${risks.join(", ")}` : "No risk flags.",
    "Say how you would approach this request. Refer only to the paths above; do not invent files.",
  ].join("\n\n");
}

/**
 * @param {string} lane
 * @param {{ apiKey: string, fetchImpl?: typeof fetch }} settings
 * @returns {import('./executors.js').Executor}
 */
export function anthropicExecutor(lane, { apiKey, fetchImpl = fetch }) {
  return async ({ request, intent, context, routing }) => {
    const tier = /** @type {keyof typeof MODEL_BY_TIER} */ (routing?.tier);
    const model = MODEL_BY_TIER[tier] ?? MODEL_BY_TIER.mid;

    const response = await fetchImpl(API_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": API_VERSION },
      body: JSON.stringify({
        model,
        max_tokens: MAX_TOKENS,
        system: "You are advising on a change to a code repository. Be concrete and brief, and never claim to have read file contents you were not shown.",
        messages: [{ role: "user", content: buildPrompt({ request, intent, context }) }],
      }),
      signal: globalThis.AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!response.ok) {
      // The body of an API error is the reason; the request headers (and so the key) never appear in it.
      const body = await response.text().catch(() => "");
      const failure = /** @type {Error & { retryable?: boolean, status?: number }} */ (
        new Error(`Anthropic API ${response.status}: ${body.slice(0, 300) || response.statusText}`)
      );
      failure.status = response.status;
      // A 4xx other than "slow down" or "timed out" means the request itself is wrong (bad key, bad body); repeating it cannot help.
      failure.retryable = !(response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429);
      throw failure;
    }

    const payload = /** @type {any} */ (await response.json());
    const usage = payload.usage ?? {};
    const measured = typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number";
    const inputTokens =
      typeof usage.input_tokens === "number" ? usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) : null;
    const text = (payload.content ?? [])
      .filter((/** @type {any} */ block) => block.type === "text")
      .map((/** @type {any} */ block) => block.text)
      .join("");

    return {
      kind: "model",
      lane,
      engine: payload.model ?? model,
      // What we asked for, beside what the API says answered. The canvas flags a difference.
      requestedModel: model,
      tokens: measured ? inputTokens + usage.output_tokens : null,
      costUsd: null,
      output: {
        text,
        model: payload.model ?? model,
        stopReason: payload.stop_reason ?? null,
        usage: { inputTokens, outputTokens: usage.output_tokens ?? null },
      },
    };
  };
}

/**
 * Replace both model lanes with live executors. Throws without a key rather
 * than falling back to a simulation nobody asked for.
 * @param {{ apiKey?: string, fetchImpl?: typeof fetch }} [settings]
 * @returns {{ lanes: string[], models: typeof MODEL_BY_TIER }}
 */
export function enableLiveLanes(settings = {}) {
  const apiKey = settings.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("--live needs ANTHROPIC_API_KEY in the environment. Without it the model lanes stay simulated.");
  for (const lane of ["fast", "reasoning"]) {
    registerExecutor(lane, anthropicExecutor(lane, { apiKey, fetchImpl: settings.fetchImpl }), { simulated: false });
  }
  return { lanes: ["fast", "reasoning"], models: MODEL_BY_TIER };
}
