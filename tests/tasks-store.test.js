import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createTaskStore, repositoryIdentity } from "../src/tasks/store.js";
import { runCheck } from "../src/tasks/checks.js";
import { verifiedCheck } from "../public/check-provenance.js";

async function fixture() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-tasks-"));
  const repo = path.join(directory, "repo");
  await fs.mkdir(repo);
  execFileSync("git", ["init", "-q", repo]);
  return { directory, repo, dataDir: path.join(directory, "data") };
}

test("check provenance survives reload and older attempt completions cannot announce success", async () => {
  const context = await fixture();
  let store = await createTaskStore(context);
  try {
    let detail = await store.call("createTask", { request: "Check provenance", mutationId: "create" });
    const taskId = detail.task.id;
    const command = [process.execPath, "-e", "process.stdout.write('verified')"];
    const commands = [command];
    detail = await store.call("updateTask", { taskId, version: detail.task.version, criteria: ["Record checks"], mutationId: "scope" });
    await store.call("beginRun", { taskId, version: detail.task.version, runId: "context", purpose: "context", input: {}, mutationId: "context" });
    detail = await store.call("finishContext", { taskId, runId: "context", context: { commands } });
    await store.call("beginRun", {
      taskId,
      version: detail.task.version,
      runId: "execution",
      purpose: "execution",
      input: { context: { commands } },
      mutationId: "run",
    });
    await store.call("recordStage", { eventId: "done", stage: { id: "execution", stage: "agent", data: { phase: "done", worktree: context.repo } } });
    detail = await store.call("getTask", { taskId });
    const provenance = {
      version: 1,
      source: "host-project",
      taskId,
      runId: "execution",
      attempt: detail.runs.at(-1).attempt,
      worktree: context.repo,
      revision: detail.task.revision,
      snapshot: "tree",
      head: "head",
      startedAt: new Date().toISOString(),
    };
    detail = await store.call("beginChecks", {
      taskId,
      version: detail.task.version,
      runId: "execution",
      id: "check",
      digest: "tree",
      commands,
      provenance,
      mutationId: "check",
    });
    const result = await runCheck(context.repo, command);
    detail = await store.call("finishChecks", {
      taskId,
      runId: "execution",
      id: "check",
      verdict: "passed",
      evidence: { results: [result], snapshotAfter: "tree" },
    });
    assert.equal(detail.checks.at(-1).verdict, "passed");
    assert.equal(verifiedCheck(detail.checks.at(-1)), true);
    const saved = detail.checks.at(-1);
    await store.close();
    store = await createTaskStore(context);
    detail = await store.call("getTask", { taskId });
    assert.deepEqual(detail.checks.at(-1), saved);
    assert.equal(verifiedCheck(detail.checks.at(-1)), true);
    detail = await store.call("beginChecks", {
      taskId,
      version: detail.task.version,
      runId: "execution",
      id: "legacy",
      digest: "tree",
      commands,
      mutationId: "legacy",
    });
    const legacyCompletion = { taskId, runId: "execution", id: "legacy", verdict: "passed", evidence: { results: [result], snapshotAfter: "tree" } };
    detail = await store.call("finishChecks", legacyCompletion);
    assert.equal(detail.checks.at(-1).verdict, "unverified");
    await assert.rejects(
      store.call("decide", { taskId, version: detail.task.version, action: "accept", runId: "execution", digest: "tree", mutationId: "unverified-accept" }),
      /passing project checks/,
    );
    await assert.rejects(store.call("finishChecks", legacyCompletion), /already finished/);
    await store.close();
    store = await createTaskStore(context);
    detail = await store.call("getTask", { taskId });
    assert.equal(detail.checks.at(-1).verdict, "unverified");
    await assert.rejects(store.call("finishChecks", legacyCompletion), /already finished/);
    detail = await store.call("beginChecks", {
      taskId,
      version: detail.task.version,
      runId: "execution",
      id: "late",
      digest: "tree",
      commands,
      provenance,
      mutationId: "late",
    });
    await store.call("beginRun", { taskId, version: detail.task.version, runId: "new-context", purpose: "context", input: {}, mutationId: "new-context" });
    detail = await store.call("finishChecks", {
      taskId,
      runId: "execution",
      id: "late",
      verdict: "passed",
      evidence: { results: [result], snapshotAfter: "tree" },
    });
    assert.equal(detail.checks.at(-1).verdict, "stale");
    const events = (await store.call("events", {})).events;
    assert.equal(events.filter((event) => event.type === "checks-finished").at(-1).data.verdict, "stale");
    await assert.rejects(
      store.call("finishChecks", { taskId, runId: "execution", id: "late", verdict: "passed", evidence: { results: [result], snapshotAfter: "tree" } }),
      /already finished/,
    );
    const blocked = await runCheck(context.repo, [path.join(context.repo, "missing-executable")]);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.passed, false);
  } finally {
    await store.close();
    await fs.rm(context.directory, { recursive: true, force: true });
  }
});

