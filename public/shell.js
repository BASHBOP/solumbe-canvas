// The frame around the canvas: the rail that picks a side view, the side panel
// it opens (collapsible and resizable), and the tabs across the main area.

import { el, pref } from "/dom.js";

const MIN_WIDTH = 220;
const MAX_WIDTH = 560;
const NARROW = 900;

/**
 * @param {{ onView?: (view: string, open: boolean) => void }} [options]
 */
export function createShell(options = {}) {
  const frame = /** @type {HTMLElement} */ (document.getElementById("frame"));
  const railButtons = /** @type {HTMLButtonElement[]} */ ([...document.querySelectorAll(".rail [data-view]")]);
  const views = /** @type {HTMLElement[]} */ ([...document.querySelectorAll(".side-view")]);
  const toggle = /** @type {HTMLButtonElement} */ (document.getElementById("side-toggle"));
  const grip = /** @type {HTMLElement} */ (document.getElementById("side-resize"));
  const names = railButtons.map((button) => button.dataset.view);
  const narrow = () => window.innerWidth < NARROW;

  let view = names.includes(pref.get("view")) ? pref.get("view") : "runs";
  // On a narrow screen the panel covers the page, so it starts closed there.
  let open = narrow() ? false : pref.get("side") !== "closed";

  const storedWidth = Number(pref.get("side-w"));
  if (storedWidth >= MIN_WIDTH && storedWidth <= MAX_WIDTH) frame.style.setProperty("--side-w", `${storedWidth}px`);

  function apply() {
    frame.classList.toggle("side-closed", !open);
    for (const button of railButtons) {
      const current = open && button.dataset.view === view;
      button.setAttribute("aria-pressed", String(current));
    }
    for (const pane of views) pane.hidden = pane.dataset.view !== view;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.title = `${open ? "Hide" : "Show"} the side panel (${navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl+"}B)`;
    options.onView?.(view, open);
  }

  /** @param {boolean} next */
  function setOpen(next) {
    open = next;
    if (!narrow()) pref.set("side", open ? "open" : "closed");
    apply();
  }

  /** Show a side view. Asking for the one already showing closes the panel. */
  function show(/** @type {string} */ name, { toggleIfCurrent = false } = {}) {
    if (!names.includes(name)) return;
    if (toggleIfCurrent && open && view === name) return setOpen(false);
    view = name;
    pref.set("view", view);
    setOpen(true);
  }

  for (const button of railButtons) button.addEventListener("click", () => show(/** @type {string} */ (button.dataset.view), { toggleIfCurrent: true }));
  toggle.addEventListener("click", () => setOpen(!open));
  document.getElementById("side-scrim")?.addEventListener("click", () => setOpen(false));

  document.addEventListener("keydown", (keyEvent) => {
    if ((keyEvent.metaKey || keyEvent.ctrlKey) && !keyEvent.altKey && !keyEvent.shiftKey && keyEvent.key.toLowerCase() === "b") {
      keyEvent.preventDefault();
      setOpen(!open);
    }
  });

  // Drag the panel's edge to resize it; the arrow keys do the same from the keyboard.
  const setWidth = (/** @type {number} */ width) => {
    const clamped = Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));
    frame.style.setProperty("--side-w", `${clamped}px`);
    grip.setAttribute("aria-valuenow", String(clamped));
    pref.set("side-w", String(clamped));
  };
  grip.addEventListener("pointerdown", (down) => {
    down.preventDefault();
    grip.setPointerCapture(down.pointerId);
    const side = /** @type {HTMLElement} */ (document.getElementById("side"));
    const left = side.getBoundingClientRect().left;
    const move = (/** @type {PointerEvent} */ moveEvent) => setWidth(moveEvent.clientX - left);
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
  grip.addEventListener("keydown", (keyEvent) => {
    if (keyEvent.key !== "ArrowLeft" && keyEvent.key !== "ArrowRight") return;
    keyEvent.preventDefault();
    const side = /** @type {HTMLElement} */ (document.getElementById("side"));
    setWidth(side.getBoundingClientRect().width + (keyEvent.key === "ArrowRight" ? 24 : -24));
  });

  apply();
  return {
    show,
    view: () => view,
    isOpen: () => open,
    /** After picking something on a narrow screen, get the panel out of the way. */
    dismissIfNarrow() {
      if (narrow() && open) setOpen(false);
    },
    /** @param {string} name @param {string} text a short count beside a rail icon, or "" for none */
    badge(name, text) {
      const badge = railButtons.find((button) => button.dataset.view === name)?.querySelector(".rail-badge");
      if (badge) badge.textContent = text;
    },
  };
}

/** Open tabs are capped; the oldest one that is not on screen gives way. */
const MAX_DOCS = 10;

/**
 * The tabs across the main area. "Run" is always there; files, diffs and
 * screenshots open beside it.
 * @param {{ render: (doc: any, pane: HTMLElement) => void }} options
 */
export function createDocs(options) {
  const strip = /** @type {HTMLElement} */ (document.getElementById("doc-tabs"));
  const runPane = /** @type {HTMLElement} */ (document.getElementById("doc-run"));
  const viewPane = /** @type {HTMLElement} */ (document.getElementById("doc-view"));
  /** @type {Map<string, any>} */
  const docs = new Map();
  let active = "run";

  function draw() {
    strip.replaceChildren();
    const tab = (/** @type {string} */ id, /** @type {string} */ label, /** @type {string} */ title, /** @type {boolean} */ closable) => {
      const item = el("div", "doc-tab");
      item.classList.toggle("on", id === active);
      const pick = el("button", "doc-tab-pick", label);
      pick.type = "button";
      pick.setAttribute("role", "tab");
      pick.setAttribute("aria-selected", String(id === active));
      pick.title = title;
      pick.addEventListener("click", () => activate(id));
      // Middle click closes, the way it does in an editor.
      pick.addEventListener("auxclick", (clickEvent) => {
        if (clickEvent.button === 1 && closable) close(id);
      });
      item.append(pick);
      if (closable) {
        const shut = el("button", "doc-tab-close", "×");
        shut.type = "button";
        shut.setAttribute("aria-label", `Close ${label}`);
        shut.addEventListener("click", () => close(id));
        item.append(shut);
      }
      strip.append(item);
      if (id === active) item.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    tab("run", "Run", "The selected run: its flow, agent and stages", false);
    for (const doc of docs.values()) tab(doc.id, doc.label, doc.title, true);
    runPane.hidden = active !== "run";
    viewPane.hidden = active === "run";
  }

  /** @param {string} id */
  function activate(id) {
    active = id === "run" || docs.has(id) ? id : "run";
    draw();
    if (active !== "run") options.render(docs.get(active), viewPane);
  }

  /** @param {string} id */
  function close(id) {
    const ids = [...docs.keys()];
    const at = ids.indexOf(id);
    docs.delete(id);
    if (active === id) activate(ids[at + 1] ?? ids[at - 1] ?? "run");
    else draw();
  }

  draw();
  return {
    /** Open a document, or bring its tab forward if it is already open. */
    open(/** @type {any} */ doc) {
      if (!docs.has(doc.id)) {
        if (docs.size >= MAX_DOCS) docs.delete(/** @type {string} */ ([...docs.keys()].find((id) => id !== active)));
        docs.set(doc.id, doc);
      }
      activate(doc.id);
    },
    showRun: () => activate("run"),
    /** Draw the tab on screen again, after the files under it changed. */
    refresh() {
      if (active !== "run") options.render(docs.get(active), viewPane);
    },
    active: () => (active === "run" ? null : docs.get(active)),
  };
}
