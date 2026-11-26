import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("./scan.mjs", import.meta.url));

/** @param {string} repo */
export function createRepositoryChecks(repo) {
  const checks = new Map(["bouncer", "aiglare"].map((tool) => [tool, /** @type {Record<string, any>} */ ({ tool, state: "Not run" })]));
  const controller = new AbortController();
  return {
    list: () => [...checks.values()],
    /** @param {string} tool */
    start(tool) {
      const check = checks.get(tool);
      if (!check) throw Object.assign(new Error("Unknown repository check"), { status: 400 });
      if (check.state === "Running") return;
      checks.set(tool, { tool, state: "Running" });
      execFile(
        process.execPath,
        [worker, tool],
        { cwd: repo, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, signal: controller.signal },
        (error, stdout, stderr) => {
          const checkedAt = new Date().toISOString();
          try {
            if (error) throw new Error(error.killed ? "Scan timed out." : stderr.trim() || error.message);
            checks.set(tool, { tool, checkedAt, ...JSON.parse(stdout) });
          } catch (problem) {
            checks.set(tool, { tool, checkedAt, state: "Scan error", summary: String(problem instanceof Error ? problem.message : problem).slice(0, 1000) });
          }
        },
      );
    },
    close: () => controller.abort(),
  };
}
