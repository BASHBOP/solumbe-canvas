// A task read as five steps and a handful of files (the flow view). Pure functions, no DOM.
//
// Every word comes from what was recorded: the run timeline (plan-phases.js), the
// project checks, the worktree's changed files and the task's state. A step with
// nothing recorded says so. Strings are returned whole and unmasked; flow-view.js
// masks each one before it is cut or shown.

export const FLOW_STEPS = /** @type {const} */ (["understand", "plan", "edit", "check", "review"]);
const TITLES = { understand: "Understand", plan: "Plan", edit: "Edit", check: "Check", review: "Review" };
export const FLOW_FILES = 8;

const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many = one + "s") => `${n} ${n === 1 ? one : many}`;
/** @param {string} file */
const name = (file) => file.split("/").at(-1) || file;
/** @param {string[]} files */
const named = (files) => files.slice(0, 2).map(name).join(", ") + (files.length > 2 ? ` +${files.length - 2} more` : "");

/** The project checks when configured, otherwise the checks the agent ran itself (the latest result of each command). */
function checkStep(/** @type {any} */ model, /** @type {{ command: string, status: string }[]} */ rows) {
  if (rows.length && rows.every((row) => row.status === "Not run")) return { state: "todo", label: "Not run", detail: "No checks recorded" };
  const latest = new Map(model.check.commands.map((/** @type {any} */ run) => [run.command, run.status]));
  const results = rows.length
    ? rows.map((row) => ({ command: row.command, result: row.status === "Passed" ? "passed" : row.status === "Failed" ? "failed" : "open" }))
    : [...latest].map(([command, status]) => ({ command, result: status === "ok" ? "passed" : status === "error" ? "failed" : "open" }));
  const failed = results.filter((entry) => entry.result === "failed");
  const passed = results.filter((entry) => entry.result === "passed");
  const by = rows.length ? "" : " · run by the agent";
  if (failed.length)
    return {
      state: "failed",
      label: `${failed.length} failed`,
      detail: `${failed[0].command} failed${failed.length > 1 ? ` (+${failed.length - 1})` : ""}${by}`,
    };
  if (!results.length) return { state: "todo", label: "None yet", detail: "No checks recorded" };
  if (passed.length === results.length) return { state: "done", label: `${passed.length} passed`, detail: `${plural(passed.length, "check")} passed${by}` };
  if (passed.length && rows.every((row) => row.status === "Passed" || row.status === "Not run")) {
    const label = `${passed.length} of ${rows.length} passed`;
    return { state: "todo", label, detail: `${label} · ${rows.length - passed.length} pending` };
  }
  const word = rows.some((row) => row.status === "Stale evidence") ? "Stale" : "Unconfirmed";
  return { state: "todo", label: word, detail: word === "Stale" ? "Checks are older than these files" : "Check results are not confirmed" };
}

/**
 * @param {ReturnType<typeof import("./plan-phases.js").buildPhases>} model
 * @param {{
 *   phase?: string, error?: string, taskState?: string, blockedReason?: string, waiting?: boolean, planReady?: boolean,
 *   checks?: { command: string, status: string }[], changed?: string[], next?: string
 * }} [facts] what the workspace knows beside the run's events
 */
export function flowModel(model, facts = {}) {
  const { phase = "", taskState = "", checks = [], changed = [] } = facts;
  const live = ["preparing", "running"].includes(phase);
  const edited = [...new Set([...model.type.edited, ...changed])];
  const { read, searches, predicted } = model.understand;
  const ranked = predicted?.files ?? [];
  const plan = model.plan;
  const chosen = plan.chosenOption?.label;

  const understand = {
    state: model.has.understand ? "done" : "todo",
    label: read.length
      ? plural(read.length, "file")
      : ranked.length
        ? `${ranked.length} ranked`
        : searches.length
          ? plural(searches.length, "search", "searches")
          : "No reads",
    detail:
      [read.length && `Read ${plural(read.length, "file")}`, predicted && `Solumbe ranked ${ranked.length}`].filter(Boolean).join(" · ") || "Nothing read yet",
  };
  const planStep =
    plan.state === "written"
      ? {
          state: "done",
          label: plan.options.length ? plural(plan.options.length, "option") : "Written",
          detail: chosen ? `Agent chose ${plan.chosen?.id}: “${chosen}”` : plan.files.length ? `Expects ${plural(plan.files.length, "file")}` : "Plan written",
        }
      : plan.state === "unreadable"
        ? { state: "done", label: "Unreadable", detail: "The plan could not be read" }
        : { state: "todo", label: "No plan", detail: "No plan was written" };
  const edit = edited.length
    ? { state: "done", label: plural(edited.length, "file"), detail: `Edited ${named(edited)}` }
    : { state: "todo", label: "No edits", detail: model.type.planOnly ? "Plan only: no edits asked" : "No edits recorded" };
  const check = checkStep(model, checks);
  const review = { state: "todo", label: "Not yet", detail: "Nothing to review yet" };
  const steps = { understand, plan: planStep, edit, check, review };

  // Where the task stands now.
  const reached = /** @type {typeof FLOW_STEPS[number]} */ (model.reached === "type" ? "edit" : (model.reached ?? "understand"));
  const here = steps[reached];
  const decision = Boolean(facts.blockedReason?.startsWith("Decision needed: "));
  if (facts.planReady)
    Object.assign(planStep, {
      state: "current",
      label: "Your turn",
      detail: chosen ? `Ready for your go-ahead: ${plan.chosen?.id} “${chosen}”` : "Plan ready for your go-ahead",
    });
  else if (facts.waiting || decision) Object.assign(here, { state: "current", label: "Your turn", detail: "The agent needs your decision" });
  else if (live) {
    if (here.state !== "failed") here.state = "current";
  } else if (phase === "failed" || taskState === "blocked") {
    const why = facts.error || facts.blockedReason || "The run failed";
    Object.assign(here, { state: "failed", label: "Failed", detail: why });
  } else if (taskState === "review") Object.assign(review, { state: "current", label: "Your turn", detail: facts.next || "Ready for your review" });
  else if (taskState === "done") Object.assign(review, { state: "done", label: "Accepted", detail: facts.next || "Task accepted" });
  else if (taskState === "cancelled") Object.assign(review, { state: "failed", label: "Cancelled", detail: "The run was cancelled" });

  // A step the agent had no permission for did not happen: the Check step's line says so.
  const blocked = model.blocked.length;
  if (blocked) check.detail += ` · ${plural(blocked, "step")} blocked: no permission`;

  const files = [
    ...edited.map((path) => ({ path, edited: true })),
    ...ranked.filter((path) => !edited.includes(path)).map((path) => ({ path, edited: false })),
  ];
  const list = FLOW_STEPS.map((id) => ({ id, title: TITLES[id], ...steps[id] }));
  return {
    steps: list,
    // What the detail line opens on: a failure first, then where the task is, then the last thing that happened.
    focus: (
      list.find((step) => step.state === "failed") ??
      list.find((step) => step.state === "current") ??
      list.findLast((step) => step.state === "done") ??
      list[0]
    ).id,
    files: files.slice(0, FLOW_FILES),
    more: Math.max(0, files.length - FLOW_FILES),
  };
}
