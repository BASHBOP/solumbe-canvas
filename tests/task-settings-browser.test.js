import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createCanvasServer } from "../src/server/index.js";

test("Task settings edits and persists criteria alongside the title", { skip: process.env.CANVAS_BROWSER_TESTS !== "1", timeout: 90000 }, async (t) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-settings-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", repo]);
  const server = createCanvasServer({ repo, offline: true });
  const { url } = await server.listen({ port: 0 });
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const { task } = await server.tasks.call("createTask", {
      request: "Verify duration",
      criteria: ["Keep seconds", "Show minutes"],
      mutationId: "settings-test",
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(15000);
    page.on("pageerror", (error) => t.diagnostic("Browser error: " + error.message));
    t.signal.addEventListener("abort", () => void browser.close(), { once: true });
    t.diagnostic("Opening task settings");
    await page.goto(url + "/?task=" + task.id);
    await page.locator(".task-tools summary").click();
    await page.getByRole("button", { name: "Task settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Task settings" });
    const title = dialog.getByLabel("Title", { exact: true });
    const save = dialog.getByRole("button", { name: "Save task settings" });
    await title.fill("Duration formatting");
    await dialog.getByLabel("Criterion 1", { exact: true }).fill("8 seconds gives 8s");
    await dialog.getByRole("button", { name: "Remove criterion 2" }).click();
    await dialog.getByLabel("Add a criterion").fill("3600 seconds gives 1h");
    await save.click();
    t.diagnostic("Waiting for criteria settings to save and close");
    await dialog.waitFor({ state: "hidden" });
    const detail = () => server.tasks.call("getTask", { taskId: task.id });
    t.diagnostic("Waiting for prepared context");
    await t.waitFor(async () => assert.equal((await detail()).task.state, "ready"), { timeout: 45000 });
    const before = (await detail()).task;
    assert.deepEqual(before.criteria, ["8 seconds gives 8s", "3600 seconds gives 1h"]);
    await page.reload();
    t.diagnostic("Reopening persisted task settings");
    await page.locator(".task-tools summary").click();
    await page.locator("#rename-task").click();
    assert.equal(await title.inputValue(), "Duration formatting");
    assert.equal(await dialog.getByLabel("Criterion 2", { exact: true }).inputValue(), "3600 seconds gives 1h");
    await title.fill("Whole hours");
    await save.click();
    t.diagnostic("Waiting for title settings to save and close");
    await dialog.waitFor({ state: "hidden" });
    const after = (await detail()).task;
    assert.equal(after.title, "Whole hours");
    assert.equal(after.revision, before.revision);
    assert.equal(after.state, before.state);
  } finally {
    await browser.close();
    await server.close();
  }
});
