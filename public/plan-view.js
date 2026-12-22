// The run timeline: Understand, Plan, Type, Check (pair-programming view, step 5).
//
// What the page shows is computed by plan-phases.js from the recorded events. This
// file only draws it. Two rules hold for everything drawn here:
//
//  - Agent text is untrusted. It is masked with `shown` and set with textContent
//    (through `el`), as one quoted element of its own. The words in a label chip
//    ("agent said", "tool ran", "test checked", "Solumbe inferred") are written
//    here from a fixed list and are never built from agent text, so a plan that
//    contains one of them is just more quoted text.
//  - A gap is shown as a gap. No plan, problem or reason is written for an agent
//    that wrote none.

import { el } from "/dom.js";
import { presenting, shown } from "/mask-view.js";
import { canMessage, clip, marker, onSteeringChange, startMessage, steeringMessages } from "/steering-store.js";
import { EDITED_IN_PLANNING, NO_PLAN, NO_PROBLEM, ONE_OPTION, READ_ONLY_NO_PLAN, PLAN_ONLY_NO_EDITS, UNREADABLE_PLAN, buildPhases } from "/plan-phases.js";
import { getReading, onReadingChange, plainView, risks, setReading } from "/plain-reading.js";
import { chip, columns, decisionBlock } from "/decision-view.js";

const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many = one + "s") => `${n} ${n === 1 ? one : many}`;

/** The agent's own words: masked, one element, text only. @param {string} text */
const said = (text) => el("q", "agent-text", shown(text) ?? "");

/** A row with its provenance label. @param {Parameters<typeof chip>[0]} source @param {(Node|string)[]} content */
function item(source, ...content) {
  const row = el("li", "phase-item");
  row.dataset.source = source;
  row.append(chip(source), " ", ...content);
  return columns(row);
}

/** A missing part, said plainly. Canvas's own words, no label: nothing is claimed. @param {string} text */
function gap(text) {
  const row = el("li", "phase-gap", text);
  row.dataset.gap = "true";
  return row;
}

/** @param {string[]} files */
function fileList(files) {
  const list = el("ul", "phase-files");
  for (const file of files) list.append(el("li", null, shown(file)));
  return list;
}

/** A short summary with the full list one click away. @param {string} summary @param {string[]} values */
function folded(summary, values) {
  if (!values.length) return el("span", null, summary);
  const details = el("details", "phase-fold");
  details.append(el("summary", null, summary), fileList(values));
  return details;
}

/** @param {ReturnType<typeof buildPhases>} model */
function planPhase(model) {
  const plan = model.plan;
  const rows = [];
  if (plan.state === "none") {
    const text = plan.readOnly
      ? READ_ONLY_NO_PLAN + "."
      : plan.askedInPlanningTurn
        ? NO_PLAN + ". The agent was asked for one in a planning turn of its own."
        : NO_PLAN;
    return { summary: "", rows: [gap(text), ...(plan.editedInPlanningTurn ? [gap(EDITED_IN_PLANNING)] : [])] };
  }
  if (plan.state === "unreadable") {
    rows.push(gap(UNREADABLE_PLAN + "."));
    for (const issue of plan.issues) rows.push(gap("Canvas could not read: " + issue + "."));
    if (plan.editedInPlanningTurn) rows.push(gap(EDITED_IN_PLANNING));
    return { summary: plan.planningTurn ? "planning turn" : "", rows };
  }
  const summary =
    (plan.one ? ONE_OPTION : plural(plan.options.length, "option") + (plan.chosen ? ` · chose ${plan.chosen.id}` : "")) +
    (plan.planningTurn ? " · planning turn" : "");
  if (plan.editedInPlanningTurn) rows.push(gap(EDITED_IN_PLANNING));
  if (plan.written > 1) rows.push(gap(`The agent wrote ${plan.written} plans. This is the latest.`));
  if (plan.late) rows.push(gap("This plan was written after the agent's first edit, not before it."));
  if (!plan.options.length) rows.push(gap("The plan listed no options."));
  for (const option of plan.options) {
    const row = item("agent said", el("strong", "option-id", "Option " + shown(option.id)), " ", said(option.label));
    row.classList.add("plan-option");
    row.dataset.option = option.id;
    const words = /** @type {HTMLElement} */ (row.querySelector(".phase-words"));
    if (option.chosen) {
      row.dataset.chosen = "true";
      words.append(" ", el("span", "chosen-note", "chosen"));
    }
    const tradeoff = el("div", "plan-tradeoff", option.tradeoff ? "Trade-off: " : "No trade-off was given.");
    if (option.tradeoff) tradeoff.append(said(option.tradeoff));
    words.append(tradeoff);
    const actions = el("span", "plan-actions");
    if (canMessage()) {
      const reply = el("button", "subtle plan-reply", "Reply");
      reply.type = "button";
      reply.setAttribute("aria-label", `Reply about plan option ${shown(option.id)}`);
      reply.onclick = () => startMessage({ kind: "plan", option: option.id, label: clip(shown(option.label) ?? "") });
      actions.append(reply);
    }
    const sent = marker("plan", { option: option.id });
    if (sent) actions.append(" ", sent);
    if (actions.childNodes.length) words.append(actions);
    rows.push(row);
  }
  if (plan.one) rows.push(gap(ONE_OPTION + ". Canvas does not add others."));
  if (plan.chosen) {
    const row = item(
      "agent said",
      el("strong", null, "Chose " + shown(plan.chosen.id)),
      plan.chosen.why ? " because " : "",
      ...(plan.chosen.why ? [said(plan.chosen.why)] : []),
    );
    if (!plan.chosen.listed) row.querySelector(".phase-words")?.append(el("div", "plan-tradeoff", "That option is not one the agent listed."));
    rows.push(row);
  } else rows.push(gap("The plan did not say which option was chosen."));
  rows.push(
    plan.files.length ? item("agent said", "Expects to touch ", folded(plural(plan.files.length, "file"), plan.files)) : gap("The plan named no files."),
  );
  for (const issue of plan.issues) rows.push(gap("Canvas could not read: " + issue + "."));
  return { summary, rows };
}

