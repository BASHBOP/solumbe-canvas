// The Model menu: what it lists, and that a choice reaches the agent's command line and nothing else does.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { chromium } from "playwright-core";

import { agentModels, isModelName } from "../src/agent-models.js";
import { createAgentManager } from "../src/agents.js";
import { createCanvasServer } from "../src/server/index.js";

const CACHE = {
  models: [
    { slug: "gpt-big", display_name: "GPT-Big", visibility: "list" },
    { slug: "gpt-small", display_name: "GPT-Small", visibility: "list" },
    { slug: "gpt-hidden", display_name: "Hidden", visibility: "hide" },
    { slug: "--yolo", display_name: "Not a model", visibility: "list" },
  ],
};

async function codexHome(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-models-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "models_cache.json"), JSON.stringify(CACHE));
  await fs.writeFile(path.join(root, "config.toml"), 'model = "gpt-big"\n[profiles.other]\nmodel = "gpt-small"\n');
  return root;
}

test("Codex offers the models its own picker lists and names its configured one; agents without a list offer none", async (t) => {
  const home = await codexHome(t);
  const models = agentModels({ CODEX_HOME: home });
  assert.deepEqual(models.codex, {
    automatic: "gpt-big",
    choices: [
      { id: "gpt-big", label: "GPT-Big" },
      { id: "gpt-small", label: "GPT-Small" },
    ],
  });
  assert.deepEqual(
    models.claude.choices.map((model) => model.id),
    ["fable", "opus", "sonnet", "haiku"],
  );
  assert.deepEqual([models.copilot.choices, models.cursor.choices], [[], []]);
  // A changed file is read again; a missing or broken one is no list, not an error.
  await fs.writeFile(path.join(home, "config.toml"), '[profiles.other]\nmodel = "gpt-small"\n');
  await fs.writeFile(path.join(home, "models_cache.json"), "{");
  assert.deepEqual(agentModels({ CODEX_HOME: home }).codex, { automatic: null, choices: [] });
  assert.deepEqual(agentModels({ CODEX_HOME: path.join(home, "absent") }).codex, { automatic: null, choices: [] });
});

test("a model name cannot be an option, hold spaces or run long", () => {
  for (const name of ["opus", "gpt-6.2-astra", "claude-opus-5-6[1m]", "openai/gpt-x:free"]) assert.equal(isModelName(name), true, name);
  for (const name of ["--dangerously-skip-permissions", "-m", "a b", "a\nb", "", "x".repeat(101), 3, null, {}]) assert.equal(isModelName(name), false);
});

/** An agent that finishes at once, and the arguments it was started with. */
function recorder(cwd, bus, env) {
  const spawned = [];
  const manager = createAgentManager({
    bus,
    repo: cwd,
    worktreeRoot: path.join(cwd, "..", "trees"),
    resolveBin: (agent) => "/bin/" + agent,
    env,
    mcpConfig: () => null,
    linkDeps: () => 0,
    spawnImpl: /** @type {any} */ (
      (bin, args) => {
        spawned.push({ bin, args });
        const child = /** @type {any} */ (new EventEmitter());
        Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => {} });
        child.stdin.resume();
        setImmediate(() => {
          child.stdout.end();
          child.stderr.end();
          setImmediate(() => child.emit("close", 0, null));
        });
        return child;
      }
    ),
  });
  return { manager, spawned };
}

const modelArg = (args) => {
  const at = args.findIndex((arg) => arg === "-m" || arg === "--model");
  return at < 0 ? null : args[at + 1];
};

