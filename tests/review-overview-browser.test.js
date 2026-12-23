import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { galleryWorkspace } from "../fixtures/vendor-gallery/workspace.js";

test(
  "review starts with a decision summary and keeps evidence one keyboard action away",
  { skip: process.env.CANVAS_BROWSER_TESTS !== "1", timeout: 40000 },
  async () => {
    const fixture = await galleryWorkspace();
    let browser;
    try {
      browser = await chromium.launch({ channel: "chrome", headless: true });
      const detail = await (await fetch(fixture.url + "/tasks/" + fixture.taskId)).json();
      for (const width of [1440, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 960 } });
        page.setDefaultTimeout(8000);
        await page.route("**/pr-status", (route) => route.fulfill({ json: detail }));
        const errors = [];
        page.on("pageerror", (err) => errors.push(err.message));
        await page.goto(fixture.url + "/?task=" + fixture.taskId);
        const tab = (name) => page.locator("#tab-" + name);
        if (width === 390) await tab("activity").click();
        const overview = page.getByRole("region", { name: "Review", exact: true });
        // Five steps and the files first; the long record is closed until asked for.
        const flow = page.getByRole("region", { name: "Task flow" });
        await flow.waitFor();
        assert.equal(await flow.locator(".flow-step").count(), 5);
        assert.match(await flow.locator('[data-step="review"]').innerText(), /Your turn|Accepted/);
        await flow.getByRole("button", { name: "Edited: gallery.css" }).waitFor();
        assert.equal(await overview.isVisible(), false);
        await page.locator("#task-flow-details > summary").click();
        await overview.waitFor();
        assert.deepEqual(await overview.locator("dt").allTextContents(), ["Changed", "Tested", "Next"]);
        assert.match(await overview.locator("#review-change").innerText(), /Agent.*uncropped photos/);
        assert.match(await overview.locator("#review-verified").innerText(), /could not be verified/);
        assert.match(await overview.locator("#review-reported-gap").innerText(), /Browser check missing.*agent report/);
        assert.match(await overview.locator("#review-next").innerText(), /Run project checks/);
        assert.ok(await page.locator("#phases").isVisible(), "the review follows the work it is about");
        assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));

        // The changes: beside the thread on a wide window, a tab of their own on a narrow one.
        if (width === 390) await tab("changes").click();
        await page.locator("#panel-changes").getByText("gallery.css", { exact: true }).first().waitFor();
        assert.equal(await page.locator("#phases").isVisible(), width === 1440);
        const artifacts = process.env.CANVAS_REVIEW_ARTIFACTS;
        if (artifacts) await page.screenshot({ path: path.join(artifacts, "Solumbe-Review-After-" + width + ".png") });

        // The evidence is one key away.
        await tab("changes").focus();
        await page.keyboard.press("ArrowRight");
        const checks = page.locator("#panel-checks");
        await checks.waitFor();
        assert.deepEqual(await checks.locator("#review-statuses dt").allTextContents(), ["Task", "PR", "Release"]);
        assert.deepEqual(await checks.locator("#review-statuses dd").allTextContents(), ["Accepted", "Merged", "Unverified"]);
        await checks.getByRole("link", { name: "gallery-api · Preserve mixed gallery uploads" }).waitFor();
        assert.ok(await checks.getByText(/Agent reported ·.*Jest suite passed/).isVisible());
        await checks.getByText("Project checks · Unverified snapshot").waitFor();
        await checks.getByText(/Unknown legacy provenance/).waitFor();
        await page.getByRole("button", { name: "Message the agent about check npm test" }).click();
        await page.locator("#steering-anchor").waitFor();
        assert.ok(await page.locator("#steering-text").evaluate((node) => node === node.ownerDocument.activeElement));
        assert.equal(await page.locator("#ask").isVisible(), false, "one message box at a time");
        await page.locator("#steering-anchor button").click();
        await page.locator("#ask").waitFor();
        assert.equal(await page.locator("#steering-form").isVisible(), false);
        await tab("context").click();
        assert.ok(await page.locator("#panel-context").isVisible());
        assert.equal(await checks.isVisible(), false);
        if (width === 390) {
          await fs.appendFile(path.join(fixture.tree, "gallery.css"), "/* changed after validation */");
          await page.reload();
          await tab("activity").click();
          await overview.getByText("Project checks are stale for this worktree.").waitFor();
          await tab("checks").click();
          assert.deepEqual(await page.locator("#review-statuses dd").allTextContents(), ["Accepted", "Merged", "Unverified"]);
        }
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally {
      await browser?.close();
      await fixture.close();
    }
  },
);