/** One file by name, or a count that opens the list: many files make one line, not many. @param {string[]} files */
const fileWords = (files) => (files.length === 1 ? [el("code", null, shown(files[0]) ?? "")] : [folded(plural(files.length, "file"), files)]);

/** Where Solumbe's own view and the agent's plan or edits disagree. All of it is Solumbe inferred. @param {ReturnType<typeof buildPhases>} model */
function comparisonRows(model) {
  const comparison = model.comparison;
  if (comparison.state === "unrecorded") return [gap("Solumbe has no recorded prediction for this run, so the plan's files were not compared with Solumbe's.")];
  if (!comparison.planned) return [];
  const rows = [];
  if (comparison.plannedNotPredicted.length) {
    const row = item("Solumbe inferred", "The plan names ", ...fileWords(comparison.plannedNotPredicted), ", which Solumbe did not rank.");
    row.dataset.disagreement = "plan-not-predicted";
    rows.push(row);
  }
  if (comparison.predictedNotPlanned.length) {
    const row = item("Solumbe inferred", "Solumbe ranked ", ...fileWords(comparison.predictedNotPlanned), ", which the plan does not name.");
    row.dataset.disagreement = "predicted-not-planned";
    rows.push(row);
  }
  if (!rows.length) rows.push(item("Solumbe inferred", "The plan's files and Solumbe's ranked files agree."));
  return rows;
}

/** @param {ReturnType<typeof buildPhases>} model */
function understandPhase(model) {
  const { problem, read, searches, predicted } = model.understand;
  const rows = [];
  rows.push(problem ? item("agent said", "Problem: ", said(problem)) : gap(NO_PROBLEM));
  if (!read.length && !searches.length) rows.push(gap("No file reads or searches were recorded."));
  if (read.length) rows.push(item("tool ran", "Read ", folded(plural(read.length, "file"), read)));
  if (searches.length) rows.push(item("tool ran", "Ran ", folded(plural(searches.length, "search", "searches"), searches)));
  if (predicted) {
    rows.push(item("Solumbe inferred", "Ranked ", folded(plural(predicted.files.length, "file"), predicted.files)));
    if (predicted.riskPaths.length) rows.push(item("Solumbe inferred", "Risk flags: ", el("span", null, shown(predicted.riskPaths.join(", ")) ?? "")));
  } else rows.push(gap("Solumbe recorded no prediction for this run."));
  const read_summary = read.length ? `read ${plural(read.length, "file")}` : "";
  return { summary: read_summary, rows };
}

