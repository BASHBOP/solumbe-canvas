import fs from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fingerprint } from "./fingerprint.js";
import { runCheck } from "./checks.js";

/** @param {string} output */
function failedTests(output) {
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n/)
    .map((line) => line.trim());
  const names = lines.filter((line) => /^(?:not ok \d+\s*-?\s*|[✖×●]\s+|FAIL(?:ED)?\s+)/i.test(line) && !/^✖ (?:fail \d+|failing tests:)$/i.test(line));
  const diagnostic = lines.find((line) => /(?:AssertionError|Error:|Exception:)/.test(line) && !line.startsWith("Error: Command failed"));
  return [...new Set(names.length ? names : [diagnostic || "npm test exited unsuccessfully"])].slice(0, 8).map((name) => name.slice(0, 350));
}

/** @param {string} checkout @param {(id:string)=>string|null|undefined} findWorktree */
export function createTestWatcher(checkout, findWorktree) {
  let root = "repo";
  let repo = checkout;
  /** @type {{ tests:string[], output:string } | null} */
  let failure = null;
  let enabled = false;
  let controller = new AbortController();
  let lastDigest = "";
  let message = "Off";
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** @type {Promise<void> | undefined} */
  let active;
  const status = () => ({ enabled, message, root, failure });

  /** @param {AbortSignal} signal */
  async function inspect(signal) {
    function current() {
      signal.throwIfAborted();
    }
    const snapshot = await fingerprint(repo);
    current();
    if (snapshot.digest === lastDigest) return;
    lastDigest = snapshot.digest;
    failure = null;
    const manifest = JSON.parse(await fs.readFile(path.join(repo, "package.json"), "utf8"));
    if (!manifest.scripts?.test) throw new Error("Define an npm test script to watch this repository.");
    current();
    message = "Running npm test";
    const result = await runCheck(repo, ["npm", "run", "test"], signal);
    current();
    if ((await fingerprint(repo)).digest !== snapshot.digest) {
      lastDigest = "";
      return;
    }
    current();
    if (result.passed) {
      message = "Tests passed";
      return;
    }
    if (typeof result.exitCode !== "number" || result.exitCode <= 0)
      throw new Error("Test runner could not finish. Check the npm installation and test timeout.");
    message = "Tests failed";
    failure = { tests: failedTests(result.output), output: stripVTControlCharacters(result.output).trim().slice(-8000) };
  }

  function schedule() {
    if (!enabled || active) return;
    const { signal } = controller;
    active = inspect(signal)
      .catch((error) => {
        if (!signal.aborted) message = String(error.message ?? error).slice(0, 500);
      })
      .finally(() => {
        active = undefined;
        if (enabled) timer = setTimeout(schedule, 5000);
      });
  }

  function stop() {
    enabled = false;
    controller.abort();
    clearTimeout(timer);
    message = "Off";
    failure = null;
  }

  return {
    status,
    /** @param {boolean} value @param {string} [target] */
    set(value, target = "repo") {
      if (typeof value !== "boolean") throw Object.assign(new Error("enabled must be a boolean"), { status: 400 });
      if (value === enabled && (!value || root === target)) return status();
      if (value) {
        const directory = target === "repo" ? checkout : /^run_\w+$/.test(target) && findWorktree(target);
        if (!directory) throw Object.assign(new Error("The selected workspace is unavailable."), { status: 400 });
        stop();
        repo = directory;
        root = target;
        controller = new AbortController();
        enabled = true;
        lastDigest = "";
        message = "Watching";
        schedule();
      } else stop();
      return status();
    },
    close() {
      stop();
      return active;
    },
  };
}
