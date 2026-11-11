import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { findOnPath, runSetup } from "../src/setup.js";

const dryRun = (/** @type {any[]} */ results) => ({ ok: true, stdout: JSON.stringify({ ok: true, dryRun: true, results }), stderr: "" });
const HOSTS = [
  { host: "claude-code", label: "Claude Code", status: "planned", detail: "would run: claude mcp add-json solumbe …" },
  { host: "claude-desktop", label: "Claude Desktop", status: "planned", detail: "would replace the existing solumbe entry" },
  { host: "codex", label: "Codex CLI", status: "unchanged", detail: "already connected" },
  { host: "cursor", label: "Cursor", status: "planned", detail: "would add a solumbe entry" },
  { host: "kimi", label: "Kimi Code CLI", status: "skipped", detail: "not found on this machine" },
];

/** A fake machine: which commands exist, and what each call answers. Records every call. */
function machine({ onPath = /** @type {Record<string, string>} */ ({}), claudeHasSolumbe = false, npmOk = true } = {}) {
  /** @type {string[][]} */
  const calls = [];
  const present = { ...onPath };
  return {
    calls,
    options: {
      env: { PATH: "/fake/bin" },
      bundledCli: "/app/solumbe/cli.js",
      find: (/** @type {string} */ name) => present[name] ?? null,
      agentBin: (/** @type {string} */ agent) => (agent === "claude" ? "/fake/bin/claude" : null),
      run: async (/** @type {string} */ command, /** @type {string[]} */ args) => {
        calls.push([command, ...args]);
        if (command === "/fake/bin/npm") {
          if (npmOk) present.solumbe = "/fake/bin/solumbe";
          return { ok: npmOk, stdout: "", stderr: npmOk ? "" : "EACCES: permission denied" };
        }
        if (command === "/fake/bin/claude") return { ok: claudeHasSolumbe, stdout: "", stderr: "" };
        if (args.includes("--dry-run")) return dryRun(HOSTS);
        const hosts = args[args.indexOf("--host") + 1].split(",");
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, results: hosts.map((host) => ({ host, status: "installed", detail: "registered" })) }),
          stderr: "",
        };
      },
    },
  };
}

const byHost = (/** @type {any} */ outcome) => Object.fromEntries(outcome.steps.map((/** @type {any} */ step) => [step.host ?? step.step, step.status]));

test("a dry run changes nothing and says what it would do", async () => {
  const fake = machine({ onPath: { npm: "/fake/bin/npm" } });
  const outcome = await runSetup(fake.options);
  assert.equal(outcome.applied, false);
  assert.deepEqual(byHost(outcome), {
    npm: "planned",
    "claude-code": "planned",
    "claude-desktop": "present",
    codex: "present",
    cursor: "planned",
    kimi: "not-found",
  });
  assert.ok(!fake.calls.some((call) => call[0] === "/fake/bin/npm"), "npm is not run");
  assert.ok(
    fake.calls.every((call) => call[0] === "/fake/bin/claude" || call.includes("--dry-run")),
    "the only solumbe call is the dry run",
  );
});

test("applying installs the CLI when it is missing and registers only the hosts with no entry", async () => {
  const fake = machine({ onPath: { npm: "/fake/bin/npm" } });
  const outcome = await runSetup({ ...fake.options, apply: true });
  assert.equal(outcome.ok, true);
  assert.deepEqual(byHost(outcome), {
    npm: "installed",
    "claude-code": "installed",
    "claude-desktop": "present",
    codex: "present",
    cursor: "installed",
    kimi: "not-found",
  });
  assert.deepEqual(fake.calls[0], ["/fake/bin/npm", "install", "-g", "@bashbop/solumbe"]);
  const install = fake.calls.find((call) => call.includes("install") && call.includes("--host") && !call.includes("--dry-run"));
  assert.deepEqual(install, ["/fake/bin/solumbe", "install", "--host", "claude-code,cursor", "--canvas", "http://127.0.0.1:7801", "--json"]);
});

