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

test("Codex scan, read, declared line and patch follow the same worktree", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-edit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "label.js"), "// label\nfunction label(v) {\n  return v.trim();\n}\n");
  const live = createLiveEdit(dir);
  const action = (type, file) =>
    live.ingest({ type: "item.started", item: { id: "cmd", type: "command_execution", cwd: dir, commandActions: [{ type, path: file }] } });
  action("search", null);
  assert.equal(live.snapshot().phase, "scanning");
  action("read", "label.js");
  assert.equal(live.snapshot().phase, "reading");
  assert.equal(live.snapshot().line, null);
  assert.equal(live.snapshot().rows[2], "  return v.trim();");
  fs.symlinkSync(os.tmpdir(), path.join(dir, "outside"));
  action("read", "outside/other.js");
  assert.equal(live.snapshot().file, "label.js");
  live.ingest({ type: "item.completed", item: { type: "agent_message", id: "msg", text: "label.js:3 — Handle missing input." } });
  assert.equal(live.snapshot().phase, "planned");
  assert.equal(live.snapshot().line, 3);
  const item = { id: "edit", type: "file_change", changes: [{ path: "label.js", diff: "@@ -3 +3 @@\n-  return v.trim();\n+  return (v ?? '').trim();" }] };
  live.ingest({ type: "item.started", item });
  assert.equal(live.snapshot().reason, "Handle missing input.");
  live.ingest({ type: "item.completed", item: { ...item, status: "completed" } });
  assert.equal(live.snapshot().phase, "applied");
  assert.equal(live.snapshot().reason, "Handle missing input.");
});

test("Codex keeps both sides of a live edit visible before and after the file changes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "full-edit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sample.js");
  const before = ["start", "old", "middle", "end"];
  const after = ["start", "new", "extra", "middle", "end"];
  fs.writeFileSync(file, before.join("\n") + "\n");
  const live = createLiveEdit(dir);
  const item = { id: "edit", type: "file_change", changes: [{ path: file, diff: "@@ -2 +2,2 @@\n-old\n+new\n+extra" }] };
  live.ingest({ type: "item.started", item });
  assert.deepEqual(live.snapshot().rows, after);
  assert.equal(fs.readFileSync(file, "utf8"), before.join("\n") + "\n");
  fs.writeFileSync(file, after.join("\n") + "\n");
  live.ingest({ type: "item.completed", item: { ...item, status: "completed" } });
  assert.deepEqual(live.snapshot().rows, after);
});
