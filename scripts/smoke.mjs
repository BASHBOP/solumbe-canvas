#!/usr/bin/env node
// Packaging smoke test: does the Node the app ships actually run the canvas?
//
// Starts the server the way the desktop shell does (that Node, SOLUMBE_CANVAS_APP=1,
// stdin held open), asks it the three things the app needs to work, then closes
// stdin and checks the server leaves, which is how the app stops it.
//
//   node scripts/smoke.mjs [path-to-node]     default: the one fetch-node wrote for this machine

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.SMOKE_PORT ?? 7899);
const url = `http://127.0.0.1:${PORT}`;

function bundledNode() {
  const dir = path.join(root, "src-tauri", "binaries");
  const found = fs.existsSync(dir) ? fs.readdirSync(dir).find((name) => /^node-[\w-]+(\.exe)?$/.test(name)) : null;
  if (!found) throw new Error("no bundled Node in src-tauri/binaries. Run `npm run app:node` first.");
  return path.join(dir, found);
}

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const node = process.argv[2] ?? bundledNode();
  const child = spawn(node, [path.join(root, "src", "cli.js"), "serve", "--repo", path.join(root, "fixtures", "sample-repo"), "--port", String(PORT)], {
    cwd: root,
    env: { ...process.env, SOLUMBE_CANVAS_APP: "1" },
    stdio: ["pipe", "ignore", "inherit"],
  });
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });

  try {
    /** @type {any} */
    let health = null;
    for (let attempt = 0; attempt < 80 && !health && !exited; attempt += 1) {
      health = await fetch(`${url}/health`)
        .then((response) => response.json())
        .catch(() => null);
      if (!health) await sleep(250);
    }
    if (!health?.ok) throw new Error("the server did not answer /health");
    if (health.app !== true) throw new Error("/health did not report app: true");

    const ingest = await fetch(`${url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request: "fix the session cookie in auth middleware", source: "smoke" }),
    }).then((response) => response.json());
    if (!ingest.ok || !ingest.id) throw new Error(`/ingest refused the request: ${JSON.stringify(ingest)}`);

    const tree = await fetch(`${url}/workspace/tree`).then((response) => response.json());
    if (!tree.ok || !tree.files.includes("src/auth/session.js"))
      throw new Error(`/workspace/tree did not list the fixture: ${JSON.stringify(tree).slice(0, 200)}`);

    const page = await fetch(`${url}/`).then((response) => response.text());
    if (!page.includes('id="frame"')) throw new Error("the page was not served");

    // Closing stdin is how the app says stop.
    child.stdin.end();
    for (let attempt = 0; attempt < 40 && !exited; attempt += 1) await sleep(250);
    if (!exited) throw new Error("the server was still running 10 seconds after its stdin closed");
    console.log(`smoke ok: ${path.basename(node)} served ${health.repo}, took a request, listed ${tree.total} files, and stopped when asked`);
  } finally {
    if (!exited) child.kill();
  }
}

main().catch((error) => {
  console.error(`smoke: ${error?.message ?? error}`);
  process.exitCode = 1;
});
