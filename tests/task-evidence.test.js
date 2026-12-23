import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { failureMessage, activityRunSummary, checkEvidence, stageTab, reportEvidence, reviewGuidance, isCurrentTaskDetail } from "../public/task-evidence.js";
import { galleryWorkspace, report } from "../fixtures/vendor-gallery/workspace.js";

test("late task responses cannot replace a newer attempt or completion", () => {
  const current = { task: { id: "task", version: 5 }, runs: [{ attempt: 3 }] };
  assert.equal(isCurrentTaskDetail({ task: { id: "task", version: 4 }, runs: [{ attempt: 2 }] }, current), false);
  assert.equal(isCurrentTaskDetail({ task: { id: "task", version: 5 }, runs: [{ attempt: 2 }] }, current), false);
  assert.equal(isCurrentTaskDetail({ task: { id: "task", version: 6 }, runs: [{ attempt: 3 }] }, current), true);
  assert.equal(isCurrentTaskDetail({ task: { id: "task", version: 6 }, runs: [{ attempt: 4, purpose: "context" }] }, current), true);
  const draft = { task: { id: "task", version: 1 }, runs: [] };
  assert.equal(isCurrentTaskDetail({ task: { id: "task", version: 2 }, runs: [] }, draft), true, "a settings save without an attempt is current");
  assert.equal(isCurrentTaskDetail({ task: { id: "task", version: 3 }, runs: [{ attempt: 1, purpose: "context" }] }, draft), true);
});

test("only complete host evidence for the current attempt and snapshot can pass", () => {
  const command = ["npm", "test"];
  const time = "2026-12-23T00:00:00.000Z";
  const check = {
    task_id: "task",
    run_id: "run",
    fingerprint: "snapshot",
    verdict: "passed",
    evidence: {
      revision: 1,
      commands: [command],
      snapshotAfter: "snapshot",
      provenance: {
        version: 1,
        source: "host-project",
        taskId: "task",
        runId: "run",
        attempt: 1,
        worktree: "/fixture",
        revision: 1,
        snapshot: "snapshot",
        head: "head",
        startedAt: time,
        endedAt: time,
      },
      results: [
        {
          command,
          invocation: command,
          cwd: "/fixture",
          source: "host-project",
          startedAt: time,
          endedAt: time,
          status: "passed",
          passed: true,
          exitCode: 0,
        },
      ],
    },
  };
  const detail = { task: { revision: 1 }, runs: [{ id: "run", input: { context: { commands: [command] } } }], checkFreshness: "current" };
  const evaluate = (value) => checkEvidence({ ...detail, checks: [value] });
  assert.equal(evaluate(check).passed, true);
  for (const changes of [
    { provenance: null },
    { provenance: { ...check.evidence.provenance, source: "external-report" } },
    { provenance: { ...check.evidence.provenance, endedAt: null } },
    { snapshotAfter: "changed" },
    { results: [] },
    { commands: [command, ["npm", "run", "lint"]] },
    { results: [{ ...check.evidence.results[0], cwd: "/other" }] },
    { results: [{ ...check.evidence.results[0], status: "blocked", passed: false }] },
    { results: [{ ...check.evidence.results[0], status: "incomplete" }] },
    { results: [{ ...check.evidence.results[0], exitCode: 1 }] },
  ])
    assert.equal(evaluate({ ...check, evidence: { ...check.evidence, ...changes } }).passed, false);
  for (const verdict of ["failed", "blocked", "unknown", "stale"]) assert.equal(evaluate({ ...check, verdict }).passed, false);
  assert.equal(evaluate({ ...check, run_id: "older" }).rows[0].status, "Stale evidence");
  assert.equal(checkEvidence({ ...detail, checks: [check], checkFreshness: "stale" }).passed, false);
});

