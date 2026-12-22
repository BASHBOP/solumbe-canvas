// A run read as four phases: Understand, Plan, Type, Check (pair-programming view, step 5).
// Pure functions, no DOM, so each can be tested alone.
//
// The phases are a reading of the recorded events, not states the agent passes
// through. Each item says where it came from, and the label is chosen here, from
// a fixed set, by what kind of record the item is. Nothing the agent wrote can
// choose its own label: its words travel as `text` and the page shows them as
// quoted text. Canvas writes no plan, no problem statement and no reason for an
// agent that wrote none: an empty phase says so.
//
//   agent said        text the agent wrote (the problem, the plan's options, files and reason)
//   tool ran          a tool call the agent made (Read, Grep, Glob, an edit, a command)
//   test checked      a project check recorded against the task's fingerprint
//   Solumbe inferred  Solumbe's ranked files, and where they disagree with the agent's plan or edits
//   Canvas counted    a count Canvas made of recorded steps, shown in the Plain reading ("3 checks passed.")
//   agent decided     a choice the agent made for itself at a decision point, in Agent mode
//   you said          the user's own answers and mode switches

import { checkAfter, isCheckCommand } from "./pair-margin.js";
import { parsePlainSummary, splitReason } from "./plain-reading.js";

export const SOURCES = /** @type {const} */ (["agent said", "tool ran", "test checked", "Solumbe inferred", "Canvas counted", "agent decided", "you said"]);
/** @typedef {typeof SOURCES[number]} Source */

export const NO_PLAN = "No plan was written";
export const PLAN_ONLY_NO_EDITS = "You asked for a plan only, so the agent did not edit anything.";
export const READ_ONLY_NO_PLAN = "This was a read-only consultation, so no plan was asked for";
export const NO_PROBLEM = "No problem statement was written";
export const ONE_OPTION = "one option considered";
export const EDITED_IN_PLANNING = "The agent edited a file during the planning turn, before its plan was done";
export const UNREADABLE_PLAN = "The agent wrote a plan block that Canvas could not read";

const WRITES = ["edit", "write", "multiedit", "notebookedit", "delete", "searchreplace"];

/** @param {string} file @param {string} [worktree] */
function relative(file, worktree) {
  let value = String(file ?? "");
  if (worktree && value.startsWith(worktree.replace(/\/$/, "") + "/")) value = value.slice(worktree.replace(/\/$/, "").length + 1);
  value = value.replace(/^(?:\.\/)+/, "");
  return !value || value.startsWith("/") || value.split("/").includes("..") ? "" : value;
}

/**
 * Where Solumbe's own prediction for this run is recorded: the files it ranked as most relevant when the context was
 * prepared, and its risk flags. A task's launched run keeps the context it was launched with; otherwise the prepared
 * context is used, then the context stage of an observed run. null when none was recorded.
 * @param {any} run the open run as the workspace holds it
 * @returns {{ files: string[], riskPaths: string[], source: string } | null}
 */
export function predictedFiles(run) {
  /** @param {any} summary @param {string} source */
  const from = (summary, source) => {
    const ranked = summary?.topFiles ?? summary?.matches;
    if (!Array.isArray(ranked)) return null;
    const files = ranked
      .map((/** @type {any} */ item) => (typeof item === "string" ? item : item?.path))
      .filter((/** @type {unknown} */ path) => typeof path === "string" && path);
    return { files: [...new Set(/** @type {string[]} */ (files))], riskPaths: Array.isArray(summary.riskPaths) ? summary.riskPaths.map(String) : [], source };
  };
  const attempts = run?.detail?.runs ?? [];
  const launched = [...attempts].reverse().find((/** @type {any} */ attempt) => attempt.purpose === "execution");
  const prepared = [...attempts].reverse().find((/** @type {any} */ attempt) => attempt.purpose === "context" && attempt.status === "succeeded");
  const stage = run?.stages?.get?.("context")?.data;
  return (
    from(launched?.input?.context?.summary, "the context Solumbe prepared for this attempt") ??
    from(prepared?.context?.summary, "the context Solumbe prepared for this task") ??
    from(stage?.summary ?? stage, "Solumbe's context stage for this request")
  );
}

/** Does a planned entry (a file, or a directory ending in "/") cover this file? @param {string} entry @param {string} file */
const covers = (entry, file) => entry === file || (entry.endsWith("/") && file.startsWith(entry));