/** @param {ReturnType<typeof buildPhases>} model */
function typePhase(model) {
  const { edited } = model.type;
  /** @type {HTMLElement[]} */
  const rows = [];
  if (!edited.length) return { summary: "", rows: [gap(model.type.planOnly ? PLAN_ONLY_NO_EDITS : "No edits have been recorded.")] };
  rows.push(item("tool ran", "Edited ", folded(plural(edited.length, "file"), edited)));
  const comparison = model.comparison;
  if (comparison.state === "compared" && comparison.editedNeither.length) {
    const row = item(
      "Solumbe inferred",
      "Edited ",
      ...fileWords(comparison.editedNeither),
      comparison.planned ? ", which neither Solumbe nor the plan named." : ", which Solumbe did not rank, and no plan named.",
    );
    row.dataset.disagreement = "edited-neither";
    rows.push(row);
  }
  return { summary: plural(edited.length, "file") + " edited", rows };
}

/** @param {ReturnType<typeof buildPhases>} model */
function checkPhase(model) {
  const { commands, recorded } = model.check;
  /** @type {HTMLElement[]} */
  const rows = [];
  for (const run of commands)
    rows.push(
      item(
        "tool ran",
        el("code", null, shown(run.command) ?? ""),
        " " +
          (run.status === "ok"
            ? "passed"
            : run.status === "error"
              ? "failed"
              : run.status === "blocked"
                ? "was blocked: no permission to run it"
                : "has not finished"),
      ),
    );
  for (const check of recorded) rows.push(item("test checked", el("code", null, shown(check.command) ?? ""), " " + check.status));
  if (!rows.length) rows.push(gap("No checks have been recorded."));
  return { summary: commands.length + recorded.length ? plural(commands.length + recorded.length, "check") : "", rows };
}

/** The rows opened so far, by key. A plain line shows no code until it is opened. @type {Set<string>} */
const opened = new Set();

/**
 * The code a plain line describes, shown under it once it is opened. Everything here is the agent's or the record's own
 * text, masked and set as text.
 * @param {import("/plain-reading.js").Opens} opens
 */
function codeFor(opens) {
  const box = el("div", "plain-code");
  box.dataset.plainCode = opens.kind;
  if (opens.kind === "edit") {
    const where = el("p", "plain-code-where", "The change at ");
    where.append(el("code", null, shown(`${opens.file}:${opens.line}`) ?? ""));
    box.append(where);
    box.append(opens.reason ? item("agent said", said(opens.reason)) : gap("The agent gave no technical reason for this change."));
  } else if (opens.files.length) {
    box.append(el("p", "plain-code-where", "The files this is about:"), fileList(opens.files));
  } else box.append(el("p", "plain-code-where", "No files were recorded for this line."));
  const back = el("button", "subtle plain-to-code", "Switch to Code");
  back.type = "button";
  back.onclick = () => setReading("code");
  box.append(back);
  return box;
}

/**
 * One row of the Plain reading. An agent line is quoted under "agent said"; a count is Canvas's own and says so.
 * A line that has code behind it is a button: pressing it opens that code underneath.
 * @param {import("/plain-reading.js").PlainRow} row @param {string} key
 */
function plainRow(row, key) {
  const node = el("li", row.kind === "gap" ? "phase-gap plain-row" : "phase-item plain-row");
  node.dataset.kind = row.kind;
  if (row.kind === "gap") node.dataset.gap = "true";
  else node.dataset.source = row.kind === "agent" ? "agent said" : "Canvas counted";
  if (row.kind !== "gap") node.append(chip(row.kind === "agent" ? "agent said" : "Canvas counted"), " ");
  const words = row.kind === "agent" ? said(row.text) : el("span", null, shown(row.text) ?? "");
  const code = row.opens;
  if (!code) {
    node.append(words);
    return columns(node);
  }
  const open = opened.has(key);
  const line = el("button", "plain-line");
  line.type = "button";
  line.setAttribute("aria-expanded", String(open));
  line.append(words);
  line.title = "Show the code this describes";
  line.onclick = () => {
    if (opened.has(key)) opened.delete(key);
    else opened.add(key);
    refresh();
  };
  node.append(line);
  const actions = el("span", "plan-actions");
  if (canMessage() && row.kind !== "count") {
    const anchor = row.option
      ? { kind: "plan", option: row.option, label: clip(shown(row.text) ?? ""), reading: "plain" }
      : row.edit
        ? { kind: "reason", file: row.edit.file, line: row.edit.line, reason: clip(shown(row.text) ?? ""), reading: "plain" }
        : null;
    if (anchor) {
      const reply = el("button", "subtle plan-reply", "Reply");
      reply.type = "button";
      reply.setAttribute(
        "aria-label",
        row.option ? `Reply about option ${shown(row.option)}, in your own words` : "Reply about this change, in your own words",
      );
      reply.onclick = () => startMessage(anchor);
      actions.append(reply);
      const sent = row.option ? marker("plan", { option: row.option }) : marker("reason", { file: row.edit?.file, line: row.edit?.line });
      if (sent) actions.append(" ", sent);
    }
  }
  if (actions.childNodes.length) node.append(actions);
  if (open) node.append(codeFor(code));
  return columns(node);
}

