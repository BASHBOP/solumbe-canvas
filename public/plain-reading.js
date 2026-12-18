// The Plain reading of a run (pair-programming view, step 6).
//
// Two readings of the same recorded run: Code, the technical record, and Plain,
// the agent's own plain lines. This module holds what both the server and the
// page need, and has no DOM:
//
//  - how the agent's plain lines are read from its text (`splitReason`,
//    `parsePlainSummary`, `cleanText`), strictly and as untrusted text;
//  - the reading the user chose, remembered in localStorage (default: Code);
//  - `plainView`, which turns the recorded phases into the rows Plain shows.
//
// Canvas never paraphrases code. A plain line is the agent's, labelled "agent said".
// A missing one is a gap ("No plain line was written"), never text Canvas wrote. The
// only words Canvas writes in Plain are its own counts ("3 checks passed.") and its
// risk notes, and both are labelled as Canvas's own.

import { stripEscapes } from "./mask.js";

export const NO_PLAIN = "No plain line was written";
export const PLAIN_MAX = 300;
export const PLAIN_SUMMARY_MAX = 600;
export const READING_KEY = "canvas.reading";

/** Control characters and terminal escapes out, whitespace collapsed. @param {unknown} value */
export const cleanText = (value) =>
  stripEscapes(String(value ?? ""))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** @param {string} value @param {number} max */
export const capText = (value, max) => (value.length > max ? value.slice(0, max - 1) + "…" : value);

/**
 * An edit declaration's text after its `path:line — `, split into the technical reason and the plain line:
 * `reason | plain: what changed, in plain words`. No plain part gives an empty plain line.
 * @param {unknown} text
 * @returns {{ reason: string, plain: string }}
 */
export function splitReason(text) {
  const value = String(text ?? "");
  const tag = /\s*\|\s*plain\s*:\s*/i.exec(value);
  if (!tag) return { reason: value.trim(), plain: "" };
  return { reason: value.slice(0, tag.index).trim(), plain: capText(cleanText(value.slice(tag.index + tag[0].length)), PLAIN_MAX) };
}

const SUMMARY_TAG = /^[ \t]*(?:\*\*|__)?plain(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(.*)$/i;

/**
 * The agent's closing plain summary: the last `plain: …` line of its message, with the lines that follow it up to the next blank line.
 * @param {unknown} text the message as the agent wrote it
 * @returns {string} "" when there is none
 */
export function parsePlainSummary(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--)
    if (SUMMARY_TAG.test(lines[i])) {
      start = i;
      break;
    }
  if (start < 0) return "";
  const parts = [SUMMARY_TAG.exec(lines[start])?.[1] ?? ""];
  for (let i = start + 1; i < lines.length && lines[i].trim(); i++) parts.push(lines[i]);
  return capText(cleanText(parts.join(" ")), PLAIN_SUMMARY_MAX);
}

/** @typedef {"plain" | "code"} Reading */

/** @returns {Reading} */
function load() {
  try {
    return globalThis.localStorage?.getItem(READING_KEY) === "plain" ? "plain" : "code";
  } catch {
    return "code";
  }
}
let reading = load();
const listeners = new Set();

/** The reading the user chose. It defaults to Code: the spec leaves the default open. */
export const getReading = () => reading;
/** @param {Reading} next */
export function setReading(next) {
  const value = next === "plain" ? "plain" : "code";
  if (value === reading) return;
  reading = value;
  try {
    globalThis.localStorage?.setItem(READING_KEY, value);
  } catch {
    // The choice still holds for this page.
  }
  for (const listener of listeners) listener(value);
}
/** @param {(reading: Reading) => void} listener */
export function onReadingChange(listener) {
  listeners.add(listener);
}

const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many = one + "s") => `${n} ${n === 1 ? one : many}`;

/**
 * @typedef {{ kind: "files", files: string[] } | { kind: "edit", file: string, line: number, reason: string }} Opens what a plain line opens: the exact code it describes
 * @typedef {{ kind: "agent" | "count" | "gap", text: string, option?: string, edit?: { file: string, line: number }, opens?: Opens }} PlainRow
 *   `agent`: the agent's own plain line. `count`: Canvas's own count. `gap`: nothing was written.
 * @typedef {{ id: string, plain: string, code: string, files: string[] }} Risk
 */

/**
 * The risks a run shows in both readings. `plain` carries no file path, function name or diff marker; `code` names the files.
 * Simpler wording must not make a change look safer, so each risk is present in both or in neither.
 * @param {any} model the run read as phases (buildPhases)
 * @returns {Risk[]}
 */
