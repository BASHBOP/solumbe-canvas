// The Plain / Code switch: two buttons, one per reading, remembered in localStorage.
// Every element marked `data-reading-switch` gets one, and they all move together.

import { getReading, onReadingChange, setReading } from "/plain-reading.js";

const READINGS = /** @type {const} */ ([
  ["plain", "Plain", "Read the run in plain words, as the agent wrote them"],
  ["code", "Code", "Read the run as code: files, lines, commands"],
]);

export function setupReadingSwitches() {
  /** @type {HTMLButtonElement[]} */
  const buttons = [];
  for (const host of document.querySelectorAll("[data-reading-switch]")) {
    host.setAttribute("role", "group");
    host.setAttribute("aria-label", "Reading");
    const mine = READINGS.map(([value, label, title]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.title = title;
      button.dataset.reading = value;
      button.onclick = () => setReading(value);
      return button;
    });
    host.replaceChildren(...mine);
    // Arrow keys move between the two, as in a toggle group; Tab, Enter and Space work as on any button.
    host.addEventListener("keydown", (/** @type {Event} */ event) => {
      const key = /** @type {KeyboardEvent} */ (event).key;
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
      event.preventDefault();
      const next = key === "ArrowLeft" || key === "Home" ? mine[0] : mine[1];
      setReading(/** @type {"plain" | "code"} */ (next.dataset.reading));
      next.focus();
    });
    buttons.push(...mine);
  }
  const paint = () => {
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.reading === getReading()));
  };
  onReadingChange(paint);
  paint();
}
