import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { before, after } from "node:test";

import { createCanvasServer } from "../src/server/index.js";
import { fingerprint } from "../src/tasks/fingerprint.js";

let repo, root, remote;
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Canvas", "-c", "user.email=canvas@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-task-base-"));
  repo = path.join(root, "checkout");
  remote = path.join(root, "upstream.git");
  await fs.cp(path.resolve("fixtures/sample-repo"), repo, { recursive: true });
  git(repo, "init", "-qb", "main");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  git(repo, "clone", "--bare", "-q", repo, remote);
  git(repo, "remote", "add", "origin", remote);
});
after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function fixtureManager() {
  return { worktreeRoot: path.join(root, "worktrees"), status: () => ({ enabled: false }), stopAll() {}, worktree: (id) => path.join(root, "worktrees", id) };
}

/** @param {string} url @param {string} endpoint @param {any} body @param {string} [method] */
async function request(url, endpoint, body, method = "POST") {
  const response = await fetch(`${url}${endpoint}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

async function waitForPreparation(read) {
  const deadline = Date.now() + 60000;
  let detail = await read();
  while (detail.task.state === "running" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    detail = await read();
  }
  assert.notEqual(detail.task.state, "running", "Task preparation did not finish within 60 seconds");
  return detail;
}

test("one composer submission prepares context and launches Codex only once across retries", async () => {
  const launches = [];
  const server = createCanvasServer({
    repo,
    offline: true,
    agentManager: {
      ...fixtureManager(),
      status: () => ({ enabled: true, available: { codex: true } }),
      launch: async (input) => {
        launches.push(input);
        return { ok: true };
      },
    },
  });
  try {
    const { url } = await server.listen({ port: 0 });
    const body = { request: "Describe the session middleware", prepare: true, startCodex: true, mutationId: "composer-once" };
    const first = await request(url, "/tasks", body);
    assert.equal(first.status, 200);
    const deadline = Date.now() + 60000;
    while (!launches.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    const replay = await request(url, "/tasks", body);
    assert.equal(replay.body.task.id, first.body.task.id);
    assert.deepEqual(
      launches.map((launch) => launch.agent),
      ["codex"],
    );
    assert.deepEqual(
      replay.body.runs.map((run) => run.purpose),
      ["context", "execution"],
    );
    assert.equal(replay.body.runs[0].status, "succeeded");
    const firstLaunch = launches[0];
    const taskId = first.body.task.id;
    await server.tasks.call("recordStage", {
      eventId: "composer-completed",
      stage: { id: firstLaunch.id, stage: "agent", data: { phase: "done", worktree: firstLaunch.savedWorktree, workspaceId: firstLaunch.workspaceId } },
    });
    const completed = await server.tasks.call("getTask", { taskId });
    const follow = { version: completed.task.version, body: "Also describe logout", startCodex: true, mutationId: "follow-once" };
    const endpoint = "/tasks/" + taskId + "/messages";
    assert.equal((await request(url, endpoint, follow)).status, 200);
    const followDeadline = Date.now() + 60000;
    while (launches.length < 2 && Date.now() < followDeadline) await new Promise((resolve) => setTimeout(resolve, 100));
    const repeated = await request(url, endpoint, follow);
    assert.equal(repeated.status, 200);
    assert.equal(launches.length, 2);
    assert.equal(launches[1].agent, "codex");
    assert.equal(launches[1].workspaceId, firstLaunch.workspaceId);
    assert.match(launches[1].request, /Also describe logout/);
    assert.equal(repeated.body.messages.filter((message) => message.body === follow.body).length, 1);
    assert.equal(repeated.body.runs.length, 4);
  } finally {
    await server.close();
  }
});

test("task APIs persist context and conversation across server restart and reject cross-site or stale mutations", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-task-server-"));
  let server = createCanvasServer({ repo, dataDir, agentManager: fixtureManager() });
  try {
    let { url } = await server.listen({ port: 0 });
    const created = await request(url, "/tasks", { request: "explain the session middleware", mutationId: "new-task" });
    assert.equal(created.status, 200);
    const taskId = created.body.task.id;
    const endpoint = `/tasks/${taskId}`;
    const refusal = await fetch(`${url}${endpoint}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://another.example" },
      body: JSON.stringify({ body: "must not save" }),
    });
    assert.equal(refusal.status, 403);
    assert.equal((await fetch(`${url}${endpoint}`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    const stale = await request(url, endpoint, { version: 100, mutationId: "stale", title: "Wrong" }, "PATCH");
    assert.equal(stale.status, 409);
    assert.equal((await request(url, endpoint, { version: 1, mutationId: "bypass", state: "done" }, "PATCH")).status, 400);
    const followup = await request(url, `${endpoint}/messages`, { version: 1, mutationId: "followup", body: "Focus on cookie expiry" });
    const scoped = await request(
      url,
      endpoint,
      { version: followup.body.task.version, mutationId: "scope", criteria: ["Explain when the cookie expires"] },
      "PATCH",
    );
    const prepare = { version: scoped.body.task.version, mutationId: "prepare" };
    assert.equal((await request(url, `${endpoint}/prepare`, prepare)).status, 200);
    const detail = await waitForPreparation(() => fetch(url + endpoint).then((response) => response.json()));
    assert.equal(detail.task.state, "ready");
    assert.equal(detail.runs.length, 1);
    assert.equal(detail.runs[0].status, "succeeded");
    assert.ok(detail.stages.some((stage) => stage.stage === "context"));
    assert.equal((await request(url, `${endpoint}/prepare`, prepare)).body.replayed, true);
    assert.equal((await fetch(`${url}${endpoint}`).then((response) => response.json())).runs.length, 1);
    await request(url, "/settings", { values: { appearance: "dark", online: false } });
    const events = await fetch(`${url}/task-events?after=0&limit=2`).then((response) => response.json());
    assert.equal(events.events.length, 2);
    const resumed = await fetch(`${url}/task-events?after=${events.cursor}`).then((response) => response.json());
    assert.ok(resumed.events.length > 0);
    assert.ok(resumed.events.every((event) => event.sequence > events.cursor));
    await server.close();
    server = createCanvasServer({ repo, dataDir, agentManager: fixtureManager() });
    ({ url } = await server.listen({ port: 0 }));
    const restored = await fetch(`${url}${endpoint}`).then((response) => response.json());
    assert.equal(restored.task.id, taskId);
    assert.equal(restored.task.state, "ready");
    assert.equal(restored.messages.length, 2);
    assert.equal(restored.runs.length, 1);
    assert.ok(restored.stages.length >= 8);
    assert.equal((await fetch(`${url}/settings`).then((response) => response.json())).settings.appearance, "dark");
    const storage = await fetch(`${url}/storage`).then((response) => response.json());
    assert.equal(storage.durable, true);
    assert.equal(storage.healthy, true);
    assert.ok(storage.bytes > 0);
  } finally {
    await server.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("a storage lock refuses mutations without losing task state and requires visible recovery", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-task-lock-"));
  let server = createCanvasServer({ repo, dataDir, agentManager: fixtureManager() });
  let locker;
  try {
    let { url } = await server.listen({ port: 0 });
    const created = await request(url, "/tasks", { request: "Retain this task", mutationId: "create" });
    locker = new DatabaseSync(path.join(dataDir, "workspace.sqlite"));
    locker.exec("BEGIN IMMEDIATE");
    const refused = await request(url, `/tasks/${created.body.task.id}/messages`, { version: 1, mutationId: "locked", body: "Must not appear" });
    assert.equal(refused.status, 503);
    locker.exec("ROLLBACK");
    locker.close();
    locker = null;
    const storage = await fetch(`${url}/storage`).then((response) => response.json());
    assert.equal(storage.healthy, false);
    assert.match(storage.error, /locked/);
    assert.equal((await request(url, "/tasks", { request: "Do not claim saved", mutationId: "new" })).status, 503);
    await server.close();
    server = createCanvasServer({ repo, dataDir, agentManager: fixtureManager() });
    ({ url } = await server.listen({ port: 0 }));
    const restored = await fetch(`${url}/tasks/${created.body.task.id}`).then((response) => response.json());
    assert.equal(restored.task.version, 1);
    assert.equal(restored.messages.length, 1);
    assert.equal((await fetch(`${url}/storage`).then((response) => response.json())).healthy, true);
  } finally {
    if (locker) {
      locker.exec("ROLLBACK");
      locker.close();
    }
    await server.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("instruction images persist across restarts and are scoped to their task and agent launch", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-task-images-"));
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+xN1sAAAAASUVORK5CYII=";
  const attachment = { name: "pricing.png", type: "image/png", data };
  /** @type {any[]} */
  let delivered = [];
  let references = [];
  const agentManager = {
    status: () => ({ enabled: true, running: 0 }),
    launch: async (/** @type {any} */ launch) => {
      delivered = launch.images;
      references = launch.references;
      return { ok: true, status: 202 };
    },
    stopAll() {},
  };
  const start = () => createCanvasServer({ repo, dataDir, agentManager: /** @type {any} */ (agentManager) });
  let server = start();
  try {
    let { url } = await server.listen({ port: 0 });
    const created = await request(url, "/tasks", { request: "Review pricing", attachments: [attachment], mutationId: "image" });
    assert.equal(created.status, 200);
    const { task, messages, attachments } = created.body;
    const endpoint = `/tasks/${task.id}`;
    assert.equal(attachments[0].messageId, messages[0].id);
    assert.equal(attachments[0].data, undefined);
    const rejected = await request(url, `${endpoint}/messages`, {
      version: 1,
      mutationId: "invalid",
      body: "Invalid",
      attachments: [{ ...attachment, type: "image/jpeg" }],
    });
    assert.equal(rejected.status, 400);
    const followup = await request(url, `${endpoint}/messages`, {
      version: 1,
      mutationId: "second",
      body: "Compare both images",
      attachments: [attachment, { name: "scope.md", type: "text/markdown", data: Buffer.from("Reference only").toString("base64") }],
    });
    assert.equal(followup.status, 200);
    assert.equal(followup.body.attachments[1].messageId, followup.body.messages[1].id);
    await server.close();
    server = start();
    ({ url } = await server.listen({ port: 0 }));
    const preview = await fetch(`${url}${endpoint}/images/${attachments[0].id}`);
    assert.equal(preview.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await preview.arrayBuffer()).toString("base64"), data);
    assert.equal((await fetch(`${url}${endpoint}/images/${attachments[0].id}`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
    const other = await request(url, "/tasks", { request: "Other task", mutationId: "other" });
    assert.equal((await fetch(`${url}/tasks/${other.body.task.id}/images/${attachments[0].id}`)).status, 404);
    const scoped = await request(url, endpoint, { version: followup.body.task.version, criteria: ["Review images"], mutationId: "scope" }, "PATCH");
    await server.tasks.call("beginRun", {
      taskId: task.id,
      version: scoped.body.task.version,
      runId: "run_images",
      purpose: "context",
      input: {},
      mutationId: "prepare",
    });
    await server.tasks.call("recordBase", { taskId: task.id, runId: "run_images", base: { worktree: repo, workspaceId: "run_images" } });
    const ready = await server.tasks.call("finishContext", {
      taskId: task.id,
      runId: "run_images",
      context: { pick: { agent: "codex" }, summary: {}, snapshot: await fingerprint(repo) },
    });
    assert.equal((await request(url, `${endpoint}/launch`, { version: ready.task.version, mutationId: "launch" })).status, 200);
    assert.deepEqual(references, [{ name: "scope.md", text: "Reference only" }]);
    assert.deepEqual(
      delivered.map((/** @type {any} */ image) => image.data),
      [data, data],
    );
  } finally {
    await server.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("starting a workspace task prepares context once and leaves execution and acceptance to the user", async () => {
  const server = createCanvasServer({ repo, offline: true, agentManager: fixtureManager() });
  try {
    const { url } = await server.listen({ port: 0 });
    const input = { request: "Review session expiry", prepare: true, mutationId: "start" };
    const started = await request(url, "/tasks", input);
    assert.equal(started.status, 200);
    assert.equal(started.body.task.state, "running");
    const repeated = await request(url, "/tasks", input);
    assert.equal(repeated.body.task.id, started.body.task.id);
    const detail = await waitForPreparation(() => server.tasks.call("getTask", { taskId: started.body.task.id }));
    assert.equal(detail.task.state, "ready");
    assert.deepEqual(
      detail.runs.map((run) => run.purpose),
      ["context"],
    );
    assert.deepEqual(detail.task.criteria, []);
    assert.ok(detail.runs[0].context.snapshot.digest);
  } finally {
    await server.close();
  }
});

test("an unexpected launcher error records a failed attempt instead of leaving a task stuck running", async () => {
  const agentManager = {
    status: () => ({ enabled: true, running: 0, available: { claude: true, codex: true } }),
    launch: async () => {
      throw new Error("Worktree preparation failed unexpectedly");
    },
    stopAll() {},
  };
  const server = createCanvasServer({ repo, agentManager });
  try {
    const { url } = await server.listen({ port: 0 });
    const created = await server.tasks.call("createTask", { request: "Fix session expiry", mutationId: "create" });
    const taskId = created.task.id;
    const scoped = await server.tasks.call("updateTask", { taskId, version: 1, criteria: ["Verify expiry"], mutationId: "scope" });
    await server.tasks.call("beginRun", { taskId, version: scoped.task.version, runId: "run_prepared", purpose: "context", input: {}, mutationId: "context" });
    await server.tasks.call("recordBase", { taskId, runId: "run_prepared", base: { worktree: repo, workspaceId: "run_prepared" } });
    const ready = await server.tasks.call("finishContext", {
      taskId,
      runId: "run_prepared",
      context: { pick: { agent: "codex" }, summary: {}, snapshot: await fingerprint(repo) },
    });
    const launch = await request(url, `/tasks/${taskId}/launch`, { version: ready.task.version, mutationId: "launch" });
    assert.equal(launch.status, 500);
    const failed = await fetch(`${url}/tasks/${taskId}`).then((response) => response.json());
    assert.equal(failed.task.state, "blocked");
    assert.equal(failed.runs.at(-1).status, "failed");
    assert.match(failed.task.blockedReason, /preparation failed/);
    assert.equal((await fetch(`${url}/storage`).then((response) => response.json())).healthy, true);
  } finally {
    await server.close();
  }
});

test("a task can be launched with Copilot or Cursor, and only a read-only agent takes a decision-first run", async () => {
  /** @type {any[]} */
  const launched = [];
  const agentManager = {
    status: () => ({ enabled: true, running: 0, available: { claude: true, codex: true, copilot: true, cursor: true } }),
    launch: async (/** @type {any} */ input) => {
      launched.push(input);
      throw new Error("stop after the hand-off");
    },
    stopAll() {},
  };
  const server = createCanvasServer({ repo, agentManager });
  try {
    const { url } = await server.listen({ port: 0 });
    for (const [agent, decisionMode, status] of /** @type {const} */ ([
      ["copilot", "decision-first", 500],
      ["cursor", "ask", 500],
      ["cursor", "decision-first", 400],
    ])) {
      const created = await server.tasks.call("createTask", { request: `Fix session expiry with ${agent}`, mutationId: `create-${agent}-${decisionMode}` });
      const taskId = created.task.id;
      const runId = `run_${agent}_${decisionMode.replace("-", "_")}`;
      const scoped = await server.tasks.call("updateTask", { taskId, version: 1, criteria: ["Verify expiry"], mutationId: `scope-${runId}` });
      await server.tasks.call("beginRun", {
        taskId,
        version: scoped.task.version,
        runId,
        purpose: "context",
        input: {},
        mutationId: `context-${runId}`,
      });
      await server.tasks.call("recordBase", { taskId, runId, base: { worktree: repo, workspaceId: runId } });
      const ready = await server.tasks.call("finishContext", {
        taskId,
        runId,
        context: { pick: { agent: "codex" }, summary: {}, snapshot: await fingerprint(repo) },
      });
      const launch = await request(url, `/tasks/${taskId}/launch`, { version: ready.task.version, agent, decisionMode, mutationId: `launch-${runId}` });
      assert.equal(launch.status, status, `${agent} ${decisionMode}`);
    }
    assert.deepEqual(
      launched.map((input) => [input.agent, input.readOnly === true]),
      [
        ["copilot", true],
        ["cursor", false],
      ],
    );
  } finally {
    await server.close();
  }
});

test("a successful command that changes the checked tree produces stale evidence", async () => {
  const checkout = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-check-mutation-"));
  git(checkout, "init", "-q");
  git(checkout, "commit", "--allow-empty", "-qm", "base");
  const server = createCanvasServer({ repo: checkout, agentManager: { worktree: () => checkout, stopAll() {}, status: () => ({ enabled: true }) } });
  try {
    let detail = await server.tasks.call("createTask", { request: "Check changing tree", mutationId: "create" });
    const taskId = detail.task.id;
    detail = await server.tasks.call("updateTask", { taskId, version: detail.task.version, criteria: ["Check current tree"], mutationId: "scope" });
    await server.tasks.call("beginRun", { taskId, version: detail.task.version, runId: "context", purpose: "context", input: {}, mutationId: "context" });
    const commands = [[process.execPath, "-e", "require('node:fs').writeFileSync('changed.txt', 'changed')"]];
    const context = { snapshot: await fingerprint(checkout), commands };
    detail = await server.tasks.call("finishContext", { taskId, runId: "context", context });
    await server.tasks.call("beginRun", {
      taskId,
      version: detail.task.version,
      runId: "execution",
      purpose: "execution",
      input: { context },
      mutationId: "execute",
    });
    await server.tasks.call("recordStage", { eventId: "done", stage: { id: "execution", stage: "agent", data: { phase: "done", worktree: checkout } } });
    detail = await server.tasks.call("getTask", { taskId });
    detail = await server.tasks.validate({ taskId, version: detail.task.version, mutationId: "validate" });
    const check = detail.checks.at(-1);
    assert.equal(check.evidence.results[0].passed, true);
    assert.notEqual(check.evidence.provenance.snapshot, check.evidence.snapshotAfter);
    assert.equal(check.verdict, "stale");
    assert.equal(detail.checkFreshness, "stale");
    const events = (await server.tasks.call("events", {})).events;
    assert.equal(events.filter((event) => event.type === "checks-finished").at(-1).data.verdict, "stale");
  } finally {
    await server.close();
    await fs.rm(checkout, { recursive: true, force: true });
  }
});

test("acceptance requires a real passing check on the current task content and records the human decision", async () => {
  const checkout = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-checks-"));
  const git = (...args) => execFileSync("git", args, { cwd: checkout });
  git("init", "-q");
  git("-c", "user.name=Canvas Test", "-c", "user.email=canvas@example.invalid", "commit", "--allow-empty", "-qm", "base");
  const server = createCanvasServer({ repo: checkout, agentManager: { worktree: () => checkout, stopAll() {}, status: () => ({ enabled: true }) } });
  try {
    const { url } = await server.listen({ port: 0 });
    const create = await server.tasks.call("createTask", { request: "Review saved notes", mutationId: "create" });
    const taskId = create.task.id;
    const endpoint = `/tasks/${taskId}`;
    const scoped = await server.tasks.call("updateTask", { taskId, version: 1, criteria: ["Notes remain readable"], mutationId: "scope" });
    await server.tasks.call("beginRun", { taskId, version: scoped.task.version, runId: "context", purpose: "context", input: {}, mutationId: "context" });
    const commands = [[process.execPath, "-e", "process.stdout.write('verified')"]];
    const context = { snapshot: await fingerprint(checkout), commands };
    const ready = await server.tasks.call("finishContext", { taskId, runId: "context", context });
    await server.tasks.call("beginRun", {
      taskId,
      version: ready.task.version,
      runId: "run_gatefixture",
      purpose: "execution",
      input: { context },
      mutationId: "agent",
    });
    await server.tasks.call("recordStage", {
      eventId: "finished",
      stage: { id: "run_gatefixture", stage: "agent", data: { phase: "done", worktree: checkout } },
    });
    let detail = await server.tasks.call("getTask", { taskId });
    const action = (name, id) => request(url, `${endpoint}/${name}`, { version: detail.task.version, mutationId: id });
    await fs.writeFile(path.join(checkout, ".env"), "EXAMPLE=fixture");
    if (process.env.CANVAS_BROWSER_TESTS === "1") {
      const { chromium } = await import("playwright-core");
      const browser = await chromium.launch({ channel: "chrome" });
      try {
        const page = await browser.newPage();
        await page.goto(url + "/?task=" + taskId);
        await page.locator("#tab-checks").click();
        await page.getByRole("button", { name: "Run Solumbe gate" }).click();
        await page.locator("#panel-checks").getByText("FAIL", { exact: true }).waitFor();
        assert.match(await page.locator("#panel-checks").innerText(), /Secret safety/);
      } finally {
        await browser.close();
      }
    }
    const evaluated = await action("gate", "evaluate");
    assert.equal(evaluated.status, 200, JSON.stringify(evaluated.body));
    assert.equal(evaluated.body.gate.verdict, "FAIL");
    assert.equal(evaluated.body.gate.base, git("rev-parse", "HEAD").toString().trim());
    assert.equal(evaluated.body.gateCurrent, true);
    assert.equal(git("diff", "--cached", "--name-only").toString(), "");
    await fs.unlink(path.join(checkout, ".env"));
    assert.equal((await (await fetch(url + endpoint)).json()).gateCurrent, false);
    assert.equal((await action("accept", "early")).status, 409);
    const link = { version: detail.task.version, runId: "run_gatefixture", criterion: 0, commandIndex: 0, mutationId: "link" };
    assert.equal((await request(url, endpoint + "/criterion-link", { ...link, commandIndex: 4 })).status, 400);
    assert.equal((await request(url, endpoint + "/criterion-link", { ...link, runId: "context" })).status, 409);
    detail = (await request(url, endpoint + "/criterion-link", link)).body;
    assert.deepEqual(detail.criterionLinks, { 0: 0 });
    assert.equal((await request(url, endpoint + "/criterion-link", link)).body.replayed, true);
    assert.equal((await action("accept", "link-alone")).status, 409);
    detail = (await action("validate", "check")).body;
    assert.deepEqual(detail.criterionLinks, { 0: 0 });
    assert.equal(detail.checks.at(-1).verdict, "passed");
    assert.equal(detail.checks.at(-1).evidence.results[0].output, "verified");
    const recorded = detail.checks.at(-1).evidence;
    assert.equal(recorded.provenance.source, "host-project");
    assert.equal(recorded.provenance.runId, "run_gatefixture");
    assert.equal(recorded.provenance.worktree, checkout);
    assert.equal(recorded.provenance.snapshot, recorded.snapshotAfter);
    assert.deepEqual(recorded.results[0].invocation, commands[0]);
    assert.ok(Date.parse(recorded.provenance.endedAt) >= Date.parse(recorded.provenance.startedAt));
    await fs.writeFile(path.join(checkout, "notes.txt"), "a");
    assert.equal((await (await fetch(url + endpoint)).json()).checkFreshness, "stale");
    assert.equal((await action("accept", "stale")).status, 409);
    const dirty = await fingerprint(checkout);
    await fs.writeFile(path.join(checkout, "notes.txt"), "b");
    assert.notEqual((await fingerprint(checkout)).digest, dirty.digest);
    detail = (await action("validate", "recheck")).body;
    detail = (await action("accept", "accepted")).body;
    assert.equal(detail.task.state, "done");
    assert.equal((await action("reopen", "reopened")).body.task.state, "draft");
  } finally {
    await server.close();
    await fs.rm(checkout, { recursive: true, force: true });
  }
});

test("sidebar tasks can be ended, restored or permanently deleted with safe retries", async () => {
  const server = createCanvasServer({ repo });
  try {
    const { url } = await server.listen({ port: 0 });
    const create = { mutationId: "duplicate-task", request: "Duplicate investigation" };
    const created = await request(url, "/tasks", create);
    const endpoint = `/tasks/${created.body.task.id}`;
    const ended = await request(url, `${endpoint}/end`, { version: 1, mutationId: "end", reason: "Duplicate" });
    assert.equal(ended.status, 200);
    assert.ok(ended.body.task.archivedAt);
    assert.match(ended.body.messages.at(-1).body, /Duplicate/);
    const restored = await request(url, endpoint, { version: ended.body.task.version, mutationId: "restore", archived: false }, "PATCH");
    assert.equal(restored.body.task.archivedAt, null);
    const deletion = { version: restored.body.task.version, mutationId: "delete" };
    assert.equal((await request(url, endpoint, { ...deletion, version: 1 }, "DELETE")).status, 409);
    assert.equal((await request(url, endpoint, deletion, "DELETE")).status, 200);
    assert.equal((await request(url, endpoint, deletion, "DELETE")).body.replayed, true);
    assert.equal((await fetch(url + endpoint)).status, 404);
    assert.equal((await request(url, "/tasks", create)).status, 410);
    const listing = await fetch(url + "/tasks?archived=true").then((response) => response.json());
    assert.ok(!listing.tasks.some((task) => task.id === created.body.task.id));
  } finally {
    await server.close();
  }
});

test("task preparation isolates a dirty feature from a stale main, reuses the tree, and fails closed on fetch", async () => {
  const stale = git(repo, "rev-parse", "main");
  const writer = path.join(root, "writer");
  git(repo, "clone", "-q", remote, writer);
  git(writer, "commit", "--allow-empty", "-qm", "upstream advanced");
  git(writer, "push", "-q", "origin", "main");
  const expected = git(writer, "rev-parse", "HEAD");
  git(repo, "switch", "-qc", "feature");
  git(repo, "commit", "--allow-empty", "-qm", "feature only");
  await fs.writeFile(path.join(repo, "private.txt"), "keep me");
  const server = createCanvasServer({ repo, offline: true, agentManager: fixtureManager() });
  async function settle(result) {
    return waitForPreparation(() => server.tasks.call("getTask", { taskId: result.task.id }));
  }
  try {
    const task = await settle(await server.tasks.create({ request: "Explain auth", prepare: true, mutationId: "fresh" }));
    assert.equal(task.task.state, "ready", task.task.blockedReason);
    assert.equal(task.base.branch, "main");
    assert.equal(task.base.commit, expected);
    assert.equal(git(task.base.worktree, "rev-parse", "HEAD"), expected);
    assert.equal(git(task.base.worktree, "status", "--porcelain"), "");
    assert.equal(git(repo, "branch", "--show-current"), "feature");
    assert.equal(git(repo, "rev-parse", "main"), stale);
    assert.equal(git(repo, "status", "--porcelain"), "?? private.txt");
    git(repo, "remote", "set-url", "origin", path.join(root, "missing.git"));
    const body = { taskId: task.task.id, version: task.task.version, body: "Explain expiry", mutationId: "followup" };
    const edited = await server.tasks.message(body);
    await fs.writeFile(path.join(task.base.worktree, "followup.txt"), "previous edits");
    const followup = await settle(await server.tasks.prepare({ ...body, version: edited.task.version, mutationId: "again" }));
    assert.deepEqual(followup.base, task.base);
    assert.equal(followup.runs.at(-1).context.snapshot.digest, (await fingerprint(task.base.worktree)).digest);
    const failed = await settle(await server.tasks.create({ request: "Another task", prepare: true, mutationId: "broken" }));
    assert.equal(failed.task.state, "blocked");
    assert.match(failed.task.blockedReason, /resolve task base/);
    assert.equal(failed.base, null);
    git(repo, "config", "solumbe.baseRemote", "origin");
    git(repo, "config", "solumbe.baseBranch", "main");
    const fetchFailed = await settle(await server.tasks.create({ request: "Configured base", prepare: true, mutationId: "fetch-failed" }));
    assert.match(fetchFailed.task.blockedReason, /Could not fetch task base origin\/main/);
    assert.equal(fetchFailed.runs.length, 1);
    assert.equal(fetchFailed.base, null);
    if (process.env.CANVAS_BROWSER_TESTS === "1") {
      const { chromium } = await import("playwright-core");
      const { url } = await server.listen({ port: 0 });
      const browser = await chromium.launch({ channel: "chrome" });
      try {
        const page = await browser.newPage();
        page.setDefaultTimeout(10000);
        await page.goto(url);
        async function start(title) {
          await page.locator("#new-request").click();
          await page.locator("#request").fill(title);
          await page.locator("#send").click();
          await page.locator("#request-title").filter({ hasText: title }).waitFor();
        }
        await start("Check failed fetch");
        await page.locator("#request-status").filter({ hasText: "Could not fetch task base" }).waitFor();
        git(repo, "remote", "set-url", "origin", remote);
        await start("Check fresh base");
        const source = page.locator("#request-source").filter({ hasText: "origin/main · " + expected.slice(0, 8) });
        await source.waitFor();
        assert.equal(await source.getAttribute("title"), expected);
        await page.locator("#request-status").filter({ hasText: "Ready to start" }).waitFor();
      } finally {
        await browser.close();
      }
    }
  } finally {
    await server.close();
  }
});
