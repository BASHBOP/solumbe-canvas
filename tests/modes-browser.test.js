// The Pair question, through the real page (behind CANVAS_BROWSER_TESTS=1): rendered in Code and Plain from the recorded events,
// answered with the page's own button, hostile text inert, and no page errors or server errors on the way.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { chromium } from "playwright-core";
import { maskDeep } from "../public/mask.js";
import { stageEvent } from "../src/schema.js";
import { START, decidedStep, planMessage, planQuestion, readSteps, seedPlainRun, waitingStep } from "./modes-run.js";

const skip = process.env.CANVAS_BROWSER_TESTS !== "1";

test("a Pair decision is asked in Code and in Plain, answered through the page, and recorded as you said", { skip }, async (t) => {
  const hostile = { label: '<img src=x onerror="window.__pwned=1"> keep going', plain: "" };
  const answers = [];
  let seeded;
  const manager = {
    status: () => ({ enabled: true, running: 1, available: { claude: true }, liveInput: { claude: true } }),
    liveEdits: new Map(),
    liveEditChanges: new EventEmitter(),
    planning: () => false,
    stopAll() {},
    worktree: () => seeded.repo,
    takesMessages: () => true,
    waitingDecision: () => (answers.length ? null : { id: "d1" }),
    modeOf: () => ({ mode: "pair", decisionPoints: true }),
    setMode: (_id, mode) => ({ ok: true, status: 200, mode, changed: true }),
    answerDecision: (id, answer) => {
      answers.push({ id, ...answer });
      // What the real manager does next: records who decided, in the mode it was taken in.
      void seeded.server.tasks.call("recordStage", {
        eventId: "answered",
        stage: stageEvent({
          id: "run_exec",
          stage: "agent",
          kind: "model",
          source: "task",
          data: maskDeep({
            agent: "claude",
            worktree: seeded.repo,
            workspaceId: "run_ctx",
            phase: "step",
            step: decidedStep("you", "pair", answer.choice),
          }),
        }),
      });
      return { ok: true, status: 200 };
    },
  };
  const question = waitingStep();
  question.options = [...question.options.slice(0, 1), { ...question.options[1], ...hostile }];
  seeded = await seedPlainRun([...readSteps, planMessage(), question], { running: true, agentManager: manager, start: START });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(async () => {
    await browser.close();
    await seeded.close();
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  // The timeline is behind Details, which this test reads.
  await page.addInitScript(() => globalThis.localStorage.setItem("canvas:flow-details", "1"));
  const problems = [];
  page.on("pageerror", (error) => problems.push("pageerror: " + error.message));
  page.on("console", (message) => message.type() === "error" && problems.push("console: " + message.text()));
  page.on("response", (response) => response.status() >= 500 && problems.push(`${response.status()} ${response.url()}`));
  await page.goto(`${seeded.url}/?task=${seeded.task.id}`);
  const card = page.locator('#decision-dock .decision-question[data-decision="d1"]');
  await card.waitFor();

  // Code: the mode, the question, one choice per option with the agent's words, its own pick marked.
  assert.match(await page.locator("#phases .mode-badge").innerText(), /Pair mode/);
  const code = await card.innerText();
  assert.match(code, /Which way should the agent go\?/);
  assert.match(code, /Option A/);
  assert.match(code, /Option B/);
  assert.match(code, /Agent recommends: .*smallest change/s);
  assert.equal(await card.locator('.decision-option[data-recommended="true"]').getAttribute("data-option"), "A");
  assert.equal(await card.locator("img").count(), 0, "markup in an option is text, not an element");
  assert.equal(await page.evaluate(() => globalThis.__pwned), undefined);
  assert.ok(code.includes('<img src=x onerror="window.__pwned=1">'), "shown as the literal text the agent wrote");
  assert.match(await page.locator("#request-status").innerText(), /Waiting for your decision/);

  // The controls are buttons: focusable, with a visible focus ring, and "Send my answer" is the primary one.
  const choose = card.locator('.decision-option[data-option="A"] button.decision-choose');
  await choose.focus();
  assert.notEqual(await choose.evaluate((node) => globalThis.getComputedStyle(node).outlineStyle), "none", "visible focus");
  assert.equal(await choose.evaluate((node) => globalThis.getComputedStyle(node).borderTopWidth), "1px", "outlined");
  assert.equal(await card.locator("button.primary.decision-send").count(), 1);
  assert.equal(await card.locator(".decision-option[data-recommended] .decision-recommends").count(), 1, "the recommendation is a line of its own");

  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  assert.ok(await card.isVisible(), "a pending Pair decision stays reachable on another tab");

  // A redraw while the user is typing keeps the words.
  const own = card.locator(".decision-own input");
  await own.fill("Use the profile name");

  // Plain: the agent's plain lines under "agent said"; the option with no plain line is a gap.
  await page.locator('#phases [data-reading-switch] button[data-reading="plain"]').click();
  const plain = await page.locator('#decision-dock .decision-question[data-decision="d1"]').innerText();
  assert.match(plain, /Use the visitor's name where the greeting is built/);
  assert.match(plain, /No plain line was written for this choice\./);
  assert.ok(!/src\/greeting/.test(plain), "no path in Plain");
  assert.equal(await page.locator('#decision-dock .decision-option[data-option="A"] .prov').first().getAttribute("data-source"), "agent said");
  assert.equal(await own.inputValue(), "Use the profile name", "switching the reading keeps what was typed");
  assert.equal(await page.locator("#ask").isVisible(), false, "the question is the only thing to answer");

  // Answer with the page's own button.
  await page.locator('#decision-dock .decision-option[data-option="A"] .decision-choose').click();
  await page.locator('#phases .decision-entry[data-state="decided"]').waitFor();
  assert.deepEqual(answers, [{ id: "run_exec", decisionId: "d1", choice: "A", text: "" }]);
  assert.equal(await page.locator('#phases .decision-entry[data-state="decided"] .prov').getAttribute("data-source"), "you said");
  assert.equal(await page.locator(".decision-question").count(), 0, "the question is gone once answered");
  assert.deepEqual(problems, [], "no page errors and no 5xx responses");
});

test("an Agent-mode decision shows agent decided with Undo, and no question to answer", { skip }, async (t) => {
  const modes = [];
  const seeded = await seedPlainRun([...readSteps, planMessage(), decidedStep("agent", "agent")], {
    running: true,
    start: { ...START, mode: "agent" },
    agentManager: {
      status: () => ({ enabled: true, running: 1, available: { claude: true }, liveInput: { claude: true } }),
      liveEdits: new Map(),
      liveEditChanges: new EventEmitter(),
      takesMessages: () => true,
      planning: () => false,
      stopAll() {},
      worktree: () => seeded.repo,
      modeOf: () => ({ mode: "agent", decisionPoints: true }),
      setMode: (_id, mode) => {
        modes.push(mode);
        return { ok: true, status: 200, mode, changed: true };
      },
    },
  });
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(async () => {
    await browser.close();
    await seeded.close();
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  // The timeline is behind Details, which this test reads.
  await page.addInitScript(() => globalThis.localStorage.setItem("canvas:flow-details", "1"));
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("response", (response) => response.status() >= 500 && problems.push(`${response.status()} ${response.url()}`));
  await page.goto(`${seeded.url}/?task=${seeded.task.id}`);
  const entry = page.locator('#phases .decision-entry[data-state="decided"]');
  await entry.waitFor();
  assert.equal(await entry.locator(".prov").getAttribute("data-source"), "agent decided");
  assert.match(await entry.innerText(), /Agent mode/);
  assert.equal(await page.locator(".decision-question").count(), 0);
  assert.equal(await entry.locator(".decision-undo").count(), 1);
  // The switch is in view with Details closed, and there is only one.
  await page.locator("#task-flow-details > summary").click();
  assert.equal(await page.locator("#phases").isVisible(), false);
  const toggle = page.locator(".decision-mode-switch");
  assert.equal(await toggle.count(), 1);
  assert.ok(await toggle.isVisible(), "the switch does not need Details");
  assert.match(await page.locator("#task-drive").innerText(), /Agent mode\s*Take the wheel/);
  await toggle.click();
  await page.waitForFunction(() => globalThis.document.querySelector("#task-drive .decision-mode-switch:not([disabled])"));
  assert.deepEqual(modes, ["pair"]);
  assert.deepEqual(problems, []);
  void planQuestion;
});
