// Pair and Agent modes, as the timeline, Plain and the review read them (pair-programming view, step 7). Pure functions: no page.
import assert from "node:assert/strict";
import test from "node:test";

import { buildPhases, decisionLines } from "../public/plan-phases.js";
import { plainDecision, plainView, risks } from "../public/plain-reading.js";

function events(id, steps, start = { mode: "agent", decisionPoints: true }) {
  return [
    { id, stage: "agent", data: { phase: "running", ...start } },
    ...steps.map((step) => ({ id, stage: "agent", data: { phase: "step", worktree: "/w/tree", step } })),
  ];
}
const OPTIONS = [
  { id: "A", label: "change the string", plain: "Fix the words where they are.", tradeoff: "small" },
  { id: "B", label: "move it into a setting", plain: "", tradeoff: "bigger" },
];
const waiting = (at = "2026-12-18T10:00:00.000Z") => ({
  type: "decision",
  state: "waiting",
  decisionId: "d1",
  kind: "plan",
  question: "Which way should the agent go?",
  plainQuestion: "Which way should the agent go?",
  options: OPTIONS,
  recommend: { id: "A", why: "smallest", listed: true },
  mode: "pair",
  waitLimitMs: 900000,
  at,
});
const decided = (by, mode, at = "2026-12-18T10:01:00.000Z") => ({
  ...waiting(at),
  state: "decided",
  by,
  label: by === "you" ? "you said" : "agent decided",
  mode,
  choice: { id: "B", label: "move it into a setting", plain: "" },
});
const switched = (mode, from, at = "2026-12-18T10:00:30.000Z") => ({ type: "mode", mode, from, by: "you", label: "you said", at });
const bash = (stepId, command, status, label = "") => [
  { type: "tool", tool: "Bash", stepId, status: "running", label: "$ " + command },
  { type: "tool", stepId, status, label },
];

test("the timeline lists decisions in order, each with who decided, the mode it was taken in and its time; a switch sits between them", () => {
  const model = buildPhases({
    id: "r1",
    events: events("r1", [
      decided("agent", "agent", "2026-12-18T09:59:00.000Z"),
      switched("pair", "agent"),
      { ...waiting("2026-12-18T10:02:00.000Z"), decisionId: "d2" },
    ]),
  });
  const timeline = model.decisions.timeline;
  assert.deepEqual(
    timeline.map((entry) => [entry.type, entry.state ?? entry.mode, entry.label ?? null]),
    [
      ["decision", "decided", "agent decided"],
      ["mode", "pair", "you said"],
      ["decision", "waiting", null],
    ],
  );
  assert.equal(timeline[0].mode, "agent", "the label of the mode it was taken in, even though the run is in Pair mode now");
  assert.equal(model.decisions.mode, "pair", "the run's mode now");
  assert.equal(model.decisions.waiting.id, "d2");
  const lines = decisionLines(model.decisions);
  assert.match(lines[0], /^agent decided · Agent · .* · Which way should the agent go\? → B: move it into a setting$/);
  assert.match(lines[1], /^you said · Took the wheel \(Pair\)/);
  assert.match(lines[2], /^Waiting for your decision/);
});

test("a decision answered by the user is you said; the same decision stops as unanswered, and neither is invented", () => {
  const answered = buildPhases({ id: "r2", events: events("r2", [waiting(), decided("you", "pair")]) });
  assert.equal(answered.decisions.items.length, 1, "the waiting record and its answer are one decision");
  assert.equal(answered.decisions.items[0].label, "you said");
  assert.equal(answered.decisions.waiting, null);
  const stopped = buildPhases({ id: "r3", events: events("r3", [waiting(), { ...waiting(), state: "unanswered" }], { mode: "pair", decisionPoints: true }) });
  assert.equal(stopped.decisions.stopped.id, "d1");
  assert.match(decisionLines(stopped.decisions)[0], /^Stopped: waiting for your decision/);
  const none = buildPhases({ id: "r4", events: events("r4", []) });
  assert.deepEqual(none.decisions.items, []);
  assert.equal(none.decisions.mode, "agent");
  const old = buildPhases({ id: "r5", events: [{ id: "r5", stage: "agent", data: { phase: "running" } }] });
  assert.equal(old.decisions.mode, null, "a run recorded before modes existed does not claim one");
});

