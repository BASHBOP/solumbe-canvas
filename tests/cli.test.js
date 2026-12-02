import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createCanvasServer } from "../src/server/index.js";

const exec = promisify(execFile);
const cli = (...args) => exec(process.execPath, ["src/cli.js", ...args], { timeout: 60000 });
const repo = path.resolve("fixtures/sample-repo");

test("emit writes pipeable JSON and preserves failed stages with a failing exit code", async () => {
  const { stdout } = await cli("emit", "--json", "explain authentication", "--repo", repo);
  assert.equal(JSON.parse(stdout).at(-1).data.valid, true);
  await assert.rejects(cli("emit", `--repo=${path.join(repo, "missing=repo")}`, "--json", "explain authentication"), (error) => {
    assert.equal(error.code, 1);
    assert.match(JSON.parse(error.stdout).at(-1).data.error, /missing=repo/);
    return true;
  });
});

test("CLI rejects misspelled commands, missing values, conflicting modes and unreadable served replays", async () => {
  await assert.rejects(cli("setup", "--yes", "false"), /Unexpected argument/);
  await assert.rejects(cli("sevre"), /Unknown command/);
  await assert.rejects(cli("serve", "--repo", "--demo"), /requires a value/);
  await assert.rejects(cli("serve", "--online", "--offline"), /either --online or --offline/);
  await assert.rejects(cli("replay", "--serve", "--port", "0", "missing-log.jsonl"), (error) => error.code === 1 && /cannot read stage log/.test(error.stderr));
});

test("terminal task appears in the running workspace and starts context preparation", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-cli-task-"));
  const checkout = path.join(tmp, "checkout");
  await fs.cp(repo, checkout, { recursive: true });
  const git = (...args) => exec("git", args, { cwd: checkout });
  await git("init", "-qb", "main");
  await git("add", ".");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  await git("clone", "--bare", "-q", checkout, path.join(tmp, "upstream.git"));
  await git("remote", "add", "origin", path.join(tmp, "upstream.git"));
  const agentManager = { worktreeRoot: path.join(tmp, "trees"), status: () => ({ enabled: false }), stopAll() {} };
  const server = createCanvasServer({ repo: checkout, offline: true, agentManager });
  try {
    const { port, url } = await server.listen({ port: 0 });
    const { stdout } = await cli("task", "--json", "explain session middleware", "--port", String(port));
    const { task } = JSON.parse(stdout);
    const { tasks } = await fetch(url + "/tasks").then((response) => response.json());
    assert.ok(tasks.some((saved) => saved.id === task.id));
    const detail = await fetch(url + "/tasks/" + task.id).then((response) => response.json());
    assert.equal(detail.messages[0].body, "explain session middleware");
    assert.equal(detail.runs[0].purpose, "context");
  } finally {
    await server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
