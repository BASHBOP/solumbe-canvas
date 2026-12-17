#!/usr/bin/env node
// Put both macOS builds of @napi-rs/canvas in node_modules, for a universal app.
//
// pdfjs-dist renders PDF pages with @napi-rs/canvas, whose native binary is an
// optional dependency per platform. npm installs only the one for the machine it
// runs on, so a universal app built on Apple silicon would ship without the Intel
// binary. This fetches each macOS package at the version and integrity the
// lockfile pins, checks the tarball's sha512 before anything is kept, and then
// loads the canvas under each architecture's Node when fetch-node has written it.
//
//   node scripts/fetch-canvas-darwin.mjs
//
// Run it after `npm ci`, which removes packages it did not install itself.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** npm's architecture name, the slice lipo reports, and the Node fetch-node writes for it. */
const SLICES = [
  { npm: "arm64", lipo: "arm64", node: "node-aarch64-apple-darwin" },
  { npm: "x64", lipo: "x86_64", node: "node-x86_64-apple-darwin" },
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function download(/** @type {string} */ url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** @param {string} file */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

async function install(/** @type {string} */ name, /** @type {{ version: string, resolved: string, integrity: string }} */ locked) {
  const dir = path.join(root, "node_modules", name);
  const manifest = path.join(dir, "package.json");
  if (fs.existsSync(manifest) && readJson(manifest).version === locked.version) {
    console.log(`${name}@${locked.version} is already in node_modules`);
    return dir;
  }

  const [algorithm, expected] = locked.integrity.split("-", 2);
  if (algorithm !== "sha512" || !expected) throw new Error(`${name} has no sha512 integrity in package-lock.json`);
  console.log(`downloading ${locked.resolved}`);
  const bytes = await download(locked.resolved);
  const actual = crypto.createHash("sha512").update(bytes).digest("base64");
  if (actual !== expected) throw new Error(`integrity mismatch for ${name}@${locked.version}. Nothing was kept.`);

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-darwin-"));
  try {
    const archive = path.join(work, "package.tgz");
    fs.writeFileSync(archive, bytes);
    execFileSync("tar", ["-xzf", archive, "-C", work]);
    const unpacked = path.join(work, "package");
    if (readJson(path.join(unpacked, "package.json")).version !== locked.version) throw new Error(`${name} unpacked at another version`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.cpSync(unpacked, dir, { recursive: true });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  console.log(`${name}@${locked.version} (integrity checked) written to ${path.relative(root, dir)}`);
  return dir;
}

async function main() {
  if (process.platform !== "darwin") throw new Error("this prepares a macOS bundle; run it on a Mac, which has lipo");
  const lock = readJson(path.join(root, "package-lock.json")).packages ?? {};
  const canvas = lock["node_modules/@napi-rs/canvas"];
  if (!canvas) throw new Error("package-lock.json does not include @napi-rs/canvas");

  for (const slice of SLICES) {
    const name = `@napi-rs/canvas-darwin-${slice.npm}`;
    const locked = lock[`node_modules/${name}`];
    if (!locked?.resolved || !locked.integrity) throw new Error(`package-lock.json does not pin ${name}`);
    if (canvas.optionalDependencies?.[name] !== locked.version)
      throw new Error(`@napi-rs/canvas wants ${name}@${canvas.optionalDependencies?.[name]}, the lockfile pins ${locked.version}`);

    const dir = await install(name, locked);
    const binary = path.join(dir, `skia.darwin-${slice.npm}.node`);
    const archs = execFileSync("lipo", ["-archs", binary], { encoding: "utf8" }).trim();
    if (archs !== slice.lipo) throw new Error(`${path.relative(root, binary)} is ${archs}, not ${slice.lipo}`);

    // Load it the way pdfjs-dist does, under the Node the app ships for this slice.
    const node = path.join(root, "src-tauri", "binaries", slice.node);
    if (!fs.existsSync(node)) {
      console.log(`skipped the ${slice.lipo} load check: ${path.relative(root, node)} is missing. Run fetch-node first.`);
      continue;
    }
    const loaded = execFileSync(
      "arch",
      [`-${slice.lipo}`, node, "-e", 'const c = require("@napi-rs/canvas").createCanvas(2, 2); c.getContext("2d"); console.log(process.arch)'],
      { cwd: root, encoding: "utf8" },
    ).trim();
    if (loaded !== slice.npm) throw new Error(`the ${slice.lipo} load check ran as ${loaded}`);
    console.log(`@napi-rs/canvas loads and draws under ${slice.lipo} Node`);
  }
}

main().catch((error) => {
  console.error(`fetch-canvas-darwin: ${error?.message ?? error}`);
  process.exitCode = 1;
});
