import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { galleryWorkspace } from "../fixtures/vendor-gallery/workspace.js";

test(
  "an interface task opens on its before and after screenshots, compared by mouse or keyboard",
  { skip: process.env.CANVAS_BROWSER_TESTS !== "1", timeout: 40000 },
  async () => {
    const fixture = await galleryWorkspace();
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    try {
      // Real pictures of a real page, saved the way the agent is asked to save them.
      const camera = await browser.newPage({ viewport: { width: 600, height: 400 } });
      const dir = fixture.tree + ".evidence";
      await fs.mkdir(dir, { recursive: true });
      const evidence = [];
      for (const file of ["before/grid", "after/grid", "after/detail"]) {
        await camera.setContent(`<body style="background:${file.startsWith("before") ? "#fdd" : "#dfd"}"><h1>${file}</h1>`);
        const name = `0${evidence.length + 1}-worktree.png`;
        await fs.writeFile(path.join(dir, name), await camera.screenshot());
        evidence.push({ name, mediaType: "image/png", from: "worktree", path: `evidence/${file}.png` });
      }
      const row = fixture.db.prepare("SELECT id,outcome FROM runs WHERE task_id=? AND purpose='execution'").get(fixture.taskId);
      fixture.db.prepare("UPDATE runs SET outcome=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(row.outcome), evidence }), row.id);
      fixture.db.prepare("UPDATE tasks SET state='review' WHERE id=?").run(fixture.taskId);

      for (const width of [1440, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto(`${fixture.url}/?task=${fixture.taskId}`);
        const panel = page.locator("#panel-screens");
        await panel.waitFor();
        assert.equal(await page.locator("#tab-screens").getAttribute("aria-selected"), "true", "the gallery is the default in review");
        assert.equal(await panel.locator(".shot-compare img").count(), 2);
        await panel.locator(".shot-compare img").evaluateAll((images) => Promise.all(images.map((image) => image.decode())));

        const slider = panel.getByRole("slider", { name: "Compare before and after" });
        await slider.focus();
        await page.keyboard.press("ArrowRight");
        assert.equal(await slider.getAttribute("aria-valuetext"), "51% before, 49% after");
        const box = await slider.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + 60);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width * 0.2, box.y + 60, { steps: 5 });
        await page.mouse.up();
        const at = Number(await slider.inputValue());
        assert.ok(at >= 17 && at <= 23, `dragging moves the divider to the pointer, got ${at}`);

        await panel.getByRole("button", { name: "Side by side" }).click();
        assert.deepEqual(await panel.locator("figcaption").allTextContents(), ["Before", "After"]);
        await panel.getByRole("button", { name: "Next screen" }).click();
        await panel.getByText("No before screenshot was saved for this screen").waitFor();
        assert.ok(await panel.getByRole("button", { name: "Slide" }).isDisabled(), "there is nothing to compare");
        assert.ok(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth));

        await panel.getByRole("button", { name: "Point the agent at this screen" }).click();
        await page.locator("#steering-anchor").getByText("About screen Detail").waitFor();
        assert.ok(await page.locator("#steering-text").evaluate((node) => node === node.ownerDocument.activeElement));
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally {
      await browser.close();
      await fixture.close();
    }
  },
);
