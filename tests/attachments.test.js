import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { byteLimit, fileFormat, handoffMode } from "../public/attachment-formats.js";
import { validateAttachments } from "../src/tasks/attachments.js";

function upload(name, bytes) {
  return { name, type: fileFormat(name)?.type, data: bytes.toString("base64") };
}
const sample = (name) => upload(name, fs.readFileSync(new URL("../fixtures/instruction-files/" + name, import.meta.url)));
test("local readers preserve originals, page and sheet labels and omit formula execution", () => {
  const files = ["gallery.png", "brief.pdf", "notes.docx", "inventory.xlsx"].map(sample);
  const saved = validateAttachments(files);
  assert.deepEqual(
    saved.map((f) => f.data),
    files.map((f) => f.data),
  );
  assert.match(saved[1].text, /Page 1\nPortrait\n\nPage 2\nLandscape/);
  assert.match(saved[2].text, /Vendor notes/);
  assert.match(saved[3].text, /Sheet: Portrait[\s\S]*Sheet: Landscape[\s\S]*B1=\[formula omitted\]/);
  assert.equal(handoffMode(saved[0], "claude"), "original");
  assert.equal(handoffMode(saved[0], "unknown"), "unavailable");
  const [scan] = validateAttachments([sample("scan.pdf")]);
  assert.equal(scan.text, "");
  assert.match(scan.note, /possibly scanned/);
});
test("text registry validates UTF-8, JSON, actual sizes and document contents", () => {
  for (const name of ["Dockerfile", "Cargo.lock", "demo.zig", "demo.md", "demo.csv", "demo.c", "demo.ts", "demo.txt", "demo.json"]) {
    const input = name.endsWith("json") ? '{"example":true}' : "local reference";
    assert.equal(validateAttachments([upload(name, Buffer.from(input))])[0].text, input);
  }
  for (const [name, content, message] of [
    ["bad.json", "{", /corrupt/],
    ["unknown.blob", Buffer.from([255, 0, 1]), /Unsupported binary/],
    ["binary.txt", "\0\x01", /Expected UTF/],
    ["archive.zip", "PK", /Unsupported/],
    ["truncated.pdf", "%PDF-1.7", /Incomplete PDF/],
    ["invalid.docx", "junk", /corrupt/],
    ["invalid.xlsx", "junk", /corrupt/],
    ["large.txt", Buffer.alloc(byteLimit + 1), /oversized|limit/],
    ["renamed.xlsx", Buffer.from(sample("notes.docx").data, "base64"), /corrupt/],
  ])
    assert.throws(() => validateAttachments([upload(name, Buffer.from(content))]), message);
});
