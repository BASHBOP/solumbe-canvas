import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runGit } from "../git.js";
import { fingerprint } from "./fingerprint.js";
import { runCheck } from "./checks.js";

/** @param {string} repo @param {ReturnType<typeof import("./service.js").createTaskService>} tasks
 * @param {() => Record<string,boolean>} available */
export function createTestWatcher(repo, tasks, available) {
  let enabled = false;
  let controller = new AbortController();
  let lastDigest = "";
  let message = "Off";
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void> | undefined} */
  let active;
  const status = () => ({ enabled, message });

  /** @param {AbortSignal} signal */
  async function inspect(signal) {
    function current() {
      signal.throwIfAborted();
    }
    const snapshot = await fingerprint(repo);
    current();
    if (snapshot.digest === lastDigest) return;
    lastDigest = snapshot.digest;
    const manifest = JSON.parse(await fs.readFile(path.join(repo, "package.json"), "utf8"));
    if (!manifest.scripts?.test) throw new Error("Define an npm test script to watch this repository.");
    current();
    message = "Running npm test";
    const result = await runCheck(repo, ["npm", "run", "test"], signal);
    current();
    if ((await fingerprint(repo)).digest !== snapshot.digest) {
      lastDigest = "";
      return;
    }
    current();
    if (result.passed) {
      message = "Tests passed";
      return;
    }
    if (typeof result.exitCode !== "number" || result.exitCode <= 0)
      throw new Error("Test runner could not finish. Check the npm installation and test timeout.");
    const dirty = await runGit(["status", "--porcelain"], repo);
    current();
    if (dirty) {
      message = "Tests failed on local changes. Commit them so the repair worktree can reproduce the failure.";
      return;
    }
    current();
    const created = await tasks.create({
      title: "Repair failing tests at " + snapshot.head.slice(0, 8),
      request:
        "Reproduce the npm test failure at " + snapshot.head + " and fix its cause in this worktree. Preserve test coverage. Leave publication to the IDE.",
      mutationId: "watch-" + snapshot.digest,
    });
    current();
    if (created.replayed) {
      message = "A repair task already exists for this revision.";
      return;
    }
    const taskId = created.task.id;
    /** @param {any} detail @param {string} step */
    const input = (detail, step) => ({ taskId, version: detail.task.version, mutationId: taskId + "-" + step });
    /** @param {any} detail */
    async function settled(detail) {
      const id = detail.runs.at(-1)?.id;
      while (detail.task.state === "running") {
        await delay(500);
        current();
        detail = await tasks.call("getTask", { taskId });
      }
      current();
      if (detail.runs.at(-1)?.id !== id || detail.task.archivedAt) throw new Error("Repair task changed. Review it in Tasks.");
      return detail;
    }
    const scoped = await tasks.call("updateTask", { ...input(created, "criteria"), criteria: ["npm test passes without disabling tests."] });
    current();
    message = "Preparing repair context";
    const prepared = await settled(await tasks.prepare(input(scoped, "prepare")));
    const context = prepared.runs.at(-1)?.context;
    if (prepared.task.state !== "ready" || context?.snapshot?.digest !== snapshot.digest) throw new Error("Repair context changed. Review the task.");
    const hosts = available();
    const agent = [context.pick?.agent, "codex", "claude"].find((name) => hosts[name]);
    if (!agent) throw new Error("Install a supported coding agent to repair failures.");
    message = "Repairing with " + agent;
    const repaired = await settled(await tasks.launch({ ...input(prepared, "launch"), agent }));
    if (repaired.task.state !== "review" || !repaired.canOpenDraft) throw new Error("Repair stopped. Inspect the agent attempt in Tasks.");
    message = "Checking the repair and opening a draft PR";
    const published = await tasks.draftPr(input(repaired, "publish"), current);
    current();
    message = "Draft PR opened: " + published.draftPr.url;
  }

  function schedule() {
    if (!enabled || active) return;
    const { signal } = controller;
    active = inspect(signal)
      .catch((error) => {
        if (!signal.aborted) message = String(error.message ?? error).slice(0, 500);
      })
      .finally(() => {
        active = undefined;
        if (enabled) timer = setTimeout(schedule, 5000);
      });
  }

  function stop() {
    enabled = false;
    controller.abort();
    clearTimeout(timer);
    message = "Off";
  }

  return {
    status,
    /** @param {boolean} value */
    set(value) {
      if (typeof value !== "boolean") throw Object.assign(new Error("enabled must be a boolean"), { status: 400 });
      if (value === enabled) return status();
      if (value) {
        if (!Object.values(available()).some(Boolean)) throw Object.assign(new Error("Enable agents and install Codex or Claude Code first."), { status: 409 });
        controller = new AbortController();
        enabled = true;
        lastDigest = "";
        message = "Watching";
        schedule();
      } else stop();
      return status();
    },
    close() {
      stop();
      return active;
    },
  };
}
