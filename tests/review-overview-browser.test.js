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
        const overview = page.getByRole("region", { name: "Review", exact: true });
        await overview.waitFor();
        assert.deepEqual(await overview.locator("#review-summary h3").allTextContents(), ["What changed", "What was tested", "Next step"]);
        assert.deepEqual(await overview.locator("dt").allTextContents(), ["Task", "PR", "Release"]);
        assert.deepEqual(await overview.locator("dd").allTextContents(), ["Accepted", "Merged", "Unverified"]);
        assert.match(await overview.locator("#review-change").innerText(), /Agent.*uncropped photos/);
        assert.match(await overview.locator("#review-verified").innerText(), /npm test passed on this worktree/);
        assert.match(await overview.locator("#review-reported-gap").innerText(), /Browser check missing.*agent report/);
        assert.match(await overview.locator("#review-next").innerText(), /Before release.*browser flow/);
        const details = overview.locator("#review-evidence");
        assert.equal(await details.isVisible(), false);
        assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));
        const artifacts = process.env.CANVAS_REVIEW_ARTIFACTS;
        await page.getByRole("link", { name: "Open pull request: Merged" }).waitFor();
        assert.equal(await page.locator("#phases").isVisible(), false);
        assert.equal(await page.locator("#pr-status").isVisible(), false);
        assert.equal(await page.locator("#steering-text").isVisible(), false);
        await page.locator("#panel-changes").getByText("gallery.css", { exact: true }).waitFor();
        if (artifacts) await page.screenshot({ path: path.join(artifacts, "Solumbe-Review-After-" + width + ".png") });
        const toggle = overview.locator("summary");
        await toggle.press("Enter");
        await details.getByText("Solumbe · npm test · Passed").waitFor();
        await details.getByRole("link", { name: "gallery-api · Preserve mixed gallery uploads" }).waitFor();
        assert.ok(await details.getByText(/Agent reported ·.*Jest suite passed/).isVisible());
        await toggle.press("Space");
        await details.waitFor({ state: "hidden" });
        await page.locator("#panel-changes .project-results > summary").click();
        await page.getByRole("button", { name: "Message the agent about check npm test" }).click();
        await overview.locator("#review-evidence").waitFor({ state: "hidden" });
        await page.locator("#steering-anchor").waitFor();
        assert.ok(await page.locator("#steering-text").evaluate((node) => node === node.ownerDocument.activeElement));
        await page.locator("#review-steering > summary").press("Space");
        await page.getByRole("tab", { name: "Activity", exact: true }).click();
        assert.ok(await page.locator("#phases").isVisible());
        assert.equal(await page.locator("#panel-changes").isVisible(), false);
        await page.getByRole("tab", { name: "Context", exact: true }).click();
        assert.equal(await page.locator("#phases").isVisible(), false);
        assert.ok(await page.locator("#panel-context").isVisible());
        const messageToggle = page.locator("#review-steering > summary");
        await messageToggle.press("Enter");
        await page.locator("#steering-text").waitFor();
        await messageToggle.press("Space");
        await page.locator("#steering-text").waitFor({ state: "hidden" });
        if (width === 390) {
          await fs.appendFile(path.join(fixture.tree, "gallery.css"), "/* changed after validation */");
          await page.reload();
          await overview.getByText("Project checks are stale for this worktree.").waitFor();
          assert.deepEqual(await overview.locator("dd").allTextContents(), ["Accepted", "Merged", "Unverified"]);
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
