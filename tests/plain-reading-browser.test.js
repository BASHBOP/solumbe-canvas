import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { plainSteps, seedPlainRun } from "./plain-run.js";

const skip = process.env.CANVAS_BROWSER_TESTS !== "1";
const PATH_LIKE = /src\/\w|\.js\b|:\d+\b/;

test(
  "the Plain / Code switch: Code by default, Plain shows plain lines and risks with no paths, a line opens its code, the choice survives a reload",
  { skip },
  async (t) => {
    const seeded = await seedPlainRun(plainSteps());
    const browser = await chromium.launch({ channel: "chrome" });
    // The browser goes first: the server will not close while a page still holds a stream open.
    t.after(async () => {
      await browser.close();
      await seeded.close();
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
    // The timeline is behind Details, which this test reads.
    await page.addInitScript(() => globalThis.localStorage.setItem("canvas:flow-details", "1"));
    await page.goto(`${seeded.url}/?task=${seeded.task.id}`);
    await page.locator("#phases .plan-option, #phases .phase").first().waitFor();
    const pressed = (name) => page.locator(`#phases [data-reading-switch] button[data-reading="${name}"]`).getAttribute("aria-pressed");

    // Code is the default, and shows the files.
    assert.equal(await pressed("code"), "true");
    assert.equal(await pressed("plain"), "false");
    assert.match(await page.locator("#phases").innerText(), /src\/payments\.js/);

    // Plain: the agent's lines, Canvas's counts, the risks, and no path anywhere.
    await page.locator('#phases [data-reading-switch] button[data-reading="plain"]').click();
    assert.equal(await pressed("plain"), "true");
    const plain = await page.locator("#phases").innerText();
    assert.ok(plain.includes("Customers who lose a booking slot are still charged commission."));
    assert.ok(plain.includes("Payments now skip commission when the slot was taken."));
    assert.ok(plain.includes("0 checks passed. 1 failed."));
    assert.ok(plain.includes("1 check failed."), "the failed check is said in plain words");
    assert.match(plain, /1 change was not checked/);
    assert.match(plain, /Solumbe flagged 1 file as risky/);
    assert.ok(!PATH_LIKE.test(plain), "no file path or line number until a line is opened: " + plain);
    assert.equal((await page.locator('#phases .prov[data-source="Canvas counted"]').count()) > 0, true, "the counts are labelled as Canvas's own");
    assert.equal(
      await page
        .locator('#phases .plain-row[data-kind="agent"] .prov')
        .evaluateAll((nodes) => nodes.every((n) => n.dataset.source === "agent said" && n.textContent === "Agent")),
      true,
    );

    // A plain line opens the exact code it describes.
    await page.locator("#phases .plain-line", { hasText: "Refunds now keep the original charge." }).click();
    const code = page.locator("#phases .plain-code[data-plain-code='edit']");
    await code.waitFor();
    assert.match(await code.innerText(), /src\/refunds\.js:7/);
    assert.match(await code.innerText(), /Keep the original charge on refund/);
    assert.equal(await page.locator('#phases .plain-line[aria-expanded="true"]').count(), 1);

    // The choice is remembered across a reload.
    await page.reload();
    await page.locator("#phases .phase").first().waitFor();
    assert.equal(await pressed("plain"), "true");

    // Keyboard: arrows move between the two readings.
    const codeButton = page.locator('#phases [data-reading-switch] button[data-reading="code"]');
    await codeButton.focus();
    await page.keyboard.press("ArrowLeft");
    assert.equal(await pressed("plain"), "true");
    await page.keyboard.press("ArrowRight");
    assert.equal(await pressed("code"), "true");
    assert.match(await page.locator("#phases").innerText(), /src\/payments\.js/);
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => globalThis.localStorage.getItem("canvas.reading")), "code");

    // Steer in your own words from Plain: the message is anchored to the plain line and labelled as sent from Plain.
    await page.locator('#phases [data-reading-switch] button[data-reading="plain"]').click();
    await page.locator("#phases .plan-reply[aria-label*='option B']").click();
    await page.locator("#steering-text").fill("don't charge them at all");
    await page.locator("#steering-send").click();
    await page.locator("#steering-list .steering-item").first().waitFor();
    const item = await page.locator("#steering-list .steering-item").first().innerText();
    assert.match(item, /from Plain/);
    assert.ok(!/src\/|\.js\b/.test(item), "the thread shows no file path for a message sent from Plain");
    const detail = await (await fetch(`${seeded.url}/tasks/${seeded.task.id}`)).json();
    const anchor = (detail.steering ?? detail.task?.steering ?? []).at(-1)?.anchor;
    assert.deepEqual(anchor && { kind: anchor.kind, option: anchor.option, reading: anchor.reading }, { kind: "plan", option: "B", reading: "plain" });

    assert.deepEqual(errors, [], "no page errors");
  },
);

// ---- the live edit view, driven by a fake agent manager that streams a planned edit ----