/**
 * @param {string[]} planned @param {{ files: string[] } | null} predicted @param {string[]} edited
 * @returns {{ state: "unrecorded" } | { state: "compared", plannedNotPredicted: string[], predictedNotPlanned: string[], editedNeither: string[], planned: boolean }}
 */
export function compareFiles(planned, predicted, edited) {
  if (!predicted) return { state: "unrecorded" };
  const ranked = predicted.files;
  const hasPlan = planned.length > 0;
  return {
    state: "compared",
    planned: hasPlan,
    plannedNotPredicted: planned.filter((entry) => !ranked.some((file) => covers(entry, file))),
    predictedNotPlanned: hasPlan ? ranked.filter((file) => !planned.some((entry) => covers(entry, file))) : [],
    editedNeither: edited.filter((file) => !ranked.includes(file) && !planned.some((entry) => covers(entry, file))),
  };
}

/**
 * The run's decision points and mode switches, in the order they were recorded, read from its steps. Who decided is whatever the
 * record says (`by`), never inferred: a choice the user made is "you said", one the agent made is "agent decided", and a
 * decision keeps the mode label it was taken in.
 * @param {any[]} events @param {string | undefined} id @param {any[]} steps
 */
export function decisionsOf(events, id, steps) {
  const start = events.find((event) => event.id === id && event.stage === "agent" && event.data?.phase === "running");
  /** @type {Map<string, any>} */
  const byId = new Map();
  /** @type {any[]} */
  const timeline = [];
  let mode = start?.data?.mode ?? null;
  for (const step of steps) {
    if (step.type === "mode") {
      mode = step.mode;
      timeline.push({ type: "mode", mode: step.mode, from: step.from ?? null, at: step.at ?? null, label: "you said" });
    } else if (step.type === "decision") {
      let item = byId.get(step.decisionId);
      if (!item) {
        item = { type: "decision", id: step.decisionId, state: "waiting" };
        byId.set(step.decisionId, item);
        timeline.push(item);
      }
      // The question is the agent's; keep it from the first record that carried it.
      for (const key of ["kind", "question", "plainQuestion", "options", "recommend"]) if (item[key] === undefined) item[key] = step[key];
      item.state = step.state;
      item.at = step.at ?? item.at ?? null;
      if (step.state === "decided") {
        item.label = step.label === "you said" ? "you said" : "agent decided";
        item.by = step.by;
        item.mode = step.mode;
        item.choice = step.choice ?? null;
        item.answer = step.answer ?? "";
      } else if (step.state === "waiting") {
        item.mode = step.mode;
        item.waitLimitMs = step.waitLimitMs ?? null;
        item.askedAt = step.at ?? null;
      }
    }
  }
  const items = timeline.filter((entry) => entry.type === "decision");
  return {
    mode,
    decisionPoints: start?.data?.decisionPoints ?? null,
    waitLimitMs: start?.data?.waitLimitMs ?? null,
    timeline,
    items,
    waiting: items.findLast((item) => item.state === "waiting") ?? null,
    stopped: items.findLast((item) => item.state === "unanswered") ?? null,
  };
}

/** @param {{ at?: string | null }} entry */
const clock = (entry) => {
  const date = entry.at ? new Date(entry.at) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toTimeString().slice(0, 8) : "";
};

/**
 * Plain-text lines for the review: every decision, with who made it, the mode it was taken in and when, and every mode switch.
 * @param {ReturnType<typeof decisionsOf>} decisions @param {(value: string) => string} [mask]
 * @returns {string[]}
 */
export function decisionLines(decisions, mask = (value) => value) {
  /** @type {string[]} */
  const lines = [];
  for (const entry of decisions.timeline) {
    const when = clock(entry);
    if (entry.type === "mode") {
      lines.push(`you said · ${entry.mode === "pair" ? "Took the wheel (Pair)" : "Let the agent drive (Agent)"}${when ? " · " + when : ""}`);
      continue;
    }
    const pick = entry.choice ? `${entry.choice.id}: ${entry.choice.label}` : entry.answer ? `“${entry.answer}”` : "no option named";
    const head =
      entry.state === "decided"
        ? `${entry.label} · ${entry.mode === "pair" ? "Pair" : "Agent"}${when ? " · " + when : ""} · ${entry.question} → ${pick}`
        : entry.state === "unanswered"
          ? `Stopped: waiting for your decision · ${entry.question}`
          : `Waiting for your decision · ${entry.question}`;
    lines.push(mask(head));
  }
  return lines;
}

