// `solumbe-canvas setup`: make solumbe usable on this machine.
//
// Two steps, and both only ever ADD something that is missing:
//
//   1. The solumbe CLI. If `solumbe` is already on PATH it is left exactly as it
//      is, whatever its version. If it is not, `npm install -g @bashbop/solumbe`.
//   2. The solumbe MCP server. solumbe's own installer (`solumbe install --host`)
//      knows each agent host's config. It also REPLACES an entry that is already
//      there, which would drop settings a person added to theirs. So this asks
//      it for a dry run first and then installs only on the hosts that have no
//      solumbe entry at all.
//
// Without `apply` nothing is changed: the result says what would happen.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveAgentBin } from "./agents.js";

export const SOLUMBE_PACKAGE = "@bashbop/solumbe";
/** Hosts whose registration lives behind a CLI, so "is it there already?" has to be asked of that CLI. */
const CLI_HOSTS = /** @type {const} */ ({ "claude-code": "claude", codex: "codex" });

/**
 * @typedef {{ step: "npm"|"mcp", host?: string, label: string, status: "present"|"planned"|"installed"|"failed"|"unavailable"|"not-found", detail: string }} SetupStep
 */

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string }>}
 */
function exec(command, args, options = {}) {
  return new Promise((resolve) => {
    // A global npm bin on Windows is a .cmd shim, which only a shell can run.
    const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    execFile(command, args, { env: options.env, timeout: options.timeoutMs ?? 120_000, maxBuffer: 4 * 1024 * 1024, shell }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr || error?.message || "") });
    });
  });
}

/**
 * @param {string} name
 * @param {NodeJS.ProcessEnv} env
 * @returns {string|null}
 */
