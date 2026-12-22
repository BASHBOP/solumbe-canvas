// The plan block an agent is asked to write before it edits (pair-programming
// view, step 5: the Understand and Plan phases).
//
// The agent writes a short fenced block in its normal progress message:
//
//     ```plan
//     problem: <the problem, in the agent's own words>
//     plain problem: <the same problem, in words anyone could follow>
//     option A: <one way to do it> | trade-off: <what it costs and what it buys> | plain: <what it means, as an outcome>
//     option B: <another real way> | trade-off: <...> | plain: <...>
//     chosen: A — because <why this one>
//     files: src/one.js, src/two.js
//     ```
//
// One tagged line per item, so an agent finds it easy to write and a parser can
// read it without guessing: `problem:`, `plain problem:`, `option <id>:` (label, then
// `| trade-off:` and `| plain:` in either order), `chosen:` (the id, then the reason)
// and `files:` (comma separated, relative). The plain lines are optional: they are the
// agent's own plain-words version, shown in the Plain reading. A missing one is a gap;
// Canvas never writes one for the agent.
// A line that is not one of those continues the line before it. Only the first
// block of a message is read, and nothing outside the block is looked at.
//
// The text is the agent's claim and is untrusted. The parser keeps it as plain
// strings, caps their length, drops control characters and terminal escapes,
// and never interprets it: the page shows it as text under a fixed label, so
// nothing in a plan can pass for something Canvas or Solumbe said. Nothing is
// ever filled in for a missing part: a block with no options has no options.
//
// The record is shaped for a later decision point (step 7):
//   { problem, plainProblem, options: [{ id, label, tradeoff, plain }], chosen: { id, why, listed } | null,
//     files: string[], issues: string[], source?: { stepId, seq } }
// `source` is added by the caller that knows which step carried the block.

import { PLAIN_MAX, capText, cleanText } from "../public/plain-reading.js";

export const PLAN_PROBLEM_MAX = 600;
export const PLAN_LABEL_MAX = 200;
export const PLAN_TRADEOFF_MAX = 300;
export const PLAN_WHY_MAX = 400;
export const PLAN_OPTIONS_MAX = 6;
export const PLAN_FILES_MAX = 30;
const PATH_MAX = 300;

const PLAN_FORM = [
  "```plan",
  "problem: <the problem, in one or two sentences of your own words>",
  "plain problem: <the same problem in plain words a non-programmer could follow: no file names, no code terms>",
  "option A: <one way to do it> | trade-off: <what it costs and what it buys> | plain: <what it means for the product or the user, as an outcome, in plain words>",
  "option B: <another way you really considered> | trade-off: <what it costs and what it buys> | plain: <the outcome, in plain words>",
  "chosen: A — because <why this one>",
  "files: <repository-relative path>, <repository-relative path>",
  "```",
];
/** How an agent declares an edit and its plain line, so the live edit view and the Plain reading can show them. */
export const DECLARATION_FORM = "relative/path:line — <reason, technical> | plain: <what changes, in plain words, no file names or code terms>";
/** The agent's closing line. */
export const PLAIN_SUMMARY_FORM =
  "End your report with one line that starts `plain:` and says in two or three plain sentences what changed and what you could not check. No file names or code terms.";
const PLAN_RULES =
  "List only options you really considered. One option is fine when there was no real alternative; do not invent options to fill the block. `files:` names the files you expect to edit.";

/** The instruction an agent gets in its one prompt when it cannot take a planning turn of its own. */
export const PLAN_INSTRUCTION = [
  "Before you edit any file, write a short plan in your normal progress message as a fenced block marked plan, in exactly this form (one line per item, short and plain):",
  ...PLAN_FORM,
  PLAN_RULES + " If your plan changes later, write a new plan block.",
  "Before each edit, when you know the line, state it on its own line in your progress message as " + DECLARATION_FORM,
].join("\n");

/** The first turn of an agent that takes more than one turn: plan only, edit nothing. */
export const PLANNING_INSTRUCTION = [
  "This is the planning turn. Do not edit any file yet. Read what you need, then reply with only the plan block, in exactly this form (one line per item, short and plain):",
  ...PLAN_FORM,
  PLAN_RULES + " Write nothing outside the block. You will be asked to make the change in the next turn.",
].join("\n");

