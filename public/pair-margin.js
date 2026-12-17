// The thinking beside the typing. Pure functions only (no DOM), so each can be
// tested on its own. Nothing here decides whether an agent's claim is true: it
// reports what was recorded, and says so when nothing was.

import { parseDiff } from "./diff-parse.js";

/** @param {string} file */
export function isPatchFile(file) {
  return /\.(?:patch|diff)$/i.test(String(file ?? ""));
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** @param {string} value */
function headerPath(value) {
  const path = value.replace(/\t.*$/, "").trim();
  return path === "/dev/null" ? "" : path.replace(/^[ab]\//, "");
}

/**
 * Show a line of a patch file as the change it makes to the target file.
 * @param {string[]} lines the patch file, one string per line
 * @param {number} line the 1-based line of the patch the agent is on
 * @returns {{ path: string, line: number, rows: import("./diff-parse.js").DiffRow[], current: number, onHeader: boolean, removed: boolean } | null}
 *   `rows` is one hunk, `current` indexes the row for `line` (the hunk's own header row when the line is not inside a hunk body)
 */
export function patchTarget(lines, line) {
  if (!Array.isArray(lines) || !Number.isInteger(line) || line < 1 || line > lines.length) return null;
  const all = lines.at(-1) === "" ? lines.slice(0, -1) : lines;
  const at = Math.min(line - 1, all.length - 1);
  let from = 0;
  for (let i = 0; i <= at; i++) if (all[i].startsWith("diff --git ")) from = i;
  let to = all.length;
  for (let i = at + 1; i < all.length; i++)
    if (all[i].startsWith("diff --git ")) {
      to = i;
      break;
    }
  const hunks = [];
  let oldName = "",
    newName = "";
  for (let i = from; i < to; i++) {
    if (HUNK.test(all[i])) hunks.push(i);
    else if (!hunks.length && all[i].startsWith("--- ")) oldName = headerPath(all[i].slice(4));
    else if (!hunks.length && all[i].startsWith("+++ ")) newName = headerPath(all[i].slice(4));
  }
  if (!hunks.length) return null;
  const fromGit = /^diff --git a\/.* b\/(.+)$/.exec(all[from])?.[1] ?? "";
  const path = newName || oldName || fromGit;
  if (!path) return null;
  const before = hunks.filter((i) => i <= at);
  const onHeader = !before.length;
  const start = before.length ? before.at(-1) : hunks[0];
  const end = hunks[hunks.indexOf(start) + 1] ?? to;
  const rows = parseDiff(all.slice(start, end).join("\n")).rows;
  const current = onHeader ? 0 : Math.min(at - start, rows.length - 1);
  let target = rows[current];
  let removed = target?.type === "del";
  let number = target?.newNo ?? target?.oldNo;
  if (target?.type === "hunk") number = Number(HUNK.exec(target.text)?.[1]);
  for (let i = current; number === undefined && i > 0; i--) number = rows[i - 1].newNo ?? rows[i - 1].oldNo;
  if (!Number.isFinite(number)) return null;
  if (target?.type === "note") removed = false;
  return { path, line: /** @type {number} */ (number), rows, current, onHeader, removed };
}

/** @typedef {{ type?: string, tool?: string, stepId?: string, status?: string, label?: string, declarations?: string[] }} Step */

// A command counts as a check only when it runs one: a project script or a
// known test, lint or type-check tool. A command that merely mentions one
// (`git checkout`, `cat tests/a.js`, `grep test`) is not evidence.
const CHECK_RUN =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck|check|quality)(?:[:\s]|$)|npx\s+(?:tsc|eslint|vitest|jest|mocha|playwright\s+test|prettier\s+(?:--check|-c))\b|node\s+--test\b|(?:tsc|eslint|vitest|jest|mocha|pytest|mypy|ruff|rspec)(?:\s|$)|go\s+(?:test|vet)\b|cargo\s+(?:test|clippy|check)\b|make\s+(?:test|check|lint)\b|python3?\s+-m\s+(?:pytest|unittest|mypy)\b)/;

/**
 * Does this shell command run a test, lint or type check whose exit status
 * is the check's own? A check piped into another command is left out unless
 * `pipefail` is set, because the pipeline's status is then the last command's.
 * @param {string} command
 */
export function isCheckCommand(command) {
  // Codex reports `/bin/zsh -lc 'npm test'`: judge the command inside the shell.
  const raw = String(command ?? "").trim();
  const wrapped = /^(?:\/\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(raw);
  const text = wrapped ? wrapped[2] : raw;
  const pipefail = /\bpipefail\b/.test(text);
  return text.split(/&&|\|\||;/).some((part) => {
    const [first, ...piped] = part.split("|");
    const run = first.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "");
    return CHECK_RUN.test(run) && (piped.length === 0 || pipefail);
  });
}

/**
 * The index of the step where the agent declared `file:line — reason`, or -1.
 * @param {Step[]} steps
 * @param {string} file
 * @param {number|null|undefined} line
 */
export function declarationIndex(steps, file, line) {
  const anchor = file + ":" + line + " — ";
  return steps.findLastIndex((s) => s.type === "message" && (s.declarations ?? String(s.label ?? "").split("\n")).some((m) => m.trim().startsWith(anchor)));
}

/**
 * Was any test or check recorded after step `from`? Only command steps and
 * their recorded results count; the agent's own words never do.
 * @param {Step[]} steps the run's steps in order, a command's result as a later step with the same stepId
 * @param {number} from index of the step the edit belongs to; later steps are looked at
 * @returns {{ state: "passed"|"failed"|"none", command?: string }}
 */
export function checkAfter(steps, from) {
  const status = new Map();
  for (const s of steps) if (s.stepId && (s.status === "ok" || s.status === "error")) status.set(s.stepId, s.status);
  /** @type {{ state: "passed"|"failed"|"none", command?: string }} */
  let found = { state: "none" };
  const seen = new Set();
  steps.forEach((s, i) => {
    if (i <= from || !s.stepId || seen.has(s.stepId)) return;
    if (!(s.type === "command" || (s.type === "tool" && s.tool === "Bash"))) return;
    const command = String(s.label ?? "")
      .replace(/^\$\s*/, "")
      .trim();
    if (!command) return;
    seen.add(s.stepId);
    const result = status.get(s.stepId);
    if (!result || !isCheckCommand(command)) return;
    found = { state: result === "ok" ? "passed" : "failed", command: command.length > 80 ? command.slice(0, 79) + "…" : command };
  });
  return found;
}

/** @param {{ state: "passed"|"failed"|"none", command?: string }} evidence */
export function checkedText(evidence) {
  if (evidence.state === "passed") return "A check ran after this edit: " + evidence.command + " passed";
  if (evidence.state === "failed") return evidence.command + " failed after this edit";
  return "No check recorded after this edit";
}
