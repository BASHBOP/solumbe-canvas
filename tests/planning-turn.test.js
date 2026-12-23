// The plan as a turn of its own (pair-programming view, step 5 follow-up). The agents here are fakes that speak the line
// formats the real CLIs were seen to use (docs/reference.md); the real Claude Code run is reported with the change.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import readline from "node:readline";

import { createAgentManager } from "../src/agents.js";
import { EventBus } from "../src/bus.js";
import { EDIT_INSTRUCTION, EDIT_INSTRUCTION_NO_PLAN, PLAN_INSTRUCTION, PLANNING_INSTRUCTION } from "../src/plan.js";
import { buildPhases } from "../public/plan-phases.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await wait(10);
  }
  throw new Error("timed out waiting for " + what);
}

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

function manager(child, options = {}) {
  const bus = new EventBus({ buffer: 1000 });
  const spawned = [];
  const created = createAgentManager({
    bus,
    repo: "/repo",
    worktreeRoot: "/tmp/solumbe-canvas-planturn-trees",
    resolveBin: (agent) => `/bin/${agent}`,
    env: {},
    mcpConfig: () => null,
    linkDeps: () => 0,
    git: async (args) => (args[0] === "status" ? "" : args[0] === "rev-parse" ? "abc1234" : ""),
    spawnImpl: (bin, args, opts) => {
      spawned.push({ bin, args, opts });
      return child;
    },
    ...options,
  });
  return { bus, manager: created, spawned };
}

const echo = (uuid) => ({ type: "user", uuid, isReplay: true, message: { role: "user", content: [{ type: "text", text: "…" }] } });
const said = (text) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const tool = (id, name, input) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const toolDone = (id) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const result = (text = "done", usage = {}) => ({ type: "result", subtype: "success", result: text, usage });
const PLAN = [
  "```plan",
  "problem: the label is wrong",
  "option A: change the string | trade-off: small, local",
  "chosen: A — it is the smallest change",
  "files: src/label.js",
  "```",
].join("\n");
const textOf = (line) => JSON.parse(line).message.content[0].text;
const run = (bus, id) => ({ id, events: bus.recent.filter((event) => event.id === id) });

test("Claude Code's first message asks for the plan only; the edit turn follows its result, and stdin closes only after the edit turn's result", async () => {
  const child = fakeAgent();
  const { manager: agents, bus, spawned } = manager(child);
  assert.ok((await agents.launch({ id: "run_pt_1", request: "Fix the label", agent: "claude" })).ok);
  await until(() => child.written.length === 1, "the planning prompt");
  const first = textOf(child.written[0]);
  assert.match(first, /Fix the label/);
  assert.ok(first.includes(PLANNING_INSTRUCTION), "the plan-only instruction");
  assert.match(first, /Do not edit any file yet/);
  assert.ok(!first.includes(PLAN_INSTRUCTION), "not the single-prompt instruction");
  assert.ok(!first.includes("Finish with a short summary"), "the closing instructions wait for the edit turn");
  assert.ok(spawned[0].args.includes("--input-format"));

  child.emitLine(said(PLAN));
  child.emitLine(result("PLAN TURN RESULT", { input_tokens: 100, output_tokens: 20 }));
  await until(() => child.written.length === 2, "the edit turn");
  await wait(30);
  assert.equal(child.stdinEnded, false, "the planning turn's result does not close stdin");
  const edit = textOf(child.written[1]);
  assert.ok(edit.startsWith(EDIT_INSTRUCTION), "the edit turn follows the plan");
  assert.match(edit, /Finish with a short summary/);
  assert.equal(JSON.parse(child.written[1]).type, "user");

  child.emitLine(tool("t1", "Edit", { file_path: "/tmp/solumbe-canvas-planturn-trees/run_pt_1/src/label.js" }));
  child.emitLine(toolDone("t1"));
  child.emitLine(said("Changed the label."));
  child.emitLine(result("EDIT TURN RESULT", { input_tokens: 150, output_tokens: 30 }));
  await until(() => child.stdinEnded, "stdin to close after the edit turn");
  await until(() => bus.recent.some((event) => event.data?.phase === "done"), "the run to finish");
  const done = bus.recent.find((event) => event.data?.phase === "done");
  assert.equal(done.data.result, "EDIT TURN RESULT", "the report is the edit turn's, not the planning turn's");
  assert.equal(child.written.length, 2, "nothing else was written");
  assert.deepEqual(done.data.usage, { inputTokens: 250, outputTokens: 50 }, "tokens add up across the planning turn and the edit turn");
});

