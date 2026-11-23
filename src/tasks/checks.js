import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

/** @param {string} repo */
export async function requiredChecks(repo) {
  const config = await fs.readFile(path.join(repo, ".solumbe", "canvas-checks.json"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (config !== null) {
    const commands = JSON.parse(config).commands;
    if (
      !Array.isArray(commands) ||
      !commands.length ||
      commands.length > 20 ||
      commands.some(
        (command) => !Array.isArray(command) || !command.length || command.some((arg) => typeof arg !== "string" || !arg.length || arg.includes("\0")),
      )
    )
      throw new Error("canvas-checks.json needs a commands array of executable and argument lists");
    return /** @type {string[][]} */ (commands);
  }
  const manifest = await fs.readFile(path.join(repo, "package.json"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const scripts = JSON.parse(manifest).scripts ?? {};
  const names = scripts.quality ? ["quality"] : ["lint", "typecheck", "test"].filter((name) => scripts[name]);
  return names.map((name) => ["npm", "run", name]);
}

/** @param {string[]} command */
async function checkInvocation(command) {
  const [bin, ...args] = command;
  if (process.platform !== "win32" || !/^npm(?:\.cmd)?$/i.test(bin)) return { bin, args };

  // Windows npm installs a batch shim. Call the underlying JS CLI with Node
  // so project arguments never pass through shell interpolation.
  for (const directory of [path.dirname(process.execPath), ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)]) {
    const cli = path.join(directory, "node_modules", "npm", "bin", "npm-cli.js");
    if (path.isAbsolute(cli) && (await fs.stat(cli).catch(() => null))?.isFile()) {
      return { bin: process.execPath, args: [cli, ...args] };
    }
  }
  throw new Error("Could not find npm on PATH. Install Node.js with npm to run project checks.");
}

/** @param {string} cwd @param {string[]} command */
export async function runCheck(cwd, command) {
  const { bin, args } = await checkInvocation(command);
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, timeout: 300000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        command,
        cwd,
        exitCode: error ? (error.code ?? null) : 0,
        passed: !error,
        elapsedMs: Date.now() - started,
        output: [stdout, stderr, error?.message].filter(Boolean).join("\n").slice(-16000),
      });
    });
  });
}
