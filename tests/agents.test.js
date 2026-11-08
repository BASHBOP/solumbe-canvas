import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  agentArgs,
  autoLaunchDecision,
  buildAgentPrompt,
  createAgentManager,
  imagesIn,
  linkDependencies,
  parseClaudeLine,
  parseCodexLine,
  pickAgent,
  resolveAgentBin,
  solumbeMcpConfig,
} from "../src/agents.js";
import { EventBus } from "../src/bus.js";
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
  assert.deepEqual(codex, ["exec", "--json", "--sandbox", "workspace-write", "-C", "/w", "p"]);
});

test("buildAgentPrompt sends paths and the branch, never file contents", () => {
  const prompt = buildAgentPrompt({ request: "fix it", context: { topFiles: [{ path: "src/a.js" }], riskPaths: ["auth"] }, branch: "canvas/run_x" });
  assert.match(prompt, /^fix it/);
  assert.match(prompt, /- src\/a\.js/);
  assert.match(prompt, /Risk flags: auth/);
  assert.match(prompt, /canvas\/run_x/);
  assert.match(prompt, /Do not commit, push/);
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
    usage: { input_tokens: 10, output_tokens: 5 },
    total_cost_usd: 0.02,
  })[0];
  assert.equal(final.type, "final");
  assert.equal(final.tokens, 15);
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
    repo: "/repo",
    worktreeRoot: "/tmp/solumbe-canvas-test-worktrees",
    resolveBin: (agent) => `/bin/${agent}`,
    mcpConfig: () => '{"mcpServers":{}}',
    linkDeps: () => 7,
    git: async (args) => {
      gitCalls.push(args);
      if (args[0] === "status") return " M src/a.js\n?? src/b.js";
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

test("a non-zero exit is published as failed with the reason", async () => {
  const { bus, manager } = managerWith({ child: () => fakeChild([JSON.stringify({ type: "turn.failed", error: { message: "quota" } })], { code: 1 }) });
  await manager.launch({ id: "run_test_3", request: "fix", agent: "codex" });
  const events = await waitFor(bus, (all) => all.some((event) => event.data?.phase === "failed"));
  assert.equal(events.at(-1).status, "error");
  assert.match(events.at(-1).data.error, /quota/);
});

test("launch refuses an unknown agent, a missing CLI, and too many at once", async () => {
  const { manager } = managerWith({ child: () => fakeChild([], { hold: true }), options: { maxConcurrent: 1 } });
  assert.equal((await manager.launch({ id: "run_a", request: "x", agent: /** @type {any} */ ("cursor") })).status, 400);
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
        return args[0] === "status" ? " M src/a.js\n?? evidence/after.png" : "";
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
