// Claude sends tool arguments as fragments of one JSON object. Read only its
// top-level strings, including the decoded prefix of the last incomplete string.
import path from "node:path";
import fs from "node:fs";
import { resolveInside, isBinary, MAX_TEXT_BYTES } from "./workspace.js";

/** @param {string} source */
function fields(source) {
  const token = /\s*[{,]\s*("(?:[^"\\]|\\.)*")\s*:\s*/gy;
  const strings = new Map();
  for (;;) {
    const key = token.exec(source);
    if (!key) break;
    const offset = token.lastIndex;
    const value = /^"((?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)(")?/.exec(source.slice(offset));
    if (!value) {
      const scalar = /^(true|false|null)/.exec(source.slice(offset));
      if (!scalar) break;
      token.lastIndex += scalar[0].length;
      continue;
    }
    strings.set(JSON.parse(key[1]), { text: JSON.parse('"' + value[1] + '"'), complete: Boolean(value[2]) });
    if (!value[2]) break;
    token.lastIndex += value[0].length;
  }
  return strings;
}

/** @param {string} cwd @param {string} file @param {number|null} line */
function preview(cwd, file, line) {
  try {
    const { full, rel } = resolveInside(cwd, file);
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size > MAX_TEXT_BYTES) return null;
    const bytes = fs.readFileSync(full);
    if (isBinary(bytes)) return null;
    const rows = bytes.toString("utf8").split(/\r?\n/);
    if (line !== null && (!Number.isSafeInteger(line) || line < 1 || line > rows.length)) return null;
    if (rows.length > 1 && rows.at(-1) === "") rows.pop();
    return { file: rel, first: 1, line, rows };
  } catch {
    return null;
  }
}

// Project a verified unified diff onto the current file. The tool may have
// written it already when the first packet reaches us.
/** @param {string[]} rows @param {string} diff @param {boolean} applied */
function projectedRows(rows, diff, applied) {
  const hunks = [];
  for (const row of diff.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (header) {
      hunks.push({
        oldStart: Number(header[1]) - (header[2] === "0" ? 0 : 1),
        newStart: Number(header[3]) - (header[4] === "0" ? 0 : 1),
        oldCount: Number(header[2] ?? 1),
        newCount: Number(header[4] ?? 1),
        oldRows: /** @type {string[]} */ ([]),
        newRows: /** @type {string[]} */ ([]),
      });
      continue;
    }
    const h = hunks.at(-1);
    if (!h) continue;
    if (row.startsWith(" ") || row.startsWith("-")) h.oldRows.push(row.slice(1));
    if (row.startsWith(" ") || row.startsWith("+")) h.newRows.push(row.slice(1));
  }
  if (!hunks.length || hunks.some((h) => h.oldRows.length !== h.oldCount || h.newRows.length !== h.newCount)) return null;
  const isAfter = hunks.every((h) => h.newStart >= 0 && h.newStart + h.newCount <= rows.length && h.newRows.every((v, i) => v === rows[h.newStart + i]));
  if (applied) return isAfter ? rows : null;
  if (isAfter && hunks.every((h) => h.newCount > 0)) return rows;
  const result = [];
  let offset = 0;
  for (const h of hunks) {
    if (h.oldStart < offset || h.oldStart + h.oldCount > rows.length || !h.oldRows.every((v, i) => v === rows[h.oldStart + i])) return null;
    for (let i = offset; i < h.oldStart; i++) result.push(rows[i]);
    for (const value of h.newRows) result.push(value);
    offset = h.oldStart + h.oldCount;
  }
  return result.concat(rows.slice(offset));
}

