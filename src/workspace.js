// Read-only views of the files the canvas is watching: the repository it was
// started on, and the worktree of each run an agent was launched for.
//
// Everything here reads. Nothing writes, stages, commits or checks out. And the
// same rule the server holds for ingestion holds here: a caller cannot choose a
// directory. A root is either the word "repo" or a run id, and the server maps
// a run id to that run's worktree itself. A path inside a root is checked after
// symlinks are resolved, so a link cannot lead out of it, and `.git` is refused.

import { createRepositoryMap } from "./repository-map.js";
import { repositoryOverview } from "./repository-overview.js";
import fs from "node:fs";
import path from "node:path";

import { runGitBuffer } from "./git.js";

export const MAX_TREE_PATHS = 20_000;
export const MAX_TEXT_BYTES = 512 * 1024;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_DIFF_BYTES = 1024 * 1024;
/** Untracked files whose lines are counted for the changes list. Past this, the count is not measured. */
export const MAX_COUNTED_UNTRACKED = 200;

/**
 * Images served as images. SVG is left out on purpose: it can carry script, so
 * it is only ever returned as text.
 * @type {Record<string, string>}
 */
export const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

/** The tree git diffs against when a repository has no commit yet. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const RUN_ID = /^run_\w+$/;

export class WorkspaceError extends Error {
  /**
   * @param {number} status the HTTP status this should be answered with
   * @param {string} message
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const imageType = (/** @type {string} */ file) => IMAGE_TYPES[path.extname(file).toLowerCase()] ?? null;

/** A NUL byte in the first 8,000 bytes: the same test git uses to call a file binary. */
export const isBinary = (/** @type {Buffer} */ bytes) => bytes.subarray(0, 8000).includes(0);

/**
 * One letter per changed path, from git's two-letter porcelain code.
 * @param {string} xy
 * @returns {"?"|"D"|"A"|"R"|"M"}
 */
export function statusLetter(xy) {
  if (xy === "??") return "?";
  if (xy.includes("D")) return "D";
  if (xy.includes("A")) return "A";
  if (xy.includes("R")) return "R";
  return "M";
}

/**
 * A new file as a unified diff, so an untracked file reads like any other change.
 * @param {string} file
 * @param {string} content
 */
export function newFileDiff(file, content) {
  const header = [`diff --git a/${file} b/${file}`, "new file", "--- /dev/null", `+++ b/${file}`];
  if (!content) return `${header.join("\n")}\n`;
  const endsWithNewline = content.endsWith("\n");
  const lines = (endsWithNewline ? content.slice(0, -1) : content).split("\n");
  const body = lines.map((line) => `+${line}`);
  if (!endsWithNewline) body.push("\\ No newline at end of file");
  return `${[...header, `@@ -0,0 +1,${lines.length} @@`, ...body].join("\n")}\n`;
}

/**
 * Check a caller's path and resolve it inside `dir`. Throws unless the path,
 * after symlinks are followed, is still inside the root.
 * @param {string} dir
 * @param {unknown} relative
 * @returns {{ rel: string, full: string }}
 */
export function resolveInside(dir, relative) {
  if (typeof relative !== "string" || !relative || relative.includes("\0")) throw new WorkspaceError(400, "path is required");
  const parts = relative.split(/[\\/]+/);
  if (path.isAbsolute(relative) || /^[a-zA-Z]:/.test(relative) || parts.includes(".."))
    throw new WorkspaceError(400, "path must be relative and stay inside the root");
  if (parts.some((part) => part.toLowerCase() === ".git")) throw new WorkspaceError(403, "the .git directory is not readable from here");
  const rel = parts.filter((part) => part && part !== ".").join("/");
  if (!rel) throw new WorkspaceError(400, "path is required");

  const rootReal = fs.realpathSync(dir);
  const full = path.join(rootReal, rel);
  // A deleted file has no real path, so walk up to the nearest thing that exists.
  let probe = full;
  for (;;) {
    let real;
    try {
      real = fs.realpathSync(probe);
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) throw new WorkspaceError(404, `not found: ${rel}`);
      probe = parent;
      continue;
    }
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) throw new WorkspaceError(403, "path leads outside the root");
    break;
  }
  return { rel, full };
}

/**
 * @param {{
 *   repo: string,
 *   worktree?: (id: string) => string|null,
 *   worktrees?: () => string[],
 *   git?: (args: string[], cwd: string) => Promise<Buffer>,
 * }} options `worktree` maps a run id to its worktree, `worktrees` lists the run ids that have one
 */
