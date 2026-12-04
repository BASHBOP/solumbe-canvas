import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLiveEdit } from "../src/live-edit.js";

test("partial tool arguments expose a draft on the real line before a tool result", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-edit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "format.js");
  fs.writeFileSync(file, "// input\nfunction format(v) {\n  return v.trim();\n}\n");
  const stream = createLiveEdit(dir);
  const emit = (event) => stream.ingest({ type: "stream_event", event: { index: 0, ...event } });
  const delta = (partial_json) => emit({ delta: { type: "input_json_delta", partial_json } });
  emit({ type: "content_block_start", content_block: { id: "call", name: "Edit" } });
  delta('{"file_path":"format.js","old_string":"  return v.trim();","new_string":"  if (v');
  assert.deepEqual(stream.snapshot(), { id: "call", file: "format.js", line: 3, text: "  if (v" });
  delta(" == null) return \\");
  assert.equal(stream.snapshot().text, "  if (v == null) return ");
  delta('"\\";\\n  return v.trim();"}');
  assert.equal(stream.snapshot().text, '  if (v == null) return "";\n  return v.trim();');
  assert.ok(!fs.readFileSync(file, "utf8").includes("if (v"));
  stream.ingest({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call", is_error: true }] } });
  assert.equal(stream.snapshot(), null);
});

test("a Codex patch anchors added code and distinguishes proposal from completion", () => {
  const live = createLiveEdit("/workspace");
  const item = {
    type: "file_change",
    id: "edit",
    changes: [{ path: "/workspace/format.js", diff: "@@ -1,3 +1,4 @@\n function f(v) {\n   // may be absent\n+  if (!v) return '';\n   return v.trim();" }],
  };
  live.ingest({ type: "item.started", item });
  assert.deepEqual(live.snapshot(), { id: "edit", file: "format.js", line: 3, text: "  if (!v) return '';", phase: "proposed" });
  live.ingest({ type: "item.completed", item: { ...item, status: "completed" } });
  assert.equal(live.snapshot().phase, "applied");
});
