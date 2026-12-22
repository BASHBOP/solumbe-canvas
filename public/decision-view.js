// The "Decisions" block of the run timeline (pair-programming view, step 7: Pair and Agent modes).
//
// What it shows is computed by plan-phases.js (`decisionsOf`) from the recorded events. This file only draws it. The same rules
// as plan-view.js hold here:
//
//  - The question, its choices and every plain line are the agent's untrusted text. They are masked with `shown` and set with
//    textContent, as quoted elements of their own. The labels (agent said, agent decided, you said) are fixed words written
//    here, never built from what the agent wrote.
//  - Who decided is read from the record. A decision keeps the label of the mode it was taken in.
//  - A missing plain line is a gap. In Plain the question and its choices are the agent's plain lines; Canvas writes none.

import { el } from "/dom.js";
import { shown } from "/mask-view.js";
import { SOURCES } from "/plan-phases.js";
import { plainDecision } from "/plain-reading.js";

/** Who a row comes from, in one word. The exact source stays in `data-source` and in the tooltip. */
const WHO = /** @type {const} */ ({
  "agent said": "Agent",
  "tool ran": "Tool",
  "test checked": "Check",
  "Solumbe inferred": "Solumbe",
  "Canvas counted": "Solumbe",
  "agent decided": "Agent",
  "you said": "You",
});

/** @param {typeof SOURCES[number]} source */
export function chip(source) {
  if (!SOURCES.includes(source)) throw new Error("unknown provenance label");
  const node = el("span", "prov", WHO[source]);
  node.dataset.source = source;
  node.title = source;
  return node;
}

/** Put everything after a row's label in one cell, so labels line up in a column of their own. @param {HTMLElement} row */
export function columns(row) {
  const words = el("div", "phase-words");
  words.append(...[...row.childNodes].filter((node) => !(/** @type {HTMLElement} */ (node).classList?.contains("prov"))));
  row.append(words);
  return row;
}

/** The agent's own words: masked, one element, text only. @param {string} text */
const said = (text) => el("q", "agent-text", shown(text) ?? "");

/** @param {string | null | undefined} at */
function clock(at) {
  const date = at ? new Date(at) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
}

const modeName = (/** @type {string | null | undefined} */ mode) => (mode === "pair" ? "Pair" : mode === "agent" ? "Agent" : "");

/**
 * @typedef {{
 *   live: boolean,
 *   canAct: boolean,
 *   answer: (item: any, answer: { choice?: string, text?: string }) => Promise<void>,
 *   setMode: (mode: "pair" | "agent") => Promise<void>,
 *   undo: (item: any) => Promise<void>,
 *   error: string,
 * }} DecisionActions
 */

