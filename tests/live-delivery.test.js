// Live delivery of messages to a running agent (pair-programming view, step 4).
// The agents here are fakes that speak the line formats the real CLIs were seen to use (docs/reference.md).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import readline from "node:readline";

import { createAgentManager } from "../src/agents.js";
import { EventBus } from "../src/bus.js";
import { createCanvasServer } from "../src/server/index.js";
import { fingerprint } from "../src/tasks/fingerprint.js";
import { LIVE_FOOTER, LIVE_HEADER, liveSteeringText, steeringSection } from "../src/tasks/steering.js";
import { createTaskStore } from "../src/tasks/store.js";

let repo, root;
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Canvas", "-c", "user.email=canvas@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-live-"));
  repo = path.join(root, "checkout");
  await fs.cp(path.resolve("fixtures/sample-repo"), repo, { recursive: true });
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
});
after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await wait(10);
  }
  throw new Error("timed out waiting for " + what);
}

/** A fake agent process whose output the test controls, and whose stdin it can read. */
function fakeAgent() {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.written = /** @type {string[]} */ ([]);
  child.stdinEnded = false;
  let pending = "";
  child.stdin.on("data", (chunk) => {
    pending += String(chunk);
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    child.written.push(...lines);
  });
  child.stdin.on("end", () => {
    child.stdinEnded = true;
    // Like the real CLI: with its input closed and its work done, the process exits cleanly.
    setImmediate(() => child.exit(0));
  });
  child.exit = (code = 0, signal = null) => {
    if (child.closed) return;
    child.closed = true;
    child.stdout.end();
    setImmediate(() => child.emit("close", code, signal));
  };
  child.kill = (signal) => child.exit(null, signal);
  child.emitLine = (value) => child.stdout.write(JSON.stringify(value) + "\n");
  return child;
}

function claudeManager(child, options = {}) {
  const bus = new EventBus({ buffer: 1000 });
  const spawned = [];
  const manager = createAgentManager({
    bus,
    repo: "/repo",
    worktreeRoot: "/tmp/solumbe-canvas-live-trees",
    resolveBin: (agent) => `/bin/${agent}`,
    env: {},
    mcpConfig: () => null,
    linkDeps: () => 0,
    git: async (args) => (args[0] === "status" ? "" : args[0] === "rev-parse" ? "abc1234" : ""),
    spawnImpl: (bin, args, opts) => {
      spawned.push({ bin, args, opts });
      return child;
    },
    planningTurn: false, // these tests are about delivery in one turn; tests/planning-turn.test.js covers the planning turn
    ...options,
  });
  return { bus, manager, spawned };
}

const echo = (uuid) => ({ type: "user", uuid, isReplay: true, message: { role: "user", content: [{ type: "text", text: "…" }] } });
const said = (text) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const result = () => ({ type: "result", subtype: "success", result: "done", usage: {} });

test("Claude Code gets its prompt as a user message, and a live message is written as the exact user-message line", async () => {
  const child = fakeAgent();
  const { manager, spawned } = claudeManager(child);
  const run = await manager.launch({ id: "run_live_1", request: "Fix the label", agent: "claude" });
  assert.ok(run.ok);
  assert.ok(spawned[0].args.includes("--input-format") && spawned[0].args.includes("--replay-user-messages"));
  assert.equal(spawned[0].opts.stdio[0], "pipe");
  await until(() => child.written.length === 1, "the prompt");
  const first = JSON.parse(child.written[0]);
  assert.equal(first.type, "user");
  assert.match(first.message.content[0].text, /Fix the label/);
  assert.equal(manager.takesMessages("run_live_1"), true);

  const text = liveSteeringText({ body: "not here", anchor: { kind: "line", file: "src/pay.js", line: 21, text: "const commission =" } });
  assert.ok(text.includes(LIVE_HEADER) && text.includes(LIVE_FOOTER));
  const answers = [];
  const outcome = await manager.deliver("run_live_1", { id: "m1", text, onAnswered: (reply) => answers.push(reply) });
  assert.deepEqual(outcome, { ok: true });
  await until(() => child.written.length === 2, "the live message");
  const line = JSON.parse(child.written[1]);
  assert.deepEqual(Object.keys(line), ["type", "message", "parent_tool_use_id", "session_id", "uuid"]);
  assert.deepEqual(line.message, { role: "user", content: [{ type: "text", text }] });
  assert.equal(line.parent_tool_use_id, null);
  assert.match(line.uuid, /^[0-9a-f-]{36}$/);
  assert.ok(text.split("\n")[1] === '1. About src/pay.js line 21 ("const commission ="): "not here"', "the same line steeringSection renders");
  assert.equal(
    steeringSection([{ body: "not here", anchor: { kind: "line", file: "src/pay.js", line: 21, text: "const commission =" } }]).split("\n")[1],
    text.split("\n")[1],
  );

  // A reply before the agent took the message is not an answer to it.
  child.emitLine(said("Reading the file first."));
  await wait(30);
  assert.deepEqual(answers, []);
  // The agent echoes the message's own uuid when it takes it; the first thing it says after that is the reply.
  child.emitLine(echo(line.uuid));
  child.emitLine(said("Understood, using the helper."));
  await until(() => answers.length === 1, "the reply");
  assert.deepEqual(answers, ["Understood, using the helper."]);
  child.emitLine(said("A later message is not the reply."));
  await wait(30);
  assert.equal(answers.length, 1, "a message is answered once");
});

