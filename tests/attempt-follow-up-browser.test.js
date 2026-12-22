import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { createCanvasServer } from "../src/server/index.js";

test("asking from an older attempt quotes the exact side and line in the existing draft", { skip: process.env.CANVAS_BROWSER_TESTS !== "1" }, async () => {
  const server = createCanvasServer({ repo: process.cwd(), offline: true, dataDir: null });
  const { url } = await server.listen({ port: 0 });
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const { task } = await server.tasks.call("createTask", { request: "Review duration", mutationId: "duration" });
    const page = await browser.newPage();
    const endpoint = url + "/tasks/" + task.id;
    await page.route(endpoint, async (route) => {
      const response = await route.fetch();
      const detail = await response.json();
      detail.runs = ["hour", "later"].map((id) => ({ id, purpose: "execution", status: "succeeded", input: { agent: "codex" }, outcome: {} }));
      await route.fulfill({ response, json: detail });
    });
    await page.route(endpoint + "/attempt-diff?*", (route) => {
      const hour = new URL(route.request().url()).searchParams.get("run") === "hour";
      return route.fulfill({
        json: { files: hour ? [{ path: "duration.js", status: "M", added: 1, deleted: 1, patch: "@@ -9 +12 @@\n-return minutes;\n+return hours;\n" }] : [] },
      });
    });
    await page.goto(url + "/?task=" + task.id);
    await page.locator("#tab-changes").click();
    await page.getByRole("combobox", { name: "Review attempt" }).selectOption("hour");
    // The first file of an attempt is already open.
    await page.locator(".attempt-file[open] summary").waitFor();
    const input = page.locator("#request");
    await input.fill("Explain these lines.");
    for (const label of ["removed line 9", "added line 12"]) {
      const ask = page.getByRole("button", { name: "Ask about this change in duration.js, " + label, exact: true });
      await ask.focus();
      await page.keyboard.press("Enter");
      assert(await input.evaluate((node) => node === node.ownerDocument.activeElement));
    }
    assert.equal(
      (await input.inputValue()).trim(),
      "Explain these lines.\n\nAttempt 1, duration.js:9 (removed):\n-return minutes;\n\nAttempt 1, duration.js:12 (added):\n+return hours;",
    );
  } finally {
    await browser.close();
    await server.close();
  }
});
