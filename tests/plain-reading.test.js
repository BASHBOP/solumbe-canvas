import assert from "node:assert/strict";
import test from "node:test";

import { PLANNING_INSTRUCTION, PLAN_INSTRUCTION, EDIT_INSTRUCTION, parsePlan } from "../src/plan.js";
import { AGENT_CLOSING, buildAgentPrompt } from "../src/agents.js";
import { liveSteeringText, steeringSection, validateAnchor, PLAIN_NOTE } from "../src/tasks/steering.js";
import { buildPhases } from "../public/plan-phases.js";
import { NO_PLAIN, PLAIN_MAX, PLAIN_SUMMARY_MAX, parsePlainSummary, plainView, risks, splitReason } from "../public/plain-reading.js";
import { FINAL_TEXT, PLAN_TEXT, PREDICTED, plainEvents, plainSteps } from "./plain-run.js";

const block = (...lines) => ["```plan", ...lines, "```"].join("\n");

// ---- the parser ----

test("a plan block's plain problem and each option's plain line are read, in either order after the label", () => {
  const plan = parsePlan(PLAN_TEXT);
  assert.equal(plan.plainProblem, "Customers who lose a booking slot are still charged commission.");
  assert.equal(plan.problem, "Payments charge commission even when the booking slot was lost before payment settled.");
  assert.equal(plan.options[0].plain, "Stop it at sign-up. Simple, but it misses slots lost later.");
  assert.equal(plan.options[0].tradeoff, "Simple, but misses slots lost later.");
  assert.equal(plan.options[1].plain, "Stop it when payment settles. Covers every case.");
  assert.equal(plan.options[1].tradeoff, "Touches the payment path.", "plain before trade-off reads the same");
  assert.deepEqual(plan.issues, []);
});

test("a missing plain line is a gap: nothing is written for the agent", () => {
  const plan = parsePlan(block("problem: Fix it.", "option A: Do it | trade-off: cheap", "files: src/a.js"));
  assert.equal(plan.plainProblem, "");
  assert.equal(plan.options[0].plain, "");
  assert.deepEqual(plan.issues, [], "a plain line is optional, so its absence is not a parse issue");
  const model = buildPhases({
    id: "r1",
    events: plainEvents("r1", [{ type: "message", stepId: "m1", label: "x", plan: { ...plan, source: { stepId: "m1", seq: 1 } } }]),
  });
  const view = plainView(model);
  assert.equal(view.understand[0].kind, "gap");
  assert.match(view.understand[0].text, new RegExp(NO_PLAIN));
  assert.equal(view.plan[0].kind, "gap");
  assert.match(view.plan[0].text, new RegExp(NO_PLAIN));
  assert.ok(!JSON.stringify(view).includes("Do it"), "the technical label is never used as a plain line");
});

test("a plain problem on its own line is not read as a continuation of the problem before it", () => {
  const plan = parsePlan(block("problem: Technical.", "plain problem: Simple.", "problem: More technical."));
  assert.equal(plan.problem, "Technical. More technical.");
  assert.equal(plan.plainProblem, "Simple.");
});

test("plain lines are untrusted text: escapes and control characters are stripped, length is capped, markup stays text", () => {
  const long = "x".repeat(PLAIN_MAX + 200);
  const plan = parsePlan(
    block(
      `plain problem: \u001b[31mred\u001b[0m <img src=x onerror=1> [agent decided]\u0007 ${long}`,
      `option A: a | trade-off: b | plain: \u001b]0;title\u0007hello\u0000 ${long}`,
    ),
  );
  for (const line of [plan.plainProblem, plan.options[0].plain]) {
    // eslint-disable-next-line no-control-regex
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f]/.test(line), "no control character");
    assert.ok(line.length <= PLAIN_MAX);
    assert.ok(!line.includes("\u001b"));
  }
  assert.ok(plan.plainProblem.includes("<img src=x onerror=1>"), "markup is kept as text, never read");
  const split = splitReason(`a reason | plain: \u001b[1mbold\u001b[0m ${long}`);
  assert.equal(split.reason, "a reason");
  assert.ok(split.plain.length <= PLAIN_MAX && !split.plain.includes("\u001b"));
  assert.ok(parsePlainSummary("plain: " + "y".repeat(PLAIN_SUMMARY_MAX * 2)).length <= PLAIN_SUMMARY_MAX);
});

