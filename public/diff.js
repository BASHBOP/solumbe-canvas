import { colourCode } from "/code-colour.js";
// A unified diff, parsed and drawn. Every line of it is text from a file, so
// every line goes in through textContent.

import { el } from "/dom.js";
import { parseDiff } from "./diff-parse.js";
import { SECRET_FILE_NOTE, isSecretFile, shown } from "./mask-view.js";

export { parseDiff };

const SIGN = { add: "+", del: "−", ctx: "", hunk: "", meta: "", note: "" };

/**
 * @param {string} text
 * @param {string} path
 * @param {((row: DiffRow) => void)|null} onAsk
 */
export function renderDiff(text, path = "", onAsk = null) {
  // Every line is agent or file text: masked and stripped of escape codes first, and a secret file shows no lines.
  const secret = isSecretFile(path);
  const { rows } = parseDiff(secret ? "" : shown(text));
  const box = el("div", "diff");
  if (secret) box.append(el("div", "d-row note secret-note", SECRET_FILE_NOTE));
  box.setAttribute("role", "table");
  box.setAttribute("aria-label", "Changes against HEAD");
  for (const row of rows) {
    const line = el("div", `d-row ${row.type}`);
    line.setAttribute("role", "row");
    if (row.type === "hunk" || row.type === "meta" || row.type === "note") {
      line.append(el("span", "d-wide", row.type === "note" ? `(${row.text})` : row.text));
    } else {
      const sign = el("span", "d-sign", SIGN[row.type]);
      if (row.type !== "ctx") sign.setAttribute("aria-label", row.type === "add" ? "added" : "removed");
      line.append(
        el("span", "d-no", row.oldNo === undefined ? "" : String(row.oldNo)),
        el("span", "d-no", row.newNo === undefined ? "" : String(row.newNo)),
        sign,
        colourCode(el("span", "d-text"), row.text, path),
      );
    }
    if (onAsk && (row.type === "add" || row.type === "del")) {
      const ask = el("button", "diff-ask", "Ask about this change");
      ask.type = "button";
      const location = row.type === "add" ? "added line " + row.newNo : "removed line " + row.oldNo;
      ask.setAttribute("aria-label", "Ask about this change in " + path + ", " + location);
      ask.addEventListener("click", () => onAsk(row));
      line.append(ask);
    }
    box.append(line);
  }
  return box;
}
