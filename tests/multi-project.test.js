import { createTaskStore, repositoryIdentity } from "../src/tasks/store.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createAgentManager } from "../src/agents.js";
import { createProjectRuns } from "../src/tasks/project-runs.js";

const git = (repo, ...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
async function fixture(t, fail = false) {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-pair-")));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const repositories = ["web", "api"].map((name) => {
    const repo = path.join(dataDir, name);
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.invalid");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "config", "core.hooksPath", path.join(repo, ".git/hooks"));
    fs.mkdirSync(path.join(repo, ".solumbe"));
    fs.writeFileSync(
      path.join(repo, ".solumbe/canvas-checks.json"),
      JSON.stringify({ commands: [[process.execPath, "-e", "if(require('fs').existsSync('fail'))process.exit(1)"]] }),
    );
    fs.writeFileSync(path.join(repo, "index.js"), "export const value=1;");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    return repo;
  });
  const scope = crypto.randomUUID(),
    other = crypto.randomUUID();
  for (const key of [scope, other]) fs.writeFileSync(path.join(dataDir, "scope-" + key + ".json"), JSON.stringify({ repositories }));
  const launches = [];
  const manager = (options) =>
    createAgentManager({
      ...options,
      planningTurn: false,
      env: { PATH: process.env.PATH },
      resolveBin: (agent) => "/stub/" + agent,
      mcpConfig: () => null,
      spawnImpl: (bin, args, opts) => {
        launches.push({ bin, args, cwd: opts.cwd });
        const read = args.includes("read-only") || args.includes("Read,Glob,Grep");
        const script =
          fail && bin.endsWith("claude")
            ? "process.exit(2)"
            : (read ? "" : "require('fs').writeFileSync('change.txt','ok');") + "console.log(JSON.stringify({type:'result',result:'finished'}))";
        return spawn(process.execPath, ["-e", script], opts);
      },
    });
  const runs = createProjectRuns({ dataDir, repo: repositories[0], manager });
  const sibling = createProjectRuns({ dataDir, repo: repositories[1], manager });
  t.after(async () => {
    await runs.close();
    await sibling.close();
  });
  const send = (action, body = {}) => runs.handle({ scope, action, ...body });
  const { projects } = await send("list");
  const choices = projects.map(({ id }, i) => ({ id, agent: i ? "claude" : "codex", permission: "commit", location: "worktree" }));
  const start = () => send("start", { projects: choices, request: "Update the value in index.js. Private prompt." });
  const get = async () => (await send("list")).tasks[0];
  const wait = async () => {
    await t.waitFor(async () => assert.equal((await get()).busy, false), { timeout: 120000, interval: 250 });
    const summary = await get();
    assert.ok(summary.projects.every((p) => !("results" in p) && !("report" in p)));
    return (await send("detail", { taskId: summary.id })).task;
  };
  const act = async (action, task) => {
    await send(action, { taskId: task.id, version: task.version });
    return wait();
  };
  return { send, start, act, wait, choices, other, scope, sibling, repositories, launches, get };
}

