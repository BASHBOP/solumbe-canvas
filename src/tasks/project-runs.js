import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { maskSecrets } from "../../public/mask.js";
import { createAgentManager } from "../agents.js";
import { EventBus } from "../bus.js";
import { runGit } from "../git.js";
import { runPipeline } from "../pipeline.js";
import { projectScope } from "../workspace-projects.js";
import { localWorktreeRoot, prepareWorktreeRoot } from "../worktree-paths.js";
import { fingerprint } from "./fingerprint.js";
import { runCheck } from "./checks.js";

const exec = promisify(execFile);
const newId = () => crypto.randomBytes(16).toString("hex");
/** @param {string} message @returns {never} */
function refuse(message) {
  throw Object.assign(new Error(message), { status: 409 });
}
/** @param {unknown} error */
const reason = (error) => maskSecrets(String(error instanceof Error ? error.message : error)).slice(0, 600);

/** Build the proposed tree without touching the checked index. @param {string} cwd */
async function proposedTree(cwd) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
    const git = async (/** @type {string[]} */ args) => (await exec("git", args, { cwd, env, timeout: 30000 })).stdout.trim();
    await git(["read-tree", "HEAD"]);
    await git(["add", "-A", "--", "."]);
    return await git(["write-tree"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {string} repo */
async function checkoutInfo(repo) {
  const [branch, head, status] = await Promise.all([
    runGit(["symbolic-ref", "--short", "-q", "HEAD"], repo).catch(() => ""),
    runGit(["rev-parse", "--verify", "HEAD"], repo),
    runGit(["status", "--porcelain", "--untracked-files=all"], repo),
  ]);
  return { branch, head, dirty: Boolean(status) };
}
/** @param {any} project @param {string} repo */
async function verify(project, repo) {
  const cwd = project.worktree;
  if (
    !/^run_task_[0-9a-f]{32}$/.test(project.run) ||
    cwd !== (project.location === "checkout" ? repo : path.join(localWorktreeRoot(repo), project.run)) ||
    fs.realpathSync(cwd) !== cwd ||
    (await runGit(["rev-parse", "--show-toplevel"], cwd)) !== cwd ||
    (await runGit(["symbolic-ref", "HEAD"], cwd)) !== "refs/heads/" + project.branch ||
    (await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd)) !==
      (await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo))
  )
    refuse("Project worktree changed");
  const snapshot = await fingerprint(cwd);
  if (snapshot.head !== (project.commit || project.base) || JSON.stringify(snapshot.commands) !== JSON.stringify(project.commands))
    refuse("Project base or check configuration changed");
  if (project.permission === "read" && snapshot.digest !== project.initial) refuse("Read-only project changed");
  if (project.location === "checkout" && project.finished && !project.commit && snapshot.digest !== project.finishedDigest)
    refuse("Checkout changed after the agent finished. Preserve and review the changes.");
  return snapshot;
}

/** @param {any} project @param {string} repo @param {string} request @param {any} options @param {Set<any>} managers @param {()=>void} running */
async function launch(project, repo, request, options, managers, running) {
  const checkout = project.location === "checkout";
  const root = checkout ? repo : localWorktreeRoot(repo);
  if (!checkout) prepareWorktreeRoot(repo, root);
  const cwd = (project.worktree = checkout ? repo : path.join(root, project.run));
  if (checkout) {
    const info = await checkoutInfo(repo);
    if (info.dirty || info.branch !== project.from || info.head !== project.base) refuse("Checkout changed. Use a separate worktree.");
    await runGit(["switch", "-c", project.branch, project.base], repo);
  } else await runGit(["worktree", "add", "-b", project.branch, cwd, project.base], repo);
  const initial = await fingerprint(cwd);
  project.initial = initial.digest;
  project.commands = initial.commands;
  const bus = new EventBus();
  const result = await runPipeline(request, { bus, repo: cwd, id: project.run, source: "task", offline: true });
  if (!result.ok) refuse("Context preparation failed");
  if ((await verify(project, repo)).digest !== initial.digest) refuse("Project changed during preparation");
  running();
  const manager = (options.manager ?? createAgentManager)({ repo, bus, isolated: true, sessionKey: options.sessionKey });
  managers.add(manager);
  try {
    await new Promise((resolve, reject) => {
      const unsubscribe = bus.subscribe((event) => {
        if (event.id !== project.run || event.stage !== "agent") return;
        const data = event.data;
        if (!["done", "failed", "cancelled"].includes(data.phase)) return;
        unsubscribe();
        project.report = data.result ?? "";
        if (data.phase === "done" && !data.waitingDecision) resolve(true);
        else reject(new Error(data.error || "Agent stopped"));
      });
      manager
        .launch({
          id: project.run,
          workspaceId: project.run,
          savedWorktree: cwd,
          checkoutBranch: checkout,
          baseCommit: project.base,
          source: "task",
          agent: project.agent,
          readOnly: project.permission === "read",
          request:
            request + "\n\nYour project is " + project.name + ". Work only in this task copy. Leave changes uncommitted. No publication or automatic fixes.",
          context: result.events.find((event) => event.stage === "context")?.data,
        })
        .then((/** @type {any} */ result) => {
          if (!result.ok) reject(new Error(result.error));
        }, reject);
    });
  } finally {
    managers.delete(manager);
  }
}

