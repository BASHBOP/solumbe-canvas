import test from "node:test";
import assert from "node:assert/strict";
import { createEditReceipts } from "../src/edit-receipts.js";
test("recorded edit preserves its file, hunk and indentation; rejects other roots", () => {
  const receipts = createEditReceipts();
  const source = { filePath: "src/file.js", structuredPatch: [{ oldStart: 4, oldLines: 1, newStart: 4, newLines: 2, lines: ["  before();", "+  after();"] }] };
  const key = receipts.record("/project", source);
  assert.ok(key);
  assert.deepEqual(receipts.get(key), { file: "src/file.js", diff: "@@ -4,1 +4,2 @@\n  before();\n+  after();" });
  assert.equal(receipts.record("/project", { ...source, filePath: "../outside.js" }), null);
  assert.equal(receipts.record("/project", { ...source, structuredPatch: [{}] }), null);
});