/**
 * @param {{ events?: any[], id?: string, detail?: any, stages?: Map<string, any> } | null | undefined} run
 * @param {{ checks?: { command: string, status: string }[] }} [extra] project checks recorded against the task's fingerprint
 */
export function buildPhases(run, extra = {}) {
  /** @type {any[]} */
  const steps = [];
  let worktree = "";
  for (const event of run?.events ?? []) {
    if (event.id !== run?.id || event.stage !== "agent" || !event.data?.step) continue;
    worktree = event.data.worktree ?? worktree;
    steps.push(event.data.step);
  }
  // A read-only run (a decision consultation) edits nothing and is not asked for a plan; its start event says so.
  const readOnly = (run?.events ?? []).some(
    (/** @type {any} */ event) => event.id === run?.id && event.stage === "agent" && event.data?.phase === "running" && event.data.readOnly === true,
  );
  // The plan was asked for as a turn of its own (the run's start event says so).
  const planningRun = (run?.events ?? []).some(
    (/** @type {any} */ event) => event.id === run?.id && event.stage === "agent" && event.data?.phase === "running" && event.data.planningTurn === true,
  );
  // The user asked for a plan and no edits: said by the start event, or by the end one when a message stopped the run at its plan.
  const planOnly = (run?.events ?? []).some((/** @type {any} */ event) => event.id === run?.id && event.stage === "agent" && event.data?.planOnly === true);
  const status = new Map();
  for (const step of steps) if (step.stepId && ["ok", "error", "blocked"].includes(step.status)) status.set(step.stepId, step.status);
  // What each tool call or command was, by id, so a blocked result can say which step did not happen.
  /** @type {Map<string, string>} */
  const named = new Map();
  for (const step of steps) if (step.stepId && step.label && step.status === "running") named.set(step.stepId, String(step.label).replace(/^\$\s*/, ""));
  /** Steps that did not happen because the agent lacked a permission. They are blocked, not failed. @type {{ stepId: string, what: string, reason: string }[]} */
  const blocked = [];
  for (const step of steps)
    if (step.status === "blocked" && !blocked.some((entry) => entry.stepId === step.stepId))
      blocked.push({
        stepId: String(step.stepId ?? ""),
        what: named.get(step.stepId) || String(step.label ?? "a step").replace(/^\$\s*/, ""),
        reason: String(step.label ?? ""),
      });
  // A refused compound command and the same command retried on its own are one refusal, shown once.
  for (let i = blocked.length - 1; i >= 0; i--)
    if (blocked.some((other, j) => j !== i && other.what.length > blocked[i].what.length && other.what.includes(blocked[i].what.replace(/ 2>&1$/, ""))))
      blocked.splice(i, 1);

  // Understand: what it read and searched, from the tool calls.
  /** @type {string[]} */
  const read = [];
  /** @type {string[]} */
  const searches = [];
  // Type: the files it edited, from the edit tools and file-change records.
  /** @type {string[]} */
  const edited = [];
  /** @type {{ command: string, status: string }[]} */
  const commands = [];
  const plans = [];
  // The agent's own `path:line — reason | plain: …` declarations, with whether anything was checked after each.
  /** @type {Map<string, { file: string, line: number, reason: string, plain: string, check: "passed" | "failed" | "none" }>} */
  const declared = new Map();
  let plainSummary = "";
  let firstEdit = -1;
  let editedInPlanningTurn = false;
  const seen = new Set();
  steps.forEach((step, index) => {
    const tool = String(step.tool ?? "").toLowerCase();
    if (step.type === "message") {
      if (step.plainSummary) plainSummary = step.plainSummary;
      for (const line of step.declarations ?? []) {
        const found = /^(.{1,512}?):(\d+) — (.+)$/.exec(line.trim());
        const file = found ? relative(found[1], worktree) : "";
        if (!found || !file) continue;
        const { reason, plain } = splitReason(found[3]);
        declared.set(`${file}:${found[2]}`, { file, line: Number(found[2]), reason, plain, check: checkAfter(steps, index).state });
      }
    }
    if (step.type === "message" && step.plan) plans.push({ plan: step.plan, index, planningTurn: step.turn === "planning" });
    if (step.type === "tool" && step.status === "running" && !seen.has(step.stepId)) {
      seen.add(step.stepId);
      const label = String(step.label ?? "");
      if (tool === "read" && /^read /i.test(label)) {
        const file = relative(label.replace(/^read /i, ""), worktree);
        if (status.get(step.stepId) === "ok" && file && !read.includes(file)) read.push(file);
      } else if (tool === "grep" || tool === "glob") searches.push(label);
    }
    const writes = (step.type === "tool" && (WRITES.includes(tool) || step.files?.length)) || step.type === "file";
    if (writes && (step.files?.length || step.status === "running")) {
      if (firstEdit < 0) firstEdit = index;
      if (step.turn === "planning") editedInPlanningTurn = true;
      for (const file of status.get(step.stepId) === "ok" ? (step.files ?? []) : []) {
        const name = relative(file, worktree);
        if (name && !edited.includes(name)) edited.push(name);
      }
    }
    if ((step.type === "command" || (step.type === "tool" && step.tool === "Bash")) && step.stepId && !seen.has("c" + step.stepId)) {
      const command = String(step.label ?? "")
        .replace(/^\$\s*/, "")
        .trim();
      if (command && isCheckCommand(command)) {
        seen.add("c" + step.stepId);
        commands.push({ command, status: status.get(step.stepId) ?? "running" });
      }
    }
  });

  const decisions = decisionsOf(run?.events ?? [], run?.id, steps);
  const latest = plans.at(-1);
  const plan = latest?.plan;
  const readable = Boolean(plan && (plan.problem || plan.plainProblem || plan.options?.length || plan.chosen || plan.files?.length));
  const predicted = predictedFiles(run);
  const planned = readable ? (plan.files ?? []) : [];
  const comparison = compareFiles(planned, predicted, edited);
  const chosenOption =
    readable && plan.chosen ? plan.options.find((/** @type {any} */ option) => option.id.toLowerCase() === plan.chosen.id.toLowerCase()) : undefined;

  const checks = extra.checks ?? [];
  const phases = {
    understand: {
      problem: readable ? plan.problem : "",
      read,
      searches,
      // Solumbe's own ranking, shown beside what the agent read.
      predicted,
    },
    plan: {
      state: !latest ? "none" : readable ? "written" : "unreadable",
      problem: readable ? plan.problem : "",
      // The agent's own plain version of the problem, when it wrote one.
      plainProblem: readable ? (plan.plainProblem ?? "") : "",
      options: readable
        ? plan.options.map((/** @type {any} */ option) => ({
            ...option,
            plain: option.plain ?? "",
            chosen: Boolean(plan.chosen && plan.chosen.id.toLowerCase() === option.id.toLowerCase()),
          }))
        : [],
      chosen: readable ? plan.chosen : null,
      chosenOption,
      files: planned,
      issues: latest ? (plan.issues ?? []) : [],
      readOnly,
      one: readable && plan.options.length === 1,
      written: plans.length,
      // A plan written after the first edit began was not a plan made before editing.
      late: Boolean(latest && firstEdit >= 0 && latest.index > firstEdit),
      // The plan came from the planning turn, a turn of its own before the edit turn.
      planningTurn: Boolean(latest?.planningTurn),
      // The run was asked for its plan as a first turn (whether or not it wrote one).
      askedInPlanningTurn: planningRun,
      // The agent edited a file during the planning turn: its tools could not be taken away for that turn.
      editedInPlanningTurn,
      source: latest ? { stepId: plan.source?.stepId ?? null, seq: plan.source?.seq ?? null } : null,
    },
    type: { planOnly, edited, edits: [...declared.values()] },
    check: { commands, recorded: checks, plainSummary: plainSummary || parsePlainSummary(run?.agent?.result) },
    comparison,
    blocked,
    decisions,
  };
  /** @type {Record<string, boolean>} */
  const has = {
    understand: Boolean(read.length || searches.length || phases.plan.problem || predicted),
    plan: phases.plan.state !== "none",
    type: edited.length > 0,
    check: Boolean(commands.length || checks.length),
  };
  const order = ["understand", "plan", "type", "check"];
  const reached = order.filter((name) => has[name]).at(-1) ?? null;
  return { ...phases, has, reached };
}