test("a task opens on the evidence its stage needs, and a deliberate choice wins", () => {
  const wide = { wide: true };
  for (const [state, purpose, beside, alone] of [
    // Beside the activity thread; alone, when Activity is a tab of its own.
    ["draft", null, "context", "activity"],
    ["ready", "context", "context", "activity"],
    ["running", "execution", "changes", "activity"],
    ["blocked", "execution", "changes", "activity"],
    ["review", "execution", "changes", "activity"],
    ["done", "execution", "changes", "activity"],
    ["done", "context", "context", "activity"],
  ]) {
    const detail = { task: { state }, runs: purpose ? [{ purpose }] : [] };
    assert.equal(stageTab(detail, null, wide), beside, `${state} beside the thread`);
    assert.equal(stageTab(detail, null), alone, `${state} alone`);
    assert.equal(stageTab(detail, "checks", wide), "checks");
    assert.equal(stageTab(detail, "activity", wide), beside, "Activity is not a tab when it is always on screen");
  }
  const review = { task: { state: "review" }, runs: [{ purpose: "execution" }] };
  const shots = { screensTab: true, captured: true };
  assert.equal(stageTab(review, null, { ...wide, ...shots }), "screens", "screenshots open first");
  assert.equal(stageTab(review, null, shots), "screens", "on a narrow window too");
  assert.equal(stageTab(review, null, { ...wide, ...shots, failed: true }), "checks", "a failed check comes before them");
  assert.equal(stageTab(review, null, { ...wide, screensTab: true }), "changes", "an empty gallery is not the default");
  assert.equal(stageTab(review, "screens", wide), "changes", "a tab that is gone cannot be the choice");
  assert.equal(stageTab({ task: { state: "running" }, runs: [{ purpose: "execution" }] }, null, { ...wide, asked: true }), "context");
});

test("gallery review keeps merge, check freshness, reported gaps and the exact sibling receipt independent", async (t) => {
  const fixture = await galleryWorkspace();
  t.after(() => fixture.close());
  const read = async () => (await fetch(fixture.url + "/tasks/" + fixture.taskId)).json();
  const detail = await read();
  assert.equal(detail.task.state, "done");
  assert.ok(detail.mergedAt);
  assert.equal(detail.linkedPr.state, "MERGED");
  assert.equal(checkEvidence(detail).passed, false, "legacy records lack verified execution provenance");
  assert.equal(checkEvidence(detail).rows[0].status, "Unverified snapshot");
  assert.deepEqual(
    detail.dependencies.map((d) => [d.project, d.title, d.state, d.id]),
    [["gallery-api", "Preserve mixed gallery uploads", "review", fixture.childId]],
  );
  assert.deepEqual(reportEvidence(detail.runs.at(-1).outcome.result).reportedTask, { project: "gallery-api", id: fixture.childId });
  const agent = reportEvidence(report);
  assert.match(agent.change, /uncropped/);
  assert.match(agent.gaps.join(" "), /browser test server/);
  assert.match(agent.dependencies.join(" "), /API/);
  for (const changes of [
    { checks: [] },
    { checkFreshness: "unavailable" },
    { task: { ...detail.task, revision: 2 } },
    { checks: [{ ...detail.checks[0], run_id: "older" }] },
    { checks: [{ ...detail.checks[0], evidence: { revision: 1, results: [] } }] },
  ])
    assert.equal(checkEvidence({ ...detail, ...changes }).passed, false);
  await fs.appendFile(path.join(fixture.tree, "gallery.css"), "/* changed after validation */");
  assert.equal(checkEvidence(await read()).rows[0].status, "Stale evidence");
  fixture.db.prepare("DELETE FROM mutations WHERE id=?").run("handoff-run_fixture_gallery");
  assert.deepEqual((await read()).dependencies, []);
});

test("a stopped check sequence identifies the failure and the remaining command", () => {
  const commands = [
    ["npm", "run", "lint"],
    ["npm", "test"],
  ];
  const detail = {
    task: { revision: 1 },
    runs: [{ id: "run", input: { context: { commands } } }],
    checkFreshness: "current",
    checks: [{ run_id: "run", verdict: "failed", evidence: { revision: 1, results: [{ command: commands[0], passed: false, exitCode: 1 }] } }],
  };
  assert.deepEqual(
    checkEvidence(detail).rows.map((r) => r.status),
    ["Failed", "Not run"],
  );
  assert.equal(checkEvidence(detail).passed, false);
});

test("Activity times only the finished execution and uses the current worktree check", () => {
  const command = ["npm", "test"];
  const execution = {
    id: "execution",
    purpose: "execution",
    status: "succeeded",
    createdAt: "2026-12-15T12:00:00Z",
    endedAt: "2026-12-15T12:01:03Z",
    input: { context: { commands: [command] } },
  };
  const detail = { task: { revision: 2 }, runs: [execution], checkFreshness: "current" };
  const prefix = "Codex finished in 1m 3s · Project checks ";
  const summary = (changes = {}) => activityRunSummary({ ...detail, ...changes }, "Codex");
  assert.equal(summary(), prefix + "not run");
  const check = { run_id: execution.id, verdict: "passed", evidence: { revision: 2, results: [{ command, passed: true, exitCode: 0 }] } };
  assert.equal(summary({ checks: [check] }), prefix + "unverified");
  assert.equal(summary({ checks: [{ ...check, verdict: "failed" }] }), prefix + "failed");
  assert.equal(summary({ checks: [check], checkFreshness: "stale" }), prefix + "stale");
  assert.equal(summary({ checks: [check], checkFreshness: "unavailable" }), prefix + "unverified");
  assert.equal(summary({ checks: [{ ...check, run_id: "older" }] }), prefix + "not run");
  assert.equal(summary({ runs: [{ ...execution, endedAt: null }] }), "Codex finished · Project checks not run");
  assert.equal(summary({ runs: [{ ...execution, purpose: "context" }] }), "");
  assert.equal(summary({ runs: [{ ...execution, status: "failed" }] }), "");
});

