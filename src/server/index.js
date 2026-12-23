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
//
// Every route that takes a request in or sends one out (`/ingest`, `/ws`,
// `/events`, `/log`, `/health`) refuses a browser page on another site and a
// non-loopback Host. A request can describe unreleased work, and with
// auto-launch on an ingested request can start an agent, so a page the person
// happens to have open must not be able to send one or read them back. Local
// tools (curl, the prompt hook, solumbe's canvas tap) send no Origin and pass.
//
// With `agents` on, the canvas can also LAUNCH a coding agent for a finished
// run. That endpoint edits files (in a worktree of its own), so it refuses
// anything a browser on another origin could send: it wants a JSON body, a
// loopback Host header, and either no Origin or this server's own.
//
// With `autoLaunch` also on, a finished run launches the agent the router
// picked without a click, when the run passes autoLaunchDecision's gates (an
// edit request, not a reply or a question, with files ranked). The switch can
// be flipped at runtime from the Agent panel; it is off unless asked for.

import { workspaceSiblings } from "../workspace-projects.js";
import { synthesizeSpeech } from "../kokoro.js";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkAgents } from "../agent-status.js";
import { AGENT_NAMES, EVIDENCE_TYPES, claudeSession, createAgentManager } from "../agents.js";
import { createRepositoryChecks } from "../checks/service.js";
import { EventBus } from "../bus.js";
import { runPipeline } from "../pipeline.js";
import { newRunId, stageEvent } from "../schema.js";
import { createTestWatcher } from "../tasks/test-watcher.js";
import { createTaskService } from "../tasks/service.js";
import { suggestForRequest } from "../tasks/suggest.js";
import { ATTACHMENT_BODY_LIMIT } from "../tasks/attachments.js";
import { explainExcerpt } from "../repository-map.js";
import { WorkspaceError, createWorkspace } from "../workspace.js";
import { SECRET_FILE_NOTE, isSecretFile, maskDeep, maskSecrets, maskSnapshot } from "../../public/mask.js";
import { handleUpgrade } from "./websocket.js";

const HARNESS_MESSAGE =
  /^(<(agent-message|task-notification|system-reminder|ci-monitor-event|side-sessions-event)[\s>]|Another Claude session sent a message:)/;

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, "../../public");
/** This package's version, from the one place it is written. */
export const VERSION = String(JSON.parse(fs.readFileSync(path.resolve(here, "../../package.json"), "utf8")).version);

export const DEFAULT_PORT = 7801;
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_CONCURRENCY = 2;
/**
 * An agent in an MCP host usually asks several solumbe tools about one request
 * in the same turn (context, impact, route), and each forwards it. Within this
 * window an identical request is folded into the run already showing it, so
 * the canvas draws one run per request rather than one per tool call.
 */
export const DEDUPE_WINDOW_MS = 60_000;
/** Agent runs publish one event per step, so the backfill buffer is larger than the bus default. */
export const SERVER_BUFFER = 2000;
/** Finished runs remembered for launching an agent. Older ones can still be read in the log, not launched. */
export const LAUNCHABLE_RUNS = 200;
/** Requests remembered so a launch can carry the ones sent just before it. */
export const REQUEST_LOG = 50;
/** How many earlier requests a launch carries, and how old one may be. */
export const EARLIER_REQUESTS = 3;
export const EARLIER_WINDOW_MS = 30 * 60_000;
/**
 * How long close() lets open connections finish before it drops them. Shorter
 * than the CLI's 3 s forced exit, so the task store still closes cleanly.
 */
export const CLOSE_GRACE_MS = 1000;

/**
 * The requests the same source sent just before run `id`, oldest first. The
 * canvas sees single prompts, so a reply like "Yes, fix formatting" means
 * nothing to an agent without them.
 * @param {{ id: string, request: string, source: string, at: number }[]} log oldest first
 * @param {string} id
 * @param {{ limit?: number, windowMs?: number }} [options]
 * @returns {string[]}
 */
export function earlierRequests(log, id, options = {}) {
  const index = log.findIndex((entry) => entry.id === id);
  if (index < 0) return [];
  const { source, at } = log[index];
  const windowMs = options.windowMs ?? EARLIER_WINDOW_MS;
  return log
    .slice(0, index)
    .filter((entry) => entry.source === source && at - entry.at <= windowMs)
    .slice(-(options.limit ?? EARLIER_REQUESTS))
    .map((entry) => entry.request);
}

/** @type {Record<string, string>} */
const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

