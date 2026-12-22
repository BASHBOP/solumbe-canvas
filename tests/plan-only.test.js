// A user who asks for a plan and no edits gets a plan and no edits, until they say to go ahead.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";

import { agentArgs, buildAgentPrompt } from "../src/agents.js";
import { PLAN_ONLY_INSTRUCTION } from "../src/plan.js";
import { GO_AHEAD, PLAN_ONLY_QUESTION, approvesPlan, asksForPlanOnly, planOnlyState } from "../src/plan-only.js";

test("the ways people ask for a plan and no edits are recognised", () => {
  for (const text of [
    "Don't write code yet. Show me your plan: the files you'll change for each criterion, and anything in the web or API that blocks a criterion.",
    "Don’t write code yet",
    "do not write any code",
    "Do not implement this yet, I want to read it first",
    "don't edit anything yet",
    "Don't start yet",
    "don't touch any files until I say so",
    "No code yet please",
    "Plan only.",
    "plan-only please",
    "Just give me the plan",
    "I only want a plan",
    "Fix the header. Show me the plan first.",
    "Show me your plan",
    "Write the plan and wait for my approval",
    "Wait until I approve",
    "Let me review the plan before you begin",
    "Work out the approach without changing any files",
  ])
    assert.equal(asksForPlanOnly(text), true, text);
});

test("ordinary tasks, rules about the code and quoted text are not plan-only requests", () => {
  for (const text of [
    "Fix the login button",
    "Do not change the web or API repos.",
    "Don't write code that swallows errors",
    "Don't make changes to the public API",
    "If an API field or endpoint you need does not exist, stop and tell me.",
    "Show me the plan details on the pricing page",
    "Add a plan picker to the subscription screen",
    "Write a short plan, then make the change",
    "Do not remove the old endpoint yet",
    'Fix the bug where "don\'t write code yet" is ignored',
    "Fix this:\n> Don't write code yet, show me your plan",
    "The empty state says `plan only`",
    "",
  ])
    assert.equal(asksForPlanOnly(text), false, text);
});

test("only a clear go-ahead approves a plan", () => {
  for (const text of [GO_AHEAD, "Go ahead", "yes", "ok do it", "Approved", "Looks good, make the change", "Implement it", "please proceed", "LGTM"])
    assert.equal(approvesPlan(text), true, text);
  for (const text of [
    "Use the existing Support flow for criterion 8",
    "What blocks criterion 4?",
    "ok but don't write code yet",
    "Don't go ahead with criterion 4",
    "Yes, but show me the plan first",
    "What happens if you go ahead?",
    "",
  ])
    assert.equal(approvesPlan(text), false, text);
});

const at = (n) => new Date(Date.UTC(2026, 11, 22, 9, n)).toISOString();
const user = (n, body) => ({ role: "user", body, createdAt: at(n) });
const attempt = (n, input = {}, outcome = {}, status = "succeeded") => ({ purpose: "execution", status, input, outcome, createdAt: at(n) });

test("a plan-only request holds through later messages until the go-ahead, and an attempt that could edit settles it", () => {
  const first = [user(1, "Fix quotes"), user(2, "Don't write code yet. Show me your plan.")];
  assert.deepEqual(planOnlyState({ messages: first, runs: [] }), { planOnly: true, plan: "" });

  const planned = [attempt(3, { planOnly: true }, { planOnly: true, result: "PLAN 1" })];
  const changed = [...first, user(4, "Keep the old copy")];
  assert.deepEqual(planOnlyState({ messages: changed, runs: planned }), { planOnly: true, plan: "PLAN 1" }, "a comment on the plan is not a go-ahead");
  // Two messages before the next attempt: the second does not lift the first.
  assert.equal(planOnlyState({ messages: [...changed, user(5, "Also cover Android")], runs: planned }).planOnly, true);

  const approved = [...changed, user(6, GO_AHEAD)];
  assert.deepEqual(planOnlyState({ messages: approved, runs: planned }), { planOnly: false, plan: "PLAN 1" });

  const edited = [...planned, attempt(7)];
  assert.deepEqual(planOnlyState({ messages: [...approved, user(8, "Fix criterion 4 too")], runs: edited }), { planOnly: false, plan: "" });
  assert.equal(planOnlyState({ messages: [...approved, user(8, "Next part: plan only")], runs: edited }).planOnly, true);
  // A read-only consultation edits nothing, so it settles nothing.
  assert.equal(planOnlyState({ messages: first, runs: [attempt(3, { decisionMode: "decision-first" })] }).planOnly, true);
  // A failed plan attempt can be started again and still only plans.
  assert.equal(planOnlyState({ messages: first, runs: [attempt(3, { planOnly: true }, {}, "failed")] }).planOnly, true);
  // What the agent writes never counts.
  assert.equal(planOnlyState({ messages: [...first, { role: "assistant", body: "Go ahead", createdAt: at(4) }], runs: planned }).planOnly, true);
});

