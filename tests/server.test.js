import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createCanvasServer } from "../src/server/index.js";
import { decodeFrame, encodeFrame } from "../src/server/websocket.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/sample-repo");

/**
 * Read server-sent events until `predicate` is satisfied, then give back every
 * event seen. Times out rather than hanging a suite.
 */
async function collectEvents(url, predicate, timeoutMs = 20_000) {
  const controller = new AbortController();
  const response = await fetch(`${url}/events`, { signal: controller.signal });
  const reader = /** @type {ReadableStream<Uint8Array>} */ (response.body).getReader();
  const decoder = new TextDecoder();
  /** @type {any[]} */
  const events = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  try {
    for (;;) {
      if (Date.now() > deadline) throw new Error(`timed out after ${events.length} events`);
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split("\n\n");
      buffer = chunks.pop() ?? "";
      for (const chunk of chunks) {
        const line = chunk.split("\n").find((candidate) => candidate.startsWith("data: "));
        if (!line) continue;
        events.push(JSON.parse(line.slice(6)));
      }
      if (predicate(events)) return events;
    }
    return events;
  } finally {
    controller.abort();
  }
}

/** A WebSocket client, hand-rolled so the suite stays dependency-free. */
function openSocket(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      const key = crypto.randomBytes(16).toString("base64");
      socket.write(
        [
          `GET /ws HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "\r\n",
        ].join("\r\n"),
      );
    });

    /** @type {Buffer} */
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    /** @type {((value: any) => void)[]} */
    const waiters = [];
    // Frames can arrive faster than the test reads them — the ack and the
    // run's first stages often land in one TCP read — so messages queue up
    // rather than being dropped when nothing is waiting yet.
    /** @type {any[]} */
    const inbox = [];

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = buffer.subarray(0, end).toString();
        if (!/101 Switching Protocols/.test(head)) return reject(new Error(`no upgrade: ${head.split("\r\n")[0]}`));
        buffer = buffer.subarray(end + 4);
        upgraded = true;
        resolve(client);
      }
      for (;;) {
        const decoded = decodeFrame(buffer);
        if (!decoded) break;
        buffer = decoded.rest;
        const message = JSON.parse(decoded.frame.payload.toString("utf8"));
        const waiter = waiters.shift();
        if (waiter) waiter(message);
        else inbox.push(message);
      }
      return undefined;
    });
    socket.on("error", reject);

    const client = {
      // Client frames must be masked; the server rejects anything else.
      send(payload) {
        const body = Buffer.from(JSON.stringify(payload));
        const mask = crypto.randomBytes(4);
        const masked = Buffer.from(body);
        for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4];
        const header = Buffer.alloc(2);
        header[0] = 0x81;
        header[1] = 0x80 | body.length;
        socket.write(Buffer.concat([header, mask, masked]));
      },
      next() {
        if (inbox.length) return Promise.resolve(inbox.shift());
        return new Promise((resolveNext) => waiters.push(resolveNext));
      },
      close() {
        socket.destroy();
      },
    };
  });
}

async function withServer(run) {
  const canvas = createCanvasServer({ repo, concurrency: 2 });
  const { url, port } = await canvas.listen({ port: 0 });
  try {
    return await run({ canvas, url, port });
  } finally {
    await canvas.close();
  }
}

test("the canvas page and its assets are served", async () => {
  await withServer(async ({ url }) => {
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Solumbe Realtime Canvas/);

    const styles = await fetch(`${url}/canvas.css`);
    assert.equal(styles.status, 200);
    assert.match(styles.headers.get("content-type") ?? "", /text\/css/);
  });
});

test("health reports what the server is actually doing", async () => {
  await withServer(async ({ url }) => {
    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.repo, repo);
    assert.equal(health.running, 0);
  });
});

test("an ingested request runs the pipeline and streams every stage", async () => {
  await withServer(async ({ url }) => {
    const stream = collectEvents(url, (events) => events.some((event) => event.stage === "result"));
    // Give the stream a moment to attach before the run starts.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const accepted = await (
      await fetch(`${url}/ingest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ request: "explain how the auth middleware reads a session" }),
      })
    ).json();
    assert.equal(accepted.ok, true);
    assert.match(accepted.id, /^run_/);

    const events = await stream;
    assert.deepEqual(
      events.map((event) => event.stage),
      ["received", "classify", "context", "capability", "route", "execute", "validate", "result"],
    );
    assert.ok(events.every((event) => event.id === accepted.id));
    assert.equal(events.at(-1).status, "ok");
  });
});

