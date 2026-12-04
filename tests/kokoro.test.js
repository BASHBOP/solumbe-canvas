import assert from "node:assert/strict";
import test from "node:test";
import { synthesizeSpeech } from "../src/kokoro.js";

test("speech validates the selected text and refuses remote services before transmitting", async (t) => {
  const signal = new AbortController().signal;
  for (const text of ["", null, "a".repeat(4001)]) await assert.rejects(synthesizeSpeech(text, signal), { status: 400 });
  t.mock.method(globalThis, "fetch", () => assert.fail("Speech must stay local"));
  const previous = process.env.SOLUMBE_KOKORO_URL;
  try {
    process.env.SOLUMBE_KOKORO_URL = "https://example.com";
    await assert.rejects(synthesizeSpeech("private note", signal), /loopback/);
  } finally {
    if (previous === undefined) delete process.env.SOLUMBE_KOKORO_URL;
    else process.env.SOLUMBE_KOKORO_URL = previous;
  }
});