test("a blocked step is blocked, not failed: not in the failed-check count, and shown as its own risk in both readings", () => {
  const model = buildPhases({
    id: "r6",
    events: events("r6", [
      ...bash("c1", "npm test", "blocked", "Claude requested permissions to use Bash, but you haven't granted it yet."),
      ...bash("c2", "npm run lint", "ok"),
      ...bash("c3", "npm run typecheck", "blocked", "This command requires approval"),
    ]),
  });
  assert.deepEqual(model.check.commands, [
    { command: "npm test", status: "blocked" },
    { command: "npm run lint", status: "ok" },
    { command: "npm run typecheck", status: "blocked" },
  ]);
  assert.deepEqual(
    model.blocked.map((step) => step.what),
    ["npm test", "npm run typecheck"],
  );
  const found = risks(model);
  assert.equal(
    found.find((risk) => risk.id === "failed-check"),
    undefined,
    "nothing failed",
  );
  const blocked = found.find((risk) => risk.id === "blocked");
  assert.equal(blocked.plain, "2 steps were blocked: the agent did not have permission, so they did not happen.");
  assert.match(blocked.code, /^Blocked, no permission: npm test; npm run typecheck$/);
  assert.ok(!/[/\\]|npm|\.js/.test(blocked.plain), "no file name or command in the plain words");
  const text = plainView(model).check[0].text;
  assert.equal(text, "1 check passed. 2 blocked: no permission to run them.");
  assert.ok(!/failed/.test(text), "Plain says blocked, not '2 failed'");
  // A command that ran and failed is still a failure.
  const failed = buildPhases({ id: "r7", events: events("r7", bash("c1", "npm test", "error", "1 test failed")) });
  assert.equal(risks(failed).find((risk) => risk.id === "failed-check").plain, "1 check failed.");
  assert.equal(failed.blocked.length, 0);
});

test("a refused compound command is blocked, not a failed check, and its retry alone is not listed twice", () => {
  const refusal = 'This Bash command contains multiple operations. The following parts require approval: npm ls, echo "exit $?"';
  const model = buildPhases({
    id: "r8",
    events: events("r8", [
      ...bash("c1", 'npm test 2>&1; echo ---; npm ls 2>&1; echo "exit $?"', "blocked", refusal),
      ...bash("c2", "npm ls 2>&1", "blocked", "This command requires approval"),
      ...bash("c3", "npm test 2>&1", "ok"),
    ]),
  });
  assert.deepEqual(model.check.commands, [
    { command: 'npm test 2>&1; echo ---; npm ls 2>&1; echo "exit $?"', status: "blocked" },
    { command: "npm test 2>&1", status: "ok" },
  ]);
  const found = risks(model);
  assert.equal(
    found.find((risk) => risk.id === "failed-check"),
    undefined,
    "no check failed",
  );
  assert.equal(model.blocked.length, 1, "one refusal, listed once");
  assert.match(found.find((risk) => risk.id === "blocked").plain, /^1 step was blocked/);
  assert.equal(plainView(model).check[0].text, "1 check passed. 1 blocked: no permission to run it.");
});

test("Plain decision questions: the agent's plain lines, a gap where there is none; a plan's question is Canvas's own words", () => {
  const plan = plainDecision({ ...waiting(), kind: "plan" });
  assert.equal(plan.question.kind, "count", "the plan's question is not the agent's words");
  assert.deepEqual(
    plan.options.map((option) => [option.id, option.kind, option.text, option.recommended]),
    [
      ["A", "agent", "Fix the words where they are.", true],
      ["B", "gap", "No plain line was written for this choice.", false],
    ],
  );
  const block = plainDecision({ ...waiting(), kind: "block", question: "Keep the old endpoint?", plainQuestion: "Keep the old page address?" });
  assert.deepEqual([block.question.kind, block.question.text], ["agent", "Keep the old page address?"]);
  const missing = plainDecision({ ...waiting(), kind: "block", question: "Keep the old endpoint?", plainQuestion: "" });
  assert.deepEqual([missing.question.kind, missing.question.text], ["gap", "No plain line was written for the question."]);
});

test("Agent mode ends at review and acceptance: the run records no accept, merge or publish of its own", () => {
  const model = buildPhases({
    id: "r8",
    events: [...events("r8", [decided("agent", "agent")]), { id: "r8", stage: "agent", data: { phase: "done", result: "Done." } }],
  });
  assert.equal(model.decisions.items.length, 1);
  const steps = model.decisions.timeline.map((entry) => entry.label);
  assert.ok(!steps.some((label) => /accept|merge|publish/i.test(String(label))), "nothing in the record is an acceptance");
});