/** @param {{repo:string,dataDir:string,sessionKey?:(agent:string)=>string|undefined,activity?:(ids:string[])=>Promise<any[]>,manager?:typeof createAgentManager}} options */
export function createProjectRuns(options) {
  const { repo, dataDir } = options;
  const managers = new Set();
  /** @type {Map<string,any>} */
  const owned = new Map();
  const jobs = new Set();

  const reservations = path.join(dataDir, "checkout-reservations");
  /** @param {any} task */
  function release(task) {
    for (const p of task.projects)
      if (p.location === "checkout") {
        const file = path.join(reservations, p.id);
        try {
          if (JSON.parse(fs.readFileSync(file, "utf8")).id === task.id) fs.unlinkSync(file);
        } catch {
          /* No owned reservation. */
        }
      }
  }
  let stopping = false;
  /** @param {any} input */
  async function handle(input) {
    const { scope, action } = input;
    const allowed = projectScope(dataDir, repo, scope, action === "list" || action === "detail");
    const folder = path.join(dataDir, "project-tasks", scope);
    if (Object.keys(input).some((key) => !["scope", "action", "taskId", "version", "request", "projects"].includes(key))) refuse("Unexpected task field");
    const projects = [...allowed.values()].map(({ id, name, folder }) => ({ id, name, active: folder === fs.realpathSync(repo) }));
    if (action === "locations")
      return { locations: await Promise.all([...allowed.values()].map(async (p) => ({ id: p.id, path: p.folder, ...(await checkoutInfo(p.folder)) }))) };
    if (action === "list" || action === "detail") {
      const tasks = (fs.existsSync(folder) ? fs.readdirSync(folder) : [])
        .filter((file) => /^[a-f0-9]{32}\.json$/.test(file))
        .filter((file) => action === "list" || file === input.taskId + ".json")
        .map((file) => {
          const task = JSON.parse(fs.readFileSync(path.join(folder, file), "utf8"));
          if (!task.projects.every((/** @type {any} */ p) => allowed.has(p.id))) return null;
          const owner = owned.get(task.id)?.scope === scope;
          if (task.scope !== scope) return null;
          if (
            !owner &&
            (task.homeId === projects.find((p) => p.active)?.id || (Date.now() - fs.statSync(path.join(folder, file)).mtimeMs > 30000 && task.busy))
          ) {
            task.busy = false;
            for (const p of task.projects)
              if (p.state !== "done") {
                p.state = "blocked";
                p.error = "Task owner interrupted. Review the worktrees before restarting.";
              }
          }
          if (action === "detail") return { ...task, owner };
          const summary = task.projects.map((/** @type {any} */ p) => ({
            id: p.id,
            state: p.state,
            name: p.name,
            agent: p.agent,
            permission: p.permission,
            location: p.location,
            branch: p.branch,
            commit: p.commit,
          }));
          return {
            id: task.id,
            started: task.started,
            home: task.home,
            request: task.request.slice(0, 120),
            version: task.version,
            busy: task.busy,
            owner,
            projects: summary,
          };
        })
        .filter(Boolean)
        .sort((a, b) => b.started - a.started);
      if (action === "detail") return { task: tasks[0] ?? refuse("Unknown task") };
      const activity = await options.activity?.([...allowed.values()].map((p) => p.primary));
      return { projects: projects.map((p, i) => ({ ...p, activity: activity?.[i] })), tasks };
    }
    if (stopping) refuse("Server is closing");
    const creating = action === "start";
    let task = owned.get(input.taskId);
    if (creating) {
      if (
        typeof input.request !== "string" ||
        !input.request.trim() ||
        input.request.length > 16000 ||
        !Array.isArray(input.projects) ||
        input.projects.length < 2 ||
        input.projects.length > allowed.size
      )
        refuse("Select at least two workspace projects and describe the task");
      const seen = new Set();
      const selected = input.projects.map((/** @type {any} */ choice) => {
        const member = allowed.get(choice?.id);
        if (
          !member ||
          seen.has(member.primary) ||
          Object.keys(choice).some((key) => !["id", "permission", "agent", "location", "head", "branch"].includes(key)) ||
          !["read", "edit", "commit"].includes(choice.permission) ||
          !["codex", "claude"].includes(choice.agent)
        )
          refuse("Invalid project or permissions");
        const location = choice.location ?? "checkout";
        if (!["checkout", "worktree"].includes(location)) refuse("Invalid task location");
        seen.add(member.primary);
        return {
          id: member.id,
          primary: member.primary,
          location,
          from: choice.branch,
          base: choice.head,
          name: member.name,
          agent: choice.agent,
          permission: choice.permission,
          run: "run_task_" + newId(),
          state: "preparing",
        };
      });
      if (!selected.some((/** @type {any} */ p) => projects.some((item) => item.active && item.id === p.id))) refuse("Include the open project");
      task = {
        id: newId(),
        scope,

        homeId: projects.find((p) => p.active)?.id,
        started: Date.now(),
        request: maskSecrets(input.request),
        home: path.basename(repo),
        projects: selected,
        version: 0,
      };
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      fs.mkdirSync(reservations, { recursive: true, mode: 0o700 });
      try {
        for (const p of selected) {
          const checkout = p.location === "checkout";
          p.branch = "canvas/" + (checkout ? "project_" : "") + p.run;
          if (checkout) {
            try {
              const file = path.join(reservations, p.id);
              if (fs.existsSync(file)) {
                const prior = JSON.parse(fs.readFileSync(file, "utf8"));
                const previous = owned.get(prior.id);
                let abandoned = previous && !previous.busy && !fs.existsSync(path.join(dataDir, "scope-" + previous.scope + ".json"));
                try {
                  process.kill(prior.pid, 0);
                } catch (error) {
                  if (/** @type {NodeJS.ErrnoException} */ (error).code === "ESRCH") abandoned = true;
                }
                if (abandoned && JSON.parse(fs.readFileSync(file, "utf8")).id === prior.id) fs.unlinkSync(file);
              }
              fs.writeFileSync(file, JSON.stringify({ id: task.id, pid: process.pid }), { flag: "wx", mode: 0o600 });
            } catch {
              refuse("Checkout reserved. Choose a separate worktree.");
            }
          }
          const info = await checkoutInfo(allowed.get(p.id).folder);
          if (checkout && (info.dirty || !info.branch || info.branch !== p.from || info.head !== p.base))
            refuse("A clean, unchanged checkout is required. Choose a separate worktree.");
          p.from = info.branch;
          p.base = info.head;
        }
      } catch (error) {
        release(task);
        throw error;
      }
      owned.set(task.id, task);
    } else if (!task || task.scope !== scope || task.busy || task.version !== input.version || !["check", "commit"].includes(action))
      refuse("Refresh this task in its starting project");
    /** @type {any[]} */
    const rows = task.projects;
    const member = (/** @type {any} */ p) => {
      if (stopping) refuse("Server is closing");
      const allowedProject = projectScope(dataDir, repo, scope).get(p.id);
      if (!allowedProject || allowedProject.primary !== p.primary) refuse("Project no longer allowed");
      if (p.location === "checkout" && JSON.parse(fs.readFileSync(path.join(reservations, p.id), "utf8")).id !== task.id) refuse("Checkout reservation lost");
      return allowedProject.folder;
    };
    const save = () => {
      task.updated = Date.now();
      task.version++;
      const file = path.join(folder, task.id + ".json");
      const tmp = file + "." + newId();
      fs.writeFileSync(tmp, JSON.stringify(task), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, file);
    };
    const check = action === "check";
    if (check && rows.every((p) => p.state === "done")) refuse("Project checks are complete");
    if (check && rows.some((p) => !p.finished || p.commit)) refuse("Every agent must finish before checks");
    if (action === "commit" && (!rows.some((p) => p.permission === "commit") || rows.some((p) => p.state !== "passed" || !p.checked)))
      refuse("All projects must pass checks");
    for (const p of rows) if (!allowed.has(p.id)) refuse("Project no longer allowed");
    task.busy = true;
    if (check) for (const p of rows) p.state = "checking";
    try {
      save();
    } catch (error) {
      task.busy = false;
      if (creating) {
        owned.delete(task.id);
        release(task);
      }
      throw error;
    }
    const work = async () => {
      const heartbeat = setInterval(() => {
        try {
          fs.utimesSync(path.join(folder, task.id + ".json"), new Date(), new Date());
        } catch {
          clearInterval(heartbeat);
        }
      }, 5000);
      try {
        if (creating || check) {
          const outcomes = await Promise.allSettled(
            rows.map(async (p) => {
              try {
                p.error = null;
                p.checked = null;
                if (creating) {
                  await launch(p, member(p), input.request, options, managers, () => {
                    member(p);
                    p.state = "running";
                    save();
                  });
                  p.finishedDigest = (await verify(p, member(p))).digest;
                  p.finished = true;
                  p.state = "review";
                } else {
                  p.state = "checking";
                  p.results = [];
                  save();
                  const before = await verify(p, member(p));
                  if (!before.commands.length) refuse("No required checks configured");
                  const tree = await proposedTree(p.worktree);
                  for (const command of before.commands) {
                    const result = await runCheck(p.worktree, command);
                    p.results.push(result);
                    if (!result.passed) refuse(command.join(" ") + " " + result.status);
                  }
                  if ((await verify(p, member(p))).digest !== before.digest || (await proposedTree(p.worktree)) !== tree)
                    refuse("Snapshot changed during checks");
                  p.changes = await runGit(["diff", "--stat", before.head, tree], p.worktree);
                  p.checked = { digest: before.digest, tree, head: before.head };
                  p.state = rows.some((row) => row.permission === "commit") ? "passed" : "done";
                }
              } catch (error) {
                p.state = "blocked";
                p.error = reason(error);
              }
              save();
            }),
          );
          if (outcomes.some((outcome) => outcome.status === "rejected")) refuse("Could not record every project result");
        } else {
          let current = rows[0];
          try {
            const targets = rows.filter((p) => p.permission === "commit");
            for (const target of targets) {
              for (const p of rows) {
                current = p;
                const snapshot = await verify(p, member(p));
                if (
                  p.commit ? snapshot.digest !== p.committedDigest : snapshot.digest !== p.checked.digest || (await proposedTree(p.worktree)) !== p.checked.tree
                )
                  refuse("Stale checks. Review and check again.");
                if (!p.commit && p.permission === "commit" && !p.changes) refuse("No changes to commit");
              }
              current = target;
              const cwd = target.worktree;
              target.state = "committing";
              save();
              if ((await verify(target, member(target))).digest !== target.checked.digest) refuse("Stale project checks");
              await runGit(["add", "-A", "--", "."], cwd);
              if (
                (await runGit(["write-tree"], cwd)) !== target.checked.tree ||
                (await runGit(["rev-parse", "HEAD"], cwd)) !== target.base ||
                (await runGit(["symbolic-ref", "HEAD"], cwd)) !== "refs/heads/" + target.branch
              )
                refuse("Staged snapshot differs from checks");
              await runGit(["commit", "-m", "Apply reviewed workspace task " + task.id.slice(0, 12)], cwd);
              target.commit = await runGit(["rev-parse", "HEAD"], cwd);
              save();
              if ((await runGit(["rev-parse", "HEAD^{tree}"], cwd)) !== target.checked.tree || (await runGit(["rev-parse", "HEAD^"], cwd)) !== target.base)
                refuse("Git hooks changed the checked commit");
              target.committedDigest = (await verify(target, member(target))).digest;
              if (await runGit(["status", "--porcelain"], cwd)) refuse("Worktree changed during commit");
              target.state = "done";
              save();
            }
            for (const p of rows) {
              current = p;
              if ((await verify(p, member(p))).digest !== (p.commit ? p.committedDigest : p.checked.digest)) refuse("Snapshot changed during commit");
            }
            for (const p of rows) p.state = "done";
          } catch (error) {
            current.state = "blocked";
            current.error = reason(error);
            for (const p of rows)
              if (!p.commit && p.state !== "blocked") {
                p.state = "blocked";
                p.error = "Commit stopped. Review all projects.";
              }
          }
        }
      } finally {
        clearInterval(heartbeat);
        if (rows.every((p) => p.state === "done") || rows.some((p) => !p.finished || p.commit)) release(task);
        task.busy = false;
        save();
      }
    };
    const job = work()
      .catch((error) => {
        task.busy = false;
        for (const p of rows)
          if (!p.commit) {
            p.state = "blocked";
            p.error = reason(error);
          }
        try {
          save();
        } catch {
          /* A missing heartbeat marks an interrupted operation. */
        }
      })
      .finally(() => jobs.delete(job));
    jobs.add(job);
    return { taskId: task.id };
  }
  return {
    handle,
    async close() {
      stopping = true;
      for (const manager of managers) manager.stopAll();
      await Promise.allSettled([...jobs]);
      for (const task of owned.values()) release(task);
    },
  };
}