/** @param {string} cwd */
export function createLiveEdit(cwd) {
  /** @type {Map<number,{id:string, tool:string, raw:string, line?:number|null, anchor?:string, file?:string}>} */
  const blocks = new Map();
  /** @type {{id:string,file:string,line:number,text:string,phase:string,reason?:string,rows?:string[]}|null} */
  let patch = null;
  /** @type {{phase:string, id:string, file?:string, first?:number, line?:number|null, rows?:string[], reason?:string}|null} */
  let navigation = null;
  /** @type {{file:string,line:number,reason:string}|null} */
  let planned = null;
  return {
    /** @param {any} packet */
    ingest(packet) {
      const item = packet.item;
      if (item?.type === "command_execution" && packet.type === "item.started") {
        for (const action of item.commandActions ?? []) {
          if (["search", "listFiles"].includes(action.type)) navigation = { phase: "scanning", id: item.id };
          if (action.type === "read" && typeof action.path === "string") {
            const relative = path.relative(cwd, path.resolve(item.cwd ?? cwd, action.path));
            const range = /^sed\s+-n\s+['"]?(\d+)(?:,\d+)?p['"]?\s/.exec(action.command ?? "");
            const source = preview(cwd, relative, range ? Number(range[1]) : null);
            if (source) navigation = { phase: "reading", id: item.id, ...source };
          }
        }
        return;
      }
      if (item?.type === "agent_message" && packet.type === "item.completed") {
        for (const message of String(item.text ?? "").split("\n")) {
          const declaration = /^(.{1,512}):(\d+) — (.+)$/.exec(message.trim());
          if (!declaration) continue;
          const source = preview(cwd, declaration[1], Number(declaration[2]));
          if (source) {
            planned = { file: source.file, line: Number(declaration[2]), reason: declaration[3].slice(0, 2000) };
            navigation = { phase: "planned", id: item.id, ...source, reason: declaration[3].slice(0, 2000) };
            break;
          }
        }
        return;
      }
      if (packet.item?.type === "file_change") {
        for (const change of packet.item.changes ?? []) {
          if (typeof change.diff !== "string" || change.diff.length > 96000 || typeof change.path !== "string") continue;
          const file = path.relative(cwd, path.resolve(cwd, change.path));
          if (!file || file.startsWith("../") || file === ".." || path.isAbsolute(file)) continue;
          // Anchor only a contiguous addition with a real unified-diff line number.
          let next = 0,
            first = 0;
          const added = [];
          for (const row of change.diff.split("\n")) {
            const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
            if (header) {
              if (added.length) break;
              next = Number(header[1]);
            } else if (next && row.startsWith("+")) {
              if (!added.length) first = next;
              added.push(row.slice(1));
              next++;
            } else if (next && row.startsWith(" ")) {
              if (added.length) break;
              next++;
            }
          }
          if (added.length) {
            const reason =
              planned?.file === file && planned.line === first
                ? planned.reason
                : patch && patch.id === packet.item.id && patch.file === file && patch.line === first
                  ? patch.reason
                  : undefined;
            const applied = packet.type === "item.completed" && packet.item.status === "completed";
            const source = preview(cwd, file, null);
            const rows = source ? projectedRows(source.rows, change.diff, applied) : null;
            planned = null;
            navigation = null;
            patch = {
              id: packet.item.id,
              file,
              ...(reason && { reason }),
              ...(rows && { rows }),
              line: first,
              text: added.join("\n"),
              phase: packet.type === "item.completed" ? (packet.item.status === "completed" ? "applied" : "unconfirmed") : "proposed",
            };
            break;
          }
        }
        return;
      }
      if (packet.parent_tool_use_id) return;
      if (packet.type === "user") {
        for (const result of Array.isArray(packet.message?.content) ? packet.message.content : [])
          for (const [index, block] of blocks) if (result.tool_use_id === block.id) blocks.delete(index);
      }
      const e = packet.event;
      if (packet.type !== "stream_event" || !e) return;
      if (e.type === "message_start") blocks.clear();
      if (e.type === "content_block_start" && ["Edit", "Write"].includes(e.content_block?.name))
        blocks.set(e.index, { id: e.content_block.id, tool: e.content_block.name, raw: "" });
      const b = blocks.get(e.index);
      if (b && e.delta?.type === "input_json_delta" && typeof e.delta.partial_json === "string") {
        b.raw += e.delta.partial_json;
        if (b.raw.length > 96000) blocks.delete(e.index);
      }
    },
    snapshot() {
      if (navigation) return navigation;
      if (patch) return patch;
      for (const b of [...blocks.values()].reverse()) {
        try {
          const args = fields(b.raw);
          const file = args.get("file_path");
          if (!file?.complete) continue;
          const rel = path.relative(cwd, path.resolve(cwd, file.text));
          const { full } = resolveInside(cwd, rel);
          const anchor = args.get("old_string");
          if (b.tool === "Edit" && anchor?.complete && b.anchor !== anchor.text) {
            b.anchor = anchor.text;
            b.line = null;
            const stat = fs.statSync(full);
            if (stat.isFile() && stat.size <= 1024 * 1024 && anchor.text) {
              const before = fs.readFileSync(full, "utf8");
              const pos = before.indexOf(anchor.text);
              if (pos >= 0 && pos === before.lastIndexOf(anchor.text)) b.line = before.slice(0, pos).split("\n").length;
            }
          }
          const value = args.get(b.tool === "Write" ? "content" : "new_string");
          return { id: b.id, file: rel, line: b.tool === "Write" ? 1 : (b.line ?? null), text: value?.text ?? "" };
        } catch {
          continue;
        }
      }
      return null;
    },
  };
}
