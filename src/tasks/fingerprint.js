import crypto from "node:crypto";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";

import { runGit, runGitBuffer } from "../git.js";
import { solumbeVersion } from "../adapters/solumbe.js";
import { requiredChecks } from "./checks.js";

/** @param {string} repo */
export async function fingerprint(repo) {
  const head = await runGit(["rev-parse", "--verify", "HEAD"], repo);
  const index = await runGitBuffer(["ls-files", "--stage", "-z", "--", "."], repo);
  const paths = await runGitBuffer(["ls-files", "--modified", "--deleted", "--others", "--exclude-standard", "-z", "--", "."], repo);
  const hash = crypto.createHash("sha256");
  const tool = solumbeVersion();
  const commands = await requiredChecks(repo);
  hash.update(JSON.stringify([head, tool, commands, crypto.hash("sha256", index)]));
  for (const name of [...new Set(paths.toString().split("\0").filter(Boolean))].sort()) {
    const file = path.join(repo, name);
    const stat = await fs.lstat(file).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    let content = "deleted";
    let mode = stat?.mode ?? null;
    if (stat?.isSymbolicLink()) content = await fs.readlink(file);
    else if (stat?.isFile()) {
      const digest = crypto.createHash("sha256");
      for await (const chunk of createReadStream(file)) digest.update(chunk);
      content = digest.digest("hex");
    } else if (stat?.isDirectory() && (await isNestedRepo(file))) {
      mode = 0o160000; // git's gitlink mode: directory permissions never matter
      content = await nestedHead(file);
    } else if (stat) throw new Error(`Cannot fingerprint changed repository entry: ${name}`);
    hash.update(JSON.stringify([name, mode, content]));
  }
  return { head, tool, commands, digest: hash.digest("hex") };
}

/** A nested git repository has a `.git` entry, as a directory or a gitlink file.
 * @param {string} dir */
const isNestedRepo = (dir) =>
  fs.lstat(path.join(dir, ".git")).then(
    () => true,
    () => false,
  );

/** Record a nested repository the way git records a gitlink: by its HEAD commit.
 * @param {string} dir */
const nestedHead = (dir) =>
  runGit(["rev-parse", "--verify", "HEAD"], dir).then(
    (sha) => `nested-repo:${sha}`,
    () => "nested-repo:no-head",
  );
