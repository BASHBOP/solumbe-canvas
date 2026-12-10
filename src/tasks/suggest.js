// Suggestions for the composer: acceptance criteria to pick from and a few
// clarifying questions, each with a recommended answer. Deterministic and local:
// they come from solumbe's reading of the request (intent, ranked files, risk
// flags), the repository's own package scripts and its git status. No model.

import fs from "node:fs/promises";
import path from "node:path";

import { classifyRequest, inspectContext, loadSolumbe } from "../adapters/solumbe.js";
import { runGit } from "../git.js";

/**
 * @typedef {{ text: string, recommended: boolean, why: string }} CriterionSuggestion
 * @typedef {{ label: string, recommended: boolean, why: string, criterion?: string, note?: string }} QuestionOption
 * @typedef {{ id: string, prompt: string, options: QuestionOption[] }} Question
 * @typedef {{ intent: string, criteria: CriterionSuggestion[], questions: Question[], notices: string[] }} Suggestions
 */

const QUALITY_SCRIPTS = ["quality", "check", "verify", "ci"];
const UI_FILE = /(^|\/)(public|app|pages|components|ui|views)\/|\.(css|scss|html|vue|svelte|tsx|jsx)$/;

/** Top-level folders (or the file itself, at the root) of the ranked files. @param {string[]} files */
function areas(files) {
  /** @type {string[]} */
  const found = [];
  for (const file of files) {
    const parts = file.split("/");
    const area = parts.length > 1 ? `${parts.slice(0, Math.min(2, parts.length - 1)).join("/")}/` : file;
    if (!found.includes(area)) found.push(area);
  }
  return found;
}

/**
 * The pure half: turn what is known about the request and the repository into
 * suggestions. Exported so it can be tested without a repository.
 * @param {{ intent: string, topFiles?: string[], scripts?: Record<string, string>, dirty?: number, base?: string, riskPaths?: string[] }} input
 * @returns {Suggestions}
 */