test("a message that is waiting for the next attempt counts too, and so does a run a message stopped at its plan", () => {
  const messages = [user(1, "Fix quotes")];
  assert.equal(planOnlyState({ messages, runs: [], steering: [{ state: "next_attempt", body: "no code yet", createdAt: at(2) }] }).planOnly, true);
  assert.equal(planOnlyState({ messages, runs: [], steering: [{ state: "sent", body: "no code yet", createdAt: at(2) }] }).planOnly, false);
  const stopped = [attempt(2, {}, { planOnly: true, result: "PLAN" })];
  assert.deepEqual(planOnlyState({ messages, runs: stopped }), { planOnly: true, plan: "PLAN" });
  assert.equal(planOnlyState({ messages: [...messages, user(3, "go ahead")], runs: stopped }).planOnly, false);
});

test("a plan-only prompt asks for the plan and nothing that edits, for every agent, and the agent cannot edit", () => {
  const prompt = buildAgentPrompt({ request: "Fix quotes", branch: "b", planOnly: true });
  assert.ok(prompt.includes(PLAN_ONLY_INSTRUCTION));
  assert.doesNotMatch(prompt, /Make the change in this directory|evidence\/before|You will be asked to make the change|summary of what you changed/);
  const claude = agentArgs("claude", { prompt: "p", model: null, cwd: "/w", readOnly: true });
  assert.ok(!claude.includes("acceptEdits"));
  for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) assert.ok(claude.indexOf(tool) > claude.indexOf("--disallowedTools"), tool);
  assert.ok(agentArgs("claude", { prompt: "p", model: null, cwd: "/w" }).includes("acceptEdits"));
});

test("the interface's Go ahead button sends words the server takes as a go-ahead", async () => {
  const page = await fs.readFile(new URL("../public/workspace.js", import.meta.url), "utf8");
  assert.ok(page.includes(JSON.stringify(GO_AHEAD)));
  // The task list knows a waiting plan by the question the store wrote.
  const question = page.match(/"Decision needed: (Go ahead[^"]+)"/)?.[1];
  assert.ok(question && PLAN_ONLY_QUESTION.startsWith(question));
});

test("rejection, qualifications and revision requests keep the shown plan read-only", () => {
  const runs = [attempt(2, { planOnly: true }, { planOnly: true, result: "PLAN" })];
  for (const body of [
    "I don't approve this plan.",
    "Continue planning.",
    "Looks good, but hold off.",
    "Great, revise step two.",
    "Go ahead only after I confirm",
    "Yes, `hold off`",
    "Looks good, make the change?",
  ]) {
    assert.deepEqual(planOnlyState({ messages: [user(3, body)], runs }), { planOnly: true, plan: "PLAN" }, body);
  }
});

test("Claude planning exposes only file inspection, even with siblings and an MCP config", () => {
  const input = { prompt: "p", cwd: "/w", model: null, siblings: ["/other"], mcpConfig: "fixture" };
  const args = agentArgs("claude", { ...input, readOnly: true });
  assert.ok(args.includes("--restricted") && args.includes("--strict-mcp-config"));
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Glob,Grep");
  assert.ok(!args.some((arg) => /Bash|mcp__|--mcp-config|fixture|project,local/.test(arg)));
  const edit = agentArgs("claude", input);
  assert.ok(edit.includes("Bash(npm test:*)") && edit.includes("--mcp-config") && !edit.includes("--restricted"));
});
