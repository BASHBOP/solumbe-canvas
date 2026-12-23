import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { maskSecrets } from "../../public/mask.js";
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

/** Resolve each required PR check explicitly, even when the project also has an aggregate quality script.
 * @param {string} repo @param {string[][]} projectChecks */
export async function pullRequestChecks(repo, projectChecks) {
  const manifest = await fs.readFile(path.join(repo, "package.json"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const scripts = JSON.parse(manifest).scripts ?? {};
  const types = ["typecheck", "type-check", "check:types", "types:check"].find((name) => scripts[name]);
  const commands = [];
  if (!scripts.lint) throw new Error("PR blocked: missing lint script in package.json.");
  commands.push(["npm", "run", "lint"]);
  if (types) commands.push(["npm", "run", types]);
  else if (await fs.stat(path.join(repo, "tsconfig.json")).catch(() => null)) {
    const compiler = path.join(repo, "node_modules", "typescript", "bin", "tsc");
    if (!(await fs.stat(compiler).catch(() => null))) throw new Error("PR blocked: install TypeScript in the task worktree to run type checks.");
    commands.push([process.execPath, compiler, "--noEmit"]);
  } else throw new Error("PR blocked: missing type-check script or tsconfig.json.");
  if (!scripts.test) throw new Error("PR blocked: missing test script in package.json.");
  commands.push(["npm", "run", "test"]);
  for (const command of projectChecks) if (!commands.some((existing) => JSON.stringify(existing) === JSON.stringify(command))) commands.push(command);
  return commands;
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

/** Keep failure names ahead of diagnostic excerpts so a large assertion cannot crowd out later failures.
 * @param {string} output */
function checkOutput(output) {
  const masked = maskSecrets(output);
  if (masked.length <= 16000) return masked;
  const lines = masked.split(/\r?\n/);
  const failures = lines.flatMap((line, index) =>
    /^\s*(?:not ok \d+\b|[✖×●]\s+|FAIL(?:ED)?\s+)/.test(line) && !/^\s*✖ (?:fail \d+|failing tests:)\s*$/.test(line) ? [index] : [],
  );
  const names = [...new Set(failures.map((index) => lines[index]))].join("\n").slice(0, 4000);
  const excerpts = failures
    .map((index) => {
      const context = [];
      for (let next = index + 1; next < Math.min(lines.length, index + 21); next++) {
        if (/^\s*(?:# Subtest:|(?:not )?ok \d+\b|[✔✖×●]\s+)/.test(lines[next])) break;
        context.push(lines[next]);
      }
      return [lines[index], ...context].join("\n").slice(0, 1200);
    })
    .join("\n\n")
    .slice(0, 7000);
  const prefix = names ? `Failure headings (bounded):\n${names}\n\nDiagnostic excerpts (bounded):\n${excerpts}\n\n` : "";
  const marker = "[Output truncated; excerpts may be incomplete. Remaining output tail follows.]\n";
  return prefix + marker + masked.slice(-(16000 - prefix.length - marker.length));
}

/** @param {string} cwd @param {string[]} command @param {AbortSignal} [signal] */
export async function runCheck(cwd, command, signal) {
  const { bin, args } = await checkInvocation(command);
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, signal, timeout: 300000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        command,
        invocation: [bin, ...args],
        source: "host-project",
        startedAt: new Date(started).toISOString(),
        endedAt: new Date().toISOString(),
        status: !error
          ? "passed"
          : ["EPERM", "EACCES", "ENOENT"].includes(String(error.code))
            ? "blocked"
            : error.killed || signal?.aborted
              ? "incomplete"
              : "failed",
        cwd,
        exitCode: error ? (error.code ?? null) : 0,
        passed: !error,
        elapsedMs: Date.now() - started,
        // Stored and shown, so masked (and stripped of colour codes) before it is kept.
        output: checkOutput([stdout, stderr, error?.message].filter(Boolean).join("\n")),
      });
    });
  });
}
