// Keep exact completed edits briefly in memory. Only the receipt key goes on the event bus.
import path from "node:path";
import crypto from "node:crypto";

export function createEditReceipts() {
  /** @type {Map<string,{file:string,diff:string}>} */
  const items = new Map();
  /** @param {string} cwd @param {string} name @param {string} diff */
  function save(cwd, name, diff) {
    const file = path.relative(cwd, path.resolve(cwd, name));
    if (!file || file === ".." || file.startsWith("../") || path.isAbsolute(file) || !diff || diff.length > 96000) return null;
    const id = crypto.randomUUID();
    if (items.size >= 128) items.delete(/** @type {string} */ (items.keys().next().value));
    items.set(id, { file, diff });
    return id;
  }
  return {
    /** @param {string} cwd @param {any} result */
    record(cwd, result) {
      if (typeof result?.filePath !== "string" || !Array.isArray(result.structuredPatch)) return null;
      const parts = [];
      let size = 0;
      for (const h of result.structuredPatch) {
        if (!h || ![h.oldStart, h.oldLines, h.newStart, h.newLines].every((n) => Number.isSafeInteger(n) && n >= 0) || !Array.isArray(h.lines)) return null;
        const header = `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`;
        if ((size += header.length + 1) > 96000) return null;
        parts.push(header);
        for (const line of h.lines) {
          if (typeof line !== "string" || !/^[ +\\-]/.test(line) || (size += line.length + 1) > 96000) return null;
          parts.push(line);
        }
      }
      if (!parts.length) return null;
      return save(cwd, result.filePath, parts.join("\n"));
    },
    /** @param {string} cwd @param {any} change */
    recordCodex(cwd, change) {
      if (typeof change?.path !== "string" || typeof change.diff !== "string" || !/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(change.diff)) return null;
      return save(cwd, change.path, change.diff);
    },
    /** @param {string} id */
    get(id) {
      return items.get(id);
    },
  };
}
