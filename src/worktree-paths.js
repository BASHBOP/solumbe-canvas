// Resolve from Git's registry so opening a linked checkout never nests another worktree inside it.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

/** @param {string} repo */
export function registeredWorktrees(repo) {
  try {
    const output = execFileSync("git", ["worktree", "list", "--porcelain", "-z"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return output
      .split("\0\0")
      .filter(Boolean)
      .map((record) => {
        const fields = record.split("\0");
        return {
          dir: fields[0].slice("worktree ".length),
          bare: fields.includes("bare"),
          branch: fields.find((field) => field.startsWith("branch "))?.slice(7),
        };
      });
  } catch {
    return [];
  }
}

/** @param {string} repo */
export function localWorktreeRoot(repo) {
  const first = registeredWorktrees(repo)[0];
  return path.join(first && !first.bare ? first.dir : path.resolve(repo), ".solumbe", "worktrees");
}

/** @param {string} repo @param {string} root */
export function prepareWorktreeRoot(repo, root) {
  if (path.basename(root) === "worktrees" && path.basename(path.dirname(root)) === ".solumbe") {
    for (const dir of [path.dirname(root), root]) {
      if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error("The repository worktree directory cannot be a symbolic link: " + dir);
    }
    const exclude = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], { cwd: repo, encoding: "utf8" }).trimEnd();
    const rule = "/.solumbe/worktrees/";
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    if (!fs.existsSync(exclude) || !fs.readFileSync(exclude, "utf8").split(/\r?\n/).includes(rule)) fs.appendFileSync(exclude, "\n" + rule + "\n");
  }
  fs.mkdirSync(root, { recursive: true });
}
