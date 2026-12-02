import assert from "node:assert/strict";
import { chromium } from "playwright-core";

/** Exercise the actual workspace page against the disposable task server. */
export async function openPrBrowser(url) {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext();
  await context.route("https://github.com/**", (route) => route.fulfill({ body: "Mock GitHub pull request" }));
  const page = await context.newPage();
  page.setDefaultTimeout(45000);
  let submissions = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/draft-pr")) submissions++;
  });
  await page.goto(url);
  const button = (name) => page.getByRole("button", { name, exact: true });
  return {
    close: () => browser.close(),
    async blockedDoubleClick() {
      const create = button("Open PR");
      await create.waitFor({ state: "visible" });
      const box = await create.boundingBox();
      await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
      const pending = button("Opening PR…");
      await pending.waitFor();
      assert.ok(await pending.isDisabled());
      await page.locator("#action-error").filter({ hasText: "npm run test failed" }).waitFor();
      assert.equal(submissions, 1);
      assert.equal(context.pages().length, 1);
      await create.waitFor();
    },
    async retry(concurrent) {
      const received = page.waitForRequest((r) => r.url().endsWith("/draft-pr"));
      const response = page.waitForResponse((r) => r.url().endsWith("/draft-pr"));
      await button("Open PR").click();
      await received;
      return Promise.all([response, concurrent()]);
    },
    async verifyLinked() {
      const before = submissions;
      const popup = context.waitForEvent("page");
      await page.getByRole("link", { name: "View PR" }).click();
      await (await popup).waitForLoadState();
      assert.equal(context.pages().length, 2);
      assert.equal(submissions, before);
    },
  };
}
