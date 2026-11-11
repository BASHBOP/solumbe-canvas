#!/usr/bin/env node
// One version, kept in step everywhere it is written, and a tag that always
// means that version.
//
// package.json is the source. src-tauri/tauri.conf.json reads it from there.
// package-lock.json, src-tauri/Cargo.toml and src-tauri/Cargo.lock each carry
// their own copy, so this script writes all of them together and `check` fails
// when any one has drifted.
//
//   node scripts/version.mjs check [vX.Y.Z]     every file agrees (and, given a tag, the tag is that version)
//   node scripts/version.mjs bump <major|minor|patch|prerelease|X.Y.Z>
//   node scripts/version.mjs tag                tag HEAD as v<version>. Local only: it never pushes.
//
// The version follows Semantic Versioning 2.0.0 (https://semver.org). What
// counts as a breaking change for this package is written down in the README.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The grammar from semver.org, with named groups. */
const SEMVER =
  /^(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)(?:-(?<pre>(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+(?<build>[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** The label a prerelease gets when none is there yet: 1.3.0-rc.0, 1.3.0-rc.1, … */
export const PRERELEASE_LABEL = "rc";

/**
 * @param {string} text
 * @returns {{ major: number, minor: number, patch: number, pre: string[], build: string|null }}
 */
export function parseVersion(text) {
  const match = SEMVER.exec(String(text).trim());
  if (!match?.groups) throw new Error(`"${text}" is not a semantic version (expected MAJOR.MINOR.PATCH, optionally -prerelease and +build)`);
  const { major, minor, patch, pre, build } = match.groups;
  return { major: Number(major), minor: Number(minor), patch: Number(patch), pre: pre ? pre.split(".") : [], build: build ?? null };
}

/** @param {{ major: number, minor: number, patch: number, pre: string[] }} version */
export const formatVersion = (version) => `${version.major}.${version.minor}.${version.patch}${version.pre.length ? `-${version.pre.join(".")}` : ""}`;

/**
 * Precedence as semver.org defines it: build metadata is ignored, and a
 * prerelease comes before the release it leads to.
 * @param {string} a
 * @param {string} b
 * @returns {-1|0|1}
 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (const key of /** @type {const} */ (["major", "minor", "patch"])) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (!left.pre.length || !right.pre.length) return left.pre.length === right.pre.length ? 0 : left.pre.length ? -1 : 1;
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const [x, y] = [left.pre[index], right.pre[index]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const [xNumeric, yNumeric] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * The next version.
 *   major / minor / patch   the usual bump; from a prerelease, the release it was leading to when that already is one
 *   prerelease              1.2.3 -> 1.2.4-rc.0, and 1.2.4-rc.0 -> 1.2.4-rc.1
 *   X.Y.Z                   exactly that, which must be higher than the current one
 * @param {string} current
 * @param {string} kind
 */
export function nextVersion(current, kind) {
  const now = parseVersion(current);
  const released = { major: now.major, minor: now.minor, patch: now.patch, pre: /** @type {string[]} */ ([]) };
  switch (kind) {
    case "major":
      // 2.0.0-rc.1 is already on its way to 2.0.0.
      if (now.pre.length && now.minor === 0 && now.patch === 0) return formatVersion(released);
      return formatVersion({ ...released, major: now.major + 1, minor: 0, patch: 0 });
    case "minor":
      if (now.pre.length && now.patch === 0) return formatVersion(released);
      return formatVersion({ ...released, minor: now.minor + 1, patch: 0 });
    case "patch":
      if (now.pre.length) return formatVersion(released);
      return formatVersion({ ...released, patch: now.patch + 1 });
    case "prerelease": {
      if (!now.pre.length) return formatVersion({ ...released, patch: now.patch + 1, pre: [PRERELEASE_LABEL, "0"] });
      const last = now.pre[now.pre.length - 1];
      const pre = /^\d+$/.test(last) ? [...now.pre.slice(0, -1), String(Number(last) + 1)] : [...now.pre, "0"];
      return formatVersion({ ...released, pre });
    }
    default: {
      const wanted = formatVersion(parseVersion(kind));
      if (compareVersions(wanted, current) <= 0) throw new Error(`${wanted} is not higher than the current version ${current}`);
      return wanted;
    }
  }
}

/** A tag is the version with a leading v, and nothing else. */
export const tagFor = (/** @type {string} */ version) => `v${version}`;

const CARGO_TOML_VERSION = /^(\[package\][\s\S]*?^version\s*=\s*")([^"]+)(")/m;
const cargoLockVersion = (/** @type {string} */ name) => new RegExp(`(\\[\\[package\\]\\]\\nname = "${name}"\\nversion = ")([^"]+)(")`);
const CARGO_NAME = /^\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m;

/**
 * Every place the version is written, with what each one says.
 * @param {string} root the repository
 * @returns {{ file: string, version: string|null }[]}
 */
export function readVersions(root) {
  const read = (/** @type {string} */ file) => fs.readFileSync(path.join(root, file), "utf8");
  const lock = JSON.parse(read("package-lock.json"));
  const cargoToml = read("src-tauri/Cargo.toml");
  const crate = CARGO_NAME.exec(cargoToml)?.[1] ?? "";
  const tauri = JSON.parse(read("src-tauri/tauri.conf.json"));
  return [
    { file: "package.json", version: JSON.parse(read("package.json")).version ?? null },
    { file: "package-lock.json", version: lock.version ?? null },
    { file: 'package-lock.json (packages[""])', version: lock.packages?.[""]?.version ?? null },
    { file: "src-tauri/Cargo.toml", version: CARGO_TOML_VERSION.exec(cargoToml)?.[2] ?? null },
    { file: "src-tauri/Cargo.lock", version: cargoLockVersion(crate).exec(read("src-tauri/Cargo.lock"))?.[2] ?? null },
    // The app's version is not a copy: it must point at package.json.
    {
      file: "src-tauri/tauri.conf.json",
      version: tauri.version === "../package.json" ? (JSON.parse(read("package.json")).version ?? null) : `${tauri.version} (must be "../package.json")`,
    },
  ];
}

/**
 * @param {string} root
 * @param {string|null} [tag] a tag the version has to match, e.g. the one a release is being built from
 * @returns {{ ok: boolean, version: string|null, problems: string[] }}
 */
export function checkVersions(root, tag = null) {
  const found = readVersions(root);
  const version = found[0].version;
  /** @type {string[]} */
  const problems = [];
  try {
    parseVersion(String(version));
  } catch (error) {
    problems.push(`package.json: ${/** @type {Error} */ (error).message}`);
  }
  for (const entry of found.slice(1)) {
    if (entry.version !== version) problems.push(`${entry.file} says ${entry.version ?? "nothing"}, package.json says ${version}`);
  }
  if (tag !== null && tag !== tagFor(String(version)))
    problems.push(`the tag is ${tag}, but the version is ${version}, so the tag should be ${tagFor(String(version))}`);
  return { ok: problems.length === 0, version, problems };
}

/**
 * Write `version` everywhere it is written. Only the version changes: each file
 * keeps its formatting.
 * @param {string} root
 * @param {string} version
 */
export function writeVersion(root, version) {
  parseVersion(version);
  const edit = (/** @type {string} */ file, /** @type {(text: string) => string} */ change) => {
    const full = path.join(root, file);
    const before = fs.readFileSync(full, "utf8");
    const after = change(before);
    if (after === before && !before.includes(`"${version}"`)) throw new Error(`could not find the version to change in ${file}`);
    fs.writeFileSync(full, after);
  };
  edit("package.json", (text) => text.replace(/^(\s*"version":\s*")[^"]+(")/m, `$1${version}$2`));
  edit("package-lock.json", (text) => {
    const lock = JSON.parse(text);
    lock.version = version;
    if (lock.packages?.[""]) lock.packages[""].version = version;
    return `${JSON.stringify(lock, null, 2)}\n`;
  });
  const crate = CARGO_NAME.exec(fs.readFileSync(path.join(root, "src-tauri/Cargo.toml"), "utf8"))?.[1] ?? "";
  edit("src-tauri/Cargo.toml", (text) => text.replace(CARGO_TOML_VERSION, `$1${version}$3`));
  edit("src-tauri/Cargo.lock", (text) => text.replace(cargoLockVersion(crate), `$1${version}$3`));
}

const git = (/** @type {string} */ root, /** @type {string[]} */ ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

/**
 * Tag HEAD as v<version>. Refuses unless that tag would be true: the files
 * agree, nothing is uncommitted, HEAD is what origin/main has, and the tag is
 * new. It creates the tag locally and never pushes.
 * @param {string} root
 */
export function createTag(root) {
  const checked = checkVersions(root);
  if (!checked.ok) throw new Error(`the version files disagree:\n  ${checked.problems.join("\n  ")}`);
  const tag = tagFor(String(checked.version));
  if (git(root, "status", "--porcelain")) throw new Error("there are uncommitted changes. A tag names a commit, so commit or stash them first.");
  git(root, "fetch", "--quiet", "--tags", "origin", "main");
  const head = git(root, "rev-parse", "HEAD");
  if (head !== git(root, "rev-parse", "origin/main")) throw new Error("HEAD is not origin/main. Release from the merged commit: git switch main && git pull.");
  if (git(root, "tag", "--list", tag)) throw new Error(`${tag} already exists. Bump the version first: node scripts/version.mjs bump <major|minor|patch>.`);
  const latest = git(root, "tag", "--list", "v*")
    .split("\n")
    .filter(Boolean)
    .map((name) => name.slice(1))
    .filter((name) => SEMVER.test(name))
    .sort(compareVersions)
    .pop();
  if (latest && compareVersions(String(checked.version), latest) <= 0) throw new Error(`${checked.version} is not higher than the newest tag v${latest}`);
  git(root, "tag", "--annotate", tag, "--message", `Solumbe Canvas ${tag}`);
  return { tag, commit: head };
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const [command, argument] = process.argv.slice(2);

  if (command === "check") {
    const outcome = checkVersions(root, argument ?? null);
    if (!outcome.ok) {
      console.error(`version check failed:\n  ${outcome.problems.join("\n  ")}`);
      process.exitCode = 1;
      return;
    }
    console.log(`version ${outcome.version}: every file agrees${argument ? `, and ${argument} is its tag` : ""}`);
    return;
  }

  if (command === "bump") {
    if (!argument) throw new Error("bump needs major, minor, patch, prerelease, or an exact version");
    const before = checkVersions(root);
    if (!before.ok) throw new Error(`fix the version files before bumping:\n  ${before.problems.join("\n  ")}`);
    const version = nextVersion(String(before.version), argument);
    writeVersion(root, version);
    console.log(`${before.version} -> ${version}`);
    console.log(
      `Next: commit this on a branch, open a pull request and merge it. Then, on main:\n  node scripts/version.mjs tag\n  git push origin ${tagFor(version)}`,
    );
    return;
  }

  if (command === "tag") {
    const { tag, commit } = createTag(root);
    console.log(`tagged ${commit.slice(0, 10)} as ${tag} (local only)`);
    console.log(`Next: git push origin ${tag}    # starts the Release workflow, which builds the installers into a draft release`);
    return;
  }

  console.log("usage: node scripts/version.mjs check [vX.Y.Z] | bump <major|minor|patch|prerelease|X.Y.Z> | tag");
  if (command) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`version: ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
}
