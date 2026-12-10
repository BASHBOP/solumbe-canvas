// The composer's planning area: acceptance criteria as a checklist, suggested
// criteria as chips, and clarifying questions with a recommended answer. All of it
// sits inside the composer card, so a task is written and scoped in one place.

import { CRITERIA_GUIDE, lintCriterion } from "/criteria-hints.js";
import { el } from "/dom.js";

const MAX_CRITERIA = 30;
const PLACEHOLDERS = ["e.g. Saving with an empty title shows an error", "e.g. npm test passes", "e.g. No changes outside public/"];

/** @param {string} label @param {() => void} action @param {string} [className] */
function button(label, action, className = "") {
  const node = el("button", className, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

/** The "How to write these" guide: a short list of rules with one example each. */
export function criteriaGuide() {
  const list = el("dl", "criteria-guide");
  for (const [rule, example] of CRITERIA_GUIDE) list.append(el("dt", null, rule), el("dd", null, example));
  return list;
}

/**
 * An editable checklist of acceptance criteria with live hints.
 * Enter adds a row below; Backspace on an empty row removes it.
 * @param {{ items?: string[], label: string, onChange?: (items: string[]) => void, onSubmit?: () => void }} options
 */
export function createCriteriaEditor(options) {
  /** @type {string[]} */
  let items = [...(options.items ?? [])];
  const node = el("div", "criteria-editor");
  const head = el("div", "criteria-head");
  const title = el("span", "criteria-title", options.label);
  const count = el("span", "quiet criteria-count");
  const guideToggle = button(
    "How to write these",
    () => {
      guide.hidden = !guide.hidden;
      guideToggle.setAttribute("aria-expanded", String(!guide.hidden));
    },
    "subtle guide-toggle",
  );
  guideToggle.setAttribute("aria-expanded", "false");
  head.append(title, count, guideToggle);
  const guide = criteriaGuide();
  guide.hidden = true;
  const list = el("ol", "criteria-list");
  list.setAttribute("aria-label", options.label);
  node.append(head, guide, list);

  const changed = (notify = true) => {
    count.textContent = `${items.filter((item) => item.trim()).length} / ${MAX_CRITERIA}`;
    if (notify) options.onChange?.(value());
  };
  const value = () => items.map((item) => item.trim()).filter(Boolean);

  /** @param {HTMLElement} hints @param {string} text */
  const hint = (hints, text) => {
    const found = lintCriterion(text);
    hints.replaceChildren(...found.map((message) => el("li", null, message)));
    hints.hidden = !found.length;
  };

  /** @param {number} [focus] index to focus after drawing; items.length is the new row */
  const draw = (focus) => {
    list.replaceChildren();
    items.forEach((item, index) => {
      const row = el("li", "criterion");
      const input = el("input", "criterion-input");
      input.value = item;
      input.maxLength = 500;
      input.setAttribute("aria-label", `Criterion ${index + 1}`);
      const hints = el("ul", "criterion-hints");
      hints.setAttribute("aria-live", "polite");
      hint(hints, item);
      input.addEventListener("input", () => {
        items[index] = input.value;
        hint(hints, input.value);
        changed();
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing && !event.metaKey && !event.ctrlKey) {
          event.preventDefault();
          if (!input.value.trim()) return;
          if (items.length < MAX_CRITERIA) items.splice(index + 1, 0, "");
          draw(index + 1);
          changed();
        } else if (event.key === "Backspace" && !input.value) {
          event.preventDefault();
          items.splice(index, 1);
          draw(Math.max(0, index - 1));
          changed();
        }
      });
      input.addEventListener("blur", () => {
        // Rows emptied and left behind are dropped, but never the one being typed in next.
        window.setTimeout(() => {
          if (!input.isConnected || input.value.trim() || node.contains(document.activeElement)) return;
          items = items.filter((entry) => entry.trim());
          draw();
          changed();
        });
      });
      const remove = button(
        "×",
        () => {
          items.splice(index, 1);
          draw(Math.min(index, items.length));
          changed();
        },
        "subtle criterion-remove",
      );
      remove.setAttribute("aria-label", `Remove criterion ${index + 1}`);
      row.append(input, remove, hints);
      list.append(row);
    });
    if (items.length < MAX_CRITERIA) {
      const row = el("li", "criterion criterion-new");
      const input = el("input", "criterion-input");
      input.maxLength = 500;
      input.placeholder = PLACEHOLDERS[Math.min(items.length, PLACEHOLDERS.length - 1)];
      input.setAttribute("aria-label", "Add a criterion");
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing && !event.metaKey && !event.ctrlKey) {
          event.preventDefault();
          if (!input.value.trim()) return;
          items.push(input.value);
          draw(items.length);
          changed();
        } else if (event.key === "Backspace" && !input.value && items.length) {
          event.preventDefault();
          draw(items.length - 1);
        }
      });
      input.addEventListener("input", () => {
        // Typing in the new row turns it into a real row at once, so hints and the count follow.
        if (!input.value.trim()) return;
        items.push(input.value);
        const caret = input.selectionStart;
        draw(items.length - 1);
        const moved = /** @type {HTMLInputElement|null} */ (list.children[items.length - 1]?.querySelector("input"));
        moved?.setSelectionRange(caret, caret);
        changed();
      });
      row.append(input);
      list.append(row);
    }
    if (focus !== undefined) /** @type {HTMLInputElement|null} */ (list.children[focus]?.querySelector("input"))?.focus();
  };

  draw();
  changed(false);
  return {
    node,
    value,
    /** @param {string[]} next */
    set(next) {
      items = [...next];
      draw();
      changed();
    },
    /** @param {string} text */
    add(text) {
      if (items.length >= MAX_CRITERIA || value().includes(text)) return;
      items = [...items.filter((item) => item.trim()), text];
      draw();
      changed();
    },
    /** @param {string} text */
    remove(text) {
      items = items.filter((item) => item.trim() !== text);
      draw();
      changed();
    },
    focus() {
      /** @type {HTMLInputElement|null} */ (list.querySelector(".criterion-new input") ?? list.querySelector("input"))?.focus();
    },
  };
}