/**
 * @param {{ app?: boolean, bus?: EventBus, repo?: string, dataDir?: string|null, host?: string, port?: number, logPath?: string|null, concurrency?: number, offline?: boolean, apiKey?: string, dedupeWindowMs?: number, agents?: boolean, autoLaunch?: boolean, agentManager?: ReturnType<typeof createAgentManager>, checkAgents?: () => Promise<{ checkedAt: number, agents: any[] }> }} [options]
 */
export function createCanvasServer(options = {}) {
  const bus = options.bus ?? new EventBus({ logPath: options.logPath ?? null, buffer: SERVER_BUFFER });
  const repo = path.resolve(options.repo ?? ".");
  const checksByRepo = new Map([[repo, createRepositoryChecks(repo)]]);
  /** @type {ReturnType<typeof createAgentManager>|null} */
  let agents = null;
  /** @type {Map<string, string>} */
  const sessionKeys = new Map();
  const analysisKey = () => sessionKeys.get("typesafe") ?? options.apiKey ?? process.env.TYPESAFE_API_KEY;
  const tasks = createTaskService({
    repo,
    desktop: options.app && options.agents,
    sessionKey: (agent) => sessionKeys.get(agent),
    dataDir: options.dataDir,
    bus,
    agents: () => agents,
    offline: options.offline,
    get apiKey() {
      return analysisKey();
    },
  });
  // Launching agents is opt-in: no manager, no launch endpoint that does anything.
  const { app, dataDir } = options;
  const siblings = app && dataDir ? () => workspaceSiblings(repo, dataDir) : undefined;
  agents =
    options.agentManager ?? (options.agents ? createAgentManager({ bus: tasks.bus, repo, siblings, sessionKey: (agent) => sessionKeys.get(agent) }) : null);
  const findWorktree = (/** @type {string} */ id) => agents?.worktree?.(id) ?? tasks.contextWorktree(id);
  const watcher = createTestWatcher(repo, findWorktree);
  // Read-only views of the repository and of each launched run's worktree.
  const workspace = createWorkspace({
    repo,
    worktree: findWorktree,
    worktrees: () => agents?.worktrees?.() ?? [],
  });
  /** Off unless asked for, and never on without agents. */
  const auto = { on: Boolean(options.autoLaunch && agents), launched: 0, skipped: 0, refused: 0 };
  /** @type {Map<string, { request: string, source: string, pick: any, context: any, earlier: string[], session: { id: string, transcript: string }|null }>} run id -> what a launch needs */
  const launchable = new Map();
  /** @type {{ id: string, request: string, source: string, at: number }[]} accepted requests, oldest first */
  const requestLog = [];
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  /** @type {Set<import('node:http').ServerResponse>} */
  const streams = new Set();
  /** @type {Set<any>} */
  const sockets = new Set();
  /** @type {{ request: string, id: string, source: string, tool: string|null, session: { id: string, transcript: string }|null }[]} */
  const queue = [];
  let running = 0;
  const stats = { accepted: 0, completed: 0, failed: 0, rejected: 0, deduplicated: 0 };
  /** @type {Map<string, { id: string, at: number }>} request text -> the run showing it */
  const recentRequests = new Map();
  const dedupeWindowMs = options.dedupeWindowMs ?? DEDUPE_WINDOW_MS;
  /** Agent readiness: checked on first ask, then again only when asked. */
  const checkAgentStatus = options.checkAgents ?? (() => checkAgents());
  /** @type {Promise<{ checkedAt: number, agents: any[] }>|null} */
  let agentStatus = null;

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
      const job = /** @type {(typeof queue)[number]} */ (queue.shift());
      running += 1;
      runPipeline(job.request, {
        bus,
        repo,
        id: job.id,
        source: job.source,
        tool: job.tool,
        session: job.session,
        offline: !tasks.online(),
        apiKey: analysisKey(),
      })
        .then((result) => {
          stats.completed += 1;
          if (!result.ok) stats.failed += 1;
          const routed = /** @type {any} */ (result).routing;
          const context = /** @type {any} */ (result).context;
          if (routed && context) {
            const routeData = result.events.find((event) => event.stage === "route")?.data;
            const pick = routeData?.agent ?? null;
            launchable.set(job.id, {
              request: job.request,
              source: job.source,
              pick,
              context: { ...context.summary, tier: routed.tier },
              earlier: earlierRequests(requestLog, job.id),
              session: job.session,
            });
            if (launchable.size > LAUNCHABLE_RUNS) launchable.delete(/** @type {string} */ (launchable.keys().next().value));
            if (auto.on && pick) autoLaunchRun(job.id, routeData?.autoLaunch);
          }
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
   * Launch the router's pick for a finished run, if the run passed the gates.
   * A gated-out run is only counted: its decision is already on its route
   * stage. A launch the manager refuses before starting (limit reached, CLI
   * missing) is published, so the run says why nothing ran.
   * @param {string} id
   * @param {{ launch: boolean, reason: string }|undefined} decision
   */
  function autoLaunchRun(id, decision) {
    const run = launchable.get(id);
    if (!agents || !run?.pick) return;
    if (!decision?.launch) {
      auto.skipped += 1;
      return;
    }
    const agent = run.pick.agent;
    agents
      .launch({
        id,
        request: run.request,
        source: run.source,
        agent,
        picked: agent,
        context: run.context,
        earlier: run.earlier,
        session: run.session,
        auto: true,
      })
      .then((outcome) => {
        if (outcome.ok) {
          auto.launched += 1;
          return;
        }
        auto.refused += 1;
        // 500s (no worktree, no process) were already published by the launch.
        if (outcome.status === 500) return;
        bus.publish(
          stageEvent({
            id,
            stage: "agent",
            kind: "deterministic",
            source: run.source,
            status: "skipped",
            data: { phase: "auto-refused", agent, auto: true, error: outcome.error ?? `refused (${outcome.status})` },
          }),
        );
      })
      .catch(() => {
        auto.refused += 1;
      });
  }

  /**
   * @param {string} request
   * @param {string} source
   * @param {{ tool?: string|null, dedupe?: boolean, session?: { id: string, transcript: string }|null }} [meta] `dedupe: false` for a person typing into the canvas, who means to run it again
   * @returns {{ accepted: boolean, id?: string, reason?: string, queued?: number, duplicate?: boolean }}
   */
  function submit(request, source, meta = {}) {
    const text = String(request ?? "").trim();
    if (!text) {
      stats.rejected += 1;
      return { accepted: false, reason: "request must be a non-empty string" };
    }
    const now = Date.now();
    for (const [key, seen] of recentRequests) if (now - seen.at > dedupeWindowMs) recentRequests.delete(key);
    const earlier = recentRequests.get(text);
    if (earlier && meta.dedupe !== false) {
      stats.deduplicated += 1;
      return { accepted: true, duplicate: true, id: earlier.id, queued: queue.length };
    }
    if (queue.length >= concurrency * 20) {
      stats.rejected += 1;
      return { accepted: false, reason: "queue is full" };
    }
    const id = newRunId();
    queue.push({ request: text, id, source, tool: meta.tool ?? null, session: meta.session ?? null });
    recentRequests.set(text, { id, at: now });
    requestLog.push({ id, request: text, source, at: now });
    if (requestLog.length > REQUEST_LOG) requestLog.shift();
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
    if (url.pathname === "/settings/analysis-key") {
      const provider = url.searchParams.get("provider") ?? "typesafe";
      if (!["typesafe", "codex", "claude"].includes(provider)) return sendJson(res, 400, { ok: false, error: "Unknown provider" });
      const refused = req.method === "GET" ? refuseCrossSiteRead(req) : refuseCrossSite(req);
      if (refused) return sendJson(res, refused.status, { ok: false, error: refused.error });
      res.setHeader("cache-control", "no-store");
      const status = () =>
        sendJson(res, 200, { ok: true, source: sessionKeys.has(provider) ? "session" : provider !== "typesafe" ? "cli" : analysisKey() ? "host" : "none" });
      if (req.method === "GET") return status();
      if (req.method === "DELETE") {
        sessionKeys.delete(provider);
        return status();
      }
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "Unsupported method" });
      return readJson(
        req,
        res,
        (body) => {
          if (typeof body.key !== "string" || !/^[!-~]{1,4096}$/.test(body.key))
            return sendJson(res, 400, { ok: false, error: "Enter a valid API key without spaces." });
          sessionKeys.set(provider, body.key);
          return status();
        },
        8192,
      );
    }
    if (req.method === "POST" && url.pathname === "/speech/kokoro") {
      const denied = refuseCrossSite(req);
      if (denied) return sendJson(res, denied.status, { ok: false, error: denied.error });
      const controller = new AbortController();
      res.on("close", () => controller.abort());
      return readJson(
        req,
        res,
        async (body) => {
          const wav = await synthesizeSpeech(body.text, controller.signal);
          if (res.destroyed) return;
          res.writeHead(200, { "content-type": "audio/wav", "cache-control": "no-store", "content-length": wav.length });
          res.end(wav);
        },
        24000,
      );
    }

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) return sendFile(res, path.join(publicDir, "workspace.html"));
    if (req.method === "GET" && url.pathname === "/help") return sendFile(res, path.join(publicDir, "help.html"));
    if (req.method === "GET" && url.pathname === "/diagnostics") return sendFile(res, path.join(publicDir, "canvas.html"));
    if (req.method === "GET" && /^\/(?:[\w.-]+\.(?:js|css)|brand-[\w-]+\.svg)$/.test(url.pathname))
      return sendFile(res, path.join(publicDir, path.basename(url.pathname)));

    if (url.pathname === "/repository-checks") {
      const refused = req.method === "GET" ? refuseCrossSiteRead(req) : refuseCrossSite(req);
      if (refused) return sendJson(res, refused.status, { ok: false, error: refused.error });
      const root = url.searchParams.get("root") ?? "repo";
      const directory = root === "repo" ? repo : /^run_\w+$/.test(root) && findWorktree(root);
      if (!directory) return sendJson(res, 404, { ok: false, error: "The selected checkout is unavailable." });
      let checks = checksByRepo.get(directory);
      if (!checks) {
        checks = createRepositoryChecks(directory);
        checksByRepo.set(directory, checks);
      }
      if (req.method === "GET") return sendJson(res, 200, { ok: true, repo: directory, checks: checks.list() });
      if (req.method === "POST")
        return readJson(req, res, (body) => {
          if (body.action === "connect") {
            for (const check of checks.list()) if (check.state === "Not run") checks.start(check.tool);
          } else checks.start(body.tool);
          return sendJson(res, 202, { ok: true, repo: directory, checks: checks.list() });
        });
      return sendJson(res, 405, { ok: false, error: "Unsupported method" });
    }

    if (["/tasks", "/task-events", "/settings", "/storage", "/test-watcher"].includes(url.pathname) || url.pathname.startsWith("/tasks/")) {
      const refused = req.method === "GET" ? refuseCrossSiteRead(req) : refuseCrossSite(req);
      if (refused) return sendJson(res, refused.status, { ok: false, error: refused.error });
      const attachment = /^\/tasks\/(task_[\w-]+)\/(?:images|files)\/([a-f0-9-]+)$/.exec(url.pathname);
      if (req.method === "GET" && attachment) {
        return void tasks
          .call("taskFile", { taskId: attachment[1], fileId: attachment[2] })
          .then((image) => {
            const bytes = Buffer.from(image.data, "base64");
            res.writeHead(200, {
              "content-type": image.type,
              "content-security-policy": "sandbox; default-src 'none'",
              ...(!image.type.startsWith("image/") ? { "content-disposition": "attachment" } : {}),
              "content-length": bytes.length,
              "x-content-type-options": "nosniff",
              "cache-control": "private, no-store",
            });
            res.end(bytes);
          })
          .catch((error) => sendJson(res, error.status ?? 503, { ok: false, error: String(error.message ?? error) }));
      }
      const handle = async (/** @type {any} */ body = {}) => {
        let result;
        if (url.pathname === "/tasks/projects" && req.method === "POST") result = await tasks.projectTask(body);
        else if (url.pathname === "/tasks" && req.method === "GET")
          result = await tasks.call("listTasks", {
            archived: url.searchParams.get("archived") === "true",
            limit: url.searchParams.get("limit"),
            offset: url.searchParams.get("offset"),
          });
        else if (url.pathname === "/tasks" && req.method === "POST") result = await tasks.create(body);
        else if (url.pathname === "/tasks/suggest" && req.method === "POST") {
          if (typeof body.request !== "string" || !body.request.trim() || body.request.length > 16000)
            throw Object.assign(new Error("request must contain 1–16000 characters"), { status: 400 });
          result = { suggestions: await suggestForRequest(body.request, { repo }) };
        } else if (url.pathname === "/task-events" && req.method === "GET")
          result = await tasks.call("events", { after: Number(url.searchParams.get("after") ?? 0), limit: Number(url.searchParams.get("limit") ?? 100) });
        else if (url.pathname === "/test-watcher" && req.method === "GET") result = watcher.status();
        else if (url.pathname === "/test-watcher" && req.method === "POST") result = watcher.set(body.enabled, body.root);
        else if (url.pathname === "/settings" && req.method === "GET") result = { settings: await tasks.settings() };
        else if (url.pathname === "/settings" && req.method === "POST") result = { settings: await tasks.settings(body.values) };
        else if (url.pathname === "/storage" && req.method === "GET") result = await tasks.info();
        else if (url.pathname === "/storage" && req.method === "POST" && body.action === "backup") result = await tasks.call("backup", body);
        else if (url.pathname === "/storage" && req.method === "POST" && body.action === "export") result = await tasks.call("exportHistory");
        else {
          const match =
            /^\/tasks\/(task_[\w-]+)(?:\/(attempt-diff|gate|end|messages|steering|prepare|launch|cancel|events|draft-pr|pr-status|criterion-link|validate|accept|accept-analysis|reopen|decision|mode))?$/.exec(
              url.pathname,
            );
          if (!match) return sendJson(res, 404, { ok: false, error: "Unknown task endpoint" });
          const [, taskId, action] = match;
          const input = { ...body, taskId };
          if (!action && req.method === "GET") result = await tasks.detail(input);
          else if (action === "gate" && req.method === "POST") result = await tasks.gate(input);
          else if (action === "attempt-diff" && req.method === "GET") result = await tasks.call("attemptDiff", { taskId, runId: url.searchParams.get("run") });
          else if (!action && req.method === "PATCH") result = await tasks.call("updateTask", input);
          else if (!action && req.method === "DELETE") result = await tasks.removeFromActive({ ...input, action: "delete" });
          else if (action === "end" && req.method === "POST") result = await tasks.removeFromActive({ ...input, action });
          else if (action === "draft-pr" && req.method === "POST") result = await tasks.draftPr(input);
          else if (action === "pr-status" && req.method === "POST") result = await tasks.refreshPr(input);
          else if (action === "messages" && req.method === "POST") result = await tasks.message(input);
          else if (action === "steering" && req.method === "GET") result = await tasks.steering(input);
          else if (action === "steering" && req.method === "POST") result = await tasks.steer(input);
          else if (action === "decision" && req.method === "POST") result = await tasks.answerDecision(input);
          else if (action === "mode" && req.method === "POST") result = await tasks.setMode(input);
          else if (action === "prepare" && req.method === "POST") result = await tasks.prepare(input);
          else if (action === "launch" && req.method === "POST") result = await tasks.launch(input);
          else if (action === "cancel" && req.method === "POST") result = await tasks.cancel(input);
          else if (action === "criterion-link" && req.method === "POST") result = await tasks.call("linkCriterion", input);
          else if (action === "validate" && req.method === "POST") result = await tasks.validate(input);
          else if (["accept", "accept-analysis", "reopen"].includes(action) && req.method === "POST") result = await tasks.decide(input, action);
          else if (action === "events" && req.method === "GET")
            result = await tasks.call("events", { taskId, after: Number(url.searchParams.get("after") ?? 0) });
          else return sendJson(res, 405, { ok: false, error: "This method is not supported for the task endpoint" });
        }
        return sendJson(res, 200, { ok: true, ...result });
      };
      if (req.method === "GET") return void handle().catch((error) => sendJson(res, error.status ?? 503, { ok: false, error: String(error.message ?? error) }));
      const acceptsFiles = req.method === "POST" && (url.pathname === "/tasks" || /^\/tasks\/task_[\w-]+\/messages$/.test(url.pathname));
      const steers = req.method === "POST" && /^\/tasks\/task_[\w-]+\/steering$/.test(url.pathname);
      return readJson(req, res, handle, acceptsFiles ? ATTACHMENT_BODY_LIMIT : steers ? 16000 : 64000);
    }

    // Requests in and out: closed to other sites and to a rebinding Host.
    if (
      (req.method === "GET" && (url.pathname === "/events" || url.pathname === "/health" || url.pathname === "/log")) ||
      (req.method === "POST" && url.pathname === "/ingest")
    ) {
      const refused = refuseCrossSiteRead(req, "reach the canvas");
      if (refused) return sendJson(res, refused.status, { ok: false, error: refused.error });
    }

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
      return void workspace.branch().then((branch) =>
        sendJson(res, 200, {
          ok: true,
          version: VERSION,
          repo,
          // The branch the repository is on, or null when detached or not a git repository.
          branch,
          // True when the desktop app started this server, so a hook can retarget the app instead of restarting it.
          app: options.app === true,
          projectDataDir: options.app && options.agents ? options.dataDir : undefined,
          // Whether the router may call a model. The flag is the operator's; the
          // key is not reported, only whether a run could use one.
          online: tasks.online(),
          stages: bus.seq,
          buffered: bus.recent.length,
          subscribers: streams.size + sockets.size,
          queue: queue.length,
          running,
          stats,
          agents: agents
            ? { ...agents.status(), auto: auto.on, autoStats: { launched: auto.launched, skipped: auto.skipped, refused: auto.refused } }
            : { enabled: false, auto: false },
          dropped: bus.dropped,
          logPath: bus.logPath,
        }),
      );
    }

    if (req.method === "GET" && url.pathname === "/log") {
      if (!bus.logPath || !fs.existsSync(bus.logPath)) return sendJson(res, 404, { ok: false, error: "no stage log is being written" });
      res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8" });
      // An older log may predate masking, so every line is masked on the way out.
      return void fs.promises.readFile(bus.logPath, "utf8").then(
        (raw) => {
          res.end(
            raw
              .split("\n")
              .map((line) => {
                try {
                  return line.trim() ? JSON.stringify(maskDeep(JSON.parse(line))) : line;
                } catch {
                  return maskSecrets(line);
                }
              })
              .join("\n"),
          );
        },
        () => res.end(),
      );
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
        // The prompt hook also fires for messages the harness writes (subagent reports, task notices). Nobody typed those.
        if (body.source === "claude-code" && HARNESS_MESSAGE.test(String(body.request ?? "").trimStart()))
          return sendJson(res, 202, { ok: true, accepted: false, ignored: true, repo });
        // `repo` is intentionally ignored if present. See constraint 2.
        const source = body.source ? `http:${String(body.source).slice(0, 32)}` : "http";
        const tool = typeof body.tool === "string" && /^[a-z_]{1,40}$/.test(body.tool) ? body.tool : null;
        // A Claude Code session, when the prompt hook sent one; anything that is not a real session is dropped.
        const session = claudeSession(body.session);
        const outcome = submit(body.request, source, { tool, dedupe: body.source !== "canvas", session });
        return sendJson(res, outcome.accepted ? 202 : 400, { ok: outcome.accepted, ...outcome, repo });
      });
      return undefined;
    }

    // Files, changes and diffs for the explorer. Read-only, and closed to other sites.
    if (req.method === "POST" && url.pathname === "/workspace/map/explain") {
      const denied = refuseCrossSite(req);
      if (denied) return sendJson(res, denied.status, { ok: false, error: denied.error });
      return readJson(req, res, async (body) => {
        const source = await workspace.map.source(body.path, body.revision);
        return sendJson(res, 200, await explainExcerpt(source, body.path, body.line));
      });
    }
    if (req.method === "GET" && url.pathname.startsWith("/workspace/")) {
      const refused = refuseCrossSiteRead(req);
      if (refused) return sendJson(res, refused.status, { ok: false, error: refused.error });
      if (url.pathname === "/workspace/live-edit") {
        const id = url.searchParams.get("id") ?? "";
        if (!agents || !/^run_\w+$/.test(id)) return sendJson(res, 404, { ok: false, error: "Unknown run" });
        const manager = agents;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        let previous = "";
        const send = () => {
          const data = JSON.stringify(maskSnapshot(manager.liveEdits.get(id)?.snapshot() ?? null));
          if (data !== previous) {
            if (res.writableLength > 256000) {
              res.destroy();
              return;
            }
            res.write("data: " + data + "\n\n");
            previous = data;
          }
        };
        send();
        manager.liveEditChanges.on(id, send);
        res.on("close", () => manager.liveEditChanges.off(id, send));
        return;
      }
      if (url.pathname === "/workspace/edit-receipt") {
        const item = agents?.receipts?.get(url.searchParams.get("id") ?? "");
        // Shown, so masked; the agent's own edit is unchanged. A secret file's patch is never shown.
        const shown = item && { ...item, diff: isSecretFile(item.file) ? "" : maskSecrets(item.diff), ...(isSecretFile(item.file) && { secret: true }) };
        return sendJson(res, item ? 200 : 404, item ? { ok: true, ...shown } : { ok: false, error: "Recorded patch expired" });
      }
      return void workspaceRoute(workspace, url, res).catch((error) => {
        const status = error instanceof WorkspaceError ? error.status : 500;
        sendJson(res, status, { ok: false, error: String(error?.message ?? error) });
      });
    }

    // The auto-launch switch. It starts agents, so it gets the launch endpoint's guards.
    // Which agents are installed and signed in. It runs their CLIs, so it is
    // closed to other sites, and the answer is kept until a refresh is asked
    // for. A session key from Settings stands in for a CLI sign-in, as it
    // does at launch, and is applied here so it is always current.
    if (req.method === "GET" && url.pathname === "/agents/status") {
      const refused = refuseCrossSiteRead(req, "read agent status");
      if (refused) return sendJson(res, refused.status, { ok: false, error: refused.error });
      if (!agentStatus || url.searchParams.get("refresh") === "1")
        agentStatus = Promise.resolve()
          .then(checkAgentStatus)
          .catch((error) => {
            agentStatus = null;
            throw error;
          });
      return void agentStatus
        .then((status) =>
          sendJson(res, 200, {
            ok: true,
            launching: Boolean(agents),
            checkedAt: status.checkedAt,
            agents: status.agents.map((agent) =>
              agent.installed && sessionKeys.has(agent.name) ? { ...agent, sessionKey: true, ready: true, hint: null } : { ...agent, sessionKey: false },
            ),
          }),
        )
        .catch((error) => sendJson(res, 500, { ok: false, error: String(error?.message ?? error) }));
    }

    if (req.method === "POST" && url.pathname === "/agents/auto") {
      if (!agents) return sendJson(res, 403, { ok: false, error: "launching agents is off. Restart the canvas with --agents to turn it on." });
      const refused = refuseCrossSite(req);
      if (refused) return sendJson(res, refused.status, { ok: false, error: refused.error });
      return readJson(req, res, (body) => {
        if (typeof body.on !== "boolean") return sendJson(res, 400, { ok: false, error: 'body must be {"on": true|false}' });
        auto.on = body.on;
        return sendJson(res, 200, { ok: true, auto: auto.on });
      });
    }

    // A screenshot an agent took or left behind. Read-only, images only, and the
    // name is matched strictly so it cannot leave the run's evidence directory.
    const evidenceRoute = req.method === "GET" ? /^\/runs\/(run_\w+)\/evidence\/(\d{2}-(?:tool|worktree)\.(?:png|jpg|gif|webp))$/.exec(url.pathname) : null;
    if (evidenceRoute) {
      if (!agents) return sendJson(res, 404, { ok: false, error: "no evidence: launching agents is off" });
      const [, id, name] = evidenceRoute;
      const ext = path.extname(name);
      const type = Object.entries(EVIDENCE_TYPES).find(([, value]) => value === ext)?.[0] ?? "application/octet-stream";
      return fs.readFile(path.join(agents.evidenceDir(id), name), (error, content) => {
        if (error) return sendJson(res, 404, { ok: false, error: `no evidence ${name} for ${id}` });
        res.writeHead(200, {
          "content-type": type,
          "content-length": content.length,
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=3600",
        });
        return res.end(content);
      });
    }

    const agentRoute = req.method === "POST" ? /^\/runs\/(run_[\w]+)\/(launch|cancel)$/.exec(url.pathname) : null;
    if (agentRoute) {
      const [, id, action] = agentRoute;
      if (!agents) return sendJson(res, 403, { ok: false, error: "launching agents is off. Restart the canvas with --agents to turn it on." });
      const refused = refuseCrossSite(req);
      if (refused) return sendJson(res, refused.status, { ok: false, error: refused.error });
      return readJson(req, res, async (body) => {
        if (action === "cancel") {
          const outcome = agents.cancel(id);
          return sendJson(res, outcome.status, outcome);
        }
        const run = launchable.get(id);
        if (!run) return sendJson(res, 404, { ok: false, error: "no finished run with that id (it may still be running, or be older than this server)" });
        const agent = body.agent ?? run.pick?.agent;
        if (!AGENT_NAMES.includes(agent)) return sendJson(res, 400, { ok: false, error: `agent must be one of ${AGENT_NAMES.join(", ")}` });
        const outcome = await agents.launch({
          id,
          request: run.request,
          source: run.source,
          agent,
          picked: run.pick?.agent ?? null,
          context: run.context,
          earlier: run.earlier,
          session: run.session,
        });
        return sendJson(res, outcome.status, outcome);
      });
    }

    return sendJson(res, 404, { ok: false, error: `no route for ${req.method} ${url.pathname}` });
  });

  // Every open TCP connection. server.closeAllConnections() does not cover an
  // upgraded one, so a websocket client that never hangs up would be missed.
  /** @type {Set<import('node:net').Socket>} */
  const connections = new Set();
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname !== "/ws") {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    // A page on any site can open a WebSocket to loopback; the browser sends its
    // Origin and leaves the decision to the server.
    if (refuseCrossSiteRead(req, "reach the canvas")) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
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
    agents,
    tasks,
    workspace,
    submit,
    stats,
    /** @param {{ port?: number, host?: string }} [listenOptions] */
    async listen(listenOptions = {}) {
      await tasks.ready;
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
      const watcherClosed = watcher.close();
      for (const checks of checksByRepo.values()) checks.close();
      agents?.stopAll();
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
      // server.close() waits for every connection, and Node's request timeouts
      // stop with it. One a browser opened ahead of time and never used would
      // hold it open forever, so what is left after the grace period is dropped.
      const drop = setTimeout(() => {
        for (const connection of connections) connection.destroy();
      }, CLOSE_GRACE_MS);
      return new Promise((resolve) => server.close(() => resolve(undefined)))
        .then(() => clearTimeout(drop))
        .then(() => watcherClosed)
        .then(() => tasks.close());
    },
  };
}

