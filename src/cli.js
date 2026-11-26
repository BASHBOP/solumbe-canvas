#!/usr/bin/env node
// solumbe-canvas: serve the canvas, or drive the pipeline from a terminal.
//
// The standalone pipeline runs locally by default. The task command submits to
// the running workspace and uses its saved analysis preference.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { EventBus, readLog } from "./bus.js";
import { runPipeline } from "./pipeline.js";
import { replayLog, replayUsage, usageLogPath } from "./replay.js";
import { createCanvasServer, DEFAULT_HOST, DEFAULT_PORT, VERSION } from "./server/index.js";
import { createTaskStore, defaultDataDirectory } from "./tasks/store.js";

/** `--live` picks Anthropic; `--live deepseek` picks DeepSeek. Both need that provider's key. */
const LIVE_PROVIDERS = {
  anthropic: { module: "./live.js", key: "ANTHROPIC_API_KEY" },
  deepseek: { module: "./live-deepseek.js", key: "DEEPSEEK_API_KEY" },
};

/** Opt-in: swap the simulated model lanes for real API calls, and say plainly what that means. */
async function maybeGoLive(/** @type {Record<string, string|boolean>} */ flags) {
  if (!flags.live) return;
  const name = flags.live === true ? "anthropic" : String(flags.live).toLowerCase();
  const provider = LIVE_PROVIDERS[/** @type {keyof typeof LIVE_PROVIDERS} */ (name)];
  if (!provider) {
    throw new Error(`--live ${name}: unknown provider. Known: ${Object.keys(LIVE_PROVIDERS).join(", ")}.`);
  }
  const { enableLiveLanes } = await import(provider.module);
  const { models } = enableLiveLanes();
  process.stderr.write(
    [
      `  LIVE model lanes (${name}): real API calls that spend real tokens (cost shows as not measured; the API returns none)`,
      `  models: cheap=${models.cheap} mid=${models.mid} premium=${models.premium}`,
      "  sent to the API: request text, intent, relevant file paths and risk flags. No file contents.",
      "",
    ].join("\n"),
  );
}

const DEMO_REQUESTS = [
  "fix the broken session cookie in the auth middleware",
  "add a --json flag to the report command",
  "explain how the merge gate decides a verdict",
  "migrate the risk flag weights into config",
  "review the changes on this branch before merge",
];

const commandOptions = {
  serve: ["repo", "port", "host", "data-dir", "online", "offline", "log", "demo", "live", "agents", "auto-launch"],
  task: ["port", "json"],
  emit: ["repo", "log", "json", "live"],
  demo: ["repo", "log", "json", "live"],
  replay: ["repo", "port", "speed", "serve"],
  usage: ["repo", "port", "file", "limit", "serve"],
  setup: ["port", "yes", "json"],
  "import-log": ["repo", "data-dir"],
};
const valueOptions = new Set(["repo", "port", "host", "data-dir", "log", "speed", "file", "limit"]);

/** @param {string[]} argv */
function parseArgs(argv) {
  const positional = [];
  /** @type {Record<string, string|boolean>} */
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const name = arg.slice(2, equals < 0 ? undefined : equals);
    const inline = equals < 0 ? undefined : arg.slice(equals + 1);
    const next = argv[index + 1];
    if (valueOptions.has(name)) {
      const value = inline ?? (next && !next.startsWith("--") ? argv[++index] : "");
      if (!value) throw new Error(`--${name} requires a value`);
      flags[name] = value;
    } else if (name === "live") {
      flags.live = inline ?? (next && !next.startsWith("--") ? argv[++index] : true);
      if (!flags.live) throw new Error("--live requires a provider after =");
    } else {
      if (inline !== undefined) throw new Error(`--${name} does not take a value`);
      flags[name] = true;
    }
  }
  return { positional, flags };
}

/** @param {string|boolean|number} raw @param {string} name @param {number} [max] */
function integerOption(raw, name, max = Number.MAX_SAFE_INTEGER) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(`${name} must be a whole number between 0 and ${max}`);
  return value;
}

const pad = (/** @type {string} */ value, /** @type {number} */ width) => String(value).padEnd(width);
const ms = (/** @type {number|null} */ value) => (typeof value === "number" ? `${value.toFixed(1)}ms` : "—");

