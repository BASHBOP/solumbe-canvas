// A run in Pair or Agent mode, as the browser sees it: seeded events that follow what the manager publishes (tests/modes.test.js
// holds the manager to these shapes). Used by the browser test and by the screenshots.
import { parsePlan } from "../src/plan.js";
import { plainEvents, seedPlainRun } from "./plain-run.js";

export const MODE_PLAN = [
  "I'll read the greeting code first.",
  "```plan",
  "problem: The greeting says Hello for every visitor, including people who signed in with a name.",
  "plain problem: Visitors who signed in still see a generic greeting.",
  "option A: Build the greeting from the signed-in name in src/greeting.js | trade-off: Small and local, but the wording stays hard-coded. | plain: Use the visitor's name where the greeting is built. Small, but the words stay fixed.",
  "option B: Move the greeting text into a setting | trade-off: More files, but the wording can change without code. | plain: Make the greeting wording a setting you can edit later.",
  "chosen: A — because it is the smallest change that fixes the bug",
  "files: src/greeting.js",
  "```",
].join("\n");

export const START = { mode: "pair", decisionPoints: true, planningTurn: true, waitLimitMs: 900_000, liveInput: true };
const OPTIONS = (() => {
  const plan = parsePlan(MODE_PLAN);
  return plan?.options.map((option) => ({ id: option.id, label: option.label, plain: option.plain, tradeoff: option.tradeoff })) ?? [];
})();

/** @param {Record<string, any>} extra */
export const planQuestion = (extra = {}) => ({
  type: "decision",
  kind: "plan",
  decisionId: "d1",
  question: "Which way should the agent go?",
  plainQuestion: "Which way should the agent go?",
  options: OPTIONS,
  recommend: { id: "A", why: "it is the smallest change that fixes the bug", listed: true },
  stepId: "q1",
  at: "2026-12-18T10:00:05.000Z",
  ...extra,
});

export const waitingStep = (extra = {}) => planQuestion({ state: "waiting", mode: "pair", waitLimitMs: 900_000, ...extra });
export const decidedStep = (by, mode, choice = "A", extra = {}) =>
  planQuestion({
    state: "decided",
    by,
    label: by === "you" ? "you said" : "agent decided",
    mode,
    choice: OPTIONS.find((option) => option.id === choice),
    stepId: "q2",
    at: "2026-12-18T10:00:40.000Z",
    ...extra,
  });
export const switchStep = (mode, from, at = "2026-12-18T10:02:10.000Z", stepId = "w1") => ({
  type: "mode",
  mode,
  from,
  by: "you",
  label: "you said",
  at,
  stepId,
});

const plan = () => ({ ...parsePlan(MODE_PLAN), source: { stepId: "m1", seq: 1 } });
export const planMessage = () => ({ type: "message", stepId: "m1", label: "I'll read the greeting code first.", turn: "planning", plan: plan() });
export const readSteps = [
  { type: "tool", tool: "Read", stepId: "r1", status: "running", label: "Read src/greeting.js" },
  { type: "tool", stepId: "r1", status: "ok", label: "" },
];

export { plainEvents, seedPlainRun };