const SOURCE = [
  "export function settlePayment(booking) {",
  "  const fee = commission(booking.amount);",
  "  return { bookingId: booking.id, commission: fee };",
  "}",
];
const TECHNICAL = "Skip commission when the slot was taken";
const PLAIN = "Payments now skip commission when the slot was taken.";

async function liveEditPage(t, reason) {
  const { EventEmitter } = await import("node:events");
  const changes = new EventEmitter();
  const liveEdits = new Map();
  const snapshot = (text) => ({ phase: "planned", id: "p1", file: "src/payments.js", first: 1, line: 2, rows: SOURCE, reason: text });
  liveEdits.set("run_exec", { snapshot: () => snapshot(reason) });
  let seededRepo = "";
  const manager = {
    status: () => ({ enabled: true, running: 1, available: { claude: true }, liveInput: { claude: true } }),
    takesMessages: () => true,
    planning: () => false,
    liveEdits,
    liveEditChanges: changes,
    stopAll() {},
    worktree: () => seededRepo,
  };
  const seeded = await seedPlainRun(plainSteps().slice(0, 4), { running: true, agentManager: manager });
  seededRepo = seeded.repo;
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(async () => {
    await browser.close();
    await seeded.close();
  });
  const page = await browser.newPage({ viewport: { width: 1300, height: 1500 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  page.on("response", (response) => response.status() >= 500 && errors.push(`${response.status()} ${response.url()}`));
  await page.goto(`${seeded.url}/?task=${seeded.task.id}`);
  await page.locator("#live-edit:not([hidden]) #live-edit-margin:not([hidden])").waitFor();
  return { page, errors, seeded, liveEdits, changes, snapshot };
}
const live = (page, name) => page.locator(`#live-edit [data-reading-switch] button[data-reading="${name}"]`);

test(
  "live edit view in Plain: the plain line leads, the code and file name wait for Show the code, Code shows the technical reason alone",
  { skip },
  async (t) => {
    const { page, errors } = await liveEditPage(t, `${TECHNICAL} | plain: ${PLAIN}`);
    const reason = page.locator("#live-edit-reason");
    // Code (the default): the technical reason, without the plain suffix, and the code is on screen.
    assert.equal(await reason.innerText(), TECHNICAL);
    assert.ok(await page.locator("#live-edit-text").isVisible());
    assert.equal(await page.locator("#live-edit-file").innerText(), "src/payments.js");
    assert.equal(await page.locator("#live-edit-open").isVisible(), false, "Show the code is a Plain control");

    await live(page, "plain").click();
    assert.equal(await reason.innerText(), PLAIN, "Listen reads this element: the plain line in Plain");
    assert.equal(await page.locator("#live-edit-margin-title").innerText(), "What changed");
    assert.equal(await page.locator("#live-edit-text").isVisible(), false, "code hidden");
    assert.equal(await page.locator("#live-edit-file").isVisible(), false, "file name hidden");
    assert.match(await page.locator("#live-edit-checked").innerText(), /Nothing was run after this change/);
    assert.equal(await page.locator("#live-edit-listen").isVisible(), true);
    if (process.env.PLAIN_SHOTS) await page.locator("#live-edit").screenshot({ path: `${process.env.PLAIN_SHOTS}/after-live-plain.png` });

    await page.locator("#live-edit-open").click();
    assert.equal(await page.locator("#live-edit-open").innerText(), "Hide the code");
    assert.ok(await page.locator("#live-edit-text").isVisible());
    assert.equal(await page.locator("#live-edit-file").innerText(), "src/payments.js");
    assert.match(await page.locator("#live-edit-text").innerText(), /commission\(booking\.amount\)/);
    if (process.env.PLAIN_SHOTS) await page.locator("#live-edit").screenshot({ path: `${process.env.PLAIN_SHOTS}/after-live-plain-open.png` });

    await live(page, "code").click();
    assert.equal(await reason.innerText(), TECHNICAL);
    assert.ok(!(await page.locator("#live-edit").innerText()).includes("| plain:"), "no suffix in Code");
    assert.deepEqual(errors, [], "no page errors");
  },
);

test("live edit view in Plain with no plain line shows a gap, not the technical reason, and hides Listen", { skip }, async (t) => {
  const { page, errors } = await liveEditPage(t, TECHNICAL);
  await live(page, "plain").click();
  assert.equal(await page.locator("#live-edit-reason").innerText(), "No plain line was written for this change.");
  assert.ok(!(await page.locator("#live-edit-margin").innerText()).includes(TECHNICAL));
  assert.equal(await page.locator("#live-edit-listen").isVisible(), false, "nothing to read aloud");
  await live(page, "code").click();
  assert.equal(await page.locator("#live-edit-reason").innerText(), TECHNICAL);
  assert.equal(await page.locator("#live-edit-listen").isVisible(), true);
  assert.deepEqual(errors, []);
});