/** The risks the run shows in both readings: Canvas's own notes, in plain words or with the files named. @param {ReturnType<typeof buildPhases>} model @param {boolean} plainMode */
function riskBlock(model, plainMode) {
  const found = risks(model);
  if (!found.length) return null;
  const block = el("li", "phase phase-risks");
  block.dataset.phase = "risks";
  const head = el("h3", "phase-head");
  head.append(el("span", "phase-dot"), "Worth a look");
  const body = el("ul", "phase-items");
  found.forEach((risk) => {
    const row = el("li", "phase-risk", plainMode ? risk.plain : risk.code);
    row.dataset.risk = risk.id;
    if (plainMode && risk.files.length) {
      const key = "risk:" + risk.id;
      const line = el("button", "plain-line", shown(risk.plain) ?? "");
      line.type = "button";
      line.setAttribute("aria-expanded", String(opened.has(key)));
      line.onclick = () => {
        if (opened.has(key)) opened.delete(key);
        else opened.add(key);
        refresh();
      };
      row.replaceChildren(line);
      if (opened.has(key)) row.append(codeFor({ kind: "files", files: risk.files }));
    } else row.textContent = shown(plainMode ? risk.plain : risk.code) ?? "";
    body.append(row);
  });
  block.append(head, body);
  return block;
}

/** @type {() => void} */
let refresh = () => {};

/**
 * @param {{ post?: (url: string, body: any) => Promise<any> }} [options] `post` sends the user's answers and mode switches to the task
 */
