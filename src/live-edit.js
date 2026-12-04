// Claude sends tool arguments as fragments of one JSON object. Read only its
// top-level strings, including the decoded prefix of the last incomplete string.
import path from "node:path";
import fs from "node:fs";
import { resolveInside } from "./workspace.js";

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

/** @param {string} cwd */
export function createLiveEdit(cwd) {
  /** @type {Map<number,{id:string, tool:string, raw:string, line?:number|null, anchor?:string, file?:string}>} */
  const blocks = new Map();
  /** @type {{id:string,file:string,line:number,text:string,phase:string}|null} */
  let patch = null;
  return {
    /** @param {any} packet */
    ingest(packet) {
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
            patch = {
              id: packet.item.id,
              file,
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
