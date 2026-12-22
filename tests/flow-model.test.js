import assert from "node:assert/strict";
import test from "node:test";
import { FLOW_FILES, flowModel } from "../public/flow-model.js";
import { buildPhases } from "../public/plan-phases.js";

const events = (/** @type {any[]} */ steps) => steps.map((step) => ({ id: "r", stage: "agent", data: { step } }));
const run = (/** @type {any[]} */ steps, /** @type {string[]} */ ranked = []) => ({
  id: "r",
  events: events(steps),
  stages: new Map(ranked.length ? [["context", { data: { topFiles: ranked } }]] : []),
});
const edit = (/** @type {string} */ file, /** @type {string} */ stepId) => [
  { type: "tool", tool: "Edit", stepId, status: "running", files: [file] },
  { type: "tool", tool: "Edit", stepId, status: "ok", files: [file] },
];
const by = (/** @type {ReturnType<typeof flowModel>} */ flow) => Object.fromEntries(flow.steps.map((step) => [step.id, step]));

test("a step with nothing recorded says so, and nothing is made up", () => {
  const flow = flowModel(buildPhases(run([])));
  assert.deepEqual(
    flow.steps.map((step) => [step.state, step.label]),
    [
      ["todo", "No reads"],
      ["todo", "No plan"],
      ["todo", "No edits"],
      ["todo", "None yet"],
      ["todo", "Not yet"],
    ],
  );
  assert.deepEqual(flow.files, []);
});

test("edited files come first, ranked files that were not edited follow, and the rest are counted", () => {
  const ranked = Array.from({ length: 10 }, (_, index) => `src/f${index}.js`);
  const flow = flowModel(buildPhases(run(edit("src/f1.js", "e1"), ranked)), { changed: ["docs/new.md"] });
  assert.equal(by(flow).edit.label, "2 files");
  assert.deepEqual(flow.files.slice(0, 3), [
    { path: "src/f1.js", edited: true },
    { path: "docs/new.md", edited: true },
    { path: "src/f0.js", edited: false },
  ]);
  assert.equal(flow.files.length, FLOW_FILES);
  assert.equal(flow.more, 3);
});

test("a review is your turn, unless a check failed, which is where the flow opens", () => {
  const model = buildPhases(run(edit("a.js", "e1")));
  const passed = flowModel(model, { taskState: "review", checks: [{ command: "npm test", status: "Passed" }], next: "Compare the changes." });
  assert.equal(by(passed).check.label, "1 passed");
  assert.deepEqual([by(passed).review.label, by(passed).review.state, passed.focus], ["Your turn", "current", "review"]);
  assert.equal(by(passed).review.detail, "Compare the changes.");
  const failed = flowModel(model, { taskState: "review", checks: [{ command: "npm test", status: "Failed" }] });
  assert.deepEqual([by(failed).check.state, by(failed).check.detail, failed.focus], ["failed", "npm test failed", "check"]);
});

test("a check the agent ran again counts as its latest result", () => {
  const command = (/** @type {string} */ stepId, /** @type {string} */ status) => [
    { type: "command", stepId, status: "running", label: "$ npm test" },
    { type: "command", stepId, status, label: "$ npm test" },
  ];
  const flow = flowModel(buildPhases(run([...command("1", "error"), ...command("2", "ok")])));
  assert.deepEqual([by(flow).check.state, by(flow).check.detail], ["done", "1 check passed · run by the agent"]);
});

test("a waiting decision, a plan go-ahead and a failed run are on the flow itself", () => {
  const model = buildPhases(run([]));
  assert.equal(by(flowModel(model, { phase: "running", waiting: true })).understand.label, "Your turn");
  assert.equal(by(flowModel(model, { taskState: "blocked", planReady: true })).plan.detail, "Plan ready for your go-ahead");
  const failed = flowModel(model, { phase: "failed", error: "The agent exited with code 1", taskState: "blocked" });
  assert.deepEqual([failed.focus, by(failed).understand.state, by(failed).understand.detail], ["understand", "failed", "The agent exited with code 1"]);
});

test("all configured checks must pass, even when the agent ran a command", () => {
  const model = buildPhases(run([{ type: "command", stepId: "1", status: "ok", label: "$ npm test" }]));
  const pending = { command: "npm run lint", status: "Not run" };
  const check = (status) => by(flowModel(model, { checks: [{ command: "npm test", status }, pending] })).check;
  assert.equal(check("Passed").state, "todo");
  assert.equal(check("Passed").detail, "1 of 2 passed · 1 pending");
  assert.equal(check("Not run").label, "Not run");
  assert.equal(check("Failed").state, "failed");
  assert.equal(check("Stale evidence").label, "Stale");
});
