// Whether each coding agent is ready to launch: installed, which version, and
// signed in. Every answer comes from running the agent's own CLI; where an
// agent has no safe way to report something, the answer is null ("not
// checked"), never a guess.
//
// Also describes what a launched agent may do, read from the same command
// line agents.js builds, so the description cannot drift from the launch.

import { execFile } from "node:child_process";
import path from "node:path";

import { AGENTS, AGENT_NAMES, agentArgs, cursorFlavor, resolveAgentBin } from "./agents.js";

/** A CLI that has not answered in this long is reported as not answering. */
export const STATUS_TIMEOUT_MS = 10_000;

/** What to do when an agent is missing or signed out. */
const HINTS = {
  claude: {
    install: "Install Claude Code, then check again.",
    signIn: "Run `claude auth login` in a terminal, or add an Anthropic key under Analysis and agent keys.",
  },
  codex: {
    install: "Run `npm install -g @openai/codex`, then check again.",
    signIn: "Run `codex login` in a terminal, or add an OpenAI key under Analysis and agent keys.",
  },
  copilot: { install: "Run `npm install -g @github/copilot`, then check again.", signIn: "Run `copilot login` in a terminal if a launch is refused." },
  cursor: {
    install: "Install Grok Build (`grok`) or Cursor's `cursor-agent`, then check again.",
    signIn: "Sign in to the Cursor or Grok Build CLI in a terminal if a launch is refused.",
  },
};

/**
 * @typedef {import('./agents.js').AgentName} AgentName
 * @typedef {"grok" | "cursor-agent"} CursorFlavor
 * @typedef {{ code: number|null, stdout: string, stderr: string, error: string|null }} CommandResult
 * @typedef {(bin: string, args: string[]) => Promise<CommandResult>} RunCommand
 * @typedef {{ resolveBin?: (agent: AgentName) => string|null, run?: RunCommand, flavor?: (bin: string) => CursorFlavor }} CheckOptions
 */

/**
 * Run a CLI and collect what it printed. A CLI installed under nvm is a Node
 * script, so its own directory and this Node go on PATH.
 * @type {RunCommand}
 */
export function runCommand(bin, args) {
  return new Promise((resolve) => {
    const env = { ...process.env, PATH: [path.dirname(bin), path.dirname(process.execPath), process.env.PATH ?? ""].filter(Boolean).join(path.delimiter) };
    execFile(bin, args, { env, timeout: STATUS_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
      const failed = error && code === null ? (error.killed ? "did not answer in time" : String(error.message)) : null;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), error: failed });
    });
  });
}

/** The first non-empty line, without a trailing full stop. */
const firstLine = (/** @type {string} */ text) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/\.$/, "") ?? null;

/**
 * Sign-in state from an agent's own status command.
 * @param {AgentName} agent
 * @param {string} bin
 * @param {RunCommand} run
 * @returns {Promise<{ signedIn: boolean|null, method: string|null, error: string|null }>}
 */
async function signIn(agent, bin, run) {
  if (agent === "claude") {
    const result = await run(bin, ["auth", "status", "--json"]);
    if (result.error) return { signedIn: null, method: null, error: result.error };
    try {
      const status = JSON.parse(result.stdout);
      if (typeof status.loggedIn !== "boolean") throw new Error("no loggedIn field");
      const method = status.loggedIn && status.authMethod && status.authMethod !== "none" ? String(status.authMethod) : null;
      return { signedIn: status.loggedIn, method, error: null };
    } catch {
      return { signedIn: null, method: null, error: "`claude auth status` did not print the expected JSON" };
    }
  }
  if (agent === "codex") {
    const result = await run(bin, ["login", "status"]);
    if (result.error) return { signedIn: null, method: null, error: result.error };
    const text = `${result.stdout}\n${result.stderr}`;
    if (/not logged in/i.test(text) || result.code !== 0) return { signedIn: false, method: null, error: null };
    const using = /logged in using (.+)/i.exec(text);
    return { signedIn: /logged in/i.test(text) ? true : null, method: using ? using[1].trim() : null, error: null };
  }
  // Copilot has no status command. Cursor's `cursor-agent status` starts a
  // login flow when it is signed out, so it is never run from here. Neither
  // sign-in is checked.
  return { signedIn: null, method: null, error: null };
}

