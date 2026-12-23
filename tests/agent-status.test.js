import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";

import { agentAccess, checkAgent, checkAgents } from "../src/agent-status.js";
import { agentArgs } from "../src/agents.js";

/** A fake CLI: answers keyed by the arguments it is run with. */
const fakeRun = (/** @type {Record<string, any>} */ answers) => async (/** @type {string} */ _bin, /** @type {string[]} */ args) => ({
  code: 0,
  stdout: "",
  stderr: "",
  error: null,
  ...answers[args.join(" ")],
});

test("a signed-in Claude Code reports its version and how it signed in", async () => {
  const status = await checkAgent("claude", {
    resolveBin: () => "/bin/claude",
    run: fakeRun({
      "--version": { stdout: "2.1.337 (Claude Code)\n" },
      "auth status --json": { stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) },
    }),
  });
  assert.equal(status.installed, true);
  assert.equal(status.version, "2.1.337 (Claude Code)");
  assert.equal(status.signedIn, true);
  assert.equal(status.method, "claude.ai");
  assert.equal(status.ready, true);
  assert.equal(status.hint, null);
});

test("a signed-out Claude Code says how to sign in", async () => {
  const status = await checkAgent("claude", {
    resolveBin: () => "/bin/claude",
    run: fakeRun({ "auth status --json": { stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }) } }),
  });
  assert.equal(status.signedIn, false);
  assert.equal(status.ready, false);
  assert.match(status.hint, /claude auth login/);
});

test("Codex sign-in comes from `codex login status`", async () => {
  const signedIn = await checkAgent("codex", {
    resolveBin: () => "/bin/codex",
    run: fakeRun({ "--version": { stdout: "codex-cli 0.171.0" }, "login status": { stdout: "Logged in using ChatGPT\n" } }),
  });
  assert.equal(signedIn.signedIn, true);
  assert.equal(signedIn.method, "ChatGPT");
  assert.equal(signedIn.version, "codex-cli 0.171.0");
  const signedOut = await checkAgent("codex", { resolveBin: () => "/bin/codex", run: fakeRun({ "login status": { code: 1, stderr: "Not logged in" } }) });
  assert.equal(signedOut.signedIn, false);
  assert.match(signedOut.hint, /codex login/);
});

test("an agent with no status command is not checked, never assumed signed in", async () => {
  const status = await checkAgent("copilot", {
    resolveBin: () => "/bin/copilot",
    run: fakeRun({ "--version": { stdout: "GitHub Copilot CLI 1.0.20.\nRun 'copilot update'" } }),
  });
  assert.equal(status.version, "GitHub Copilot CLI 1.0.20");
  assert.equal(status.signedIn, null);
  assert.equal(status.ready, false);
});

test("Cursor's status command is never run, because it starts a login", async () => {
  /** @type {string[]} */
  const ran = [];
  const status = await checkAgent("cursor", {
    resolveBin: () => "/bin/cursor-agent",
    flavor: () => "cursor-agent",
    run: async (_bin, args) => {
      ran.push(args.join(" "));
      return { code: 0, stdout: "2025.09.12-4852336\n", stderr: "", error: null };
    },
  });
  assert.deepEqual(ran, ["--version"]);
  assert.equal(status.signedIn, null);
  assert.equal(status.version, "2025.09.12-4852336");
});

test("a missing agent says how to install it and runs nothing", async () => {
  let ran = 0;
  const status = await checkAgent("codex", {
    resolveBin: () => null,
    run: async () => {
      ran += 1;
      return { code: 0, stdout: "", stderr: "", error: null };
    },
  });
  assert.equal(status.installed, false);
  assert.match(status.hint, /npm install -g @openai\/codex/);
  assert.equal(ran, 0);
});

test("a CLI that does not answer is an error and an unknown sign-in, not a sign-out", async () => {
  const status = await checkAgent("claude", {
    resolveBin: () => "/bin/claude",
    run: async () => ({ code: null, stdout: "", stderr: "", error: "did not answer in time" }),
  });
  assert.equal(status.signedIn, null);
  assert.equal(status.version, null);
  assert.equal(status.error, "did not answer in time");
});

test("what a launch may do is read from the launch's own command line", () => {
  const claude = agentAccess("claude");
  assert.equal(claude.edits, true);
  assert.ok(claude.commands?.includes("git diff"));
  for (const command of claude.commands ?? []) assert.ok(agentArgs("claude", { prompt: "", model: null, cwd: "." }).includes(`Bash(${command}:*)`));
  assert.deepEqual(agentAccess("codex"), {
    edits: true,
    commands: null,
    sandbox: "Codex's workspace-write sandbox",
    approvalPolicy: "never",
    capabilities: "unverified",
  });
  assert.deepEqual(agentAccess("cursor"), { edits: true, commands: null, sandbox: "Cursor's sandbox" });
  assert.equal(agentAccess("cursor", "grok").edits, true);
  assert.ok(agentAccess("copilot").commands?.includes("npm test"));
});

test("settings describe configured Codex access without claiming verified command capabilities", () => {
  const source = fs.readFileSync(new URL("../public/workspace.js", import.meta.url), "utf8");
  const body = source.match(/function describeAccess\(access\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(body);
  const describe = vm.runInNewContext(`(${body})`);
  const text = describe(agentAccess("codex"));
  assert.match(text, /Configured: Codex's workspace-write sandbox/);
  assert.match(text, /Approval policy: never; interactive approval is unavailable/);
  assert.match(text, /network and loopback access .*git metadata writes are unverified/);
  assert.match(text, /authorized environment and return the result/);
  assert.doesNotMatch(text, /Can edit files and run commands/);
  assert.equal(describe(null), "");
});

test("blocked notices describe actions accurately for file edits and commands", () => {
  const source = fs.readFileSync(new URL("../public/workspace.js", import.meta.url), "utf8");
  const body = source.match(/function runNotices\(run\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(body);
  for (const type of ["file", "command"]) {
    const notices = [];
    const runNotices = vm.runInNewContext(`(${body})`, {
      watchedLive: new Set(),
      noticed: new Set(),
      noticeAttempt: null,
      byId: () => ({ hidden: false }),
      shown: (text) => text,
      buildPhases: () => ({ blocked: [{ type, status: "blocked" }] }),
      notice: (text) => notices.push(text),
    });
    runNotices({
      id: "run_blocked",
      task: { title: "Update label" },
      agent: { phase: "running" },
      detail: { runs: [{ id: "run_blocked", purpose: "execution", input: { mode: "agent" } }] },
    });
    assert.equal(notices.length, 1);
    assert.match(notices[0], /an action was blocked/);
    assert.match(notices[0], /reported edit or command/);
    assert.doesNotMatch(notices[0], /The check is unverified|step did not happen/);
    runNotices({
      id: "run_old",
      task: { title: "Update label" },
      agent: { phase: "running" },
      detail: { runs: [{ id: "run_new", purpose: "execution", input: { mode: "agent" } }] },
    });
    assert.equal(notices.length, 1, "an old attempt cannot emit a current notice");
  }
});

test("every agent is checked, with the time the check was made", async () => {
  const status = await checkAgents({ resolveBin: () => null, now: () => 1234 });
  assert.equal(status.checkedAt, 1234);
  assert.deepEqual(
    status.agents.map((agent) => agent.name),
    ["claude", "codex", "copilot", "cursor"],
  );
});
