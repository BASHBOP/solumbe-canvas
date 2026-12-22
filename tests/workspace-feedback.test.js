import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { createCanvasServer } from "../src/server/index.js";

test("task feedback survives slow responses, failures and navigation", { skip: process.env.CANVAS_BROWSER_TESTS !== "1" }, async () => {
  const server = createCanvasServer({ repo: process.cwd(), offline: true, dataDir: null });
  const { url } = await server.listen({ port: 0 });
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const create = async (request) => (await server.tasks.call("createTask", { request, mutationId: request })).task;
    const a = await create("First feedback task");
    const b = await create("Second feedback task");
    for (const width of [1360, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 850 } });
      page.setDefaultTimeout(5000);
      const row = async (task) => {
        if (width === 390) await page.locator("#sidebar-toggle").click();
        await page.locator(".request-item").filter({ hasText: task.title }).click();
      };
      const hold = Promise.withResolvers();
      let first = true;
      await page.route("**/tasks/" + a.id, async (route) => {
        if (first) {
          first = false;
          await hold.promise;
          if (width === 1360) return route.continue();
        }
        await route.fulfill({ status: 503, json: { error: "Late first task failure" } });
      });
      await page.goto(url + "/?task=" + a.id);
      await page.locator(".request-item").filter({ hasText: a.title }).waitFor({ state: "attached" });
      await page.getByText("Loading task…", { exact: true }).first().waitFor();
      assert.equal(await page.locator("#loading-task-title").innerText(), a.title);
      assert.ok(await page.locator("#task-placeholder").isVisible());
      const loadingComposer = await page.locator("#ask").boundingBox();
      assert.ok(loadingComposer.y > 425, "composer stays in the lower half while details load");
      await row(b);
      await page.getByRole("heading", { name: b.title, exact: true }).waitFor();
      const lateResponse = page.waitForResponse((r) => r.url().endsWith("/" + a.id));
      hold.resolve();
      await (await lateResponse).finished();
      assert.equal(await page.locator("#request-title").innerText(), b.title);
      assert.equal(await page.locator("#action-error").isVisible(), false);
      await page.locator("#request").fill("Keep these instructions");
      await page.locator("#file-input").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
      await row(a);
      await page.getByText(/Late first task failure/).waitFor();
      assert.equal(await page.locator("#request").inputValue(), "");
      await page.unroute("**/tasks/" + a.id);
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.getByRole("heading", { name: a.title, exact: true }).waitFor();
      await row(b);
      assert.equal(await page.locator("#request").inputValue(), "Keep these instructions");
      await page.getByRole("button", { name: "Remove notes.txt" }).waitFor();
      await page.locator("#request-title").waitFor();
      const titleBefore = await page.locator("#request-title").boundingBox();
      const poll = Promise.withResolvers();
      const polled = page.waitForRequest((r) => r.url().endsWith("/" + b.id));
      await page.route("**/tasks/" + b.id, async (route) => {
        await poll.promise;
        await route.continue();
      });
      await create("Trigger a background update at " + width);
      await polled;
      assert.equal(await page.locator("#task-feedback").isVisible(), false);
      assert.equal((await page.locator("#request-title").boundingBox()).y, titleBefore.y);
      const response = page.waitForResponse((r) => r.url().endsWith("/" + b.id));
      poll.resolve();
      await (await response).finished();
      await page.unroute("**/tasks/" + b.id);
      const refresh = Promise.withResolvers();
      await page.route("**/tasks/" + b.id, async (route) => {
        await refresh.promise;
        await route.fulfill({ status: 503, json: { error: "Detail offline" } });
      });
      await row(b);
      await page.locator("#request-status").filter({ hasText: "Loading task…" }).waitFor();
      assert.equal(await page.locator("#task-feedback").isVisible(), false);
      assert.equal((await page.locator("#request-title").boundingBox()).y, titleBefore.y);
      assert.ok(await page.getByRole("heading", { name: b.title, exact: true }).isVisible());
      const input = page.locator("#request");
      await input.focus();
      await input.press("End");
      await input.pressSequentially(" while");
      refresh.resolve();
      await page.getByText("Task data is stale. Detail offline").waitFor();
      assert.ok(await input.evaluate((node) => node === node.ownerDocument.activeElement));
      await page.keyboard.type(" retrying.");
      const completeDraft = "Keep these instructions while retrying.";
      assert.equal(await input.inputValue(), completeDraft);
      await page.unroute("**/tasks/" + b.id);
      await page.locator("#retry-task").click();
      await page.locator("#task-feedback").waitFor({ state: "hidden" });
      assert.equal(await input.inputValue(), completeDraft);
      let count = 0,
        finish;
      const slow = new Promise((resolve) => {
        finish = resolve;
      });
      await page.route("**/prepare", async (route) => {
        count++;
        await slow;
        await route.fulfill({ status: 503, json: { error: "Preparation unavailable" } });
      });
      const prepare = page.getByRole("button", { name: "Prepare context", exact: true });
      await prepare.evaluate((node) => {
        node.click();
        node.click();
      });
      assert.ok(await page.getByRole("button", { name: "Preparing context…" }).isDisabled());
      finish();
      await page.getByText(/Preparation unavailable/).waitFor();
      assert.equal(count, 1);
      assert.ok(await prepare.isEnabled());
      assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
      const changesRoute = "**/workspace/changes?*";
      const file = "confirmed.txt";
      await page.route(changesRoute, (route) => route.fulfill({ json: { files: [{ path: file, status: "M" }] } }));
      await page.locator("#tab-changes").click();
      await page.locator("#panel-changes .file-row").getByText(file).waitFor();
      await page.unroute(changesRoute);
      await page.route(changesRoute, (route) => route.fulfill({ status: 503, json: { error: "Diff offline" } }));
      await page.locator("#tab-changes").click();
      await page.getByText("Changes are stale. Diff offline").waitFor();
      assert.ok(await page.locator("#panel-changes .file-row").getByText(file).isVisible());
      await page.unroute(changesRoute);
      await page.route(changesRoute, (route) => route.fulfill({ json: { files: [] } }));
      await page.locator("#retry-changes").click();
      await page.getByText("No changes against HEAD.", { exact: true }).waitFor();
      // One column: the message box is with the activity.
      if (width === 390) await page.locator("#tab-activity").click();
      const upload = Promise.withResolvers();
      let uploads = 0;
      await page.route("**/messages", async (route) => {
        uploads++;
        await upload.promise;
        await route.fulfill({ status: 503, json: { error: "Upload offline" } });
      });
      await page.locator("#send").evaluate((node) => {
        node.click();
        node.click();
      });
      await page.getByRole("button", { name: /Attaching files/ }).waitFor();
      await row(a);
      await page.locator("#request").fill("Other draft");
      upload.resolve();
      await row(b);
      await page.getByText("Upload offline").waitFor();
      if (width === 390) {
        await page.locator("#tab-checks").click();
        assert.ok(await page.getByText("Upload offline").isVisible(), "a failure stays visible on the other tabs");
        assert.equal(await input.isVisible(), false);
        await page.locator("#tab-activity").click();
      }
      assert.equal(uploads, 1);
      assert.equal(await input.inputValue(), completeDraft);
      await page.getByRole("button", { name: "Remove notes.txt" }).waitFor();
      await row(a);
      assert.equal(await page.locator("#request").inputValue(), "Other draft");
      await page.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
});

