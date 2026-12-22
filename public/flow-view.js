// The flow view at the top of a task's Activity column: five steps, a map of the
// files and one line about the selected step. The long record sits behind
// Details below it. flow-model.js decides what is said; this file draws it, and
// every string from the run is masked and set as text.

import { el, pref } from "/dom.js";
import { flowModel } from "/flow-model.js";
import { presenting, shown } from "/mask-view.js";
import { clip } from "/steering-store.js";

const MARKS = { done: "✓", current: "●", failed: "✕", todo: "○" };
const STATES = { done: "done", current: "current", failed: "failed", todo: "not started" };
/** Where each step's record is, inside Details. */
const TARGETS = {
  understand: '#phases [data-phase="understand"]',
  plan: '#phases [data-phase="plan"]',
  edit: '#phases [data-phase="type"]',
  check: '#phases [data-phase="check"]',
  review: "#review-overview",
};

const NS = "http://www.w3.org/2000/svg";
/** @param {string} tag @param {Record<string, string | number>} attributes @param {string} [text] */
function svg(tag, attributes, text) {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A name that fits a node: its start and its ending, which is what tells two files apart. */
const fit = (/** @type {string} */ name) => (name.length > 18 ? `${name.slice(0, 9)}…${name.slice(-8)}` : name);

/** The task in the middle, its files in a column either side. @param {ReturnType<typeof flowModel>} flow @param {string} title @param {(path: string) => void} open */
function fileMap(flow, title, open) {
  const rows = Math.ceil(flow.files.length / 2);
  const height = Math.max(1, rows) * 32 + 4;
  const map = svg("svg", { viewBox: `0 0 340 ${height}`, class: "flow-map", role: "group", "aria-label": "Files of this task" });
  const lines = svg("g", { "aria-hidden": "true" });
  map.append(lines);
  flow.files.forEach((file, index) => {
    const left = index % 2 === 0;
    const x = left ? 2 : 208;
    const y = Math.floor(index / 2) * 32 + 4;
    lines.append(svg("path", { class: "flow-link", d: `M170 ${height / 2}L${left ? 132 : 208} ${y + 13}` }));
    const path = shown(file.path) ?? "";
    const node = svg("g", { class: "flow-file", role: "button", tabindex: 0, "aria-label": `${file.edited ? "Edited" : "Ranked, not edited"}: ${path}` });
    node.dataset.edited = String(file.edited);
    node.dataset.path = path;
    node.append(
      svg("title", {}, path),
      svg("rect", { x, y, width: 130, height: 26, rx: 6 }),
      svg("text", { x: x + 65, y: y + 17 }, fit(path.split("/").at(-1) ?? path)),
    );
    node.addEventListener("click", () => open(file.path));
    node.addEventListener("keydown", (event) => {
      const { key } = /** @type {KeyboardEvent} */ (event);
      if (key !== "Enter" && key !== " ") return;
      event.preventDefault();
      open(file.path);
    });
    map.append(node);
  });
  const task = svg("g", { class: "flow-task" });
  task.append(
    svg("title", {}, shown(title) ?? ""),
    svg("rect", { x: 146, y: height / 2 - 13, width: 48, height: 26, rx: 13 }),
    svg("text", { x: 170, y: height / 2 + 4 }, "Task"),
  );
  map.append(task);
  return map;
}

/** @param {{ open: (path: string) => void }} options `open` shows one of the run's files */
export function createFlowView({ open }) {
  const root = /** @type {HTMLElement} */ (document.getElementById("task-flow"));
  const bar = /** @type {HTMLElement} */ (document.getElementById("task-flow-steps"));
  const figure = /** @type {HTMLElement} */ (document.getElementById("task-flow-figure"));
  const line = /** @type {HTMLElement} */ (document.getElementById("task-flow-detail"));
  const details = /** @type {HTMLDetailsElement} */ (document.getElementById("task-flow-details"));
  const scroller = /** @type {HTMLElement} */ (document.getElementById("thread-scroll"));
  let flow = /** @type {ReturnType<typeof flowModel> | null} */ (null);
  let selected = "";
  let focus = "";
  let shownRun = "";
  let key = "";
  // Set while the page itself opens Details (a run with no flow), so that is not remembered as the user's choice.
  let forced = false;

  details.querySelector("summary")?.addEventListener("click", () => pref.set("flow-details", details.open ? "0" : "1"));

  const reveal = (/** @type {string} */ id) => {
    if (!details.open) return;
    const found = /** @type {HTMLElement | null} */ (details.querySelector(TARGETS[/** @type {keyof typeof TARGETS} */ (id)]));
    const target = found?.getClientRects().length ? found : null;
    if (!target) return;
    // Only the column scrolls; the page and its header stay put.
    const zoom = target.getBoundingClientRect().height / (target.offsetHeight || 1) || 1;
    scroller.scrollTop += (target.getBoundingClientRect().top - scroller.getBoundingClientRect().top) / zoom - 8;
  };

  const select = (/** @type {string} */ id) => {
    selected = id;
    for (const button of bar.querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.step === id));
    const step = flow?.steps.find((entry) => entry.id === id);
    if (!step) return;
    const words = shown(step.detail) ?? "";
    line.textContent = clip(words, 140);
    line.title = words;
    line.dataset.state = step.state;
  };

  for (const step of /** @type {const} */ (["understand", "plan", "edit", "check", "review"])) {
    const button = el("button", "flow-step");
    button.type = "button";
    button.dataset.step = step;
    button.append(el("span", "flow-mark"), el("span", "flow-name"), el("span", "sr-only flow-state"), el("small", "flow-label"));
    button.querySelector(".flow-mark")?.setAttribute("aria-hidden", "true");
    button.addEventListener("click", () => {
      select(step);
      reveal(step);
    });
    bar.append(button);
  }

  /**
   * @param {null | { id: string, title: string, model: Parameters<typeof flowModel>[0], facts: Parameters<typeof flowModel>[1] }} run
   * the open task's run, or null where there is no flow to draw and the record is shown as it always was
   */
  function update(run) {
    root.hidden = !run;
    details.toggleAttribute("data-plain", !run);
    if (!run) {
      forced = true;
      details.open = true;
      return;
    }
    // Another task, or back from a run with no flow: Details goes back to how the user left it.
    if (forced || run.id !== shownRun) {
      details.open = pref.get("flow-details") === "1";
      shownRun = run.id;
      forced = false;
    }
    flow = flowModel(run.model, run.facts);
    const signature = JSON.stringify([run.id, run.title, flow, presenting()]);
    if (signature === key) return;
    key = signature;
    // A choice stays until the task moves on to something else.
    const next = `${run.id}:${flow.focus}`;
    if (next !== focus) {
      focus = next;
      selected = flow.focus;
    }
    for (const step of flow.steps) {
      const button = /** @type {HTMLButtonElement} */ (bar.querySelector(`[data-step="${step.id}"]`));
      button.dataset.state = step.state;
      if (step.state === "current") button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
      const text = (/** @type {string} */ part, /** @type {string} */ value) => {
        /** @type {HTMLElement} */ (button.querySelector(part)).textContent = value;
      };
      text(".flow-mark", MARKS[/** @type {keyof typeof MARKS} */ (step.state)]);
      text(".flow-name", step.title);
      text(".flow-state", `, ${STATES[/** @type {keyof typeof STATES} */ (step.state)]}: `);
      text(".flow-label", step.label);
    }
    select(selected);
    const active = figure.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.path : null;
    figure.hidden = !flow.files.length;
    const legend = el("figcaption", "flow-legend");
    for (const [edited, words] of /** @type {const} */ ([
      [true, "Edited"],
      [false, "Ranked, not edited"],
    ])) {
      if (!flow.files.some((file) => file.edited === edited)) continue;
      const entry = el("span", null, words);
      entry.dataset.edited = String(edited);
      legend.append(entry);
    }
    if (flow.more) legend.append(el("span", "flow-more", `+${flow.more} more`));
    figure.replaceChildren(fileMap(flow, run.title, open), legend);
    if (active)
      /** @type {HTMLElement | undefined} */ ([...figure.querySelectorAll(".flow-file")].find((node) => node.getAttribute("data-path") === active))?.focus();
  }

  /** Open the record at one step, for this task only: what the user chose for Details is not changed. */
  function see(/** @type {string} */ id) {
    details.open = true;
    select(id);
    reveal(id);
  }

  return { update, see };
}
