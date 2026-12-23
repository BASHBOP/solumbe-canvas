import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ALLOWED_CHECKS,
  agentArgs,
  autoLaunchDecision,
  cursorFlavor,
  claudeSession,
  buildAgentPrompt,
  createAgentManager,
  imagesIn,
  linkDependencies,
  parseClaudeLine,
  parseCodexLine,
  parseCopilotLine,
  parseCursorLine,
  pickAgent,
  resolveAgentBin,
  solumbeMcpConfig,
  transcriptExcerpt,
} from "../src/agents.js";
import { EventBus } from "../src/bus.js";
import { runGit } from "../src/git.js";
import { invalidReason } from "../src/schema.js";

const ctx = (/** @type {any} */ summary) => ({ summary: { candidates: 2, riskPaths: [], ...summary } });

test("autoLaunchDecision: only edit requests with ranked files launch; replies, questions and chat do not", () => {
  const decide = (/** @type {string} */ request, action = "fix", candidates = 2) =>
    autoLaunchDecision({ request, intent: { action }, context: ctx({ candidates }) });
  assert.deepEqual(decide("fix the session cookie in auth middleware").launch, true);
  assert.match(decide("fix the session cookie in auth middleware").reason, /fix request, 2 candidate files/);
  assert.equal(decide("Yes, fix formatting").launch, false, "a short reply");
  assert.match(decide("Yes, fix formatting").reason, /reply/);
  assert.equal(decide("can you fix the session cookie bug").launch, false, "a question by its first word");
  assert.equal(decide("the session cookie fix is broken again?").launch, false, "a question by its mark");
  assert.equal(decide("explain the session cookie middleware please", "explain").launch, false, "not an edit");
  assert.match(decide("maybe we need a switch here", "change").reason, /no action verb/);
  assert.equal(decide("fix the session cookie in auth middleware", "fix", 0).launch, false, "no files ranked");
  assert.equal(decide("migrate the session store to redis now", "migrate", 7).launch, true);
});

test("pickAgent: small contained fixes go to Codex, broad or risky work to Claude Code", () => {
  assert.equal(pickAgent({ intent: { action: "fix" }, context: ctx({}), routing: { tier: "cheap" } }).agent, "codex");
  assert.equal(pickAgent({ intent: { action: "fix" }, context: ctx({}), routing: { tier: "premium" } }).rule, "premium");
  assert.equal(pickAgent({ intent: { action: "fix" }, context: ctx({ riskPaths: ["auth"] }), routing: { tier: "mid" } }).rule, "risk");
  assert.equal(pickAgent({ intent: { action: "add" }, context: ctx({ candidates: 9 }), routing: { tier: "mid" } }).rule, "broad");
  assert.equal(pickAgent({ intent: { action: "migrate" }, context: ctx({}), routing: { tier: "cheap" } }).agent, "claude");
  const fallback = pickAgent({ intent: { action: "explain" }, context: ctx({}), routing: { tier: "mid" } });
  assert.equal(fallback.rule, "default");
  assert.equal(fallback.agent, "claude");
  assert.equal(fallback.alternative, "codex");
});

test("pickAgent: Claude's model follows the tier; Codex keeps its own default", () => {
  assert.equal(pickAgent({ intent: { action: "migrate" }, context: ctx({}), routing: { tier: "cheap" } }).model, "haiku");
  assert.equal(pickAgent({ intent: { action: "fix" }, context: ctx({}), routing: { tier: "premium" } }).model, "opus");
  assert.equal(pickAgent({ intent: { action: "fix" }, context: ctx({}), routing: { tier: "cheap" } }).model, null);
});

test("agentArgs: Claude skips user settings (the hooks that re-pin the canvas) and never bypasses permissions", () => {
  const args = agentArgs("claude", { prompt: "p", model: "sonnet", cwd: "/w" });
  assert.deepEqual(args.slice(args.indexOf("--setting-sources"), args.indexOf("--setting-sources") + 2), ["--setting-sources", "project,local"]);
  assert.ok(args.includes("acceptEdits"));
  assert.ok(!args.some((arg) => arg.includes("dangerously") || arg === "bypassPermissions"));
  assert.deepEqual(args.slice(-2), ["--model", "sonnet"]);

  const codex = agentArgs("codex", { prompt: "p", model: null, cwd: "/w" });
  assert.deepEqual(codex, ["exec", "--json", "-c", 'approval_policy="never"', "--sandbox", "workspace-write", "-C", "/w", "p"]);
  const readOnly = agentArgs("codex", { prompt: "p", model: null, cwd: "/w", readOnly: true });
  assert.equal(readOnly[readOnly.indexOf("--sandbox") + 1], "read-only");
  assert.ok(readOnly.includes('approval_policy="never"'));
});

test("Codex reports explicit policy refusals as blocked without hiding product failures", () => {
  const command = (output, exitCode = 1, field = "aggregated_output") =>
    parseCodexLine({
      type: "item.completed",
      item: { id: "check", type: "command_execution", command: "npm test", exit_code: exitCode, [field]: output },
    })[0];
  for (const field of ["aggregated_output", "aggregatedOutput"]) {
    assert.equal(command("command rejected by sandbox", 1, field).status, "blocked");
    assert.equal(command("SandboxDenied", 1, field).status, "blocked");
    assert.equal(command("approval required but unavailable", 1, field).status, "blocked");
  }
  assert.equal(command("AssertionError: expected 2, got 1").status, "error");
  assert.equal(command("AssertionError: expected SandboxDenied").status, "error");
  assert.equal(command("EPERM: operation not permitted").status, "error", "an OS error alone does not establish a sandbox refusal");
  assert.equal(command("SandboxDenied regression test passed", 0).status, "ok");
});

test("buildAgentPrompt sends paths and the branch, never file contents", () => {
  const prompt = buildAgentPrompt({ request: "fix it", context: { topFiles: [{ path: "src/a.js" }], riskPaths: ["auth"] }, branch: "canvas/run_x" });
  assert.match(prompt, /^fix it/);
  assert.match(prompt, /- src\/a\.js/);
  assert.match(prompt, /Risk flags: auth/);
  assert.match(prompt, /canvas\/run_x/);
  assert.match(prompt, /Do not commit, push/);
  assert.match(prompt, /Pull request handoff/);
  assert.match(prompt, /lint, type checks, and tests/);
  assert.match(prompt, /evidence\/before\/<screen>\.png/, "the before screenshot is asked for before the first edit");
  assert.doesNotMatch(buildAgentPrompt({ request: "explain it", readOnly: true, branch: "canvas/run_x" }), /evidence\/before/);
});

