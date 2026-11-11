import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkVersions, compareVersions, createTag, nextVersion, parseVersion, readVersions, tagFor, writeVersion } from "../scripts/version.mjs";
import { createCanvasServer, VERSION } from "../src/server/index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILES = ["package.json", "package-lock.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json"];

/** A copy of just the files that carry the version, so a test can change them. */
function copyOfVersionFiles() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-version-")));
  fs.mkdirSync(path.join(dir, "src-tauri"));
  for (const file of FILES) fs.copyFileSync(path.join(repoRoot, file), path.join(dir, file));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const git = (/** @type {string} */ cwd, /** @type {string[]} */ ...args) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });

test("parseVersion accepts semantic versions and nothing else", () => {
  assert.deepEqual(parseVersion("1.2.3"), { major: 1, minor: 2, patch: 3, pre: [], build: null });
  assert.deepEqual(parseVersion("2.0.0-rc.1+build.5"), { major: 2, minor: 0, patch: 0, pre: ["rc", "1"], build: "build.5" });
  for (const bad of ["1.2", "v1.2.3", "1.2.3.4", "01.2.3", "1.2.3-", "1.2.3-01", "latest", ""]) {
    assert.throws(() => parseVersion(bad), /not a semantic version/, `${JSON.stringify(bad)} is refused`);
  }
});

test("compareVersions orders versions the way semver.org does", () => {
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.0.1",
    "1.1.0",
    "2.0.0",
  ];
  for (let index = 1; index < ordered.length; index += 1) {
    assert.equal(compareVersions(ordered[index - 1], ordered[index]), -1, `${ordered[index - 1]} < ${ordered[index]}`);
    assert.equal(compareVersions(ordered[index], ordered[index - 1]), 1);
  }
  assert.equal(compareVersions("1.2.3+a", "1.2.3+b"), 0, "build metadata does not order versions");
  assert.deepEqual([...ordered].reverse().sort(compareVersions), ordered);
});

test("nextVersion bumps each part, and steps a prerelease toward its release", () => {
  assert.equal(nextVersion("0.1.0", "patch"), "0.1.1");
  assert.equal(nextVersion("0.1.5", "minor"), "0.2.0");
  assert.equal(nextVersion("0.9.5", "major"), "1.0.0");
  assert.equal(nextVersion("1.2.3", "prerelease"), "1.2.4-rc.0");
  assert.equal(nextVersion("1.2.4-rc.0", "prerelease"), "1.2.4-rc.1");
  assert.equal(nextVersion("1.2.4-beta", "prerelease"), "1.2.4-beta.0");
  assert.equal(nextVersion("1.2.4-rc.3", "patch"), "1.2.4", "a prerelease becomes the release it led to");
  assert.equal(nextVersion("1.3.0-rc.1", "minor"), "1.3.0");
  assert.equal(nextVersion("2.0.0-rc.1", "major"), "2.0.0");
  assert.equal(nextVersion("1.2.4-rc.1", "minor"), "1.3.0", "a patch prerelease bumped as minor moves on");
  assert.equal(nextVersion("1.2.3+build.9", "patch"), "1.2.4", "build metadata is dropped");
  assert.equal(nextVersion("1.2.3", "2.0.0-rc.1"), "2.0.0-rc.1");
  assert.throws(() => nextVersion("1.2.3", "1.2.3"), /not higher/);
  assert.throws(() => nextVersion("1.2.3", "1.2.0"), /not higher/);
  assert.throws(() => nextVersion("1.2.3", "bigger"), /not a semantic version/);
  assert.equal(tagFor("1.2.3"), "v1.2.3");
});

test("this repository's own version files agree, and the app reads its version from package.json", () => {
  const outcome = checkVersions(repoRoot);
  assert.deepEqual(outcome.problems, []);
  assert.equal(outcome.version, VERSION);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repoRoot, "src-tauri/tauri.conf.json"), "utf8")).version, "../package.json");
});