/** The whole prompt's instruction when the user asked for a plan and no edits: the run ends with the plan, and the user decides. */
export const PLAN_ONLY_INSTRUCTION = [
  "The user asked for a plan only, so this run is read-only. Do not edit, create or delete any file, and do not commit. Read what you need, then reply with the plan block, in exactly this form (one line per item, short and plain):",
  ...PLAN_FORM,
  PLAN_RULES,
  "After the block, answer what the user asked about the plan, such as the files for each criterion or what blocks one. Say what you could not check. The user reads this and decides whether you go ahead.",
].join("\n");

/** The second turn, when the planning turn produced a plan Canvas could read. */
export const EDIT_INSTRUCTION = `Now make the change, following your plan. If it changes, write a new plan block. Before each edit, when you know the line, state it on its own line in your progress message as ${DECLARATION_FORM}`;

/** The second turn, when it did not. Canvas does not write a plan for the agent and does not ask again. */
export const EDIT_INSTRUCTION_NO_PLAN = `Canvas could not read a plan block from your last reply. Make the change now. If you settle on a plan, write it as a plan block in the same form as before. Before each edit, when you know the line, state it on its own line in your progress message as ${DECLARATION_FORM}`;

/** Does a parsed plan say anything at all? @param {ReturnType<typeof parsePlan>} plan */
export const isReadablePlan = (plan) => Boolean(plan && (plan.problem || plan.plainProblem || plan.options.length || plan.chosen || plan.files.length));

/** Control characters and terminal escapes out; the rest is the agent's own text. */
const plain = cleanText;

/** @param {string} value @param {number} max */
const cap = capText;

const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*plan[ \t]*\r?\n([\s\S]*?)(?:\r?\n[ \t]{0,3}\1[ \t]*(?:\r?\n|$)|(?![\s\S]))/im;
const TAGGED = /^(?:[-*][ \t]+)?(plain[ \t]+problem|problem|option[ \t]+([A-Za-z0-9_-]{1,8})|chosen|files?)[ \t]*:[ \t]*(.*)$/i;

