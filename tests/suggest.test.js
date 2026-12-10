import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { CRITERIA_GUIDE, lintCriterion } from "../public/criteria-hints.js";
import { createCanvasServer } from "../src/server/index.js";
import { buildSuggestions } from "../src/tasks/suggest.js";

const scripts = { test: "node --test", quality: "npm run lint && npm test" };

test("a fix gets the full gate, a regression test and a scope fence, all recommended", () => {
  const result = buildSuggestions({ intent: "fix", topFiles: ["src/tasks/store.js", "src/tasks/service.js"], scripts });
  assert.deepEqual(
    result.criteria.map((item) => [item.text, item.recommended]),
    [
      ["npm run quality passes", true],
      ["A regression test reproduces the bug and now passes", true],
      ["No changes outside src/tasks/", true],
    ],
  );
  assert.equal(result.questions.length, 0, "a fix already implies a test, so the test question is not asked");
});

test("an unclear request asks what kind of change it is; each option carries a criterion", () => {
  const result = buildSuggestions({ intent: "change", scripts });
  const kind = result.questions.find((question) => question.id === "kind");
  assert.ok(kind);
  assert.ok(kind.options.every((option) => option.criterion));
  const tests = result.questions.find((question) => question.id === "tests");
  assert.ok(tests);
  assert.equal(tests.options.filter((option) => option.recommended).length, 1, "exactly one recommended answer");
});

test("risk flags, interface files and a dirty checkout each surface", () => {
  const result = buildSuggestions({ intent: "add", topFiles: ["public/workspace.css"], scripts, riskPaths: ["auth"], dirty: 3, base: "origin/main" });
  assert.ok(result.questions.some((question) => question.id === "risk" && question.prompt.includes("auth")));
  assert.ok(result.criteria.some((item) => item.text.startsWith("Works in light and dark theme") && !item.recommended));
  assert.match(result.notices[0], /^Tasks start from origin\/main, so the 3 uncommitted changes/);
});

test("an explanation suggests no code changes and no repository checks", () => {
  const result = buildSuggestions({ intent: "explain", topFiles: ["src/a.js"], scripts, dirty: 5 });
  assert.deepEqual(
    result.criteria.map((item) => item.text),
    ["No code changes; the answer names the files it relies on"],
  );
  assert.deepEqual(result.questions, []);
  assert.deepEqual(result.notices, []);
});

test("criterion hints flag vague, compound and long criteria and stay quiet on good ones", () => {
  assert.deepEqual(lintCriterion("Saving with an empty title shows an error"), []);
  assert.deepEqual(lintCriterion(""), []);
  assert.match(lintCriterion("The form works properly")[0], /"works" is hard to check/);
  assert.ok(lintCriterion("The list shows archived tasks and the dialog closes after saving").some((hint) => /Split them/.test(hint)));
  assert.ok(lintCriterion("x".repeat(141)).some((hint) => /140 characters/.test(hint)));
  assert.deepEqual(lintCriterion("Submitting with a prompt and 2 criteria creates one task with both"), [], "one outcome with a list in it");
  assert.ok(CRITERIA_GUIDE.length >= 4);
});

test("POST /tasks/suggest reads the request against the repository and validates input", async () => {
  const server = createCanvasServer({ repo: path.resolve("fixtures/sample-repo") });
  try {
    const { url } = await server.listen({ port: 0 });
    const post = (/** @type {any} */ body) =>
      fetch(`${url}/tasks/suggest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer = await post({ request: "fix the session middleware cookie expiry" });
    assert.equal(answer.status, 200);
    const { suggestions } = await answer.json();
    assert.equal(suggestions.intent, "fix");
    assert.ok(suggestions.criteria.some((/** @type {any} */ item) => item.text.includes("regression test")));
    assert.equal((await post({ request: "   " })).status, 400);
  } finally {
    await server.close();
  }
});
