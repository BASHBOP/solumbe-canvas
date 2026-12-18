// Build a disposable workspace for review tests and browser captures.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createTaskStore } from "../../src/tasks/store.js";
import { fingerprint } from "../../src/tasks/fingerprint.js";
import { createCanvasServer } from "../../src/server/index.js";
import { createAgentManager } from "../../src/agents.js";
import { EventBus } from "../../src/bus.js";

export const report =
  "Vendor cards and profiles now show uncropped photos. Selecting a photo opens the fullscreen gallery.\n\nValidation — The agent’s Jest suite passed. The sandbox blocked the browser test server, so the live layout remains unverified.\n\nRelease dependency — The gallery API needs to preserve object uploads in vendor responses.";
export async function galleryWorkspace() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "solumbe-gallery-"));
  const repo = path.join(directory, "gallery-web");
  const api = path.join(directory, "gallery-api");
  const worktreeRoot = path.join(directory, "worktrees");
  const runId = "run_fixture_gallery";
  const tree = path.join(worktreeRoot, runId);
  const dataDir = path.join(directory, "data");
  for (const cwd of [repo, api]) {
    await fs.mkdir(cwd);
    execFileSync("git", ["init", "-q", cwd]);
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture", "--allow-empty"], { cwd });
  }
  const origin = path.join(directory, "origin.git");
  execFileSync("git", ["clone", "--bare", "-q", repo, origin]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", origin]);
  execFileSync("git", ["worktree", "add", "-q", "--detach", tree], { cwd: repo });
  await fs.writeFile(path.join(tree, "gallery.css"), ".vendor-photo { object-fit: contain; }\n");
  const digest = (await fingerprint(tree)).digest;
  const web = await createTaskStore({ repo, dataDir });
  const peer = await createTaskStore({ repo: api, dataDir });
  const { task } = await web.call("createTask", {
    title: "Show the full vendor gallery",
    request: "Show vendor uploads without cropping.",
    mutationId: "gallery",
  });
  const { task: child } = await peer.call("createTask", {
    request: `From gallery-web task ${task.id}\n\nPreserve mixed gallery uploads in the vendor response.`,
    title: "Preserve mixed gallery uploads",
    mutationId: "handoff-" + runId,
  });
  const filename = web.filename;
  await Promise.all([web.close(), peer.close()]);
  const db = new DatabaseSync(filename);
  const json = JSON.stringify;
  const now = new Date().toISOString();
  const command = ["npm", "test"];
  const commands = [command];
  db.prepare("UPDATE tasks SET state=?,criteria=? WHERE id=?").run("review", json(["Keep gallery display order"]), child.id);
  db.prepare("UPDATE tasks SET state=?,criteria=? WHERE id=?").run("done", json(["Show portrait and landscape uploads in full"]), task.id);
  db.prepare("INSERT INTO runs (id,task_id,attempt,purpose,status,owner,input,outcome,created_at) VALUES (?,?,1,'execution','succeeded','fixture',?,?,?)").run(
    runId,
    task.id,
    json({ agent: "codex", context: { commands } }),
    json({ workspaceId: runId, worktree: tree, result: `Started gallery-api task ${child.id}.\n\n${report}` }),
    now,
  );
  db.prepare("INSERT INTO checks VALUES (?,?,?,?,?,?,?,?)").run(
    "fixture-check",
    task.id,
    runId,
    "project",
    "passed",
    digest,
    json({ revision: 1, commands, results: [{ command, passed: true, exitCode: 0 }] }),
    now,
  );
  const save = db.prepare("INSERT INTO events (id,repository_id,task_id,run_id,type,schema_version,created_at,payload) VALUES (?,?,?,?,?,1,?,?)");
  const url = "https://github.com/example/gallery-fixture/pull/1";
  for (const [type, payload] of [
    ["draft-pr-opened", { url, number: 1 }],
    ["merged-pr-usage", { pr: { url, mergedAt: now } }],
    ["stage", { id: runId, stage: "agent", data: { phase: "done" }, ts: now }],
  ]) {
    save.run(type, task.repositoryId, task.id, runId, type, now, json(payload));
  }
  const agentManager = createAgentManager({ repo, bus: new EventBus(), worktreeRoot });
  const server = createCanvasServer({ repo, dataDir, agentManager, offline: true });
  const address = await server.listen({ port: 0 });
  return {
    url: address.url,
    taskId: task.id,
    childId: child.id,
    db,
    tree,
    async close() {
      await server.close();
      db.close();
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}
