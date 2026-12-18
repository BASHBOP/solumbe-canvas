// A run as the workspace holds it, with the agent's plain lines, for the Plain reading's tests and screenshots.
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { maskDeep } from "../public/mask.js";
import { parsePlan } from "../src/plan.js";
import { stageEvent } from "../src/schema.js";
import { createCanvasServer } from "../src/server/index.js";
import { fingerprint } from "../src/tasks/fingerprint.js";
import { parsePlainSummary } from "../public/plain-reading.js";

export const PLAN_TEXT = [
  "I'll look first.",
  "```plan",
  "problem: Payments charge commission even when the booking slot was lost before payment settled.",
  "plain problem: Customers who lose a booking slot are still charged commission.",
  "option A: Reject at sign-up in src/signup.js | trade-off: Simple, but misses slots lost later. | plain: Stop it at sign-up. Simple, but it misses slots lost later.",
  "option B: Skip commission in settlePayment() | plain: Stop it when payment settles. Covers every case. | trade-off: Touches the payment path.",
  "chosen: B — because it is the only point that sees the final slot state",
  "files: src/payments.js, src/refunds.js",
  "```",
].join("\n");

export const FINAL_TEXT = [
  "## Done",
  "Skipped commission in settlePayment when the slot was taken.",
  "",
  "plain: Customers who lose their slot are no longer charged commission. The tests failed once and I did not check the refund path.",
].join("\n");

const read = (stepId, file) => [
  { type: "tool", tool: "Read", stepId, status: "running", label: "Read " + file },
  { type: "tool", stepId, status: "ok", label: "" },
];
const edit = (stepId, file) => [
  { type: "tool", tool: "Edit", stepId, status: "running", label: "Edit " + file, files: [file] },
  { type: "tool", stepId, status: "ok", label: "" },
];
const run = (stepId, command, status) => [
  { type: "tool", tool: "Bash", stepId, status: "running", label: "$ " + command },
  { type: "tool", stepId, status, label: "" },
];
const say = (stepId, text, extra = {}) => ({ type: "message", stepId, label: text.slice(0, 40), ...extra });

/** The steps of a run that planned with plain lines, edited twice, ran the tests once (they failed) and left the second edit unchecked. */
export function plainSteps({ plain = true } = {}) {
  const planText = plain ? PLAN_TEXT : PLAN_TEXT.replace(/ \| plain: [^\n]*/g, "").replace(/plain problem:[^\n]*\n/, "");
  const plan = { ...parsePlan(planText), source: { stepId: "m1", seq: 1 } };
  const first =
    "src/payments.js:42 — Skip commission when the slot was taken" + (plain ? " | plain: Payments now skip commission when the slot was taken." : "");
  const second = "src/refunds.js:7 — Keep the original charge on refund" + (plain ? " | plain: Refunds now keep the original charge." : "");
  return [
    say("m1", planText, { plan }),
    ...read("r1", "src/payments.js"),
    ...read("r2", "src/slots.js"),
    say("m2", first, { declarations: [first] }),
    ...edit("e1", "src/payments.js"),
    ...run("c1", "npm test", "error"),
    say("m3", second, { declarations: [second] }),
    ...edit("e2", "src/refunds.js"),
    say("m4", FINAL_TEXT, { plainSummary: parsePlainSummary(FINAL_TEXT) }),
  ];
}

/** @param {string} id @param {any[]} steps */
export function plainEvents(id, steps, worktree = "/w/tree") {
  return steps.map((step) => ({ id, stage: "agent", data: { phase: "step", worktree, step } }));
}

export const PREDICTED = {
  stages: new Map([["context", { data: { topFiles: [{ path: "src/payments.js" }, { path: "src/refunds.js" }], riskPaths: ["src/payments.js"] } }]]),
};

/**
 * A Canvas server over a throwaway repository holding one task whose Claude Code run recorded `steps`, as the browser sees it.
 * @param {any[]} steps @param {{ result?: string }} [options]
 */
export async function seedPlainRun(steps, { result = "ok", running = false, agentManager = null, start = {}, phase = "done" } = {}) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-plain-"));
  const git = (/** @type {string[]} */ ...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: repo });
  git("init", "-qb", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const server = createCanvasServer({
    repo,
    offline: true,
    agentManager: agentManager ?? { status: () => ({ enabled: true, running: 0, available: {} }), stopAll() {}, worktree: () => repo },
  });
  const { url } = await server.listen({ port: 0 });
  const { task } = await server.tasks.call("createTask", { request: "Stop charging commission on lost slots", mutationId: "c" });
  const scoped = await server.tasks.call("updateTask", { taskId: task.id, version: 1, criteria: ["Works"], mutationId: "s" });
  await server.tasks.call("beginRun", { taskId: task.id, version: scoped.task.version, runId: "run_ctx", purpose: "context", input: {}, mutationId: "bc" });
  const snapshot = await fingerprint(repo);
  await server.tasks.call("recordBase", {
    taskId: task.id,
    runId: "run_ctx",
    base: { worktree: repo, workspaceId: "run_ctx", remote: "origin", branch: "main", commit: snapshot.head },
  });
  const context = {
    pick: { agent: "claude" },
    summary: { topFiles: [{ path: "src/payments.js" }, { path: "src/refunds.js" }], riskPaths: ["src/payments.js"] },
    snapshot,
    commands: [],
  };
  const ready = await server.tasks.call("finishContext", { taskId: task.id, runId: "run_ctx", context });
  await server.tasks.call("beginRun", {
    taskId: task.id,
    version: ready.task.version,
    runId: "run_exec",
    purpose: "execution",
    input: { request: "x", agent: "claude", context, revision: ready.task.revision },
    mutationId: "be",
  });
  const base = { agent: "claude", label: "Claude Code", worktree: repo, workspaceId: "run_ctx", branch: "canvas/run_exec" };
  let n = 0;
  // A run that ended is still given its start event when `start` says how it began (its mode, for one).
  if (running || Object.keys(start).length)
    await server.tasks.call("recordStage", {
      eventId: "s" + ++n,
      stage: stageEvent({ id: "run_exec", stage: "agent", kind: "model", source: "task", data: maskDeep({ ...base, phase: "running", ...start }) }),
    });
  for (const step of steps)
    await server.tasks.call("recordStage", {
      eventId: "s" + ++n,
      stage: stageEvent({ id: "run_exec", stage: "agent", kind: "model", source: "task", data: maskDeep({ ...base, phase: "step", step }) }),
    });
  if (!running)
    await server.tasks.call("recordStage", {
      eventId: "s" + ++n,
      stage: stageEvent({
        id: "run_exec",
        stage: "agent",
        kind: "model",
        source: "task",
        data: maskDeep({ ...base, phase, result, ...(phase === "failed" ? { error: result } : {}) }),
      }),
    });
  return {
    server,
    url,
    task,
    repo,
    close: async () => {
      await server.close();
      await fs.rm(repo, { recursive: true, force: true });
    },
  };
}