export function createPlanView({ post } = {}) {
  const dock = /** @type {HTMLElement} */ (document.getElementById("decision-dock"));
  /** @param {HTMLElement | null} question */
  const showQuestion = (question) => {
    // A redraw keeps what the user has typed so far.
    const old = /** @type {HTMLInputElement | null} */ (dock.querySelector(".decision-own input"));
    const typing = old === document.activeElement;
    const field = /** @type {HTMLInputElement | null | undefined} */ (question?.querySelector(".decision-own input"));
    const same = /** @type {HTMLElement | null} */ (dock.firstElementChild)?.dataset.decision === question?.dataset.decision;
    if (old && field && same) field.value = old.value;
    dock.replaceChildren(...(question ? [question] : []));
    dock.hidden = !question;
    if (typing && same) field?.focus({ preventScroll: true });
  };
  const driveBar = /** @type {HTMLElement} */ (document.getElementById("task-drive"));
  /** @param {HTMLElement[] | null} parts */
  const showDrive = (parts) => {
    // A live run redraws often: the switch keeps the keyboard focus.
    const focused = driveBar.contains(document.activeElement);
    driveBar.replaceChildren(...(parts ?? []));
    driveBar.hidden = !parts;
    if (focused) driveBar.querySelector("button")?.focus({ preventScroll: true });
  };
  const panel = /** @type {HTMLElement} */ (document.getElementById("phases"));
  const list = /** @type {HTMLElement} */ (document.getElementById("phases-list"));
  let key = "";
  let last = /** @type {any} */ (null);
  let lastChecks = /** @type {any[]} */ ([]);
  let openedRun = "";
  /** What went wrong the last time the user answered or switched, shown in the Decisions block until the next action. */
  let actionError = "";
  const keepError = (/** @type {unknown} */ problem) => {
    actionError = String(/** @type {any} */ (problem)?.message ?? problem);
    refresh();
  };

  /** @param {any} run @param {{ command: string, status: string }[]} checks */
  function update(run, checks = []) {
    last = run;
    lastChecks = checks;
    const showing = Boolean(run?.agent);
    panel.hidden = !showing;
    if (!showing) {
      key = "";
      list.replaceChildren();
      showQuestion(null);
      showDrive(null);
      return;
    }
    const model = buildPhases(run, { checks });
    if (run.id !== openedRun) {
      opened.clear();
      openedRun = run.id;
    }
    const reading = getReading();
    const signature = JSON.stringify([
      run.id,
      reading,
      [...opened],
      model,
      presenting(),
      canMessage(),
      actionError,
      run.agent.phase,
      steeringMessages().map((message) => [message.id, message.anchor?.kind === "plan" ? message.anchor.option : null]),
    ]);
    if (signature === key) return;
    key = signature;
    const understand = understandPhase(model);
    const plan = planPhase(model);
    const comparison = comparisonRows(model);
    const type = typePhase(model);
    const check = checkPhase(model);
    const live = ["preparing", "running"].includes(run.agent.phase);
    const plainMode = reading === "plain";
    // Plain: the agent's own plain lines and Canvas's counts. Code: the technical record. The same four phases either way.
    const plainRows = plainMode ? plainView(model) : null;
    const rowsFor = (/** @type {string} */ name, /** @type {HTMLElement[]} */ code) =>
      plainRows ? plainRows[/** @type {"understand" | "plan" | "type" | "check"} */ (name)].map((row, index) => plainRow(row, `${name}:${index}`)) : code;
    const risk = riskBlock(model, plainMode);
    const taskId = run.task?.id;
    const running = ["preparing", "running"].includes(run.agent.phase);
    const send = async (/** @type {string} */ action, /** @type {any} */ body) => {
      try {
        await post?.(`/tasks/${taskId}/${action}`, body);
        actionError = "";
      } catch (problem) {
        return keepError(problem);
      }
      refresh();
    };
    const decisions = decisionBlock(model, plainMode, {
      live: running,
      canAct: Boolean(post && taskId && running),
      error: actionError,
      answer: (item, answer) => send("decision", { decisionId: item.id, ...answer }),
      setMode: (mode) => send("mode", { mode }),
      // Undo is a message to the agent asking it to reverse its choice. It does not change the record: the choice stays listed.
      undo: (item) =>
        send("steering", {
          body: `Please undo your choice at "${item.question}"${item.choice ? ` (option ${item.choice.id}: ${item.choice.label})` : ""} and go another way. I want to decide this one myself.`,
          anchor: item.kind === "plan" && item.choice ? { kind: "plan", option: item.choice.id, label: clip(item.choice.label) } : null,
        }),
    });
    showQuestion(decisions?.question ?? null);
    showDrive(decisions?.drive ?? null);
    const order = ["understand", "plan", "type", "check"];
    const phases = [
      ["understand", "Understand", understand.summary, rowsFor("understand", understand.rows)],
      ["plan", "Plan", plan.summary, plainMode ? rowsFor("plan", []) : [...plan.rows, ...comparison]],
      ["type", "Edit", type.summary, rowsFor("type", type.rows)],
      ["check", "Check", check.summary, rowsFor("check", check.rows)],
    ].map(([name, title, summary, rows]) => {
      const phase = el("li", "phase");
      phase.dataset.phase = /** @type {string} */ (name);
      phase.dataset.state = model.has[/** @type {string} */ (name)] ? "recorded" : "empty";
      if (live && model.reached === name) phase.dataset.current = "true";
      // A phase the run has not come to yet has no gaps to report.
      if (live && !model.has[/** @type {string} */ (name)] && order.indexOf(/** @type {string} */ (name)) > order.indexOf(model.reached ?? "understand"))
        phase.dataset.ahead = "true";
      const head = el("h3", "phase-head");
      head.append(el("span", "phase-dot"), /** @type {string} */ (title));
      if (summary) head.append(" ", el("small", null, /** @type {string} */ (summary)));
      const body = el("ul", "phase-items");
      body.append(.../** @type {HTMLElement[]} */ (rows));
      phase.append(head, body);
      return phase;
    });
    // Decisions belong to the plan; what is worth a look comes after the work it is about.
    if (decisions) phases.splice(2, 0, decisions.block);
    if (risk) phases.push(risk);
    list.replaceChildren(...phases);
  }
  refresh = () => update(last, lastChecks);
  onReadingChange(() => update(last, lastChecks));
  onSteeringChange(() => update(last, lastChecks));
  window.addEventListener("canvas:presentation", () => update(last, lastChecks));
  return { update };
}
