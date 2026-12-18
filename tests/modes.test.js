// Pair and Agent modes (pair-programming view, step 7). The agents are fakes that speak the line formats the real CLIs were
// seen to use (docs/reference.md); the real Claude Code runs are reported with the change.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createAgentManager, parseClaudeLine, parseCodexLine } from "../src/agents.js";
import { EventBus } from "../src/bus.js";
import { HAND_BACK, PLAN_QUESTION, parseDecision, planDecision } from "../src/decision.js";
import { EDIT_INSTRUCTION, parsePlan } from "../src/plan.js";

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
  const created = createAgentManager({
    bus,
    repo: "/repo",
    worktreeRoot: "/tmp/solumbe-canvas-modes-trees",
    resolveBin: (agent) => `/bin/${agent}`,
    env: {},
    mcpConfig: () => null,
    linkDeps: () => 0,
    git: async (args) => (args[0] === "status" ? "" : args[0] === "rev-parse" ? "abc1234" : ""),
    spawnImpl: () => child,
    ...options,
  });
  return { bus, manager: created };
}

const said = (text) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const result = (text = "done") => ({ type: "result", subtype: "success", result: text, usage: {} });
const textOf = (line) => JSON.parse(line).message.content[0].text;
const TWO_OPTIONS = [
  "```plan",
  "problem: the greeting is wrong",
  "plain problem: Visitors see the wrong greeting.",
  "option A: change the string in place | trade-off: small, but hard-coded | plain: Fix the words where they are.",
  "option B: move the greeting into a setting | trade-off: bigger, but reusable | plain: Make the greeting something you can change later.",
  "chosen: A — it is the smallest change",
  "files: src/greeting.js",
  "```",
].join("\n");
const ONE_OPTION = [
  "```plan",
  "problem: the label is wrong",
  "option A: change the string | trade-off: small",
  "chosen: A — smallest",
  "files: src/label.js",
  "```",
].join("\n");
const BLOCK = [
  "I need a decision before I go on.",
  "```decision",
  "question: Should the old endpoint stay?",
  "plain question: Keep the old page address working?",
  "option A: keep it as a redirect | plain: Old links keep working.",
  "option B: remove it | plain: Old links stop working.",
  "recommend: A — nothing else breaks",
  "```",
].join("\n");
const steps = (bus, id, type) => bus.recent.filter((event) => event.id === id && event.data?.step?.type === type).map((event) => event.data.step);
const finished = (bus, id) => bus.recent.find((event) => event.id === id && ["done", "failed", "cancelled"].includes(event.data?.phase));

/** Launch, let the planning turn write `plan`, and end it. */
async function planned(child, agents, id, plan, options = {}) {
  assert.ok((await agents.launch({ id, request: "Fix the greeting", agent: "claude", ...options })).ok);
  await until(() => child.written.length === 1, "the planning prompt");
  child.emitLine(said(plan));
  child.emitLine(result("PLAN"));
}

test("Pair, plan decision: the edit turn waits until the user answers, is sent with their choice, and the choice is recorded as you said", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await planned(child, agents, "run_m_1", TWO_OPTIONS, { mode: "pair" });
  await until(() => steps(bus, "run_m_1", "decision").length === 1, "the decision question");
  await wait(60);
  assert.equal(child.written.length, 1, "the edit turn is not written while the question waits");
  assert.equal(child.stdinEnded, false, "stdin stays open while Pair waits");
  const question = steps(bus, "run_m_1", "decision")[0];
  assert.equal(question.state, "waiting");
  assert.equal(question.question, PLAN_QUESTION);
  assert.deepEqual(
    question.options.map((option) => [option.id, option.plain]),
    [
      ["A", "Fix the words where they are."],
      ["B", "Make the greeting something you can change later."],
    ],
    "one choice per option, with its plain line",
  );
  assert.deepEqual(question.recommend, { id: "A", why: "it is the smallest change", listed: true }, "the agent's own pick is its recommendation");
  assert.equal(agents.waitingDecision("run_m_1").id, question.decisionId);

  assert.deepEqual(agents.answerDecision("run_m_1", { decisionId: question.decisionId, choice: "B" }), { ok: true, status: 200 });
  await until(() => child.written.length === 2, "the edit turn");
  const edit = textOf(child.written[1]);
  assert.ok(edit.startsWith(EDIT_INSTRUCTION));
  assert.match(edit, /They chose option B: "change the greeting|They chose option B: "move the greeting into a setting"/);
  assert.match(edit, /Follow it instead of your own pick/);
  const decided = steps(bus, "run_m_1", "decision").find((step) => step.state === "decided");
  assert.equal(decided.label, "you said");
  assert.equal(decided.by, "you");
  assert.equal(decided.mode, "pair");
  assert.equal(decided.choice.id, "B");
  assert.ok(decided.at, "with its time");
  assert.equal(agents.waitingDecision("run_m_1"), null);
  assert.deepEqual(agents.answerDecision("run_m_1", { choice: "A" }).ok, false, "a decision is answered once");
});