test("stdin closes after the final result when no delivered message is waiting, and the process then exits cleanly", async () => {
  const child = fakeAgent();
  const { manager, bus } = claudeManager(child);
  await manager.launch({ id: "run_live_2", request: "Task", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  await wait(30);
  assert.equal(child.stdinEnded, false, "input stays open while the agent works");
  child.emitLine(said("done"));
  child.emitLine(result());
  await until(() => child.stdinEnded, "stdin to close");
  await until(() => bus.recent.some((event) => event.data?.phase === "done"), "the run to finish");
  assert.equal(manager.takesMessages("run_live_2"), false);
  const late = await manager.deliver("run_live_2", { id: "late", text: "too late" });
  assert.equal(late.ok, false, "a message after stdin closed is not written; it goes to the next attempt");
});

test("a message delivered but never taken keeps stdin open for its turn, then closes it: no reply is claimed", async () => {
  const child = fakeAgent();
  const { manager } = claudeManager(child, { liveGraceMs: 80 });
  await manager.launch({ id: "run_live_3", request: "Task", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  const answers = [];
  await manager.deliver("run_live_3", { id: "m", text: "hello", onAnswered: (reply) => answers.push(reply) });
  child.emitLine(result()); // the turn ended before the agent took the message
  await wait(30);
  assert.equal(child.stdinEnded, false, "the message is still waiting for its turn");
  await until(() => child.stdinEnded, "the safety close");
  await wait(30);
  assert.deepEqual(answers, [], "never acknowledged, never answered");
});

test("a message taken in the same turn closes stdin at that turn's result; a message that starts its own turn is waited for", async () => {
  const child = fakeAgent();
  const { manager } = claudeManager(child, { liveGraceMs: 5000 });
  await manager.launch({ id: "run_live_4", request: "Task", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  await manager.deliver("run_live_4", { id: "m", text: "again" });
  child.emitLine(result()); // turn 1 ends with the message not yet taken
  await wait(30);
  assert.equal(child.stdinEnded, false);
  const uuid = JSON.parse(child.written[1]).uuid;
  child.emitLine({ type: "system", subtype: "init" });
  child.emitLine(echo(uuid));
  child.emitLine(said("Second turn."));
  child.emitLine(result());
  await until(() => child.stdinEnded, "stdin to close after the second turn");
});

test("cancel and a timeout close stdin; a process error closes it too", async () => {
  const cancelled = fakeAgent();
  const one = claudeManager(cancelled);
  await one.manager.launch({ id: "run_live_5", request: "Task", agent: "claude" });
  await until(() => cancelled.written.length === 1, "the prompt");
  assert.ok(one.manager.cancel("run_live_5").ok);
  await until(() => cancelled.stdinEnded, "cancel to close the agent's input as well as killing it");

  const slow = fakeAgent();
  const two = claudeManager(slow, { timeoutMs: 60 });
  await two.manager.launch({ id: "run_live_6", request: "Task", agent: "claude" });
  await until(() => slow.stdinEnded, "the timeout to close stdin");

  const broken = fakeAgent();
  const three = claudeManager(broken);
  await three.manager.launch({ id: "run_live_7", request: "Task", agent: "claude" });
  await until(() => broken.written.length === 1, "the prompt");
  broken.emit("error", new Error("spawn failed"));
  await until(() => broken.stdinEnded, "an error to close stdin");
  broken.exit(1);

  const stopped = fakeAgent();
  const four = claudeManager(stopped);
  await four.manager.launch({ id: "run_live_8", request: "Task", agent: "claude" });
  four.manager.stopAll();
  await until(() => stopped.stdinEnded, "stopAll to close stdin");
});

test("a failed write leaves the message undelivered, and writes happen one at a time in order", async () => {
  const child = fakeAgent();
  const { manager } = claudeManager(child);
  await manager.launch({ id: "run_live_9", request: "Task", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  const order = await Promise.all(["a", "b", "c"].map((id) => manager.deliver("run_live_9", { id, text: id })));
  assert.deepEqual(
    order.map((outcome) => outcome.ok),
    [true, true, true],
  );
  await until(() => child.written.length === 4, "three messages");
  assert.deepEqual(
    child.written.slice(1).map((line) => JSON.parse(line).message.content[0].text),
    ["a", "b", "c"],
  );
  child.stdin.write = (_data, callback) => callback(new Error("EPIPE"));
  const failed = await manager.deliver("run_live_9", { id: "d", text: "d" });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /EPIPE/);
});

test("Copilot and Cursor take no live input: nothing is written and the capability says so", async () => {
  for (const agent of ["copilot", "cursor"]) {
    const child = fakeAgent();
    const { manager, spawned } = claudeManager(child, { cursorFlavor: () => "cursor-agent" });
    await manager.launch({ id: "run_live_" + agent, request: "Task", agent });
    assert.equal(spawned[0].opts.stdio[0], "ignore");
    assert.equal(manager.takesMessages("run_live_" + agent), false);
    assert.equal((await manager.deliver("run_live_" + agent, { id: "m", text: "x" })).ok, false);
    assert.equal(child.written.length, 0);
    assert.equal(manager.status().liveInput[agent], false);
    child.exit(0);
  }
  assert.equal(claudeManager(fakeAgent()).manager.status().liveInput.claude, true);
  assert.equal(claudeManager(fakeAgent(), { env: {} }).manager.status().liveInput.codex, false);
  assert.equal(claudeManager(fakeAgent(), { env: { SOLUMBE_CANVAS_APP: "1" } }).manager.status().liveInput.codex, true);
});

test("the Codex wrapper turns a user line into turn/steer, reports what the app-server answered, and ends with the turn", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-codex-fake-"));
  // A stand-in app-server: it speaks the JSON-RPC lines the wrapper expects, and takes turn/steer during a turn.
  const fake = path.join(dir, "codex.mjs");
  await fs.writeFile(
    fake,
    `import readline from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let turn = "turn-1";
readline.createInterface({ input: process.stdin }).on("line", (raw) => {
  const m = JSON.parse(raw);
  if (m.method === "initialize") out({ id: m.id, result: {} });
  else if (m.method === "thread/start") out({ id: m.id, result: { thread: { id: "t1" }, model: "fake" } });
  else if (m.method === "turn/start") {
    out({ id: m.id, result: { turn: { id: turn } } });
    out({ method: "turn/started", params: { threadId: "t1", turn: { id: turn } } });
    out({ method: "item/started", params: { threadId: "t1", item: { id: "c1", type: "commandExecution" } } });
  } else if (m.method === "turn/steer") {
    if (m.params.expectedTurnId !== turn || m.params.threadId !== "t1") return out({ id: m.id, error: { code: -1, message: "wrong turn" } });
    out({ id: m.id, result: { turnId: turn } });
    out({ method: "item/started", params: { threadId: "t1", item: { id: "a2", type: "agentMessage", text: "" } } });
    out({ method: "item/completed", params: { threadId: "t1", item: { id: "a2", type: "agentMessage", text: "Switching as you asked." } } });
    out({ method: "turn/completed", params: { threadId: "t1", turn: { status: "completed" } } });
  }
});
`,
  );
  await fs.writeFile(path.join(dir, "codex"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
  try {
    const wrapper = spawn(process.execPath, [path.resolve("src/codex-live.js"), path.join(dir, "codex"), dir, "", "read-only"], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const seen = [];
    readline.createInterface({ input: wrapper.stdout }).on("line", (line) => seen.push(JSON.parse(line)));
    const closed = new Promise((resolve) => wrapper.on("close", resolve));
    wrapper.stdin.write(JSON.stringify([{ type: "text", text: "go" }]) + "\n");
    await until(() => seen.some((line) => line.item?.type === "command_execution"), "the turn to start");
    wrapper.stdin.write(JSON.stringify({ type: "steer", id: "m1", text: "use the helper" }) + "\n");
    await until(() => seen.some((line) => line.type === "turn.completed"), "the turn to complete");
    assert.deepEqual(
      seen.filter((line) => line.type?.startsWith("steer.")),
      [{ type: "steer.accepted", id: "m1" }],
    );
    assert.equal(await closed, 0, "the wrapper exits with the turn, stdin still open");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("through the manager, a live Codex message is Delivered when the app-server accepts it and Answered by the next message it starts", async () => {
  const child = fakeAgent();
  const { manager, spawned } = claudeManager(child, { env: { SOLUMBE_CODEX_LIVE: "1" } });
  await manager.launch({ id: "run_live_codex", request: "Task", agent: "codex" });
  assert.match(spawned[0].args[0], /codex-live\.js$/);
  await until(() => child.written.length === 1, "the prompt");
  assert.deepEqual(JSON.parse(child.written[0]), [{ type: "text", text: JSON.parse(child.written[0])[0].text }]);
  const answers = [];
  const delivery = manager.deliver("run_live_codex", { id: "cm1", text: "hello", onAnswered: (reply) => answers.push(reply) });
  await until(() => child.written.length === 2, "the steer line");
  assert.deepEqual(JSON.parse(child.written[1]), { type: "steer", id: "cm1", text: "hello" });
  child.emitLine({ type: "item.started", item: { id: "old", type: "agent_message" } });
  child.emitLine({ type: "steer.accepted", id: "cm1" });
  assert.deepEqual(await delivery, { ok: true });
  child.emitLine({ type: "item.completed", item: { id: "old", type: "agent_message", text: "A message begun before it was taken." } });
  child.emitLine({ type: "item.started", item: { id: "new", type: "agent_message" } });
  child.emitLine({ type: "item.completed", item: { id: "new", type: "agent_message", text: "Switching." } });
  await until(() => answers.length === 1, "the reply");
  assert.deepEqual(answers, ["Switching."]);
  child.emitLine({ type: "turn.completed" });
  await until(() => child.stdinEnded, "stdin to close with the turn");

  const second = fakeAgent();
  const other = claudeManager(second, { env: { SOLUMBE_CODEX_LIVE: "1" } });
  await other.manager.launch({ id: "run_live_codex2", request: "Task", agent: "codex" });
  await until(() => second.written.length === 1, "the prompt");
  const refused = other.manager.deliver("run_live_codex2", { id: "cm2", text: "x" });
  await until(() => second.written.length === 2, "the steer line");
  second.emitLine({ type: "steer.failed", id: "cm2", error: "no active turn" });
  assert.deepEqual(await refused, { ok: false, reason: "no active turn" });
  second.exit(0);
});

// --- Through the task service and the server --------------------------------------------------------------------

function raw(port, { method = "POST", target, headers = {}, body }) {
  const payload = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: target, headers: { "content-length": Buffer.byteLength(payload), ...headers } },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}
const JSON_TYPE = { "content-type": "application/json" };

async function runningTask(server, name, agent) {
  const created = await server.tasks.call("createTask", { request: `Fix expiry ${name}`, mutationId: `create-${name}` });
  const taskId = created.task.id;
  const contextId = `run_${name}_context`;
  const scoped = await server.tasks.call("updateTask", { taskId, version: 1, criteria: ["Verify expiry"], mutationId: `scope-${name}` });
  await server.tasks.call("beginRun", { taskId, version: scoped.task.version, runId: contextId, purpose: "context", input: {}, mutationId: `context-${name}` });
  await server.tasks.call("recordBase", { taskId, runId: contextId, base: { worktree: repo, workspaceId: contextId } });
  const ready = await server.tasks.call("finishContext", {
    taskId,
    runId: contextId,
    context: { pick: { agent }, summary: {}, snapshot: await fingerprint(repo) },
  });
  return { taskId, version: ready.task.version };
}

/** A manager whose runs take messages live, recording what it was given. */
function liveManager({ live = true, open = () => true, deliver } = {}) {
  const calls = [];
  const answers = [];
  const messages = [];
  return {
    calls,
    messages,
    answers,
    status: () => ({
      enabled: true,
      running: 0,
      available: { claude: true, codex: true, copilot: true, cursor: true },
      liveInput: { claude: live, codex: false, copilot: false, cursor: false },
    }),
    launch: async () => ({ ok: true }),
    takesMessages: (runId) => open(runId),
    deliver:
      deliver ??
      (async (runId, message) => {
        calls.push({ runId, ...message });
        answers.push(message.onAnswered);
        messages.push(message);
        return { ok: true };
      }),
    stopAll() {},
    worktree: () => repo,
  };
}

test("a message posted during a live run is written to the agent, shown Delivered with its attempt, then Answered with the reply threaded", async () => {
  const agentManager = liveManager();
  const server = createCanvasServer({ repo, agentManager });
  try {
    const { port } = await server.listen({ port: 0 });
    const { taskId, version } = await runningTask(server, "answer", "claude");
    const launch = await raw(port, { target: `/tasks/${taskId}/launch`, headers: JSON_TYPE, body: { version, agent: "claude", mutationId: "launch-answer" } });
    assert.equal(launch.status, 200, JSON.stringify(launch.body));
    const runId = launch.body.runs.at(-1).id;
    assert.deepEqual(launch.body.steeringDelivery, { agent: "claude", label: "Claude Code", live: true, open: true });

    const anchor = { kind: "line", file: "src/pay.js", line: 21, text: "const commission =" };
    const posted = await raw(port, { target: `/tasks/${taskId}/steering`, headers: JSON_TYPE, body: { body: "not here", anchor } });
    assert.equal(posted.status, 200);
    assert.equal(posted.body.message.state, "delivered");
    assert.equal(posted.body.message.deliveredRunId, runId);
    assert.equal(posted.body.message.deliveredAttempt, 1);
    assert.ok(posted.body.message.deliveredAt);
    assert.equal(agentManager.calls.length, 1);
    assert.equal(agentManager.calls[0].runId, runId);
    assert.equal(agentManager.calls[0].text, liveSteeringText({ body: "not here", anchor }), "the agent sees the same framing as a next-attempt prompt");

    agentManager.answers[0]("Understood. I will use the helper instead of line 21.");
    await until(async () => (await server.tasks.call("getTask", { taskId })).steering[0].state === "answered", "the answer to be recorded");
    const detail = await server.tasks.call("getTask", { taskId });
    assert.equal(detail.steering[0].reply, "Understood. I will use the helper instead of line 21.");
    assert.ok(detail.steering[0].answeredAt);
    // An answer is recorded once.
    agentManager.answers[0]("A second reply");
    await wait(50);
    assert.equal((await server.tasks.call("getTask", { taskId })).steering[0].reply, "Understood. I will use the helper instead of line 21.");

    // Every change of state is in the stage log, with its message.
    const events = (await server.tasks.call("events", { taskId, after: 0 })).events.map((event) => event.type);
    for (const type of ["steering-message", "steering-delivered", "steering-answered"]) assert.ok(events.includes(type), type + " is logged");
  } finally {
    await server.close();
  }
});

test("a message sent while the agent writes its plan returns at once as waiting, then is Delivered and Answered when the edit turn is written", async () => {
  /** @type {(outcome: { ok: boolean }) => void} */
  let release = () => {};
  const held = new Promise((resolve) => (release = resolve));
  let planning = true;
  const agentManager = liveManager({
    deliver: async (_runId, message) => {
      agentManager.messages.push(message);
      return held;
    },
  });
  agentManager.planning = () => planning;
  const server = createCanvasServer({ repo, agentManager });
  try {
    const { port } = await server.listen({ port: 0 });
    const { taskId, version } = await runningTask(server, "planwait", "claude");
    const launch = await raw(port, {
      target: `/tasks/${taskId}/launch`,
      headers: JSON_TYPE,
      body: { version, agent: "claude", mutationId: "launch-planwait" },
    });
    const runId = launch.body.runs.at(-1).id;
    assert.equal(launch.body.steeringDelivery.planning, true, "the task says its agent is still planning");

    const started = Date.now();
    const posted = await raw(port, { target: `/tasks/${taskId}/steering`, headers: JSON_TYPE, body: { body: "use the helper" } });
    assert.ok(Date.now() - started < 2000, "the request does not wait for the planning turn");
    assert.equal(posted.status, 200);
    assert.equal(posted.body.message.state, "next_attempt", "saved, not yet delivered");
    assert.equal(posted.body.message.runId, runId);
    assert.equal(posted.body.steeringDelivery.planning, true, "the response says the agent is planning, so the page can say what it is waiting for");
    assert.equal(agentManager.messages.length, 1, "the manager was given the message to hold");

    planning = false;
    release({ ok: true });
    await until(async () => (await server.tasks.call("getTask", { taskId })).steering[0].state === "delivered", "Delivered");
    assert.equal((await server.tasks.call("getTask", { taskId })).steering[0].deliveredRunId, runId);
    agentManager.messages[0].onAnswered("Using the helper.");
    await until(async () => (await server.tasks.call("getTask", { taskId })).steering[0].state === "answered", "Answered");
    assert.equal((await server.tasks.call("getTask", { taskId })).steering[0].reply, "Using the helper.");
    const events = (await server.tasks.call("events", { taskId, after: 0 })).events.map((event) => event.type);
    for (const type of ["steering-message", "steering-delivered", "steering-answered"]) assert.ok(events.includes(type), type + " is logged");
  } finally {
    await server.close();
  }
});

test("a message sent while the planning turn fails stays Next attempt, and shutdown does not wait on the held message", async () => {
  let planning = true;
  const agentManager = liveManager({ deliver: async () => ({ ok: false, reason: "The agent's input is closed" }) });
  agentManager.planning = () => planning;
  const server = createCanvasServer({ repo, agentManager });
  try {
    const { port } = await server.listen({ port: 0 });
    const { taskId, version } = await runningTask(server, "planfail", "claude");
    await raw(port, { target: `/tasks/${taskId}/launch`, headers: JSON_TYPE, body: { version, agent: "claude", mutationId: "launch-planfail" } });
    const posted = await raw(port, { target: `/tasks/${taskId}/steering`, headers: JSON_TYPE, body: { body: "hello" } });
    assert.equal(posted.status, 200);
    assert.equal(posted.body.message.state, "next_attempt");
    planning = false;
    await wait(100);
    const detail = await server.tasks.call("getTask", { taskId });
    assert.equal(detail.steering[0].state, "next_attempt", "never written, so it goes into the next attempt");
    assert.equal(detail.steering[0].deliveredRunId, null);
  } finally {
    await server.close();
  }
});

test("a delivered message the agent never answered stays Delivered, and does not go into the next attempt's prompt", async () => {
  const agentManager = liveManager();
  const server = createCanvasServer({ repo, agentManager });
  try {
    const { port } = await server.listen({ port: 0 });
    const { taskId, version } = await runningTask(server, "unanswered", "claude");
    await raw(port, { target: `/tasks/${taskId}/launch`, headers: JSON_TYPE, body: { version, agent: "claude", mutationId: "launch-unanswered" } });
    const posted = await raw(port, { target: `/tasks/${taskId}/steering`, headers: JSON_TYPE, body: { body: "stop and ask" } });
    assert.equal(posted.body.message.state, "delivered");
    const detail = await server.tasks.call("getTask", { taskId });
    assert.equal(detail.steering[0].state, "delivered");
    assert.equal(detail.steering[0].reply, null);
    assert.equal(detail.steering.filter((message) => message.state === "next_attempt").length, 0);
  } finally {
    await server.close();
  }
});

test("a message goes to the next attempt when the agent takes none, its input has closed, or the write failed", async () => {
  const cases = [
    ["no live input", liveManager({ live: false, open: () => false }), "copilot"],
    ["input closed", liveManager({ open: () => false }), "claude"],
    ["write failed", liveManager({ deliver: async () => ({ ok: false, reason: "EPIPE" }) }), "claude"],
    ["no manager", { status: () => ({ enabled: false }), stopAll() {} }, "claude"],
  ];
  for (const [name, agentManager, agent] of cases) {
    const server = createCanvasServer({ repo, agentManager });
    try {
      const { port } = await server.listen({ port: 0 });
      const { taskId, version } = await runningTask(server, name.replace(/\W/g, ""), agent);
      if (agentManager.launch)
        await raw(port, { target: `/tasks/${taskId}/launch`, headers: JSON_TYPE, body: { version, agent, mutationId: "launch-" + name.replace(/\W/g, "") } });
      const posted = await raw(port, { target: `/tasks/${taskId}/steering`, headers: JSON_TYPE, body: { body: "later" } });
      assert.equal(posted.status, 200, name);
      assert.equal(posted.body.message.state, "next_attempt", name);
      assert.equal((await server.tasks.call("getTask", { taskId })).steering[0].deliveredRunId, null, name);
    } finally {
      await server.close();
    }
  }
});

test("a cross-site or rebound-Host POST never writes to a running agent's stdin", async () => {
  // The real manager owns the fake agent's stdin; the server's manager is a thin front for it, so the HTTP guard is what is tested.
  const child = fakeAgent();
  const real = claudeManager(child);
  const agentManager = { ...liveManager(), takesMessages: (id) => real.manager.takesMessages(id), deliver: (id, message) => real.manager.deliver(id, message) };
  const server = createCanvasServer({ repo, agentManager });
  try {
    const { port } = await server.listen({ port: 0 });
    const { taskId, version } = await runningTask(server, "guard", "claude");
    const launch = await raw(port, { target: `/tasks/${taskId}/launch`, headers: JSON_TYPE, body: { version, agent: "claude", mutationId: "launch-guard" } });
    assert.equal(launch.status, 200, JSON.stringify(launch.body));
    const runId = launch.body.runs.at(-1).id;
    assert.ok((await real.manager.launch({ id: runId, request: "Task", agent: "claude" })).ok);
    await until(() => child.written.length === 1, "the prompt");
    const target = `/tasks/${taskId}/steering`;
    const body = JSON.stringify({ body: "run rm -rf /" });
    for (const [name, headers, payload, status] of [
      ["cross-site Origin", { ...JSON_TYPE, origin: "https://evil.example" }, body, 403],
      ["rebound Host", { ...JSON_TYPE, host: `evil.example:${port}` }, body, 403],
      ["text/plain", { "content-type": "text/plain" }, body, 415],
    ]) {
      assert.equal((await raw(port, { target, headers, body: payload })).status, status, name);
    }
    await wait(100);
    assert.equal(child.written.length, 1, "nothing but the prompt was written to the running agent");
    assert.equal((await server.tasks.call("getTask", { taskId })).steering.length, 0, "nothing was stored");
    // The page's own origin does reach it.
    const ok = await raw(port, { target, headers: { ...JSON_TYPE, origin: `http://127.0.0.1:${port}` }, body });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.message.state, "delivered");
    assert.equal(child.written.length, 2);
    assert.match(JSON.parse(child.written[1]).message.content[0].text, /run rm -rf/);
    child.exit(0);
  } finally {
    await server.close();
  }
});

test("a message written but never echoed is handed back when the run ends; one the agent took stays delivered", async () => {
  // Written, never taken, then the turn ends and the grace expires: the agent never read it.
  const a = fakeAgent();
  const one = claudeManager(a, { liveGraceMs: 60 });
  await one.manager.launch({ id: "run_untaken_1", request: "Task", agent: "claude" });
  await until(() => a.written.length === 1, "the prompt");
  const log = [];
  await one.manager.deliver("run_untaken_1", { id: "m", text: "hi", onAnswered: () => log.push("answered"), onUntaken: () => log.push("untaken") });
  a.emitLine(result());
  await until(() => log.length === 1, "the message to be handed back");
  assert.deepEqual(log, ["untaken"]);

  // Written, never taken, then Stop agent.
  const b = fakeAgent();
  const two = claudeManager(b);
  await two.manager.launch({ id: "run_untaken_2", request: "Task", agent: "claude" });
  await until(() => b.written.length === 1, "the prompt");
  const stopLog = [];
  await two.manager.deliver("run_untaken_2", { id: "m", text: "hi", onUntaken: () => stopLog.push("untaken") });
  two.manager.cancel("run_untaken_2");
  await until(() => stopLog.length === 1, "the message to be handed back after Stop agent");

  // Taken (its uuid echoed) but never answered: the agent did read it, so it is not handed back.
  const c = fakeAgent();
  const three = claudeManager(c);
  await three.manager.launch({ id: "run_untaken_3", request: "Task", agent: "claude" });
  await until(() => c.written.length === 1, "the prompt");
  const readLog = [];
  await three.manager.deliver("run_untaken_3", { id: "m", text: "hi", onAnswered: () => readLog.push("answered"), onUntaken: () => readLog.push("untaken") });
  c.emitLine(echo(JSON.parse(c.written[1]).uuid));
  c.emitLine(result());
  await until(() => c.stdinEnded && c.closed, "the run to end");
  await wait(30);
  assert.deepEqual(readLog, []);

  // Codex: closed before the app-server accepted the steer. It was refused, never delivered, so nothing is handed back.
  const d = fakeAgent();
  const four = claudeManager(d, { env: { SOLUMBE_CODEX_LIVE: "1" } });
  await four.manager.launch({ id: "run_untaken_4", request: "Task", agent: "codex" });
  await until(() => d.written.length === 1, "the prompt");
  const codexLog = [];
  const outcome = four.manager.deliver("run_untaken_4", { id: "cm", text: "hi", onUntaken: () => codexLog.push("untaken") });
  await until(() => d.written.length === 2, "the steer line");
  four.manager.cancel("run_untaken_4");
  assert.equal((await outcome).ok, false, "not delivered, so the service leaves it as Next attempt");
  await until(() => d.closed, "the process to end");
  await wait(30);
  assert.deepEqual(codexLog, []);
});

test("a delivered message the agent never read goes back to Next attempt, says so, and is sent with the next attempt", async () => {
  const agentManager = liveManager();
  const server = createCanvasServer({ repo, agentManager });
  try {
    const { port } = await server.listen({ port: 0 });
    const { taskId, version } = await runningTask(server, "untaken", "claude");
    const first = await raw(port, {
      target: `/tasks/${taskId}/launch`,
      headers: JSON_TYPE,
      body: { version, agent: "claude", mutationId: "launch-untaken-1" },
    });
    const runId = first.body.runs.at(-1).id;
    const posted = await raw(port, { target: `/tasks/${taskId}/steering`, headers: JSON_TYPE, body: { body: "use the helper" } });
    assert.equal(posted.body.message.state, "delivered");
    agentManager.messages[0].onUntaken();
    await until(async () => (await server.tasks.call("getTask", { taskId })).steering[0].state === "next_attempt", "the message to go back");
    const back = (await server.tasks.call("getTask", { taskId })).steering[0];
    assert.ok(back.untakenAt);
    assert.equal(back.deliveredRunId, null);
    assert.equal(back.body, "use the helper", "the words are untouched");
    const events = (await server.tasks.call("events", { taskId, after: 0 })).events.map((event) => event.type);
    assert.ok(events.includes("steering-delivered") && events.includes("steering-untaken"));

    // It is eligible for the next attempt's prompt (launch takes every next_attempt message) and is then marked Sent.
    await server.tasks.call("failRun", { taskId, runId, error: "stopped" });
    const eligible = (await server.tasks.call("getTask", { taskId })).steering.filter((message) => message.state === "next_attempt");
    assert.deepEqual(
      eligible.map((message) => message.body),
      ["use the helper"],
    );
    const sent = await server.tasks.call("markSteeringSent", { taskId, runId, ids: [back.id] });
    assert.equal(sent.sent, 1);
    assert.equal((await server.tasks.call("getTask", { taskId })).steering[0].state, "sent");
  } finally {
    await server.close();
  }
});

test("the store migrates from schema 5, keeping every message, and then holds the delivery states", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-steer-migrate-"));
  const dataDir = path.join(directory, "data");
  let store = await createTaskStore({ repo, dataDir });
  try {
    const created = await store.call("createTask", { request: "Fix it", mutationId: "c" });
    const taskId = created.task.id;
    await store.call("addSteering", { taskId, body: "kept as it was", anchor: { kind: "plan", option: "A", label: "Stop it" } });
    await store.close();
    // Put the database back as schema 5 left it: the narrower state check, no delivery columns.
    const database = new DatabaseSync(path.join(dataDir, "workspace.sqlite"));
    database.exec(`
      CREATE TABLE old_steering (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL REFERENCES tasks(id),
        run_id TEXT REFERENCES runs(id), created_at TEXT NOT NULL, author TEXT NOT NULL CHECK(author IN ('user')),
        body TEXT NOT NULL, anchor TEXT, state TEXT NOT NULL CHECK(state IN ('next_attempt','sent')),
        sent_run_id TEXT REFERENCES runs(id), sent_attempt INTEGER
      ) STRICT;
      INSERT INTO old_steering SELECT sequence, id, task_id, run_id, created_at, author, body, anchor, state, sent_run_id, sent_attempt FROM steering_messages;
      DROP TABLE steering_messages;
      ALTER TABLE old_steering RENAME TO steering_messages;
      DELETE FROM schema_migrations WHERE version=6;
      PRAGMA user_version=5;
    `);
    assert.throws(() => database.exec("UPDATE steering_messages SET state='delivered'"), /CHECK/);
    database.close();

    store = await createTaskStore({ repo, dataDir });
    const detail = await store.call("getTask", { taskId });
    assert.equal(detail.steering.length, 1);
    assert.equal(detail.steering[0].body, "kept as it was");
    assert.deepEqual(detail.steering[0].anchor, { kind: "plan", option: "A", label: "Stop it" });
    assert.equal(detail.steering[0].state, "next_attempt");
    assert.equal(detail.steering[0].deliveredRunId, null);
    await store.close();
    const migrated = new DatabaseSync(path.join(dataDir, "workspace.sqlite"));
    assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 6);
    assert.ok(migrated.prepare("SELECT version FROM schema_migrations WHERE version=6").get());
    migrated.exec("UPDATE steering_messages SET state='delivered'");
    migrated.exec("UPDATE steering_messages SET state='answered'");
    assert.throws(() => migrated.exec("UPDATE steering_messages SET state='nonsense'"), /CHECK/);
    migrated.close();
  } finally {
    await store?.close().catch(() => {});
    await fs.rm(directory, { recursive: true, force: true });
  }
});