test("writeVersion changes every copy and nothing else; check catches one that drifted", () => {
  const copy = copyOfVersionFiles();
  try {
    const before = Object.fromEntries(FILES.map((file) => [file, fs.readFileSync(path.join(copy.dir, file), "utf8")]));
    const current = String(checkVersions(copy.dir).version);
    const next = nextVersion(current, "minor");
    writeVersion(copy.dir, next);
    assert.deepEqual(checkVersions(copy.dir), { ok: true, version: next, problems: [] });
    assert.ok(readVersions(copy.dir).every((entry) => entry.version === next));
    assert.deepEqual(checkVersions(copy.dir, tagFor(next)).problems, []);
    assert.match(checkVersions(copy.dir, tagFor(current)).problems[0], /the tag is .* so the tag should be/);

    // Only the version moved: each file differs from what it was in its version lines and nowhere else.
    const expected = { "package.json": 1, "package-lock.json": 2, "src-tauri/Cargo.toml": 1, "src-tauri/Cargo.lock": 1, "src-tauri/tauri.conf.json": 0 };
    for (const file of FILES) {
      const was = before[file].split("\n");
      const now = fs.readFileSync(path.join(copy.dir, file), "utf8").split("\n");
      assert.equal(now.length, was.length, `${file} kept its line count`);
      const changed = now.filter((line, index) => line !== was[index]);
      assert.equal(changed.length, expected[/** @type {keyof typeof expected} */ (file)], `${file} changed only its version`);
      for (const line of changed) assert.ok(line.includes(next), `${file}: the changed line carries the new version`);
    }

    const toml = path.join(copy.dir, "src-tauri/Cargo.toml");
    fs.writeFileSync(toml, fs.readFileSync(toml, "utf8").replace(`version = "${next}"`, 'version = "9.9.9"'));
    const drifted = checkVersions(copy.dir);
    assert.equal(drifted.ok, false);
    assert.match(drifted.problems.join("\n"), /src-tauri\/Cargo\.toml says 9\.9\.9/);

    const conf = path.join(copy.dir, "src-tauri/tauri.conf.json");
    fs.writeFileSync(conf, fs.readFileSync(conf, "utf8").replace('"../package.json"', '"1.0.0"'));
    assert.match(checkVersions(copy.dir).problems.join("\n"), /tauri\.conf\.json says 1\.0\.0 \(must be "\.\.\/package\.json"\)/);
    assert.throws(() => writeVersion(copy.dir, "not-a-version"), /not a semantic version/);
  } finally {
    copy.cleanup();
  }
});

test("createTag tags origin/main as v<version>, once, and refuses anything else", () => {
  const copy = copyOfVersionFiles();
  const origin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-origin-")));
  try {
    git(origin, "init", "-q", "--bare", "-b", "main");
    git(copy.dir, "init", "-q", "-b", "main");
    git(copy.dir, "remote", "add", "origin", origin);
    // createTag runs git itself, so the identity an annotated tag needs lives in this repository's own config. A CI runner has none.
    git(copy.dir, "config", "user.name", "test");
    git(copy.dir, "config", "user.email", "test@example.com");
    git(copy.dir, "config", "tag.gpgsign", "false");
    git(copy.dir, "add", "-A");
    git(copy.dir, "commit", "-q", "-m", "first");
    const version = String(checkVersions(copy.dir).version);

    assert.throws(() => createTag(copy.dir), /./, "nothing is on origin/main yet");
    git(copy.dir, "push", "-q", "origin", "main");

    fs.writeFileSync(path.join(copy.dir, "notes.txt"), "uncommitted\n");
    assert.throws(() => createTag(copy.dir), /uncommitted changes/);
    fs.rmSync(path.join(copy.dir, "notes.txt"));

    const made = createTag(copy.dir);
    assert.equal(made.tag, `v${version}`);
    assert.equal(git(copy.dir, "rev-parse", `${made.tag}^{commit}`).trim(), made.commit);
    assert.equal(git(copy.dir, "cat-file", "-t", made.tag).trim(), "tag", "the tag is annotated");
    assert.equal(git(origin, "tag", "--list").trim(), "", "nothing was pushed");

    assert.throws(() => createTag(copy.dir), /already exists/);

    // A commit that is not on origin/main cannot be released.
    writeVersion(copy.dir, nextVersion(version, "patch"));
    git(copy.dir, "commit", "-q", "-am", "bump");
    assert.throws(() => createTag(copy.dir), /HEAD is not origin\/main/);

    // And a version lower than the newest tag cannot be tagged.
    git(copy.dir, "push", "-q", "origin", "main");
    git(copy.dir, "tag", "-a", "v99.0.0", "-m", "later");
    assert.throws(() => createTag(copy.dir), /not higher than the newest tag v99\.0\.0/);
  } finally {
    copy.cleanup();
    fs.rmSync(origin, { recursive: true, force: true });
  }
});

test("the server reports its version on /health", async () => {
  const canvas = createCanvasServer({ repo: path.join(repoRoot, "fixtures/sample-repo") });
  const { url } = await canvas.listen({ port: 0 });
  try {
    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.version, JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")).version);
    assert.doesNotThrow(() => parseVersion(health.version));
  } finally {
    await canvas.close();
  }
});