/**
 * Clarifying questions and suggested criteria for a new task, refreshed as the
 * prompt is typed.
 * @param {{ host: HTMLElement, fetchSuggestions: (request: string, signal: AbortSignal) => Promise<any> }} options
 */
export function createComposerPlan(options) {
  const host = options.host;
  const status = el("p", "quiet plan-status");
  status.setAttribute("role", "status");
  const notices = el("div", "plan-notices");
  const questionsNode = el("div", "plan-questions");
  const criteria = createCriteriaEditor({ label: "Done when…", onChange: () => drawChips() });
  const chips = el("div", "plan-chips");
  chips.setAttribute("aria-label", "Suggested criteria");
  host.append(notices, questionsNode, criteria.node, chips, status);

  /** @type {any} */
  let suggestions = null;
  /** @type {Map<string, number|"skipped">} question id -> chosen option index */
  const answers = new Map();
  /** @type {AbortController|null} */
  let inflight = null;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  let lastRequest = "";

  /** Criteria a question answer added, so changing the answer swaps it. @param {any} question @param {number|"skipped"|undefined} choice */
  const answerCriterion = (question, choice) => (typeof choice === "number" ? question.options[choice]?.criterion : undefined);

  const drawChips = () => {
    chips.replaceChildren();
    const chosen = criteria.value();
    const open = (suggestions?.criteria ?? []).filter((/** @type {any} */ item) => !chosen.includes(item.text));
    if (!open.length) {
      chips.hidden = true;
      return;
    }
    chips.hidden = false;
    chips.append(el("span", "chips-label", "Suggested"));
    for (const item of open) {
      const chip = button(
        "",
        () => {
          criteria.add(item.text);
        },
        `chip${item.recommended ? " recommended" : ""}`,
      );
      chip.append(el("span", "chip-plus", "+"), el("span", null, item.text));
      if (item.recommended) chip.append(el("span", "badge", "Recommended"));
      if (item.why) chip.dataset.tip = item.why;
      chips.append(chip);
    }
    const recommended = open.filter((/** @type {any} */ item) => item.recommended);
    if (recommended.length > 1)
      chips.append(button("Add all recommended", () => recommended.forEach((/** @type {any} */ item) => criteria.add(item.text)), "subtle chips-all"));
  };

  /** @param {any} question @param {number|"skipped"} choice */
  const answer = (question, choice) => {
    const before = answerCriterion(question, answers.get(question.id));
    if (before) criteria.remove(before);
    answers.set(question.id, choice);
    const after = answerCriterion(question, choice);
    if (after) criteria.add(after);
    drawQuestions();
    /** @type {HTMLElement|null} */ (questionsNode.querySelector(`[data-question="${question.id}"] [aria-pressed="true"]`))?.focus();
  };

  const drawQuestions = () => {
    questionsNode.replaceChildren();
    for (const question of suggestions?.questions ?? []) {
      const choice = answers.get(question.id);
      if (choice === "skipped") continue;
      const group = el("fieldset", "plan-question");
      group.dataset.question = question.id;
      group.append(el("legend", null, question.prompt));
      const row = el("div", "question-options");
      question.options.forEach((/** @type {any} */ option, /** @type {number} */ index) => {
        const pick = button("", () => answer(question, index), `option${option.recommended ? " recommended" : ""}`);
        pick.setAttribute("aria-pressed", String(choice === index));
        pick.append(el("kbd", null, String(index + 1)), el("span", null, option.label));
        if (option.recommended) pick.append(el("span", "badge", "Recommended"));
        if (option.why) pick.dataset.tip = option.why;
        row.append(pick);
      });
      const skip = button("Skip", () => answer(question, "skipped"), "subtle option-skip");
      skip.setAttribute("aria-keyshortcuts", "Escape");
      row.append(skip);
      group.append(row);
      group.addEventListener("keydown", (event) => {
        const digit = Number(event.key);
        if (Number.isInteger(digit) && digit >= 1 && digit <= question.options.length) {
          event.preventDefault();
          answer(question, digit - 1);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          answer(question, "skipped");
        }
      });
      questionsNode.append(group);
    }
    questionsNode.hidden = !questionsNode.children.length;
  };

  const draw = () => {
    notices.replaceChildren(...(suggestions?.notices ?? []).map((/** @type {string} */ text) => el("p", "plan-notice", text)));
    notices.hidden = !notices.children.length;
    drawQuestions();
    drawChips();
  };

  /** @param {string} request */
  const load = async (request) => {
    inflight?.abort();
    const controller = new AbortController();
    inflight = controller;
    status.textContent = "Reading the request…";
    try {
      const next = await options.fetchSuggestions(request, controller.signal);
      if (controller.signal.aborted) return;
      // Answers to questions that are no longer asked would add criteria nobody can see.
      for (const [id, choice] of answers) {
        const question = (suggestions?.questions ?? []).find((/** @type {any} */ item) => item.id === id);
        if (!next.questions.some((/** @type {any} */ item) => item.id === id)) {
          const added = question && answerCriterion(question, choice);
          if (added) criteria.remove(added);
          answers.delete(id);
        }
      }
      suggestions = next;
      status.textContent = "";
      draw();
    } catch (problem) {
      if (controller.signal.aborted) return;
      status.textContent = `Suggestions unavailable: ${/** @type {Error} */ (problem).message}`;
    }
  };

  return {
    criteria,
    /** Call on every prompt change; suggestions follow once typing pauses. @param {string} request */
    update(request) {
      const text = request.trim();
      host.hidden = !text && !criteria.value().length;
      window.clearTimeout(timer);
      if (text.length < 12 || text === lastRequest) return;
      timer = window.setTimeout(() => {
        lastRequest = text;
        load(text);
      }, 600);
    },
    /** What the new task carries: criteria, plus notes and open questions for the request. */
    collect() {
      /** @type {string[]} */
      const notes = [];
      /** @type {string[]} */
      const open = [];
      for (const question of suggestions?.questions ?? []) {
        const choice = answers.get(question.id);
        if (choice === "skipped") open.push(question.prompt);
        else if (typeof choice === "number" && question.options[choice]?.note) notes.push(question.options[choice].note);
      }
      return { criteria: criteria.value(), notes, open };
    },
    reset() {
      inflight?.abort();
      window.clearTimeout(timer);
      suggestions = null;
      answers.clear();
      lastRequest = "";
      status.textContent = "";
      criteria.set([]);
      draw();
      host.hidden = true;
    },
  };
}
