import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { runGit } from "../git.js";

/** @param {string} repo @param {string} remote @param {string} branch */
export async function fetchBase(repo, remote, branch) {
  // FETCH_HEAD and ordinary tracking refs are shared by every linked worktree.
  const ref = "refs/solumbe/fetch/" + crypto.randomUUID();
  try {
    await runGit(["check-ref-format", "refs/heads/" + branch], repo);
    await runGit(["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--", remote, "refs/heads/" + branch + ":" + ref], repo);
    return await runGit(["rev-parse", "--verify", ref + "^{commit}"], repo);
  } catch (error) {
    throw new Error("Could not fetch task base " + remote + "/" + branch + ": " + /** @type {Error} */ (error).message);
  } finally {
    await runGit(["update-ref", "-d", ref], repo);
  }
}

/** @param {string} repo @param {string} workspaceId @param {string} [root] */
export async function startWorkspace(repo, workspaceId, root = path.join(os.homedir(), ".solumbe", "worktrees", path.basename(repo))) {
  const remote = await runGit(["config", "--get", "--default", "origin", "solumbe.baseRemote"], repo);
  let branch = await runGit(["config", "--get", "--default", "", "solumbe.baseBranch"], repo);
  if (!branch) {
    const head = await runGit(["ls-remote", "--symref", "--", remote, "HEAD"], repo).catch((error) => {
      throw new Error("Could not resolve task base on " + remote + ": " + error.message);
    });
    branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(head)?.[1] ?? "";
    if (!branch) throw new Error("Could not resolve the remote default branch on " + remote + ". Configure solumbe.baseBranch.");
  }
  const commit = await fetchBase(repo, remote, branch);
  const worktree = path.join(root, workspaceId);
  await fs.mkdir(root, { recursive: true });
  await runGit(["worktree", "add", "-b", "canvas/" + workspaceId, worktree, commit], repo);
  return { remote, branch, commit, workspaceId, worktree };
}
