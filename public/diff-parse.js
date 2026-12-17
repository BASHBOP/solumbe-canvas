// The pure half of the diff view: a unified diff to typed rows. No DOM.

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
