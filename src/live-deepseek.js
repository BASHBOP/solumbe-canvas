// The live model lanes, DeepSeek edition: real chat-completion calls behind the
// same executor contract the simulated stand-ins use.
//
// Opt-in only. Nothing imports this unless `--live deepseek` is passed, and
// enabling it requires DEEPSEEK_API_KEY, so a process left running can never
// spend money it was not explicitly told to spend.
//
// The two honesty rules carry over unchanged:
//   - `tokens` is what the API reported in `usage`, never an estimate.
//   - `costUsd` stays `null`. DeepSeek returns no price, and a number derived
//     from a price list would be an estimate standing in for a billed figure.
//
// What leaves the machine is what live.js sends: the request text, the
// classified intent, and the repository-relative PATHS (and risk flags) of the
// files the context stage picked. No file contents are read or sent. The prompt
// builder is imported rather than copied so the two providers cannot drift.

import { registerExecutor } from "./executors.js";
import { buildPrompt } from "./live.js";

const API_URL = "https://api.deepseek.com/chat/completions";
const TIMEOUT_MS = 60_000;
const MAX_TOKENS = 1024;

/**
 * The tier the router picked decides the model. Only `premium` gets the
 * reasoning model: deepseek-reasoner thinks before it answers, which is the
 * point of a premium tier and the wrong trade for the two below it.
 */
export const MODEL_BY_TIER = {
  cheap: "deepseek-chat",
  mid: "deepseek-chat",
  premium: "deepseek-reasoner",
};

/**
 * @param {string} lane
 * @param {{ apiKey: string, fetchImpl?: typeof fetch }} settings
 * @returns {import('./executors.js').Executor}
 */
export function deepseekExecutor(lane, { apiKey, fetchImpl = fetch }) {
  return async ({ request, intent, context, routing }) => {
    const tier = /** @type {keyof typeof MODEL_BY_TIER} */ (routing?.tier);
    const model = MODEL_BY_TIER[tier] ?? MODEL_BY_TIER.mid;

    const response = await fetchImpl(API_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        max_tokens: MAX_TOKENS,
        messages: [
          {
            role: "system",
            content: "You are advising on a change to a code repository. Be concrete and brief, and never claim to have read file contents you were not shown.",
          },
          { role: "user", content: buildPrompt({ request, intent, context }) },
        ],
      }),
      signal: globalThis.AbortSignal.timeout(TIMEOUT_MS),
    });

    if (!response.ok) {
      // The body of an API error is the reason; the request headers (and so the key) never appear in it.
      const body = await response.text().catch(() => "");
      const failure = /** @type {Error & { retryable?: boolean, status?: number }} */ (
        new Error(`DeepSeek API ${response.status}: ${body.slice(0, 300) || response.statusText}`)
      );
      failure.status = response.status;
      // A 4xx other than "slow down" or "timed out" means the request itself is wrong (bad key, bad body); repeating it cannot help.
      failure.retryable = !(response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429);
      throw failure;
    }

    const payload = /** @type {any} */ (await response.json());
    const usage = payload.usage ?? {};
    const measured = typeof usage.prompt_tokens === "number" && typeof usage.completion_tokens === "number";
    const choice = (payload.choices ?? [])[0] ?? {};
    const text = choice.message?.content ?? "";

    return {
      kind: "model",
      lane,
      engine: payload.model ?? model,
      // What we asked for, beside what the API says answered. The canvas flags a difference.
      requestedModel: model,
      tokens: measured ? usage.prompt_tokens + usage.completion_tokens : null,
      costUsd: null,
      output: {
        text,
        model: payload.model ?? model,
        stopReason: choice.finish_reason ?? null,
        usage: {
          inputTokens: usage.prompt_tokens ?? null,
          outputTokens: usage.completion_tokens ?? null,
        },
      },
    };
  };
}

/**
 * Replace both model lanes with live DeepSeek executors. Throws without a key
 * rather than falling back to a simulation nobody asked for.
 * @param {{ apiKey?: string, fetchImpl?: typeof fetch }} [settings]
 * @returns {{ lanes: string[], models: typeof MODEL_BY_TIER }}
 */
export function enableLiveLanes(settings = {}) {
  const apiKey = settings.apiKey ?? process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("--live deepseek needs DEEPSEEK_API_KEY in the environment. Without it the model lanes stay simulated.");
  for (const lane of ["fast", "reasoning"]) {
    registerExecutor(lane, deepseekExecutor(lane, { apiKey, fetchImpl: settings.fetchImpl }), {
      simulated: false,
    });
  }
  return { lanes: ["fast", "reasoning"], models: MODEL_BY_TIER };
}
