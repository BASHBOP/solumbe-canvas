import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createCanvasServer } from "../src/server/index.js";

test(
  "the IDE watches edits, routes a committed failure and publishes only the checked repair",
  { skip: process.platform === "win32", timeout: 90000 },
  async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-watcher-"));
    const repo = path.join(tmp, "repo");

    const bare = path.join(tmp, "remote.git");
    const bin = path.join(tmp, "bin");
    const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const oldPath = process.env.PATH;
    let server;
    let launches = 0;
    try {
      await Promise.all([fs.mkdir(repo), fs.mkdir(bin)]);
      git("init", "-qb", "main");
      git("config", "user.name", "Watcher");
      git("config", "user.email", "watcher@example.invalid");
      await fs.writeFile(
        path.join(repo, "package.json"),
        JSON.stringify({ scripts: { lint: "node --check impl.cjs", typecheck: "node --version", test: "node test.cjs" } }),
      );
      await fs.writeFile(path.join(repo, "impl.cjs"), "module.exports = 42;");
      await fs.writeFile(path.join(repo, "test.cjs"), "require('node:assert').equal(require('./impl.cjs'), 42);");
      git("add", ".");
      git("commit", "-qm", "passing tests");
      git("init", "--bare", "-qb", "main", bare);
      git("remote", "add", "origin", "https://github.com/test/task.git");
      // Keep GitHub's advertised URL while sending network operations to a local bare repository.
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      await fs.writeFile(
        path.join(bin, "git"),
        `#!/bin/sh
case "$1" in ls-remote|push|fetch) exec "${realGit}" -c "url.${bare}.insteadOf=https://github.com/test/task.git" "$@";; esac
exec "${realGit}" "$@"`,
        { mode: 0o755 },
      );
      await fs.writeFile(
        path.join(bin, "gh"),
        `#!/bin/sh
case "$1 $2" in
"repo view") echo main;;
"pr list") echo '[]';;
"pr create") test "$3" = "--draft" && echo "https://github.com/test/task/pull/1";;
*) exit 1;;
esac`,
        { mode: 0o755 },
      );
      process.env.PATH = bin + path.delimiter + oldPath;
      server = createCanvasServer({
        repo,
        agents: true,
        offline: true,
        agentManager: {
          status: () => ({ available: { codex: true, claude: false } }),
          stopAll() {},
          worktreeRoot: tmp,
          worktree: (id) => path.join(tmp, id),
          async launch({ id, agent, workspaceId }) {
            launches++;
            assert.equal(agent, "codex");
            const tree = path.join(tmp, workspaceId);
            await fs.writeFile(path.join(tree, "impl.cjs"), "module.exports = 42;");
            server.tasks.bus.publish({ id, stage: "agent", data: { phase: "done", workspaceId, worktree: tree } });
            return { ok: true };
          },
        },
      });
      const { url } = await server.listen({ port: 0 });
      const endpoint = url + "/test-watcher";
      const set = (enabled) =>
        fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled }) }).then((r) => r.json());
      async function waitFor(pattern) {
        let state;
        for (let i = 0; i < 150; i++) {
          state = await fetch(endpoint).then((r) => r.json());
          if (pattern.test(state.message)) return;
          await delay(200);
        }
        assert.fail(state.message);
      }
      assert.equal((await set(true)).enabled, true);
      await waitFor(/Tests passed/);
      await fs.writeFile(path.join(repo, "impl.cjs"), "module.exports = 0;");
      await waitFor(/Tests failed on local changes/);
      assert.equal(launches, 0);
      git("commit", "-qam", "regression");
      git("push", "-q", "origin", "main");
      await waitFor(/Draft PR opened/);
      assert.equal(launches, 1);
      assert.equal(await fs.readFile(path.join(repo, "impl.cjs"), "utf8"), "module.exports = 0;");
      const [task] = (await server.tasks.call("listTasks")).tasks;
      const detail = await server.tasks.call("getTask", { taskId: task.id });
      assert.equal(detail.draftPr.url, "https://github.com/test/task/pull/1");
      assert.equal(git("--git-dir", bare, "show", detail.draftPr.commit + ":impl.cjs"), "module.exports = 42;");
      await set(false);
      await set(true);
      await waitFor(/already exists/);
      assert.equal(launches, 1);
    } finally {
      await server?.close();
      process.env.PATH = oldPath;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  },
);