test("two local commits only after all current checks, scoped to original window", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.send("start", { request: "edit", projects: [f.choices[0], { ...f.choices[1], id: "/tmp" }] }));
  await assert.rejects(f.send("start", { request: "edit", projects: [f.choices[0], f.choices[0]] }));
  await f.start();
  assert.equal((await f.get()).busy, true);
  let task = await f.wait();
  assert.deepEqual(
    task.projects.map((p) => p.state),
    ["review", "review"],
    JSON.stringify(task.projects),
  );
  assert.equal((await f.sibling.handle({ action: "list", scope: f.scope })).tasks[0].id, task.id);
  await assert.rejects(f.send("check", { scope: f.other, taskId: task.id, version: task.version }));
  await assert.rejects(f.act("commit", task));
  const api = task.projects[1].worktree;
  fs.writeFileSync(path.join(api, "fail"), "");
  task = await f.act("check", task);
  assert.deepEqual(
    task.projects.map((p) => p.state),
    ["passed", "blocked"],
  );
  await assert.rejects(f.act("commit", task));
  fs.unlinkSync(path.join(api, "fail"));
  task = await f.act("check", task);
  fs.writeFileSync(path.join(api, "later"), "");
  task = await f.act("commit", task);
  assert.ok(task.projects.every((p) => !p.commit && p.state === "blocked"));
  task = await f.act("check", task);
  task = await f.act("commit", task);
  for (const [i, p] of task.projects.entries()) {
    assert.equal(p.state, "done", p.error);
    assert.equal(git(p.worktree, "rev-parse", "HEAD"), p.commit);
    assert.doesNotMatch(git(p.worktree, "log", "-1", "--format=%B"), /Private prompt/);
    assert.equal(git(f.repositories[i], "rev-parse", "HEAD"), p.base);
    assert.equal(git(p.worktree, "status", "--porcelain"), "");
  }
  assert.equal(new Set(f.launches.map((l) => l.cwd)).size, 2);
  assert.ok(f.launches.every((l) => !l.args.includes("--add-dir")));
});
test("agent failure blocks checks separately from project check failure", async (t) => {
  const f = await fixture(t, true);
  await f.start();
  const task = await f.wait();
  assert.deepEqual(
    task.projects.map((p) => p.state),
    ["review", "blocked"],
  );
  await assert.rejects(f.act("check", task));
});
test("a failing second Git hook preserves the first commit and blocks completion", async (t) => {
  const f = await fixture(t);
  await f.start();
  let task = await f.act("check", await f.wait());
  const hooks = path.join(f.repositories[1], ".git/hooks");
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  task = await f.act("commit", task);
  assert.deepEqual(
    task.projects.map((p) => p.state),
    ["done", "blocked"],
  );
  assert.ok(task.projects[0].commit);
  assert.ok(!task.projects[1].commit);
  await assert.rejects(f.act("commit", task));
});
test("real manager launches Codex and Claude with read-only restrictions", async (t) => {
  const f = await fixture(t);
  for (const p of f.choices) p.permission = "read";
  await f.start();
  const task = await f.wait();
  assert.deepEqual(
    task.projects.map((p) => p.state),
    ["review", "review"],
  );
  assert.ok(f.launches.find((l) => l.bin.endsWith("codex")).args.includes("read-only"));
  assert.ok(f.launches.find((l) => l.bin.endsWith("claude")).args.includes("Read,Glob,Grep"));
  await assert.rejects(f.act("commit", await f.act("check", task)));
});
async function checkout(f, index) {
  const info = (await f.send("locations")).locations[index];
  const choice = f.choices[index];
  delete choice.location;
  Object.assign(choice, { head: info.head, branch: info.branch });
  return info;
}
test("default task branch in web and a separate API worktree preserve both main refs", async (t) => {
  const f = await fixture(t);
  const info = await checkout(f, 0);
  assert.equal(info.branch, "main");
  assert.equal(info.dirty, false);
  await f.start();
  await assert.rejects(f.start(), /reserved/);
  let task = await f.wait();
  assert.deepEqual(
    task.projects.map((p) => p.state),
    ["review", "review"],
    JSON.stringify(task.projects),
  );
  assert.equal(task.projects[0].worktree, f.repositories[0]);
  assert.notEqual(task.projects[1].worktree, f.repositories[1]);
  assert.ok(f.launches.some((l) => l.cwd === f.repositories[0]));
  task = await f.act("commit", await f.act("check", task));
  assert.deepEqual(
    task.projects.map((p) => p.state),
    ["done", "done"],
    JSON.stringify(task.projects),
  );
  for (const [i, p] of task.projects.entries()) {
    assert.equal(git(f.repositories[i], "rev-parse", "main"), p.base);
    assert.equal(git(p.worktree, "branch", "--show-current"), p.branch);
    assert.notEqual(p.branch, "main");
  }
});
test("dirty checkout refuses before switching any branch", async (t) => {
  const f = await fixture(t);
  await checkout(f, 0);
  await checkout(f, 1);
  const file = path.join(f.repositories[1], "existing");
  fs.writeFileSync(file, "keep");
  assert.equal((await f.send("locations")).locations[1].dirty, true);
  await assert.rejects(f.start(), /separate worktree/);
  assert.equal(fs.readFileSync(file, "utf8"), "keep");
  for (const repo of f.repositories) assert.equal(git(repo, "branch", "--show-current"), "main");
});
for (const change of ["branch", "external file"])
  test("checkout blocks " + change + " after agent completion", async (t) => {
    const f = await fixture(t);
    await checkout(f, 0);
    await f.start();
    let task = await f.wait();
    const repo = f.repositories[0];
    if (change === "branch") git(repo, "branch", "-m", "other");
    else fs.writeFileSync(path.join(repo, "extra"), "preserve");
    task = await f.act("check", task);
    assert.equal(task.projects[0].state, "blocked");
    await assert.rejects(f.act("commit", task));
    assert.equal(git(repo, "rev-parse", "main"), task.projects[0].base);
    if (change !== "branch") assert.equal(fs.readFileSync(path.join(repo, "extra"), "utf8"), "preserve");
  });