export function buildSuggestions(input) {
  const intent = input.intent;
  const files = input.topFiles ?? [];
  const scripts = input.scripts ?? {};
  const risks = input.riskPaths ?? [];
  /** @type {CriterionSuggestion[]} */
  const criteria = [];
  /** @type {Question[]} */
  const questions = [];
  /** @type {string[]} */
  const notices = [];
  const changesCode = intent !== "explain" && intent !== "review";

  const gate = QUALITY_SCRIPTS.find((name) => scripts[name]);
  if (changesCode && gate)
    criteria.push({ text: `npm run ${gate} passes`, recommended: true, why: "The repository's full check: format, lint, types and tests." });
  else if (changesCode && scripts.test) criteria.push({ text: "npm test passes", recommended: true, why: "The repository's test suite." });

  if (intent === "fix")
    criteria.push({
      text: "A regression test reproduces the bug and now passes",
      recommended: true,
      why: "Proves the fix and keeps the bug from coming back.",
    });
  if (intent === "add" && scripts.test)
    criteria.push({ text: "A test covers the new behaviour", recommended: true, why: "New behaviour without a test is unverified." });
  if (intent === "migrate")
    criteria.push({
      text: "Behaviour is unchanged: existing tests pass without edits",
      recommended: true,
      why: "A refactor that needs test edits changed behaviour.",
    });
  if (intent === "remove")
    criteria.push({ text: "No references to the removed code remain", recommended: true, why: "Dangling imports and calls break later." });
  if (intent === "explain")
    criteria.push({ text: "No code changes; the answer names the files it relies on", recommended: true, why: "Keeps an explanation checkable." });

  const scope = areas(files);
  if (changesCode && scope.length && scope.length <= 3)
    criteria.push({
      text: `No changes outside ${scope.join(", ")}`,
      recommended: scope.length <= 2,
      why: "Solumbe ranked these areas for this request; a fence keeps the change contained.",
    });
  if (changesCode && files.some((file) => UI_FILE.test(file)))
    criteria.push({ text: "Works in light and dark theme and at narrow widths", recommended: false, why: "Interface files are in scope." });

  if (intent === "change")
    questions.push({
      id: "kind",
      prompt: "What kind of change is this?",
      options: [
        { label: "Fix a bug", recommended: false, why: "", criterion: "A regression test reproduces the bug and now passes" },
        { label: "Add a feature", recommended: false, why: "", criterion: "A test covers the new behaviour" },
        { label: "Refactor only", recommended: false, why: "", criterion: "Behaviour is unchanged: existing tests pass without edits" },
        { label: "Explain, no code", recommended: false, why: "", criterion: "No code changes; the answer names the files it relies on" },
      ],
    });

  if (changesCode && scripts.test && intent !== "fix" && intent !== "migrate")
    questions.push({
      id: "tests",
      prompt: "Should the agent add or update tests?",
      options: [
        { label: "Yes, cover the change", recommended: true, why: "Changes with tests are checkable.", criterion: "Tests cover the changed behaviour" },
        { label: "No, existing tests are enough", recommended: false, why: "", note: "Do not add new tests; keep the existing suite passing." },
      ],
    });

  if (changesCode && risks.length) {
    const named = risks.slice(0, 3).join(", ");
    questions.push({
      id: "risk",
      prompt: `This request touches risk-sensitive areas (${named}). How careful should the agent be?`,
      options: [
        {
          label: "Only what the task needs",
          recommended: true,
          why: "Lets the task land and keeps the risky surface small.",
          criterion: `Changes to ${named} are limited to what the task needs and covered by a test`,
        },
        { label: "Leave them untouched", recommended: false, why: "", criterion: `No changes to ${named}` },
      ],
    });
  }

  if (input.dirty && changesCode)
    notices.push(
      `Tasks start from ${input.base ?? "the remote's default branch"}, so the ${input.dirty} uncommitted change${input.dirty === 1 ? "" : "s"} in your checkout will not reach the agent.`,
    );

  return { intent, criteria, questions, notices };
}

/** @param {string} repo @returns {Promise<Record<string, string>>} */
async function packageScripts(repo) {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(repo, "package.json"), "utf8"));
    return manifest && typeof manifest.scripts === "object" && manifest.scripts ? manifest.scripts : {};
  } catch {
    return {};
  }
}

/** @param {string} repo */
async function dirtyCount(repo) {
  try {
    const status = await runGit(["status", "--porcelain"], repo);
    return status ? status.split("\n").length : 0;
  } catch {
    return 0;
  }
}

/** Where tasks start: the configured or default branch of the base remote, read locally. @param {string} repo */
async function taskBase(repo) {
  try {
    const remote = await runGit(["config", "--get", "--default", "origin", "solumbe.baseRemote"], repo);
    let branch = await runGit(["config", "--get", "--default", "", "solumbe.baseBranch"], repo);
    if (!branch) branch = (await runGit(["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`], repo)).replace(`${remote}/`, "");
    return branch ? `${remote}/${branch}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The repository half: read the request with solumbe and the repository's own
 * state, then build suggestions.
 * @param {string} request
 * @param {{ repo: string }} options
 * @returns {Promise<Suggestions>}
 */
export async function suggestForRequest(request, options) {
  const solumbe = await loadSolumbe();
  const [classified, context, scripts, dirty, base] = await Promise.all([
    Promise.resolve(classifyRequest(request, solumbe)),
    inspectContext(request, { repo: options.repo, top: 8 }).catch(() => null),
    packageScripts(options.repo),
    dirtyCount(options.repo),
    taskBase(options.repo),
  ]);
  return buildSuggestions({
    intent: classified.action,
    topFiles: (context?.summary.topFiles ?? []).map((/** @type {{ path: string }} */ file) => file.path),
    scripts,
    dirty,
    base,
    riskPaths: context?.summary.riskPaths ?? [],
  });
}
