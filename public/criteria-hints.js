// Live hints for acceptance criteria. Cheap and local: no model, no network.
// A good criterion is one anyone can mark pass or fail without asking the author.

const VAGUE =
  /\b(works?|working|properly|correctly|better|nicer?|clean(er)?|fast(er)?|good|intuitive|user[- ]friendly|seamless(ly)?|robust|as expected|etc)\b/i;
const OUTCOME =
  /\b(shows?|returns?|pass(es)?|fails?|creates?|saves?|opens?|closes?|displays?|keeps?|hides?|appears?|loads?|stays?|includes?|renders?|updates?|redirects?|sends?|is|are|has|have)\b/i;
const MAX_LENGTH = 140;

/**
 * Hints for one criterion, most useful first. Empty when the criterion reads well.
 * @param {string} text
 * @returns {string[]}
 */
export function lintCriterion(text) {
  const value = String(text ?? "").trim();
  if (!value) return [];
  /** @type {string[]} */
  const hints = [];
  const vague = VAGUE.exec(value);
  if (vague) hints.push(`"${vague[0]}" is hard to check. What would someone see or run to confirm it?`);
  const halves = value.split(/\band\b/i);
  if (halves.length > 1 && OUTCOME.test(halves[0]) && OUTCOME.test(halves.slice(1).join(" and ")))
    hints.push("Two outcomes? Split them so each can pass or fail on its own.");
  if (value.length > MAX_LENGTH) hints.push("Keep each criterion to one outcome, under about 140 characters.");
  return hints;
}

/** The guidance shown beside the criteria list. */
export const CRITERIA_GUIDE = [
  ["One observable outcome per line", "What a user sees, or what a command or test returns."],
  ["Behaviour, not implementation", "“Archived tasks are hidden from the list”, not “add a WHERE clause”."],
  ["Include the failure case", "“An empty title shows an error and keeps the dialog open.”"],
  ["Name the proof", "“npm test passes” or the test file that covers it."],
  ["Fence the scope", "“No changes outside public/.”"],
];