test("failed commands expose assertion text and preserve unstructured runner output", () => {
  assert.equal(failureMessage({ output: "not ok 2 - duration\n  error: 'intentional fixture failure'\n  code: ERR_ASSERTION" }), "intentional fixture failure");
  assert.equal(
    failureMessage({ output: "not ok 1 - duration\n  error: |-\n    Expected equality\n    61s !== 1m 1s\n  code: ERR_ASSERTION" }),
    "Expected equality\n    61s !== 1m 1s",
  );
  assert.equal(failureMessage({ output: "compile failed\nerror: unknown type" }), "compile failed\nerror: unknown type");
  assert.equal(failureMessage({ error: "Could not start command" }), "Could not start command");
  assert.equal(failureMessage({}), "No diagnostic output recorded.");
});

test("failure messages preserve retained failure headings and diagnostic excerpts", () => {
  const output = [
    "Failure headings (bounded):",
    "not ok 1 - image inputs",
    "not ok 2 - reference text",
    "not ok 3 - session transcript",
    "",
    "Diagnostic excerpts (bounded):",
    "not ok 1 - image inputs",
    "  error: 'missing image'",
    "not ok 2 - reference text",
    "  error: 'missing references'",
    "not ok 3 - session transcript",
    "  error: 'wrong input'",
    "",
    "[Output truncated; excerpts may be incomplete. Remaining output tail follows.]",
    "# fail 3",
  ].join("\n");
  assert.equal(failureMessage({ output }), output);
});

test("review guidance separates verified checks, reported gaps, and release work", () => {
  const task = { state: "done" };
  const checks = { passed: true, rows: [{ command: "npm test", status: "Passed" }] };
  const agent = reportEvidence(report);
  const input = { task, checks, report: agent };
  const verified = reviewGuidance(input);
  assert.match(verified.verified, /^npm test passed on this worktree/);
  assert.match(verified.reportedGap, /Browser check missing.*agent report/);
  assert.match(verified.next, /Before release.*browser flow.*dependency/);
  assert.match(reviewGuidance({ ...input, detailStale: true }).next, /Refresh task details/);
  assert.match(reviewGuidance({ ...input, validating: true }).verified, /checks are running/);
  const noReport = reportEvidence();
  assert.match(reviewGuidance({ ...input, report: noReport }).next, /Verify the release separately/);
  assert.match(reviewGuidance({ ...input, task: { state: "review" }, report: noReport }).next, /acceptance criteria/);
});

test("failed, stale, and missing checks never get a passing summary", () => {
  const task = { state: "review" };
  const agent = reportEvidence("The agent's tests passed.");
  for (const [status, expected] of [
    ["Failed", /check failed/],
    ["Stale evidence", /checks are stale/],
    ["Unverified snapshot", /could not be verified/],
    ["Not run", /have not run/],
  ]) {
    const { verified, reportedGap } = reviewGuidance({
      task,
      checks: { passed: false, rows: [{ status }] },
      report: agent,
    });
    assert.match(verified, expected);
    assert.match(reportedGap, /Agent-reported checks/);
  }
  const untested = reviewGuidance({ task, checks: { passed: false, rows: [] }, report: agent });
  assert.equal(untested.verified, "No project checks recorded.");
  assert.match(untested.next, /Run project checks/);
});

test("a criterion that names a command is linked to it, unless a link was chosen", async () => {
  const { criterionLinks } = await import("../public/task-evidence.js");
  const rows = [{ command: "npm run lint" }, { command: "npm run test" }];
  const detail = { task: { criteria: ["npm test passes", "Screens look right", "npm run lint passes"] }, criterionLinks: { 2: 1 } };
  assert.deepEqual(criterionLinks(detail, rows), { 0: 1, 2: 1 });
});