test("an edit reason splits into its technical part and its plain line; a reason with no plain part has none", () => {
  assert.deepEqual(splitReason("Skip commission | plain: Payments skip commission."), { reason: "Skip commission", plain: "Payments skip commission." });
  assert.deepEqual(splitReason("Skip commission"), { reason: "Skip commission", plain: "" });
  assert.deepEqual(splitReason("a | b | PLAIN : the words"), { reason: "a | b", plain: "the words" });
});

test("the final plain summary is the last plain: line and what follows it up to a blank line", () => {
  assert.equal(
    parsePlainSummary(FINAL_TEXT),
    "Customers who lose their slot are no longer charged commission. The tests failed once and I did not check the refund path.",
  );
  assert.equal(parsePlainSummary("plain: one\ntwo\n\nnot part of it"), "one two");
  assert.equal(parsePlainSummary("**plain:** bold form"), "bold form");
  assert.equal(parsePlainSummary("plain problem: not a summary"), "");
  assert.equal(parsePlainSummary("plain: first\n\nplain: last"), "last");
  assert.equal(parsePlainSummary("no summary here"), "");
});

test("every prompt asks for the plain lines, in the form the parser reads", () => {
  for (const text of [PLAN_INSTRUCTION, PLANNING_INSTRUCTION]) {
    assert.match(text, /plain problem:/);
    assert.match(text, /\| plain:/);
  }
  assert.match(PLAN_INSTRUCTION, /relative\/path:line — .*\| plain:/);
  assert.match(EDIT_INSTRUCTION, /\| plain:/);
  assert.ok(AGENT_CLOSING.some((line) => /starts `plain:`/.test(line)));
  assert.ok(buildAgentPrompt({ request: "fix it", branch: "b" }).includes(PLAN_INSTRUCTION));
  // The example in the instruction, once filled in, parses with its plain lines and no issues.
  const filled = PLAN_INSTRUCTION.split("\n")
    .slice(1, 9)
    .join("\n")
    .replace(/<([^>]+)>/g, (_, hint) => (hint.startsWith("repository") ? "src/a.js" : hint));
  const parsed = parsePlan(filled);
  assert.ok(parsed.plainProblem);
  assert.ok(parsed.options.every((option) => option.plain));
  assert.deepEqual(parsed.issues, []);
});

// ---- the Plain model ----

const model = (steps = plainSteps(), extra = {}) => buildPhases({ id: "r", events: plainEvents("r", steps), ...PREDICTED, ...extra });
const looksTechnical = (text) => /[\w-]+\/[\w./-]+|\w+\.(?:js|ts|json|md)\b|:\d+\b|\(\)|^[+-]{3}|@@/.test(text);

test("Plain shows the agent's own plain lines under their phases, with Canvas's counts apart", () => {
  const view = plainView(model());
  assert.equal(view.understand[0].kind, "agent");
  assert.equal(view.understand[0].text, "Customers who lose a booking slot are still charged commission.");
  assert.deepEqual(
    view.plan.map((row) => [row.kind, row.option, row.text]),
    [
      ["agent", "A", "Option A: Stop it at sign-up. Simple, but it misses slots lost later."],
      ["agent", "B", "Option B: Stop it when payment settles. Covers every case. (chosen)"],
    ],
  );
  assert.deepEqual(
    view.type.filter((row) => row.kind === "agent").map((row) => row.text),
    ["Payments now skip commission when the slot was taken.", "Refunds now keep the original charge."],
  );
  const counts = view.check.find((row) => row.kind === "count");
  assert.equal(counts.text, "0 checks passed. 1 failed.", "counted from the recorded commands, not paraphrased");
  assert.equal(
    view.check.find((row) => row.kind === "agent").text,
    "Customers who lose their slot are no longer charged commission. The tests failed once and I did not check the refund path.",
  );
});

test("a change with no plain line shows a gap, never a line Canvas wrote", () => {
  const view = plainView(model(plainSteps({ plain: false })));
  const rows = view.type.filter((row) => row.edit);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.kind, "gap");
    assert.match(row.text, new RegExp(NO_PLAIN));
    assert.ok(!/commission|refund/i.test(row.text), "nothing about the change is invented");
  }
});

