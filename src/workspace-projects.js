import fs from "node:fs";
import crypto from "node:crypto";
import { registeredWorktrees } from "./worktree-paths.js";
import path from "node:path";

/** @type {Map<string,Map<string,any>>} */
const displayCache = new Map();
/** @param {string} dataDir @param {string} repo @param {string} scope @param {boolean} [display] */
export function projectScope(dataDir, repo, scope, display = false) {
  if (typeof scope !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(scope)) throw new Error("Invalid window");
  const entries = read(path.join(dataDir, "scope-" + scope + ".json"))?.repositories;
  if (!Array.isArray(entries) || !entries.includes(real(repo))) throw new Error("Workspace unavailable");
  const key = JSON.stringify([dataDir, scope, repo, entries]);
  const cached = displayCache.get(key);
  if (display && cached) return cached;
  const projects = new Map();
  for (const folder of entries) {
    if (typeof folder !== "string" || !path.isAbsolute(folder) || real(folder) !== folder) continue;
    const trees = registeredWorktrees(folder);
    if (!trees.some((tree) => tree.dir === folder && !tree.bare)) continue;
    const id = crypto.hash("sha256", folder);
    const common = real(path.join(trees[0].dir, ".git"));
    if (!common) continue;
    projects.set(id, { id, name: path.basename(folder), folder, primary: crypto.hash("sha256", common) });
  }
  if (![...projects.values()].some((project) => project.folder === real(repo))) throw new Error("Unknown workspace repository");
  if (displayCache.size >= 32) displayCache.clear();
  displayCache.set(key, projects);
  return projects;
}

/** @param {string} file @returns {any} */
function read(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** @param {string} folder */
function real(folder) {
  try {
    return fs.realpathSync(folder);
  } catch {
    return null;
  }
}

/**
 * The other folders of the desktop workspace this repository is open in: the last workspace file, else the
 * app's own project list. Read at each launch, so a project added a minute ago is there.
 * @param {string} repo
 * @param {string} dataDir where the desktop app keeps state.json
 * @returns {string[]}
 */
export function workspaceSiblings(repo, dataDir) {
  const state = read(path.join(dataDir, "state.json"));
  const file = typeof state?.last_workspace === "string" ? state.last_workspace : null;
  const lists = [
    { base: file ? path.dirname(file) : "/", entries: file ? read(file)?.repositories : null },
    { base: "/", entries: state?.projects?.repositories },
  ];
  const own = real(repo);
  for (const { base, entries } of lists) {
    if (!Array.isArray(entries)) continue;
    const folders = entries.map((entry) => (typeof entry === "string" ? real(path.resolve(base, entry)) : null));
    if (!folders.includes(own)) continue;
    // A comma or bracket would be read as part of a permission rule, so such a folder is left out.
    return [...new Set(folders.filter((folder) => folder !== null && folder !== own && !/[,()*?[\]{}]/.test(folder)))].map(String);
  }
  return [];
}
