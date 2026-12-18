// Pair and Agent modes through the task service and the server (pair-programming view, step 7): the mode is stored with the run,
// the two actions reach the agent manager, an unanswered Pair decision becomes the task's "Decision needed", and an Agent run
// ends at review without accepting, merging or publishing anything.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";

import { createCanvasServer } from "../src/server/index.js";
import { fingerprint } from "../src/tasks/fingerprint.js";

let repo, root;
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Canvas", "-c", "user.email=canvas@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-modes-"));
  repo = path.join(root, "checkout");
  await fs.cp(path.resolve("fixtures/sample-repo"), repo, { recursive: true });
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
});
after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function raw(port, { target, body }) {
  const payload = JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: "POST", path: target, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } },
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

async function readyTask(server, name, agent = "claude") {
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

/** A manager that records what it was asked, and takes the two mode actions. */
function fakeManager() {
  const state = { launches: [], answers: [], switches: [], waiting: null, mode: "agent" };
  return {
    state,
    status: () => ({ enabled: true, running: 0, available: { claude: true }, liveInput: { claude: true, codex: false, copilot: false, cursor: false } }),
    launch: async (input) => {
      state.launches.push(input);
      state.mode = input.mode;
      return { ok: true, status: 202 };
    },
    takesMessages: () => true,
    deliver: async () => ({ ok: true }),
    waitingDecision: () => state.waiting,
    modeOf: () => ({ mode: state.mode, decisionPoints: true }),
    answerDecision: (id, answer) =>
      state.waiting
        ? (state.answers.push({ id, ...answer }), { ok: true, status: 200 })
        : { ok: false, status: 409, error: "No decision is waiting for an answer" },
    setMode: (id, mode) => (state.switches.push({ id, mode }), (state.mode = mode), { ok: true, status: 200, mode, changed: true }),
    cancel: () => ({ ok: true }),
    stopAll() {},
    worktree: () => repo,
  };
}

test("the mode defaults to Agent, is stored with the run and passed to the agent; an unknown mode is refused", async () => {
  const manager = fakeManager();
  const server = createCanvasServer({ repo, agentManager: manager });
  try {
    const { port } = await server.listen({ port: 0 });
    const a = await readyTask(server, "defaultmode");
    const launched = await raw(port, { target: `/tasks/${a.taskId}/launch`, body: { version: a.version, agent: "claude", mutationId: "l1" } });
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    assert.equal(manager.state.launches[0].mode, "agent", "a new task starts in Agent mode");
    assert.equal(launched.body.runs.at(-1).input.mode, "agent");
    assert.deepEqual(launched.body.runMode, { mode: "agent", decisionPoints: true });

    const b = await readyTask(server, "pairmode");
    const pair = await raw(port, { target: `/tasks/${b.taskId}/launch`, body: { version: b.version, agent: "claude", mode: "pair", mutationId: "l2" } });
    assert.equal(pair.status, 200);
    assert.equal(manager.state.launches[1].mode, "pair");
    assert.equal(pair.body.runs.at(-1).input.mode, "pair");

    const c = await readyTask(server, "badmode");
    const bad = await raw(port, { target: `/tasks/${c.taskId}/launch`, body: { version: c.version, agent: "claude", mode: "robot", mutationId: "l3" } });
    assert.equal(bad.status, 400);
  } finally {
    await server.close();
  }
});

test("answering and switching reach the manager for the running attempt; with none running they are refused", async () => {
  const manager = fakeManager();
  const server = createCanvasServer({ repo, agentManager: manager });
  try {
    const { port } = await server.listen({ port: 0 });
    const task = await readyTask(server, "actions");
    const early = await raw(port, { target: `/tasks/${task.taskId}/mode`, body: { mode: "pair" } });
    assert.equal(early.status, 409, "nothing is running yet");
    const launched = await raw(port, {
      target: `/tasks/${task.taskId}/launch`,
      body: { version: task.version, agent: "claude", mode: "pair", mutationId: "l" },
    });
    const runId = launched.body.runs.at(-1).id;

    const none = await raw(port, { target: `/tasks/${task.taskId}/decision`, body: { choice: "A" } });
    assert.equal(none.status, 409, "no decision is waiting");
    manager.state.waiting = { id: "d1", decision: { kind: "plan", options: [] } };
    const answered = await raw(port, { target: `/tasks/${task.taskId}/decision`, body: { decisionId: "d1", choice: "B", text: "and keep it short" } });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.deepEqual(manager.state.answers, [{ id: runId, decisionId: "d1", choice: "B", text: "and keep it short" }]);
    assert.equal(answered.body.steeringDelivery.waitingDecision, true, "the page is told a decision is waiting");

    const switched = await raw(port, { target: `/tasks/${task.taskId}/mode`, body: { mode: "agent" } });
    assert.equal(switched.status, 200);
    assert.deepEqual(manager.state.switches, [{ id: runId, mode: "agent" }]);
  } finally {
    await server.close();
  }
});

test("a Pair run that stopped for no answer becomes 'Decision needed'; the answer is recorded against the stopped run, which is how the next attempt carries it", async () => {
  const manager = fakeManager();
  const server = createCanvasServer({ repo, agentManager: manager });
  try {
    const { port } = await server.listen({ port: 0 });
    const task = await readyTask(server, "stopped");
    const launched = await raw(port, {
      target: `/tasks/${task.taskId}/launch`,
      body: { version: task.version, agent: "claude", mode: "pair", mutationId: "l" },
    });
    const runId = launched.body.runs.at(-1).id;
    await server.tasks.call("recordStage", {
      eventId: "stopped-1",
      stage: {
        id: runId,
        stage: "agent",
        data: {
          phase: "failed",
          error: "Stopped: waiting for your decision",
          waitingDecision: "Which way should the agent go? A: change the string · B: move it",
          worktree: repo,
          workspaceId: runId,
        },
      },
    });
    const detail = await server.tasks.call("getTask", { taskId: task.taskId });
    assert.equal(detail.task.state, "blocked");
    assert.equal(detail.task.blockedReason, "Decision needed: Which way should the agent go? A: change the string · B: move it");
    assert.equal(detail.runs.at(-1).outcome.error, "Stopped: waiting for your decision", "the run says why it stopped");

    const saved = await server.tasks.call("addMessage", {
      taskId: task.taskId,
      version: detail.task.version,
      body: "Go with B.",
      decisionRunId: runId,
      mutationId: "answer",
    });
    assert.equal(saved.task.blockedReason, null);
    assert.equal(saved.messages.at(-1).runId, runId, "the answer is recorded against the stopped run");

    // Prepare the context again, as the page does after an answer, and launch: the new attempt carries the recorded decision.
    const again = "run_stopped_context2";
    await server.tasks.call("beginRun", {
      taskId: task.taskId,
      version: saved.task.version,
      runId: again,
      purpose: "context",
      input: {},
      mutationId: "context-again",
    });
    await server.tasks.call("recordBase", { taskId: task.taskId, runId: again, base: { worktree: repo, workspaceId: again } });
    const ready = await server.tasks.call("finishContext", {
      taskId: task.taskId,
      runId: again,
      context: { pick: { agent: "claude" }, summary: {}, snapshot: await fingerprint(repo) },
    });
    const second = await raw(port, { target: `/tasks/${task.taskId}/launch`, body: { version: ready.task.version, agent: "claude", mutationId: "l-again" } });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const request = manager.state.launches.at(-1).request;
    assert.match(request, /Recorded human decision:\nQuestion: Which way should the agent go\? A: change the string · B: move it\nAnswer: Go with B\./);
    assert.equal(manager.state.launches.at(-1).mode, "agent", "the new attempt's mode is its own; the default is Agent");
  } finally {
    await server.close();
  }
});

test("an Agent-mode run ends at review: it is never accepted, merged or published on its own", async () => {
  const manager = fakeManager();
  const server = createCanvasServer({ repo, agentManager: manager });
  try {
    const { port } = await server.listen({ port: 0 });
    const task = await readyTask(server, "review");
    const launched = await raw(port, { target: `/tasks/${task.taskId}/launch`, body: { version: task.version, agent: "claude", mutationId: "l" } });
    assert.equal(manager.state.launches[0].mode, "agent");
    const runId = launched.body.runs.at(-1).id;
    await server.tasks.call("recordStage", {
      eventId: "decided-1",
      stage: {
        id: runId,
        stage: "agent",
        data: { phase: "step", step: { type: "decision", state: "decided", by: "agent", label: "agent decided", mode: "agent", decisionId: "d1" } },
      },
    });
    await server.tasks.call("recordStage", {
      eventId: "done-1",
      stage: { id: runId, stage: "agent", data: { phase: "done", result: "Done.", worktree: repo, workspaceId: runId } },
    });
    const detail = await server.tasks.call("getTask", { taskId: task.taskId });
    assert.equal(detail.task.state, "review", "ends at review");
    assert.notEqual(detail.task.state, "done");
    assert.equal(detail.linkedPr ?? null, null, "no pull request was opened");
    const events = (await server.tasks.call("events", { taskId: task.taskId, after: 0 })).events.map((event) => event.type);
    for (const forbidden of ["accepted", "task-accepted", "draft-pr", "draft-published", "merged"])
      assert.ok(!events.includes(forbidden), forbidden + " is not in the log");
    assert.ok(events.includes("stage"), "the decision is in the stage log");
  } finally {
    await server.close();
  }
});