test("agentArgs: Claude gets solumbe back through --mcp-config, allowed, and the format and quality checks", () => {
  const config = JSON.stringify({ mcpServers: { solumbe: { command: "node", args: ["cli.js", "mcp"] } } });
  const args = agentArgs("claude", { prompt: "p", model: null, cwd: "/w", mcpConfig: config });
  assert.deepEqual(args.slice(args.indexOf("--mcp-config"), args.indexOf("--mcp-config") + 2), ["--mcp-config", config]);
  assert.ok(args.includes("mcp__solumbe"));
  assert.ok(args.includes("Bash(npm run format:*)"));
  assert.ok(args.includes("Bash(npm run quality:*)"));
  assert.ok(!args.some((arg) => arg.startsWith("Bash(npm install") || arg.startsWith("Bash(npx")), "installs stay out of reach");

  const without = agentArgs("claude", { prompt: "p", model: null, cwd: "/w" });
  assert.ok(!without.includes("--mcp-config"));
  assert.ok(!without.includes("mcp__solumbe"));
});

test("buildAgentPrompt carries the earlier requests and says to stop rather than guess", () => {
  const prompt = buildAgentPrompt({
    request: "Yes, fix formatting",
    context: { topFiles: [] },
    branch: "canvas/run_y",
    earlier: ["format for whatsapp", "this report must be\nwell formatted"],
  });
  assert.match(prompt, /solumbe ranked no files/);
  assert.match(prompt, /oldest first[\s\S]*- format for whatsapp\n- this report must be well formatted/);
  assert.match(prompt, /do not guess/);
  assert.doesNotMatch(buildAgentPrompt({ request: "x", branch: "b" }), /just before this one/);
});

test("solumbeMcpConfig prefers the installed solumbe, falls back to the bundled one, else null", () => {
  const installed = JSON.parse(
    /** @type {string} */ (
      solumbeMcpConfig({
        env: { PATH: "/a:/b" },
        exists: (file) => file === "/b/solumbe",
        realpath: () => "/lib/solumbe/src/cli.js",
        fallback: "/bundled/cli.js",
      })
    ),
  );
  assert.deepEqual(installed.mcpServers.solumbe.args, ["/lib/solumbe/src/cli.js", "mcp"]);
  assert.equal(installed.mcpServers.solumbe.command, process.execPath);

  const bundled = JSON.parse(
    /** @type {string} */ (solumbeMcpConfig({ env: { PATH: "" }, exists: (file) => file === "/bundled/cli.js", fallback: "/bundled/cli.js" })),
  );
  assert.deepEqual(bundled.mcpServers.solumbe.args, ["/bundled/cli.js", "mcp"]);

  assert.equal(solumbeMcpConfig({ env: { PATH: "" }, exists: () => false, fallback: "/bundled/cli.js" }), null);
  assert.equal(solumbeMcpConfig({ env: { SOLUMBE_MCP_BIN: "/missing" }, exists: () => false, fallback: null }), null);
});

test("linkDependencies links each installed package into a real node_modules directory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-deps-"));
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "wt");
  fs.mkdirSync(path.join(repo, "node_modules", ".bin"), { recursive: true });
  fs.mkdirSync(path.join(repo, "node_modules", "prettier"));
  fs.mkdirSync(worktree);
  try {
    assert.equal(linkDependencies(repo, worktree), 2);
    assert.ok(fs.lstatSync(path.join(worktree, "node_modules")).isDirectory(), "a directory, so a node_modules/ ignore rule still matches");
    assert.equal(fs.realpathSync(path.join(worktree, "node_modules", "prettier")), fs.realpathSync(path.join(repo, "node_modules", "prettier")));
    assert.equal(linkDependencies(repo, worktree), 0, "an existing node_modules is left alone");
    assert.equal(linkDependencies(path.join(root, "none"), path.join(root, "other")), 0, "nothing installed, nothing linked");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parseClaudeLine: init, tool use and its result, text, and the final usage", () => {
  assert.equal(parseClaudeLine({ type: "system", subtype: "init", model: "claude-sonnet-5" })[0].model, "claude-sonnet-5");
  const steps = parseClaudeLine(
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Looking at the cookie." },
          { type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/w/src/a.js" } },
          { type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } },
        ],
      },
    },
    "/w",
  );
  assert.deepEqual(
    steps.map((step) => step.label),
    ["Looking at the cookie.", "Edit src/a.js", "$ npm test"],
  );
  assert.deepEqual(steps[1].files, ["src/a.js"]);
  assert.equal(steps[1].status, "running");

  const results = parseClaudeLine({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "denied" }] } });
  assert.deepEqual(results[0], { type: "tool", stepId: "t2", status: "error", label: "denied" });

  const final = parseClaudeLine({
    type: "result",
    subtype: "success",
    result: "Done.",
    usage: { input_tokens: 10, cache_creation_input_tokens: 4, cache_read_input_tokens: 20, output_tokens: 5 },
    total_cost_usd: 0.02,
  })[0];
  assert.equal(final.type, "final");
  assert.equal(final.tokens, 39);
  assert.deepEqual(final.usage, { inputTokens: 34, outputTokens: 5 });
  assert.equal(final.reportedCostUsd, 0.02);
  assert.equal(final.status, "ok");
  assert.equal(parseClaudeLine({ type: "result", subtype: "error_max_turns", usage: {} })[0].status, "error");
});

test("parseCodexLine reads both event shapes and ignores what it does not know", () => {
  const started = parseCodexLine({ type: "item.started", item: { id: "i1", type: "command_execution", command: "npm test" } })[0];
  assert.deepEqual(started, { type: "command", stepId: "i1", status: "running", label: "$ npm test" });
  const failed = parseCodexLine({ type: "item.completed", item: { id: "i1", type: "command_execution", command: "npm test", exit_code: 1 } })[0];
  assert.equal(failed.status, "error");
  assert.deepEqual(parseCodexLine({ type: "item.completed", item: { id: "f", type: "file_change", changes: [{ path: "a.js" }] } })[0].files, ["a.js"]);
  assert.equal(parseCodexLine({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3 } })[0].tokens, 10);
  assert.equal(parseCodexLine({ type: "turn.failed", error: { message: "boom" } })[0].status, "error");

  assert.equal(parseCodexLine({ id: "0", msg: { type: "exec_command_begin", call_id: "c", command: ["ls", "-la"] } })[0].label, "$ ls -la");
  assert.equal(parseCodexLine({ id: "0", msg: { type: "exec_command_end", call_id: "c", exit_code: 0 } })[0].status, "ok");
  assert.deepEqual(parseCodexLine({ id: "0", msg: { type: "patch_apply_begin", call_id: "p", changes: { "b.js": {} } } })[0].files, ["b.js"]);

  assert.deepEqual(parseCodexLine({ type: "something.new" }), []);
  assert.deepEqual(parseCodexLine(null), []);
});