export function createWorkspace(options) {
  const repo = path.resolve(options.repo);
  const worktreeOf = options.worktree ?? (() => null);
  const listWorktrees = options.worktrees ?? (() => []);
  const run = options.git ?? runGitBuffer;

  /**
   * @param {string[]} args
   * @param {string} cwd
   */
  async function git(args, cwd) {
    try {
      return await run(args, cwd);
    } catch (error) {
      const message = String(/** @type {any} */ (error)?.message ?? error);
      if (/not a git repository/i.test(message)) throw new WorkspaceError(409, "not a git repository, so there is no file list or diff to show");
      throw new WorkspaceError(500, `git failed: ${message.slice(0, 300)}`);
    }
  }
  const text = async (/** @type {string[]} */ args, /** @type {string} */ cwd) => (await git(args, cwd)).toString("utf8");

  /**
   * @param {unknown} root
   * @returns {{ root: string, dir: string }}
   */
  function locate(root) {
    if (root === undefined || root === null || root === "" || root === "repo") return { root: "repo", dir: repo };
    if (typeof root === "string" && RUN_ID.test(root)) {
      const dir = worktreeOf(root);
      if (!dir) throw new WorkspaceError(404, `no worktree for ${root}`);
      return { root, dir };
    }
    throw new WorkspaceError(400, 'root must be "repo" or a run id');
  }

  /** The branch a directory is on, or null when it is detached or not a repository. */
  const branchOf = (/** @type {string} */ dir) =>
    run(["symbolic-ref", "--short", "-q", "HEAD"], dir)
      .then((out) => out.toString("utf8").trim() || null)
      .catch(() => null);

  /** What to diff against: HEAD, or the empty tree before the first commit. */
  const baseOf = (/** @type {string} */ dir) =>
    run(["rev-parse", "--verify", "-q", "HEAD"], dir)
      .then(() => "HEAD")
      .catch(() => EMPTY_TREE);

  /**
   * Changed paths under `dir`, relative to it. git reports them from the top of
   * the repository, so a root that is a subdirectory has its prefix removed.
   * @param {string} dir
   * @returns {Promise<Map<string, "?"|"D"|"A"|"R"|"M">>}
   */
  async function statusOf(dir) {
    const prefix = (await text(["rev-parse", "--show-prefix"], dir)).trim();
    const tokens = (await text(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], dir)).split("\0");
    /** @type {Map<string, "?"|"D"|"A"|"R"|"M">} */
    const status = new Map();
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.length < 4) continue;
      const xy = token.slice(0, 2);
      // A rename or copy is followed by the path it came from.
      if (xy[0] === "R" || xy[0] === "C") index += 1;
      const file = token.slice(3);
      if (prefix && !file.startsWith(prefix)) continue;
      status.set(file.slice(prefix.length), statusLetter(xy));
    }
    return status;
  }

  return {
    map: createRepositoryMap(repo),
    async overview() {
      const entries = await fs.promises.readdir(repo, { withFileTypes: true });
      return repositoryOverview(
        entries.filter((entry) => entry.isFile()).map((entry) => entry.name),
        async (name) => {
          const found = await this.file("repo", name);
          return found.kind === "text" ? found.content : "";
        },
      );
    },
    repo,
    branch: () => branchOf(repo),

    /** The roots a caller may name: the repository, then each run that has a worktree. */
    async roots() {
      const roots = [{ root: "repo", label: path.basename(repo), branch: await branchOf(repo) }];
      for (const id of listWorktrees()) roots.push({ root: id, label: `canvas/${id}`, branch: await branchOf(/** @type {string} */ (worktreeOf(id))) });
      return roots;
    },

    /**
     * Every tracked file plus every untracked one git does not ignore.
     * @param {unknown} rootName
     */
    async tree(rootName) {
      const { root, dir } = locate(rootName);
      const listed = (await text(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], dir)).split("\0").filter(Boolean);
      const all = [...new Set(listed)].sort();
      const status = await statusOf(dir);
      return {
        root,
        branch: await branchOf(dir),
        files: all.slice(0, MAX_TREE_PATHS),
        total: all.length,
        truncated: all.length > MAX_TREE_PATHS,
        status: Object.fromEntries(status),
      };
    },

    /**
     * Changed files with their line counts. A count git did not give (a binary
     * file, or an untracked file too large or too many to read) is null.
     * @param {unknown} rootName
     */
    async changes(rootName) {
      const { root, dir } = locate(rootName);
      const status = await statusOf(dir);
      const base = await baseOf(dir);
      /** @type {Map<string, { added: number|null, deleted: number|null }>} */
      const counts = new Map();
      for (const row of (await text(["diff", "--numstat", "-z", "--no-renames", "--relative", base, "--", "."], dir)).split("\0")) {
        const [added, deleted, ...rest] = row.split("\t");
        if (!rest.length) continue;
        counts.set(rest.join("\t"), { added: added === "-" ? null : Number(added), deleted: deleted === "-" ? null : Number(deleted) });
      }
      let counted = 0;
      const files = [...status]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([file, letter]) => {
          let count = counts.get(file) ?? null;
          if (!count && letter === "?" && !imageType(file) && counted < MAX_COUNTED_UNTRACKED) {
            counted += 1;
            count = untrackedCount(path.join(dir, file));
          }
          return { path: file, status: letter, added: count?.added ?? null, deleted: count?.deleted ?? null, image: Boolean(imageType(file)) };
        });
      return { root, branch: await branchOf(dir), base: base === "HEAD" ? "HEAD" : "empty tree (no commit yet)", files };
    },

    /**
     * One file's change against HEAD as a unified diff.
     * @param {unknown} rootName
     * @param {unknown} relative
     */
    async diff(rootName, relative) {
      const { root, dir } = locate(rootName);
      const { rel, full } = resolveInside(dir, relative);
      const status = (await statusOf(dir)).get(rel) ?? null;
      const answer = { root, path: rel, status, image: Boolean(imageType(rel)), binary: false, truncated: false, diff: /** @type {string|null} */ (null) };
      if (answer.image) return { ...answer, binary: true };

      /** @type {Buffer} */
      let bytes;
      if (status === "?") {
        const content = readWorkingFile(full, rel, MAX_DIFF_BYTES * 4);
        if (isBinary(content)) return { ...answer, binary: true };
        bytes = Buffer.from(newFileDiff(rel, content.toString("utf8")));
      } else {
        bytes = await git(["diff", "--no-color", "--no-renames", "--relative", await baseOf(dir), "--", rel], dir);
        if (/^Binary files /m.test(bytes.subarray(0, 2000).toString("utf8"))) return { ...answer, binary: true };
      }
      if (bytes.length <= MAX_DIFF_BYTES) return { ...answer, diff: bytes.toString("utf8") };
      // Cut on a line boundary so the last line shown is a whole one.
      const cut = bytes.subarray(0, MAX_DIFF_BYTES);
      return { ...answer, truncated: true, diff: cut.subarray(0, cut.lastIndexOf(10) + 1).toString("utf8") };
    },

    /**
     * One file: text, or the bytes of an image. `rev: "head"` reads the committed version.
     * @param {unknown} rootName
     * @param {unknown} relative
     * @param {{ rev?: string|null }} [options]
     * @returns {Promise<{ kind: "image", root: string, path: string, type: string, bytes: Buffer } | { kind: "text", root: string, path: string, content: string, size: number, truncated: boolean }>}
     */
    async file(rootName, relative, options = {}) {
      const { root, dir } = locate(rootName);
      const { rel, full } = resolveInside(dir, relative);
      /** @type {Buffer} */
      let bytes;
      if (options.rev === "head") {
        bytes = await run(["show", `HEAD:./${rel}`], dir).catch(() => {
          throw new WorkspaceError(404, `${rel} is not in HEAD`);
        });
      } else if (options.rev) {
        throw new WorkspaceError(400, 'rev must be "head" or left out');
      } else {
        bytes = readWorkingFile(full, rel, MAX_IMAGE_BYTES);
      }
      const type = imageType(rel);
      if (type) {
        if (bytes.length > MAX_IMAGE_BYTES) throw new WorkspaceError(413, `${rel} is larger than ${MAX_IMAGE_BYTES} bytes`);
        return { kind: "image", root, path: rel, type, bytes };
      }
      if (isBinary(bytes)) throw new WorkspaceError(415, `${rel} is a binary file. Only text and PNG, JPEG, GIF or WebP images can be read.`);
      return {
        kind: "text",
        root,
        path: rel,
        content: bytes.subarray(0, MAX_TEXT_BYTES).toString("utf8"),
        size: bytes.length,
        truncated: bytes.length > MAX_TEXT_BYTES,
      };
    },
  };
}

/**
 * @param {string} full
 * @param {string} rel
 * @param {number} maxBytes
 */
function readWorkingFile(full, rel, maxBytes) {
  let stat;
  try {
    stat = fs.statSync(full);
  } catch {
    throw new WorkspaceError(404, `not found: ${rel}`);
  }
  if (!stat.isFile()) throw new WorkspaceError(404, `not a file: ${rel}`);
  if (stat.size > maxBytes) throw new WorkspaceError(413, `${rel} is larger than ${maxBytes} bytes`);
  return fs.readFileSync(full);
}

/**
 * Lines in an untracked text file, as the added count. Null when it was not read.
 * @param {string} full
 * @returns {{ added: number|null, deleted: number|null }|null}
 */
function untrackedCount(full) {
  try {
    if (fs.statSync(full).size > MAX_TEXT_BYTES) return null;
    const bytes = fs.readFileSync(full);
    if (isBinary(bytes)) return null;
    const content = bytes.toString("utf8");
    if (!content) return { added: 0, deleted: 0 };
    return { added: content.split("\n").length - (content.endsWith("\n") ? 1 : 0), deleted: 0 };
  } catch {
    return null;
  }
}
