#!/usr/bin/env node
// Packaging smoke test: does the Node the app ships actually run the canvas?
//
// Starts the server the way the desktop shell does (that Node, SOLUMBE_CANVAS_APP=1,
// stdin held open), asks it the three things the app needs to work, then closes
// stdin and checks the server leaves, which is how the app stops it.
//
//   node scripts/smoke.mjs [path-to-node]     default: the one fetch-node wrote for this machine

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { requiredChecks, runCheck } from "../src/tasks/checks.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtime = path.resolve(process.argv[3] ?? root);
const PORT = Number(process.env.SMOKE_PORT ?? 7899);
const url = `http://127.0.0.1:${PORT}`;

function bundledNode() {
  const dir = path.join(root, "src-tauri", "binaries");
  const found = fs.existsSync(dir) ? fs.readdirSync(dir).find((name) => /^node-[\w-]+(\.exe)?$/.test(name)) : null;
  if (!found) throw new Error("no bundled Node in src-tauri/binaries. Run `npm run app:node` first.");
  return path.join(dir, found);
}

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} route @param {RequestInit} [options] */
function request(route, options = {}) {
  return fetch(url + route, { ...options, headers: { connection: "close", ...options.headers } });
}

async function main() {
  const node = process.argv[2] ?? bundledNode();
  const repo = path.join(root, "fixtures", "sample-repo");
  const [command] = await requiredChecks(repo);
  if (!command) throw new Error("The smoke fixture does not declare a project check.");
  const check = await runCheck(repo, command);
  if (!check.passed) throw new Error(`The project check failed: ${check.output}`);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-smoke-"));
  const child = spawn(node, [path.join(runtime, "src", "cli.js"), "serve", "--repo", repo, "--port", String(PORT)], {
    cwd: root,
    env: { ...process.env, SOLUMBE_CANVAS_APP: "1", SOLUMBE_CANVAS_DATA_DIR: dataDir },
    stdio: ["pipe", "ignore", "inherit"],
  });
  let exited = false;
  let exitDetail = "";
  let step = "server startup";
  child.on("exit", (code, signal) => {
    exited = true;
    exitDetail = ` (server exited: ${signal ?? code})`;
  });

  try {
    /** @type {any} */
    let health = null;
    for (let attempt = 0; attempt < 80 && !health && !exited; attempt += 1) {
      health = await request("/health")
        .then((response) => response.json())
        .catch(() => null);
      if (!health) await sleep(250);
    }
    if (!health?.ok) throw new Error("the server did not answer /health");
    if (health.app !== true) throw new Error("/health did not report app: true");

    step = "request ingestion";
    const ingest = await request("/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: "where is the auth middleware", source: "smoke" }),
    }).then((response) => response.json());
    if (!ingest.ok || !ingest.id) throw new Error(`/ingest refused the request: ${JSON.stringify(ingest)}`);

    step = "packaged file search";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await request("/events", { signal: controller.signal });
      let matched = false;
      let stream = "";
      for await (const chunk of response.body) {
        stream += Buffer.from(chunk).toString("utf8");
        const events = stream
          .split("\n\n")
          .slice(0, -1)
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)));
        const execution = events.find((event) => event.id === ingest.id && event.stage === "execute");
        if (!execution) continue;
        const match = execution.data.output?.matches?.[0];
        if (match?.path !== "src/auth/middleware.js" || !match.reasons.length) throw new Error("Expected a ranked middleware file");
        matched = true;
        break;
      }
      if (!matched) throw new Error("Search ended without a middleware match");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    step = "packaged task gate";
    execFileSync(node, ["--test", path.join(root, "tests", "packaged-gate.test.js")], {
      env: { ...process.env, CANVAS_TEST_RUNTIME: runtime },
      stdio: "inherit",
    });
    step = "workspace tree";
    const tree = await request("/workspace/tree").then((response) => response.json());
    if (!tree.ok || !tree.files.includes("src/auth/session.js"))
      throw new Error(`/workspace/tree did not list the fixture: ${JSON.stringify(tree).slice(0, 200)}`);

    step = "workspace page";
    const page = await request("/").then((response) => response.text());
    if (!page.includes('id="frame"')) throw new Error("the page was not served");

    step = "durable task";
    const task = await request("/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: "Check the packaged task store", mutationId: "smoke-task" }),
    }).then((response) => response.json());
    if (task.task?.state !== "draft" || !fs.existsSync(path.join(dataDir, "workspace.sqlite")))
      throw new Error("the packaged runtime did not save a draft task");

    // Closing stdin is how the app says stop.
    step = "server shutdown";
    child.stdin.end();
    for (let attempt = 0; attempt < 40 && !exited; attempt += 1) await sleep(250);
    if (!exited) throw new Error("the server was still running 10 seconds after its stdin closed");
    console.log(
      `smoke ok: ${path.basename(node)} served ${health.repo}, took a request, listed ${tree.total} files, saved a task, ran a project check, and stopped when asked`,
    );
  } catch (error) {
    throw new Error(`${step}: ${error.cause?.message ?? error.message}${exitDetail}`, { cause: error });
  } finally {
    if (!exited) child.kill();
    for (let attempt = 0; attempt < 40 && !exited; attempt += 1) await sleep(100);
    if (exited) fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`smoke: ${error?.message ?? error}`);
  process.exitCode = 1;
});
