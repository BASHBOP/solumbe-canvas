// The first-load tour: show and tell. Each step rings one part of the page
// (show) and says in a toast what it is for (tell). It runs once, on the first
// visit, and can be replayed from the Guide. It never changes what is on
// screen: it points at things, it does not open or click them.

import { el, pref } from "/dom.js";

/**
 * @type {{ target: string, title: string, body: string, legend?: boolean }[]}
 */
const STEPS = [
  { target: "#ask", title: "Ask", body: "Describe a change here. Each request becomes a run." },
  {
    target: ".flow-block",
    title: "Watch",
    body: "A run moves through eight stages, and each box lights up as it finishes. The colour says what produced it.",
    legend: true,
  },
  { target: '.rail [data-view="runs"]', title: "Runs", body: "Every run, newest first. Pick one to open it in the Run tab." },
  { target: '.rail [data-view="files"]', title: "Files", body: "The files of the repository, or of the worktree an agent worked in for the selected run." },
  {
    target: '.rail [data-view="changes"]',
    title: "Changes",
    body: "What differs from HEAD, with added and removed lines. The number is how many files changed.",
  },
  { target: "#doc-tabs", title: "Tabs", body: "A file, a diff, a Markdown preview or a screenshot opens in a tab beside Run. Nothing here can edit a file." },
  { target: ".statusbar", title: "Totals", body: "Runs, latency and cost so far. A dash means not measured, which is never the same as zero." },
];

/** @type {{ close: () => void }|null} */
let running = null;

/**
 * @param {{ force?: boolean, onGuide?: () => void }} [options] `force` replays it for someone who has already seen it
 */
export function startTour(options = {}) {
  if (running) running.close();
  if (!options.force && pref.get("tour") === "done") return;

  let index = 0;
  /** @type {Element|null} */
  let ringed = null;
  const returnFocus = /** @type {HTMLElement|null} */ (document.activeElement);

  const toast = el("section", "tour-toast");
  toast.setAttribute("role", "dialog");
  toast.setAttribute("aria-label", "A short tour of the canvas");
  const count = el("span", "tour-count");
  const title = el("h2", "tour-title");
  title.id = "tour-title";
  // The text is announced as it changes, so the tour works without seeing the ring.
  const body = el("p", "tour-body");
  body.setAttribute("aria-live", "polite");
  const legend = el("p", "tour-legend");
  for (const [kind, label] of [
    ["deterministic", "no model"],
    ["model", "real model call"],
    ["simulated", "stand-in, nothing measured"],
  ]) {
    const item = el("span");
    item.append(el("i", `sw ${kind}`), document.createTextNode(label));
    legend.append(item);
  }
  const skip = el("button", "ghost-btn", "Skip");
  const back = el("button", "ghost-btn", "Back");
  const next = el("button", "solid-btn", "Next");
  for (const button of [skip, back, next]) button.type = "button";
  const actions = el("div", "tour-actions");
  const head = el("div", "tour-head");
  head.append(title, count);
  actions.append(skip, el("span", "tour-gap"), back, next);
  toast.append(head, body, legend, actions);

  function unring() {
    ringed?.classList.remove("tour-target");
    ringed = null;
  }

  function show() {
    const step = STEPS[index];
    unring();
    ringed = document.querySelector(step.target);
    ringed?.classList.add("tour-target");
    ringed?.scrollIntoView({ block: "nearest", inline: "nearest" });
    count.textContent = `${index + 1} of ${STEPS.length}`;
    title.textContent = step.title;
    body.textContent = step.body;
    legend.hidden = !step.legend;
    back.disabled = index === 0;
    next.textContent = index === STEPS.length - 1 ? "Done" : "Next";
    skip.hidden = index === STEPS.length - 1;
  }

  function close() {
    unring();
    toast.remove();
    document.removeEventListener("keydown", onKey, true);
    pref.set("tour", "done");
    running = null;
    if (returnFocus?.isConnected && returnFocus !== document.body) returnFocus.focus();
  }

  /** @param {KeyboardEvent} keyEvent */
  function onKey(keyEvent) {
    if (keyEvent.key === "Escape") {
      keyEvent.stopPropagation();
      close();
    } else if (keyEvent.key === "ArrowRight" && toast.contains(document.activeElement)) next.click();
    else if (keyEvent.key === "ArrowLeft" && toast.contains(document.activeElement) && index > 0) back.click();
  }

  skip.addEventListener("click", close);
  back.addEventListener("click", () => {
    index = Math.max(0, index - 1);
    show();
  });
  next.addEventListener("click", () => {
    if (index === STEPS.length - 1) return close();
    index += 1;
    show();
    return undefined;
  });
  document.addEventListener("keydown", onKey, true);

  document.body.append(toast);
  running = { close };
  show();
  next.focus({ preventScroll: true });
}
