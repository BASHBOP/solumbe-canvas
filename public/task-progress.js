// Describe observed operations. A route recommendation alone never starts an agent.
export function describeStage(event, events) {
  const { stage, data } = event;
  if (event.status === "error") return data.error || `Solumbe reported a failure during ${stage}.`;
  if (stage === "context") {
    const paths = (data.topFiles ?? []).map((file) => file.path ?? file);
    return paths.length
      ? `Solumbe’s impact map found ${paths.slice(0, 2).join(" and ")}${paths.length > 2 ? " and other relevant files" : ""}.`
      : "Solumbe’s impact map found no matching files.";
  }
  if (stage === "capability") return `Solumbe selected ${data.capability || "a capability"}.`;
  if (stage === "route") return `Solumbe recommended ${data.agent?.label || "an agent"} for this task.`;
  if (stage === "execute")
    return data.simulated || event.kind === "simulated"
      ? "Solumbe finished a simulated execution."
      : `Solumbe ran ${data.engine || "the selected capability"}.`;
  if (stage !== "agent")
    return {
      received: "Solumbe received the task.",
      classify: "Solumbe classified the request.",
      validate: "Solumbe checked the analysis output.",
      result: "Solumbe finished the analysis.",
    }[stage];
  const actor = data.label || data.agent || "The agent";
  if (data.phase === "running") return `Solumbe handed the task to ${actor}.`;
  if (data.phase === "preparing") return `Solumbe is preparing the workspace for ${actor}.`;
  if (data.phase === "done") return `${actor} finished the task attempt.`;
  if (data.phase === "cancelled") return `The ${actor} run was cancelled.`;
  const step = data.step;
  if (!step) return;
  const previous =
    !step.label && step.stepId ? events.find((e) => e.id === event.id && e.data.step?.stepId === step.stepId && e.data.step.label)?.data.step : null;
  const files = step.files?.length ? step.files : previous?.files;
  if (step.status === "error" || step.type === "error") return `${actor} reported an error: ${step.label || previous?.label || "operation failed"}`;
  if (files?.length) return `${actor} ${step.status === "ok" ? "updated" : "is editing"} ${files.join(", ")}.`;
  if (step.type === "session") return `${actor} started${step.model ? " with " + step.model : ""}.`;
  if (["tool", "command"].includes(step.type))
    return `${actor} ${step.status === "ok" ? "finished" : "is running"} ${step.label || previous?.label || step.tool || step.type}.`;
  if (step.type === "message") return `${actor} sent a task update.`;
}

export function taskProgress(run) {
  const { task, detail } = run;
  const last = detail.runs.at(-1);
  const events = run.events.filter((event) => event.id === last?.id);
  const event = events.findLast((event) => describeStage(event, events));
  const actor = event?.data.label || run.pick?.label;
  const model = events.findLast((event) => event.data.step?.model)?.data.step.model || last?.outcome.reportedModel;
  const evidence = model ? [actor, model].filter(Boolean).join(" · ") : "";
  if (task.state === "running")
    return [
      last?.purpose === "execution" ? "Agent activity" : "Preparing context",
      event ? describeStage(event, events) : "Solumbe is preparing this task.",
      evidence,
    ];
  if (task.state === "blocked") return ["Needs attention", task.blockedReason || "The task is blocked.", evidence];
  if (task.state === "cancelled") return ["Cancelled", "The task was cancelled.", evidence];
  if (task.state === "done") return ["Accepted", "You accepted this task.", evidence];
  if (task.state === "review") {
    const check = detail.checks?.findLast((check) => check.run_id === last?.id && check.evidence.revision === task.revision);
    const verdicts = {
      passed: "Project checks passed. Review the changes.",
      failed: "Project checks failed. Inspect the results in Changes.",
      stale: "The workspace changed during checks. Run them again.",
      unknown: "Project checks are awaiting a result.",
    };
    return [check ? "Project checks" : "Ready for review", verdicts[check?.verdict] || `${actor || "The agent"} finished. Review the changes.`, evidence];
  }
  if (task.state === "ready") {
    const context = run.stages.get("context");
    return [
      "Context ready",
      context ? describeStage(context, events) : "Solumbe prepared the repository context.",
      run.pick ? `Recommended agent · ${run.pick.label || run.pick.agent}` : "",
    ];
  }
}