test("an installed CLI and an existing registration are left exactly as they are", async () => {
  const fake = machine({ onPath: { solumbe: "/fake/bin/solumbe", npm: "/fake/bin/npm" }, claudeHasSolumbe: true });
  const outcome = await runSetup({ ...fake.options, apply: true });
  assert.deepEqual(byHost(outcome), {
    npm: "present",
    "claude-code": "present",
    "claude-desktop": "present",
    codex: "present",
    cursor: "installed",
    kimi: "not-found",
  });
  assert.ok(!fake.calls.some((call) => call[0] === "/fake/bin/npm"), "the CLI is not reinstalled");
  const install = fake.calls.find((call) => call.includes("--host") && !call.includes("--dry-run"));
  assert.equal(install?.[install.indexOf("--host") + 1], "cursor", "a host that already has an entry is never passed to the installer");
});

test("without npm the bundled solumbe registers the MCP server, and a failed npm install is reported", async () => {
  const noNpm = machine();
  const outcome = await runSetup({ ...noNpm.options, apply: true });
  assert.equal(byHost(outcome).npm, "unavailable");
  assert.ok(
    noNpm.calls.some((call) => call[0] === process.execPath && call[1] === "/app/solumbe/cli.js"),
    "the bundled CLI runs under this node",
  );

  const denied = machine({ onPath: { npm: "/fake/bin/npm" }, npmOk: false });
  const failed = await runSetup({ ...denied.options, apply: true });
  assert.equal(failed.ok, false);
  assert.equal(byHost(failed).npm, "failed");
  assert.match(failed.summary.join("\n"), /solumbe CLI: FAILED \(EACCES/);
});

test("no solumbe at all, or a dry run that does not answer, is reported and not guessed at", async () => {
  const nothing = await runSetup({ ...machine().options, bundledCli: null });
  assert.equal(byHost(nothing).mcp, "unavailable");

  const broken = await runSetup({ ...machine().options, run: async () => ({ ok: true, stdout: "not json", stderr: "" }) });
  assert.equal(broken.ok, false);
  assert.equal(byHost(broken).mcp, "failed");
});

test("findOnPath finds an executable on PATH and nothing else", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-path-"));
  try {
    fs.writeFileSync(path.join(dir, "solumbe"), "");
    assert.equal(findOnPath("solumbe", { PATH: `/nowhere${path.delimiter}${dir}` }), path.join(dir, "solumbe"));
    assert.equal(findOnPath("npm", { PATH: dir }), null);
    assert.equal(findOnPath("solumbe", {}), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The contract this file leans on: what solumbe's own dry run says. If solumbe
// rewords "replace the existing" or renames a status, setup would start
// overwriting entries it means to leave alone, so this fails first.
test("contract: solumbe's dry run names an existing entry the way setup reads it", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-home-"));
  try {
    fs.mkdirSync(path.join(home, ".cursor"));
    fs.writeFileSync(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { solumbe: { command: "node", args: ["elsewhere.js", "mcp"], env: { KEEP: "me" } } } }),
    );
    const cli = fileURLToPath(import.meta.resolve("@bashbop/solumbe/src/cli.js"));
    const out = execFileSync(process.execPath, [cli, "install", "--host", "all", "--dry-run", "--canvas", "http://127.0.0.1:7801", "--json"], {
      env: { ...process.env, HOME: home, USERPROFILE: home, PATH: path.dirname(process.execPath) },
      encoding: "utf8",
    });
    const plan = JSON.parse(out);
    assert.equal(plan.dryRun, true);
    const cursor = plan.results.find((/** @type {any} */ result) => result.host === "cursor");
    assert.ok(cursor, "the dry run lists cursor");
    assert.ok(
      cursor.status === "unchanged" || (cursor.status === "planned" && /replace the existing/i.test(cursor.detail)),
      `an existing entry reads as one: ${cursor.status} / ${cursor.detail}`,
    );
    for (const result of plan.results) assert.ok(["planned", "unchanged", "skipped"].includes(result.status), `known status: ${result.status}`);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.solumbe.env,
      { KEEP: "me" },
      "a dry run wrote nothing",
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
