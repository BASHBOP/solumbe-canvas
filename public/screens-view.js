// The Screens tab: the task's own screenshots, before and after, one screen at a time.
import { el } from "/dom.js";
import { shown } from "/mask-view.js";
import { canMessage, startMessage } from "/steering-store.js";

const source = (/** @type {import("/screens.js").Shot} */ shot) => `/runs/${encodeURIComponent(shot.runId)}/evidence/${encodeURIComponent(shot.name)}`;
const spoken = (/** @type {number} */ at) => `${at}% before, ${100 - at}% after`;
const NOTE = { new: "New", missing: "After only", removed: "Before only", pair: "", single: "" };

/** @param {{ ask: () => void }} deps `ask` starts a message that asks the agent for the missing screenshots */
export function createScreensView({ ask }) {
  const panel = /** @type {HTMLElement} */ (document.getElementById("panel-screens"));
  let taskId = "",
    signature = "",
    current = "",
    mode = "slide",
    actual = false,
    at = 50;
  /** @type {import("/screens.js").Screen[]} */
  let screens = [];

  function button(/** @type {string} */ key, /** @type {string} */ label, /** @type {() => void} */ action, className = "") {
    const node = el("button", className, label);
    node.type = "button";
    node.dataset.k = key;
    node.onclick = action;
    return node;
  }
  function picture(/** @type {import("/screens.js").Shot} */ shot, /** @type {string} */ alt) {
    const image = el("img");
    image.alt = alt;
    image.src = source(shot);
    image.draggable = false;
    return image;
  }
  /** The slider: a range input over both pictures, so it works by drag, tap and keyboard. */
  function comparison(/** @type {any} */ screen, /** @type {string} */ name) {
    const box = el("div", "shot-compare");
    const after = picture(screen.after, `After: ${name}`);
    const before = picture(screen.before, `Before: ${name}`);
    const layer = el("div", "shot-layer");
    layer.append(before);
    // The box takes the taller picture's height, so neither side is cut off or stretched.
    const size = () => {
      const pictures = [before, after].filter((image) => image.naturalWidth);
      if (!pictures.length) return;
      box.style.setProperty("--shot-width", Math.max(...pictures.map((image) => image.naturalWidth)) + "px");
      box.style.aspectRatio = String(1 / Math.max(...pictures.map((image) => image.naturalHeight / image.naturalWidth)));
    };
    before.onload = after.onload = size;
    const range = el("input");
    range.type = "range";
    range.min = "0";
    range.max = "100";
    range.dataset.k = "range";
    range.setAttribute("aria-label", "Compare before and after");
    const move = () => {
      at = Number(range.value);
      box.style.setProperty("--shot-at", at + "%");
      range.setAttribute("aria-valuetext", spoken(at));
    };
    range.value = String(at);
    range.oninput = move;
    const divider = el("div", "shot-divider");
    divider.setAttribute("aria-hidden", "true");
    divider.append(el("span", "shot-grip", "‹ ›"));
    box.append(after, layer, divider, range);
    move();
    return box;
  }
  function figure(/** @type {string} */ caption, /** @type {import("/screens.js").Shot} */ shot, /** @type {string} */ name) {
    const node = el("figure");
    const image = picture(shot, `${caption}: ${name}`);
    image.onload = () => node.style.setProperty("--shot-width", image.naturalWidth + "px");
    node.append(el("figcaption", null, caption), image);
    return node;
  }

  function draw() {
    const focused = panel.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.k : undefined;
    panel.replaceChildren();
    if (!screens.length) {
      const empty = el("div", "evidence-empty");
      empty.append(
        el("h3", null, "No screenshots yet"),
        el("p", null, "This task changes the interface. The agent is asked to capture each affected screen before and after its edits, and they appear here."),
      );
      if (canMessage()) empty.append(button("ask", "Ask the agent for screenshots", ask));
      panel.append(empty);
      return;
    }
    const index = Math.max(
      0,
      screens.findIndex((screen) => screen.key === current),
    );
    const screen = screens[index];
    current = screen.key;
    const name = shown(screen.title) ?? "";
    const pair = screen.kind === "pair";
    const go = (/** @type {number} */ to) => {
      current = screens[to].key;
      at = 50;
      draw();
    };
    const bar = el("div", "shot-bar");
    const modes = el("div", "seg");
    modes.setAttribute("role", "group");
    modes.setAttribute("aria-label", "Compare");
    for (const [value, label] of [
      ["slide", "Slide"],
      ["side", "Side by side"],
    ]) {
      const choice = button(value, label, () => {
        mode = value;
        draw();
      });
      choice.setAttribute("aria-pressed", String(pair && mode === value));
      choice.disabled = !pair;
      modes.append(choice);
    }
    const zoom = button("zoom", "Actual size", () => {
      actual = !actual;
      draw();
    });
    zoom.className = "shot-zoom";
    zoom.setAttribute("aria-pressed", String(actual));
    const nav = el("div", "shot-nav");
    const previous = button("previous", "‹", () => go(index - 1));
    previous.setAttribute("aria-label", "Previous screen");
    previous.disabled = !index;
    const next = button("next", "›", () => go(index + 1));
    next.setAttribute("aria-label", "Next screen");
    next.disabled = index === screens.length - 1;
    const place = el("span", null, `${index + 1} of ${screens.length}`);
    place.setAttribute("aria-live", "polite");
    nav.append(previous, place, next);
    bar.append(modes, zoom, nav);

    const legend = el("div", "shot-legend");
    legend.append(el("strong", null, name));
    if (pair && mode === "slide") legend.append(el("span", null, "Before left, after right"));
    else if (screen.kind === "new") legend.append(el("span", "shot-tag", "New screen"));

    const stage = el("div", actual ? "shot-stage actual" : "shot-stage");
    stage.dataset.k = "stage";
    stage.tabIndex = 0;
    stage.setAttribute("role", "region");
    stage.setAttribute("aria-label", "Screenshot comparison");
    if (pair && mode === "slide") stage.append(comparison(screen, name));
    else if (pair) {
      const both = el("div", "shot-pair");
      both.append(figure("Before", /** @type {any} */ (screen.before), name), figure("After", /** @type {any} */ (screen.after), name));
      stage.append(both);
    } else {
      const only = /** @type {import("/screens.js").Shot} */ (screen.after ?? screen.before);
      stage.append(figure(screen.kind === "single" ? "Screenshot" : screen.after ? "After" : "Before", only, name));
    }
    panel.append(bar, legend);
    if (screen.kind === "missing" || screen.kind === "removed") {
      const missing = el("div", "shot-missing");
      missing.setAttribute("role", "status");
      missing.append(
        el(
          "p",
          null,
          screen.kind === "missing"
            ? "No before screenshot was saved for this screen, so there is nothing to compare it with."
            : "No after screenshot was saved for this screen. It may have been removed, or not captured again.",
        ),
      );
      if (canMessage()) missing.append(button("ask", "Ask the agent to capture it", ask));
      panel.append(missing);
    }
    panel.append(stage);
    if (screens.length > 1) {
      const thumbs = el("div", "shot-thumbs");
      thumbs.setAttribute("role", "group");
      thumbs.setAttribute("aria-label", "Screens");
      for (const [position, entry] of screens.entries()) {
        const thumb = button("thumb" + position, "", () => go(position));
        const label = shown(entry.title) ?? "";
        thumb.setAttribute("aria-current", String(position === index));
        thumb.setAttribute("aria-label", NOTE[entry.kind] ? `${label}, ${NOTE[entry.kind].toLowerCase()}` : label);
        thumb.append(
          picture(/** @type {any} */ (entry.after ?? entry.before), ""),
          el("span", null, NOTE[entry.kind] ? `${label} · ${NOTE[entry.kind]}` : label),
        );
        thumbs.append(thumb);
      }
      panel.append(thumbs);
    }
    const foot = el("div", "shot-foot");
    if (canMessage()) foot.append(button("point", "Point the agent at this screen", () => startMessage({ kind: "screen", name: name.slice(0, 200) })));
    const attempts = [screen.before && `before from attempt ${screen.before.attempt}`, screen.after && `after from attempt ${screen.after.attempt}`];
    const from = pair ? attempts.join(", ") : `attempt ${(screen.after ?? screen.before)?.attempt}`;
    foot.append(el("p", null, `Captured by the agent, not by Solumbe: ${from}.`));
    panel.append(foot);
    if (focused) {
      const again = /** @type {HTMLButtonElement | null} */ (panel.querySelector(`[data-k="${focused}"]`));
      (again && !again.disabled ? again : /** @type {HTMLElement | null} */ (panel.querySelector(`[data-k="thumb${index}"]`)))?.focus({ preventScroll: true });
    }
  }

  return {
    /** @param {string} id @param {import("/screens.js").Screen[]} next */
    update(id, next) {
      if (id !== taskId) {
        taskId = id;
        current = "";
        at = 50;
        mode = "slide";
        actual = false;
      }
      const key = JSON.stringify([id, next, canMessage()]);
      if (key === signature) return;
      signature = key;
      screens = next;
      draw();
    },
    redraw: draw,
  };
}
