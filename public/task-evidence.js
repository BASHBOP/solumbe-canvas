import { verifiedCheck } from "./check-provenance.js";

// Agent prose can describe a limitation or a change, but cannot certify a check.
export function reportEvidence(report = "") {
  const handoff = /^Started ([^\n]+) task (task_[\w-]+)\.\s*/.exec(report);
  const paragraphs = report.slice(handoff?.[0].length ?? 0).split(/\n\s*\n/);
  const sentences = paragraphs
    .flatMap((p) => p.split(/(?<=[.!?])\s+|\n/))
    .map((s) => s.replace(/[*`]/g, "").trim())
    .filter(Boolean);
  const gaps = sentences.filter((s) =>
    /(?:not run|did(?:n't| not) run|could(?:n't| not) (?:run|verify)|unable to (?:run|verify)|unverified|blocked|skipped)/i.test(s),
  );
  const dependencies = sentences.filter((s) =>
    /release dependenc|depends on|requires (?:a |the )?(?:separate |companion )?(?:api|backend|provider) change/i.test(s),
  );
  const claims = sentences
    .filter((s) => /\b(?:passed|passing)\b/i.test(s) && !gaps.includes(s))
    .slice(0, 3)
    .map((s) => s.replace(/^Validation\s*[—:-]\s*/i, ""));
  const change = paragraphs
    .map((p) => p.replace(/[*`]/g, "").trim())
    .filter((p) => p && !/^(?:#|PR title|Validation|Tests?\b|Release dependenc|Checks?\b|\|)/i.test(p) && !gaps.includes(p) && !dependencies.includes(p))
    .slice(0, 2)
    .join(" ");
  return {
    change: change.length > 360 ? change.slice(0, 357) + "…" : change,
    gaps,
    dependencies,
    claims,
    reportedTask: handoff && { project: handoff[1], id: handoff[2] },
  };
}

export function isCurrentTaskDetail(incoming, current) {
  if (!current || incoming.task.id !== current.task.id) return true;
  return incoming.task.version >= current.task.version && (incoming.runs.at(-1)?.attempt ?? 0) >= (current.runs.at(-1)?.attempt ?? 0);
}

export function checkEvidence(detail) {
  const run = detail.runs.at(-1);
  const check = detail.checks?.at(-1);
  const commands = run?.input?.context?.commands ?? [];
  const stale =
    check && (check.run_id !== run?.id || check.evidence?.revision !== detail.task.revision || check.verdict === "stale" || detail.checkFreshness === "stale");
  const rows = commands.map((command, index) => {
    const result = check?.evidence?.results?.[index];
    const matches = JSON.stringify(result?.command) === JSON.stringify(command);
    let status = "Not run";
    if (stale) status = "Stale evidence";
    else if (matches && result.status === "blocked") status = "Blocked";
    else if (matches && result.status === "incomplete") status = "Incomplete";
    else if (matches && result.passed === false) status = "Failed";
    else if (matches && result.passed === true && result.exitCode === 0)
      status = detail.checkFreshness === "current" && check.verdict === "passed" && verifiedCheck(check) ? "Passed" : "Unverified snapshot";
    else if (check?.verdict === "unknown") status = "Awaiting result";
    return { command: command.join(" "), status };
  });
  return { rows, passed: Boolean(rows.length && check?.verdict === "passed" && rows.every((r) => r.status === "Passed")) };
}

// "npm test passes" names its own check, so it needs no link by hand. A link the person chose wins.
export function criterionLinks(detail, rows) {
  const plain = (command) => command.replace(/^npm run test$/, "npm test");
  const links = { ...detail.criterionLinks };
  for (const [index, criterion] of (detail.task.criteria ?? []).entries()) {
    const named = /^`?(npm (?:run )?[\w:-]+)`? passes\.?$/i.exec(criterion.trim());
    const row = named ? rows.findIndex((item) => plain(item.command) === plain(named[1])) : -1;
    if (row >= 0 && links[index] === undefined) links[index] = row;
  }
  return links;
}

// Project checks describe a particular worktree, never whether a release is ready.
export function reviewGuidance({ task, checks, report, linkedDependencies = [], detailStale = false, validating = false }) {
  const statuses = checks.rows.map(({ status }) => status);
  const passed = statuses.filter((status) => status === "Passed").length;
  const hasDependency = Boolean(report.dependencies.length || report.reportedTask || linkedDependencies.length);
  const browserGap = report.gaps.some((gap) => /browser/i.test(gap));
  let verified = "No project checks recorded.";
  if (detailStale) verified = "Task data is stale. Refresh before relying on these checks.";
  else if (validating) verified = "Project checks are running.";
  else if (statuses.includes("Stale evidence")) verified = "Project checks are stale for this worktree.";
  else if (statuses.includes("Failed")) verified = "A project check failed.";
  else if (statuses.includes("Blocked")) verified = "A project check was blocked. Its tests were not verified.";
  else if (statuses.includes("Incomplete")) verified = "Project checks did not complete.";
  else if (checks.passed)
    verified =
      statuses.length === 1 ? `${checks.rows[0].command} passed on this worktree.` : `${passed} of ${statuses.length} project checks passed on this worktree.`;
  else if (statuses.includes("Unverified snapshot")) verified = "The recorded checks could not be verified against this worktree.";
  else if (passed) verified = `${passed} of ${statuses.length} project checks passed; verification is incomplete.`;
  else if (statuses.includes("Awaiting result")) verified = "Project check results are pending.";
  else if (statuses.length) verified = "Configured project checks have not run.";

  const reportedGap = browserGap
    ? "Browser check missing · agent report"
    : report.gaps.length
      ? "Agent reported a verification gap."
      : report.claims.length
        ? "Agent-reported checks are listed separately below."
        : "";

  let next;
  if (detailStale) next = "Refresh task details before making a review decision.";
  else if (task.archivedAt) next = "This task is archived.";
  else if (task.state === "cancelled") next = "The run was cancelled. Review the evidence before starting again.";
  else if (task.state === "blocked") next = "Read the blocker in detailed evidence before retrying.";
  else if (validating) next = "Wait for the project checks to finish.";
  else if (statuses.includes("Failed")) next = "Fix the failed check, then run the checks again.";
  else if (!checks.passed) next = "Run project checks on the current worktree before relying on this result.";
  else if (browserGap && hasDependency) next = "Before release, verify the browser flow and the dependency.";
  else if (browserGap) next = "Verify the browser flow before release.";
  else if (hasDependency) next = "Confirm the linked or reported dependency before release.";
  else if (report.gaps.length) next = "Resolve the reported verification gaps before release.";
  else if (task.state === "done") next = "Verify the release separately before shipping.";
  else next = "Compare the changes with the acceptance criteria before accepting.";
  return { verified, reportedGap, next };
}

export function currentFailedCheck(detail) {
  const check = detail?.checks?.at(-1);
  if (
    check?.verdict === "failed" &&
    detail.checkFreshness === "current" &&
    check.run_id === detail.runs.at(-1)?.id &&
    check.evidence?.revision === detail.task.revision
  )
    return check;
  return null;
}

// Node's TAP reporter puts the assertion in an error field. Other runners keep their recorded output.
export function failureMessage(result) {
  if (result.error) return result.error;
  const output = result.output?.trim() ?? "";
  if (output.startsWith("Failure headings (bounded):\n")) return output;
  if (!/^\s*not ok \d+\b/m.test(output)) return output || "No diagnostic output recorded.";
  const field = /^([ \t]*)error:[ \t]*(.+)$/m.exec(output);
  if (!field) return output;
  if (!/^[|>][-+]?$/.test(field[2])) return field[2].replace(/^(['"])(.*)\1$/, "$2");
  const lines = output
    .slice(field.index + field[0].length)
    .trimStart()
    .split("\n");
  const end = lines.findIndex((line, index) => index > 0 && line.trim() && line.search(/\S/) <= field[1].length);
  return (
    lines
      .slice(0, end < 0 ? lines.length : end)
      .join("\n")
      .trim() || output
  );
}

export function activityRunSummary(detail, agentLabel, validating = false) {
  const run = detail?.runs.at(-1);
  if (run?.purpose !== "execution" || run.status !== "succeeded") return "";

  const elapsed = Date.parse(run.endedAt) - Date.parse(run.createdAt);
  let duration = "";
  if (Number.isFinite(elapsed) && elapsed >= 0) {
    const seconds = Math.round(elapsed / 1000);
    const minutes = Math.floor(seconds / 60);
    duration = " in " + (minutes ? minutes + "m" + (seconds % 60 ? " " + (seconds % 60) + "s" : "") : seconds + "s");
  }

  const check = detail.checks?.at(-1);
  let result = "not run";
  if (validating) result = "running";
  else if (check?.run_id === run.id) {
    if (detail.checkFreshness === "stale" || check.verdict === "stale" || check.evidence?.revision !== detail.task.revision) result = "stale";
    else if (check.verdict === "unknown") result = "awaiting result";
    else if (checkEvidence(detail).passed) result = "passed";
    else if (currentFailedCheck(detail)) result = "failed";
    else result = "unverified";
  }
  return agentLabel + " finished" + duration + " · Project checks " + result;
}

/**
 * The tab a task opens on. A choice the user made in this stage wins. Otherwise a review opens on its screenshots when there are
 * any, on the failed check when there is one, and on the changes when there is neither.
 * @param {any} detail @param {string | null | undefined} choice
 * @param {{ wide?: boolean, screensTab?: boolean, captured?: boolean, failed?: boolean, asked?: boolean }} [view]
 *   wide: the activity thread is always on screen, so it is not a tab
 */
export function stageTab(detail, choice, { wide = false, screensTab = false, captured = false, failed = false, asked = false } = {}) {
  const tabs = [...(wide ? [] : ["activity"]), ...(screensTab ? ["screens"] : []), "changes", "checks", "context"];
  if (choice && tabs.includes(choice)) return choice;
  const reviewing = ["review", "done"].includes(detail?.task.state) && detail.runs.at(-1)?.purpose === "execution";
  if (reviewing && failed) return "checks";
  if (reviewing && captured) return "screens";
  if (!wide) return "activity";
  if (reviewing) return "changes";
  if (!detail || asked || ["draft", "ready", "review", "done"].includes(detail.task.state)) return "context";
  return "changes";
}