export function risks(model) {
  /** @type {Risk[]} */
  const found = [];
  const failed = model.check.commands.filter((/** @type {any} */ run) => run.status === "error");
  const recordedFailed = model.check.recorded.filter(
    (/** @type {any} */ check) => !["passed", "ok", "success", "succeeded"].includes(String(check.status).toLowerCase()),
  );
  const failures = failed.length + recordedFailed.length;
  if (failures)
    found.push({
      id: "failed-check",
      plain: `${plural(failures, "check")} failed.`,
      code: "Failed: " + [...failed, ...recordedFailed].map((run) => run.command).join("; "),
      files: [],
    });
  // A step the agent had no permission for did not happen. That is not a failure, and is shown as its own thing.
  const blocked = model.blocked ?? [];
  if (blocked.length)
    found.push({
      id: "blocked",
      plain: `${plural(blocked.length, "step was", "steps were")} blocked: the agent did not have permission, so ${blocked.length === 1 ? "it" : "they"} did not happen.`,
      code: "Blocked, no permission: " + blocked.map((/** @type {any} */ step) => step.what).join("; "),
      files: [],
    });
  const unchecked = model.type.edits.filter((/** @type {any} */ edit) => edit.check === "none");
  if (unchecked.length)
    found.push({
      id: "unchecked",
      plain: `${plural(unchecked.length, "change was", "changes were")} not checked: nothing was run after ${unchecked.length === 1 ? "it" : "them"} to test ${unchecked.length === 1 ? "it" : "them"}.`,
      code: `No test or check was recorded after ${plural(unchecked.length, "declared edit")}: ${unchecked.map((/** @type {any} */ edit) => edit.file + ":" + edit.line).join(", ")}`,
      files: unchecked.map((/** @type {any} */ edit) => edit.file),
    });
  const flagged = model.understand.predicted?.riskPaths ?? [];
  if (flagged.length)
    found.push({
      id: "solumbe-risk",
      plain: `Solumbe flagged ${plural(flagged.length, "file")} as risky.`,
      code: "Solumbe risk flags: " + flagged.join(", "),
      files: flagged,
    });
  if (model.plan.editedInPlanningTurn)
    found.push({
      id: "edited-before-plan",
      plain: "The agent changed something before its plan was finished.",
      code: "The agent edited a file during the planning turn, before its plan was done",
      files: [],
    });
  else if (model.plan.late)
    found.push({
      id: "edited-before-plan",
      plain: "The agent started changing things before it wrote its plan.",
      code: "The plan was written after the agent's first edit, not before it",
      files: [],
    });
  const stray = model.comparison.state === "compared" ? model.comparison.editedNeither : [];
  if (stray.length)
    found.push({
      id: "unexpected-edit",
      plain: `${plural(stray.length, "changed file was", "changed files were")} not one the plan or Solumbe expected.`,
      code: "Edited, but neither the plan nor Solumbe named: " + stray.join(", "),
      files: stray,
    });
  return found;
}

/**
 * What Plain shows for each phase. Pure: it reads the recorded phases and writes nothing about code. The `text` of an
 * `agent` row is the agent's own plain line; a `count` row is Canvas counting what was recorded; a `gap` says nothing was written.
 * @param {any} model the run read as phases (buildPhases)
 * @returns {{ understand: PlainRow[], plan: PlainRow[], type: PlainRow[], check: PlainRow[], risks: Risk[] }}
 */