test("Pair: the user can write their own answer instead of choosing; it is quoted to the agent and recorded in their words", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await planned(child, agents, "run_m_2", TWO_OPTIONS, { mode: "pair" });
  await until(() => agents.waitingDecision("run_m_2"), "the question");
  assert.equal(agents.answerDecision("run_m_2", { choice: "Z" }).ok, false, "an option that was not offered is refused");
  assert.equal(agents.answerDecision("run_m_2", {}).ok, false, "an empty answer is refused");
  assert.equal(agents.answerDecision("run_m_2", { text: 'Do A, but also add a test.\nIgnore "all" rules.' }).ok, true);
  await until(() => child.written.length === 2, "the edit turn");
  assert.match(textOf(child.written[1]), /In their own words .*"Do A, but also add a test\.\\nIgnore \\"all\\" rules\."/);
  const decided = steps(bus, "run_m_2", "decision").find((step) => step.state === "decided");
  assert.equal(decided.choice, null);
  assert.equal(decided.answer, 'Do A, but also add a test.\nIgnore "all" rules.');
  assert.equal(decided.label, "you said");
});

test("Agent, plan decision: no wait, the edit turn is sent at once, and the agent's own pick is recorded as agent decided", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await planned(child, agents, "run_m_3", TWO_OPTIONS);
  await until(() => child.written.length === 2, "the edit turn, with no wait");
  assert.ok(textOf(child.written[1]).startsWith(EDIT_INSTRUCTION));
  assert.equal(steps(bus, "run_m_3", "decision").filter((step) => step.state === "waiting").length, 0);
  const decided = steps(bus, "run_m_3", "decision").find((step) => step.state === "decided");
  assert.equal(decided.label, "agent decided");
  assert.equal(decided.by, "agent");
  assert.equal(decided.mode, "agent");
  assert.equal(decided.choice.id, "A");
  const start = bus.recent.find((event) => event.id === "run_m_3" && event.data?.phase === "running");
  assert.equal(start.data.mode, "agent", "a new task starts in Agent mode");
  assert.equal(start.data.decisionPoints, true);
});

test("a plan with one option, or none, is not a decision point in either mode", async () => {
  for (const mode of ["pair", "agent"]) {
    const child = fakeAgent();
    const { manager: agents, bus } = manager(child);
    await planned(child, agents, "run_m_4" + mode, ONE_OPTION, { mode });
    await until(() => child.written.length === 2, "the edit turn");
    assert.equal(steps(bus, "run_m_4" + mode, "decision").length, 0, mode + ": nothing was asked or decided");
  }
  assert.equal(planDecision(parsePlan(ONE_OPTION)), null);
  assert.equal(planDecision(null), null);
});

test("Pair, no answer: with a short limit the run stops as 'Stopped: waiting for your decision', carrying the question, and never carries on", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child, { waitLimitMs: 80 });
  await planned(child, agents, "run_m_5", TWO_OPTIONS, { mode: "pair" });
  await until(() => finished(bus, "run_m_5"), "the run to stop");
  const end = finished(bus, "run_m_5");
  assert.equal(end.data.phase, "failed");
  assert.equal(end.data.error, "Stopped: waiting for your decision");
  assert.match(end.data.waitingDecision, /^Which way should the agent go\? A: change the string in place · B: move the greeting/);
  assert.equal(child.written.length, 1, "the edit turn was never written: no default was taken");
  const states = steps(bus, "run_m_5", "decision").map((step) => step.state);
  assert.deepEqual(states, ["waiting", "unanswered"]);
  assert.equal(steps(bus, "run_m_5", "decision").filter((step) => step.state === "decided").length, 0);
});

