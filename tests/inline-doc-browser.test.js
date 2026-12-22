import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { createCanvasServer } from "../src/server/index.js";

test("a file opened from a task shows in place of the tab and Back returns to it", { skip: process.env.CANVAS_BROWSER_TESTS !== "1" }, async () => {
  const server = createCanvasServer({ repo: process.cwd(), offline: true, dataDir: null });
  const { url } = await server.listen({ port: 0 });
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const { task } = await server.tasks.call("createTask", { request: "Inline file task", mutationId: "inline-file-task" });
    const page = await browser.newPage({ viewport: { width: 1360, height: 850 } });
    page.setDefaultTimeout(5000);
    await page.goto(url + "/?task=" + task.id);
    await page.getByRole("heading", { name: task.title, exact: true }).waitFor();
    await page.getByRole("tab", { name: "Context" }).click();
    await page.locator("#panel-context").waitFor();
    const openPackageJson = async () => {
      await page.locator(".task-tools").evaluate((tools) => (tools.open = true));
      await page.locator("#file-open").click();
      await page.locator("#file-search").fill("package.json");
      await page.locator("#file-results").getByRole("button", { name: "package.json", exact: true }).click();
    };

    await openPackageJson();

    const inline = page.locator("#inline-doc");
    await inline.getByText('"name"').first().waitFor();
    assert.equal(await page.locator("#document-view").isVisible(), false, "the full-page document view stays closed");
    assert.ok(await page.locator("#request-title").isVisible(), "the task header stays on screen");
    assert.ok(await page.getByRole("tab", { name: "Context" }).isVisible(), "the tabs stay on screen");
    assert.ok(await page.locator("#ask").isVisible(), "the composer stays on screen");
    assert.equal(await page.locator("#panel-context").isVisible(), false, "the file takes the tab's place");
    assert.equal(await page.locator("#inline-doc-back").innerText(), "← Back to Context");

    await page.locator("#inline-doc-back").click();
    await page.locator("#panel-context").waitFor();
    assert.equal(await inline.isVisible(), false);

    await openPackageJson();
    await inline.waitFor();
    await page.locator("#inline-doc-back").focus();
    await page.keyboard.press("Escape");
    await page.locator("#panel-context").waitFor();
    assert.equal(await inline.isVisible(), false, "Escape closes the file");

    await openPackageJson();
    await inline.waitFor();
    await page.getByRole("tab", { name: "Changes" }).click();
    await page.locator("#panel-changes").waitFor();
    assert.equal(await inline.isVisible(), false, "switching tabs closes the file");
  } finally {
    await browser.close();
    await server.close();
  }
});

test("a repository search opens its ranked middleware file in Activity", { skip: process.env.CANVAS_BROWSER_TESTS !== "1" }, async () => {
  const server = createCanvasServer({ repo: "fixtures/sample-repo", offline: true, dataDir: null });
  const { url } = await server.listen({ port: 0 });
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const { id } = await fetch(url + "/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: "where is the auth middleware" }),
    }).then((r) => r.json());
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(url + "/?run=" + id);
    // Wide enough for the activity to sit beside the file, so it is not a tab.
    assert.equal(await page.locator("#tab-activity").isVisible(), false);
    await page.locator("#panel-activity .ranked-file").filter({ hasText: "src/auth/middleware.js" }).click();
    await page.locator("#inline-doc").getByText("authMiddleware", { exact: true }).first().waitFor();
  } finally {
    await browser.close();
    await server.close();
  }
});
