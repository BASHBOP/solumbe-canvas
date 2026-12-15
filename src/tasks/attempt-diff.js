import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runGit } from "../git.js";

const exec = promisify(execFile);
const patchBudget = 1024 * 1024;

/** Capture worktree contents without moving HEAD or changing the user's index. @param {string} repo */
export async function startAttemptDiff(repo) {
  const objects = await runGit(["rev-parse", "--path-format=absolute", "--git-path", "objects"], repo);
  const index = await runGit(["rev-parse", "--path-format=absolute", "--git-path", "index"], repo);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-attempt-"));
  const env = {
    ...process.env,
    GIT_INDEX_FILE: path.join(dir, "index"),
    GIT_OBJECT_DIRECTORY: path.join(dir, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
    GIT_LITERAL_PATHSPECS: "1",
  };
  const git = async (/** @type {string[]} */ args) =>
    (await exec("git", ["-c", "core.hooksPath=" + path.join(dir, "hooks"), ...args], { cwd: repo, env, timeout: 30000, maxBuffer: patchBudget })).stdout;
  const close = () => fs.rm(dir, { recursive: true, force: true });
  async function tree() {
    await fs.copyFile(index, env.GIT_INDEX_FILE).catch(async (error) => {
      if (error.code !== "ENOENT") throw error;
      await git(["read-tree", "--empty"]);
    });
    await git(["-c", "core.splitIndex=false", "add", "-A", "--", "."]);
    return (await git(["write-tree"])).trim();
  }
  try {
    await fs.mkdir(env.GIT_OBJECT_DIRECTORY);
    const before = await tree();
    return {
      close,
      /** Run the packaged gate on the captured index, including untracked files. @param {string} base */
      async gate(base) {
        const cli = createRequire(import.meta.url).resolve("@bashbop/solumbe/src/cli.js");
        const args = [cli, "gate", ".", "--base", base, "--staged", "--json"];
        const { stdout } = await exec(process.execPath, args, { cwd: repo, env, timeout: 90000, maxBuffer: 8 * patchBudget }).catch((problem) => {
          if (problem.code === 1 && problem.stdout) return { stdout: problem.stdout };
          throw problem;
        });
        const result = JSON.parse(stdout);
        if (!result.ok || !["PASS", "WARN", "FAIL"].includes(result.verdict) || result.subject?.baseSha !== base || result.subject?.treeSha !== before)
          throw new Error("Solumbe did not return a verdict for the captured task diff.");
        return {
          base,
          tree: before,
          verdict: result.verdict,
          evaluatedAt: result.generatedAt,
          checks: result.checks.map((/** @type {{name:string,status:string,summary:string}} */ check) => ({
            name: check.name,
            status: check.status,
            summary: check.summary,
          })),
        };
      },
      async finish() {
        const after = await tree();
        const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"];
        const rows = (await git([...args, "--numstat", "-z", before, after])).split("\0").filter(Boolean);
        const statuses = (await git([...args, "--name-status", "-z", before, after])).split("\0");
        const files = [];
        let remaining = patchBudget;
        for (const [i, row] of rows.entries()) {
          const [added, deleted, ...parts] = row.split("\t");
          const file = parts.join("\t");
          if (statuses[2 * i + 1] !== file) throw new Error("Inconsistent attempt file list");
          let patch = null;
          if (added !== "-" && remaining > 0 && i < 200) {
            const output = await git([...args, before, after, "--", file]).catch(() => null);
            if (output !== null && Buffer.byteLength(output) <= remaining) {
              patch = output;
              remaining -= Buffer.byteLength(output);
            }
          }
          files.push({
            path: file,
            status: statuses[2 * i],
            added: added === "-" ? null : Number(added),
            deleted: deleted === "-" ? null : Number(deleted),
            patch,
          });
        }
        return { files };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
