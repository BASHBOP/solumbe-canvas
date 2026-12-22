import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createCanvasServer } from "../src/server/index.js";
import { openPrBrowser } from "./pr-browser.js";
import { fingerprint } from "../src/tasks/fingerprint.js";

test("review approval publishes a draft snapshot, recovers after push and preserves validation state", { skip: process.platform === "win32" }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-pr-test-"));
  const repo = path.join(tmp, "checkout");
  const bare = path.join(tmp, "origin.git");
  const bin = path.join(tmp, "bin");
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const oldPath = process.env.PATH;
  let server, ui;
  try {
    await Promise.all([fs.mkdir(repo), fs.mkdir(bin)]);
    git("init", "-qb", "main");
    git("config", "user.name", "Reviewer");
    git("config", "user.email", "review@example.invalid");
    git("commit", "--allow-empty", "-qm", "base");
    git("clone", "--bare", "-q", repo, bare);
    git("remote", "add", "origin", "https://github.com/test/task.git");
    git("checkout", "-qb", "canvas/agent");
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    await fs.writeFile(
      path.join(bin, "git"),
      `#!/bin/sh
if [ "$1" = ls-remote ] || [ "$1" = push ] || [ "$1" = fetch ]; then exec "${realGit}" -c "url.${bare}.insteadOf=https://github.com/test/task.git" "$@"; fi
exec "${realGit}" "$@"
`,
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
"repo view") echo main ;;
"pr list") if [ -e "${tmp}/response" ]; then cat "${tmp}/response"; else echo '[]'; fi ;;
"pr view") cat "${tmp}/status" ;;
"pr create")
echo create >> "${tmp}/calls"
test "$3" = --draft || exit 1
if [ ! -e "${tmp}/attempt" ]; then touch "${tmp}/attempt"; exit 1; fi
while [ "$1" != --body-file ]; do shift; done
cp "$2" "${tmp}/body"
oid=$("${realGit}" --git-dir="${bare}" for-each-ref --format='%(objectname)' refs/heads/solumbe/)
echo "[{\\"state\\":\\"OPEN\\",\\"url\\":\\"https://github.com/test/task/pull/1\\",\\"headRefOid\\":\\"$oid\\"}]" > "${tmp}/response"
echo "timeout after provider accepted request" >&2
exit 1 ;;
*) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    process.env.PATH = bin + path.delimiter + oldPath;
    const start = () =>
      createCanvasServer({ repo, dataDir: path.join(tmp, "history"), agentManager: { worktree: () => repo, stopAll() {}, status: () => ({ enabled: true }) } });
    server = start();
    const { url } = await server.listen({ port: 0 });
    const task = (await server.tasks.call("createTask", { request: "Add notes", criteria: ["Include notes"], mutationId: "new" })).task;
    const taskId = task.id;
    const call = (name, args) => server.tasks.call(name, { taskId, ...args });
    const scoped = await call("updateTask", { version: task.version, criteria: ["Include notes"], mutationId: "scope" });
    await call("beginRun", { version: scoped.task.version, purpose: "context", runId: "context", input: {}, mutationId: "prepare" });
    const context = { snapshot: await fingerprint(repo), commands: [] };
    const ready = await call("finishContext", { runId: "context", context });
    await call("beginRun", { version: ready.task.version, purpose: "execution", runId: "agent", input: { context }, mutationId: "launch" });
    await fs.writeFile(path.join(repo, "notes.md"), "Task changes");
    for (const file of ["evidence/before/home.png", "evidence/after/home.png", "evidence/after/notes.txt", "evidence/kept.png"]) {
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), "x");
    }
    await call("recordStage", { eventId: "done", stage: { id: "agent", stage: "agent", data: { phase: "done", worktree: repo } } });

    let detail = await call("getTask", {});
    const post = (action, values) =>
      fetch(url + "/tasks/" + taskId + "/" + action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: detail.task.version, mutationId: action, ...values }),
      });
    assert.equal((await post("draft-pr", { version: 0 })).status, 409);
    assert.equal((await post("messages", { body: "Approved" })).ok, false);
    await assert.rejects(fs.stat(path.join(tmp, "attempt")), { code: "ENOENT" });
    const scripts = { lint: "node --version", typecheck: "node --version", test: 'node -e "process.exit(1)"' };
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ scripts }));
    if (process.env.CANVAS_BROWSER_TESTS === "1") {
      ui = await openPrBrowser(url);
      await ui.blockedDoubleClick();
    }
    const rejected = await post("draft-pr", {});
    assert.match((await rejected.json()).error, /npm run test failed/);
    assert.equal(git("--git-dir", bare, "branch", "--list", "solumbe/*"), "");
    scripts.test = "node --version";
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ scripts }));
    const checked = await fingerprint(repo);
    assert.equal((await post("messages", { body: "Approved" })).ok, false);
    assert.ok(await fs.stat(path.join(tmp, "attempt")));
    // Advance the remote independently. An add/add conflict includes the task's uncommitted file.
    const writer = path.join(tmp, "writer");
    git("clone", "-q", bare, writer);
    git("-C", writer, "config", "user.name", "Upstream fixture");
    git("-C", writer, "config", "user.email", "upstream@example.invalid");
    await fs.writeFile(path.join(writer, "notes.md"), "upstream");
    git("-C", writer, "add", "notes.md");
    git("-C", writer, "commit", "-qm", "upstream notes");
    git("-C", writer, "push", "-q", "origin", "main");
    const conflict = await (await post("draft-pr", {})).json();
    assert.match(conflict.error, /conflicts with origin\/main[\s\S]+notes.md/);
    assert.equal((await fs.readFile(path.join(tmp, "calls"), "utf8")).trim(), "create");
    git("-C", writer, "revert", "--no-edit", "HEAD");
    git("-C", writer, "push", "-q", "origin", "main");
    const updateStatus = async (state) => {
      if (!state) return fs.rm(path.join(tmp, "status"), { force: true });
      await fs.writeFile(
        path.join(tmp, "status"),
        JSON.stringify({ state, headRefOid: saved.draftPr.commit, isDraft: state === "OPEN", mergedAt: state === "MERGED" ? "2026-01-01T10:00:00Z" : null }),
      );
    };
    const approve = () => post("messages", { body: "Ok approved now open PR" });
    const [retry, concurrent] = ui ? await ui.retry(approve) : await Promise.all([post("draft-pr", {}), approve()]);
    const saved = await retry.json();
    assert.equal(concurrent.status, 200, JSON.stringify(await concurrent.clone().json()));
    assert.deepEqual((await concurrent.json()).draftPr, saved.draftPr);
    assert.equal(saved.draftPr.repository, "test/task");
    assert.equal(saved.draftPr.number, 1);
    assert.equal((await fs.readFile(path.join(tmp, "calls"), "utf8")).trim(), "create\ncreate");
    if (ui) await ui.verifyLinked(updateStatus);
    await updateStatus(null);
    const unknown = (await (await post("pr-status", {})).json()).linkedPr;
    if (!ui) {
      assert.ok(unknown.error);
      assert.equal(unknown.state, undefined);
    }
    for (const state of ["OPEN", "MERGED", "OPEN", "CLOSED"]) {
      await updateStatus(state);
      const confirmed = (await (await post("pr-status", {})).json()).linkedPr;
      assert.equal(confirmed.state, state);
      assert.equal(confirmed.headRefOid, saved.draftPr.commit);
      assert.equal(Boolean(confirmed.mergedAt), state === "MERGED");
      await updateStatus(null);
      const failed = (await (await post("pr-status", {})).json()).linkedPr;
      assert.equal(failed.state, state);
      assert.equal(failed.checkedAt, confirmed.checkedAt);
      assert.equal(failed.headRefOid, confirmed.headRefOid);
      assert.ok(failed.error);
    }
    assert.equal(saved.task.state, "review");
    assert.equal(saved.runs.length, 2);
    assert.equal(saved.draftPr.url, "https://github.com/test/task/pull/1");
    assert.equal(git("--git-dir", bare, "show", saved.draftPr.branch + ":notes.md"), "Task changes");
    assert.deepEqual(
      git("--git-dir", bare, "ls-tree", "-r", "--name-only", saved.draftPr.branch, "evidence").split("\n"),
      ["evidence/after/notes.txt", "evidence/kept.png"],
      "review screenshots stay out of the pull request, and nothing else does",
    );
    const body = await fs.readFile(path.join(tmp, "body"), "utf8");
    for (const name of Object.keys(scripts)) assert.ok(body.includes("npm run " + name + ": passed"));
    assert.match(body, /unknown · osa\.age-assurance-highly-effective/);
    assert.match(body, /### aiglare/);
    await fs.writeFile(
      path.join(tmp, "response"),
      JSON.stringify([{ url: saved.draftPr.url, headRefOid: saved.draftPr.commit, state: "OPEN", isDraft: true }]),
    );
    assert.deepEqual((await (await post("draft-pr", {})).json()).draftPr, saved.draftPr);
    const nextContext = await call("beginRun", { version: detail.task.version, purpose: "context", runId: "next-context", input: {}, mutationId: "next" });
    assert.equal(nextContext.linkedPr.state, "CLOSED");
    assert.equal(nextContext.linkedPr.url, saved.draftPr.url);
    const retryContext = { snapshot: checked, commands: [["npm", "run", "test"]] };
    const nextReady = await call("finishContext", { runId: nextContext.runs.at(-1).id, context: retryContext });
    await call("beginRun", { version: nextReady.task.version, purpose: "execution", runId: "retry", input: { context: retryContext }, mutationId: "retry" });
    await call("recordStage", { eventId: "failed", stage: { id: "retry", stage: "agent", data: { phase: "failed", workspaceId: "agent", worktree: repo } } });
    detail = await call("getTask", {});
    assert.equal(detail.canOpenDraft, true);
    await fs.writeFile(path.join(repo, "notes.md"), "Unreviewed change");
    const changed = await post("messages", { body: "Open Pr now" });
    assert.match((await changed.json()).error, /failed run changed the worktree/);
    await fs.writeFile(path.join(repo, "notes.md"), "Task changes");
    assert.equal((await post("messages", { body: "Open Pr now" })).status, 200);
    assert.equal((await fingerprint(repo)).digest, checked.digest);
    assert.equal((await call("events", {})).events.filter((e) => e.type === "draft-pr-opened").length, 2);
    const follow = await call("updateTask", { version: detail.task.version, criteria: ["Open PR"], mutationId: "follow" });
    const ctx = await call("beginRun", { version: follow.task.version, purpose: "context", runId: "more-context", input: {}, mutationId: "more-context" });
    const more = await call("finishContext", { runId: ctx.runs.at(-1).id, context: retryContext });
    await call("beginRun", { version: more.task.version, purpose: "execution", runId: "more", input: { context: retryContext }, mutationId: "more" });
    await fs.writeFile(path.join(repo, "notes.md"), "Follow-up changes");
    await call("recordStage", { eventId: "more-done", stage: { id: "more", stage: "agent", data: { phase: "done", workspaceId: "agent", worktree: repo } } });
    async function waitForPublication(id) {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const current = await server.tasks.call("getTask", { taskId: id });
        if (current.draftError) assert.fail(current.draftError);
        if (current.draftPr) return current;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.fail("Draft publication timed out");
    }
    detail = await waitForPublication(taskId);
    assert.equal(detail.draftPr?.url, saved.draftPr.url, detail.draftError);
    assert.equal(git("--git-dir", bare, "rev-parse", detail.draftPr.branch + "^"), saved.draftPr.commit);
    assert.equal(git("--git-dir", bare, "show", detail.draftPr.branch + ":notes.md"), "Follow-up changes");
    assert.equal((await fs.readFile(path.join(tmp, "calls"), "utf8")).trim(), "create\ncreate");
    assert.equal(detail.task.state, "review");
    const validate = await post("validate", { mutationId: "final-checks" });
    assert.equal(validate.status, 200);
    detail = await validate.json();
    assert.equal(detail.checks.at(-1).verdict, "passed");
    const accepted = await post("accept", { mutationId: "final-accept" });
    assert.equal((await accepted.json()).task.state, "done");
    // A new task with an explicit publishing criterion needs no button click.
    const fresh = await server.tasks.call("createTask", { request: "Publish the gallery notes", criteria: ["Open a draft PR."], mutationId: "fresh-task" });
    const freshId = fresh.task.id;
    const freshCall = (name, fields) => server.tasks.call(name, { taskId: freshId, ...fields });
    const freshContext = await freshCall("beginRun", {
      version: fresh.task.version,
      purpose: "context",
      runId: "fresh-context",
      input: {},
      mutationId: "fresh-context",
    });
    const prepared = await freshCall("finishContext", { runId: freshContext.runs.at(-1).id, context: retryContext });
    await freshCall("beginRun", {
      version: prepared.task.version,
      purpose: "execution",
      runId: "fresh-execution",
      input: { context: retryContext },
      mutationId: "fresh-execution",
    });
    await fs.writeFile(
      path.join(bin, "gh"),
      '#!/bin/sh\ncase "$1 $2" in\n"repo view") echo main ;;\n"pr list") echo "[]" ;;\n"pr create") test "$3" = --draft && echo https://github.com/test/task/pull/2 ;;\n*) exit 1 ;;\nesac\n',
    );
    await freshCall("recordStage", {
      eventId: "fresh-done",
      stage: { id: "fresh-execution", stage: "agent", data: { phase: "done", workspaceId: "agent", worktree: repo } },
    });
    const auto = await waitForPublication(freshId);
    assert.equal(auto.draftPr.number, 2);
    assert.equal(auto.task.state, "review");
    await ui?.close();
    ui = null;
    const linked = (await call("getTask", {})).linkedPr;
    await server.close();
    server = start();
    assert.deepEqual((await call("getTask", {})).linkedPr, linked);
  } finally {
    await ui?.close();
    await server?.close();
    process.env.PATH = oldPath;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