export function findOnPath(name, env) {
  const names = process.platform === "win32" ? [`${name}.cmd`, `${name}.exe`, name] : [name];
  for (const dir of String(env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)) {
    for (const candidate of names) {
      const file = path.join(dir, candidate);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

function bundledSolumbeCli() {
  try {
    return fileURLToPath(import.meta.resolve(`${SOLUMBE_PACKAGE}/src/cli.js`));
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   apply?: boolean,
 *   canvasUrl?: string,
 *   env?: NodeJS.ProcessEnv,
 *   run?: typeof exec,
 *   find?: (name: string, env: NodeJS.ProcessEnv) => string|null,
 *   agentBin?: (agent: "claude"|"codex") => string|null,
 *   bundledCli?: string|null,
 * }} [options]
 * @returns {Promise<{ ok: boolean, applied: boolean, steps: SetupStep[], summary: string[] }>}
 */
export async function runSetup(options = {}) {
  const apply = options.apply === true;
  const canvasUrl = options.canvasUrl ?? "http://127.0.0.1:7801";
  const env = options.env ?? process.env;
  const run = options.run ?? exec;
  const find = options.find ?? findOnPath;
  const agentBin = options.agentBin ?? ((agent) => resolveAgentBin(agent, { env }));
  const bundledCli = options.bundledCli === undefined ? bundledSolumbeCli() : options.bundledCli;
  /** @type {SetupStep[]} */
  const steps = [];

  // 1. The CLI.
  let cli = find("solumbe", env);
  if (cli) {
    steps.push({ step: "npm", label: "solumbe CLI", status: "present", detail: `already installed at ${cli}; left as it is` });
  } else {
    const npm = find("npm", env);
    if (!npm) {
      steps.push({
        step: "npm",
        label: "solumbe CLI",
        status: "unavailable",
        detail: "npm was not found on PATH, so the CLI was not installed. The copy inside the canvas is used instead.",
      });
    } else if (!apply) {
      steps.push({ step: "npm", label: "solumbe CLI", status: "planned", detail: `would run: npm install -g ${SOLUMBE_PACKAGE}` });
    } else {
      const installed = await run(npm, ["install", "-g", SOLUMBE_PACKAGE], { env, timeoutMs: 300_000 });
      cli = installed.ok ? find("solumbe", env) : null;
      steps.push(
        installed.ok
          ? { step: "npm", label: "solumbe CLI", status: "installed", detail: `npm install -g ${SOLUMBE_PACKAGE}` }
          : { step: "npm", label: "solumbe CLI", status: "failed", detail: installed.stderr.trim().slice(0, 300) },
      );
    }
  }

  // 2. The MCP server. The installed CLI runs under the person's own node; the bundled copy runs under this one.
  /** @type {(args: string[]) => Promise<{ ok: boolean, stdout: string, stderr: string }>} */
  const solumbe = cli
    ? (args) => run(/** @type {string} */ (cli), args, { env })
    : (args) => run(process.execPath, [/** @type {string} */ (bundledCli), ...args], { env });
  if (!cli && !bundledCli) {
    steps.push({ step: "mcp", label: "solumbe MCP server", status: "unavailable", detail: "no solumbe was found to register" });
    return finish(steps, apply);
  }
  const dry = await solumbe(["install", "--host", "all", "--dry-run", "--canvas", canvasUrl, "--json"]);
  /** @type {any} */
  let plan = null;
  try {
    plan = JSON.parse(dry.stdout);
  } catch {
    // handled below
  }
  if (!dry.ok || !Array.isArray(plan?.results)) {
    steps.push({
      step: "mcp",
      label: "solumbe MCP server",
      status: "failed",
      detail: `solumbe install --dry-run did not answer: ${(dry.stderr || dry.stdout).trim().slice(0, 300)}`,
    });
    return finish(steps, apply);
  }

  /** @type {string[]} */
  const wanted = [];
  for (const result of plan.results) {
    const host = String(result.host);
    const label = String(result.label ?? host);
    if (result.status === "unchanged") {
      steps.push({ step: "mcp", host, label, status: "present", detail: "already registered; left as it is" });
      continue;
    }
    if (result.status !== "planned") {
      steps.push({ step: "mcp", host, label, status: "not-found", detail: String(result.detail ?? "not found on this machine") });
      continue;
    }
    let registered = /replace the existing/i.test(String(result.detail ?? ""));
    const agent = CLI_HOSTS[/** @type {keyof typeof CLI_HOSTS} */ (host)];
    if (!registered && agent) {
      const bin = agentBin(agent);
      registered = bin ? (await run(bin, ["mcp", "get", "solumbe"], { env, timeoutMs: 20_000 })).ok : false;
    }
    if (registered) steps.push({ step: "mcp", host, label, status: "present", detail: "already registered; left as it is" });
    else wanted.push(host);
  }

  const labelOf = (/** @type {string} */ host) => String(plan.results.find((/** @type {any} */ result) => result.host === host)?.label ?? host);
  if (!apply) {
    for (const host of wanted) steps.push({ step: "mcp", host, label: labelOf(host), status: "planned", detail: "would register the solumbe MCP server" });
    return finish(steps, apply);
  }
  if (wanted.length) {
    const done = await solumbe(["install", "--host", wanted.join(","), "--canvas", canvasUrl, "--json"]);
    /** @type {any} */
    let answer = null;
    try {
      answer = JSON.parse(done.stdout);
    } catch {
      // handled per host below
    }
    for (const host of wanted) {
      const result = answer?.results?.find((/** @type {any} */ candidate) => candidate.host === host);
      const failed = !done.ok || !result || /fail|error/i.test(String(result.status));
      steps.push({
        step: "mcp",
        host,
        label: labelOf(host),
        status: failed ? "failed" : "installed",
        detail: String(result?.detail ?? (done.stderr || "no answer from solumbe install").trim().slice(0, 300)),
      });
    }
  }
  return finish(steps, apply);
}

/**
 * @param {SetupStep[]} steps
 * @param {boolean} applied
 */
function finish(steps, applied) {
  const WORDS = {
    present: "already set up",
    planned: "to do",
    installed: "done",
    failed: "FAILED",
    unavailable: "not possible",
    "not-found": "not on this machine",
  };
  return {
    ok: !steps.some((step) => step.status === "failed"),
    applied,
    steps,
    summary: steps
      .filter((step) => step.status !== "not-found")
      .map((step) => `${step.label}: ${WORDS[step.status]}${step.status === "failed" ? ` (${step.detail})` : ""}`),
  };
}
