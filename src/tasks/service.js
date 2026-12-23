import { requestsDraftPr } from "../../public/pr-criterion.js";
import { handoffMode } from "../../public/attachment-formats.js";
import crypto from "node:crypto";

import { isModelName } from "../agent-models.js";
import { isPlanOnlyRun, planOnlyState } from "../plan-only.js";
import { AGENTS, AGENT_NAMES, READ_ONLY_AGENTS } from "../agents.js";
import { MODES } from "../decision.js";
import { runPipeline } from "../pipeline.js";
import { publishDraft, readPrState } from "./draft-pr.js";
import { startWorkspace } from "./task-base.js";
import { startAttemptDiff } from "./attempt-diff.js";
import { liveSteeringText, steeringSection } from "./steering.js";
import { fingerprint } from "./fingerprint.js";
import { runCheck } from "./checks.js";
import { createTaskStore } from "./store.js";
import { createProjectRuns } from "./project-runs.js";

/**
 * @param {{ repo: string, dataDir?: string|null, desktop?: boolean, sessionKey?: (agent:string)=>string|undefined, bus: import('../bus.js').EventBus, agents: () => ReturnType<import('../agents.js').createAgentManager>|null, offline?: boolean, apiKey?: string }} options
 */
export function createTaskService(options) {
  const projects =
    options.desktop && options.dataDir
      ? createProjectRuns({ repo: options.repo, dataDir: options.dataDir, sessionKey: options.sessionKey, activity: (ids) => call("projectActivity", { ids }) })
      : null;
  /** @type {Map<string, Awaited<ReturnType<typeof startAttemptDiff>>>} */
  const captures = new Map();
  const storePromise = createTaskStore(options);
  /** @type {Set<string>} */
  const owned = new Set();
  /** @type {Map<string, Promise<void>>} */
  const writes = new Map();
  /** @type {Map<string,string>} Context worktrees accessible with agent launching disabled. */
  const contextTrees = new Map();
  /** @type {Set<Promise<unknown>>} */
  const jobs = new Set();
  /** Replies still being recorded against the messages they answered. Kept apart from `jobs`, which limits context preparation. */
  /** @type {Set<Promise<unknown>>} */
  const answering = new Set();
  /** @type {string|null} */
  let failure = null;
  let online = false;
  let stopping = false;
  const ready = storePromise.then(async (store) => {
    if (typeof options.offline === "boolean") await store.call("settings", { values: { online: options.offline === false } });
    const settings = await store.call("settings");
    online = settings.online === true;
  });
  ready.catch(() => {});

  /** @param {string} method @param {any} [input] */
  async function call(method, input = {}) {
    await ready;
    if (failure) throw Object.assign(new Error(`Could not save task history. Restart the task service to recover: ${failure}`), { status: 503 });
    try {
      const result = await (await storePromise).call(method, input);
      if (result?.base?.workspaceId) contextTrees.set(result.base.workspaceId, result.base.worktree);
      if (method === "recordStage" && result.reviewTaskId) {
        const detail = await (await storePromise).call("getTask", { taskId: result.reviewTaskId });
        const run = detail.runs.at(-1);
        if (
          detail.task.state === "review" &&
          run?.id === input.stage.id &&
          (detail.task.criteria.some(requestsDraftPr) || (run.input?.fromComposer && detail.linkedPr))
        ) {
          const body = { taskId: detail.task.id, version: detail.task.version };
          track(
            draftPr(body).catch(async (error) => {
              await call("recordDraftFailure", { ...body, runId: input.stage.id, error: String(error.message ?? error) });
            }),
          );
        }
      }
      return result;
    } catch (error) {
      const problem = /** @type {any} */ (error);
      if ((problem.status ?? 503) >= 500) failure = String(problem.message ?? problem);
      throw error;
    }
  }

  /** @type {import('../bus.js').EventBus} */
  const bus = Object.create(options.bus);
  bus.publish = (stage) => {
    if (!owned.has(stage.id)) return options.bus.publish(stage);
    const eventId = crypto.randomUUID();
    const previous = writes.get(stage.id) ?? Promise.resolve();
    const write = previous.then(async () => {
      const capture = captures.get(stage.id);
      let attemptDiff;
      if (capture && stage.stage === "agent" && ["done", "failed", "cancelled"].includes(stage.data.phase)) {
        captures.delete(stage.id);
        try {
          attemptDiff = await capture.finish();
        } catch {
          // Review availability must not affect the recorded agent outcome.
        } finally {
          await capture.close().catch(() => {});
        }
      }
      await call("recordStage", { stage, eventId, attemptDiff });
      options.bus.publish(stage);
    });
    write.catch((error) => {
      failure = String(error.message ?? error);
    });
    writes.set(stage.id, write);
    return stage;
  };

  /** @param {Promise<unknown>} job */
  function track(job) {
    jobs.add(job);
    job
      .catch((error) => {
        failure = String(error.message ?? error);
      })
      .finally(() => jobs.delete(job));
  }

  /** @param {any} body @param {string} purpose */
  function runId(body, purpose) {
    if (typeof body.mutationId !== "string" || !body.mutationId.trim() || body.mutationId.length > 100)
      throw Object.assign(new Error("mutationId is required"), { status: 400 });
    return `run_task_${crypto.createHash("sha256").update(`${body.taskId}:${purpose}:${body.mutationId}`).digest("hex").slice(0, 32)}`;
  }

  /** @param {any} detail */
  function requestFor(detail) {
    const messages = detail.messages.filter((/** @type {any} */ message) => message.role === "user").map((/** @type {any} */ message) => message.body);
    const criteria = detail.task.criteria.length
      ? `\n\nAcceptance criteria:\n${detail.task.criteria.map((/** @type {string} */ item) => `- ${item}`).join("\n")}`
      : "";
    const request = `${messages.join("\n\nFollow-up instructions:\n")}${criteria}`;
    if (request.length > 48000)
      throw Object.assign(new Error("This task has more than 48,000 characters of instructions. Split it into smaller tasks before preparing context."), {
        status: 400,
      });
    return request;
  }

  /** @param {any} body */
  function taskWorkspace(body) {
    const previous = [...body.runs].reverse().find((/** @type {any} */ run) => run.purpose === "execution" && run.outcome?.worktree);
    if (!previous) return { repo: body.base?.worktree ?? options.repo, workspaceId: body.base?.workspaceId };
    const workspaceId = previous.outcome.workspaceId ?? previous.id;
    const repo = options.agents()?.worktree(workspaceId, previous.outcome.worktree);
    if (!repo) throw Object.assign(new Error("The saved task worktree is unavailable. Restore it before continuing."), { status: 409 });
    return { repo, workspaceId };
  }

  /** @param {unknown} model */
  function checkModel(model) {
    if (model && !isModelName(model)) throw Object.assign(new Error("That is not a model name"), { status: 400 });
  }

  /**
   * The agent the message box asked to start once the context is ready, or null to only prepare it.
   * `startCodex` is what a page from before the agent menu sends.
   * @param {any} body @returns {import('../agents.js').AgentName|null}
   */
  function agentToStart(body) {
    const agent = body.startAgent ?? (body.startCodex === true ? "codex" : null);
    if (agent !== null && !AGENT_NAMES.includes(agent)) throw Object.assign(new Error("Unknown agent"), { status: 400 });
    return agent;
  }

  /** @param {any} body @param {import('../agents.js').AgentName|null} [startAgent] */
  async function prepare(body, startAgent = null) {
    checkModel(body.model);
    if (stopping) throw Object.assign(new Error("The task service is stopping"), { status: 503 });
    if (jobs.size >= 2) throw Object.assign(new Error("Two tasks are already preparing context. Try again when one finishes."), { status: 429 });
    if (startAgent && !options.agents()?.status().available?.[startAgent])
      throw Object.assign(new Error(`${AGENTS[startAgent].label} is unavailable. Check its CLI in Settings.`), { status: 409 });
    const id = runId(body, "context");
    const before = await call("getTask", body);
    const request = requestFor(before);

    const queued = await call("beginRun", {
      ...body,
      runId: id,
      purpose: "context",
      input: { request, online, ...(startAgent && { launchAgent: startAgent }) },
    });
    if (queued.replayed) return queued;
    owned.add(id);
    const job = (async () => {
      try {
        let workspace = taskWorkspace(before);
        if (!workspace.workspaceId) {
          const base = await startWorkspace(options.repo, id, options.agents()?.worktreeRoot);
          await call("recordBase", { taskId: body.taskId, runId: id, base });
          workspace = { repo: base.worktree, workspaceId: id };
        }
        const snapshot = await fingerprint(workspace.repo);
        const commands = snapshot.commands;
        const result = await runPipeline(request, { bus, repo: workspace.repo, id, source: "task", offline: !online, apiKey: options.apiKey });
        await writes.get(id);
        const route = result.events.find((stage) => stage.stage === "route");
        const context = result.events.find((stage) => stage.stage === "context");
        const finished = await call("finishContext", {
          taskId: body.taskId,
          runId: id,
          context: { pick: route?.data.agent ?? null, summary: context?.data ?? {}, request, snapshot, commands },
          error: !result.ok
            ? "Solumbe could not prepare this context. Inspect the recorded events."
            : snapshot.digest !== (await fingerprint(workspace.repo)).digest
              ? "Repository inputs changed during analysis. Prepare context again."
              : null,
        });
        if (startAgent && finished.task.state === "ready") {
          try {
            await launch(
              {
                taskId: body.taskId,
                version: finished.task.version,
                mutationId: "launch-" + id,
                agent: startAgent,
                decisionMode: "ask",
                mode: body.mode,
                model: body.model,
              },
              true,
            );
          } catch (error) {
            await call("composerLaunchFailed", {
              taskId: body.taskId,
              version: finished.task.version,
              error: String(/** @type {Error} */ (error).message ?? error),
            });
          }
        }
      } catch (error) {
        if (!failure) await call("failRun", { taskId: body.taskId, runId: id, error: String(/** @type {Error} */ (error).message ?? error) });
      }
    })();
    track(job);
    return queued;
  }

  /** @param {any} body */
  async function launch(body, fromComposer = false) {
    if (stopping) throw Object.assign(new Error("The task service is stopping"), { status: 503 });
    const agents = options.agents();
    if (!agents) throw Object.assign(new Error("Agent launching is disabled. Start Canvas with --agents."), { status: 403 });
    const id = runId(body, "execution");
    const detail = await call("getTask", body);
    const prepared = [...detail.runs].reverse().find((/** @type {any} */ run) => run.purpose === "context" && run.status === "succeeded");
    const context = prepared?.context;
    const agent = body.agent ?? context?.pick?.agent;
    if (!AGENT_NAMES.includes(agent))
      throw Object.assign(new Error("Choose Claude Code, Codex, GitHub Copilot or Cursor after preparing context."), { status: 400 });
    const decisionMode = body.decisionMode;
    if (decisionMode !== undefined && !["ask", "delegate", "decision-first"].includes(decisionMode))
      throw Object.assign(new Error("Unknown decision mode"), { status: 400 });
    // Who decides at a decision point during the run: Pair waits for the user, Agent decides for itself (the default).
    // This is separate from decisionMode above, which is about what the agent does before it edits, across attempts.
    const mode = body.mode ?? "agent";
    if (!MODES.includes(mode)) throw Object.assign(new Error("Unknown mode: choose pair or agent"), { status: 400 });
    // The model the user chose. With none, the agent's own settings or the routing tier decide.
    const model = body.model || undefined;
    checkModel(model);
    const readOnly = decisionMode === "decision-first";
    if (readOnly && !READ_ONLY_AGENTS.includes(agent))
      throw Object.assign(new Error("Choose Codex or GitHub Copilot for a read-only decision."), { status: 400 });
    // Messages the user sent the agent that no attempt has taken yet. They go into this attempt's prompt, for every agent.
    const steering = (detail.steering ?? []).filter((/** @type {any} */ message) => message.state === "next_attempt");
    const answer = detail.messages.findLast((/** @type {any} */ m) => m.role === "user" && m.runId);
    // "Don't write code yet, show me your plan" holds until the user says to go ahead: this attempt may read and plan, not edit.
    const { planOnly, plan } = readOnly ? { planOnly: false, plan: "" } : planOnlyState(detail);
    const answered = answer && detail.runs.find((/** @type {any} */ r) => r.id === answer.runId);
    // The answer to "Go ahead with this plan?" is carried with the plan below, not as a product decision.
    const question = isPlanOnlyRun(answered) ? null : answered?.outcome?.decisionQuestion;
    const queued = await call("beginRun", {
      ...body,
      runId: id,
      purpose: "execution",
      input: {
        request: requestFor(detail),
        agent,
        context,
        decisionMode,
        mode,
        ...(model && { model }),
        ...(planOnly && { planOnly: true }),
        ...(fromComposer && { fromComposer: true }),
        ...(question && { decisionRunId: answer.runId }),
      },
    });
    if (queued.replayed) return queued;
    owned.add(id);
    let outcome;
    try {
      const workspace = taskWorkspace(detail);
      if (!workspace.workspaceId || context?.snapshot?.digest !== (await fingerprint(workspace.repo)).digest)
        throw Object.assign(new Error("Repository inputs changed or the snapshot is missing. Prepare context again."), { status: 409 });
      const files = await call("taskFiles", { taskId: body.taskId, fileIds: detail.attachments.map((/** @type {any} */ file) => file.id) });
      const capture = await startAttemptDiff(workspace.repo).catch(() => null);
      if (capture) captures.set(id, capture);
      outcome = await agents.launch({
        id,
        workspaceId: workspace.workspaceId,
        savedWorktree: workspace.repo,
        baseCommit: context.snapshot.head,
        request: [
          requestFor(detail),
          steeringSection(steering),
          (detail.task.criteria.some(requestsDraftPr) || (fromComposer && detail.linkedPr)) &&
            "Solumbe will publish this task to its draft PR after checks. Leave GitHub publication to the IDE.",
          question && "Recorded human decision:\nQuestion: " + question + "\nAnswer: " + answer.body,
          plan &&
            (planOnly
              ? "The plan you showed the user in the last attempt. They have not approved it. Update it for their latest instructions:\n"
              : "The user approved this plan. It replaces any earlier instruction not to write code. Follow it, and say so if you have to depart from it:\n") +
              plan,
          decisionMode &&
            !planOnly &&
            [
              "Decision preference for this attempt:",
              readOnly
                ? "This is a read-only decision consultation. Inspect the available evidence and ask one focused question about the unresolved behaviour, giving concrete choices. End your response with one line beginning Decision needed: followed by the question. The developer will answer before any implementation."
                : decisionMode === "ask"
                  ? "If the requirements leave a material product decision open, stop before the affected edit. End your report with a single line beginning 'Decision needed:' followed by your question."
                  : "Resolve routine choices inside the task scope and explain material assumptions. If a decision exceeds that scope, stop before the affected edit and end your report with 'Decision needed:' followed by your question.",
              "When already explaining a specific changed line, use its exact repository-relative path and new line number, followed by an em dash and your explanation. Keep all current permissions.",
            ].join("\n"),
        ]
          .filter(Boolean)
          .join("\n\n"),
        source: "task",
        mode,
        ...(model && { model }),
        readOnly,
        planOnly,
        agent,
        picked: context?.pick?.agent,
        context: context?.summary,
        images: files.filter((/** @type {any} */ file) => handoffMode(file, agent) === "original"),
        references: files
          .filter((/** @type {any} */ file) => handoffMode(file, agent) === "text")
          .map((/** @type {any} */ file) => ({ name: file.name, text: file.reference })),
      });
    } catch (error) {
      await writes.get(id);
      await captures.get(id)?.close();
      captures.delete(id);
      const message = String(/** @type {Error} */ (error).message ?? error);
      await call("failRun", { taskId: body.taskId, runId: id, error: message });
      throw Object.assign(new Error(message), { status: /** @type {any} */ (error).status ?? 500 });
    }
    if (!outcome.ok) {
      await writes.get(id);
      await captures.get(id)?.close();
      captures.delete(id);
      await call("failRun", { taskId: body.taskId, runId: id, error: outcome.error ?? "Agent could not start" });
      throw Object.assign(new Error(outcome.error ?? "Agent could not start"), { status: outcome.status });
    }
    // The agent now has the messages: say so, and only for the ones this prompt carried.
    if (steering.length) await call("markSteeringSent", { taskId: body.taskId, runId: id, ids: steering.map((/** @type {any} */ message) => message.id) });
    return withDelivery(await call("getTask", body));
  }

  /** @param {any} body */
  async function cancel(body) {
    const detail = await call("getTask", body);
    if (detail.task.version !== body.version) throw Object.assign(new Error("The task changed. Refresh it before cancelling."), { status: 409 });
    const current = detail.runs.at(-1);
    if (!current || current.purpose !== "execution" || !["queued", "running"].includes(current.status))
      throw Object.assign(new Error("There is no running coding agent for this task."), { status: 409 });
    const outcome = options.agents()?.cancel(current.id);
    if (!outcome?.ok) throw Object.assign(new Error(outcome?.error ?? "Agent launching is disabled"), { status: outcome?.status ?? 403 });
    return { ...detail, cancellationRequested: true };
  }

  /** The task's running execution attempt, or a 409. @param {string} taskId */
  async function runningExecution(taskId) {
    const detail = await call("getTask", { taskId });
    const current = detail.runs.at(-1);
    if (!current || current.purpose !== "execution" || !["queued", "running"].includes(current.status))
      throw Object.assign(new Error("There is no running coding agent for this task."), { status: 409 });
    return current;
  }

  /** @type {Set<string>} */
  const checking = new Set();
  /** @param {any} body */
  async function validate(body) {
    if (checking.has(body.taskId)) throw Object.assign(new Error("Checks are already running"), { status: 409 });
    checking.add(body.taskId);
    try {
      const detail = await call("getTask", body);
      const run = detail.runs.at(-1);
      const commands = run?.input.context?.commands;
      if (run?.purpose !== "execution" || !commands?.length)
        throw Object.assign(new Error("Define project checks in .solumbe/canvas-checks.json and prepare context again."), { status: 409 });
      const workspace = taskWorkspace(detail);
      if (!workspace.workspaceId) throw Object.assign(new Error("Cannot find the completed agent worktree"), { status: 409 });
      const { digest, head } = await fingerprint(workspace.repo);
      const id = runId(body, "checks");
      const provenance = {
        version: 1,
        source: "host-project",
        taskId: body.taskId,
        runId: run.id,
        attempt: run.attempt,
        worktree: workspace.repo,
        revision: detail.task.revision,
        snapshot: digest,
        head,
        startedAt: new Date().toISOString(),
      };
      const started = await call("beginChecks", { ...body, id, runId: run.id, digest, commands, provenance });
      if (started.replayed) return call("getTask", body);
      const results = [];
      let verdict = "passed";
      let snapshotAfter = null;
      try {
        for (const command of commands) {
          const result = await runCheck(workspace.repo, command);
          results.push(result);
          if (!result.passed) {
            verdict = result.status;
            break;
          }
        }
        snapshotAfter = (await fingerprint(workspace.repo)).digest;
        if (snapshotAfter !== digest) verdict = "stale";
      } catch (error) {
        verdict = "incomplete";
        results.push({ error: String(error), status: "incomplete", passed: false });
      }
      await call("finishChecks", { taskId: body.taskId, id, runId: run.id, verdict, evidence: { results, snapshotAfter } });
      return baseTaskDetail(body);
    } finally {
      checking.delete(body.taskId);
    }
  }

  /** @param {any} body @param {string} action */
  async function decide(body, action) {
    if (action === "reopen") return call("decide", { ...body, action });
    const detail = await call("getTask", body);
    const run = detail.runs.at(-1);
    const { digest } = await fingerprint(taskWorkspace(detail).repo);
    return call("decide", { ...body, action, runId: run?.id, digest });
  }

  /** @type {Map<string, {version: number, result: Promise<any>}>} */
  const publishing = new Map();
  /** @param {any} body @param {() => void} [guard] */
  async function draftPr(body, guard) {
    const pending = publishing.get(body.taskId);
    if (pending) {
      if (pending.version !== body.version) throw Object.assign(new Error("Another task revision is publishing."), { status: 409 });
      return pending.result;
    }
    const result = (async () => {
      const detail = await call("getTask", body);
      const run = detail.runs.at(-1);
      if (detail.task.version !== body.version || !detail.canOpenDraft)
        throw Object.assign(new Error("Refresh and approve a completed task worktree."), { status: 409 });

      const workspace = taskWorkspace(detail);
      if (detail.draftPr?.fingerprint === (await fingerprint(workspace.repo)).digest) return detail;
      const draft = await publishDraft(workspace.repo, detail, workspace.workspaceId, async () => {
        guard?.();
        if ((await call("getTask", body)).task.version !== body.version) throw new Error("Task changed. Review it again.");
      });
      return await call("recordDraft", { ...body, runId: run.id, draft });
    })().finally(() => publishing.delete(body.taskId));
    publishing.set(body.taskId, { version: body.version, result });
    return result;
  }

  /** @param {any} input */
  async function taskDetail(input) {
    return withDelivery(await baseTaskDetail(input));
  }

  /**
   * Whether the agent for this task takes messages while it runs, read from the agent manager (never guessed by the page):
   * `live` is what the agent can do, `open` whether its input is open right now.
   * @param {any} detail
   */
  function withDelivery(detail) {
    const current = detail.runs?.findLast((/** @type {any} */ run) => run.purpose === "execution");
    const context = detail.runs?.findLast((/** @type {any} */ run) => run.purpose === "context" && run.status === "succeeded")?.context;
    /** @type {import('../agents.js').AgentName|null} */
    const agent = current?.input?.agent ?? context?.pick?.agent ?? null;
    if (!agent || !AGENT_NAMES.includes(agent)) return { ...detail, steeringDelivery: { agent: null, label: null, live: false, open: false } };
    const manager = options.agents();
    const running = current && ["queued", "running"].includes(current.status);
    return {
      ...detail,
      steeringDelivery: {
        agent,
        label: AGENTS[agent].label,
        live: /** @type {any} */ (manager?.status().liveInput)?.[agent] === true,
        open: Boolean(running && manager?.takesMessages?.(current.id)),
        // The agent is still writing its plan; a message sent now waits for the edit turn.
        ...(running && manager?.planning?.(current.id) ? { planning: true } : {}),
        // The run is waiting for the user's answer to a decision; a message sent now is held and goes out after the answer.
        ...(running && manager?.waitingDecision?.(current.id) ? { waitingDecision: true } : {}),
      },
      ...(running && manager?.modeOf?.(current.id) ? { runMode: manager.modeOf(current.id) } : {}),
    };
  }

  /** @param {any} input */
  async function baseTaskDetail(input) {
    const detail = await call("getTask", input);
    const check = detail.checks.at(-1);
    const execution = detail.runs.at(-1);
    if ((!check && !detail.draftPr && !detail.gate) || !execution?.outcome?.worktree || execution.purpose !== "execution") return detail;
    try {
      const workspace = taskWorkspace(detail);
      if (!workspace.workspaceId) return detail;
      const snapshot = await fingerprint(workspace.repo);
      return {
        ...detail,
        gateCurrent: Boolean(detail.gate && detail.gate.fingerprint === snapshot.digest),
        draftCurrent: Boolean(detail.draftPr && detail.draftPr.fingerprint === snapshot.digest),
        checkFreshness:
          check?.run_id !== execution.id ||
          check.fingerprint !== snapshot.digest ||
          check.evidence.revision !== detail.task.revision ||
          check.verdict === "stale"
            ? "stale"
            : check.evidence.provenance?.version === 1 &&
                check.evidence.provenance.source === "host-project" &&
                check.evidence.provenance.taskId === detail.task.id &&
                check.evidence.provenance.snapshot === snapshot.digest &&
                check.evidence.provenance.head === snapshot.head &&
                check.evidence.provenance.revision === detail.task.revision &&
                check.evidence.provenance.worktree === workspace.repo &&
                check.evidence.provenance.attempt === execution.attempt &&
                check.evidence.provenance.runId === execution.id
              ? "current"
              : "unavailable",
      };
    } catch {
      return { ...detail, checkFreshness: "unavailable" };
    }
  }

  return {
    bus,
    ready,
    call,
    contextWorktree: (/** @type {string} */ id) => contextTrees.get(id) ?? null,
    async projectTask(/** @type {any} */ input) {
      if (!projects || !options.agents() || stopping) throw Object.assign(new Error("Desktop agents unavailable"), { status: 403 });
      return projects.handle(input);
    },
    async removeFromActive(/** @type {any} */ body) {
      if (checking.has(body.taskId) || publishing.has(body.taskId))
        throw Object.assign(new Error("Wait for the checks or PR handoff to finish."), { status: 409 });
      return call("removeFromActive", body);
    },
    detail: taskDetail,
    async gate(/** @type {any} */ input) {
      const detail = await call("getTask", input);
      const eventId = runId(input, "gate");
      const run = detail.runs.at(-1);
      if (detail.task.version !== input.version || run?.purpose !== "execution" || !run.outcome?.worktree || ["queued", "running"].includes(run.status))
        throw Object.assign(new Error("Select a completed task execution before running the gate."), { status: 409 });
      const workspace = taskWorkspace(detail);
      const snapshot = await fingerprint(workspace.repo);
      const capture = await startAttemptDiff(workspace.repo);
      try {
        const evidence = await capture.gate(snapshot.head);
        if ((await fingerprint(workspace.repo)).digest !== snapshot.digest)
          throw Object.assign(new Error("The task diff changed during evaluation. Run the gate again."), { status: 409 });
        await call("recordGate", { ...input, eventId, runId: run.id, evidence: { ...evidence, fingerprint: snapshot.digest } });
        return await taskDetail(input);
      } finally {
        await capture.close();
      }
    },
    async create(/** @type {any} */ body) {
      checkModel(body.model);
      const startAgent = agentToStart(body);
      const created = await call("createTask", body);
      if (body.prepare !== true) return created;
      const taskId = created.task.id;
      const saved = await call("getTask", { taskId });
      if (saved.runs.length || saved.task.version !== created.task.version) return saved;
      try {
        return await prepare({ taskId, version: created.task.version, mutationId: `initial-${taskId}`, mode: body.mode, model: body.model }, startAgent);
      } catch (problem) {
        return { ...(await call("getTask", { taskId })), preparationError: String(/** @type {Error} */ (problem).message) };
      }
    },
    prepare,
    launch,
    cancel,
    validate,
    draftPr,
    async refreshPr(/** @type {any} */ body) {
      const detail = await call("getTask", body);
      const url = detail.linkedPr?.url;
      if (!url) throw Object.assign(new Error("No linked pull request."), { status: 409 });
      const attemptedAt = new Date().toISOString();
      let status;
      try {
        status = { ...(await readPrState(url)), publishedAtRefresh: detail.linkedPr.commit };
      } catch (error) {
        status = { error: /** @type {Error} */ (error).message };
      }
      await call("recordPrStatus", { taskId: body.taskId, url, status: { ...status, attemptedAt } });
      return taskDetail(body);
    },
    async message(/** @type {any} */ body) {
      const approvalOnly = /^(?:ok(?:ay)?[, ]+)?(?:i approve|approved)[.!]?$/i;
      const openPR =
        /^(?:(?:ok(?:ay)?[, ]+)?(?:i approve|approved?|lgtm)[, .!]+(?:(?:and|now) )?)?(?:please )?open (?:a |the )?(?:draft )?(?:pr|pull request)(?: now)?[.!]?$/i;
      if (!body.attachments?.length && typeof body.body === "string" && (openPR.test(body.body.trim()) || approvalOnly.test(body.body.trim()))) {
        // "Approved" while a plan is waiting approves the plan. It does not open a pull request.
        const waiting = approvalOnly.test(body.body.trim()) && (await call("getTask", body));
        if (!(waiting && waiting.task.state === "blocked" && isPlanOnlyRun(waiting.runs.at(-1)))) return draftPr(body);
      }
      const startAgent = agentToStart(body);
      if (startAgent && (publishing.has(body.taskId) || checking.has(body.taskId)))
        throw Object.assign(new Error("Wait for the current checks or PR update to finish."), { status: 409 });
      checkModel(body.model);
      const saved = await call("addMessage", body);
      if (!startAgent || saved.task.state !== "draft") return saved;
      const current = await call("getTask", body);
      if (current.task.version !== saved.task.version) return current;
      try {
        return await prepare(
          {
            taskId: body.taskId,
            version: saved.task.version,
            mutationId: "follow-" + body.taskId + "-" + saved.task.version,
            mode: body.mode,
            model: body.model,
          },
          startAgent,
        );
      } catch (error) {
        return { ...(await call("getTask", body)), preparationError: String(/** @type {Error} */ (error).message ?? error) };
      }
    },
    decide,
    /** A message from the user to the agent, with its anchor. It goes into the next attempt's prompt. */
    /**
     * A message from the user to the agent. It is saved first. If the agent is running and takes input, it is also written
     * to the agent now and shown as Delivered; otherwise it stays Next attempt and goes into the next attempt's prompt.
     */
    async steer(/** @type {any} */ body) {
      const saved = await call("addSteering", { taskId: body.taskId, body: body.body, anchor: body.anchor });
      const message = saved.message;
      const manager = options.agents();
      if (!message.runId || !manager?.takesMessages?.(message.runId)) return saved;
      /** @type {(delivered: boolean) => void} */
      let settle = () => {};
      const marked = new Promise((resolve) => (settle = resolve));
      const delivery = manager.deliver(message.runId, {
        id: message.id,
        text: liveSteeringText(message),
        // The user's own words, without the wrapper the agent reads.
        body: message.body,
        onUntaken() {
          const job = marked
            .then((delivered) => delivered && call("markSteeringUntaken", { taskId: body.taskId, runId: message.runId, id: message.id }))
            .catch((/** @type {any} */ error) => {
              failure = String(error.message ?? error);
            })
            .finally(() => answering.delete(job));
          answering.add(job);
        },
        onAnswered(/** @type {string} */ reply) {
          const job = marked
            .then((delivered) => delivered && call("markSteeringAnswered", { taskId: body.taskId, runId: message.runId, id: message.id, reply }))
            .catch((/** @type {any} */ error) => {
              failure = String(error.message ?? error);
            })
            .finally(() => answering.delete(job));
          answering.add(job);
        },
      });
      /** The write has an outcome: record Delivered, or leave the message as Next attempt. */
      const finish = async () => {
        const outcome = await delivery;
        // A write that failed leaves the message as it was: Next attempt.
        if (!outcome.ok) return (settle(false), saved);
        try {
          const result = await call("markSteeringDelivered", { taskId: body.taskId, runId: message.runId, id: message.id });
          settle(true);
          return { message: result.steering.find((/** @type {any} */ item) => item.id === message.id), steering: result.steering };
        } catch (error) {
          settle(false);
          throw error;
        }
      };
      // The agent is writing its plan first (a turn of its own that can take minutes): the message is saved now and goes to
      // the agent with the edit turn. Delivery finishes in the background, and shutdown waits for it like the answers.
      if (manager.planning?.(message.runId) === true || manager.waitingDecision?.(message.runId)) {
        const job = finish()
          .catch((/** @type {any} */ error) => {
            failure = String(error.message ?? error);
          })
          .finally(() => answering.delete(job));
        answering.add(job);
        return { ...saved, steeringDelivery: withDelivery(await call("getTask", { taskId: body.taskId })).steeringDelivery };
      }
      return finish();
    },
    async steering(/** @type {any} */ body) {
      return {
        ...(await call("steering", { taskId: body.taskId })),
        steeringDelivery: withDelivery(await call("getTask", { taskId: body.taskId })).steeringDelivery,
      };
    },
    /**
     * The user answers the decision a Pair-mode run is waiting on. Only the user's own request does this: nothing the agent or a
     * page wrote can answer for them, and the answer is recorded as "you said".
     * @param {any} body `{ taskId, decisionId?, choice?, text? }`
     */
    async answerDecision(body) {
      const current = await runningExecution(body.taskId);
      const outcome = options
        .agents()
        ?.answerDecision(current.id, { decisionId: body.decisionId, choice: body.choice, text: typeof body.text === "string" ? body.text : "" });
      if (!outcome?.ok) throw Object.assign(new Error(outcome?.error ?? "Agent launching is disabled"), { status: outcome?.status ?? 403 });
      return { answered: true, ...(await taskDetail({ taskId: body.taskId })) };
    },
    /**
     * Switch a running task between Pair and Agent: Take the wheel, or Let it drive. Recorded in the run's stage log.
     * @param {any} body `{ taskId, mode }`
     */
    async setMode(body) {
      const current = await runningExecution(body.taskId);
      const outcome = options.agents()?.setMode(current.id, body.mode);
      if (!outcome?.ok) throw Object.assign(new Error(outcome?.error ?? "Agent launching is disabled"), { status: outcome?.status ?? 403 });
      return { mode: outcome.mode, changed: outcome.changed, handedBack: outcome.handedBack ?? null, ...(await taskDetail({ taskId: body.taskId })) };
    },
    online: () => online,
    async settings(/** @type {any} */ values = undefined) {
      const settings = await call("settings", values ? { values } : {});
      online = settings.online === true;
      return { appearance: "system", online: false, ...settings };
    },
    async info() {
      try {
        const info = await (await storePromise).call("info");
        return {
          ...info,
          healthy: !failure && !info.heartbeatFailed,
          error: failure ?? (info.heartbeatFailed ? "Task storage could not update its heartbeat" : null),
        };
      } catch (error) {
        return { healthy: false, error: String(/** @type {Error} */ (error).message ?? error) };
      }
    },
    async close() {
      stopping = true;
      await projects?.close();
      await Promise.allSettled([...jobs, ...Array.from(publishing.values(), (pending) => pending.result)]);
      await Promise.allSettled([...writes.values()]);
      await Promise.allSettled([...answering]);
      await Promise.allSettled(Array.from(captures.values(), (capture) => capture.close()));
      captures.clear();
      await (await storePromise).close();
    },
  };
}