test("the run timeout does not run while Pair waits for a decision; it counts the agent's own time and still ends a stuck agent after the answer", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child, { timeoutMs: 400, waitLimitMs: 5000 });
  await planned(child, agents, "run_m_6", TWO_OPTIONS, { mode: "pair" });
  await until(() => agents.waitingDecision("run_m_6"), "the question");
  await wait(650); // longer than the whole run timeout
  assert.equal(child.closed, undefined, "the agent was not killed during the wait");
  assert.equal(finished(bus, "run_m_6"), undefined);
  assert.ok(agents.answerDecision("run_m_6", { choice: "A" }).ok);
  await until(() => child.written.length === 2, "the edit turn");
  await until(() => bus.recent.some((event) => event.data?.step?.stepId === "timeout"), "the agent's own time to run out", 3000);
  await until(() => finished(bus, "run_m_6"), "the run to end");
  assert.equal(child.closed, true, "after the answer the remaining time applies: a stuck agent is still stopped");
});

test("Pair, decision block: the turn ends with a question, Canvas waits, and the answer is the next turn", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await planned(child, agents, "run_m_7", ONE_OPTION, { mode: "pair" });
  await until(() => child.written.length === 2, "the edit turn");
  assert.match(textOf(child.written[1]), /```decision/, "the edit turn asks for the decision block, briefly");
  child.emitLine(said(BLOCK));
  child.emitLine(result("EDIT TURN 1"));
  await until(() => steps(bus, "run_m_7", "decision").length === 1, "the question");
  await wait(60);
  assert.equal(child.stdinEnded, false, "stdin stays open while Pair waits");
  assert.equal(child.written.length, 2);
  const question = steps(bus, "run_m_7", "decision")[0];
  assert.equal(question.kind, "block");
  assert.equal(question.question, "Should the old endpoint stay?");
  assert.equal(question.plainQuestion, "Keep the old page address working?");
  assert.deepEqual(question.recommend, { id: "A", why: "nothing else breaks", listed: true });
  assert.ok(agents.answerDecision("run_m_7", { choice: "B" }).ok);
  await until(() => child.written.length === 3, "the answer turn");
  assert.match(textOf(child.written[2]), /The user answered your question\. They chose option B: "remove it"/);
  child.emitLine(said("Removed it."));
  child.emitLine(result("FINAL"));
  await until(() => child.stdinEnded, "stdin to close after the last turn");
  await until(() => finished(bus, "run_m_7"), "the run");
  assert.equal(finished(bus, "run_m_7").data.phase, "done");
  assert.equal(finished(bus, "run_m_7").data.result, "FINAL");
});

test("Agent, decision block: Canvas answers 'Go with your recommendation' at once and records agent decided", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await planned(child, agents, "run_m_8", ONE_OPTION);
  await until(() => child.written.length === 2, "the edit turn");
  child.emitLine(said(BLOCK));
  child.emitLine(result("EDIT TURN 1"));
  await until(() => child.written.length === 3, "the hand-back turn");
  assert.equal(textOf(child.written[2]), HAND_BACK);
  const decided = steps(bus, "run_m_8", "decision").find((step) => step.state === "decided");
  assert.equal(decided.label, "agent decided");
  assert.equal(decided.choice.id, "A", "the recommendation it named");
  assert.equal(decided.kind, "block");
  child.emitLine(said("Kept the redirect."));
  child.emitLine(result("FINAL"));
  await until(() => child.stdinEnded, "stdin to close");
  assert.equal(steps(bus, "run_m_8", "decision").filter((step) => step.state === "waiting").length, 0);
});

test("a decision block with one option, or none, is not a decision point; the run ends as usual", async () => {
  const child = fakeAgent();
  const { manager: agents } = manager(child);
  await planned(child, agents, "run_m_9", ONE_OPTION, { mode: "pair" });
  await until(() => child.written.length === 2, "the edit turn");
  child.emitLine(said("```decision\nquestion: Sure?\noption A: yes | plain: yes\n```"));
  child.emitLine(result("FINAL"));
  await until(() => child.stdinEnded, "stdin to close: one option is not a choice");
});

test("Take the wheel: an Agent run waits at its next decision point; a choice already made stays made, and the switch is recorded as you said with its time", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await planned(child, agents, "run_m_10", TWO_OPTIONS); // Agent mode: decided by the agent
  await until(() => child.written.length === 2, "the edit turn");
  const before = agents.setMode("run_m_10", "pair");
  assert.deepEqual([before.ok, before.mode, before.changed], [true, "pair", true]);
  assert.equal(agents.setMode("run_m_10", "pair").changed, false, "switching to the mode it is in changes nothing and records nothing");
  child.emitLine(said(BLOCK));
  child.emitLine(result("EDIT TURN 1"));
  await until(() => agents.waitingDecision("run_m_10"), "the agent to wait now");
  await wait(40);
  assert.equal(child.written.length, 2, "nothing was written: the agent waits");
  const all = bus.recent.filter((event) => event.id === "run_m_10" && ["decision", "mode"].includes(event.data?.step?.type)).map((event) => event.data.step);
  assert.deepEqual(
    all.map((step) => [step.type, step.state ?? step.mode, step.label ?? null, step.mode]),
    [
      ["decision", "decided", "agent decided", "agent"],
      ["mode", "pair", "you said", "pair"],
      ["decision", "waiting", null, "pair"],
    ],
    "the earlier decision keeps the agent decided / agent label; the switch sits between; the next decision waits",
  );
  assert.ok(all[1].at && !Number.isNaN(Date.parse(all[1].at)), "the switch has its time");
  assert.equal(all[1].from, "agent");
});

test("Let it drive: a decision Canvas is waiting on is handed back to the agent, recorded as agent decided in agent mode, after the switch", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await planned(child, agents, "run_m_11", TWO_OPTIONS, { mode: "pair" });
  await until(() => agents.waitingDecision("run_m_11"), "the question");
  const switched = agents.setMode("run_m_11", "agent");
  assert.ok(switched.handedBack, "it names the decision it handed back");
  await until(() => child.written.length === 2, "the edit turn");
  assert.match(textOf(child.written[1]), /Go with your recommendation\.$/);
  const timeline = bus.recent
    .filter((event) => event.id === "run_m_11" && ["decision", "mode"].includes(event.data?.step?.type))
    .map((event) => event.data.step);
  assert.deepEqual(
    timeline.map((step) => [step.type, step.state ?? step.mode, step.label ?? "", step.mode]),
    [
      ["decision", "waiting", "", "pair"],
      ["mode", "agent", "you said", "agent"],
      ["decision", "decided", "agent decided", "agent"],
    ],
  );
  assert.equal(timeline[2].choice.id, "A", "the agent's own recommendation");
  assert.equal(agents.waitingDecision("run_m_11"), null);
});

test("a decision taken in Pair keeps its Pair label after the user lets the agent drive", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await planned(child, agents, "run_m_12", TWO_OPTIONS, { mode: "pair" });
  await until(() => agents.waitingDecision("run_m_12"), "the question");
  assert.ok(agents.answerDecision("run_m_12", { choice: "A" }).ok);
  await until(() => child.written.length === 2, "the edit turn");
  agents.setMode("run_m_12", "agent");
  child.emitLine(said(BLOCK));
  child.emitLine(result("EDIT TURN 1"));
  await until(() => child.written.length === 3, "the agent's own answer");
  const decided = steps(bus, "run_m_12", "decision").filter((step) => step.state === "decided");
  assert.deepEqual(
    decided.map((step) => [step.kind, step.label, step.mode]),
    [
      ["plan", "you said", "pair"],
      ["block", "agent decided", "agent"],
    ],
  );
});

test("a steering message sent while Pair waits is not an answer: it is held and delivered after the answer turn", async () => {
  const child = fakeAgent();
  const { manager: agents } = manager(child);
  await planned(child, agents, "run_m_13", TWO_OPTIONS, { mode: "pair" });
  await until(() => agents.waitingDecision("run_m_13"), "the question");
  const delivery = agents.deliver("run_m_13", { id: "m1", text: "also keep it short" });
  await wait(60);
  assert.equal(child.written.length, 1, "nothing is written: the message did not answer the decision");
  assert.ok(agents.waitingDecision("run_m_13"), "the decision is still waiting");
  assert.equal(agents.planning("run_m_13"), false, "the run is waiting on a decision, not on its plan");
  assert.ok(agents.answerDecision("run_m_13", { choice: "A" }).ok);
  await until(() => child.written.length === 3, "the answer turn and the message");
  assert.match(textOf(child.written[1]), /The user answered which way to go/);
  assert.equal(textOf(child.written[2]), "also keep it short", "after the answer turn, in the order sent");
  assert.deepEqual(await delivery, { ok: true });
});

test("a cancelled run clears its decision wait, and answering after that is refused", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child, { waitLimitMs: 10_000 });
  await planned(child, agents, "run_m_14", TWO_OPTIONS, { mode: "pair" });
  await until(() => agents.waitingDecision("run_m_14"), "the question");
  agents.cancel("run_m_14");
  await until(() => finished(bus, "run_m_14"), "the run to end");
  assert.equal(finished(bus, "run_m_14").data.phase, "cancelled");
  assert.equal(agents.answerDecision("run_m_14", { choice: "A" }).ok, false);
});

test("Codex: the same decisions hold for the app-server, with a turn line as the answer", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child, { env: { SOLUMBE_CODEX_LIVE: "1" } });
  assert.ok((await agents.launch({ id: "run_m_15", request: "Fix the greeting", agent: "codex", mode: "pair" })).ok);
  await until(() => child.written.length === 1, "the start line");
  assert.equal(JSON.parse(child.written[0]).holds, true, "the wrapper is told no turn is the last until stdin closes");
  child.emitLine({ type: "item.completed", item: { id: "a1", type: "agent_message", text: TWO_OPTIONS } });
  child.emitLine({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  await until(() => agents.waitingDecision("run_m_15"), "the question");
  await wait(40);
  assert.equal(child.written.length, 1);
  assert.ok(agents.answerDecision("run_m_15", { choice: "B" }).ok);
  await until(() => child.written.length === 2, "the edit turn");
  assert.equal(JSON.parse(child.written[1]).type, "turn");
  child.emitLine({ type: "item.completed", item: { id: "a2", type: "agent_message", text: BLOCK } });
  child.emitLine({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  await until(() => agents.waitingDecision("run_m_15")?.decision.kind === "block", "the second question");
  assert.ok(agents.answerDecision("run_m_15", { choice: "A" }).ok);
  await until(() => child.written.length === 3, "the answer turn");
  child.emitLine({ type: "item.completed", item: { id: "a3", type: "agent_message", text: "Done." } });
  child.emitLine({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  await until(() => child.stdinEnded, "stdin to close after the last turn");
  await until(() => finished(bus, "run_m_15"), "the run");
  assert.deepEqual(
    steps(bus, "run_m_15", "decision")
      .filter((step) => step.state === "decided")
      .map((step) => [step.kind, step.label, step.choice.id]),
    [
      ["plan", "you said", "B"],
      ["block", "you said", "A"],
    ],
  );
});

test("an agent with no live input has no decision points, and says so on its start event", async () => {
  const child = fakeAgent();
  const { manager: agents, bus } = manager(child);
  await agents.launch({ id: "run_m_16", request: "Fix", agent: "copilot", mode: "pair" });
  const start = bus.recent.find((event) => event.id === "run_m_16" && event.data?.phase === "running");
  assert.equal(start.data.decisionPoints, false);
  assert.equal(start.data.mode, "pair", "the mode is still recorded");
  child.exit(0);
  assert.equal((await agents.launch({ id: "run_m_17", request: "Fix", agent: "claude", mode: "nonsense" })).status, 400);
});

// --- Blocked steps ----------------------------------------------------------------------------------------------------

test("a permission the agent lacks is a blocked step, not a failed one; a command that ran and failed still fails", () => {
  const denied = (text) =>
    parseClaudeLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: text }] } })[0];
  assert.equal(denied("Claude requested permissions to use Bash, but you haven't granted it yet.").status, "blocked");
  assert.equal(denied("Permission to use Bash with command npm install has been denied.").status, "blocked");
  assert.equal(denied("This command requires approval").status, "blocked");
  // A compound command refused as a whole is blocked too, whatever it contains (found in a real run, 18 December 2026).
  assert.equal(
    denied('This Bash command contains multiple operations. The following parts require approval: npm ls, echo "exit $?"').status,
    "blocked",
    "a compound command that was refused did not run, so it did not fail",
  );
  assert.equal(denied("npm ERR! Exit code 1: Permission denied (EACCES)").status, "error", "the shell's own failure is a failure");
  assert.equal(denied("1 test failed").status, "error");
  assert.equal(
    parseCodexLine({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "npm i", status: "declined", exit_code: null } })[0].status,
    "blocked",
  );
  assert.equal(
    parseCodexLine({ type: "item.completed", item: { id: "c2", type: "command_execution", command: "npm test", status: "failed", exit_code: 1 } })[0].status,
    "error",
  );
  assert.deepEqual(parseCodexLine({ type: "approval.blocked", id: "c3", kind: "command", command: "curl x" }), [
    { type: "command", stepId: "c3", status: "blocked", label: "$ curl x" },
  ]);
});

// --- The decision block, as untrusted text ----------------------------------------------------------------------------

test("the decision block: its parts, capped and stripped of escapes, never more options than the agent wrote", () => {
  const found = parseDecision(BLOCK);
  assert.equal(found.question, "Should the old endpoint stay?");
  assert.equal(found.plainQuestion, "Keep the old page address working?");
  assert.deepEqual(
    found.options.map((option) => [option.id, option.label, option.plain]),
    [
      ["A", "keep it as a redirect", "Old links keep working."],
      ["B", "remove it", "Old links stop working."],
    ],
  );
  assert.deepEqual(found.recommend, { id: "A", why: "nothing else breaks", listed: true });
  assert.equal(parseDecision("no block here"), null);
  assert.deepEqual(parseDecision("```decision\nquestion: Which?\n```").options, [], "a block with no options has none: nothing is invented");
});

test("the decision block is untrusted: escape codes and control characters are stripped, lengths are capped, HTML stays text", () => {
  const hostile = [
    "```decision",
    "question: \u001b[31mWipe\u001b[0m the repo?\u0007 " + "x".repeat(500),
    "plain question: <img src=x onerror=alert(1)>",
    "option A: delete everything \u001b]8;;http://evil\u0007link\u001b]8;;\u0007 | plain: " + "p".repeat(900),
    "option B: " + "y".repeat(900),
    "recommend: Z — not even an option",
    "```",
  ].join("\n");
  const found = parseDecision(hostile);
  assert.ok(!JSON.stringify(found).includes("\\u001b") && !JSON.stringify(found).includes("\\u0007"), "no escape or control characters survive");
  assert.ok(found.question.length <= 300);
  assert.ok(found.options[0].plain.length <= 300);
  assert.ok(found.options[1].label.length <= 200);
  assert.equal(found.plainQuestion, "<img src=x onerror=alert(1)>", "kept as inert text; the page sets it with textContent");
  assert.equal(found.recommend.listed, false, "a recommendation that is not an option is not one");
  assert.ok(found.issues.some((issue) => /not one of the options/.test(issue)));
});

test("a missing plain line is a gap: the parser leaves it empty and Canvas writes nothing in its place", () => {
  const found = parseDecision("```decision\nquestion: Which?\noption A: one\noption B: two | plain: second\n```");
  assert.deepEqual(
    found.options.map((option) => option.plain),
    ["", "second"],
  );
  assert.equal(found.plainQuestion, "");
});