test("project check output preserves early failure diagnostics and masks secrets before truncation", async () => {
  const output = [
    "not ok 1 - early failure",
    "  ---",
    "  location: 'tests/example.test.js:12:3'",
    "  error: 'expected true'",
    "  API_KEY=fixture-sensitive-value",
    "  ...",
    "ok 2 - passing test\n".repeat(2000),
    "# tests 2\n# fail 1",
  ].join("\n");
  const result = await runCheck(os.tmpdir(), [process.execPath, "-e", "process.stdout.write(" + JSON.stringify(output) + "); process.exitCode = 1"]);
  assert.equal(result.status, "failed");
  assert.ok(result.output.length <= 16000);
  assert.match(result.output, /not ok 1 - early failure/);
  assert.match(result.output, /tests\/example.test.js:12:3/);
  assert.match(result.output, /expected true/);
  assert.match(result.output, /# fail 1/);
  assert.match(result.output, /truncated/i);
  assert.ok(!result.output.includes("fixture-sensitive-value"));
});

test("project check output retains multiple reporter failures despite oversized diagnostics", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-check-output-"));
  try {
    const script = path.join(directory, "report.cjs");
    const PK = ["PRIVATE", "KEY"].join(" ");
    const output = [
      "not ok 1 - first failure",
      "  error: " + "large assertion ".repeat(2000),
      "not ok 2 - second failure",
      "  location: 'tests/second.test.js:4:2'",
      "✖ third failure (12ms)",
      "  AssertionError: third reason",
      `-----BEGIN ${PK}-----\nprivate material\n-----END ${PK}-----`,
      "ok 4 - later success\n".repeat(2000),
      "# fail 3",
    ].join("\n");
    await fs.writeFile(script, "process.stdout.write(" + JSON.stringify(output) + "); process.exitCode = 1;");
    const result = await runCheck(directory, [process.execPath, script]);
    for (const name of ["first failure", "second failure", "third failure"]) assert.ok(result.output.includes(name));
    assert.match(result.output, /tests\/second.test.js:4:2/);
    assert.match(result.output, /third reason/);
    assert.match(result.output, /# fail 3/);
    assert.ok(!result.output.includes("private material"));
    assert.ok(result.output.length <= 16000);
    assert.equal(result.status, "failed");
    await fs.writeFile(script, "process.stdout.write('short report');");
    const short = await runCheck(directory, [process.execPath, script]);
    assert.equal(short.output, "short report");
    assert.equal(short.status, "passed");
    await fs.writeFile(script, "process.stdout.write('ordinary output '.repeat(2000) + 'END');");
    const long = await runCheck(directory, [process.execPath, script]);
    assert.match(long.output, /Output truncated/);
    assert.ok(long.output.endsWith("END"));
    assert.equal(long.output.length, 16000);
    assert.equal(long.status, "passed");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("tasks, conversation and settings survive reopening; retries are idempotent and conflicting updates roll back", async () => {
  const context = await fixture();
  let store = await createTaskStore(context);
  try {
    const input = { request: "Fix session persistence", mutationId: "create" };
    const created = await store.call("createTask", input);
    const repeated = await store.call("createTask", input);
    assert.equal(repeated.task.id, created.task.id);
    assert.equal(repeated.replayed, true);
    await assert.rejects(store.call("createTask", { ...input, request: "Different request" }), /different request/);
    const followUp = { taskId: created.task.id, version: created.task.version, body: "Preserve existing sessions", mutationId: "message" };
    const updated = await store.call("addMessage", followUp);
    await assert.rejects(store.call("updateTask", { taskId: created.task.id, version: 1, title: "Must not overwrite", mutationId: "stale" }), /Refresh/);
    await assert.rejects(
      store.call("updateTask", { taskId: created.task.id, version: updated.task.version, title: "Must roll back", criteria: [""], mutationId: "bad" }),
      /criteria/,
    );
    await store.call("settings", { values: { appearance: "dark", online: false } });
    await store.close();
    store = await createTaskStore(context);
    const restored = await store.call("getTask", { taskId: created.task.id });
    assert.equal(restored.task.title, "Fix session persistence");
    assert.equal(restored.task.version, updated.task.version);
    assert.deepEqual(
      restored.messages.map((message) => message.body),
      ["Fix session persistence", "Preserve existing sessions"],
    );
    assert.deepEqual(await store.call("settings"), { appearance: "dark", online: false });
    const events = await store.call("events", { after: 0, limit: 1 });
    assert.equal(events.events.length, 1);
    const next = await store.call("events", { after: events.cursor });
    assert.equal(next.events.length, 1);
    assert.ok(next.cursor > events.cursor);
    assert.equal((await store.call("events", { after: next.cursor })).events.length, 0);
  } finally {
    await store.close();
    await fs.rm(context.directory, { recursive: true, force: true });
  }
});

test("new tasks get a short title and renaming preserves the full instructions", async () => {
  const context = await fixture();
  const store = await createTaskStore(context);
  try {
    const request = "Update the dashboard to show outstanding invoices. Include the due dates and keep the current sort order.";
    const { task } = await store.call("createTask", { request, mutationId: "generated" });
    assert.equal(task.title, "Show outstanding invoices");
    const renamed = await store.call("updateTask", { taskId: task.id, version: task.version, title: "Invoice review", mutationId: "rename" });
    assert.equal(renamed.task.title, "Invoice review");
    assert.equal(renamed.task.request, request);
    const long = await store.call("createTask", { request: "Investigate ".repeat(12), mutationId: "long" });
    assert.ok(long.task.title.length <= 54);
    assert.match(long.task.title, /Investigate…$/);
    const custom = await store.call("createTask", { request, title: "Q4 dashboard", mutationId: "custom" });
    assert.equal(custom.task.title, "Q4 dashboard");
  } finally {
    await store.close();
    await fs.rm(context.directory, { recursive: true, force: true });
  }
});

test("attempts are saved before work; a restarted service marks unfinished work interrupted without relaunching", async () => {
  const context = await fixture();
  let store = await createTaskStore(context);
  try {
    const created = await store.call("createTask", { request: "Add export", mutationId: "create" });
    const queued = await store.call("beginRun", {
      taskId: created.task.id,
      version: 1,
      runId: "run_saved",
      purpose: "context",
      input: {},
      mutationId: "prepare",
    });
    assert.equal(queued.task.state, "running");
    assert.equal(queued.runs[0].status, "queued");
    const stage = { id: "run_saved", stage: "received", kind: "deterministic", data: { request: "Add export" } };
    const recorded = await store.call("recordStage", { eventId: "stage-one", stage });
    const duplicate = await store.call("recordStage", { eventId: "stage-one", stage });
    assert.equal(recorded.cursor, duplicate.cursor);
    assert.equal(duplicate.duplicate, true);
    await store.close();
    store = await createTaskStore(context);
    const restored = await store.call("getTask", { taskId: created.task.id });
    assert.equal(restored.task.state, "blocked");
    assert.equal(restored.runs[0].status, "interrupted");
    assert.equal(restored.stages.length, 1);
    assert.match(restored.task.blockedReason, /Inspect its worktree/);
    assert.ok((await store.call("events", {})).events.some((entry) => entry.type === "interrupted"));
  } finally {
    await store.close();
    await fs.rm(context.directory, { recursive: true, force: true });
  }
});

test("repositories are isolated and one live service owns a repository; archive retains history", async () => {
  const context = await fixture();
  const otherRepo = path.join(context.directory, "other-repo");
  await fs.mkdir(otherRepo);
  execFileSync("git", ["init", "-q", otherRepo]);
  const first = await createTaskStore(context);
  const second = await createTaskStore({ repo: otherRepo, dataDir: context.dataDir });
  try {
    const created = await first.call("createTask", { request: "Private to repo", mutationId: "create" });
    assert.equal((await second.call("listTasks", {})).tasks.length, 0);
    await assert.rejects(second.call("getTask", { taskId: created.task.id }), /not found/);
    await assert.rejects(createTaskStore(context), /already has a task service/);
    const archived = await first.call("updateTask", { taskId: created.task.id, version: 1, archived: true, mutationId: "archive" });
    assert.ok(archived.task.archivedAt);
    assert.equal((await first.call("listTasks", {})).tasks.length, 0);
    assert.equal((await first.call("listTasks", { archived: true })).tasks.length, 1);
    assert.equal((await first.call("getTask", { taskId: created.task.id })).messages.length, 1);
    const backup = await first.call("backup");
    assert.ok(backup.bytes > 0);
    const observation = { id: "old-run", stage: "result", source: "legacy", kind: "simulated" };
    assert.deepEqual(await first.call("importStages", { events: [observation, observation] }), { imported: 1, duplicates: 1 });
    const exported = await first.call("exportHistory");
    const records = (await fs.readFile(exported.file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records[0].repository.id, created.task.repositoryId);
    assert.equal(records.filter((record) => record.table === "tasks").length, 1);
    assert.equal(records.find((record) => record.row?.type === "legacy-observation").row.task_id, null);
    assert.equal((await second.call("events", {})).events.length, 0);
    assert.ok((await first.call("info")).durable);
    assert.notEqual((await repositoryIdentity(context.repo)).id, (await repositoryIdentity(otherRepo)).id);
  } finally {
    await second.close();
    await first.close();
    await fs.rm(context.directory, { recursive: true, force: true });
  }
});

test("follow-ups during an attempt are retained for the next attempt, and agent success only enters review", async () => {
  const context = await fixture();
  const store = await createTaskStore(context);
  try {
    const created = await store.call("createTask", { request: "Add export", mutationId: "create" });
    const taskId = created.task.id;
    const queued = await store.call("beginRun", { taskId, version: 1, runId: "run_context", purpose: "context", input: {}, mutationId: "prepare" });
    await store.call("addMessage", { taskId, version: queued.task.version, body: "Also include a header", mutationId: "follow-up" });
    const stale = await store.call("finishContext", { taskId, runId: "run_context", context: {} });
    assert.equal(stale.task.state, "draft");
    await assert.rejects(
      store.call("beginRun", { taskId, version: stale.task.version, runId: "run_early", purpose: "execution", input: {}, mutationId: "early" }),
      /criteria/,
    );
    const scoped = await store.call("updateTask", { taskId, version: stale.task.version, criteria: ["Retain the follow-up"], mutationId: "criteria" });
    await store.call("beginRun", { taskId, version: scoped.task.version, runId: "run_context2", purpose: "context", input: {}, mutationId: "prepare2" });
    const ready = await store.call("finishContext", { taskId, runId: "run_context2", context: { pick: { agent: "codex" } } });
    await store.call("beginRun", { taskId, version: ready.task.version, runId: "run_execution", purpose: "execution", input: {}, mutationId: "launch" });
    await store.call("recordStage", { eventId: "done", stage: { id: "run_execution", stage: "agent", data: { phase: "done", result: "Added export" } } });
    const finished = await store.call("getTask", { taskId });
    assert.equal(finished.task.state, "review");
    assert.equal(finished.runs.at(-1).status, "succeeded");
    assert.equal(finished.messages.at(-1).role, "assistant");
    assert.notEqual(finished.task.state, "done");
  } finally {
    await store.close();
    await fs.rm(context.directory, { recursive: true, force: true });
  }
});

test("a killed producer is recovered from its durable launch intent without creating another attempt", async () => {
  const context = await fixture();
  const moduleUrl = new URL("../src/tasks/store.js", import.meta.url).href;
  const script = `
    import { createTaskStore } from ${JSON.stringify(moduleUrl)};
    const store = await createTaskStore(${JSON.stringify(context)});
    const created = await store.call('createTask', {request:'Interrupted work',mutationId:'create'});
    await store.call('beginRun', {taskId:created.task.id,version:1,runId:'run_crashed',purpose:'context',input:{},mutationId:'prepare'});
    process.stdout.write(JSON.stringify({taskId:created.task.id})+'\\n');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  let store;
  try {
    const saved = await new Promise((resolve, reject) => {
      let output = "";
      const timeout = setTimeout(() => reject(new Error("Producer did not save its launch intent")), 10000);
      child.stdout.on("data", (chunk) => {
        output += String(chunk);
        if (!output.includes("\n")) return;
        clearTimeout(timeout);
        resolve(JSON.parse(output.trim()));
      });
      child.once("error", reject);
    });
    const stopped = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await stopped;
    store = await createTaskStore(context);
    const detail = await store.call("getTask", { taskId: saved.taskId });
    assert.equal(detail.task.state, "blocked");
    assert.equal(detail.runs.length, 1);
    assert.equal(detail.runs[0].status, "interrupted");
  } finally {
    child.kill();
    await store?.close();
    await fs.rm(context.directory, { recursive: true, force: true });
  }
});

test("a newer database schema is refused intact and worktrees share one repository identity", async () => {
  const context = await fixture();
  let store = await createTaskStore(context);
  try {
    await store.close();
    const database = new DatabaseSync(path.join(context.dataDir, "workspace.sqlite"));
    database.exec("PRAGMA user_version=999");
    database.close();
    await assert.rejects(createTaskStore(context), /newer Canvas version/);
    const intact = new DatabaseSync(path.join(context.dataDir, "workspace.sqlite"));
    assert.equal(intact.prepare("PRAGMA user_version").get().user_version, 999);
    intact.close();
    execFileSync("git", [
      "-c",
      "user.name=Canvas Tests",
      "-c",
      "user.email=tests@example.invalid",
      "-C",
      context.repo,
      "commit",
      "--allow-empty",
      "-qm",
      "Initial",
    ]);
    const worktree = path.join(context.directory, "worktree");
    execFileSync("git", ["-C", context.repo, "worktree", "add", "--detach", "-q", worktree]);
    assert.equal((await repositoryIdentity(context.repo)).id, (await repositoryIdentity(worktree)).id);
  } finally {
    await store.close();
    await fs.rm(context.directory, { recursive: true, force: true });
  }
});

for (const decisionMode of ["ask", "decision-first"])
  test(`a ${decisionMode} decision waits for an answer before the task can run again`, async () => {
    const context = await fixture();
    const store = await createTaskStore(context);
    try {
      const created = await store.call("createTask", { request: "Handle missing profiles", mutationId: "create" });
      const taskId = created.task.id;
      const scoped = await store.call("updateTask", { taskId, version: 1, criteria: ["Handle missing profiles"], mutationId: "scope" });
      await store.call("beginRun", { taskId, version: scoped.task.version, runId: "run_ctx", purpose: "context", input: {}, mutationId: "ctx" });
      const ready = await store.call("finishContext", { taskId, runId: "run_ctx", context: {} });
      await store.call("beginRun", {
        taskId,
        version: ready.task.version,
        runId: "run_edit",
        purpose: "execution",
        input: { decisionMode },
        mutationId: "edit",
      });
      await store.call("recordStage", {
        eventId: "done",
        stage: { id: "run_edit", stage: "agent", data: { phase: "done", result: "Decision needed: Should a missing user return 404?" } },
      });
      const waiting = await store.call("getTask", { taskId });
      assert.equal(waiting.task.state, "blocked");
      assert.match(waiting.task.blockedReason, /404/);
      await assert.rejects(
        store.call("beginRun", { taskId, version: waiting.task.version, runId: "run_retry", purpose: "context", input: {}, mutationId: "retry" }),
        /Answer the pending decision/,
      );
      assert.equal(waiting.runs.at(-1).outcome.decisionQuestion, "Should a missing user return 404?");
      const input = { taskId, version: waiting.task.version, body: "Return 404.", mutationId: "answer" };
      await assert.rejects(store.call("updateTask", { ...input, criteria: ["Bypass the pending choice"] }), /pending decision/);
      await assert.rejects(store.call("addMessage", { ...input, decisionRunId: "another-run" }), /no longer pending/);
      if (decisionMode === "decision-first") await assert.rejects(store.call("addMessage", input), /explicit answer/);
      const answered = await store.call("addMessage", { ...input, ...(decisionMode === "decision-first" ? { decisionRunId: "run_edit" } : {}) });
      assert.equal(answered.messages.at(-1).runId, "run_edit");
      assert.equal(answered.task.state, "draft");
      assert.equal(answered.task.blockedReason, null);
    } finally {
      await store.close();
      await fs.rm(context.directory, { recursive: true, force: true });
    }
  });

test("a task can be created with its acceptance criteria, which are validated like an update", async () => {
  const context = await fixture();
  const store = await createTaskStore(context);
  try {
    const created = await store.call("createTask", {
      request: "Add export",
      criteria: ["  `npm test` passes ", "Export includes archived tasks"],
      mutationId: "create",
    });
    assert.deepEqual(created.task.criteria, ["`npm test` passes", "Export includes archived tasks"]);
    assert.deepEqual((await store.call("getTask", { taskId: created.task.id })).task.criteria, created.task.criteria);
    await assert.rejects(store.call("createTask", { request: "Bad", criteria: [""], mutationId: "empty" }), /criteria/);
    await assert.rejects(store.call("createTask", { request: "Bad", criteria: "one", mutationId: "string" }), /criteria/);
    assert.equal((await store.call("listTasks", {})).tasks.length, 1, "a rejected create leaves nothing behind");
    const plain = await store.call("createTask", { request: "No criteria", mutationId: "plain" });
    assert.deepEqual(plain.task.criteria, []);
  } finally {
    await store.close();
    await fs.rm(context.directory, { recursive: true, force: true });
  }
});