/**
 * The launch endpoints edit files, so a page on another origin must not be able
 * to reach them. A JSON content type forces a CORS preflight this server never
 * answers; the Host check stops DNS rebinding; the Origin check stops the rest.
 * @param {import('node:http').IncomingMessage} req
 * @returns {{ status: number, error: string }|null}
 */
export function refuseCrossSite(req) {
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return { status: 415, error: "content-type must be application/json" };
  if (!loopbackHost(req)) return { status: 403, error: "host must be a loopback address" };
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) return { status: 403, error: "cross-origin requests cannot launch agents" };
  return null;
}

/** @param {import('node:http').IncomingMessage} req */
export const loopbackHost = (req) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(String(req.headers.host ?? ""));

/**
 * The workspace endpoints return file contents, so only this server's own page
 * (or a local tool such as curl) may read them. The Host check stops DNS
 * rebinding. The Origin and Sec-Fetch-Site checks stop a page on another site
 * from loading a file as an image or a script, which needs no CORS answer.
 * The same checks guard request ingestion and the event stream, where a page
 * on another site could otherwise post a request with a "simple" content type
 * that needs no preflight, or open a WebSocket.
 * @param {import('node:http').IncomingMessage} req
 * @param {string} [what] what a refused caller cannot do, for the error
 * @returns {{ status: number, error: string }|null}
 */