/** @param {string} entry @param {string} cwd @returns {string} "" when the entry is not a repository-relative path */
function repoPath(entry, cwd) {
  let file = plain(entry)
    .replace(/^[-*][ \t]+/, "")
    .replace(/^[`'"]+|[`'",;.]+$/g, "");
  if (cwd && file.startsWith(cwd.replace(/\/$/, "") + "/")) file = file.slice(cwd.replace(/\/$/, "").length + 1);
  file = file.replace(/^(?:\.\/)+/, "");
  if (!file || file.length > PATH_MAX || file.startsWith("/") || file.startsWith("\\") || /^[A-Za-z]:/.test(file) || file.split(/[\\/]/).includes(".."))
    return "";
  return file;
}

/**
 * Read the plan block in one agent message.
 * @param {string} text the message as the agent wrote it
 * @param {{ cwd?: string }} [options] `cwd`: the worktree, so an absolute path inside it is made relative
 * @returns {null | { problem: string, plainProblem: string, options: { id: string, label: string, tradeoff: string, plain: string }[], chosen: null | { id: string, why: string, listed: boolean }, files: string[], issues: string[] }}
 *   null when the message has no plan block. A block that could not be read is returned with empty parts and an issue.
 */
export function parsePlan(text, { cwd = "" } = {}) {
  const match = FENCE.exec(String(text ?? ""));
  if (!match) return null;
  /** @type {string[]} */
  const issues = [];
  let problem = "";
  let plainProblem = "";
  /** @type {{ id: string, text: string }[]} */
  const rawOptions = [];
  /** @type {string | null} */
  let chosenText = null;
  let filesText = "";
  /** @type {null | { set: (value: string) => void }} */
  let last = null;
  let ignored = 0;
  for (const raw of match[2].split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const tag = TAGGED.exec(line);
    if (!tag) {
      if (last) last.set(" " + line);
      else ignored += 1;
      continue;
    }
    const name = tag[1].toLowerCase();
    const value = tag[3];
    if (name.startsWith("plain")) {
      plainProblem = plainProblem ? plainProblem + " " + value : value;
      last = { set: (more) => (plainProblem += more) };
    } else if (name === "problem") {
      problem = problem ? problem + " " + value : value;
      last = { set: (more) => (problem += more) };
    } else if (name.startsWith("option")) {
      const entry = { id: tag[2], text: value };
      rawOptions.push(entry);
      last = { set: (more) => (entry.text += more) };
    } else if (name === "chosen") {
      chosenText = (chosenText ?? "") + value;
      last = { set: (more) => (chosenText += more) };
    } else {
      filesText += (filesText ? "," : "") + value;
      last = { set: (more) => (filesText += more) };
    }
  }
  if (ignored) issues.push(`${ignored} line${ignored === 1 ? "" : "s"} before the first tag could not be read`);

  /** @type {{ id: string, label: string, tradeoff: string, plain: string }[]} */
  const options = [];
  for (const entry of rawOptions) {
    const id = plain(entry.id);
    if (options.some((option) => option.id.toLowerCase() === id.toLowerCase())) {
      issues.push(`option ${cap(id, 8)} is listed more than once; the first was kept`);
      continue;
    }
    if (options.length >= PLAN_OPTIONS_MAX) {
      issues.push(`only the first ${PLAN_OPTIONS_MAX} options were kept`);
      break;
    }
    // The label, then `| trade-off:` and `| plain:` segments in either order.
    const parts = entry.text.split(/\|[ \t]*(trade-?off|plain)[ \t]*:/i);
    const label = plain(parts[0]);
    let tradeoff = "";
    let plainLine = "";
    let hasTradeoff = false;
    for (let i = 1; i < parts.length; i += 2) {
      if (/^plain$/i.test(parts[i])) plainLine = plainLine || plain(parts[i + 1]);
      else {
        hasTradeoff = true;
        tradeoff = tradeoff || plain(parts[i + 1]);
      }
    }
    if (!hasTradeoff) issues.push(`option ${id} has no trade-off`);
    options.push({ id, label: cap(label, PLAN_LABEL_MAX), tradeoff: cap(tradeoff, PLAN_TRADEOFF_MAX), plain: cap(plainLine, PLAIN_MAX) });
  }

  /** @type {null | { id: string, why: string, listed: boolean }} */
  let chosen = null;
  if (chosenText !== null) {
    const pick = /^(?:option[ \t]+)?([A-Za-z0-9_-]{1,8})\b[ \t]*(?:[—–:-]+[ \t]*)?(?:because[ \t]*:?[ \t]*)?([\s\S]*)$/i.exec(plain(chosenText));
    if (pick) {
      const listed = options.some((option) => option.id.toLowerCase() === pick[1].toLowerCase());
      chosen = { id: pick[1], why: cap(plain(pick[2]), PLAN_WHY_MAX), listed };
      if (!listed) issues.push(`the chosen option ${pick[1]} is not one of the options listed`);
      if (!chosen.why) issues.push("no reason was given for the choice");
    } else issues.push("the chosen line could not be read");
  }

  /** @type {string[]} */
  const files = [];
  let dropped = 0;
  for (const entry of filesText.split(",")) {
    if (!entry.trim()) continue;
    const file = repoPath(entry, cwd);
    if (!file) dropped += 1;
    else if (!files.includes(file)) files.push(file);
  }
  if (files.length > PLAN_FILES_MAX) {
    files.length = PLAN_FILES_MAX;
    issues.push(`only the first ${PLAN_FILES_MAX} files were kept`);
  }
  if (dropped)
    issues.push(
      `${dropped} file name${dropped === 1 ? " was" : "s were"} left out because ${dropped === 1 ? "it was" : "they were"} not a path inside the repository`,
    );

  const result = { problem: cap(plain(problem), PLAN_PROBLEM_MAX), plainProblem: cap(plain(plainProblem), PLAIN_MAX), options, chosen, files, issues };
  if (!result.problem && !result.plainProblem && !options.length && !chosen && !files.length)
    result.issues = ["the plan block had none of the lines Canvas reads"];
  return result;
}
