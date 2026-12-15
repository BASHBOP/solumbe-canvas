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
    else if (matches && result.passed === false) status = "Failed";
    else if (matches && result.passed === true && result.exitCode === 0)
      status = detail.checkFreshness === "current" && ["failed", "passed"].includes(check.verdict) ? "Passed" : "Unverified snapshot";
    else if (check?.verdict === "unknown") status = "Awaiting result";
    return { command: command.join(" "), status };
  });
  return { rows, passed: Boolean(rows.length && check?.verdict === "passed" && rows.every((r) => r.status === "Passed")) };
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

export function stageTab(detail, choice) {
  if (["activity", "context", "changes"].includes(choice)) return choice;
  if (!detail) return "activity";
  if (["draft", "ready"].includes(detail.task.state)) return "context";
  if (["review", "done"].includes(detail.task.state)) return detail.runs.at(-1)?.purpose === "execution" ? "changes" : "context";
  return "activity";
}
