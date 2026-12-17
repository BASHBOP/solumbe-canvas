#!/usr/bin/env node
// Put the Node runtime the desktop app ships with at
// src-tauri/binaries/node-<target triple>, where Tauri looks for a sidecar.
//
// The canvas server is plain Node, so the app runs it under a real Node rather
// than a compiled single binary. This downloads the official build for the
// target from nodejs.org and checks it against the release's SHASUMS256.txt
// before anything is kept. A file that does not match is deleted.
//
// universal-apple-darwin, the target of a universal macOS build, fetches both
// macOS builds and merges them with lipo into node-universal-apple-darwin. The
// two single-architecture files stay too: Tauri compiles each slice on its own
// and looks for the sidecar of that slice's triple before it bundles.
//
//   node scripts/fetch-node.mjs [target-triple]

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The Node the app ships. Bump deliberately; the test suite should pass on it first. */
export const NODE_VERSION = "22.23.3";

/** @type {Record<string, { dist: string, archive: "tar.gz"|"exe" }>} */
const TARGETS = {
  "aarch64-apple-darwin": { dist: "darwin-arm64", archive: "tar.gz" },
  "x86_64-apple-darwin": { dist: "darwin-x64", archive: "tar.gz" },
  "x86_64-unknown-linux-gnu": { dist: "linux-x64", archive: "tar.gz" },
  "aarch64-unknown-linux-gnu": { dist: "linux-arm64", archive: "tar.gz" },
  "x86_64-pc-windows-msvc": { dist: "win-x64", archive: "exe" },
  "aarch64-pc-windows-msvc": { dist: "win-arm64", archive: "exe" },
};

/** The machine's own target: from rustc when it is installed, else from Node's platform and architecture. */
function hostTriple() {
  try {
    const host = /^host: (.+)$/m.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1];
    if (host) return host;
  } catch {
    // rustc is not on PATH; fall through
  }
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "darwin") return `${arch}-apple-darwin`;
  if (process.platform === "win32") return `${arch}-pc-windows-msvc`;
  return `${arch}-unknown-linux-gnu`;
}

async function download(/** @type {string} */ url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

const UNIVERSAL = "universal-apple-darwin";
const UNIVERSAL_SLICES = ["aarch64-apple-darwin", "x86_64-apple-darwin"];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "src-tauri", "binaries");

/** True when `out` exists and its stamp names the Node this script ships. */
function current(/** @type {string} */ out) {
  const stamp = `${out}.version`;
  return fs.existsSync(out) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === NODE_VERSION;
}

/** Fetch, check and write the Node for one target triple. Returns the path it is at. */
async function fetchTriple(/** @type {string} */ triple) {
  const target = TARGETS[triple];
  if (!target) throw new Error(`no Node build is mapped for ${triple}. Known: ${[...Object.keys(TARGETS), UNIVERSAL].join(", ")}`);

  const out = path.join(outDir, `node-${triple}${target.archive === "exe" ? ".exe" : ""}`);
  const stamp = `${out}.version`;
  if (current(out)) {
    console.log(`node ${NODE_VERSION} for ${triple} is already at ${path.relative(root, out)}`);
    return out;
  }

  const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
  const name = target.archive === "exe" ? `${target.dist}/node.exe` : `node-v${NODE_VERSION}-${target.dist}.tar.gz`;
  const sums = (await download(`${base}/SHASUMS256.txt`)).toString("utf8");
  const expected = sums
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .find(([, file]) => file === name)?.[0];
  if (!expected) throw new Error(`${name} is not listed in SHASUMS256.txt for v${NODE_VERSION}`);

  console.log(`downloading ${base}/${name}`);
  const bytes = await download(`${base}/${name}`);
  const actual = crypto.createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`checksum mismatch for ${name}: expected ${expected}, got ${actual}. Nothing was kept.`);

  fs.mkdirSync(outDir, { recursive: true });
  if (target.archive === "exe") {
    fs.writeFileSync(out, bytes);
  } else {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-node-"));
    try {
      const archive = path.join(work, "node.tar.gz");
      fs.writeFileSync(archive, bytes);
      execFileSync("tar", ["-xzf", archive, "-C", work, `node-v${NODE_VERSION}-${target.dist}/bin/node`]);
      fs.copyFileSync(path.join(work, `node-v${NODE_VERSION}-${target.dist}`, "bin", "node"), out);
      fs.chmodSync(out, 0o755);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
  fs.writeFileSync(stamp, `${NODE_VERSION}\n`);
  console.log(`node ${NODE_VERSION} (sha256 ${expected.slice(0, 12)}…) written to ${path.relative(root, out)}`);
  return out;
}

/** Both macOS slices, then one fat binary made of them. */
async function fetchUniversal() {
  const slices = [];
  for (const triple of UNIVERSAL_SLICES) slices.push(await fetchTriple(triple));
  const out = path.join(outDir, `node-${UNIVERSAL}`);
  const archs = () => execFileSync("lipo", ["-archs", out], { encoding: "utf8" }).trim().split(/\s+/).sort().join(" ");
  if (current(out) && archs() === "arm64 x86_64") {
    console.log(`node ${NODE_VERSION} for ${UNIVERSAL} is already at ${path.relative(root, out)}`);
    return;
  }
  fs.rmSync(`${out}.version`, { force: true });
  execFileSync("lipo", ["-create", ...slices, "-output", out]);
  fs.chmodSync(out, 0o755);
  if (archs() !== "arm64 x86_64") throw new Error(`lipo made ${out} with ${archs()}, not arm64 and x86_64`);
  fs.writeFileSync(`${out}.version`, `${NODE_VERSION}\n`);
  console.log(`node ${NODE_VERSION} for arm64 and x86_64 merged into ${path.relative(root, out)}`);
}

async function main() {
  const triple = process.argv[2] ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTriple();
  if (triple === UNIVERSAL) await fetchUniversal();
  else await fetchTriple(triple);
}

main().catch((error) => {
  console.error(`fetch-node: ${error?.message ?? error}`);
  process.exitCode = 1;
});
