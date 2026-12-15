import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runGit } from "../src/git.js";
import { createRepositoryMap, explainExcerpt } from "../src/repository-map.js";
test("both map views use the same commit and exclude symlinks and inferred imports", async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), "repo-map-"));
  try {
    await runGit(["init", "-q"], repo);
    await writeFile(path.join(repo, "a.js"), 'import "./b.js"; import "c";');
    await writeFile(path.join(repo, "b.js"), "export function read(){return 1;}");
    await writeFile(path.join(repo, "c.js"), "export const unrelated=1;");
    if (process.platform !== "win32") await symlink("b.js", path.join(repo, "alias.js"));
    const commit = async () => {
      await runGit(["add", "."], repo);
      await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], repo);
    };
    await commit();
    const map = createRepositoryMap(repo);
    const snap = await map.load();
    assert.deepEqual(snap.files.find((f) => f.path === "a.js").dependencies, ["b.js"]);
    assert.ok(!snap.files.some((f) => f.path === "alias.js"));
    await writeFile(path.join(repo, "b.js"), "export const changed=true;");
    assert.match(await map.source("b.js", snap.revision), /function read/);
    await commit();
    await assert.rejects(map.source("b.js", snap.revision), /Repository changed/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
test("an AI explanation with a mismatched source citation is rejected", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => ({
    ok: true,
    json: async () =>
      String(url).endsWith("tags")
        ? { models: [{ name: "local" }] }
        : { response: JSON.stringify({ description: "Invented.", line: 3, quote: "not in the source" }) },
  }));
  await assert.rejects(explainExcerpt("export const value=1;", "a.js", 1), /matching source citation/);
});
