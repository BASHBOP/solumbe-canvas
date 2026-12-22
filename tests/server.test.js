import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CLOSE_GRACE_MS, createCanvasServer, earlierRequests } from "../src/server/index.js";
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

test("the IDE workspace and its assets are served", async () => {
  await withServer(async ({ url }) => {
    const page = await fetch(url);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes("<title>Solumbe IDE</title>"));
    assert.ok(html.includes("What are you working on?"));
    assert.match(html, /workspace\.css/);
    assert.doesNotMatch(html, /id="flow"/);

    const diagnostics = await fetch(`${url}/diagnostics`);
    assert.match(await diagnostics.text(), /id="flow"/);

    const styles = await fetch(`${url}/canvas.css`);
    assert.equal(styles.status, 200);
    assert.match(styles.headers.get("content-type") ?? "", /text\/css/);

    for (const asset of ["favicon", "wordmark-light", "wordmark-dark", "icons"]) {
      const svg = await fetch(`${url}/brand-${asset}.svg`);
      assert.equal(svg.status, 200);
      assert.match(svg.headers.get("content-type") ?? "", /^image\/svg\+xml/);
      assert.match(await svg.text(), /^<svg\b/);
    }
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

/** POST one ingest body and return the parsed reply. */
async function ingest(url, body) {
  const response = await fetch(`${url}/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return response.json();
}

test("an MCP host's forwarded call carries its host and tool onto the run", async () => {
  await withServer(async ({ url }) => {
    const stream = collectEvents(url, (events) => events.some((event) => event.stage === "received"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const accepted = await ingest(url, { request: "explain how the auth middleware reads a session", source: "cursor", tool: "context_pack" });
    assert.equal(accepted.ok, true);

    const received = (await stream).find((event) => event.stage === "received");
    assert.equal(received.source, "http:cursor");
    assert.equal(received.data.tool, "context_pack");
  });
});

test("a tool name that is not a tool name is dropped, not echoed", async () => {
  await withServer(async ({ url }) => {
    const stream = collectEvents(url, (events) => events.some((event) => event.stage === "received"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await ingest(url, { request: "explain the session cookie", source: "cursor", tool: "<img src=x onerror=alert(1)>" });
    const received = (await stream).find((event) => event.stage === "received");
    assert.equal(received.data.tool, null);
  });
});

test("one request asked by several tools in one turn is one run", async () => {
  await withServer(async ({ canvas, url }) => {
    const request = "explain how the auth middleware reads a session";
    const first = await ingest(url, { request, source: "cursor", tool: "context_pack" });
    const second = await ingest(url, { request, source: "cursor", tool: "change_impact" });
    const third = await ingest(url, { request: `  ${request}  `, source: "cursor", tool: "model_route" });
    assert.equal(first.duplicate, undefined);
    assert.equal(second.duplicate, true);
    assert.equal(second.id, first.id, "a duplicate points at the run already showing it");
    assert.equal(third.id, first.id, "surrounding whitespace is not a different request");
    assert.equal(canvas.stats.accepted, 1);
    assert.equal(canvas.stats.deduplicated, 2);

    // A person typing into the canvas means to run it again.
    const typed = await ingest(url, { request, source: "canvas" });
    assert.notEqual(typed.id, first.id);
    assert.equal(canvas.stats.accepted, 2);

    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.stats.deduplicated, 2);
  });
});

test("a request repeated after the window is a new run", async () => {
  const canvas = createCanvasServer({ repo, concurrency: 1, dedupeWindowMs: 20 });
  const first = canvas.submit("explain the session cookie", "http:cursor");
  await new Promise((resolve) => setTimeout(resolve, 40));
  const again = canvas.submit("explain the session cookie", "http:cursor");
  assert.notEqual(again.id, first.id);
  assert.equal(again.duplicate, undefined);
  await canvas.close();
});

test("health says whether the router may call a model", async () => {
  await withServer(async ({ url }) => {
    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.online, false, "offline unless the operator passed --online");
  });
  const online = createCanvasServer({ repo, offline: false });
  const { url } = await online.listen({ port: 0 });
  try {
    assert.equal((await (await fetch(`${url}/health`)).json()).online, true);
  } finally {
    await online.close();
  }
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

/** A raw HTTP request, so a test can send the Host and Origin a browser would. */
function rawRequest(port, { method = "GET", path: target, headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: target, headers: { "content-length": Buffer.byteLength(body), ...headers } }, (res) => {
      res.resume();
      // The event stream never ends on its own; the status is all a test needs.
      resolve(res.statusCode);
      res.destroy();
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** The status line an upgrade to /ws gets with the given extra header lines. */
function upgradeStatus(port, extra) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(
        [
          "GET /ws HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}`,
          "Sec-WebSocket-Version: 13",
          ...extra,
          "\r\n",
        ].join("\r\n"),
      );
    });
    socket.once("data", (chunk) => {
      socket.destroy();
      resolve(chunk.toString().split("\r\n")[0]);
    });
    socket.on("error", reject);
  });
}

