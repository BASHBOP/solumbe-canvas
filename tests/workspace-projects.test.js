import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { agentArgs } from "../src/agents.js";
import { workspaceSiblings } from "../src/workspace-projects.js";

test("an agent may read the other projects of its workspace, and not change them", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "canvas-workspace-")));
  try {
    for (const name of ["web", "api", "elsewhere"]) await fs.mkdir(path.join(root, name));
    const file = path.join(root, "shop.solumbe-workspace");
    await fs.writeFile(file, JSON.stringify({ repositories: ["web", "api", "gone"] }));
    const state = { last_workspace: file, projects: { repositories: [path.join(root, "elsewhere")] } };
    await fs.writeFile(path.join(root, "state.json"), JSON.stringify(state));
    const api = path.join(root, "api");
    assert.deepEqual(workspaceSiblings(path.join(root, "web"), root), [api]);
    assert.deepEqual(workspaceSiblings(root, root), [], "a repository outside the workspace gets nothing");

    const args = agentArgs("claude", { prompt: "p", model: null, cwd: "/w", siblings: [api] });
    assert.equal(args[args.indexOf("--add-dir") + 1], api);
    assert.ok(args.includes(`Edit(/${api}/**)`) && args.includes(`Write(/${api}/**)`));
    assert.ok(args.includes(`Bash(git -C ${api} log:*)`));
    assert.ok(!agentArgs("claude", { prompt: "p", model: null, cwd: "/w" }).includes("--add-dir"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
