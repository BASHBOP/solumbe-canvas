import fs from "node:fs";
import path from "node:path";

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