test("acceptance: in Plain, a failed check and an unchecked claim are said in plain words, with no file paths or diff markers until a line is opened", () => {
  const view = plainView(model());
  const said = view.risks.map((risk) => risk.plain);
  assert.ok(said.includes("1 check failed."), said.join(" | "));
  assert.ok(
    said.some((text) => /1 change was not checked/.test(text)),
    said.join(" | "),
  );
  assert.ok(said.some((text) => /Solumbe flagged 1 file as risky/.test(text)));
  // Everything Plain draws before a line is opened is free of paths, line numbers, function calls and diff markers.
  const shown = [...view.understand, ...view.plan, ...view.type, ...view.check].map((row) => row.text).concat(said);
  for (const text of shown) assert.ok(!looksTechnical(text), `technical text in Plain: ${text}`);
  // The code for each line is there to open, and it names the files.
  const edit = view.type.find((row) => row.edit?.file === "src/refunds.js");
  assert.deepEqual(edit.opens, { kind: "edit", file: "src/refunds.js", line: 7, reason: "Keep the original charge on refund" });
});

test("Plain and Code carry the same risks: Code names the files, Plain does not, and neither drops one", () => {
  const found = risks(model());
  assert.deepEqual(
    found.map((risk) => risk.id),
    ["failed-check", "unchecked", "solumbe-risk"],
  );
  assert.ok(found.find((risk) => risk.id === "unchecked").code.includes("src/refunds.js:7"));
  assert.ok(!found.find((risk) => risk.id === "unchecked").plain.includes("refunds"));
  // A run that edited before it planned says so in both.
  const early = model([
    { type: "message", stepId: "p", label: "x", turn: "planning" },
    { type: "tool", tool: "Edit", stepId: "e", status: "running", label: "Edit src/a.js", files: ["src/a.js"], turn: "planning" },
  ]);
  const early_risk = risks(early).find((risk) => risk.id === "edited-before-plan");
  assert.ok(early_risk && !looksTechnical(early_risk.plain));
});

test("a plain line opens its code: an edit its file and line, an option the plan's files, the problem the files read", () => {
  const view = plainView(model());
  assert.deepEqual(view.plan[0].opens, { kind: "files", files: ["src/payments.js", "src/refunds.js"] });
  assert.deepEqual(view.understand[0].opens, { kind: "files", files: ["src/payments.js", "src/slots.js"] });
  assert.deepEqual(view.type.find((row) => row.edit?.line === 42).opens, {
    kind: "edit",
    file: "src/payments.js",
    line: 42,
    reason: "Skip commission when the slot was taken",
  });
});

// ---- steering from Plain ----

test("a message sent from Plain keeps its anchor kind and says it came from Plain; the agent is asked to reply in plain words", () => {
  const plan = validateAnchor({ kind: "plan", option: "B", label: "Stop it when payment settles.", reading: "plain" });
  assert.deepEqual(plan, { kind: "plan", option: "B", label: "Stop it when payment settles.", reading: "plain" });
  const reason = validateAnchor({ kind: "reason", file: "src/payments.js", line: 42, reason: "Payments now skip commission.", reading: "plain" });
  assert.equal(reason.reading, "plain");
  assert.equal(validateAnchor({ kind: "plan", option: "A", label: "x" }).reading, undefined, "a Code message carries no reading");
  assert.throws(() => validateAnchor({ kind: "plan", option: "A", label: "x", reading: "code" }), /reading/);
  assert.throws(() => validateAnchor({ kind: "plan", option: "A", label: "x", reading: "plain", extra: 1 }), /unknown field/);

  const section = steeringSection([{ body: "don't charge them at all", anchor: plan }]);
  const line = section.split("\n")[1];
  assert.ok(line.startsWith('1. About plan option "B", read in plain words ("Stop it when payment settles."): "don\'t charge them at all"'));
  assert.ok(line.endsWith(PLAIN_NOTE));
  assert.match(PLAIN_NOTE, /reply in plain words/);
  assert.ok(liveSteeringText({ body: "no", anchor: reason }).includes(PLAIN_NOTE));
  // A Code message has no such note.
  assert.ok(!steeringSection([{ body: "no", anchor: { kind: "plan", option: "A", label: "x" } }]).includes(PLAIN_NOTE));
});