/** @param {import('./schema.js').StageEvent} event */
function printStage(event) {
  const detail = event.data?.error ? `error: ${event.data.error}` : summariseData(event);
  process.stdout.write(`  ${pad(event.stage, 11)} ${pad(event.kind, 13)} ${pad(event.status, 6)} ${ms(event.latencyMs).padStart(9)}  ${detail}\n`);
}

/** @param {import('./schema.js').StageEvent} event */
function summariseData(event) {
  const data = event.data ?? {};
  switch (event.stage) {
    case "received":
      return String(data.request ?? "");
    case "classify":
      return `${data.action} · ${(data.topics ?? []).slice(0, 4).join(", ")}`;
    case "context":
      return `AX ${data.ax}, containment ${data.containment}, ${data.candidates} candidates${(data.riskPaths ?? []).length ? `, risk ${data.riskPaths.join("/")}` : ""}`;
    case "capability":
      return `${data.capability} (${data.why})`;
    case "route": {
      // The request read rides the route call; an unsure answer is marked, not hidden.
      const intent = data.read?.intent;
      const read = intent ? ` · read: ${intent.choice} ${intent.confidence ?? "?"}${intent.accepted ? "" : " (unsure)"}` : "";
      return `${data.tier} @ ${data.score}${data.bumped ? ` (bumped from ${data.baseTier})` : ""} · ${data.source}${data.advisory ? " · advisory" : ""}${read}`;
    }
    case "execute":
      return `${data.lane} · ${data.engine}${data.simulated ? " · SIMULATED, no model called" : ""}`;
    case "validate":
      return `${(data.checks ?? []).filter((/** @type {any} */ check) => check.ok === true).length} passed, ${(data.checks ?? []).filter((/** @type {any} */ check) => check.ok === null).length} skipped`;
    case "result":
      if (event.source?.startsWith("solumbe-usage:")) return `${data.capability ?? "(unnamed command)"} · ${data.outcome ?? "unknown outcome"}`;
      return `${data.valid ? "valid" : "INVALID"} · ${data.totalMs?.toFixed?.(1) ?? "?"}ms total · tokens ${event.tokens ?? "—"} · cost ${event.costUsd ?? "—"}`;
    default:
      return "";
  }
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.version === true || positional[0] === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const command = flags.help || positional[0] === "-h" ? "help" : (positional[0] ?? "help");
  if (command !== "help" && !Object.hasOwn(commandOptions, command)) throw new Error(`Unknown command "${command}". Run solumbe-canvas --help.`);
  const allowed = commandOptions[/** @type {keyof typeof commandOptions} */ (command)] ?? [];
  for (const name of Object.keys(flags)) {
    if (name !== "help" && !allowed.includes(name)) throw new Error(`Unknown option --${name} for ${command}`);
  }
  if (!["help", "emit", "task"].includes(command)) {
    const maxArgs = ["replay", "import-log"].includes(command) ? 2 : 1;
    if (positional.length > maxArgs) throw new Error(`Unexpected argument for ${command}: ${positional[maxArgs]}`);
  }
  if (flags.offline && flags.online) throw new Error("Choose either --online or --offline");
  const port = () => integerOption(flags.port ?? process.env.SOLUMBE_CANVAS_PORT ?? DEFAULT_PORT, "--port", 65535);
  const repo = path.resolve(String(flags.repo ?? "."));
  const logPath = flags.log === undefined ? null : path.resolve(String(flags.log));

  if (command === "serve" || command === "emit" || command === "demo") await maybeGoLive(flags);

  if (command === "task") {
    const request = positional.slice(1).join(" ").trim();
    if (!request) throw new Error('task needs a request: solumbe-canvas task "explain the session middleware"');
    const url = `http://${DEFAULT_HOST}:${port()}`;
    const response = await fetch(`${url}/tasks`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request, prepare: true, mutationId: randomUUID() }),
    }).catch((error) => {
      throw new Error(`Could not reach Canvas at ${url}. Check that the desktop app or serve is running on that port.`, { cause: error });
    });
    const result = await response.json();
    if (!response.ok || !result.task?.id) throw new Error(result.error ?? `Canvas could not create the task (HTTP ${response.status})`);
    process.stdout.write(flags.json ? `${JSON.stringify(result)}\n` : `Task ${result.task.id} (${result.task.state}) in ${url}\n`);
    if (result.preparationError) throw new Error(`Task saved, but context preparation failed: ${result.preparationError}`);
    return;
  }

  if (command === "import-log") {
    if (!positional[1]) throw new Error("Specify a stage log file to import");
    const { events, skipped } = readLog(positional[1]);
    const store = await createTaskStore({ repo, dataDir: path.resolve(String(flags["data-dir"] ?? defaultDataDirectory())) });
    try {
      const result = await store.call("importStages", { events });
      process.stdout.write(JSON.stringify({ ...result, skipped }) + "\n");
    } finally {
      await store.close();
    }
    return;
  }

  if (command === "serve") {
    // --auto-launch implies --agents: there is nothing to launch without them.
    const autoLaunch = flags["auto-launch"] === true;
    const agentsOn = flags.agents === true || autoLaunch;
    // The desktop app sets SOLUMBE_CANVAS_APP=1 on the server it starts; /health reports it.
    const canvas = createCanvasServer({
      repo,
      logPath,
      dataDir: path.resolve(String(flags["data-dir"] ?? defaultDataDirectory())),
      offline: flags.offline === true ? true : flags.online === true ? false : undefined,
      agents: agentsOn,
      autoLaunch,
      app: process.env.SOLUMBE_CANVAS_APP === "1",
    });
    let address;
    try {
      address = await canvas.listen({ port: port(), host: String(flags.host ?? DEFAULT_HOST) });
    } catch (error) {
      await canvas.close().catch(() => {});
      throw error;
    }
    const { url } = address;
    process.stdout.write(`solumbe canvas on ${url}\n  repo: ${repo}\n  log:  ${logPath ?? "(not writing a stage log; pass --log <file>)"}\n`);
    process.stdout.write('  ingest: POST /ingest {"request":"…"}  ·  ws://…/ws  ·  stream: GET /events\n');
    if (agentsOn) {
      const available = canvas.agents?.status().available ?? {};
      process.stdout.write(
        `  AGENTS on: the canvas can launch ${Object.entries(available)
          .map(([name, found]) => `${name}${found ? "" : " (not found)"}`)
          .join(", ")} in a worktree per run under ${canvas.agents?.worktreeRoot}. They edit files there; nothing is committed or pushed.\n`,
      );
      process.stdout.write(
        autoLaunch
          ? "  AUTO-LAUNCH on: each finished run that reads as an edit request launches the router's pick without a click. Turn it off from the Agent panel.\n"
          : "  auto-launch off: launches wait for a click. Pass --auto-launch, or use the Agent panel switch, to change that.\n",
      );
    }
    if (flags.demo) {
      for (const request of DEMO_REQUESTS) canvas.submit(request, "demo");
      process.stdout.write(`  seeded ${DEMO_REQUESTS.length} demo requests\n`);
    }
    // Stop cleanly, agents included, when asked to. The desktop app holds this
    // process's stdin open and closes it to say "stop", which also covers the
    // app dying: a closed pipe ends the server instead of leaving it on the port.
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      canvas.close().finally(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    if (process.env.SOLUMBE_CANVAS_APP === "1") {
      process.stdin.on("end", shutdown);
      process.stdin.on("error", shutdown);
      process.stdin.resume();
    }
    return;
  }

  if (command === "setup") {
    // Without --yes this only reports what it would do.
    const { runSetup } = await import("./setup.js");
    const outcome = await runSetup({ apply: flags.yes === true, canvasUrl: `http://${DEFAULT_HOST}:${port()}` });
    if (flags.json) process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
    else {
      process.stdout.write(`${outcome.applied ? "solumbe setup" : "solumbe setup (dry run; pass --yes to apply)"}\n`);
      for (const step of outcome.steps) process.stdout.write(`  ${pad(step.label, 20)} ${pad(step.status, 12)} ${step.detail}\n`);
    }
    if (!outcome.ok) process.exitCode = 1;
    return;
  }

  if (command === "emit" || command === "demo") {
    const requests = command === "demo" ? DEMO_REQUESTS : [positional.slice(1).join(" ")];
    if (!requests[0]) throw new Error('emit needs a request: solumbe-canvas emit "fix the login redirect"');
    const bus = new EventBus({ logPath });
    /** @type {any[]} */
    const results = [];
    for (const request of requests) {
      if (!flags.json) process.stdout.write(`\n▸ ${request}\n`);
      const unsubscribe = bus.subscribe((event) => (flags.json ? undefined : printStage(event)));
      results.push(await runPipeline(request, { bus, repo, source: command }));
      unsubscribe();
    }
    if (results.some((result) => !result.ok) || bus.dropped.appends) process.exitCode = 1;
    if (bus.dropped.appends) process.stderr.write(`Could not append ${bus.dropped.appends} stage events to ${logPath}\n`);
    if (flags.json) process.stdout.write(`${JSON.stringify(bus.recent, null, 2)}\n`);
    else process.stdout.write(`\n${results.filter((result) => result.ok).length}/${results.length} runs valid${logPath ? `, stage log at ${logPath}` : ""}\n`);
    return;
  }

  if (command === "replay") {
    const file = positional[1];
    if (!file) throw new Error("replay needs a stage log: solumbe-canvas replay .solumbe/canvas.jsonl");
    const speed = Number(flags.speed ?? (flags.serve ? 1 : 0));
    if (!Number.isFinite(speed) || speed < 0) throw new Error("--speed must be a finite non-negative number");
    const bus = new EventBus({ buffer: 5000 });
    /** @type {ReturnType<typeof createCanvasServer>|undefined} */
    let canvas;
    if (flags.serve) {
      canvas = createCanvasServer({ repo, bus });
      const { url } = await canvas.listen({ port: port() });
      process.stdout.write(`solumbe canvas on ${url}/diagnostics, replaying ${file}\n`);
    } else {
      bus.subscribe((event) => printStage(event));
    }
    const outcome = await replayLog(file, { bus, speed }).catch(async (error) => {
      await canvas?.close();
      throw error;
    });
    process.stdout.write(`\nreplayed ${outcome.replayed} stage events${outcome.skipped.length ? `, skipped ${outcome.skipped.length}` : ""}\n`);
    return;
  }

  if (command === "usage") {
    const bus = new EventBus({ buffer: 5000 });
    const file = flags.file ? String(flags.file) : usageLogPath();
    if (!fs.existsSync(file)) throw new Error(`no solumbe usage log at ${file}. Enable it with \`solumbe telemetry on\`.`);
    const mapped = replayUsage({ bus, file, limit: integerOption(flags.limit ?? 200, "--limit") });
    if (flags.serve) {
      const canvas = createCanvasServer({ repo, bus });
      const { url } = await canvas.listen({ port: port() });
      process.stdout.write(`solumbe canvas on ${url}/diagnostics, showing ${file}\n`);
    }

    const skipped = mapped.unmapped.unparseable + mapped.unmapped.newerSchema;
    if (skipped) process.stderr.write(`Skipped ${skipped} malformed or unsupported usage record(s)\n`);
    process.stdout.write(`mapped ${mapped.runs} solumbe command(s) from ${mapped.file}\n`);
    process.stdout.write("  tier, lane, tokens and cost are not recorded in that log and show as not measured\n");
    if (!flags.serve) for (const event of bus.recent.slice(-10)) printStage(event);
    return;
  }

  process.stdout.write(
    [
      `solumbe-canvas ${VERSION} — an observable surface for solumbe's own decisions`,
      "",
      "  serve   [--repo .] [--port 7801] [--data-dir directory] [--online|--offline] [--log file] [--demo] [--live [provider]] [--agents] [--auto-launch]",
      '  task    "<request>" [--port 7801] [--json]  start a saved task in the running Canvas workspace',
      '  emit    "<request>" [--repo .] [--log file] [--json] [--live [provider]]',
      "  demo    [--repo .] [--json] [--log file] [--live [provider]]  run the built-in request corpus",
      "  replay  <log.jsonl> [--speed 1] [--serve] [--port 7801]",
      "  import-log <log.jsonl> [--repo path] [--data-dir path]",
      "  usage   [--file ~/.solumbe/usage.jsonl] [--limit 200] [--serve] [--port 7801]",
      "  setup   [--yes] [--json]  install the solumbe CLI and register its MCP server where either is missing; changes nothing without --yes",
      "",
      "Analysis starts locally. The server remembers an explicit online-analysis preference; --offline resets it. Model execution lanes stay simulated unless --live (ANTHROPIC_API_KEY) or --live deepseek (DEEPSEEK_API_KEY) is enabled.",
      "",
    ].join("\n"),
  );
}

main().catch((error) => {
  process.stderr.write(`solumbe-canvas: ${error?.message ?? error}\n`);
  process.exitCode = 1;
});
