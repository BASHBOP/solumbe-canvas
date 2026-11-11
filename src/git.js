// The two ways this package runs git. Both are read-only at the call sites that
// matter for the workspace views; the agent manager also uses `runGit` to cut a
// worktree.

import { execFile } from "node:child_process";

/** Large enough for a 10 MB image out of `git show`, with room to spare. */
export const GIT_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Run git and give back its trimmed output as text.
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export function runGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim()));
      else resolve(String(stdout).trim());
    });
  });
}

/**
 * Run git and give back its output as bytes, untrimmed. For `-z` listings,
 * diffs and file contents, where trimming or decoding would change the answer.
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<Buffer>}
 */
export function runGitBuffer(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, timeout: 30_000, maxBuffer: GIT_MAX_BUFFER, encoding: "buffer" }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || error.message).trim()));
      else resolve(stdout);
    });
  });
}
