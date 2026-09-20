import assert from "node:assert/strict";
import test from "node:test";

import { acceptKey, decodeFrame, encodeFrame, MAX_FRAME_BYTES, OPCODES } from "../src/server/websocket.js";

/** Mask a payload the way a browser client must. */
function clientFrame(text, opcode = OPCODES.text) {
  const body = Buffer.from(text, "utf8");
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const masked = Buffer.from(body);
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4];

  /** @type {Buffer} */
  let header;
  if (body.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | body.length;
  } else {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(body.length, 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, mask, masked]);
}

test("the handshake matches the RFC 6455 worked example", () => {
  assert.equal(acceptKey("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
});

test("a masked client frame decodes back to its text", () => {
  const decoded = decodeFrame(clientFrame('{"request":"fix the login redirect"}'));
  assert.ok(decoded);
  assert.equal(decoded.frame.payload.toString("utf8"), '{"request":"fix the login redirect"}');
  assert.equal(decoded.frame.fin, true);
  assert.equal(decoded.frame.opcode, OPCODES.text);
  assert.equal(decoded.rest.length, 0);
});

test("a frame needing the 16-bit length field round-trips", () => {
  const text = "x".repeat(5000);
  const decoded = decodeFrame(clientFrame(text));
  assert.equal(decoded?.frame.payload.toString("utf8"), text);
});

test("a partial frame decodes to null rather than garbage", () => {
  const whole = clientFrame("hello");
  for (let cut = 1; cut < whole.length; cut += 1) {
    assert.equal(decodeFrame(whole.subarray(0, cut)), null, `${cut} bytes should be incomplete`);
  }
  assert.ok(decodeFrame(whole));
});

test("two frames in one read are consumed one at a time", () => {
  const buffer = Buffer.concat([clientFrame("one"), clientFrame("two")]);
  const first = decodeFrame(buffer);
  assert.equal(first?.frame.payload.toString(), "one");
  const second = decodeFrame(first.rest);
  assert.equal(second?.frame.payload.toString(), "two");
  assert.equal(second?.rest.length, 0);
});

test("server frames are unmasked and carry FIN", () => {
  const frame = encodeFrame("pong me");
  assert.equal(frame[0], 0x80 | OPCODES.text);
  assert.equal(frame[1] & 0x80, 0, "server frames must not set the mask bit");
  assert.equal(frame.subarray(2).toString("utf8"), "pong me");
});

test("an oversized declared length is refused instead of buffered", () => {
  const header = Buffer.alloc(10);
  header[0] = 0x80 | OPCODES.text;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(MAX_FRAME_BYTES + 1), 2);
  assert.throws(() => decodeFrame(Buffer.concat([header, Buffer.alloc(8)])), /exceeds the/);
});
