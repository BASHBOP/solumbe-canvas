import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCanvasServer } from "../src/server/index.js";

test("watcher reports a dirty task checkout's failing test and clears it after a local fix", { timeout: 60000 }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-watcher-"));
  const repo = path.join(tmp, "repo"),
    tree = path.join(tmp, "task"),
    id = "run_task_" + "a".repeat(32);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  // A nested node --test inherits this marker and skips its tests. Launch the fixture as the desktop app would.
  const runnerContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  let server;
  try {
    await fs.mkdir(repo);
    git("init", "-qb", "main");
    await fs.writeFile(path.join(repo, "package.json"), JSON.stringify({ scripts: { test: "node --test --test-reporter=tap label.test.cjs" } }));
    await fs.writeFile(
      path.join(repo, "label.test.cjs"),
      "require('node:test')('missing label returns empty',()=>require('node:assert/strict').equal(require('./label.cjs'),''));",
    );
    await fs.writeFile(path.join(repo, "label.cjs"), "module.exports='';");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
    git("worktree", "add", "-b", "canvas/" + id, tree);
    server = createCanvasServer({
      repo,
      offline: true,
      agentManager: { status: () => ({ available: {} }), worktree: (key) => (key === id ? tree : null), stopAll() {} },
    });
    const { url } = await server.listen({ port: 0 });
    const api = url + "/test-watcher";
    const set = (enabled, root) => fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled, root }) });
    async function waitFor(message) {
      let latest;
      for (let i = 0; i < 120; i++) {
        const state = await (await fetch(api)).json();
        latest = state;
        if (state.message === message) return state;
        await delay(200);
      }
      assert.fail("Expected " + message + ": " + JSON.stringify(latest));
    }
    assert.equal((await set(true, "/tmp")).status, 400);
    await fs.writeFile(path.join(tree, "label.cjs"), "module.exports=null;");
    assert.equal((await set(true, id)).status, 200);
    const failed = await waitFor("Tests failed");
    assert.equal(failed.root, id);
    assert.match(failed.failure.tests.join("\n"), /missing label returns empty/);
    assert.match(failed.failure.output, /AssertionError|ERR_ASSERTION/);
    assert.deepEqual((await server.tasks.call("listTasks")).tasks, []);
    assert.equal(await fs.readFile(path.join(tree, "label.cjs"), "utf8"), "module.exports=null;");
    await fs.writeFile(path.join(tree, "label.cjs"), "module.exports='';");
    assert.equal((await waitFor("Tests passed")).failure, null);
    assert.equal((await (await set(false, id)).json()).failure, null);
  } finally {
    await server?.close();
    if (runnerContext !== undefined) process.env.NODE_TEST_CONTEXT = runnerContext;
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