/** The question the run is waiting on, with one way to answer for each choice and a box for the user's own words. @param {any} item @param {boolean} plainMode @param {DecisionActions} actions */
function questionCard(item, plainMode, actions) {
  const card = el("div", "decision-question");
  card.dataset.decision = item.id;
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", "The agent is waiting for your decision");
  const view = plainDecision(item);
  const head = el("p", "decision-ask");
  if (plainMode) {
    if (view.question.kind === "agent") head.append(chip("agent said"), " ");
    head.append(
      view.question.kind === "gap" ? view.question.text : view.question.kind === "agent" ? said(view.question.text) : el("strong", null, view.question.text),
    );
  } else {
    // A plan's question is Canvas's own words; a decision block's question is the agent's.
    if (item.kind === "block") head.append(chip("agent said"), " ", said(item.question));
    else head.append(el("strong", null, shown(item.question) ?? ""));
  }
  card.append(head);
  const list = el("ul", "decision-options");
  /** @type {HTMLButtonElement[]} */
  const buttons = [];
  for (const option of item.options) {
    const row = el("li", "decision-option");
    row.dataset.option = option.id;
    const recommended = Boolean(item.recommend?.listed && String(item.recommend.id).toLowerCase() === String(option.id).toLowerCase());
    if (recommended) row.dataset.recommended = "true";
    const shownView = view.options.find((entry) => entry.id === option.id);
    const words = el("span", "decision-words");
    words.append(el("strong", "option-id", "Option " + (shown(option.id) ?? "")), " ");
    if (plainMode) {
      if (shownView?.kind === "agent") words.append(chip("agent said"), " ", said(shownView.text));
      else words.append(el("span", "phase-gap", shownView?.text ?? ""));
    } else {
      words.append(chip("agent said"), " ", said(option.label));
      if (option.tradeoff) {
        const tradeoff = el("div", "plan-tradeoff", "Trade-off: ");
        tradeoff.append(said(option.tradeoff));
        words.append(tradeoff);
      }
    }
    // The recommendation is a line of its own under the option, with the agent's reason quoted (Code only).
    const recommendation = recommended ? el("div", "decision-recommends") : null;
    if (recommendation) {
      const why = item.recommend.why && !plainMode ? (shown(item.recommend.why) ?? "") : "";
      recommendation.append(el("strong", null, "Agent recommends"), ...(why ? [": ", said(why)] : [" this choice."]));
    }
    const choose = el("button", "decision-choose", "Choose " + (shown(option.id) ?? ""));
    choose.type = "button";
    choose.disabled = !actions.canAct;
    choose.setAttribute("aria-label", `Choose option ${shown(option.id)} for the agent`);
    choose.onclick = () => {
      for (const button of buttons) button.disabled = true;
      void actions.answer(item, { choice: option.id }).finally(() => {
        for (const button of buttons) button.disabled = !actions.canAct;
      });
    };
    buttons.push(choose);
    row.append(words, ...(recommendation ? [recommendation] : []), choose);
    list.append(row);
  }
  card.append(list);
  const own = el("form", "decision-own");
  const field = el("input");
  field.type = "text";
  field.maxLength = 2000;
  field.placeholder = "Or answer in your own words";
  field.setAttribute("aria-label", "Your own answer to the agent's question");
  const send = el("button", "primary decision-send", "Send my answer");
  send.type = "submit";
  own.append(field, " ", send);
  own.onsubmit = (event) => {
    event.preventDefault();
    const text = field.value.trim();
    if (!text || !actions.canAct) return;
    send.disabled = true;
    void actions.answer(item, { text }).finally(() => (send.disabled = false));
  };
  card.append(own);
  const minutes = item.waitLimitMs ? Math.round(item.waitLimitMs / 60000) : null;
  card.append(
    el(
      "p",
      "quiet decision-note",
      "The agent is waiting for you." +
        (minutes ? ` With no answer in ${minutes} minute${minutes === 1 ? "" : "s"}, the run stops as “Stopped: waiting for your decision”.` : ""),
    ),
  );
  return card;
}

/**
 * One recorded decision or mode switch.
 * @param {any} entry @param {boolean} plainMode @param {DecisionActions} actions
 */
function entryRow(entry, plainMode, actions) {
  const row = el("li", "phase-item decision-entry");
  const when = clock(entry.at);
  if (entry.type === "mode") {
    row.dataset.source = "you said";
    row.dataset.entry = "mode";
    row.append(
      chip("you said"),
      " ",
      el(
        "span",
        null,
        entry.mode === "pair"
          ? "Took the wheel: Pair mode, so the agent waits at its next decision."
          : "Let the agent drive: Agent mode, so it decides for itself.",
      ),
      ...(when ? [" ", el("small", "quiet", when)] : []),
    );
    return columns(row);
  }
  row.dataset.entry = "decision";
  row.dataset.state = entry.state;
  if (entry.state === "decided") {
    const source = entry.label === "you said" ? "you said" : "agent decided";
    row.dataset.source = source;
    const view = plainDecision(entry);
    const chosen = view.options.find((option) => option.chosen);
    const what =
      entry.choice === null
        ? entry.answer
          ? "answered in their own words: " + entry.answer
          : "the agent named no option"
        : plainMode
          ? chosen && chosen.kind === "agent"
            ? chosen.text
            : `Option ${entry.choice.id}: no plain line was written`
          : `Option ${entry.choice.id}: ${entry.choice.label}`;
    row.append(
      chip(source),
      " ",
      el("small", "decision-mode", modeName(entry.mode) + " mode"),
      ...(when ? [" ", el("small", "quiet", when)] : []),
      " ",
      entry.kind === "plan" ? el("span", null, "Which way to go: ") : said(plainMode && entry.plainQuestion ? entry.plainQuestion : entry.question),
      " ",
      el("span", null, " → "),
      said(what),
    );
    // An agent's choice can be taken back while the run is going: the user tells the agent to reverse it. That is all Undo is.
    if (source === "agent decided" && actions.live && actions.canAct) {
      const undo = el("button", "decision-undo", "Undo");
      undo.type = "button";
      undo.setAttribute("aria-label", "Undo the agent's choice: send it a message to reverse it");
      undo.title = "Sends the agent a message asking it to reverse this choice";
      undo.onclick = () => {
        undo.disabled = true;
        void actions.undo(entry).finally(() => (undo.disabled = false));
      };
      row.append(" ", undo);
    }
  } else if (entry.state === "unanswered") {
    row.dataset.source = "you said";
    row.append(
      el("strong", null, "Stopped: waiting for your decision."),
      " ",
      el("span", null, "Answer it in the task instructions to start a new attempt that carries your decision."),
      ...(when ? [" ", el("small", "quiet", when)] : []),
    );
  } else row.append(el("span", null, "Waiting for your decision…"));
  return columns(row);
}

