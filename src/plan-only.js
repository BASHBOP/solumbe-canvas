// Did the user ask to see a plan before anything is edited?
//
// Pure and deterministic: fixed phrases, no model. Getting this wrong in one direction costs the user a click (the agent shows a
// plan they did not need to approve); in the other it edits code they said not to touch. So once a plan-only request is seen it
// holds until the user clearly says to go ahead.

/** What the interface sends for its "Go ahead" button. */
export const GO_AHEAD = "Go ahead with this plan.";
/** What the task asks once the plan is written. It ends up in the task's "Decision needed" line. */
export const PLAN_ONLY_QUESTION = "Go ahead with this plan? Nothing is edited until you say so.";

const NOT = "(?:do not|don't|dont|do n't|never|not to|without|please no|no)";
const WORK =
  "(?:writ(?:e|ing)|edit(?:ing)?|chang(?:e|ing)|mak(?:e|ing)|touch(?:ing)?|modify(?:ing)?|start(?:ing)?|begin(?:ning)?|implement(?:ing)?|build(?:ing)?|cod(?:e|ing)|do(?:ing)?)";
const THING =
  "(?:(?:any|the|your|some|actual|more)\\s+)*(?:code|coding|files?|changes?|edits?|anything|it|this|work|working|implementing|building|editing|writing|implementation)";
// The words that may follow: the sentence ends, or goes on to when. "Don't write code that swallows errors" is a rule about the code.
const ENDS = "(?=\\s*(?:$|[.,;:!?)\\n\\u2014-]|(?:yet|just yet|until|till|before|for now|at this (?:stage|point)|right now|now|and|but|first)\\b))";

const ASKS = [
  // "Don't write code yet", "do not implement yet", "no code yet", "not editing yet"
  new RegExp(`\\b${NOT}\\s+(?:\\w+\\s+)?${WORK}(?:\\s+${THING})?\\s+(?:just\\s+)?(?:yet|for now|at this (?:stage|point))\\b`),
  /\bno\s+(?:code|coding|edits?|changes?|implementation)\s+(?:just\s+)?(?:yet|for now)\b/,
  // "Don't write any code.", "without changing any files"
  new RegExp(
    `\\b${NOT}\\s+(?:writ(?:e|ing)|edit(?:ing)?|chang(?:e|ing)|touch(?:ing)?|modify(?:ing)?|mak(?:e|ing))\\s+(?:any\\s+|the\\s+)?(?:code|files|changes|edits|anything)${ENDS}`,
  ),
  // "Plan only", "only a plan", "just the plan", "just plan it"
  /\bplan(?:ning)?[ -]only\b/,
  /\b(?:only|just)\s+(?:want\s+|need\s+|give me\s+|show me\s+|write\s+)?(?:a|the|your)\s+plan\b/,
  /(?:^|[.!?\n]\s*)just plan\b/,
  // "Show me your plan", "show me the plan first"
  /\b(?:show|give|send|tell)\s+me\s+(?:a|the|your)\s+plan\s*(?:$|[.,;:!?\n\u2014-]|\b(?:first|before)\b)/,
  // "Wait for my approval", "wait until I approve", "let me review the plan first"
  /\bwait\s+(?:for|until|till)\s+(?:my\s+(?:approval|go[ -]ahead|ok(?:ay)?|answer|review|reply)|i(?:'ve|\s+have)?\s+(?:approved?|confirm(?:ed)?|agreed?|reviewed?|sa(?:y|id)|give|ok))/,
  /\b(?:until|before)\s+i(?:'ve|\s+have)?\s+(?:approved?|confirm(?:ed)?|agreed?|reviewed?)\b/,
  /\blet me\s+(?:review|approve|see|check|read)\s+(?:the|your)\s+plan\b/,
];

// Match the entire reply. An approving phrase inside feedback is not permission to edit.
const APPROVES = [
  /^(?:yes|yep|yeah|ok|okay|sure|approved?|agreed|lgtm|i approve|plan (?:is )?approved)$/,
  /^(?:i approve|approve|follow) (?:the|this|your) plan$/,
  /^(?:go ahead|proceed)(?: with (?:the|this|your) plan)?$/,
  /^(?:go for it|do it|make the changes?|make the edits?|write the code|start (?:coding|editing|building|implementing|the work))$/,
  /^(?:implement|build) (?:it|this|(?:this|the|your) plan)$/,
];

/** Quoted and pasted text is about something else: a task may quote this very phrase. @param {unknown} text */
const own = (text) =>
  String(text ?? "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .toLowerCase()
    .replace(/[ \t]+/g, " ")
    .trim();

/** @param {unknown} text */
export function asksForPlanOnly(text) {
  const words = own(text);
  return ASKS.some((pattern) => pattern.test(words));
}

/** A clear go-ahead. A question, or a message that also asks to hold off, is not one. @param {unknown} text */
export function approvesPlan(text) {
  // Never discard quoted text or code here. It may qualify an otherwise affirmative reply.
  const words = String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/, "");
  const instruction = words.replace(/^(?:yes|ok|okay|looks good|sounds good)[, ]+/, "").replace(/^please /, "");
  return APPROVES.some((pattern) => pattern.test(instruction));
}

/** @param {any} run */
export const isPlanOnlyRun = (run) => Boolean(run?.input?.planOnly || run?.outcome?.planOnly);

/**
 * Whether the task's next attempt may only plan, and the plan the user has been shown since the last attempt that could edit.
 * @param {{ messages: any[], runs: any[], steering?: any[] }} detail
 */
export function planOnlyState({ messages, runs, steering = [] }) {
  /** @type {any} */
  const attempts = runs.filter((run) => run.purpose === "execution");
  // An attempt that was allowed to edit settled whatever came before it.
  const since = attempts.findLast((/** @type {any} */ run) => !isPlanOnlyRun(run) && run.input?.decisionMode !== "decision-first")?.createdAt ?? "";
  const events = [
    ...messages.filter((message) => message.role === "user"),
    ...steering.filter((message) => message.state === "next_attempt"),
    // A run stopped at its plan by a message sent while it was planning.
    ...attempts.filter((/** @type {any} */ run) => run.outcome?.planOnly).map((/** @type {any} */ run) => ({ createdAt: run.createdAt, stopped: true })),
  ]
    .filter((event) => String(event.createdAt) > since)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  let planOnly = false;
  for (const event of events) {
    if (event.stopped || asksForPlanOnly(event.body)) planOnly = true;
    else if (planOnly && approvesPlan(event.body)) planOnly = false;
  }
  const planned = attempts.findLast((/** @type {any} */ run) => isPlanOnlyRun(run) && run.status === "succeeded" && String(run.createdAt) > since);
  return { planOnly, plan: typeof planned?.outcome?.result === "string" ? planned.outcome.result : "" };
}
