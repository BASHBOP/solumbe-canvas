// Old records stay readable, but missing provenance is not proof of execution.
/** @param {any} check */
export function verifiedCheck(check) {
  const evidence = check?.evidence;
  const p = evidence?.provenance;
  const commands = evidence?.commands;
  const results = evidence?.results;
  return Boolean(
    p?.version === 1 &&
    p.source === "host-project" &&
    p.taskId === check.task_id &&
    p.runId === check.run_id &&
    Number.isInteger(p.attempt) &&
    typeof p.worktree === "string" &&
    p.worktree.length > 0 &&
    typeof p.head === "string" &&
    p.head.length > 0 &&
    typeof p.snapshot === "string" &&
    p.snapshot.length > 0 &&
    p.snapshot === check.fingerprint &&
    evidence.snapshotAfter === p.snapshot &&
    p.revision === evidence.revision &&
    Number.isFinite(Date.parse(p.startedAt)) &&
    Date.parse(p.endedAt) >= Date.parse(p.startedAt) &&
    Array.isArray(commands) &&
    commands.length > 0 &&
    Array.isArray(results) &&
    results.length === commands.length &&
    results.every(
      (/** @type {any} */ result, /** @type {number} */ index) =>
        result &&
        JSON.stringify(result.command) === JSON.stringify(commands[index]) &&
        result.source === "host-project" &&
        result.cwd === p.worktree &&
        result.invocation?.length &&
        Date.parse(result.startedAt) >= Date.parse(p.startedAt) &&
        Date.parse(result.endedAt) >= Date.parse(result.startedAt) &&
        Date.parse(result.endedAt) <= Date.parse(p.endedAt) &&
        result.status === "passed" &&
        result.passed === true &&
        result.exitCode === 0,
    ),
  );
}