export function refuseCrossSiteRead(req, what = "read the workspace") {
  if (!loopbackHost(req)) return { status: 403, error: "host must be a loopback address" };
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) return { status: 403, error: `cross-origin requests cannot ${what}` };
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return { status: 403, error: `cross-site requests cannot ${what}` };
  return null;
}

/**
 * @param {ReturnType<typeof createWorkspace>} workspace
 * @param {URL} url
 * @param {import('node:http').ServerResponse} res
 */
async function workspaceRoute(workspace, url, res) {
  const root = url.searchParams.get("root");
  const file = url.searchParams.get("path");
  switch (url.pathname) {
    case "/workspace/map":
      return sendJson(res, 200, await workspace.map.load());
    case "/workspace/map/source":
      return sendJson(res, 200, { content: await workspace.map.source(file, url.searchParams.get("revision")) });
    case "/workspace/overview":
      return sendJson(res, 200, { ok: true, ...(await workspace.overview()) });
    case "/workspace/roots":
      return sendJson(res, 200, { ok: true, roots: await workspace.roots() });
    case "/workspace/tree":
      return sendJson(res, 200, { ok: true, ...(await workspace.tree(root)) });
    case "/workspace/changes":
      return sendJson(res, 200, { ok: true, ...(await workspace.changes(root)) });
    case "/workspace/diff":
      return sendJson(res, 200, { ok: true, ...maskedDiff(file, await workspace.diff(root, file)) });
    case "/workspace/file": {
      const found = await workspace.file(root, file, { rev: url.searchParams.get("rev") });
      if (found.kind === "text")
        return sendJson(res, 200, {
          ok: true,
          ...(isSecretFile(found.path ?? file)
            ? { ...found, content: "", secret: true, note: SECRET_FILE_NOTE }
            : { ...found, content: maskSecrets(found.content) }),
        });
      // An image goes out as its own bytes so the page can show it. It is never
      // sniffed into another type and can load nothing itself.
      res.writeHead(200, {
        "content-type": found.type,
        "content-length": found.bytes.length,
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
        "cache-control": "no-store",
      });
      return res.end(found.bytes);
    }
    default:
      return sendJson(res, 404, { ok: false, error: `no route for GET ${url.pathname}` });
  }
}

/**
 * What the page may show of a diff: masked, and nothing at all for a secret file.
 * The file on disk is never changed.
 * @param {string|null} file
 * @param {any} answer
 */
function maskedDiff(file, answer) {
  if (isSecretFile(file)) return { ...answer, diff: "", secret: true, note: SECRET_FILE_NOTE };
  return typeof answer?.diff === "string" ? { ...answer, diff: maskSecrets(answer.diff) } : answer;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {(body: any) => unknown} handle
 * @param {number} [maxBytes]
 */
function readJson(req, res, handle, maxBytes = 16000) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > maxBytes) {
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
    Promise.resolve()
      .then(() => handle(body ?? {}))
      .catch((error) => sendJson(res, error.status ?? 500, { ok: false, error: String(error?.message ?? error) }));
    return undefined;
  });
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
