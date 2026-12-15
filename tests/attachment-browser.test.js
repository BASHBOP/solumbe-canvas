import { chromium } from "playwright-core";
import { createCanvasServer } from "../src/server/index.js";
import { byteLimit } from "../public/attachment-formats.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";
test("instruction files persist in the workspace and reach only an explicit task launch", { skip: process.env.CANVAS_BROWSER_TESTS !== "1" }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "attachment-browser-"));
  const repo = path.join(tmp, "repo"),
    dataDir = path.join(tmp, "data");
  await fs.mkdir(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"]);
  const bare = path.join(tmp, "origin.git");
  execFileSync("git", ["clone", "--bare", "-q", repo, bare]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bare]);
  const launches = [];
  const agentManager = {
    liveEdits: new Map(),
    liveEditChanges: new EventEmitter(),
    worktreeRoot: path.join(tmp, "trees"),
    evidenceDir: (id) => path.join(tmp, "evidence", id),
    worktree: (id) => path.join(tmp, "trees", id),
    status: () => ({ enabled: true, available: { codex: true, claude: true }, running: 0 }),
    launch: async (input) => {
      launches.push(input);
      return { ok: true, status: 202 };
    },
    stopAll() {},
  };
  const start = () => createCanvasServer({ repo, dataDir, offline: true, agentManager });
  let server = start(),
    { url } = await server.listen({ port: 0 });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1350, height: 900 } });
  const pageTimeout = 45000;
  page.setDefaultTimeout(pageTimeout);
  const names = ["gallery.png", "brief.pdf", "notes.docx", "inventory.xlsx"];
  const sample = (n) => path.resolve("fixtures/instruction-files", n);
  const btn = (name) => page.getByRole("button", { name, exact: true });
  const input = page.locator("#file-input"),
    error = page.locator("#action-error");
  try {
    await page.goto(url);
    await input.setInputFiles({ name: "archive.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
    await error.filter({ hasText: "Unsupported file" }).waitFor();
    await input.setInputFiles({ name: "huge.txt", mimeType: "text/plain", buffer: Buffer.alloc(byteLimit + 1) });
    await error.filter({ hasText: "2 MiB" }).waitFor();
    await input.setInputFiles({ name: "broken.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-broken") });
    await page.locator("#request").fill("Review vendor reference files");
    await page.locator("#send").click();
    await error.filter({ hasText: "unreadable or corrupt" }).waitFor();
    await btn("Remove broken.pdf").click();
    await input.setInputFiles(names.map(sample));
    await btn("Remove brief.pdf").click();
    assert.equal(await page.locator("#composer-files .instruction-image").count(), 3);
    await input.setInputFiles(sample("brief.pdf"));
    await page.locator("#send").click();
    await btn("Set run criteria").waitFor();
    const [{ id }] = (await (await fetch(url + "/tasks")).json()).tasks;
    const detail = await (await fetch(url + "/tasks/" + id)).json();
    assert.equal(detail.attachments.length, 4);
    for (const file of detail.attachments)
      assert.deepEqual(Buffer.from(await (await fetch(url + "/tasks/" + id + "/files/" + file.id)).arrayBuffer()), await fs.readFile(sample(file.name)));
    assert.equal(launches.length, 0);
    await page.goto("about:blank");
    await server.close();
    server = start();
    ({ url } = await server.listen({ port: 0 }));
    await page.goto(url + "/?task=" + id);
    await page.getByRole("tab", { name: "Context", exact: true }).click();
    await page.getByRole("heading", { name: "Instruction files" }).waitFor();
    for (const name of names)
      await page
        .locator("#panel-context")
        .getByRole("link", { name: new RegExp(name) })
        .waitFor();
    const other = await server.tasks.call("createTask", {
      request: "Other task",
      mutationId: "another",
      attachments: [{ name: "other.txt", type: "text/plain", data: Buffer.from("private other task").toString("base64") }],
    });
    for (const file of detail.attachments) assert.equal((await fetch(url + "/tasks/" + other.task.id + "/files/" + file.id)).status, 404);
    await btn("Set run criteria").click();
    await page.locator(".criteria-block .criterion-new input").fill("Compare the four files");
    await btn("Save criteria").click();
    const selector = page.getByRole("combobox", { name: "Coding agent" });
    await selector.waitFor();
    for (const [agent, label] of [
      ["codex", "Codex CLI"],
      ["claude", "Claude Code"],
    ]) {
      await selector.selectOption(agent);
      const manifest = page.locator(".attachment-manifest");
      await manifest.getByText("Files for " + label).waitFor();
      for (const name of names) assert.ok((await manifest.innerText()).includes(name));
    }
    assert.equal(launches.length, 0);
    await Promise.all([page.waitForResponse((r) => r.url().endsWith("/launch")), btn("Start Claude Code").click()]);
    assert.equal(launches.length, 1);
    const launch = launches[0];
    assert.equal(launch.agent, "claude");
    assert.equal(launch.images[0].data, (await fs.readFile(sample("gallery.png"))).toString("base64"));
    assert.deepEqual(launch.references.map((f) => f.name).sort(), names.filter((n) => !n.endsWith(".png")).sort());
    assert.match(launch.references.find((f) => f.name === "inventory.xlsx").text, /Sheet: Landscape/);
    assert.equal(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }), "");
    const evidenceDir = agentManager.evidenceDir(launch.id);
    await fs.mkdir(evidenceDir, { recursive: true });
    await fs.copyFile(sample("gallery.png"), path.join(evidenceDir, "01-tool.png"));
    await server.tasks.call("recordStage", {
      eventId: "screenshot",
      stage: { id: launch.id, stage: "agent", data: { phase: "done", evidence: [{ name: "01-tool.png", from: "tool" }] } },
    });
    await page.reload();
    await page.getByRole("tab", { name: "Activity" }).click();
    const screenshot = page.locator('.screenshot-preview img[alt="01-tool.png"]');
    await screenshot.waitFor();
    await screenshot.evaluate((image) => image.decode());
    assert.equal(await screenshot.evaluate((image) => image.naturalWidth), 12);
    await screenshot.click();
    await page.locator("#inline-doc img").waitFor();
    await page.locator("#new-request").click();
    await input.setInputFiles({ name: "summary.txt", mimeType: "text/plain", buffer: Buffer.from("Summary for the scanned brief") });
    await input.setInputFiles(sample("scan.pdf"));
    await input.setInputFiles({
      name: "preview.gif",
      mimeType: "image/gif",
      buffer: Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"),
    });
    await page.locator("#request").fill("Inspect scanned brief");
    await page.locator("#send").click();
    assert.equal(launches.length, 1);
    await btn("Set run criteria").click();
    await page.locator(".criteria-block .criterion-new input").fill("Flag unreadable pages");
    await btn("Save criteria").click();
    await selector.selectOption("claude");
    await page
      .locator(".attachment-manifest")
      .getByText(/preview.gif.*Original GIF/)
      .waitFor();
    await selector.selectOption("codex");
    await page
      .locator(".attachment-manifest")
      .getByText(/preview.gif.*Cannot read/)
      .waitFor();
    await page
      .locator(".attachment-manifest")
      .getByText(/scan.pdf.*Cannot read.*possibly scanned/)
      .waitFor();
    await Promise.all([page.waitForResponse((r) => r.url().endsWith("/launch")), btn("Start Codex CLI").click()]);
    assert.deepEqual(
      launches[1].references.map((f) => f.name),
      ["summary.txt"],
    );
    assert.equal(launches[1].images.length, 0);

    await page.goto(url + "/?task=" + other.task.id);
    await page.locator("#composer-files").getByText("other.txt · Codex · extracted text").waitFor();
    await input.setInputFiles(sample("scan.pdf"));
    await page.locator("#request").fill("Inspect the scanned follow-up");
    assert.equal(launches.length, 2);
    await btn("Continue with Codex").click();
    await btn("Cancel").waitFor();
    await t.waitFor(() => assert.equal(launches.length, 3), { timeout: pageTimeout });
    assert.deepEqual(
      launches[2].references.map((file) => file.name),
      ["other.txt"],
    );
    assert.equal(launches[2].images.length, 0);
  } finally {
    await browser.close();
    await server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
