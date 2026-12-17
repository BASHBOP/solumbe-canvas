import assert from "node:assert/strict";
import test from "node:test";
import { checkAfter, checkedText, declarationIndex, isCheckCommand, isPatchFile, patchTarget } from "../public/pair-margin.js";

const PATCH = [
  "diff --git a/src/pay.js b/src/pay.js", // 1
  "index 111..222 100644", // 2
  "--- a/src/pay.js", // 3
  "+++ b/src/pay.js", // 4
  "@@ -10,4 +10,5 @@", // 5
  " const a = 1;", // 6
  "-const b = 2;", // 7
  "-const c = 3;", // 8
  "+const b = 20;", // 9
  "+const c = 30;", // 10
  " return a;", // 11
  "diff --git a/docs/x.md b/docs/x.md", // 12
  "--- a/docs/x.md", // 13
  "+++ b/docs/x.md", // 14
  "@@ -1,2 +1,2 @@", // 15
  "-old", // 16
  "+new", // 17
  " same", // 18
  "@@ -40,1 +40,2 @@", // 19
  " tail", // 20
  "+added tail", // 21
  "",
];

test("patch files are recognised by extension", () => {
  assert.ok(isPatchFile("evidence/a.patch"));
  assert.ok(isPatchFile("A.DIFF"));
  assert.ok(!isPatchFile("src/patch.js"));
});

test("a line on an added row maps to the target file's line", () => {
  const t = patchTarget(PATCH, 10);
  assert.equal(t.path, "src/pay.js");
  assert.equal(t.line, 12);
  assert.equal(t.rows[t.current].text, "const c = 30;");
  assert.equal(t.removed, false);
  assert.equal(t.onHeader, false);
});

test("a line inside a removed block uses the old line number", () => {
  const t = patchTarget(PATCH, 8);
  assert.equal(t.line, 12);
  assert.equal(t.removed, true);
  assert.equal(t.rows[t.current].type, "del");
});

test("a multi-file patch maps each line to its own file and hunk", () => {
  const second = patchTarget(PATCH, 17);
  assert.equal(second.path, "docs/x.md");
  assert.equal(second.line, 1);
  const later = patchTarget(PATCH, 21);
  assert.equal(later.path, "docs/x.md");
  assert.equal(later.line, 41);
  assert.deepEqual(
    later.rows.map((r) => r.type),
    ["hunk", "ctx", "add"],
  );
});

test("a line on a hunk header or file header shows that hunk, not a row", () => {
  const hunk = patchTarget(PATCH, 15);
  assert.equal(hunk.path, "docs/x.md");
  assert.equal(hunk.line, 1);
  assert.equal(hunk.rows[hunk.current].type, "hunk");
  const header = patchTarget(PATCH, 3);
  assert.equal(header.path, "src/pay.js");
  assert.equal(header.onHeader, true);
  assert.equal(header.line, 10);
});

test("a deleted file takes its path from the old name, and non-patches give null", () => {
  const gone = ["--- a/old.txt", "+++ /dev/null", "@@ -1,1 +0,0 @@", "-bye"];
  assert.equal(patchTarget(gone, 4).path, "old.txt");
  assert.equal(patchTarget(["just text", "more"], 1), null);
  assert.equal(patchTarget(PATCH, 0), null);
  assert.equal(patchTarget(PATCH, 999), null);
});

const run = (status) => [
  { type: "message", label: "src/a.js:4 — guard null\nnext" },
  { type: "tool", tool: "Edit", stepId: "e1", status: "running", label: "Edit src/a.js" },
  { type: "tool", stepId: "e1", status: "ok", label: "" },
  { type: "tool", tool: "Bash", stepId: "b1", status: "running", label: "$ npm test" },
  ...(status ? [{ type: "tool", stepId: "b1", status, label: "" }] : []),
];

test("a passing test command after the edit is reported with its command", () => {
  const evidence = checkAfter(run("ok"), 1);
  assert.deepEqual(evidence, { state: "passed", command: "npm test" });
  assert.equal(checkedText(evidence), "A check ran after this edit: npm test passed");
});

test("a failing check is reported as failed", () => {
  assert.equal(checkedText(checkAfter(run("error"), 1)), "npm test failed after this edit");
});

test("nothing recorded, an unfinished command, or a check before the edit says no check", () => {
  assert.equal(checkedText(checkAfter(run(null), 1)), "No check recorded after this edit");
  assert.equal(checkAfter(run("ok"), 4).state, "none");
  const other = [{ type: "command", stepId: "c", status: "ok", label: "$ ls -la" }];
  assert.equal(checkAfter(other, -1).state, "none");
  assert.equal(checkAfter([{ type: "message", label: "I ran the tests and they pass", stepId: "m" }], -1).state, "none");
});

test("a Codex command step counts, and the latest finished check decides", () => {
  const steps = [
    { type: "command", stepId: "1", status: "running", label: "$ npm run lint" },
    { type: "command", stepId: "1", status: "error", label: "$ npm run lint" },
    { type: "command", stepId: "2", status: "ok", label: "$ npm run typecheck" },
  ];
  assert.deepEqual(checkAfter(steps, -1), { state: "passed", command: "npm run typecheck" });
});

test("a declaration is found by file and line", () => {
  assert.equal(declarationIndex(run("ok"), "src/a.js", 4), 0);
  assert.equal(declarationIndex(run("ok"), "src/a.js", 5), -1);
});

test("only commands that run a check count, not ones that mention one", () => {
  for (const command of [
    "npm test",
    "npm run lint",
    "npm run quality",
    "pnpm typecheck",
    "cd app && npm test -- settle",
    "CI=1 npx vitest run",
    "node --test tests",
    "pytest -q",
    "go test ./...",
    "cargo clippy",
  ])
    assert.equal(isCheckCommand(command), true, command);
  for (const command of ["git checkout main", "cat tests/a.test.js", "grep -r test src", "ls test", "npm install", "echo lint", "git diff"])
    assert.equal(isCheckCommand(command), false, command);
});

test("a check inside a shell wrapper counts, as Codex reports it", () => {
  assert.equal(isCheckCommand("/bin/zsh -lc 'npm test'"), true);
  assert.equal(isCheckCommand('bash -lc "git checkout main"'), false);
});

test("a piped check is not evidence unless pipefail is set", () => {
  assert.equal(isCheckCommand("npm test 2>&1 | tail -20"), false);
  assert.equal(isCheckCommand("set -o pipefail; npm test | tail -20"), true);
  const steps = [
    { type: "message", label: "a.js:3 — reason" },
    { type: "tool", tool: "Bash", stepId: "s1", label: "git checkout -b fix" },
    { type: "tool", tool: "Bash", stepId: "s1", status: "ok" },
  ];
  assert.deepEqual(checkAfter(steps, 0), { state: "none" });
});