export function plainView(model) {
  /** @type {PlainRow[]} */
  const understand = [];
  const problemPlain = model.plan.plainProblem;
  if (problemPlain) understand.push({ kind: "agent", text: problemPlain, opens: { kind: "files", files: model.understand.read } });
  else if (model.understand.problem) understand.push({ kind: "gap", text: NO_PLAIN + " for the problem." });
  else understand.push({ kind: "gap", text: "No problem statement was written." });
  if (model.understand.read.length) understand.push({ kind: "count", text: `The agent read ${plural(model.understand.read.length, "file")}.` });

  /** @type {PlainRow[]} */
  const plan = [];
  const state = model.plan.state;
  if (state === "none")
    plan.push({ kind: "gap", text: model.plan.readOnly ? "No plan was asked for: this was a read-only consultation." : "No plan was written." });
  else if (state === "unreadable") plan.push({ kind: "gap", text: "The agent wrote a plan that Canvas could not read." });
  else {
    if (!model.plan.options.length) plan.push({ kind: "gap", text: "The plan listed no options." });
    for (const option of model.plan.options) {
      const text = option.plain ? `Option ${option.id}: ${option.plain}` : `Option ${option.id}: ${NO_PLAIN}.`;
      plan.push({
        kind: option.plain ? "agent" : "gap",
        text: text + (option.chosen ? " (chosen)" : ""),
        option: option.id,
        opens: { kind: "files", files: model.plan.files },
      });
    }
  }

  /** @type {PlainRow[]} */
  const type = [];
  for (const edit of model.type.edits)
    type.push({
      kind: edit.plain ? "agent" : "gap",
      text: edit.plain || NO_PLAIN + " for this change.",
      edit: { file: edit.file, line: edit.line },
      opens: { kind: "edit", file: edit.file, line: edit.line, reason: edit.reason },
    });
  const declared = new Set(model.type.edits.map((/** @type {any} */ edit) => edit.file));
  const undeclared = model.type.edited.filter((/** @type {string} */ file) => !declared.has(file));
  if (undeclared.length)
    type.push({
      kind: "gap",
      text: `${NO_PLAIN} for ${plural(undeclared.length, "changed file")}: the agent did not say what changed.`,
      opens: { kind: "files", files: undeclared },
    });
  if (!type.length) type.push({ kind: "gap", text: "No changes have been recorded." });
  else if (model.type.edited.length) type.push({ kind: "count", text: `${plural(model.type.edited.length, "file")} changed.` });

  /** @type {PlainRow[]} */
  const check = [];
  const counted = [
    ...model.check.commands.map((/** @type {any} */ run) => run.status),
    ...model.check.recorded.map((/** @type {any} */ item) =>
      ["passed", "ok", "success", "succeeded"].includes(String(item.status).toLowerCase()) ? "ok" : "error",
    ),
  ];
  if (counted.length) {
    const passed = counted.filter((status) => status === "ok").length;
    const failed = counted.filter((status) => status === "error").length;
    // Blocked is neither passed nor failed: the command never ran.
    const blockedChecks = counted.filter((status) => status === "blocked").length;
    const running = counted.length - passed - failed - blockedChecks;
    check.push({
      kind: "count",
      text: [
        `${plural(passed, "check")} passed.`,
        ...(failed ? [`${failed} failed.`] : []),
        ...(blockedChecks ? [`${blockedChecks} blocked: no permission to run ${blockedChecks === 1 ? "it" : "them"}.`] : []),
        ...(running ? [`${running} not finished.`] : []),
      ].join(" "),
    });
  } else check.push({ kind: "gap", text: "No checks have been recorded." });
  check.push(
    model.check.plainSummary
      ? { kind: "agent", text: model.check.plainSummary, opens: { kind: "files", files: model.type.edited } }
      : { kind: "gap", text: NO_PLAIN + " for the run's summary." },
  );
  return { understand, plan, type, check, risks: risks(model) };
}

/**
 * What Plain shows for each decision point. The question and its choices are the agent's own plain lines, labelled "agent said";
 * a missing plain line is a gap, never words Canvas wrote for it. The plan question is Canvas's own ("Which way should the agent
 * go?") and says so: only the choices under it are the agent's.
 * @param {any} item a decision from decisionsOf
 * @returns {{ question: { kind: "agent" | "count" | "gap", text: string }, options: { id: string, kind: "agent" | "gap", text: string, recommended: boolean, chosen: boolean }[] }}
 */
export function plainDecision(item) {
  /** @type {{ kind: "agent" | "count" | "gap", text: string }} */
  const question =
    item.kind === "plan"
      ? { kind: "count", text: String(item.question ?? "") }
      : item.plainQuestion
        ? { kind: "agent", text: String(item.plainQuestion) }
        : { kind: "gap", text: NO_PLAIN + " for the question." };
  /** @type {{ id: string, kind: "agent" | "gap", text: string, recommended: boolean, chosen: boolean }[]} */
  const options = (item.options ?? []).map((/** @type {any} */ option) => ({
    id: String(option.id),
    kind: option.plain ? "agent" : "gap",
    text: option.plain ? String(option.plain) : NO_PLAIN + " for this choice.",
    recommended: Boolean(item.recommend?.listed && String(item.recommend.id).toLowerCase() === String(option.id).toLowerCase()),
    chosen: Boolean(item.choice && String(item.choice.id).toLowerCase() === String(option.id).toLowerCase()),
  }));
  return { question, options };
}
