import { colourCode } from "/code-colour.js";
// A unified diff, parsed and drawn. Every line of it is text from a file, so
// every line goes in through textContent.

import { el } from "/dom.js";

/**
 * @typedef {{ type: "meta"|"hunk"|"add"|"del"|"ctx"|"note", text: string, oldNo?: number, newNo?: number }} DiffRow
 */

/**
 * @param {string} text
 * @returns {{ rows: DiffRow[], added: number, deleted: number }}
 */
export function parseDiff(text) {
  /** @type {DiffRow[]} */
  const rows = [];
  let oldNo = 0;
  let newNo = 0;
  let added = 0;
  let deleted = 0;
  let inHunk = false;
  const lines = String(text ?? "").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      rows.push({ type: "hunk", text: line });
    } else if (!inHunk) {
      // The file header. Only the lines that say something the path does not are kept.
      if (/^(new file|deleted file|old mode|new mode|similarity|rename|Binary)/.test(line)) rows.push({ type: "meta", text: line });
    } else if (line.startsWith("+")) {
      rows.push({ type: "add", text: line.slice(1), newNo });
      newNo += 1;
      added += 1;
    } else if (line.startsWith("-")) {
      rows.push({ type: "del", text: line.slice(1), oldNo });
      oldNo += 1;
      deleted += 1;
    } else if (line.startsWith("\\")) {
      rows.push({ type: "note", text: line.slice(2) });
    } else if (line.startsWith("diff --git ")) {
      inHunk = false;
    } else {
      rows.push({ type: "ctx", text: line.slice(1), oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    }
  }
  return { rows, added, deleted };
}

const SIGN = { add: "+", del: "−", ctx: "", hunk: "", meta: "", note: "" };

/**
 * @param {string} text
 * @param {string} path
 * @param {((row: DiffRow) => void)|null} onAsk
 */
export function renderDiff(text, path = "", onAsk = null) {
  const { rows } = parseDiff(text);
  const box = el("div", "diff");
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
