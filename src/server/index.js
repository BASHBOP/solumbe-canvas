// The canvas server: static page, SSE fan-out, and two ingestion transports.
//
// Three deliberate constraints, because this listens on a socket and then runs
// code that reads a repository:
//
//   1. It binds 127.0.0.1 by default. A dev observability surface with no
//      authentication has no business on 0.0.0.0, and the flag that changes
//      that says so at the call site.
//   2. An ingested event CANNOT choose the repository. The repo is fixed when
//      the server starts; otherwise any caller reaching the port could walk
//      solumbe across the filesystem and read back what it found.
//   3. Concurrency is bounded. Each run does real work, so an unbounded queue
//      turns one noisy producer into a hung machine.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EventBus } from "../bus.js";
import { runPipeline } from "../pipeline.js";
import { newRunId } from "../schema.js";
import { handleUpgrade } from "./websocket.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../../public");

export const DEFAULT_PORT = 7801;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_CONCURRENCY = 2;

/** @type {Record<string, string>} */
const CONTENT_TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

/**
 * @param {{ bus?: EventBus, repo?: string, host?: string, port?: number, logPath?: string|null, concurrency?: number, offline?: boolean, apiKey?: string }} [options]
 */
export function createCanvasServer(options = {}) {
  const bus = options.bus ?? new EventBus({ logPath: options.logPath ?? null });
  const repo = path.resolve(options.repo ?? ".");
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  /** @type {Set<import('node:http').ServerResponse>} */
  const streams = new Set();
  /** @type {Set<any>} */
  const sockets = new Set();
  /** @type {{ request: string, id: string, source: string }[]} */
  const queue = [];
  let running = 0;
  const stats = { accepted: 0, completed: 0, failed: 0, rejected: 0 };

  bus.subscribe((event) => {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const stream of streams) {
      try {
        stream.write(frame);
      } catch {
        streams.delete(stream);
      }
    }
    for (const socket of sockets) socket.send(JSON.stringify(event));
  });

  function pump() {
    while (running < concurrency && queue.length) {
      const job = /** @type {{ request: string, id: string, source: string }} */ (queue.shift());
      running += 1;
      runPipeline(job.request, { bus, repo, id: job.id, source: job.source, offline: options.offline, apiKey: options.apiKey })
        .then((result) => {
          stats.completed += 1;
          if (!result.ok) stats.failed += 1;
        })
        .catch(() => {
          stats.failed += 1;
        })
        .finally(() => {
          running -= 1;
          pump();
        });
    }
  }

  /**
   * @param {string} request
   * @param {string} source
   * @returns {{ accepted: boolean, id?: string, reason?: string, queued?: number }}
   */
  function submit(request, source) {
    const text = String(request ?? "").trim();
    if (!text) {
      stats.rejected += 1;
      return { accepted: false, reason: "request must be a non-empty string" };
    }
    if (queue.length >= concurrency * 20) {
      stats.rejected += 1;
      return { accepted: false, reason: "queue is full" };
    }
    const id = newRunId();
    queue.push({ request: text, id, source });
    stats.accepted += 1;
    // Deferred by one turn of the loop so the caller's acknowledgement is
    // written BEFORE the run's first stage event reaches the same socket.
    // Pumping inline made a websocket client receive `received` ahead of the
    // ack for the run it had just submitted.
    setImmediate(pump);
    return { accepted: true, id, queued: queue.length };
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) return sendFile(res, path.join(publicDir, "canvas.html"));
    if (req.method === "GET" && /^\/[\w.-]+\.(js|css)$/.test(url.pathname)) return sendFile(res, path.join(publicDir, path.basename(url.pathname)));

    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      // Backfill first so a canvas opened mid-run is not blank, then live.
      for (const event of bus.recent) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.write(`: connected to solumbe canvas, repo ${repo}\n\n`);
      streams.add(res);
      const keepAlive = setInterval(() => {
        try {
          res.write(": keep-alive\n\n");
        } catch {
          clearInterval(keepAlive);
        }
      }, 25_000);
      req.on("close", () => {
        clearInterval(keepAlive);
        streams.delete(res);
      });
      return undefined;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        repo,
        stages: bus.seq,
        buffered: bus.recent.length,
        subscribers: streams.size + sockets.size,
        queue: queue.length,
        running,
        stats,
        dropped: bus.dropped,
        logPath: bus.logPath,
      });
    }

    if (req.method === "GET" && url.pathname === "/log") {
      if (!bus.logPath || !fs.existsSync(bus.logPath)) return sendJson(res, 404, { ok: false, error: "no stage log is being written" });
      res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      return fs.createReadStream(bus.logPath).pipe(res);
    }

    if (req.method === "POST" && url.pathname === "/ingest") {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        // A body this large is not a change request; it is a mistake or an
        // attack, and either way it gets cut off rather than buffered.
        if (size > 64_000) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        /** @type {any} */
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          return sendJson(res, 400, { ok: false, error: "body must be JSON" });
        }
        // `repo` is intentionally ignored if present. See constraint 2.
        const outcome = submit(body.request, body.source ? `http:${String(body.source).slice(0, 32)}` : "http");
        return sendJson(res, outcome.accepted ? 202 : 400, { ok: outcome.accepted, ...outcome, repo });
      });
      return undefined;
    }

    return sendJson(res, 404, { ok: false, error: `no route for ${req.method} ${url.pathname}` });
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname !== "/ws") {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    const connection = handleUpgrade(req, socket, {
      onMessage: (text, conn) => {
        /** @type {any} */
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          conn.send(JSON.stringify({ ok: false, error: "message must be JSON" }));
          return;
        }
        const outcome = submit(body.request, "ws");
        conn.send(JSON.stringify({ ok: outcome.accepted, ...outcome }));
      },
      onClose: () => sockets.delete(connection),
    });
    if (connection) sockets.add(connection);
  });

  return {
    server,
    bus,
    repo,
    submit,
    stats,
    /** @param {{ port?: number, host?: string }} [listenOptions] */
    listen(listenOptions = {}) {
      const port = listenOptions.port ?? options.port ?? DEFAULT_PORT;
      const host = listenOptions.host ?? options.host ?? DEFAULT_HOST;
      return new Promise((resolve, reject) => {
        // Without this, a taken port reaches the user as an unhandled 'error'
        // event and a raw Node stack trace. A port already in use is the most
        // likely way this command fails — very often another canvas — so it
        // gets a sentence that says what to do instead.
        const onError = (/** @type {NodeJS.ErrnoException} */ error) => {
          server.removeListener("error", onError);
          if (error.code === "EADDRINUSE") {
            reject(
              new Error(
                `port ${port} is already in use on ${host}. Something else is listening — possibly another canvas. ` +
                  `Check it with \`curl -s http://${host}:${port}/health\`, or start this one on another port with --port.`,
              ),
            );
            return;
          }
          reject(error);
        };
        server.on("error", onError);
        server.listen(port, host, () => {
          server.removeListener("error", onError);
          const address = /** @type {any} */ (server.address());
          resolve({ port: address.port, host, url: `http://${host}:${address.port}` });
        });
      });
    },
    close() {
      for (const stream of streams) {
        try {
          stream.end();
        } catch {
          // already closed
        }
      }
      streams.clear();
      for (const socket of sockets) socket.close();
      sockets.clear();
      return new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {any} body
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {string} file
 */
function sendFile(res, file) {
  // `file` is always built from a basename matched against a strict pattern, so
  // this cannot be walked outside public/ — but the resolve check is kept so
  // that stays true if the routing above is ever loosened.
  const resolved = path.resolve(file);
  if (!resolved.startsWith(publicDir)) return sendJson(res, 403, { ok: false, error: "forbidden" });
  fs.readFile(resolved, (error, content) => {
    if (error) return sendJson(res, 404, { ok: false, error: `not found: ${path.basename(resolved)}` });
    res.writeHead(200, { "content-type": CONTENT_TYPES[path.extname(resolved)] ?? "application/octet-stream" });
    return res.end(content);
  });
  return undefined;
}
