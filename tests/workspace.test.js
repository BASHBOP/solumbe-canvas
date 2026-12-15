import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startAttemptDiff } from "../src/tasks/attempt-diff.js";
import { createCanvasServer } from "../src/server/index.js";
import { MAX_TEXT_BYTES, WorkspaceError, createWorkspace, newFileDiff, resolveInside, statusLetter } from "../src/workspace.js";

// The smallest valid PNG: one transparent pixel.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const git = (/** @type {string} */ cwd, /** @type {string[]} */ ...args) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

/** A repository with one commit and then one of every kind of change. */
function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-workspace-")));
  const write = (/** @type {string} */ file, /** @type {string|Buffer} */ content) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  };
  git(dir, "init", "-q", "-b", "main");
  write("README.md", "# Title\n\nOne line.\n");
  write("src/keep.js", "export const keep = 1;\n");
  write("src/gone.js", "export const gone = 1;\n");
  write("shot.png", PNG);
  write(".gitignore", "ignored/\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");

  write("README.md", "# Title\n\nOne line.\nA second line.\n");
  fs.rmSync(path.join(dir, "src/gone.js"));
  write("src/new.js", "export const fresh = 1;\nexport const more = 2;\n");
  write("shot.png", Buffer.concat([PNG, Buffer.from([0])]));
  write("evidence/01.png", PNG);
  write("data.bin", Buffer.from([1, 0, 2, 0]));
  write("drawing.svg", "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>\n");
  write("ignored/secret.txt", "not listed\n");
  return { dir, write, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const rejectsWith = (/** @type {number} */ status) => (/** @type {any} */ error) => error instanceof WorkspaceError && error.status === status;

test("statusLetter reduces git's two letters to one", () => {
  assert.equal(statusLetter("??"), "?");
  assert.equal(statusLetter(" M"), "M");
  assert.equal(statusLetter("MM"), "M");
  assert.equal(statusLetter("A "), "A");
  assert.equal(statusLetter(" D"), "D");
  assert.equal(statusLetter("R "), "R");
});

test("newFileDiff writes an untracked file as an all-added diff", () => {
  assert.equal(newFileDiff("a.txt", "one\ntwo\n"), "diff --git a/a.txt b/a.txt\nnew file\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n");
  assert.match(newFileDiff("a.txt", "one"), /\+one\n\\ No newline at end of file\n$/);
  assert.doesNotMatch(newFileDiff("empty.txt", ""), /@@/);
});

test("tree lists tracked and untracked files with their status, and leaves ignored ones out", async () => {
  const repo = makeRepo();
  try {
    const tree = await createWorkspace({ repo: repo.dir }).tree("repo");
    assert.equal(tree.branch, "main");
    assert.equal(tree.truncated, false);
    for (const file of ["README.md", "src/keep.js", "src/new.js", "evidence/01.png", "drawing.svg"]) assert.ok(tree.files.includes(file), `${file} is listed`);
    assert.ok(!tree.files.some((file) => file.startsWith("ignored/")), "ignored files are not listed");
    assert.ok(!tree.files.some((file) => file.startsWith(".git/")), ".git is not listed");
    assert.equal(tree.status["README.md"], "M");
    assert.equal(tree.status["src/gone.js"], "D");
    assert.equal(tree.status["src/new.js"], "?");
    assert.equal(tree.status["src/keep.js"], undefined);
  } finally {
    repo.cleanup();
  }
});

test("changes counts lines, and says null where nothing was counted", async () => {
  const repo = makeRepo();
  try {
    const { files, base } = await createWorkspace({ repo: repo.dir }).changes("repo");
    const byPath = Object.fromEntries(files.map((file) => [file.path, file]));
    assert.equal(base, "HEAD");
    assert.deepEqual(byPath["README.md"], { path: "README.md", status: "M", added: 1, deleted: 0, image: false });
    assert.deepEqual(byPath["src/gone.js"], { path: "src/gone.js", status: "D", added: 0, deleted: 1, image: false });
    assert.deepEqual(byPath["src/new.js"], { path: "src/new.js", status: "?", added: 2, deleted: 0, image: false });
    assert.deepEqual(byPath["shot.png"], { path: "shot.png", status: "M", added: null, deleted: null, image: true });
    assert.deepEqual(byPath["data.bin"], { path: "data.bin", status: "?", added: null, deleted: null, image: false });
    assert.equal(byPath["src/keep.js"], undefined, "an unchanged file is not a change");
  } finally {
    repo.cleanup();
  }
});

test("diff gives a unified diff for tracked, deleted and untracked files, and none for binaries", async () => {
  const repo = makeRepo();
  try {
    const workspace = createWorkspace({ repo: repo.dir });
    const modified = await workspace.diff("repo", "README.md");
    assert.match(modified.diff ?? "", /^\+A second line\.$/m);
    assert.equal(modified.status, "M");

    const deleted = await workspace.diff("repo", "src/gone.js");
    assert.match(deleted.diff ?? "", /^-export const gone = 1;$/m);

    const untracked = await workspace.diff("repo", "src/new.js");
    assert.match(untracked.diff ?? "", /^@@ -0,0 \+1,2 @@$/m);

    assert.deepEqual(
      [await workspace.diff("repo", "shot.png"), await workspace.diff("repo", "data.bin")].map((answer) => [answer.binary, answer.diff, answer.image]),
      [
        [true, null, true],
        [true, null, false],
      ],
    );
  } finally {
    repo.cleanup();
  }
});

test("file reads text, image bytes and the committed version", async () => {
  const repo = makeRepo();
  try {
    const workspace = createWorkspace({ repo: repo.dir });
    const text = await workspace.file("repo", "README.md");
    assert.equal(text.kind, "text");
    assert.equal(text.kind === "text" && text.content, "# Title\n\nOne line.\nA second line.\n");

    const before = await workspace.file("repo", "README.md", { rev: "head" });
    assert.equal(before.kind === "text" && before.content, "# Title\n\nOne line.\n");

    const image = await workspace.file("repo", "shot.png");
    assert.equal(image.kind, "image");
    assert.equal(image.kind === "image" && image.type, "image/png");
    assert.equal(image.kind === "image" && image.bytes.length, PNG.length + 1);
    const imageBefore = await workspace.file("repo", "shot.png", { rev: "head" });
    assert.ok(imageBefore.kind === "image" && imageBefore.bytes.equals(PNG), "rev=head gives the committed bytes");

    const gone = await workspace.file("repo", "src/gone.js", { rev: "head" });
    assert.equal(gone.kind === "text" && gone.content, "export const gone = 1;\n");

    // SVG can carry script, so it only ever comes back as text.
    const svg = await workspace.file("repo", "drawing.svg");
    assert.equal(svg.kind, "text");
  } finally {
    repo.cleanup();
  }
});

test("file refuses binaries, missing files, unknown revisions and marks long text as truncated", async () => {
  const repo = makeRepo();
  try {
    const workspace = createWorkspace({ repo: repo.dir });
    await assert.rejects(workspace.file("repo", "data.bin"), rejectsWith(415));
    await assert.rejects(workspace.file("repo", "nope.txt"), rejectsWith(404));
    await assert.rejects(workspace.file("repo", "src"), rejectsWith(404));
    await assert.rejects(workspace.file("repo", "src/new.js", { rev: "head" }), rejectsWith(404));
    await assert.rejects(workspace.file("repo", "README.md", { rev: "main~1" }), rejectsWith(400));

    repo.write("long.txt", "x".repeat(MAX_TEXT_BYTES + 10));
    const long = await workspace.file("repo", "long.txt");
    assert.equal(long.kind === "text" && long.truncated, true);
    assert.equal(long.kind === "text" && long.content.length, MAX_TEXT_BYTES);
    assert.equal(long.kind === "text" && long.size, MAX_TEXT_BYTES + 10);
  } finally {
    repo.cleanup();
  }
});

test("a path cannot leave the root, by dots, by an absolute path, by a symlink or into .git", async () => {
  const repo = makeRepo();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "secret.txt"), "outside\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repo.dir, "link.txt"));
    fs.symlinkSync(outside, path.join(repo.dir, "linkdir"));
    const workspace = createWorkspace({ repo: repo.dir });

    for (const bad of ["../secret.txt", "src/../../secret.txt", "/etc/passwd", "C:\\Windows\\win.ini", "", "a\0b"]) {
      await assert.rejects(workspace.file("repo", bad), rejectsWith(400), `${JSON.stringify(bad)} is refused`);
    }
    for (const bad of ["link.txt", "linkdir/secret.txt", ".git/config", "src/.GIT/config"]) {
      await assert.rejects(workspace.file("repo", bad), rejectsWith(403), `${bad} is refused`);
      await assert.rejects(workspace.diff("repo", bad), rejectsWith(403), `${bad} is refused for a diff`);
    }
    assert.throws(() => resolveInside(repo.dir, 42), rejectsWith(400));
    assert.deepEqual(resolveInside(repo.dir, "./src//keep.js"), { rel: "src/keep.js", full: path.join(repo.dir, "src/keep.js") });
  } finally {
    repo.cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a root is the repository or a run's worktree, never a directory a caller names", async () => {
  const repo = makeRepo();
  try {
    const workspace = createWorkspace({ repo: repo.dir, worktree: (id) => (id === "run_abc_001" ? repo.dir : null), worktrees: () => ["run_abc_001"] });
    assert.equal((await workspace.tree("run_abc_001")).root, "run_abc_001");
    assert.equal((await workspace.tree(null)).root, "repo");
    await assert.rejects(workspace.tree("run_missing"), rejectsWith(404));
    await assert.rejects(workspace.tree(repo.dir), rejectsWith(400));
    await assert.rejects(workspace.tree("../other"), rejectsWith(400));
    assert.deepEqual(
      (await workspace.roots()).map((root) => [root.root, root.branch]),
      [
        ["repo", "main"],
        ["run_abc_001", "main"],
      ],
    );
  } finally {
    repo.cleanup();
  }
});