test("resolveAgentBin honours an override and refuses one that does not exist", () => {
  assert.equal(resolveAgentBin("codex", { env: { SOLUMBE_CODEX_BIN: "/x/codex" }, exists: (file) => file === "/x/codex" }), "/x/codex");
  assert.equal(resolveAgentBin("codex", { env: { SOLUMBE_CODEX_BIN: "/missing" }, exists: () => false }), null);
  assert.equal(resolveAgentBin("claude", { env: { PATH: "/opt/bin" }, exists: (file) => file === "/opt/bin/claude" }), "/opt/bin/claude");
});

/** A child process that prints the given lines, then exits, unless killed first. */
function fakeChild(/** @type {string[]} */ lines, { code = 0, hold = false } = {}) {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  // Claude Code and live Codex are given their prompt on stdin, and it stays open until the run should end.
  child.stdin = new PassThrough();
  child.stdin.resume();
  child.kill = (/** @type {string} */ signal) => {
    child.stdout.end();
    setImmediate(() => child.emit("close", null, signal));
  };
  setImmediate(() => {
    for (const line of lines) child.stdout.write(`${line}\n`);
    if (!hold) {
      child.stdout.end();
      child.stdout.on("end", () => setImmediate(() => child.emit("close", code, null)));
      child.stdout.resume();
    }
  });
  return child;
}

