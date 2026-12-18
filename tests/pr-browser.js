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
      const checks = Promise.withResolvers();
      let validations = 0;
      await page.route("**/validate", async (route) => {
        validations++;
        await checks.promise;
        await route.fulfill({ status: 503, json: { error: "Checks unavailable" } });
      });
      await page.getByRole("tab", { name: "Activity", exact: true }).click();
      await button("Run project checks").evaluate((node) => {
        node.click();
        node.click();
      });
      assert.equal(await page.getByRole("tab", { name: "Changes and checks", exact: true }).getAttribute("aria-selected"), "true");
      assert.ok(await button("Running checks…").isDisabled());
      checks.resolve();
      await page.locator("#action-error").filter({ hasText: "Checks unavailable" }).waitFor();
      assert.equal(validations, 1);
      assert.ok(await button("Run project checks").isEnabled());
      const create = button("Open PR");
      await create.dblclick();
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
    async verifyLinked(updateStatus) {
      await page.locator("#review-detail > summary").click();
      await page.getByText(/GitHub · Unknown.*Refresh failed/s).waitFor();
      await updateStatus("OPEN");
      await page.reload();
      await page.locator("#review-detail > summary").click();
      await page.getByText(/GitHub · Open \(Draft\)/).waitFor();
      const refresh = Promise.withResolvers();
      let attempts = 0;
      await page.route("**/pr-status", async (route) => {
        attempts++;
        await refresh.promise;
        await route.abort();
      });
      await button("Refresh PR status").evaluate((node) => {
        node.click();
        node.click();
      });
      assert.ok(await button("Refreshing PR status…").isDisabled());
      assert.ok((await page.locator("#pr-status").innerText()).includes("Open (Draft)"));
      refresh.resolve();
      await page
        .locator("#pr-status")
        .getByText(/Open .*Last confirmed.*Stale/)
        .waitFor();
      assert.equal(attempts, 1);
      await page.unroute("**/pr-status");
      await button("Retry PR status").click();
      await button("Refresh PR status").waitFor();
      const before = submissions;
      const popup = context.waitForEvent("page");
      await page.getByRole("link", { name: "View PR" }).click();
      await (await popup).waitForLoadState();
      assert.equal(context.pages().length, 2);
      assert.equal(submissions, before);
      for (const [state, label] of [
        ["MERGED", "GitHub · Merged"],
        ["OPEN", "GitHub · Open (Draft)"],
        ["CLOSED", "Closed without merging"],
      ]) {
        await updateStatus(state);
        await button("Refresh PR status").click();
        await page.locator("#pr-status").getByText(label, { exact: false }).waitFor();
        const titleStatus = label.replace("GitHub · ", "");
        await page.locator("#review-statuses").getByText(titleStatus, { exact: false }).waitFor();
        if (state === "MERGED") {
          const mergedTime = await page.evaluate(() => new Date("2026-01-01T10:00:00Z").toLocaleString());
          assert.ok((await page.locator("#pr-status").innerText()).includes(mergedTime));
          assert.match(await page.locator("#request-status").innerText(), /Ready to review/);
        }
      }
      await updateStatus(null);
      await button("Refresh PR status").click();
      await page.getByText(/Closed without merging.*Refresh failed.*Last confirmed/s).waitFor();
    },
  };
}
