import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const runtime = process.env.CANVAS_TEST_RUNTIME;
const moduleUrl = runtime ? pathToFileURL(path.join(runtime, "src/tasks/attempt-diff.js")) : new URL("../src/tasks/attempt-diff.js", import.meta.url);
const { startAttemptDiff } = await import(moduleUrl.href);

test("packaged Solumbe evaluates a captured tree and preserves the developer's index", async () => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-gate-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("-c", "user.name=Canvas", "-c", "user.email=canvas@example.invalid", "commit", "--allow-empty", "-qm", "base");
    await fs.writeFile(path.join(repo, "notes.txt"), "staged change");
    git("add", "notes.txt");
    const index = git("write-tree");
    await fs.writeFile(path.join(repo, ".env"), "EXAMPLE=fixture");
    const capture = await startAttemptDiff(repo);
    try {
      await fs.unlink(path.join(repo, ".env"));
      const result = await capture.gate(git("rev-parse", "HEAD"));
      assert.equal(result.verdict, "FAIL");
      assert.ok(result.checks.some((check) => check.name === "Secret safety" && check.status === "FAIL"));
      assert.notEqual(result.tree, index);
      assert.equal(git("write-tree"), index);
    } finally {
      await capture.close();
    }
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});