/** The outlined control that switches mode. @param {any} decisions @param {DecisionActions} actions */
function modeSwitch(decisions, actions) {
  const pair = decisions.mode === "pair";
  const toggle = el("button", "decision-mode-switch", pair ? "Let it drive" : "Take the wheel");
  toggle.type = "button";
  toggle.disabled = !actions.canAct;
  toggle.title = pair
    ? "Hand a waiting decision back to the agent, and let it decide for itself from now on"
    : "The agent will wait for you at its next decision point. A choice it already made stays made.";
  toggle.onclick = () => {
    toggle.disabled = true;
    void actions.setMode(pair ? "agent" : "pair").finally(() => (toggle.disabled = !actions.canAct));
  };
  return toggle;
}

/**
 * The Decisions block, or null when the run has nothing to say about modes. Two parts are returned apart because they stay in
 * view: the open question, drawn above the message box, and the mode with its switch, drawn under the flow (`drive`).
 * @param {ReturnType<typeof import("/plan-phases.js").buildPhases>} model @param {boolean} plainMode @param {DecisionActions} actions
 */
export function decisionBlock(model, plainMode, actions) {
  const decisions = model.decisions;
  if (!decisions.mode && !decisions.timeline.length) return null;
  let question = null;
  /** @type {HTMLElement[] | null} */
  let drive = null;
  const block = el("li", "phase phase-decisions");
  block.dataset.phase = "decisions";
  const head = el("h3", "phase-head");
  head.append(el("span", "phase-dot"), "Decisions");
  if (decisions.mode) {
    const badge = el("small", "mode-badge", modeName(decisions.mode) + " mode");
    badge.dataset.mode = decisions.mode;
    head.append(" ", badge);
  }
  const body = el("ul", "phase-items");
  if (decisions.decisionPoints === false)
    body.append(
      el("li", "phase-gap", "This agent has no decision points: it does not take a second turn, so it never waits for you and Pair and Agent behave the same."),
    );
  else if (actions.live && decisions.decisionPoints) {
    drive = [el("span", "mode-badge", modeName(decisions.mode) + " mode"), modeSwitch(decisions, actions)];
  }
  if (!decisions.timeline.length && decisions.decisionPoints !== false)
    body.append(
      el(
        "li",
        "phase-gap",
        decisions.mode === "pair"
          ? "No decision point has been reached yet. The agent waits for you at the next one."
          : "No decision point has been reached yet. The agent decides for itself at the next one.",
      ),
    );
  for (const entry of decisions.timeline) {
    body.append(entryRow(entry, plainMode, actions));
    if (entry.type === "decision" && entry.state === "waiting" && actions.live) question = questionCard(entry, plainMode, actions);
  }
  if (actions.error) {
    // Beside what the user pressed where that is in view, not inside the closed record.
    const problem = el(question ? "p" : drive ? "span" : "li", "decision-error", actions.error);
    problem.setAttribute("role", "alert");
    if (question) question.append(problem);
    else if (drive) drive.push(problem);
    else body.append(problem);
  }
  block.append(head, body);
  return { block, question, drive };
}
