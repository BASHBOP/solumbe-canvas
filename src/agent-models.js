// Which models the user can choose for each agent. Canvas lists only what the agent itself offers: Claude Code's documented
// aliases, and the list the Codex CLI keeps for its own picker. Copilot and Cursor publish no list Canvas can read, so they have
// none here and keep choosing for themselves.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Aliases of Claude Code's `--model`: each is the latest model of its family. */
const CLAUDE_MODELS = ["fable", "opus", "sonnet", "haiku"].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) }));

// It becomes a command-line argument, so it may not start with a dash or hold spaces.
const MODEL_NAME = /^[A-Za-z0-9][\w.:/[\]-]{0,99}$/;

/** @param {unknown} value @returns {value is string} */
export const isModelName = (value) => typeof value === "string" && MODEL_NAME.test(value);

/** @type {Map<string, { stamp: string, value: any }>} */
const cache = new Map();
/** Read a file through `parse` again only when it changed. Missing or unreadable is null. @param {string} file @param {(text: string) => any} parse */
function readCached(file, parse) {
  try {
    const { mtimeMs, size } = fs.statSync(file);
    const stamp = mtimeMs + ":" + size;
    const known = cache.get(file);
    if (known?.stamp === stamp) return known.value;
    const value = parse(fs.readFileSync(file, "utf8"));
    cache.set(file, { stamp, value });
    return value;
  } catch {
    return null;
  }
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Record<string, { automatic: string|null, choices: { id: string, label: string }[] }>}
 *   `automatic`: the model the agent's own settings name, when Canvas can read it
 */
export function agentModels(env = process.env) {
  const home = env.CODEX_HOME || path.join(env.HOME || os.homedir(), ".codex");
  const choices = readCached(path.join(home, "models_cache.json"), (text) =>
    JSON.parse(text)
      .models.filter((/** @type {any} */ model) => model?.visibility === "list" && isModelName(model.slug))
      .map((/** @type {any} */ model) => ({ id: model.slug, label: String(model.display_name || model.slug).slice(0, 60) })),
  );
  // Only the top-level key, which comes before the first [section].
  const configured = readCached(path.join(home, "config.toml"), (text) => text.split(/^\s*\[/m)[0].match(/^\s*model\s*=\s*["']([^"']+)["']/m)?.[1] ?? null);
  return {
    claude: { automatic: null, choices: CLAUDE_MODELS },
    codex: { automatic: isModelName(configured) ? configured : null, choices: choices ?? [] },
    copilot: { automatic: null, choices: [] },
    cursor: { automatic: null, choices: [] },
  };
}