test("a saved decision clears the question and stays dismissed after reload", { skip: process.env.CANVAS_BROWSER_TESTS !== "1" }, async () => {
  const server = createCanvasServer({ repo: process.cwd(), offline: true, dataDir: null });
  const { url } = await server.listen({ port: 0 });
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const store = server.tasks;
    const { task } = await store.call("createTask", { request: "Handle missing profiles", criteria: ["Handle missing profiles"], mutationId: "create" });
    const taskId = task.id;
    await store.call("beginRun", { taskId, version: task.version, runId: "run_ctx", purpose: "context", input: {}, mutationId: "ctx" });
    const ready = await store.call("finishContext", { taskId, runId: "run_ctx", context: {} });
    await store.call("beginRun", {
      taskId,
      version: ready.task.version,
      runId: "run_edit",
      purpose: "execution",
      input: { decisionMode: "decision-first" },
      mutationId: "edit",
    });
    await store.call("recordStage", {
      eventId: "done",
      stage: { id: "run_edit", stage: "agent", data: { phase: "done", result: "Decision needed: Should a missing user return 404?" } },
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(url + "/?task=" + taskId);
    const prompt = page.locator("#edit-question");
    await prompt.getByText("Should a missing user return 404?").waitFor();
    await page.locator("#request").fill("Return 404.");
    await page.locator("#send").click();
    await prompt.waitFor({ state: "hidden" });
    const saved = await store.call("getTask", { taskId });
    assert.ok(saved.messages.some((m) => m.runId === "run_edit" && m.body === "Return 404."));
    await page.reload();
    await page.getByRole("heading", { name: task.title, exact: true }).waitFor();
    assert.equal(await prompt.isVisible(), false);
  } finally {
    await browser.close();
    await server.close();
  }
});
