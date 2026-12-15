// Index regular source blobs from one commit, independently of the current worktree.
import { execFileSync } from "node:child_process";
import { generateCodeMapFromSources } from "@bashbop/solumbe/src/lib/code-map.js";
import { buildDependencyGraph } from "@bashbop/solumbe/src/lib/dependency-graph.js";
const [, , repo, revision] = process.argv;
const limits = { cwd: repo, maxBuffer: 32 * 1024 * 1024, timeout: 30000 };
const listing = execFileSync("git", ["ls-tree", "-r", "-l", "-z", revision], limits).toString().split("\0");
const blobs = [];
let eligible = 0,
  bytes = 0;
for (const entry of listing) {
  const m = /^100(?:644|755) blob ([a-f0-9]+) +([0-9]+)\t([\s\S]+)$/.exec(entry);
  if (!m || !/\.(?:[cm]?[jt]sx?|go|cs|py|java|rb|rs)$/i.test(m[3]) || /(?:^|\/)(?:vendor|node_modules|dist|target)\//.test(m[3])) continue;
  eligible++;
  const size = Number(m[2]);
  if (blobs.length >= 1000 || size > 512 * 1024 || bytes + size > 12 * 1024 * 1024) continue;
  bytes += size;
  blobs.push({ oid: m[1], path: m[3], size });
}
const data = execFileSync("git", ["cat-file", "--batch"], { ...limits, input: blobs.map((b) => b.oid + "\n").join("") });
let offset = 0;
const sources = blobs.map((b) => {
  const start = data.indexOf(10, offset) + 1;
  if (data.subarray(offset, start - 1).toString() !== b.oid + " blob " + b.size) throw Error("Invalid source blob");
  offset = start + b.size + 1;
  return { path: b.path, text: data.toString("utf8", start, offset - 1) };
});
const { files } = generateCodeMapFromSources(repo, sources, { maxSymbols: 100 });
const graph = buildDependencyGraph(files);
const nodes = files
  .filter((f) => !f.isVendor)
  .map((f) => ({
    path: f.path,
    imports: f.imports,
    exports: f.exports,
    symbols: f.symbols.map(({ type, name, line }) => ({ type, name, line })),
    dependencies: /** @type {string[]} */ ([]),
  }));
const byPath = new Map(nodes.map((n) => [n.path, n]));
for (const [to, importers] of graph.importersByPath)
  for (const [from, provenance] of importers) {
    if (provenance === "EXTRACTED" && byPath.has(to)) byPath.get(from)?.dependencies.push(to);
  }
process.stdout.write(JSON.stringify({ revision, eligible, files: nodes }));
