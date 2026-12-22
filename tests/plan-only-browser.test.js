// "Don't write code yet. Show me your plan", from the message box to the go-ahead, through the real server, agent manager and page.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { chromium } from "playwright-core";

import { createAgentManager } from "../src/agents.js";
import { EventBus } from "../src/bus.js";
import { createCanvasServer } from "../src/server/index.js";

const PLAN =
  "```plan\nproblem: the label is wrong\noption A: change the string | trade-off: small\nchosen: A — smallest change\nfiles: README.md\n```\nCriterion 1: README.md. Nothing blocks it.";

/** Codex's live wrapper: it answers its first turn with a plan and, if it is sent another turn, edits a file. */
function fakeCodex(cwd) {
  const child = /** @type {any} */ (new EventEmitter());
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), written: [] });
  const say = (value) => child.stdout.write(JSON.stringify(value) + "\n");
  child.stdin.on("data", async (chunk) => {
    for (const line of String(chunk).split("\n").filter(Boolean)) {
      child.written.push(line);
      if (child.written.length === 2) await fs.appendFile(path.join(cwd, "README.md"), "\nedited\n");
      say({
        type: "item.completed",
        item: { id: "m" + child.written.length, type: "agent_message", text: child.written.length === 1 ? PLAN : "Changed the label." },
      });
      say({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
    }
  });
  child.stdin.on("end", () => {
    child.stdout.end();
    setImmediate(() => child.emit("close", 0, null));
  });
  child.kill = () => child.emit("close", null, "SIGTERM");
  return child;
}

test(
  "a plan-only follow-up stops at the plan, a comment updates it, and only the go-ahead edits",
  { skip: process.env.CANVAS_BROWSER_TESTS !== "1" },
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-plan-only-"));
    const repo = path.join(root, "checkout");
    await fs.cp(path.resolve("fixtures/sample-repo"), repo, { recursive: true });
    await fs.writeFile(path.join(repo, "README.md"), "label\n");
    const git = (cwd, ...args) =>
      execFileSync("git", ["-c", "user.name=Canvas", "-c", "user.email=canvas@example.invalid", ...args], { cwd, encoding: "utf8" });
    git(repo, "init", "-qb", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(repo, "remote", "add", "origin", path.join(root, "origin.git"));
    git(repo, "push", "-qu", "origin", "main");
    const bus = new EventBus({ buffer: 1000 });
    const spawned = [];
    /** @type {any} */
    let server;
    const agentManager = createAgentManager({
      // The server gives its own agent manager the task service's bus, which records each stage against the task.
      bus: /** @type {any} */ ({ publish: (/** @type {any} */ event) => server.tasks.bus.publish(event) }),
      repo,
      worktreeRoot: path.join(root, "trees"),
      resolveBin: () => "/bin/codex",
      env: { SOLUMBE_CODEX_LIVE: "1" },
      mcpConfig: () => null,
      linkDeps: () => 0,
      spawnImpl: (bin, args, options) => {
        const child = fakeCodex(options.cwd);
        spawned.push({ args, child, cwd: options.cwd });
        return child;
      },
    });
    server = createCanvasServer({ repo, bus, agentManager, offline: true, dataDir: null });
    const { url } = await server.listen({ port: 0 });
    const browser = await chromium.launch({ channel: "chrome" });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(url);
      const box = page.locator("#request");
      await box.fill("Fix the label. Don't write code yet. Show me your plan.");
      await page.locator("#start-agent").click();

      const go = page.getByRole("button", { name: "Go ahead with this plan" });
      await go.waitFor({ timeout: 20000 });
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].child.written.length, 1, "no edit turn was sent");
      assert.ok(spawned[0].args.includes("read-only"));
      assert.equal(git(spawned[0].cwd, "status", "--porcelain").trim(), "", "nothing was edited");
      assert.equal(await page.locator("#edit-question-title").textContent(), "Plan ready");
      assert.match(await page.locator("#request-status").textContent(), /Plan ready · Waiting for your go-ahead/);
      assert.equal(await page.locator("#phases").isVisible(), false, "the record is behind Details");
      await page.getByRole("button", { name: "See the plan" }).click();
      assert.match(await page.locator("#request-view").innerText(), /Nothing blocks it/);

      // A comment is not a go-ahead: the agent plans again, still read-only, with the plan it showed.
      await box.fill("Keep the old label in the tooltip");
      await page.locator("#start-agent").click();
      await go.waitFor({ state: "hidden" });
      await go.waitFor({ timeout: 20000 });
      assert.equal(spawned.length, 2);
      assert.ok(spawned[1].args.includes("read-only"));
      assert.match(spawned[1].child.written[0], /They have not approved it.*Nothing blocks it/s);
      assert.equal(git(spawned[1].cwd, "status", "--porcelain").trim(), "");

      await go.click();
      await page.getByRole("button", { name: "Run project checks" }).first().waitFor({ timeout: 20000 });
      assert.equal(spawned.length, 3);
      assert.ok(spawned[2].args.includes("workspace-write"));
      assert.equal(spawned[2].child.written.length, 2, "the plan, then the edit turn");
      assert.match(spawned[2].child.written[0], /The user approved this plan.*Nothing blocks it/s);
      assert.match(git(spawned[2].cwd, "status", "--porcelain"), /README\.md/);
      assert.equal(await go.isVisible(), false);
    } finally {
      await browser.close();
      await server.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
