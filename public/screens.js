// Which screenshots a task has, and which of them show the same screen before and after the change.
//
// The agent takes the screenshots. It is asked to save them as evidence/before/<screen>.png, evidence/after/<screen>.png and
// evidence/new/<screen>.png, so the same name on both sides is the same screen. Nothing is guessed: an "after" with no "before"
// is reported as missing its before, and an image saved anywhere else is shown on its own.

/** Same test as src/tasks/suggest.js: a file that changes what a user sees. */
export const UI_FILE = /(^|\/)(public|app|pages|components|ui|views)\/|\.(css|scss|html|vue|svelte|tsx|jsx)$/;
const SIDE = /(?:^|\/)evidence\/(before|after|new)\/(.+)\.(?:png|jpe?g|gif|webp)$/i;

// Agents also name the two sides by suffix: evidence/home-before.png and evidence/home-after.png.
const SUFFIX = /(?:^|\/)(evidence\/.+)[-_](before|after)\.(?:png|jpe?g|gif|webp)$/i;

/** @param {string | undefined} file */
export const isEvidencePath = (file) => /(?:^|\/)evidence\/.+\.(?:png|jpe?g|gif|webp)$/i.test(file ?? "");

/** "vendor-grid_phone" reads as "Vendor grid phone". @param {string} key */
function title(key) {
  const words = key.replace(/[-_/]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
}

/**
 * @typedef {{ runId: string, attempt: number, name: string, path?: string }} Shot
 * @typedef {{ key: string, title: string, kind: "pair" | "missing" | "removed" | "new" | "single", before?: Shot, after?: Shot }} Screen
 */

/**
 * Screens of a task, in the order they were first captured. A later attempt's screenshot replaces an earlier one of the same
 * screen and side, so "before" stays from the first attempt that took it unless it was taken again.
 * @param {{ id: string, purpose?: string, outcome?: any }[]} runs
 * @param {{ id: string, data?: any }[]} [events] recorded stages: a run that is still going has its screenshots only here
 * @returns {Screen[]}
 */
export function taskScreens(runs, events = []) {
  /** @type {Map<string, Screen>} */
  const found = new Map();
  const attempts = runs.filter((run) => run.purpose === "execution");
  for (const [index, run] of attempts.entries()) {
    /** @type {Map<string, any>} */
    const shots = new Map();
    for (const event of events) if (event.id === run.id) for (const shot of event.data?.step?.evidence ?? []) shots.set(shot.name, shot);
    for (const shot of run.outcome?.evidence ?? []) shots.set(shot.name, shot);
    for (const shot of shots.values()) {
      const [, side, key] = SIDE.exec(shot.path ?? "") ?? [];
      const saved = { runId: run.id, attempt: index + 1, name: shot.name, ...(shot.path ? { path: shot.path } : {}) };
      const suffixed = side ? null : SUFFIX.exec(shot.path ?? "");
      if (suffixed) {
        const [, stem, which] = suffixed;
        const id = `suffix:${stem.toLowerCase()}`;
        const screen = found.get(id) ?? { key: id, title: title(stem.slice("evidence/".length)), kind: /** @type {const} */ ("single") };
        screen[which.toLowerCase() === "before" ? "before" : "after"] = saved;
        found.set(id, screen);
        continue;
      }
      if (!side) {
        const label = shot.path?.split("/").pop() ?? `Screenshot ${shot.name.slice(0, 2)}`;
        const id = `file:${shot.path ?? run.id + shot.name}`;
        found.set(id, { key: id, title: label, kind: "single", after: saved });
        continue;
      }
      const id = key.toLowerCase();
      const screen = found.get(id) ?? { key: id, title: title(key), kind: /** @type {const} */ ("missing") };
      if (side.toLowerCase() === "before") screen.before = saved;
      else screen.after = saved;
      if (side.toLowerCase() === "new") screen.kind = "new";
      found.set(id, screen);
    }
  }
  const screens = [...found.values()];
  for (const screen of screens) {
    // A suffix alone is not a side: without its partner the image stays on its own, under its file name.
    if (screen.key.startsWith("suffix:")) {
      if (screen.before && screen.after) screen.kind = "pair";
      else screen.title = (screen.before ?? screen.after)?.path?.split("/").pop() ?? screen.title;
      continue;
    }
    if (screen.kind === "single") continue;
    if (screen.before && screen.after) screen.kind = "pair";
    else if (screen.before) screen.kind = "removed";
  }
  // Compared screens first; images that belong to no pair last.
  const order = { pair: 0, new: 1, missing: 1, removed: 1, single: 2 };
  return screens.sort((a, b) => order[a.kind] - order[b.kind]);
}

/** Did this task change something a user sees? @param {string[]} files */
export const changesInterface = (files) => files.some((file) => !isEvidencePath(file) && UI_FILE.test(file));
