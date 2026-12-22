import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { chromium } from "playwright-core";
import { plainSteps, seedPlainRun } from "./plain-run.js";

/** Five seconds of silence, so speech is still playing when it is turned off. */
function silence() {
  const data = 8000 * 5;
  const wav = Buffer.alloc(44 + data, 128);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + data, 4);
  wav.write("WAVEfmt ", 8);
  for (const [at, value] of [
    [16, 16],
    [24, 8000],
    [28, 8000],
  ])
    wav.writeUInt32LE(value, at);
  for (const [at, value] of [
    [20, 1],
    [22, 1],
    [32, 1],
    [34, 8],
  ])
    wav.writeUInt16LE(value, at);
  wav.write("data", 36);
  wav.writeUInt32LE(data, 40);
  return wav;
}

const UNAVAILABLE = "Local Kokoro speech is unavailable. Check the speech service and try again.";

test(
  "Listen is on by default, a failure offers to turn it off, and off hides the buttons, stops speech and sends nothing",
  { skip: process.env.CANVAS_BROWSER_TESTS !== "1" },
  async (t) => {
    // A running agent with a live edit, so the page itself shows the "Listen to reason" button.
    const rows = ["export function settlePayment(booking) {", "  return booking;", "}"];
    const snapshot = { phase: "planned", id: "p1", file: "src/payments.js", first: 1, line: 2, rows, reason: "Skip commission" };
    let repo = "";
    const seeded = await seedPlainRun(plainSteps().slice(0, 4), {
      running: true,
      agentManager: {
        status: () => ({ enabled: true, running: 1, available: { claude: true } }),
        takesMessages: () => true,
        planning: () => false,
        liveEdits: new Map([["run_exec", { snapshot: () => snapshot }]]),
        liveEditChanges: new EventEmitter(),
        stopAll() {},
        worktree: () => repo,
      },
    });
    repo = seeded.repo;
    const browser = await chromium.launch({ channel: "chrome" });
    t.after(async () => {
      await browser.close();
      await seeded.close();
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // The speech route is stubbed: it fails as with no Kokoro server, or answers with audio.
    let requests = 0;
    let working = false;
    await page.route("**/speech/kokoro", (route) => {
      requests++;
      return route.fulfill(working ? { contentType: "audio/wav", body: silence() } : { status: 503, json: { ok: false, error: UNAVAILABLE } });
    });
    // Keep hold of what the page plays.
    await page.addInitScript(() => {
      const Real = globalThis.Audio;
      globalThis.Audio = function () {
        return (globalThis.spoken = new Real());
      };
    });

    await page.goto(`${seeded.url}/?task=${seeded.task.id}`);
    const setting = page.locator("#listen-mode");
    const status = page.locator("#speech-status");
    const offer = page.locator("#speech-off");
    const listen = page.locator("#live-edit-listen");

    assert.equal(await setting.isChecked(), true, "on by default");
    await listen.waitFor();
    assert.equal(await offer.isVisible(), false);

    await listen.click();
    await offer.waitFor();
    assert.equal(await status.innerText(), UNAVAILABLE);
    assert.equal(requests, 1);

    await offer.click();
    assert.equal(await setting.isChecked(), false);
    assert.equal(await status.textContent(), "");
    assert.equal(await offer.isVisible(), false);
    assert.equal(await page.evaluate(() => globalThis.document.activeElement.id), "settings-open");
    assert.equal(await listen.isVisible(), false);

    await page.reload();
    await page.locator("#live-edit-reason").waitFor();
    assert.equal(await setting.isChecked(), false, "the choice survives a reload");
    assert.equal(await listen.isVisible(), false);
    assert.equal(await listen.evaluate((button) => (button.focus(), globalThis.document.activeElement === button)), false, "out of the tab order");
    // A button drawn later is hidden too.
    const later = await page.evaluate(() => {
      const button = globalThis.document.createElement("button");
      button.dataset.speak = "live-edit-reason";
      globalThis.document.getElementById("live-edit-margin").append(button);
      const { display } = globalThis.getComputedStyle(button);
      button.remove();
      return display;
    });
    assert.equal(later, "none");
    assert.equal(requests, 1, "nothing was sent while off");

    // Turned on again in Settings, then off while speech is in progress.
    await page.locator("#settings-open").click();
    await setting.check();
    await page.locator("#settings-back").click();
    working = true;
    await listen.click();
    await status.getByText("Reading aloud").waitFor();
    assert.equal(await page.evaluate(() => globalThis.spoken.paused), false);
    assert.equal(await listen.innerText(), "Stop speech");
    assert.equal(await status.textContent(), "Reading aloud");
    assert.equal(requests, 2);

    // Another tab turns it off; this one follows.
    const other = await context.newPage();
    await other.goto(seeded.url);
    await other.locator("#settings-open").click();
    await other.locator("#listen-mode").uncheck();
    await page.waitForFunction(() => globalThis.spoken.paused);
    assert.equal(await setting.isChecked(), false);
    assert.equal(await status.textContent(), "");
    assert.equal(await listen.textContent(), "Listen to reason");
    assert.equal(await listen.isVisible(), false);

    await other.locator("#listen-mode").check();
    await listen.waitFor();
    assert.equal(await setting.isChecked(), true, "turning it on restores the buttons");
    assert.deepEqual(errors, [], "no page errors");
  },
);
