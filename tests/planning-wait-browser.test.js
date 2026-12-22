// A message sent while the agent writes its plan: the page says what it is waiting for, and moves on to Delivered and
// Answered by itself, with no reload. Needs a browser: CANVAS_BROWSER_TESTS=1.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createCanvasServer } from "../src/server/index.js";
import { fingerprint } from "../src/tasks/fingerprint.js";

test(
  "a message sent during the planning turn reads 'Waiting for the plan', then Delivered, then Answered, without a reload",
  { skip: process.env.CANVAS_BROWSER_TESTS !== "1" },
  async (t) => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-plan-wait-"));
    t.after(() => fs.rm(repo, { recursive: true, force: true }));
    const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: repo });
    git("init", "-qb", "main");
    git("commit", "--allow-empty", "-qm", "base");
    /** @type {(outcome: { ok: boolean }) => void} */
    let release = () => {};
    const held = new Promise((resolve) => (release = resolve));
    let planning = true;
    const sent = [];
    const agentManager = {
      status: () => ({ enabled: true, running: 1, available: { claude: true }, liveInput: { claude: true } }),
      launch: async () => ({ ok: true }),
      takesMessages: () => true,
      planning: () => planning,
      liveEdits: new Map(),
      liveEditChanges: new EventEmitter(),
      deliver: async (_runId, message) => (sent.push(message), held),
      stopAll() {},
      worktree: () => repo,
    };
    const server = createCanvasServer({ repo, offline: true, agentManager });
    const { url } = await server.listen({ port: 0 });
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    t.after(async () => {
      await browser.close();
      await server.close();
    });
    const created = await server.tasks.call("createTask", { request: "Fix the label", mutationId: "c" });
    const taskId = created.task.id;
    const scoped = await server.tasks.call("updateTask", { taskId, version: 1, criteria: ["Works"], mutationId: "s" });
    await server.tasks.call("beginRun", { taskId, version: scoped.task.version, runId: "run_ctx", purpose: "context", input: {}, mutationId: "bc" });
    const snapshot = await fingerprint(repo);
    await server.tasks.call("recordBase", {
      taskId,
      runId: "run_ctx",
      base: { worktree: repo, workspaceId: "run_ctx", remote: "origin", branch: "main", commit: snapshot.head },
    });
    const ready = await server.tasks.call("finishContext", {
      taskId,
      runId: "run_ctx",
      context: { pick: { agent: "claude" }, summary: {}, snapshot },
    });
    const launched = await fetch(`${url}/tasks/${taskId}/launch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: ready.task.version, agent: "claude", mutationId: "l" }),
    });
    assert.equal(launched.status, 200);

    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${url}/?task=${taskId}`);
    await page.locator("#steering-form:not([hidden])").waitFor();
    await page.fill("#steering-text", "Please keep the policy simple and say why in one comment.");
    await page.click("#steering-send");
    const state = page.locator(".steering-state").first();
    await page.locator(".steering-state", { hasText: "Waiting for the plan. It goes to the agent with the edit turn." }).waitFor();
    assert.ok(!(await state.innerText()).includes("can't take messages"), "it does not claim the agent cannot take messages");
    assert.equal(sent.length, 1);
    if (process.env.PLANNING_SCREENSHOT) await page.locator("#steering").screenshot({ path: process.env.PLANNING_SCREENSHOT });

    // The edit turn is written: the held message is delivered; the page follows by itself.
    planning = false;
    release({ ok: true });
    await page.locator(".steering-state", { hasText: "Delivered" }).waitFor({ timeout: 10000 });
    sent[0].onAnswered("Keeping it simple.");
    await page.locator(".steering-state", { hasText: "Answered" }).waitFor({ timeout: 10000 });
    assert.match(await page.locator(".steering-reply-body").innerText(), /Keeping it simple\./);
    assert.deepEqual(errors, [], "the page raised no errors");
  },
);