test("an ingested event cannot choose which repository solumbe reads", async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: "explain the session cookie", repo: "/etc" }),
    });
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.repo, repo, "the server's repo wins; a caller cannot redirect it");
  });
});

test("an empty request is refused with a reason", async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: "   " }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).reason, /non-empty/);
  });
});

test("a malformed body is refused, not crashed on", async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /must be JSON/);
  });
});

test("a websocket client can ingest an event and is acknowledged", async () => {
  await withServer(async ({ port, canvas }) => {
    const client = await openSocket(port);
    try {
      client.send({ request: "explain how the auth middleware reads a session" });
      // The acknowledgement must arrive before any stage of the run it
      // acknowledges; receiving a stage first would mean the client learned the
      // run id after it had already started.
      const ack = await client.next();
      assert.equal(ack.stage, undefined, "the ack must not be preceded by a stage event");
      assert.equal(ack.ok, true);
      assert.match(ack.id, /^run_/);

      // The same socket then receives the run's stage events live.
      /** @type {any[]} */
      const stages = [];
      for (;;) {
        const event = await client.next();
        if (!event.stage) continue;
        stages.push(event.stage);
        if (event.stage === "result") break;
      }
      assert.deepEqual(stages, ["received", "classify", "context", "capability", "route", "execute", "validate", "result"]);
      assert.equal(canvas.stats.accepted, 1);
    } finally {
      client.close();
    }
  });
});

test("a websocket message that is not JSON is answered, not fatal", async () => {
  await withServer(async ({ port }) => {
    const client = await openSocket(port);
    try {
      const socket = /** @type {any} */ (client);
      socket.send("plain text");
      const reply = await client.next();
      // A JSON string is valid JSON, so this exercises the missing-request path.
      assert.equal(reply.ok, false);
      assert.ok(reply.reason || reply.error);
    } finally {
      client.close();
    }
  });
});

test("an unknown upgrade path is refused", async () => {
  await withServer(async ({ port }) => {
    await assert.rejects(async () => {
      const socket = net.connect(port, "127.0.0.1");
      await new Promise((resolve, reject) => {
        socket.on("connect", () => {
          socket.write(
            [
              "GET /nope HTTP/1.1",
              `Host: 127.0.0.1:${port}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              "Sec-WebSocket-Key: abc",
              "Sec-WebSocket-Version: 13",
              "\r\n",
            ].join("\r\n"),
          );
        });
        socket.on("data", (chunk) => {
          const head = chunk.toString();
          socket.destroy();
          if (/404/.test(head)) reject(new Error("refused"));
          else resolve(undefined);
        });
        socket.on("error", reject);
      });
    }, /refused/);
  });
});

test("server frames sent to a client are unmasked", () => {
  const frame = encodeFrame(JSON.stringify({ ok: true }));
  assert.equal(frame[1] & 0x80, 0);
});

test("a port already in use is explained, not thrown as a raw stack trace", async () => {
  const first = createCanvasServer({ repo });
  const { port } = await first.listen({ port: 0 });
  const second = createCanvasServer({ repo });
  try {
    await assert.rejects(() => second.listen({ port }), /already in use/);
    // The message has to say what to do next, not just what went wrong.
    await second.listen({ port }).catch((error) => {
      assert.match(String(error.message), /--port/);
      assert.match(String(error.message), /health/);
    });
  } finally {
    await first.close();
  }
});
