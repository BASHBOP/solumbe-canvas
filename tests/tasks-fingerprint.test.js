import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { fingerprint } from "../src/tasks/fingerprint.js";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=Tester", "-c", "user.email=tester@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();

async function fixture(t) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "canvas-fingerprint-test-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  git(repo, "init", "-qb", "main");
  await fs.writeFile(path.join(repo, "notes.txt"), "a");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const nested = path.join(repo, "sites", "x", ".sites-checkout");
  await fs.mkdir(nested, { recursive: true });
  git(nested, "init", "-qb", "main");
  return { repo, nested };
}

const commit = async (nested, name) => {
  await fs.writeFile(path.join(nested, name), name);
  git(nested, "add", ".");
  git(nested, "commit", "-qm", name);
};

test("an untracked nested repository is fingerprinted by its HEAD", async (t) => {
  const { repo, nested } = await fixture(t);
  await commit(nested, "one");
  const first = await fingerprint(repo);
  assert.equal((await fingerprint(repo)).digest, first.digest);
  await commit(nested, "two");
  assert.notEqual((await fingerprint(repo)).digest, first.digest);
});

test("a nested repository without commits fingerprints stably", async (t) => {
  const { repo, nested } = await fixture(t);
  const first = await fingerprint(repo);
  assert.equal((await fingerprint(repo)).digest, first.digest);
  await commit(nested, "one");
  assert.notEqual((await fingerprint(repo)).digest, first.digest);
});