test("a page on another site cannot post a request, open the socket, or read requests back", async () => {
  await withServer(async ({ canvas, port }) => {
    const evil = { origin: "https://evil.example" };
    const body = JSON.stringify({ request: "add a logout button to the settings page header" });
    // A "simple" content type needs no preflight, so the server itself must refuse it.
    assert.equal(await rawRequest(port, { method: "POST", path: "/ingest", headers: { ...evil, "content-type": "text/plain" }, body }), 403);
    assert.equal(
      await rawRequest(port, { method: "POST", path: "/ingest", headers: { "sec-fetch-site": "cross-site", "content-type": "text/plain" }, body }),
      403,
    );
    assert.equal(canvas.stats.accepted, 0);
    assert.match(await upgradeStatus(port, ["Origin: https://evil.example"]), /403/);

    for (const target of ["/events", "/health", "/log"]) {
      assert.equal(await rawRequest(port, { path: target, headers: evil }), 403, `${target} with a foreign Origin`);
      // DNS rebinding: the page's own origin, but a Host that is not loopback.
      assert.equal(await rawRequest(port, { path: target, headers: { host: `evil.example:${port}` } }), 403, `${target} with a rebound Host`);
    }
    assert.equal(await rawRequest(port, { method: "POST", path: "/ingest", headers: { host: `evil.example:${port}` }, body }), 403);
  });
});