/**
 * What a launched agent may do, read from the command line agents.js builds.
 * @param {AgentName} agent
 * @param {CursorFlavor} [flavor] which Cursor CLI is installed
 * @returns {{ edits: boolean, commands: string[]|null, sandbox: string|null, approvalPolicy?: string, capabilities?: string }}
 *   commands: the shell commands it may run, or null when the agent decides
 *   sandbox: what limits the commands the agent decides on
 */
export function agentAccess(agent, flavor = "cursor-agent") {
  const args = agentArgs(agent, { prompt: "", model: null, cwd: ".", flavor });
  if (agent === "claude") {
    const commands = args.map((arg) => /^Bash\((.+):\*\)$/.exec(arg)?.[1]).filter((value) => typeof value === "string");
    return { edits: args.includes("acceptEdits"), commands, sandbox: null };
  }
  if (agent === "copilot") {
    const allowed = args.find((arg) => arg.startsWith("--allow-tool=")) ?? "";
    const tools = allowed.slice("--allow-tool=".length).split(",");
    const commands = tools.map((tool) => /^shell\((.+)\)$/.exec(tool)?.[1]).filter((value) => typeof value === "string");
    return { edits: tools.includes("write"), commands, sandbox: null };
  }
  if (agent === "cursor" && flavor === "grok") return { edits: args.includes("--always-approve"), commands: null, sandbox: "Grok Build's own sandbox" };
  if (agent === "cursor") return { edits: args.includes("--force"), commands: null, sandbox: args.includes("--sandbox") ? "Cursor's sandbox" : null };
  const mode = args[args.indexOf("--sandbox") + 1] ?? null;
  return {
    edits: mode === "workspace-write",
    commands: null,
    sandbox: mode ? `Codex's ${mode} sandbox` : null,
    approvalPolicy: args.includes('approval_policy="never"') ? "never" : "unknown",
    capabilities: "unverified",
  };
}

/**
 * One agent's readiness.
 * @param {AgentName} agent
 * @param {CheckOptions} [options]
 */
export async function checkAgent(agent, options = {}) {
  const resolveBin = options.resolveBin ?? ((/** @type {AgentName} */ name) => resolveAgentBin(name));
  const run = options.run ?? runCommand;
  const bin = resolveBin(agent);
  const flavor = agent === "cursor" && bin ? (options.flavor ?? ((/** @type {string} */ file) => cursorFlavor(file)))(bin) : undefined;
  const base = { name: agent, label: AGENTS[agent].label, access: agentAccess(agent, flavor) };
  if (!bin)
    return { ...base, installed: false, path: null, version: null, signedIn: null, method: null, ready: false, error: null, hint: HINTS[agent].install };
  const [versionResult, login] = await Promise.all([run(bin, ["--version"]), signIn(agent, bin, run)]);
  const version = versionResult.error ? null : firstLine(versionResult.stdout || versionResult.stderr);
  const error = versionResult.error ?? login.error;
  const unchecked = login.signedIn === null && (agent === "copilot" || agent === "cursor");
  const hint = login.signedIn === false || unchecked ? HINTS[agent].signIn : null;
  return { ...base, installed: true, path: bin, version, signedIn: login.signedIn, method: login.method, ready: login.signedIn === true, error, hint };
}

/**
 * Every agent's readiness, checked in parallel.
 * @param {CheckOptions & { now?: () => number }} [options]
 */
export async function checkAgents(options = {}) {
  const agents = await Promise.all(AGENT_NAMES.map((agent) => checkAgent(agent, options)));
  return { checkedAt: (options.now ?? Date.now)(), agents };
}