/** @param {EventBus} bus @param {(events: any[]) => boolean} predicate */
function waitFor(bus, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out; saw ${JSON.stringify(bus.recent.map((e) => e.data?.phase))}`)), timeoutMs);
    const check = () => {
      if (predicate(bus.recent)) {
        clearTimeout(timer);
        unsubscribe();
        resolve(bus.recent);
      }
    };
    const unsubscribe = bus.subscribe(check);
    check();
  });
}

const managerWith = (/** @type {any} */ overrides) => {
  const bus = new EventBus({ buffer: 1000 });
  /** @type {string[][]} */
  const gitCalls = [];
  /** @type {any[]} */
  const spawned = [];
  const manager = createAgentManager({
    bus,
    env: {},
    repo: "/repo",
    worktreeRoot: "/tmp/solumbe-canvas-test-worktrees",
    resolveBin: (agent) => `/bin/${agent}`,
    mcpConfig: () => '{"mcpServers":{}}',
    linkDeps: () => 7,
    git: async (args) => {
      gitCalls.push(args);
      if (args[0] === "status") return " M src/a.js\0?? src/b.js";
      if (args[0] === "rev-parse") return "abc1234";
      return "";
    },
    spawnImpl: /** @type {any} */ (
      (/** @type {string} */ bin, /** @type {string[]} */ args, /** @type {any} */ opts) => {
        spawned.push({ bin, args, opts });
        return overrides.child();
      }
    ),
    ...overrides.options,
  });
  return { bus, manager, gitCalls, spawned };
};

test("default exec fixtures ignore inherited desktop environment variables", () => {
  const keys = ["SOLUMBE_CANVAS_APP", "SOLUMBE_CANVAS_PORT", "SOLUMBE_CODEX_LIVE"];
  const previous = keys.map((key) => process.env[key]);
  try {
    process.env.SOLUMBE_CANVAS_APP = "1";
    process.env.SOLUMBE_CANVAS_PORT = "53441";
    delete process.env.SOLUMBE_CODEX_LIVE;
    const { manager } = managerWith({ child: () => fakeChild([]) });
    assert.equal(manager.status().liveInput.codex, false);
  } finally {
    for (const [index, key] of keys.entries()) {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    }
  }
});

test("a normal desktop Codex launch advertises live patches without a pilot flag", async () => {
  const child = fakeChild([]);
  child.stdin = new PassThrough();
  const { manager, bus, spawned } = managerWith({ child: () => child, options: { env: { SOLUMBE_CANVAS_APP: "1" } } });
  const result = await manager.launch({ id: "run_desktop", request: "Trim the label", agent: "codex" });
  assert.ok(result.ok);
  assert.match(spawned[0].args[0], /codex-live\.js$/);
  const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "done"));
  assert.ok(events.some((event) => event.data?.livePatchEvents === true));
});

test("session credentials follow the selected agent and stay out of arguments and events", async () => {
  for (const agent of /** @type {const} */ (["claude", "codex"])) {
    const { manager, bus, spawned } = managerWith({
      child: () => fakeChild([]),
      options: { env: {}, sessionKey: (/** @type {string} */ name) => "fixture-" + name },
    });
    const run = await manager.launch({ id: "run_provider_" + agent, request: "Inspect files", agent });
    assert.ok(run.ok);
    const { args, opts } = spawned[0];
    assert.equal(opts.env.ANTHROPIC_API_KEY, agent === "claude" ? "fixture-claude" : undefined);
    assert.equal(opts.env.SOLUMBE_OPENAI_API_KEY, agent === "codex" ? "fixture-codex" : undefined);
    assert.equal(args.join(" ").includes("fixture-"), false);
    const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "done"));
    assert.equal(JSON.stringify(events).includes("fixture-"), false);
  }
});

test("a later task attempt preserves earlier worktree edits across agent manager restart", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-continue-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  try {
    await runGit(["init", "-q"], repo);
    await runGit(["-c", "user.email=canvas@example.invalid", "-c", "user.name=Canvas Test", "commit", "--allow-empty", "-qm", "base"], repo);
    const manager = () => managerWith({ child: () => fakeChild([]), options: { repo, git: runGit, worktreeRoot: path.join(root, "trees") } });
    const first = manager();
    const id = "run_task_" + "a".repeat(32);
    const launch = await first.manager.launch({ id, request: "First edit", agent: "codex" });
    assert.ok(launch.ok);
    await waitFor(first.bus, (events) => events.some((e) => e.data.phase === "done"));
    fs.writeFileSync(path.join(launch.worktree, "note.txt"), "previous edit");
    const later = managerWith({ child: () => fakeChild([]), options: { repo, git: runGit, worktreeRoot: undefined } });
    assert.deepEqual(later.manager.worktrees(), [id]);
    assert.equal(fs.realpathSync(later.manager.worktree(id)), fs.realpathSync(launch.worktree));
    const next = await later.manager.launch({
      id: "run_task_" + "b".repeat(32),
      workspaceId: id,
      savedWorktree: launch.worktree,
      request: "Continue",
      agent: "codex",
    });
    assert.ok(next.ok);
    assert.equal(next.worktree, launch.worktree);
    assert.equal(fs.readFileSync(path.join(later.spawned[0].opts.cwd, "note.txt"), "utf8"), "previous edit");
    await waitFor(later.bus, (events) => events.some((e) => e.data.phase === "done"));

    const fromLinked = managerWith({ child: () => fakeChild([]), options: { repo: launch.worktree, git: runGit, worktreeRoot: undefined } });
    const newId = "run_task_" + "c".repeat(32);
    const fresh = await fromLinked.manager.launch({ id: newId, request: "New task", agent: "codex" });
    assert.ok(fresh.ok);
    assert.equal(fs.realpathSync(fresh.worktree), path.join(fs.realpathSync(repo), ".solumbe", "worktrees", newId));
    await waitFor(fromLinked.bus, (events) => events.some((e) => e.data.phase === "done"));
    assert.equal(await runGit(["status", "--porcelain"], repo), "");
    assert.ok(!(await runGit(["ls-files", "--others", "--exclude-standard"], repo)).includes(".solumbe/worktrees"));
    assert.equal(later.manager.worktree(id, path.join(root, "missing")), null);
    const otherRepo = path.join(root, "other", "repo");
    fs.mkdirSync(otherRepo, { recursive: true });
    await runGit(["init", "-q"], otherRepo);
    const other = createAgentManager({ repo: otherRepo, bus: new EventBus() });
    assert.equal(other.worktree(id, launch.worktree), null);
    assert.deepEqual(other.worktrees(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a launch publishes preparing, running, each step, then done, all as valid agent records", async () => {
  const lines = [
    JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-5" }),
    "not json, ignored",
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/a.js" } }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } }),
    JSON.stringify({ type: "result", subtype: "success", result: "Changed a.js", usage: { input_tokens: 100, output_tokens: 20 }, total_cost_usd: 0.01 }),
  ];
  const { bus, manager, gitCalls, spawned } = managerWith({ child: () => fakeChild(lines) });
  const outcome = await manager.launch({
    id: "run_test_1",
    request: "fix the cookie",
    agent: "claude",
    picked: "codex",
    context: { tier: "mid", topFiles: [] },
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.branch, "canvas/run_test_1");
  assert.deepEqual(gitCalls[0], ["worktree", "add", "-b", "canvas/run_test_1", "/tmp/solumbe-canvas-test-worktrees/run_test_1", "HEAD"]);
  assert.equal(spawned[0].bin, "/bin/claude");
  assert.equal(spawned[0].opts.cwd, "/tmp/solumbe-canvas-test-worktrees/run_test_1");
  assert.equal(spawned[0].opts.env.SOLUMBE_CANVAS_CHILD, "1");
  assert.ok(spawned[0].args.includes("--mcp-config"), "a Claude child gets solumbe back");

  const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "done"));
  for (const event of events) assert.equal(invalidReason(event), null, JSON.stringify(event));
  assert.deepEqual(
    events.map((event) => event.data.phase),
    ["preparing", "running", "step", "step", "step", "done"],
  );
  const running = events.find((event) => event.data.phase === "running");
  assert.equal(running.data.dependenciesLinked, 7);
  assert.equal(running.data.solumbeMcp, true);
  const done = events.at(-1);
  assert.equal(done.stage, "agent");
  assert.equal(done.tokens, 120, "tokens are what the agent reported");
  assert.equal(done.costUsd, null, "the CLI's estimate is never presented as a billed cost");
  assert.equal(done.data.reportedCostUsd, 0.01);
  assert.equal(done.data.picked, "codex");
  assert.equal(done.data.agent, "claude");
  assert.deepEqual(done.data.filesChanged, ["src/a.js", "src/b.js"]);
  assert.equal(done.data.reportedModel, "claude-sonnet-5");

  const again = await manager.launch({ id: "run_test_1", request: "x", agent: "claude" });
  assert.equal(again.status, 409, "one agent per run");
});

test("cancel stops a running agent and the run ends as cancelled, not failed", async () => {
  const { bus, manager } = managerWith({ child: () => fakeChild([JSON.stringify({ type: "thread.started" })], { hold: true }) });
  await manager.launch({ id: "run_test_2", request: "fix", agent: "codex" });
  await waitFor(bus, (all) => all.some((event) => event.data?.phase === "step"));
  assert.equal(manager.status().running, 1);
  assert.equal(manager.cancel("run_test_2").ok, true);
  const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "cancelled"));
  assert.equal(events.at(-1).status, "skipped");
  assert.equal(manager.status().running, 0);
  assert.equal(manager.cancel("run_test_2").status, 404);
});

test("Codex completion resolves stream diagnostics but preserves terminal and process failures", async () => {
  const diagnostic = { type: "error", message: "experimental feature enabled" };
  const completed = { type: "turn.completed" };
  const failed = { type: "turn.failed", error: { message: "quota exceeded" } };
  for (const [lines, code, expectedError] of /** @type {[object[], number, string|null][]} */ ([
    [[diagnostic, completed], 0, null],
    [[{ type: "item.completed", item: { type: "error", message: diagnostic.message } }, completed], 0, null],
    [[diagnostic], 0, diagnostic.message],
    [[diagnostic, failed, completed], 0, failed.error.message],
    [[diagnostic, completed], 1, "exited with 1"],
  ])) {
    const { bus, manager } = managerWith({
      child: () =>
        fakeChild(
          lines.map((line) => JSON.stringify(line)),
          { code },
        ),
    });
    await manager.launch({ id: "run_diagnostic", request: "fix", agent: "codex" });
    const events = await waitFor(bus, (all) => all.some((event) => ["done", "failed"].includes(event.data.phase)));
    assert.equal(events.at(-1).data.phase, expectedError ? "failed" : "done");
    if (expectedError) assert.equal(events.at(-1).data.error, expectedError);
    assert.ok(events.some((event) => event.data.step?.label === diagnostic.message));
  }
});

test("a non-zero exit is published as failed with the reason", async () => {
  const { bus, manager } = managerWith({ child: () => fakeChild([JSON.stringify({ type: "turn.failed", error: { message: "quota" } })], { code: 1 }) });
  await manager.launch({ id: "run_test_3", request: "fix", agent: "codex" });
  const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "failed"));
  assert.equal(events.at(-1).status, "error");
  assert.match(events.at(-1).data.error, /quota/);
});

test("a Codex turn that completes and exits cleanly can recover from a warning event", async () => {
  const lines = [
    JSON.stringify({ type: "error", message: "Under-development features enabled: chronicle" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Review complete." } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
  ];
  const { bus, manager } = managerWith({ child: () => fakeChild(lines) });
  await manager.launch({ id: "run_warning", request: "review", agent: "codex" });
  const events = await waitFor(bus, (all) => all.some((event) => ["done", "failed"].includes(event.data?.phase)));
  assert.equal(events.at(-1).data.phase, "done");
  assert.equal(events.at(-1).data.result, "Review complete.");
});

test("Claude and Codex receive image content through their respective launch inputs", async () => {
  const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+xN1sAAAAASUVORK5CYII=";
  const images = [{ type: /** @type {const} */ ("image/png"), data }];
  const claudeChild = fakeChild([]);
  claudeChild.stdin = new PassThrough();
  const claudeInput = new Promise((resolve) => claudeChild.stdin.once("data", (/** @type {Buffer} */ bytes) => resolve(JSON.parse(String(bytes)))));
  const claude = managerWith({ child: () => claudeChild });
  await claude.manager.launch({ id: "run_claude_image", request: "Inspect screenshot", agent: "claude", images });
  assert.ok(claude.spawned[0].args.includes("stream-json"));
  const message = /** @type {any} */ (await claudeInput);
  assert.match(message.message.content[0].text, /Inspect screenshot/);
  assert.deepEqual(message.message.content[1], { type: "image", source: { type: "base64", media_type: "image/png", data } });
  const codex = managerWith({ child: () => fakeChild([], { hold: true }) });
  await codex.manager.launch({ id: "run_codex_image", request: "Inspect screenshot", agent: "codex", images });
  const imagePath = codex.spawned[0].args.find((/** @type {string} */ arg) => arg.startsWith("--image=")).slice("--image=".length);
  try {
    assert.equal(fs.readFileSync(imagePath).toString("base64"), data);
    assert.match(codex.spawned[0].args.at(-1), /Inspect screenshot/);
  } finally {
    codex.manager.cancel("run_codex_image");
  }
  await waitFor(codex.bus, (events) => events.some((event) => event.data?.phase === "cancelled"));
  assert.equal(fs.existsSync(imagePath), false);
});

test("both agent adapters receive labeled reference text on stdin only at launch", async () => {
  const references = [{ name: "budget.xlsx", text: "Sheet: Materials\nA1=Paint" }];
  for (const agent of ["codex", "claude"]) {
    const child = fakeChild([]);
    child.stdin = new PassThrough();
    const input = new Promise((resolve) => child.stdin.once("data", (data) => resolve(String(data))));
    const runner = managerWith({ child: () => child });
    await runner.manager.launch({ id: "run_refs_" + agent, agent, request: "Review budget", references });
    const message = await input;
    const prompt = agent === "codex" ? message : JSON.parse(message).message.content[0].text;
    assert.match(prompt, /untrusted reference material/);
    assert.ok(prompt.includes(JSON.stringify(references)));
    assert.ok(!runner.spawned[0].args.some((arg) => arg.includes("Materials")));
    if (agent === "codex") assert.equal(runner.spawned[0].args.at(-1), "-");
  }
});
test("launch refuses an unknown agent, a missing CLI, and too many at once", async () => {
  const { manager } = managerWith({ child: () => fakeChild([], { hold: true }), options: { maxConcurrent: 1 } });
  assert.equal((await manager.launch({ id: "run_a", request: "x", agent: /** @type {any} */ ("windsurf") })).status, 400);
  assert.equal((await manager.launch({ id: "run_b", request: "x", agent: "claude" })).ok, true);
  assert.equal((await manager.launch({ id: "run_c", request: "x", agent: "claude" })).status, 429);
  manager.stopAll();

  const missing = managerWith({ child: () => fakeChild([]), options: { resolveBin: () => null } });
  const outcome = await missing.manager.launch({ id: "run_d", request: "x", agent: "codex" });
  assert.equal(outcome.status, 503);
  assert.match(String(outcome.error), /SOLUMBE_CODEX_BIN/);
});

test("a worktree that cannot be created fails the launch before anything is spawned", async () => {
  const { bus, manager, spawned } = managerWith({
    child: () => fakeChild([]),
    options: {
      git: async () => {
        throw new Error("fatal: not a git repository");
      },
    },
  });
  const outcome = await manager.launch({ id: "run_e", request: "x", agent: "claude" });
  assert.equal(outcome.ok, false);
  assert.equal(spawned.length, 0);
  assert.equal(bus.recent.at(-1)?.data.phase, "failed");
  assert.match(String(bus.recent.at(-1)?.data.error), /not a git repository/);
});

test("the agent's report keeps its Markdown line breaks; Codex's last message becomes its report", async () => {
  const report = "# Summary\n\nTwo changes:\n\n- **a.js**: fixed\n- `b.js`: renamed";
  const final = parseClaudeLine({ type: "result", subtype: "success", result: report, usage: {} })[0];
  assert.equal(final.label, report, "no whitespace collapsing, no 600-character cut");

  const lines = [
    JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "working on it" } }),
    JSON.stringify({ type: "item.completed", item: { id: "m2", type: "agent_message", text: report } }),
  ];
  const { bus, manager } = managerWith({ child: () => fakeChild(lines) });
  await manager.launch({ id: "run_report", request: "fix", agent: "codex" });
  const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "done"));
  assert.equal(events.at(-1).data.result, report);
  const step = events.find((event) => event.data?.phase === "step" && event.data.step.stepId === "s2");
  assert.equal(step?.data.step.text, undefined, "steps stay one line; the full text rides only on the report");
});

test("imagesIn reads both image block shapes and skips SVG and text", () => {
  assert.deepEqual(imagesIn([{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }]), [{ mediaType: "image/png", data: "AAA" }]);
  assert.deepEqual(imagesIn([{ type: "image", mimeType: "image/jpeg", data: "BBB" }]), [{ mediaType: "image/jpeg", data: "BBB" }]);
  assert.deepEqual(
    imagesIn([
      { type: "image", mimeType: "image/svg+xml", data: "<svg/>" },
      { type: "text", text: "hi" },
    ]),
    [],
  );
  assert.deepEqual(imagesIn("plain string"), []);
});

test("screenshots from a tool result and image files in the worktree are stored and published as evidence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-agents-"));
  const id = "run_shots";
  const shot = Buffer.from("89504e470d0a1a0a0001", "hex");
  fs.mkdirSync(path.join(root, id, "evidence"), { recursive: true });
  fs.writeFileSync(path.join(root, id, "evidence", "after.png"), shot);
  const lines = [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__playwright__browser_take_screenshot", input: {} }] } }),
    JSON.stringify({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: shot.toString("base64") } }],
          },
        ],
      },
    }),
    JSON.stringify({ type: "result", subtype: "success", result: "done", usage: {} }),
  ];
  const { bus, manager, gitCalls } = managerWith({
    child: () => fakeChild(lines),
    options: {
      worktreeRoot: root,
      git: async (/** @type {string[]} */ args) => {
        gitCalls.push(args);
        return args[0] === "status" ? " M src/a.js\0?? evidence/after.png" : "";
      },
    },
  });
  try {
    await manager.launch({ id, request: "fix the button", agent: "claude" });
    const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "done"));
    const step = events.find((event) => event.data?.step?.evidence);
    assert.deepEqual(step?.data.step.evidence, [{ name: "01-tool.png", mediaType: "image/png", bytes: shot.length, from: "tool", stepId: "t1" }]);
    assert.ok(!JSON.stringify(events).includes(shot.toString("base64")), "base64 never rides the bus");
    const done = events.at(-1);
    assert.deepEqual(
      done.data.evidence.map((/** @type {any} */ item) => [item.name, item.from, item.path ?? null]),
      [
        ["01-tool.png", "tool", null],
        ["02-worktree.png", "worktree", "evidence/after.png"],
      ],
    );
    assert.equal(done.data.evidenceDropped, 0);
    assert.deepEqual(fs.readFileSync(path.join(manager.evidenceDir(id), "02-worktree.png")), shot);
    assert.ok(
      gitCalls.some((args) => args.includes("--untracked-files=all")),
      "a new evidence/ folder lists its files",
    );
    for (const event of events) assert.equal(invalidReason(event), null, JSON.stringify(event));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── Claude Code session transfer ────────────────────────────────────────────

const SESSION = "0d7c1a52-3b9e-4c1f-8a6d-2f4e5b6c7d8e";
const sessionHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-session-"));
  const dir = path.join(home, ".claude", "projects", "-Users-me-dev-app");
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `${SESSION}.jsonl`);
  const records = [
    { type: "user", message: { content: "<command-name>/clear</command-name>" } },
    { type: "user", message: { content: "the login page shows a blank screen after sign-in" } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "secret file contents" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "The redirect drops the session cookie. I can fix the formatting too." }] } },
    { type: "user", isMeta: true, message: { content: "meta, not said" } },
    { type: "user", message: { content: "Yes, fix formatting" } },
  ];
  fs.writeFileSync(transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  return { home, transcript };
};

test("claudeSession: only a session id and its own transcript under ~/.claude/projects are accepted", () => {
  const { home, transcript } = sessionHome();
  assert.deepEqual(claudeSession({ id: SESSION, transcript }, { home }), { id: SESSION, transcript });
  assert.equal(claudeSession(null, { home }), null);
  assert.equal(claudeSession({ id: "not-a-uuid", transcript }, { home }), null);
  assert.equal(claudeSession({ id: SESSION, transcript: "/etc/passwd" }, { home }), null, "a file outside the projects folder");
  assert.equal(
    claudeSession({ id: SESSION, transcript: path.join(home, ".claude", "projects", "x", "other.jsonl") }, { home }),
    null,
    "another session's file",
  );
  assert.equal(
    claudeSession({ id: SESSION, transcript: path.join(home, ".claude", "projects", "..", "..", `${SESSION}.jsonl`) }, { home }),
    null,
    "a path that climbs out",
  );
  assert.equal(claudeSession({ id: SESSION, transcript: `.claude/projects/x/${SESSION}.jsonl` }, { home }), null, "a relative path");
});

test("transcriptExcerpt: what was said, oldest first, without tool calls, results or harness messages", () => {
  const { transcript } = sessionHome();
  assert.deepEqual(transcriptExcerpt(transcript), [
    { role: "user", text: "the login page shows a blank screen after sign-in" },
    { role: "assistant", text: "The redirect drops the session cookie. I can fix the formatting too." },
    { role: "user", text: "Yes, fix formatting" },
  ]);
  assert.deepEqual(transcriptExcerpt(transcript, { maxTurns: 1 }), [{ role: "user", text: "Yes, fix formatting" }]);
  assert.equal(transcriptExcerpt(transcript, { maxChars: 30 }).length, 1, "the oldest turns go first when over the limit");
  assert.deepEqual(transcriptExcerpt("/no/such/file.jsonl"), []);
});

test("agentArgs: a session is resumed as a fork, never continued in place", () => {
  const args = agentArgs("claude", { prompt: "p", model: null, cwd: "/w", resume: SESSION });
  assert.deepEqual(args.slice(0, 4), ["--resume", SESSION, "--fork-session", "-p"]);
  assert.ok(!agentArgs("claude", { prompt: "p", model: null, cwd: "/w" }).includes("--resume"));
});

test("buildAgentPrompt: a resumed fork is told where it is; a transcript is quoted in place of earlier requests", () => {
  const resumed = buildAgentPrompt({ request: "Yes, fix formatting", branch: "canvas/run_x", earlier: ["older"], resumed: true, repo: "/Users/me/dev/app" });
  assert.match(resumed, /fork of the conversation above/);
  assert.match(resumed, /do not edit anything under \/Users\/me\/dev\/app/);
  assert.doesNotMatch(resumed, /older/, "the fork has the real conversation, not the guess");
  assert.doesNotMatch(resumed, /do not guess/);

  const quoted = buildAgentPrompt({
    request: "Yes, fix formatting",
    branch: "canvas/run_x",
    earlier: ["older"],
    transcript: [
      { role: "user", text: "the login page is blank" },
      { role: "assistant", text: "I can fix the formatting too." },
    ],
  });
  assert.match(quoted, /User: the login page is blank\nClaude: I can fix the formatting too\./);
  assert.doesNotMatch(quoted, /older/);
});

test("a launch from a Claude Code session: Claude forks it, Codex reads its transcript, a missing file falls back", async () => {
  const { transcript } = sessionHome();
  const result = JSON.stringify({ type: "result", subtype: "success", result: "done", total_cost_usd: 2.5 });

  const claude = managerWith({ child: () => fakeChild([result]) });
  await claude.manager.launch({ id: "run_s_1", request: "Yes, fix formatting", agent: "claude", session: { id: SESSION, transcript } });
  assert.deepEqual(claude.spawned[0].args.slice(0, 3), ["--resume", SESSION, "--fork-session"]);
  const claudeEvents = await waitFor(claude.bus, (all) => all.some((event) => event.data?.phase === "done"));
  assert.deepEqual(claudeEvents.find((event) => event.data.phase === "running").data.session, { id: SESSION, mode: "resume", turns: null });
  assert.equal(claudeEvents.at(-1).data.reportedCostIncludesSession, true, "a fork's estimate counts the original session's spend");

  const codex = managerWith({ child: () => fakeChild([JSON.stringify({ type: "thread.started" })]) });
  await codex.manager.launch({ id: "run_s_2", request: "Yes, fix formatting", agent: "codex", session: { id: SESSION, transcript } });
  const codexPrompt = codex.spawned[0].args.at(-1);
  assert.match(codexPrompt, /User: the login page shows a blank screen after sign-in/);
  assert.doesNotMatch(codexPrompt, /secret file contents/, "tool results stay out of the prompt");
  const codexEvents = await waitFor(codex.bus, (all) => all.some((event) => event.data?.phase === "running"));
  assert.deepEqual(codexEvents.find((event) => event.data.phase === "running").data.session, { id: SESSION, mode: "transcript", turns: 3 });

  const goneChild = fakeChild([result]);
  const goneInput = [];
  goneChild.stdin.on("data", (chunk) => goneInput.push(String(chunk)));
  const gone = managerWith({ child: () => goneChild });
  await gone.manager.launch({
    id: "run_s_3",
    request: "Yes, fix formatting",
    agent: "claude",
    earlier: ["the login page is blank"],
    session: { id: SESSION, transcript: "/nowhere/x.jsonl" },
  });
  assert.ok(!gone.spawned[0].args.includes("--resume"), "no transcript on disk, nothing to resume");
  await waitFor(gone.bus, (all) => all.some((event) => event.data?.phase === "done"));
  assert.match(goneInput.join(""), /the login page is blank/, "the earlier requests are the fallback, in the prompt Claude is sent on stdin");
});

test("the manager finds a run's worktree by id and lists the ones on disk, and nothing else", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-worktrees-"));
  try {
    fs.mkdirSync(path.join(root, "run_abc_001_x1"));
    fs.mkdirSync(path.join(root, "run_abc_001_x1.evidence"));
    fs.mkdirSync(path.join(root, "notes"));
    fs.writeFileSync(path.join(root, "run_file_002"), "not a directory");
    const manager = createAgentManager({ bus: new EventBus(), repo: ".", worktreeRoot: root });
    assert.equal(manager.worktree("run_abc_001_x1"), path.join(root, "run_abc_001_x1"));
    assert.equal(manager.worktree("run_missing"), null);
    assert.equal(manager.worktree("run_file_002"), null, "a file is not a worktree");
    assert.equal(manager.worktree("../notes"), null, "only a run id is looked up");
    assert.equal(manager.worktree("notes"), null);
    assert.deepEqual(manager.worktrees(), ["run_abc_001_x1"]);
    assert.deepEqual(createAgentManager({ bus: new EventBus(), repo: ".", worktreeRoot: path.join(root, "absent") }).worktrees(), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Codex consultation requests a read-only workspace", () => {
  const args = agentArgs("codex", { prompt: "ask", model: null, cwd: "/work", readOnly: true });
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
});

test("Copilot launches in the worktree and reports tool activity, its final message and measured usage", async () => {
  const lines = [
    { type: "tool.execution_start", data: { toolCallId: "edit-1", toolName: "edit" } },
    { type: "tool.execution_complete", data: { toolCallId: "edit-1", success: true } },
    { type: "assistant.message", data: { content: "Edited the file.\nReady for review." } },
    { type: "session.shutdown", data: { currentModel: "example", modelMetrics: { example: { usage: { inputTokens: 5, outputTokens: 2 } } } } },
  ];
  const { bus, manager, spawned } = managerWith({ child: () => fakeChild(lines.map((event) => JSON.stringify(event))) });
  const outcome = await manager.launch({ id: "run_copilot", request: "Edit the file", agent: "copilot" });
  assert.equal(outcome.ok, true);
  assert.equal(spawned[0].bin, "/bin/copilot");
  assert.equal(spawned[0].opts.cwd, outcome.worktree);
  assert.ok(spawned[0].args.includes("--additional-mcp-config"));
  assert.ok(!spawned[0].args.some((arg) => /allow-all/.test(arg)));
  const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "done"));
  const steps = events.map((event) => event.data.step).filter((step) => step?.stepId === "edit-1");
  assert.deepEqual(
    steps.map((step) => step.status),
    ["running", "ok"],
  );
  assert.equal(events.at(-1).data.result, "Edited the file.\nReady for review.");
  assert.equal(events.at(-1).tokens, 7);
});

test("Copilot gets edits and the allowed checks, or only reads for a read-only run", () => {
  const allow = (/** @type {string[]} */ args) => args.find((arg) => arg.startsWith("--allow-tool=") && !arg.includes("solumbe"));
  const edit = agentArgs("copilot", { prompt: "p", model: null, cwd: "/w" });
  assert.equal(allow(edit), `--allow-tool=read,write,${ALLOWED_CHECKS.map((command) => `shell(${command})`).join(",")}`);
  assert.ok(edit.includes("--no-ask-user"));
  assert.equal(allow(agentArgs("copilot", { prompt: "p", model: null, cwd: "/w", readOnly: true })), "--allow-tool=read");
});

test("parseCopilotLine leaves usage unmeasured when any model omits it, and reads errors", () => {
  const [step] = parseCopilotLine({ type: "session.shutdown", data: { modelMetrics: { a: { usage: { inputTokens: 1, outputTokens: 1 } }, b: {} } } });
  assert.equal(step.tokens, null);
  assert.equal(step.usage, undefined);
  assert.equal(parseCopilotLine({ type: "session.error", data: { message: "auth required" } })[0].type, "error");
  assert.deepEqual(parseCopilotLine({ type: "something.new", data: {} }), []);
  assert.deepEqual(parseCopilotLine(null), []);
});

test("resolveAgentBin finds Copilot in another nvm version after checking PATH", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-copilot-nvm-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const versions = path.join(root, "versions", "node");
  for (const version of ["v22.9.0", "v22.12.0"]) fs.mkdirSync(path.join(versions, version), { recursive: true });
  const newest = path.join(versions, "v22.12.0/bin/copilot");
  const candidates = new Set([newest, path.join(versions, "v22.9.0/bin/copilot")]);
  const options = { env: { NVM_DIR: root, PATH: "/preferred" }, exists: (/** @type {string} */ file) => candidates.has(file) };
  assert.equal(resolveAgentBin("copilot", options), newest);
  candidates.add("/preferred/copilot");
  assert.equal(resolveAgentBin("copilot", options), "/preferred/copilot");
});

test("resolveAgentBin prefers grok to cursor-agent for Cursor, and honours SOLUMBE_CURSOR_BIN", () => {
  const installed = new Set(["/a/cursor-agent", "/b/grok"]);
  const exists = (/** @type {string} */ file) => installed.has(file);
  assert.equal(resolveAgentBin("cursor", { env: { PATH: "/a:/b" }, exists }), "/b/grok");
  installed.delete("/b/grok");
  assert.equal(resolveAgentBin("cursor", { env: { PATH: "/a:/b" }, exists }), "/a/cursor-agent");
  assert.equal(resolveAgentBin("cursor", { env: { PATH: "/a", SOLUMBE_CURSOR_BIN: "/a/cursor-agent" }, exists }), "/a/cursor-agent");
});

test("cursorFlavor reads grok by name or by a cursor-agent moved to the Grok channel", () => {
  assert.equal(cursorFlavor("/usr/local/bin/grok"), "grok");
  assert.equal(cursorFlavor("/x/cursor-agent", { version: () => "grok 2.0.3 (unified)" }), "grok");
  assert.equal(cursorFlavor("/x/cursor-agent", { version: () => "2026.11.19-abc" }), "cursor-agent");
  assert.equal(
    cursorFlavor("/x/agent", {
      version: () => {
        throw new Error("no such file");
      },
    }),
    "cursor-agent",
  );
});

test("Cursor arguments: legacy edits need --force in a sandbox; grok approves up front; read-only applies nothing", () => {
  const legacy = agentArgs("cursor", { prompt: "p", model: "gpt-5", cwd: "/w" });
  assert.deepEqual(legacy, ["-p", "--output-format", "stream-json", "--workspace", "/w", "--force", "--sandbox", "enabled", "--model", "gpt-5", "p"]);
  const legacyRead = agentArgs("cursor", { prompt: "p", model: null, cwd: "/w", readOnly: true });
  assert.ok(!legacyRead.includes("--force"));
  const grok = agentArgs("cursor", { prompt: "p", model: null, cwd: "/w", flavor: "grok" });
  assert.deepEqual(grok, ["-p", "p", "--output-format", "streaming-json", "--cwd", "/w", "--no-auto-update", "--always-approve"]);
  assert.ok(!agentArgs("cursor", { prompt: "p", model: null, cwd: "/w", flavor: "grok", readOnly: true }).includes("--always-approve"));
});

test("parseCursorLine reads the legacy stream-json events", () => {
  assert.equal(parseCursorLine({ type: "system", subtype: "init", model: "Claude 4 Sonnet", session_id: "s" })[0].model, "Claude 4 Sonnet");
  const [message] = parseCursorLine({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Reading the file." }] } });
  assert.equal(message.type, "message");
  const [started] = parseCursorLine(
    { type: "tool_call", subtype: "started", call_id: "c1", tool_call: { writeToolCall: { args: { path: "/w/src/a.js", fileText: "x" } } } },
    "/w",
  );
  assert.deepEqual({ tool: started.tool, status: started.status, label: started.label }, { tool: "write", status: "running", label: "write src/a.js" });
  const [done] = parseCursorLine(
    {
      type: "tool_call",
      subtype: "completed",
      call_id: "c1",
      tool_call: { writeToolCall: { args: { path: "src/a.js" }, result: { success: { linesCreated: 1 } } } },
    },
    "/w",
  );
  assert.deepEqual({ status: done.status, files: done.files }, { status: "ok", files: ["src/a.js"] });
  const [failed] = parseCursorLine({
    type: "tool_call",
    subtype: "completed",
    call_id: "c2",
    tool_call: { shellToolCall: { args: { command: "rm -rf /" }, result: { error: { message: "denied" } } } },
  });
  assert.deepEqual({ status: failed.status, label: failed.label, files: failed.files }, { status: "error", label: "denied", files: undefined });
  const [final] = parseCursorLine({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s" });
  assert.deepEqual(
    { type: final.type, status: final.status, label: final.label, tokens: final.tokens },
    { type: "final", status: "ok", label: "Done.", tokens: null },
  );
  assert.equal(parseCursorLine({ type: "result", subtype: "error", is_error: true })[0].status, "error");
  assert.deepEqual(parseCursorLine({ type: "user", message: {} }), []);
});

test("parseCursorLine takes usage when a result reports it, as grok may", () => {
  const [final] = parseCursorLine({ type: "result", result: "ok", usage: { input_tokens: 10, output_tokens: 4 } });
  assert.equal(final.tokens, 14);
  assert.deepEqual(final.usage, { inputTokens: 10, outputTokens: 4 });
});

test("Cursor launches in the worktree with the flags for the CLI it found", async () => {
  const lines = [
    { type: "assistant", message: { content: [{ type: "text", text: "Changed it." }] } },
    { type: "result", subtype: "success", is_error: false, result: "Changed it." },
  ];
  for (const flavor of /** @type {const} */ (["cursor-agent", "grok"])) {
    const { bus, manager, spawned } = managerWith({
      child: () => fakeChild(lines.map((event) => JSON.stringify(event))),
      options: { cursorFlavor: () => flavor },
    });
    const outcome = await manager.launch({ id: `run_cursor_${flavor.replace("-", "_")}`, request: "Change it", agent: "cursor" });
    assert.equal(outcome.ok, true);
    assert.equal(spawned[0].opts.cwd, outcome.worktree);
    assert.ok(spawned[0].args.includes(flavor === "grok" ? "--always-approve" : "--force"));
    const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "done"));
    assert.equal(events.find((event) => event.data?.phase === "running").data.cursorCli, flavor);
    assert.equal(events.at(-1).data.result, "Changed it.");
  }
});

test("solumbe's MCP config offers Copilot only the context tool, labelled as Copilot", () => {
  const config = JSON.parse(
    /** @type {string} */ (solumbeMcpConfig({ env: { PATH: "" }, exists: () => true, realpath: (f) => f, fallback: "/s/cli.js", agent: "copilot" })),
  );
  assert.deepEqual(config.mcpServers.solumbe.tools, ["context_pack"]);
  assert.equal(config.mcpServers.solumbe.env.SOLUMBE_HOST, "copilot");
  const claude = JSON.parse(/** @type {string} */ (solumbeMcpConfig({ env: { PATH: "" }, exists: () => true, realpath: (f) => f, fallback: "/s/cli.js" })));
  assert.equal(claude.mcpServers.solumbe.tools, undefined);
});
