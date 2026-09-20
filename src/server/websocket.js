// A minimal RFC 6455 server, in the standard library.
//
// The package has no dependencies, and a WebSocket is the transport the plan
// names first, so it is implemented here rather than pulled in. The scope is
// deliberately small and stated rather than implied: text and binary frames,
// continuation frames, ping/pong, close. No extensions, no compression, no
// fragmented-control-frame handling, because a control frame may not be
// fragmented in the first place.
//
// Frames arrive split across TCP reads, so everything is driven off one growing
// buffer that is only consumed when a whole frame is present.

import crypto from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** A frame larger than this is refused rather than buffered. */
export const MAX_FRAME_BYTES = 1_000_000;

export const OPCODES = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };

/**
 * @param {string} key the client's Sec-WebSocket-Key header
 * @returns {string} the Sec-WebSocket-Accept value
 */
export function acceptKey(key) {
  return crypto
    .createHash("sha1")
    .update(`${key}${GUID}`)
    .digest("base64");
}

/**
 * Build a server->client frame. Server frames are never masked.
 * @param {string|Buffer} payload
 * @param {number} [opcode]
 * @returns {Buffer}
 */
export function encodeFrame(payload, opcode = OPCODES.text) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const length = body.length;
  /** @type {Buffer} */
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, body]);
}

/**
 * Pull one complete frame off the front of a buffer.
 * @param {Buffer} buffer
 * @returns {{ frame: { fin: boolean, opcode: number, payload: Buffer }, rest: Buffer } | null}
 */
export function decodeFrame(buffer) {
  if (buffer.length < 2) return null;
  const fin = (buffer[0] & 0x80) !== 0;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < offset + 2) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return null;
    const big = buffer.readBigUInt64BE(offset);
    if (big > BigInt(MAX_FRAME_BYTES)) throw new Error(`frame of ${big} bytes exceeds the ${MAX_FRAME_BYTES} byte limit`);
    length = Number(big);
    offset += 8;
  }
  if (length > MAX_FRAME_BYTES) throw new Error(`frame of ${length} bytes exceeds the ${MAX_FRAME_BYTES} byte limit`);

  /** @type {Buffer|null} */
  let mask = null;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    mask = buffer.subarray(offset, offset + 4);
    offset += 4;
  }

  if (buffer.length < offset + length) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (mask) {
    for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4];
  }

  return { frame: { fin, opcode, payload }, rest: buffer.subarray(offset + length) };
}

/**
 * Attach a WebSocket connection to an upgraded socket.
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:stream').Duplex} socket
 * @param {{ onMessage?: (text: string, connection: any) => void, onClose?: () => void }} handlers
 */
export function handleUpgrade(request, socket, handlers = {}) {
  const key = request.headers["sec-websocket-key"];
  if (typeof key !== "string") {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return null;
  }

  socket.write(
    ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${acceptKey(key)}`, "\r\n"].join("\r\n"),
  );

  const connection = {
    socket,
    open: true,
    /** @param {string|Buffer} payload */
    send(payload) {
      if (!connection.open) return false;
      try {
        socket.write(encodeFrame(payload));
        return true;
      } catch {
        connection.open = false;
        return false;
      }
    },
    close(code = 1000) {
      if (!connection.open) return;
      connection.open = false;
      try {
        const body = Buffer.alloc(2);
        body.writeUInt16BE(code, 0);
        socket.write(encodeFrame(body, OPCODES.close));
        socket.end();
      } catch {
        // already gone
      }
    },
  };

  /** @type {Buffer<ArrayBufferLike>} */
  let buffer = Buffer.alloc(0);
  /** @type {Buffer[]} */
  let fragments = [];
  let fragmentOpcode = 0;

  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    try {
      for (;;) {
        const decoded = decodeFrame(buffer);
        if (!decoded) break;
        buffer = decoded.rest;
        const { fin, opcode, payload } = decoded.frame;

        if (opcode === OPCODES.close) {
          connection.open = false;
          socket.end();
          handlers.onClose?.();
          return;
        }
        if (opcode === OPCODES.ping) {
          socket.write(encodeFrame(payload, OPCODES.pong));
          continue;
        }
        if (opcode === OPCODES.pong) continue;

        if (opcode === OPCODES.continuation) {
          fragments.push(payload);
        } else {
          fragments = [payload];
          fragmentOpcode = opcode;
        }

        if (!fin) continue;
        const message = Buffer.concat(fragments);
        fragments = [];
        if (fragmentOpcode === OPCODES.text) handlers.onMessage?.(message.toString("utf8"), connection);
      }
    } catch (error) {
      // A malformed or oversized frame ends the connection rather than the
      // server: a bad client must not be able to take the canvas down.
      connection.open = false;
      try {
        socket.destroy();
      } catch {
        // already destroyed
      }
      handlers.onClose?.();
      void error;
    }
  });

  socket.on("error", () => {
    connection.open = false;
    handlers.onClose?.();
  });
  socket.on("close", () => {
    connection.open = false;
    handlers.onClose?.();
  });

  return connection;
}
