import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCanvasServer } from "../src/server/index.js";

test(
  "workspace switch and reload retain simultaneous statuses and independent choices",
  { skip: process.env.CANVAS_BROWSER_TESTS !== "1", timeout: 60000 },
  async (t) => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-browser-pair-"));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", repo]);
    const server = createCanvasServer({ repo, offline: true });
    t.after(() => server.close());
    const { url } = await server.listen({ port: 0 });
    const browser = await chromium.launch({ channel: "chrome" });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const projects = ["web", "api"].map((id) => ({ id, name: id, active: id === "web", activity: { state: id === "web" ? "running" : "checking" } }));
    let task = null;
    await page.route("**/tasks/projects", (route) => {
      const body = route.request().postDataJSON();
      if (body.action === "start")
        task = {
          id: "shared",
          owner: true,
          request: body.request,
          busy: true,
          version: 1,
          projects: body.projects.map((p) => ({ ...p, name: p.id, state: p.id === "api" ? "blocked" : "checking" })),
        };
      return route.fulfill({
        json: {
          ok: true,
          projects,
          tasks: task ? [task] : [],
          task,
          taskId: task?.id,
          locations: projects.map((p) => ({ id: p.id, branch: "main", path: "/example/" + p.name, head: "abc", dirty: p.id === "api" })),
        },
      });
    });
    const native = fs.readFileSync(new URL("../src-tauri/src/projects.js", import.meta.url), "utf8");
    async function refresh() {
      await page.addScriptTag({
        content:
          native +
          "\nrenderProjects({scope:'window',projects:" +
          JSON.stringify(projects) +
          ",action:'/',protocol:location.protocol.slice(0,-1),host:location.hostname,origin:location.origin})",
      });
    }
    await page.goto(url);
    await refresh();
    const status = page.locator("#project-status");
    await status.getByText("web · running").waitFor();
    await status.getByText("api · checking").waitFor();
    await page.getByText("New multi-project task").click();
    const dialog = page.locator("#project-dialog");
    await dialog.getByLabel("Task request").fill("Update both projects");
    assert.equal(await dialog.getByLabel("web location").inputValue(), "checkout");
    assert.equal(await dialog.getByLabel("api location").inputValue(), "worktree");
    await dialog.getByLabel("web permission").selectOption("commit");
    await dialog.getByLabel("api agent").selectOption("claude");
    for (const box of await dialog.getByRole("checkbox").all()) await box.check();
    await dialog.getByText("Start projects").click();
    await dialog.locator("summary").first().click();
    assert.deepEqual(
      task.projects.map((p) => [p.location, p.permission, p.agent]),
      [
        ["checkout", "commit", "codex"],
        ["worktree", "read", "claude"],
      ],
    );
    await dialog.getByText("Close").click();
    await status.getByText("web · checking").waitFor();
    await status.getByText("api · blocked").waitFor();
    projects[0].active = false;
    projects[1].active = true;
    await page.reload();
    await refresh();
    await status.getByText("web · checking").waitFor();
    await status.getByText("api · blocked").waitFor();
    task.projects[0].state = "done";
    task.version++;
    await status.getByText("web · done").waitFor();
    await status.getByText("api · blocked").waitFor();
  },
);
