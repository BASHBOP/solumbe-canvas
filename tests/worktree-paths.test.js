import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runGit } from "../src/git.js";
import { startWorkspace } from "../src/tasks/task-base.js";

test("preparing context from a linked checkout creates an ignored worktree under the primary clone", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-placement-"));
  try {
    const repo = path.join(await fs.realpath(tmp), "primary clone");
    await fs.mkdir(repo);
    await runGit(["init", "-q", "-b", "main"], repo);
    await runGit(["-c", "user.name=Canvas Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"], repo);
    await runGit(["remote", "add", "origin", repo], repo);
    const linked = path.join(tmp, "linked");
    await runGit(["worktree", "add", "-b", "feature", linked], repo);
    const id = "run_task_" + "a".repeat(32);
    const base = await startWorkspace(linked, id);
    assert.equal(base.worktree, path.join(repo, ".solumbe", "worktrees", id));
    assert.equal(await runGit(["symbolic-ref", "--short", "HEAD"], base.worktree), "canvas/" + id);
    assert.equal(await runGit(["status", "--porcelain"], repo), "");
    await fs.writeFile(path.join(repo, ".solumbe", "project-setting"), "trackable");
    assert.equal(await runGit(["ls-files", "--others", "--exclude-standard"], repo), ".solumbe/project-setting");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
