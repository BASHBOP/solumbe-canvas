// The page's side of masking. The server masks the normal patterns before an
// event is stored or sent; the page masks again at render time, so anything
// that did not pass a server choke point is covered too, and applies the
// stricter presentation mode, which is a per-viewer choice kept in this window.

import { SECRET_FILE_NOTE, isSecretFile, maskRows, maskSecrets } from "./mask.js";

export { SECRET_FILE_NOTE, isSecretFile };

export const presenting = () => document.documentElement.dataset.presentation === "on";

/** Show or stop showing the stricter masking. Views repaint on `canvas:presentation`. */
export function setPresentation(on) {
  if (on === presenting()) return;
  if (on) document.documentElement.dataset.presentation = "on";
  else delete document.documentElement.dataset.presentation;
  window.dispatchEvent(new window.CustomEvent("canvas:presentation", { detail: on }));
}

/** Text for the screen: masked, stripped of escape codes. null and undefined stay as they are. */
export const shown = (text) => (text === null || text === undefined ? text : maskSecrets(text, { presentation: presenting() }));

/** Rows for the screen, one per line. */
export const shownRows = (rows) => maskRows(rows, { presentation: presenting() });