test("ordinary workspace tasks prioritize current checks and ignore superseded attempts", async (t) => {
  const f = await fixture(t);
  const dataDir = path.dirname(f.repositories[0]);
  const stores = [];
  try {
    for (const repo of f.repositories) stores.push(await createTaskStore({ repo, dataDir }));
    const ids = await Promise.all(f.repositories.map(async (repo) => (await repositoryIdentity(repo)).id));
    const activity = async () => (await stores[0].call("projectActivity", { ids })).map((p) => p.state);
    async function begin(store, name) {
      const created = await store.call("createTask", { request: name, criteria: ["Check changes"], mutationId: name });
      const taskId = created.task.id;
      await store.call("beginRun", { taskId, version: created.task.version, runId: name + "ctx", purpose: "context", input: {}, mutationId: name + "prep" });
      return taskId;
    }
    const [web, api] = stores;
    const taskId = await begin(web, "web");
    await begin(api, "api");
    assert.deepEqual(await activity(), ["preparing", "preparing"]);
    const commands = [["node", "--version"]];
    const ready = await web.call("finishContext", { taskId, runId: "webctx", context: { commands } });
    await web.call("beginRun", {
      taskId,
      version: ready.task.version,
      runId: "execution",
      purpose: "execution",
      input: { context: { commands } },
      mutationId: "execute",
    });
    assert.deepEqual(await activity(), ["running", "preparing"]);
    await web.call("recordStage", { eventId: "done", stage: { id: "execution", stage: "agent", data: { phase: "done", worktree: f.repositories[0] } } });
    const review = await web.call("getTask", { taskId });
    const pending = await web.call("beginChecks", {
      taskId,
      version: review.task.version,
      id: "check",
      runId: "execution",
      commands,
      digest: "a",
      mutationId: "checking",
    });
    await begin(web, "other");
    assert.deepEqual(await activity(), ["checking", "preparing"]);
    await web.call("beginRun", { taskId, version: pending.task.version, runId: "next", purpose: "context", input: {}, mutationId: "next" });
    assert.deepEqual(await activity(), ["preparing", "preparing"]);
  } finally {
    await Promise.all(stores.map((store) => store.close()));
  }
});

test("edit-only projects can retry a failed check after their sibling passed", async (t) => {
  const f = await fixture(t);
  for (const choice of f.choices) choice.permission = "edit";
  await f.start();
  let task = await f.wait();
  const marker = path.join(task.projects[1].worktree, "fail");
  fs.writeFileSync(marker, "");
  task = await f.act("check", task);
  assert.equal(task.projects[1].state, "blocked");
  fs.unlinkSync(marker);
  task = await f.act("check", task);
  assert.ok(task.projects.every((p) => p.state === "done" && !p.commit));
  await assert.rejects(f.act("check", task));
});