test("local tools and the canvas's own page still reach ingestion and the stream", async () => {
  await withServer(async ({ port }) => {
    const body = JSON.stringify({ request: "add a logout button to the settings page header" });
    // A hook posting with curl sends no Origin and may not say JSON.
    assert.equal(await rawRequest(port, { method: "POST", path: "/ingest", headers: { "content-type": "application/x-www-form-urlencoded" }, body }), 202);
    const own = { origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" };
    assert.equal(await rawRequest(port, { method: "POST", path: "/ingest", headers: { ...own, "content-type": "application/json" }, body }), 202);
    assert.equal(await rawRequest(port, { path: "/health", headers: own }), 200);
    assert.equal(await rawRequest(port, { path: "/events", headers: own }), 200);
    assert.match(await upgradeStatus(port, [`Origin: http://127.0.0.1:${port}`]), /101/);
    assert.match(await upgradeStatus(port, []), /101/);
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

/**
 * Connect to a fresh server, send `bytes`, and never hang up. Returns once the
 * server has read them, or has answered when `answered`, so close() starts from a known state.
 */
async function holdConnection(bytes, answered) {
  const canvas = createCanvasServer({ repo });
  const { port } = await canvas.listen({ port: 0 });
  const accepted = new Promise((resolve) => canvas.server.once("connection", resolve));
  const client = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  client.on("error", () => {});
  let received = "";
  const firstBytes = new Promise((resolve) =>
    client.on("data", (chunk) => {
      received += chunk;
      resolve(undefined);
    }),
  );
  const serverSide = /** @type {net.Socket} */ (await accepted);
  if (bytes) client.write(bytes);
  if (answered) await firstBytes;
  else while (serverSide.bytesRead < bytes.length) await new Promise((resolve) => setTimeout(resolve, 5));
  return { canvas, client, received: () => received };
}

/** Whether close() finishes within `ms`. The client is dropped after, so a failure does not hang the suite. */
async function closesWithin(canvas, client, ms) {
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  const closing = canvas.close().then(() => true);
  const closed = await Promise.race([closing, new Promise((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
  clearTimeout(timer);
  client.destroy();
  await closing;
  return closed;
}

const requestHead = (line, ...headers) => [line, "Host: 127.0.0.1", ...headers, "", ""].join("\r\n");
const upgradeHead = (route) =>
  requestHead(`GET ${route} HTTP/1.1`, "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version: 13");

for (const [state, bytes, answered] of /** @type {[string, string, boolean][]} */ ([
  ["that never sent a request", "", false],
  ["kept alive after a request", requestHead("GET /health HTTP/1.1"), true],
  ["whose request never finishes", requestHead("POST /ingest HTTP/1.1", "Content-Type: application/json", "Content-Length: 50") + "{", false],
  ["whose websocket client never hangs up", upgradeHead("/ws"), true],
  ["refused an upgrade that never hangs up", upgradeHead("/nope"), true],
])) {
  test(`close() is not held open by a connection ${state}`, async () => {
    const { canvas, client } = await holdConnection(bytes, answered);
    assert.equal(await closesWithin(canvas, client, CLOSE_GRACE_MS + 1500), true, "close() was still waiting on the connection");
  });
}

test("close() lets a request in flight finish", async () => {
  const body = JSON.stringify({ request: "" });
  const head = requestHead("POST /ingest HTTP/1.1", "Content-Type: application/json", `Content-Length: ${body.length}`);
  const { canvas, client, received } = await holdConnection(head + body.slice(0, 5), false);
  const closing = closesWithin(canvas, client, CLOSE_GRACE_MS + 1500);
  client.write(body.slice(5));
  assert.equal(await closing, true);
  assert.match(received(), /^HTTP\/1\.1 400 /, "the empty request was answered before the connection was dropped");
});

test("agent launch is off unless the server was started with agents", async () => {
  const canvas = createCanvasServer({ repo });
  const { url } = await canvas.listen({ port: 0 });
  try {
    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.agents.enabled, false);
    const response = await fetch(`${url}/runs/run_abc/launch`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /--agents/);
  } finally {
    await canvas.close();
  }
});

test("a finished run can launch its picked agent; cross-site requests cannot", async () => {
  /** @type {any[]} */
  const launches = [];
  const agentManager = /** @type {any} */ ({
    launch: async (/** @type {any} */ input) => {
      launches.push(input);
      return { ok: true, status: 202, agent: input.agent, branch: `canvas/${input.id}` };
    },
    cancel: () => ({ ok: false, status: 404, error: "no agent is running for this run" }),
    status: () => ({ enabled: true, running: 0, limit: 2, available: { claude: true, codex: true } }),
    stopAll: () => {},
    worktreeRoot: "/tmp/x",
  });
  const canvas = createCanvasServer({ repo, agentManager });
  const { url } = await canvas.listen({ port: 0 });
  try {
    const { id } = canvas.submit("fix the session cookie in auth middleware", "test");
    const events = await collectEvents(url, (seen) => seen.some((event) => event.id === id && event.stage === "result"));
    const route = events.find((event) => event.id === id && event.stage === "route");
    assert.ok(["claude", "codex"].includes(route.data.agent.agent), "the route stage names an agent");
    assert.ok(route.data.agent.why, "and says why");
    // The server records the run after the pipeline resolves, a tick after `result` is published.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const post = (/** @type {string} */ path, /** @type {Record<string, string>} */ headers, body = "{}") =>
      fetch(`${url}${path}`, { method: "POST", headers, body });
    const json = { "content-type": "application/json" };

    assert.equal((await post(`/runs/${id}/launch`, { "content-type": "text/plain" })).status, 415, "a simple (no-preflight) request is refused");
    assert.equal((await post(`/runs/${id}/launch`, { ...json, origin: "http://evil.example" })).status, 403, "another origin is refused");
    assert.equal((await post(`/runs/run_nope/launch`, json)).status, 404);
    assert.equal((await post(`/runs/${id}/launch`, json, JSON.stringify({ agent: "windsurf" }))).status, 400);
    assert.equal(launches.length, 0, "nothing launched for a refused request");

    const ok = await post(`/runs/${id}/launch`, { ...json, origin: url });
    assert.equal(ok.status, 202);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].agent, route.data.agent.agent, "with no agent named, the picked one launches");
    assert.equal(launches[0].request, "fix the session cookie in auth middleware");
    assert.equal(launches[0].picked, route.data.agent.agent);

    await post(`/runs/${id}/launch`, json, JSON.stringify({ agent: "codex" }));
    assert.equal(launches[1].agent, "codex", "the canvas can switch agents");

    assert.equal((await post(`/runs/${id}/cancel`, json)).status, 404);
    assert.equal((await (await fetch(`${url}/health`)).json()).agents.enabled, true);
  } finally {
    await canvas.close();
  }
});

test("auto-launch: the router's pick launches without a click, gated, switchable, and a refusal is published", async () => {
  /** @type {any[]} */
  const launches = [];
  let answer = { ok: true, status: 202 };
  const agentManager = /** @type {any} */ ({
    launch: async (/** @type {any} */ input) => {
      launches.push(input);
      return { ...answer, agent: input.agent };
    },
    cancel: () => ({ ok: false, status: 404 }),
    status: () => ({ enabled: true, running: 0, limit: 2, available: { claude: true, codex: true } }),
    stopAll: () => {},
    worktreeRoot: "/tmp/x",
  });
  const canvas = createCanvasServer({ repo, agentManager, autoLaunch: true });
  const { url } = await canvas.listen({ port: 0 });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const finish = async (/** @type {string} */ request) => {
    const { id } = canvas.submit(request, "test");
    const events = await collectEvents(url, (seen) => seen.some((event) => event.id === id && event.stage === "result"));
    await settle();
    return { id, route: events.find((event) => event.id === id && event.stage === "route") };
  };
  const json = { "content-type": "application/json" };
  try {
    assert.equal((await (await fetch(`${url}/health`)).json()).agents.auto, true);

    const task = await finish("fix the session cookie in auth middleware");
    assert.equal(task.route.data.autoLaunch.launch, true, "the decision travels on the route stage");
    assert.equal(launches.length, 1, "a passing run launches with no click");
    assert.equal(launches[0].agent, task.route.data.agent.agent, "the router's pick is what launches");
    assert.equal(launches[0].auto, true);

    const reply = await finish("yes do it");
    assert.equal(reply.route.data.autoLaunch.launch, false);
    assert.equal(launches.length, 1, "a reply is not launched");

    answer = { ok: false, status: 429, error: "2 agents already running (limit 2)" };
    const { id } = canvas.submit("fix the login redirect in auth middleware", "test");
    const events = await collectEvents(url, (seen) => seen.some((event) => event.id === id && event.stage === "agent"));
    const refused = events.find((event) => event.id === id && event.stage === "agent");
    assert.equal(refused.data.phase, "auto-refused");
    assert.match(refused.data.error, /limit 2/);
    answer = { ok: true, status: 202 };

    assert.equal(
      (await fetch(`${url}/agents/auto`, { method: "POST", headers: { ...json, origin: "http://evil.example" }, body: '{"on":false}' })).status,
      403,
    );
    assert.equal((await fetch(`${url}/agents/auto`, { method: "POST", headers: json, body: '{"on":"no"}' })).status, 400);
    const off = await fetch(`${url}/agents/auto`, { method: "POST", headers: json, body: '{"on":false}' });
    assert.deepEqual(await off.json(), { ok: true, auto: false });
    const before = launches.length;
    await finish("fix the password reset email in auth middleware");
    assert.equal(launches.length, before, "with the switch off, nothing launches on its own");
  } finally {
    await canvas.close();
  }
});

test("auto-launch is never on without agents", async () => {
  const canvas = createCanvasServer({ repo, autoLaunch: true });
  const { url } = await canvas.listen({ port: 0 });
  try {
    assert.equal((await (await fetch(`${url}/health`)).json()).agents.auto, false);
    const flip = await fetch(`${url}/agents/auto`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"on":true}' });
    assert.equal(flip.status, 403);
  } finally {
    await canvas.close();
  }
});

test("evidence: a stored screenshot is served as an image; any other name is refused", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-evidence-"));
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  fs.writeFileSync(path.join(dir, "01-tool.png"), png);
  fs.writeFileSync(path.join(dir, "secret.txt"), "no");
  const agentManager = /** @type {any} */ ({
    launch: async () => ({ ok: false, status: 500 }),
    cancel: () => ({ ok: false, status: 404 }),
    status: () => ({ enabled: true, running: 0, limit: 2, available: {} }),
    stopAll: () => {},
    worktreeRoot: dir,
    evidenceDir: (/** @type {string} */ id) => (id === "run_shots" ? dir : path.join(dir, "missing")),
  });
  const canvas = createCanvasServer({ repo, agentManager });
  const { url } = await canvas.listen({ port: 0 });
  try {
    const ok = await fetch(`${url}/runs/run_shots/evidence/01-tool.png`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "image/png");
    assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
    assert.equal((await fetch(`${url}/runs/run_shots/evidence/02-tool.png`)).status, 404, "not stored");
    assert.equal((await fetch(`${url}/runs/run_other/evidence/01-tool.png`)).status, 404, "another run's directory");
    assert.equal((await fetch(`${url}/runs/run_shots/evidence/secret.txt`)).status, 404, "not an evidence name");
    assert.equal((await fetch(`${url}/runs/run_shots/evidence/..%2F..%2Fetc%2Fpasswd`)).status, 404, "no walking out");
  } finally {
    await canvas.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("earlierRequests: same source, before the run, inside the window, oldest first, capped", () => {
  const log = [
    { id: "r1", request: "too old", source: "s", at: 0 },
    { id: "r2", request: "other session", source: "t", at: 9_000 },
    { id: "r3", request: "one", source: "s", at: 9_100 },
    { id: "r4", request: "two", source: "s", at: 9_200 },
    { id: "r5", request: "three", source: "s", at: 9_300 },
    { id: "r6", request: "Yes, fix formatting", source: "s", at: 9_400 },
    { id: "r7", request: "after", source: "s", at: 9_500 },
  ];
  assert.deepEqual(earlierRequests(log, "r6", { windowMs: 1_000, limit: 2 }), ["two", "three"]);
  assert.deepEqual(earlierRequests(log, "r6", { windowMs: 1_000 }), ["one", "two", "three"]);
  assert.deepEqual(earlierRequests(log, "r1"), []);
  assert.deepEqual(earlierRequests(log, "missing"), []);
});

test("a Claude Code session sent with a prompt travels to the launch; only its id is published; a bad one is dropped", async () => {
  /** @type {any[]} */
  const launches = [];
  const agentManager = /** @type {any} */ ({
    launch: async (/** @type {any} */ input) => {
      launches.push(input);
      return { ok: true, status: 202, agent: input.agent };
    },
    cancel: () => ({ ok: false, status: 404 }),
    status: () => ({ enabled: true, running: 0, limit: 2, available: { claude: true, codex: true } }),
    stopAll: () => {},
    worktreeRoot: "/tmp/x",
  });
  const canvas = createCanvasServer({ repo, agentManager });
  const { url } = await canvas.listen({ port: 0 });
  const id = "0d7c1a52-3b9e-4c1f-8a6d-2f4e5b6c7d8e";
  const transcript = path.join(os.homedir(), ".claude", "projects", "-x", `${id}.jsonl`);
  const ingest = (/** @type {any} */ body) =>
    fetch(`${url}/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((response) => response.json());
  try {
    const good = await ingest({ request: "fix the session cookie in auth middleware", source: "claude-code", session: { id, transcript } });
    const bad = await ingest({ request: "fix the login redirect in auth middleware", source: "claude-code", session: { id, transcript: "/etc/passwd" } });
    const events = await collectEvents(url, (seen) => [good.id, bad.id].every((runId) => seen.some((event) => event.id === runId && event.stage === "result")));
    const received = (/** @type {string} */ runId) => events.find((event) => event.id === runId && event.stage === "received");
    assert.deepEqual(received(good.id).data.session, { id }, "the id is shown; the transcript path stays on the server");
    assert.equal(received(bad.id).data.session, null, "a path outside ~/.claude/projects is not a session");
    await new Promise((resolve) => setTimeout(resolve, 50));

    const launch = (/** @type {string} */ runId) =>
      fetch(`${url}/runs/${runId}/launch`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    await launch(good.id);
    await launch(bad.id);
    assert.deepEqual(launches[0].session, { id, transcript });
    assert.equal(launches[1].session, null);
  } finally {
    await canvas.close();
  }
});

test("analysis key is session scoped and only its source is returned", async () => {
  const server = createCanvasServer({ repo, apiKey: "test-host-key", offline: true });
  try {
    const { url } = await server.listen({ port: 0 });
    const endpoint = url + "/settings/analysis-key",
      headers = { "content-type": "application/json" };
    const save = (key, extra = {}) => fetch(endpoint, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify({ key }) });
    assert.equal((await save("test-only", { origin: "https://example.com" })).status, 403);
    assert.equal((await save("bad key")).status, 400);
    for (const provider of ["claude", "codex"]) {
      const route = endpoint + "?provider=" + provider;
      assert.equal((await (await fetch(route)).json()).source, "cli");
      assert.deepEqual(await (await fetch(route, { method: "POST", headers, body: JSON.stringify({ key: "dummy" }) })).json(), { ok: true, source: "session" });
      assert.equal((await (await fetch(endpoint)).json()).source, "host");
      assert.equal((await (await fetch(route, { method: "DELETE", headers })).json()).source, "cli");
    }
    assert.equal((await fetch(endpoint + "?provider=unrecognized")).status, 400);
    const result = await save("test-session-key");
    assert.deepEqual(await result.json(), { ok: true, source: "session" });
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.deepEqual(await (await fetch(endpoint)).json(), { ok: true, source: "session" });
    assert.equal((await (await fetch(url + "/health")).json()).online, false);
    assert.deepEqual(await (await fetch(endpoint, { method: "DELETE", headers })).json(), { ok: true, source: "host" });
  } finally {
    await server.close();
  }
});

test("agent status is checked once, refreshed on request, counts a session key, and is closed to other sites", async () => {
  let checks = 0;
  const signedOut = { name: "claude", installed: true, signedIn: false, ready: false, hint: "Run `claude auth login`" };
  const canvas = createCanvasServer({
    repo,
    offline: true,
    checkAgents: async () => {
      checks += 1;
      return { checkedAt: checks, agents: [signedOut] };
    },
  });
  try {
    const { url, port } = await canvas.listen({ port: 0 });
    const status = async (query = "") => (await fetch(`${url}/agents/status${query}`)).json();
    const first = await status();
    assert.equal(first.ok, true);
    assert.equal(first.launching, false, "no agent manager, so launching is off");
    assert.equal(first.agents[0].ready, false);
    assert.equal(first.agents[0].sessionKey, false);
    await status();
    assert.equal(checks, 1, "a second read reuses the first check");
    assert.equal((await status("?refresh=1")).checkedAt, 2);
    const headers = { "content-type": "application/json" };
    await fetch(`${url}/settings/analysis-key?provider=claude`, { method: "POST", headers, body: JSON.stringify({ key: "dummy" }) });
    const keyed = await status();
    assert.equal(checks, 2, "a session key is applied without rerunning the CLIs");
    assert.equal(keyed.agents[0].ready, true);
    assert.equal(keyed.agents[0].sessionKey, true);
    assert.equal(keyed.agents[0].hint, null);
    assert.equal(await rawRequest(port, { path: "/agents/status?refresh=1", headers: { host: `127.0.0.1:${port}`, origin: "https://evil.example" } }), 403);
    assert.equal(await rawRequest(port, { path: "/agents/status?refresh=1", headers: { host: `evil.example:${port}` } }), 403);
    assert.equal(checks, 2, "a refused request runs no check");
  } finally {
    await canvas.close();
  }
});

test("harness messages from the prompt hook are not recorded as requests", async () => {
  await withServer(async ({ url }) => {
    const post = async (request) => {
      const body = JSON.stringify({ request, source: "claude-code" });
      return (await fetch(`${url}/ingest`, { method: "POST", headers: { "content-type": "application/json" }, body })).json();
    };
    assert.equal((await post('<agent-message from="a1">done</agent-message>')).ignored, true);
    assert.equal((await post("<task-notification>\n<task-id>a1</task-id>")).ignored, true);
    assert.equal((await post("fix the <agent-message> parser")).accepted, true);
  });
});