test("a repository with no commit yet still lists and diffs its files", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-empty-")));
  try {
    git(dir, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    const workspace = createWorkspace({ repo: dir });
    const changes = await workspace.changes("repo");
    assert.equal(changes.base, "empty tree (no commit yet)");
    assert.deepEqual(changes.files, [{ path: "a.txt", status: "?", added: 1, deleted: 0, image: false }]);
    assert.match((await workspace.diff("repo", "a.txt")).diff ?? "", /^\+one$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a directory that is not a repository is answered, not crashed on", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-plain-")));
  try {
    const workspace = createWorkspace({
      repo: dir,
      git: async () => Promise.reject(new Error("fatal: not a git repository (or any of the parent directories): .git")),
    });
    await assert.rejects(workspace.tree("repo"), rejectsWith(409));
    assert.equal(await workspace.branch(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** GET with headers fetch will not let a test set (Host, Sec-Fetch-Site). */
function rawGet(/** @type {number} */ port, /** @type {string} */ target, /** @type {Record<string, string>} */ headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: target, method: "GET", headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the server serves the workspace to its own page and refuses everyone else", async () => {
  const repo = makeRepo();
  const canvas = createCanvasServer({ repo: repo.dir, app: true });
  const { url, port } = await canvas.listen({ port: 0 });
  try {
    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.branch, "main");
    assert.equal(health.app, true);

    const roots = await (await fetch(`${url}/workspace/roots`)).json();
    assert.deepEqual(roots.roots, [{ root: "repo", label: path.basename(repo.dir), branch: "main" }]);

    const tree = await (await fetch(`${url}/workspace/tree?root=repo`)).json();
    assert.equal(tree.ok, true);
    assert.ok(tree.files.includes("src/new.js"));

    const changes = await (await fetch(`${url}/workspace/changes`)).json();
    assert.ok(changes.files.some((/** @type {any} */ file) => file.path === "README.md" && file.added === 1));

    const diff = await (await fetch(`${url}/workspace/diff?path=README.md`)).json();
    assert.match(diff.diff, /\+A second line\./);

    const text = await (await fetch(`${url}/workspace/file?path=README.md&rev=head`)).json();
    assert.equal(text.content, "# Title\n\nOne line.\n");

    const image = await fetch(`${url}/workspace/file?path=evidence/01.png`);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.equal(image.headers.get("x-content-type-options"), "nosniff");
    assert.equal(image.headers.get("content-security-policy"), "default-src 'none'");
    assert.ok(Buffer.from(await image.arrayBuffer()).equals(PNG));

    const svg = await fetch(`${url}/workspace/file?path=drawing.svg`);
    assert.match(svg.headers.get("content-type") ?? "", /^application\/json/, "an SVG is returned as text in JSON, never as an image");

    for (const [target, status] of /** @type {[string, number][]} */ ([
      ["/workspace/file?path=../../etc/passwd", 400],
      ["/workspace/file?path=.git/config", 403],
      ["/workspace/file?path=data.bin", 415],
      ["/workspace/file?path=nope.txt", 404],
      ["/workspace/tree?root=/etc", 400],
      ["/workspace/tree?root=run_nope", 404],
      ["/workspace/nothing", 404],
    ])) {
      const response = await fetch(`${url}${target}`);
      assert.equal(response.status, status, target);
      assert.equal((await response.json()).ok, false);
    }

    const local = { host: `127.0.0.1:${port}` };
    assert.equal((await rawGet(port, "/workspace/tree", { host: "evil.example" })).status, 403, "a rebound Host is refused");
    assert.equal((await rawGet(port, "/workspace/tree", { ...local, origin: "http://evil.example" })).status, 403, "another origin is refused");
    assert.equal(
      (await rawGet(port, "/workspace/file?path=evidence/01.png", { ...local, "sec-fetch-site": "cross-site" })).status,
      403,
      "a cross-site image load is refused",
    );
    assert.equal((await rawGet(port, "/workspace/tree", { ...local, "sec-fetch-site": "same-site" })).status, 403, "another port on this machine is refused");
    assert.equal((await rawGet(port, "/workspace/tree", { ...local, origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" })).status, 200);
  } finally {
    await canvas.close();
    repo.cleanup();
  }
});

test("the server reads a launched run's worktree through the agent manager", async () => {
  const repo = makeRepo();
  const manager = /** @type {any} */ ({
    worktreeRoot: repo.dir,
    status: () => ({ enabled: true, running: 0, limit: 2, available: {} }),
    stopAll() {},
    worktree: (/** @type {string} */ id) => (id === "run_x_001" ? repo.dir : null),
    worktrees: () => ["run_x_001"],
  });
  const canvas = createCanvasServer({ repo: repo.dir, agentManager: manager });
  const { url } = await canvas.listen({ port: 0 });
  try {
    const roots = await (await fetch(`${url}/workspace/roots`)).json();
    assert.deepEqual(
      roots.roots.map((/** @type {any} */ root) => root.root),
      ["repo", "run_x_001"],
    );
    const changes = await (await fetch(`${url}/workspace/changes?root=run_x_001`)).json();
    assert.equal(changes.root, "run_x_001");
    assert.ok(changes.files.length > 0);
  } finally {
    await canvas.close();
    repo.cleanup();
  }
});

test("repository overview uses documented purpose with a local source and handles undocumented repos", async () => {
  const repo = makeRepo();
  try {
    const workspace = createWorkspace({ repo: repo.dir });
    repo.write("README.md", "# Tool\n\n[![build](badge.svg)](https://example.org)\n\nProcesses **event** records.\n\n## Installation\nRun setup.");
    assert.deepEqual(await workspace.overview(), { source: "README.md", description: "Processes event records." });
    repo.write("README.md", "# Tool\n\n## Installation\nRun setup.");
    repo.write("package.json", JSON.stringify({ description: "Exports events." }));
    assert.deepEqual(await workspace.overview(), { source: "package.json", description: "Exports events." });
    repo.write("package.json", "{");
    repo.write("pyproject.toml", '[project]\nname = "tool"\ndescription = "Checks events."\n');
    assert.deepEqual(await workspace.overview(), { source: "pyproject.toml", description: "Checks events." });
    fs.unlinkSync(path.join(repo.dir, "pyproject.toml"));
    assert.match((await workspace.overview()).description, /JavaScript package/);
    fs.unlinkSync(path.join(repo.dir, "package.json"));
    assert.equal((await workspace.overview()).source, null);
  } finally {
    repo.cleanup();
  }
});

test("attempt diffs isolate follow-up edits to tracked and untracked files without staging them", async (t) => {
  const { dir, write, cleanup } = makeRepo();
  t.after(cleanup);
  git(dir, "add", "README.md");
  const index = git(dir, "ls-files", "--stage");
  const capture = await startAttemptDiff(dir);
  try {
    write("README.md", "# Title\n\nOne line.\nA replacement line.\n");
    write("src/new.js", "updated untracked file\n");
    write("ignored/secret.txt", "still ignored\n");
    const { files } = await capture.finish();
    assert.deepEqual(
      files.map((file) => [file.path, file.status, file.added, file.deleted]),
      [
        ["README.md", "M", 1, 1],
        ["src/new.js", "M", 1, 2],
      ],
    );
    assert.match(files[0].patch, /^-A second line\.$/m);
    assert.deepEqual(git(dir, "ls-files", "--stage"), index);
  } finally {
    await capture.close();
  }
});