test(
  "the agent and model chosen in the page start, are remembered, and Automatic leaves the model alone",
  { skip: process.env.CANVAS_BROWSER_TESTS !== "1" },
  async (t) => {
    const home = await codexHome(t);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-model-menu-"));
    const repo = path.join(root, "checkout");
    await fs.cp(path.resolve("fixtures/sample-repo"), repo, { recursive: true });
    const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Canvas", "-c", "user.email=canvas@example.invalid", ...args], { cwd });
    git(repo, "init", "-qb", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(repo, "remote", "add", "origin", path.join(root, "origin.git"));
    git(repo, "push", "-qu", "origin", "main");
    /** @type {any} */
    let server;
    // The server gives its own agent manager the task service's bus, which records each stage against the task.
    const bus = /** @type {any} */ ({ publish: (event) => server.tasks.bus.publish(event) });
    const { manager, spawned } = recorder(repo, bus, { CODEX_HOME: home });
    server = createCanvasServer({ repo, agentManager: manager, offline: true, dataDir: null });
    const { url } = await server.listen({ port: 0 });
    const browser = await chromium.launch({ channel: "chrome" });
    t.after(async () => {
      await browser.close();
      await server.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(20_000);
    await page.goto(url);

    // The message box: Codex's models, with the configured one named.
    const quick = page.getByRole("combobox", { name: "Model", exact: true });
    await quick.waitFor();
    assert.deepEqual(await quick.locator("option").allInnerTexts(), ["Automatic (GPT-Big)", "GPT-Big", "GPT-Small"]);
    await quick.selectOption("gpt-small");
    await page.locator("#request").fill("Fix the label");
    await page.locator("#start-agent").click();
    await page.locator("#start-agent", { hasText: "Continue with Codex" }).waitFor();
    assert.equal(modelArg(spawned[0].args), "gpt-small");
    await page.setViewportSize({ width: 390, height: 844 });
    // The menus do not push the button off a narrow window. The page redraws after a resize, so wait for it to be shown.
    await page.waitForFunction(
      "(({ left, right, width }) => width > 0 && left >= 0 && right <= innerWidth)(document.querySelector('#start-agent').getBoundingClientRect())",
    );
    await page.setViewportSize({ width: 1440, height: 900 });

    // Back to Automatic, on a follow-up, after a reload that kept the choice.
    await page.reload();
    // In a task the message box is one line, and its menus show once it is used.
    await page.locator("#request").focus();
    await quick.waitFor();
    assert.equal(await quick.inputValue(), "gpt-small");
    await quick.selectOption("");
    await page.locator("#request").fill("And the tooltip");
    await page.locator("#start-agent").click();
    await page.waitForFunction("!document.querySelector('#request').value");
    await page.locator("#start-agent", { hasText: "Continue with Codex" }).waitFor();
    assert.equal(spawned.length, 2);
    assert.equal(modelArg(spawned[1].args), null, "Codex's own settings decide");

    // The message box starts any agent. The model menu follows it, and an agent with no list has none.
    const firstTask = (await (await fetch(`${url}/tasks`)).json()).tasks[0].id;
    const started = async (count) => {
      const deadline = Date.now() + 15_000;
      while (spawned.length < count && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(spawned.length, count);
    };
    const starter = page.getByRole("combobox", { name: "Agent", exact: true });
    const start = page.locator("#start-agent");
    await page.getByRole("button", { name: "New task" }).click();
    await page.locator("#start-agent", { hasText: "Start with Codex" }).waitFor();
    await starter.selectOption("copilot");
    assert.equal(await start.innerText(), "Start with Copilot");
    assert.equal(await quick.isVisible(), false);
    await starter.selectOption("claude");
    assert.equal(await start.innerText(), "Start with Claude Code");
    await quick.selectOption("haiku");
    await page.locator("#request").fill("Fix a third label");
    await start.click();
    await page.locator("#start-agent", { hasText: "Continue with Claude Code" }).waitFor();
    assert.equal(spawned.length, 3);
    assert.equal(spawned[2].bin, "/bin/claude");
    assert.equal(modelArg(spawned[2].args), "haiku");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(
      "(({ left, right, width }) => width > 0 && left >= 0 && right <= innerWidth)(document.querySelector('#start-agent').getBoundingClientRect())",
    );
    await page.setViewportSize({ width: 1440, height: 900 });

    // New tasks use the last choice. A task that Codex worked on stays with Codex until another agent is picked for it.
    await page.goto(url);
    await page.locator("#start-agent", { hasText: "Claude Code" }).waitFor();
    await page.goto(`${url}/?task=${firstTask}`);
    await page.locator("#start-agent", { hasText: "Continue with Codex" }).waitFor();
    await page.locator("#request").focus();
    await starter.selectOption("cursor");
    await page.locator("#request").fill("One more thing");
    await start.click();
    await started(4);
    await page.locator("#start-agent", { hasText: "Continue with Cursor" }).waitFor();
    assert.match(spawned[3].args.join(" "), /One more thing/);
    assert.equal((await server.tasks.call("getTask", { taskId: firstTask })).runs.at(-1).input.agent, "cursor");

    // The launch card: the menu follows the agent.
    const { task } = await server.tasks.call("createTask", { request: "Fix another label", mutationId: "second" });
    const scoped = await server.tasks.call("updateTask", { taskId: task.id, version: task.version, criteria: ["It reads well"], mutationId: "scope" });
    await server.tasks.prepare({ taskId: task.id, version: scoped.task.version, mutationId: "prepare" });
    await page.goto(`${url}/?task=${task.id}`);
    const agent = page.getByRole("combobox", { name: "Coding agent" });
    const model = page.getByRole("combobox", { name: "Model", exact: true });
    await agent.waitFor();
    await agent.selectOption("copilot");
    assert.equal(await model.isVisible(), false);
    await agent.selectOption("claude");
    assert.deepEqual(await model.locator("option").allInnerTexts(), ["Automatic", "Fable", "Opus", "Sonnet", "Haiku"]);
    await model.selectOption("opus");
    await agent.selectOption("codex");
    assert.equal(await model.inputValue(), "", "each agent has its own choice");
    await agent.selectOption("claude");
    assert.equal(await model.inputValue(), "opus");
    await page.getByRole("button", { name: "Start Claude Code" }).click();
    await page.waitForFunction("!document.querySelector('.launch-fields')");
    await started(5);
    assert.equal(modelArg(spawned[4].args), "opus");
    const detail = await server.tasks.call("getTask", { taskId: task.id });
    assert.equal(detail.runs.at(-1).input.model, "opus");

    // An unknown agent is refused before anything is saved.
    const unknown = await fetch(`${url}/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: "x", prepare: true, startAgent: "constructor", mutationId: "unknown" }),
    });
    assert.equal(unknown.status, 400);

    // Not a model name: refused before anything is saved or started.
    const refused = await fetch(`${url}/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: "x", prepare: true, startCodex: true, model: "--yolo", mutationId: "bad" }),
    });
    assert.equal(refused.status, 400);
    assert.equal(spawned.length, 5);
  },
);
