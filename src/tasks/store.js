import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

import { runGit } from "../git.js";

export function defaultDataDirectory() {
  if (process.env.SOLUMBE_CANVAS_DATA_DIR) return path.resolve(process.env.SOLUMBE_CANVAS_DATA_DIR);
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "com.bashbop.solumbe-canvas");
  if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "com.bashbop.solumbe-canvas");
  return path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "com.bashbop.solumbe-canvas");
}

/** @param {string} repo */
export async function repositoryIdentity(repo) {
  const resolved = await fs.realpath(repo);
  const common = await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], resolved).catch((error) => {
    if (/^fatal: not a git repository\b/i.test(error.message)) return resolved;
    throw error;
  });
  const canonical = await fs.realpath(common);
  return { id: crypto.createHash("sha256").update(canonical).digest("hex"), identity: canonical, root: resolved, name: path.basename(resolved) };
}

/** @param {{ repo: string, dataDir?: string|null }} options */
export async function createTaskStore(options) {
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && (minor < 23 || (minor === 23 && patch < 3))))
    throw new Error("Durable tasks require Node 22.23.3 or newer. Use the bundled desktop runtime or update Node.");
  const repository = await repositoryIdentity(options.repo);
  const filename = options.dataDir ? path.join(path.resolve(options.dataDir), "workspace.sqlite") : ":memory:";
  if (options.dataDir) await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const owner = crypto.randomUUID();
  const worker = new Worker(new URL("./store-worker.js", import.meta.url), {
    workerData: { filename, repository, owner, pid: process.pid },
    // The SQLite worker loads a plain JS module and needs no launcher or test-runner flags.
    execArgv: [],
  });
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
  const pending = new Map();
  let sequence = 0;
  let closed = false;
  /** @type {Error|null} */
  let failure = null;
  const rejectAll = (/** @type {Error} */ error) => {
    failure = error;
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
  };
  worker.on("message", (message) => {
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (!pending.size) worker.unref();
    if (message.error) waiting.reject(Object.assign(new Error(message.error.message), { status: message.error.status ?? 503 }));
    else waiting.resolve(message.result);
  });
  worker.on("error", rejectAll);
  worker.on("exit", (code) => {
    if (!closed || code !== 0) rejectAll(new Error(`Task storage stopped (${code}). Saved history remains on disk.`));
  });
  const call = (/** @type {string} */ method, /** @type {any} */ input = {}) => {
    if (failure) return Promise.reject(failure);
    if (closed) return Promise.reject(new Error("Task storage is closed"));
    sequence += 1;
    const id = sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.ref();
      worker.postMessage({ id, method, input });
    });
  };
  try {
    const info = await call("initialize");
    return {
      repository,
      filename,
      info,
      call,
      async close() {
        if (closed) return;
        try {
          await call("close");
        } finally {
          closed = true;
          await worker.terminate();
        }
      },
    };
  } catch (error) {
    closed = true;
    await worker.terminate();
    throw error;
  }
}