test("the plan the planning turn wrote is the run's plan in the timeline, marked as its own turn", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await agents.launch({ id: "run_pt_2", request: "Fix the label", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  child.emitLine({ type: "system", subtype: "init", model: "m" });
  child.emitLine(tool("r1", "Read", { file_path: "src/label.js" }));
  child.emitLine(toolDone("r1"));
  child.emitLine(said(PLAN));
  child.emitLine(result("plan"));
  await until(() => child.written.length === 2, "the edit turn");
  child.emitLine(tool("e1", "Edit", { file_path: "src/label.js" }));
  child.emitLine(toolDone("e1"));
  child.emitLine(result("edited"));
  await until(() => bus.recent.some((event) => event.data?.phase === "done"), "the run to finish");
  const model = buildPhases(run(bus, "run_pt_2"));
  assert.equal(model.plan.state, "written");
  assert.equal(model.plan.problem, "the label is wrong");
  assert.deepEqual(model.plan.files, ["src/label.js"]);
  assert.equal(model.plan.planningTurn, true);
  assert.equal(model.plan.askedInPlanningTurn, true);
  assert.equal(model.plan.late, false, "the plan came before the first edit");
  assert.equal(model.plan.editedInPlanningTurn, false);
  const start = bus.recent.find((event) => event.data?.phase === "running");
  assert.equal(start.data.planningTurn, true);
});

test("a planning turn with no readable plan still gets its edit turn, once, and the timeline shows the gap", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await agents.launch({ id: "run_pt_3", request: "Fix the label", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  child.emitLine(said("I looked at it and will just do it."));
  child.emitLine(result("no plan"));
  await until(() => child.written.length === 2, "the edit turn");
  assert.ok(textOf(child.written[1]).startsWith(EDIT_INSTRUCTION_NO_PLAN));
  child.emitLine(tool("e1", "Edit", { file_path: "src/label.js" }));
  child.emitLine(toolDone("e1"));
  child.emitLine(result("edited"));
  await until(() => child.stdinEnded, "stdin to close");
  await wait(30);
  assert.equal(child.written.length, 2, "no retry, no third message");
  const model = buildPhases(run(bus, "run_pt_3"));
  assert.equal(model.plan.state, "none", "no plan is written for the agent");
  assert.equal(model.plan.askedInPlanningTurn, true);
});

test("an unreadable plan block is also sent on to the edit turn, and reads as unreadable", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await agents.launch({ id: "run_pt_4", request: "Fix the label", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  child.emitLine(said("```plan\nnothing useful\n```"));
  child.emitLine(result("plan"));
  await until(() => child.written.length === 2, "the edit turn");
  assert.ok(textOf(child.written[1]).startsWith(EDIT_INSTRUCTION_NO_PLAN));
  child.emitLine(result("edited"));
  await until(() => bus.recent.some((event) => event.data?.phase === "done"), "the run to finish");
  assert.equal(buildPhases(run(bus, "run_pt_4")).plan.state, "unreadable");
});

test("an agent that edits during the planning turn is not blocked, and its plan is marked late", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await agents.launch({ id: "run_pt_5", request: "Fix the label", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  child.emitLine(tool("e1", "Edit", { file_path: "src/label.js" }));
  child.emitLine(toolDone("e1"));
  child.emitLine(said(PLAN));
  child.emitLine(result("plan"));
  await until(() => child.written.length === 2, "the edit turn still follows");
  child.emitLine(result("edited"));
  await until(() => bus.recent.some((event) => event.data?.phase === "done"), "the run to finish");
  const model = buildPhases(run(bus, "run_pt_5"));
  assert.equal(model.plan.state, "written");
  assert.equal(model.plan.late, true, "written after the first edit");
  assert.equal(model.plan.editedInPlanningTurn, true);
  assert.equal(model.plan.planningTurn, true);
});

test("a message sent during the planning turn is written after the edit turn, and keeps its delivered, answered and next-attempt states", async () => {
  const child = fakeAgent();
  const { manager: agents } = manager(child, { liveGraceMs: 5000 });
  await agents.launch({ id: "run_pt_6", request: "Fix the label", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  const answers = [];
  const untaken = [];
  let delivered = false;
  const delivery = agents.deliver("run_pt_6", {
    id: "m1",
    text: "use the helper",
    onAnswered: (reply) => answers.push(reply),
    onUntaken: () => untaken.push("m1"),
  });
  delivery.then(() => (delivered = true));
  const second = agents.deliver("run_pt_6", { id: "m2", text: "and keep it short", onUntaken: () => untaken.push("m2") });
  await wait(50);
  assert.equal(child.written.length, 1, "nothing is written while the agent is planning");
  assert.equal(delivered, false);
  assert.equal(agents.takesMessages("run_pt_6"), true);
  assert.equal(agents.planning("run_pt_6"), true, "the manager says the run is still writing its plan");

  child.emitLine(said(PLAN));
  child.emitLine(result("plan"));
  assert.deepEqual(await delivery, { ok: true });
  assert.deepEqual(await second, { ok: true });
  await until(() => child.written.length === 4, "the edit turn and both messages");
  assert.equal(agents.planning("run_pt_6"), false, "and not once the edit turn is written");
  assert.ok(textOf(child.written[1]).startsWith(EDIT_INSTRUCTION), "the edit turn comes first");
  assert.equal(textOf(child.written[2]), "use the helper", "then the messages, in the order they were sent");
  assert.equal(textOf(child.written[3]), "and keep it short");

  // The agent took the first message and answered it; it never took the second.
  child.emitLine(echo(JSON.parse(child.written[2]).uuid));
  child.emitLine(said("Using the helper."));
  await until(() => answers.length === 1, "the answer");
  assert.deepEqual(answers, ["Using the helper."]);
  child.emitLine(result("edited"));
  await wait(30);
  assert.equal(child.stdinEnded, false, "the untaken message keeps stdin open for its turn");
  child.exit(0);
  await until(() => untaken.length === 1, "the untaken message to be handed back");
  assert.deepEqual(untaken, ["m2"], "next attempt for the one never taken; the answered one stays delivered");
});

test("a message sent during the planning turn is handed back when the planning turn fails, not written", async () => {
  const child = fakeAgent();
  const { manager: agents } = manager(child);
  await agents.launch({ id: "run_pt_7", request: "Fix the label", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  const delivery = agents.deliver("run_pt_7", { id: "m1", text: "hello" });
  child.emitLine({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" });
  const outcome = await delivery;
  assert.equal(outcome.ok, false, "it was never written, so it stays for the next attempt");
  await until(() => child.stdinEnded, "stdin to close");
  assert.equal(child.written.length, 1, "no edit turn after a failed planning turn");
});

test("a read-only run, Copilot, Cursor, and a planning turn switched off keep the single prompt", async () => {
  const readOnly = fakeAgent();
  const one = manager(readOnly);
  await one.manager.launch({ id: "run_pt_8", request: "Decide", agent: "claude", readOnly: true });
  await until(() => readOnly.written.length === 1, "the prompt");
  assert.ok(!textOf(readOnly.written[0]).includes(PLAN_INSTRUCTION) && !textOf(readOnly.written[0]).includes(PLANNING_INSTRUCTION));
  assert.match(textOf(readOnly.written[0]), /Finish with a short summary/);
  readOnly.emitLine(result("answer"));
  await until(() => readOnly.stdinEnded, "stdin to close at the first result");
  assert.equal(readOnly.written.length, 1);
  assert.equal(one.bus.recent.find((event) => event.data?.phase === "running").data.planningTurn, false);

  for (const agent of ["copilot", "cursor"]) {
    const child = fakeAgent();
    const other = manager(child);
    await other.manager.launch({ id: "run_pt_9_" + agent, request: "Fix the label", agent });
    const prompt = other.spawned[0].args.find((arg) => typeof arg === "string" && arg.includes("Fix the label"));
    assert.ok(prompt.includes(PLAN_INSTRUCTION), agent + " keeps the plan instruction in its one prompt");
    assert.ok(!prompt.includes(PLANNING_INSTRUCTION));
    assert.equal(child.written.length, 0);
    child.exit(0);
  }

  const off = fakeAgent();
  const disabled = manager(off, { env: { SOLUMBE_PLANNING_TURN: "0" } });
  await disabled.manager.launch({ id: "run_pt_10", request: "Fix the label", agent: "claude" });
  await until(() => off.written.length === 1, "the prompt");
  assert.ok(textOf(off.written[0]).includes(PLAN_INSTRUCTION));
  off.emitLine(result("done"));
  await until(() => off.stdinEnded, "stdin to close at the first result");
});

test("Codex through the app-server: a start line says the first turn is the plan, the edit turn is a turn line, and the run ends with the edit turn", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child, { env: { SOLUMBE_CODEX_LIVE: "1" } });
  await agents.launch({ id: "run_pt_11", request: "Fix the label", agent: "codex" });
  await until(() => child.written.length === 1, "the prompt");
  const start = JSON.parse(child.written[0]);
  assert.equal(start.type, "start");
  assert.equal(start.planning, true);
  assert.ok(start.input[0].text.includes(PLANNING_INSTRUCTION));
  assert.match(start.input[0].text, /Execution policy configured for this launch: workspace-write sandbox/);
  assert.match(start.input[0].text, /Approval policy: never/);
  assert.match(start.input[0].text, /not verified capabilities/);
  assert.match(start.input[0].text, /blocked and unverified, not as a failing product test/);
  assert.ok(!start.input[0].text.includes("apply_patch"), "what is about editing waits for the edit turn");
  const answers = [];
  const delivery = agents.deliver("run_pt_11", { id: "cm1", text: "hello", onAnswered: (reply) => answers.push(reply) });
  await wait(30);
  assert.equal(child.written.length, 1, "a message waits for the edit turn");

  child.emitLine({ type: "item.completed", item: { id: "a1", type: "agent_message", text: PLAN } });
  child.emitLine({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } });
  await until(() => child.written.length === 3, "the edit turn and the message");
  const turn = JSON.parse(child.written[1]);
  assert.equal(turn.type, "turn");
  assert.ok(turn.input[0].text.startsWith(EDIT_INSTRUCTION));
  assert.match(turn.input[0].text, /apply_patch/);
  assert.match(turn.input[0].text, /Finish with a short summary/);
  assert.deepEqual(JSON.parse(child.written[2]), { type: "steer", id: "cm1", text: "hello" });
  assert.equal(child.stdinEnded, false);
  child.emitLine({ type: "steer.accepted", id: "cm1" });
  assert.deepEqual(await delivery, { ok: true });

  child.emitLine({ type: "item.started", item: { id: "a2", type: "agent_message" } });
  child.emitLine({ type: "item.completed", item: { id: "a2", type: "agent_message", text: "Changed the label." } });
  child.emitLine({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 8 } });
  await until(() => child.stdinEnded, "stdin to close with the edit turn");
  await until(() => bus.recent.some((event) => event.data?.phase === "done"), "the run to finish");
  const done = bus.recent.find((event) => event.data?.phase === "done");
  assert.equal(done.data.result, "Changed the label.", "the report is the edit turn's last message");
  assert.deepEqual(done.data.usage, { inputTokens: 30, outputTokens: 13 }, "tokens add up across the two turns");
  const model = buildPhases(run(bus, "run_pt_11"));
  assert.equal(model.plan.state, "written");
  assert.equal(model.plan.planningTurn, true);
});

test("the Codex wrapper holds after a planning turn, starts the edit turn on the same thread on a turn line, and reports each turn's own tokens", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-codex-plan-"));
  const fake = path.join(dir, "codex.mjs");
  await fs.writeFile(
    fake,
    `import readline from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let turns = 0, total = { inputTokens: 0, outputTokens: 0 };
readline.createInterface({ input: process.stdin }).on("line", (raw) => {
  const m = JSON.parse(raw);
  if (m.method === "initialize") out({ id: m.id, result: {} });
  else if (m.method === "thread/start") {
    if (m.params.approvalPolicy !== "never" || m.params.sandbox !== "workspace-write")
      return out({ id: m.id, error: { code: -1, message: "wrong execution policy" } });
    out({ id: m.id, result: { thread: { id: "t1" }, model: "fake" } });
  }
  else if (m.method === "turn/start") {
    turns += 1;
    const id = "turn-" + turns;
    if (m.params.threadId !== "t1") return out({ id: m.id, error: { code: -1, message: "wrong thread" } });
    out({ id: m.id, result: { turn: { id } } });
    out({ method: "turn/started", params: { threadId: "t1", turn: { id } } });
    total = { inputTokens: total.inputTokens + 10 * turns, outputTokens: total.outputTokens + turns };
    out({ method: "thread/tokenUsage/updated", params: { threadId: "t1", tokenUsage: { total } } });
    out({ method: "item/completed", params: { threadId: "t1", item: { id: "a" + turns, type: "agentMessage", text: "turn " + turns + " saw: " + m.params.input[0].text } } });
    out({ method: "turn/completed", params: { threadId: "t1", turn: { status: "completed" } } });
  }
});
`,
  );
  await fs.writeFile(path.join(dir, "codex"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)} "$@"\n`, { mode: 0o755 });
  try {
    const wrapper = spawn(process.execPath, [path.resolve("src/codex-live.js"), path.join(dir, "codex"), dir, "", "workspace-write"], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    const seen = [];
    readline.createInterface({ input: wrapper.stdout }).on("line", (line) => seen.push(JSON.parse(line)));
    const closed = new Promise((resolve) => wrapper.on("close", resolve));
    wrapper.stdin.write(JSON.stringify({ type: "start", planning: true, input: [{ type: "text", text: "plan please" }] }) + "\n");
    await until(() => seen.some((line) => line.type === "turn.completed"), "the planning turn to complete");
    await wait(100);
    assert.equal(wrapper.exitCode, null, "the wrapper stays up after the planning turn");
    wrapper.stdin.write(JSON.stringify({ type: "turn", input: [{ type: "text", text: "now edit" }] }) + "\n");
    await until(() => seen.filter((line) => line.type === "turn.completed").length === 2, "the edit turn to complete");
    assert.equal(await closed, 0, "the wrapper ends with the edit turn");
    assert.deepEqual(
      seen.filter((line) => line.type === "turn.completed").map((line) => line.usage),
      [
        { input_tokens: 10, output_tokens: 1 },
        { input_tokens: 20, output_tokens: 2 },
      ],
      "each turn.completed carries that turn's own tokens",
    );
    assert.deepEqual(
      seen.filter((line) => line.item?.type === "agent_message").map((line) => line.item.text),
      ["turn 1 saw: plan please", "turn 2 saw: now edit"],
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("a request for a plan only ends the run at the plan: read-only, no edit turn, for Claude Code and for Codex", async () => {
  for (const agent of ["claude", "codex"]) {
    const child = fakeAgent();
    const { manager: agents, bus, spawned } = manager(child, { env: { SOLUMBE_CODEX_LIVE: "1" } });
    const id = "run_pt_only_" + agent;
    await agents.launch({ id, request: "Fix the label. Don't write code yet. Show me your plan.", agent });
    await until(() => child.written.length === 1, "the prompt");
    assert.ok(child.written[0].includes("asked for a plan only"));
    if (agent === "claude") {
      assert.ok(spawned[0].args.includes("--disallowedTools") && !spawned[0].args.includes("acceptEdits"));
      child.emitLine(said(PLAN));
      child.emitLine(result(PLAN));
    } else {
      assert.ok(spawned[0].args.includes("read-only") && !spawned[0].args.includes("workspace-write"));
      child.emitLine({ type: "item.completed", item: { id: "m", type: "agent_message", text: PLAN } });
      child.emitLine({ type: "turn.completed", usage: {} });
    }
    await until(() => bus.recent.some((event) => event.id === id && event.data?.phase === "done"), "the run to end");
    assert.equal(child.written.length, 1, "no edit turn");
    const done = bus.recent.find((event) => event.id === id && event.data?.phase === "done");
    assert.equal(done.data.planOnly, true);
    const model = buildPhases(run(bus, id));
    assert.equal(model.plan.state, "written");
    assert.equal(model.type.planOnly, true);
  }
});

test('"don\'t write code yet" sent while the agent is planning stops the run at the plan', async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await agents.launch({ id: "run_pt_hold", request: "Fix the label", agent: "claude" });
  await until(() => child.written.length === 1, "the prompt");
  const delivery = agents.deliver("run_pt_hold", { id: "m1", text: "wrapped", body: "Don't write code yet" });
  child.emitLine(said(PLAN));
  child.emitLine(result(PLAN));
  assert.equal((await delivery).ok, true, "it was honoured, so it does not wait for another attempt");
  await until(() => bus.recent.some((event) => event.data?.phase === "done"), "the run to end");
  assert.equal(child.written.length, 1, "no edit turn");
  assert.equal(bus.recent.find((event) => event.data?.phase === "done").data.planOnly, true);
});
