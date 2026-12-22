import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { pullRequestChecks, runCheck } from "./checks.js";
import { fetchBase } from "./task-base.js";
import { fingerprint } from "./fingerprint.js";

const exec = promisify(execFile);
const scanner = fileURLToPath(new URL("../checks/scan.mjs", import.meta.url));

/** @param {string} remote */
function githubRepo(remote) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?$/i.exec(remote.trim());
  if (!match) throw new Error("The task needs a GitHub origin and an authenticated GitHub CLI to open a draft PR.");
  return match[1].replace(/\.git$/, "");
}

/** @param {string} repo @param {any} detail @param {string} workspaceId @param {() => Promise<void>} checkApproval */
export async function publishDraft(repo, detail, workspaceId, checkApproval) {
  const run = detail.runs.at(-1);
  const environment = { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" };
  /** @param {string} bin @param {string[]} args @param {NodeJS.ProcessEnv} [env] */
  async function command(bin, args, env = environment) {
    const result = await exec(bin, args, { cwd: repo, env, timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
    return result.stdout.trim();
  }
  if ((await command("git", ["symbolic-ref", "--short", "HEAD"])) !== "canvas/" + workspaceId) throw new Error("The task worktree branch changed.");
  const gitRemote = detail.base?.remote ?? "origin";
  const remote = githubRepo(await command("git", ["remote", "get-url", gitRemote]));
  if (githubRepo(await command("git", ["remote", "get-url", "--push", "--all", gitRemote])) !== remote)
    throw new Error(gitRemote + " has a different push destination.");
  const snapshot = await fingerprint(repo);
  if (detail.task.state === "blocked" && snapshot.digest !== run.input.context.snapshot.digest)
    throw new Error("The failed run changed the worktree. Review the new changes before opening a draft PR.");
  const reports = ["## Project checks"];
  for (const check of await pullRequestChecks(repo, snapshot.commands)) {
    const result = await runCheck(repo, check);
    const label = check.map((arg) => (arg.startsWith(repo + path.sep) ? path.relative(repo, arg) : arg === process.execPath ? "node" : arg)).join(" ");
    if (!result.passed) throw new Error("PR blocked: " + label + " failed.\n" + result.output.slice(-3000));
    reports.push("- " + label + ": passed");
  }
  await checkApproval();
  if ((await fingerprint(repo)).digest !== snapshot.digest) throw new Error("PR blocked: worktree changed during checks. Review the changes and retry.");
  const base = detail.base?.branch ?? (await command("gh", ["repo", "view", remote, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]));
  const baseHead = await fetchBase(repo, gitRemote, base);
  const firstRun = detail.runs.find((/** @type {any} */ item) => item.purpose === "execution" && item.outcome?.worktree);
  const startingHead = detail.base?.commit ?? firstRun?.input?.context?.snapshot?.head ?? snapshot.head;
  if ((await command("git", ["merge-base", baseHead, startingHead])) !== startingHead)
    throw new Error("The task starting commit is outside " + gitRemote + "/" + base + ". Review the base before publishing.");
  const prior = detail.linkedPr;
  if (prior && (prior.repository?.toLowerCase() !== remote.toLowerCase() || prior.base !== base || !prior.branch || !prior.commit))
    throw new Error("Cannot verify the linked PR branch and base. Inspect the existing PR before publishing.");
  const branch = prior?.branch ?? "solumbe/" + detail.task.id;
  if (detail.task.state === "blocked") reports.push("", "The latest agent run failed. Its starting worktree snapshot was preserved.");
  reports.push("", "## Outstanding findings");
  for (const tool of ["bouncer", "aiglare"]) {
    try {
      const scan = JSON.parse(await command(process.execPath, [scanner, tool]));
      reports.push("", "### " + tool, scan.state + " · " + scan.summary, ...(scan.warnings ?? []));
      for (const item of scan.findings)
        if (!["green", "pass"].includes(item.status)) reports.push("- " + [item.status, item.title, item.detail, item.note].filter(Boolean).join(" · "));
    } catch {
      reports.push("", "### " + tool, "Scan unavailable. Review required.");
    }
  }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "solumbe-draft-"));
  try {
    // Capture the proposed tree without changing the reviewer's index, HEAD or validation fingerprint.
    const env = { ...environment, GIT_INDEX_FILE: path.join(tmp, "index"), GIT_AUTHOR_DATE: run.endedAt, GIT_COMMITTER_DATE: run.endedAt };
    await command("git", ["read-tree", "HEAD"], env);
    // Screenshots taken for the review stay out of the pull request. Anything else in those folders still goes in.
    const reviewShots = ["before", "after", "new"].flatMap((side) =>
      ["png", "jpg", "jpeg", "gif", "webp"].map((ext) => `:(exclude,glob)evidence/${side}/**/*.${ext}`),
    );
    await command("git", ["add", "-A", "--", ".", ...reviewShots], env);
    const tree = await command("git", ["write-tree"], env);
    if (!prior && tree === (await command("git", ["rev-parse", (await command("git", ["merge-base", baseHead, snapshot.head])) + "^{tree}"])))
      throw new Error("There are no changes to open as a draft PR.");
    let commit =
      tree === (await command("git", ["rev-parse", "HEAD^{tree}"]))
        ? snapshot.head
        : await command("git", ["commit-tree", tree, "-p", snapshot.head, "-m", detail.task.title], env);
    const ref = "refs/heads/" + branch;
    const published = (await command("git", ["ls-remote", "--heads", gitRemote, ref])).split(/\s/)[0];
    if (prior && !published) throw new Error("The linked PR branch is missing.");
    if (published) {
      await command("git", ["fetch", "--no-tags", gitRemote, ref]);
      const [parents, remoteTree] = (await command("git", ["show", "-s", "--format=%P|%T", published])).split("|");
      if (remoteTree === tree && (published === prior?.commit || published === commit || parents === (prior?.commit ?? snapshot.head))) commit = published;
      else if (prior && published === prior.commit) commit = await command("git", ["commit-tree", tree, "-p", published, "-m", detail.task.title], env);
      else throw new Error("The published branch changed. Review it before retrying.");
    }
    try {
      await command("git", ["merge-tree", "--write-tree", "--name-only", baseHead, commit]);
    } catch (error) {
      const problem = /** @type {any} */ (error);
      if (problem.code !== 1) throw error;
      throw new Error("PR blocked: conflicts with " + gitRemote + "/" + base + " at " + baseHead + ".\n" + problem.stdout.trim());
    }
    if ((await fingerprint(repo)).digest !== snapshot.digest) throw new Error("Worktree changed during review. Review the changes and approve again.");
    await checkApproval();
    /** @param {string} url */
    function linked(url) {
      const identity = prIdentity(url);
      if (identity.repository.toLowerCase() !== remote.toLowerCase()) throw new Error("GitHub returned a different repository.");
      return { ...identity, url, commit, branch, base, fingerprint: snapshot.digest };
    }
    async function findExisting(expectedHead = published) {
      const pulls = JSON.parse(
        await command("gh", [
          "pr",
          "list",
          "--repo",
          remote,
          "--head",
          branch,
          "--base",
          base,
          "--state",
          "all",
          "--json",
          "url,headRefOid,isCrossRepository,state,isDraft",
        ]),
      );
      const match = pulls.find((/** @type {any} */ item) => !item.isCrossRepository && (prior ? item.url === prior.url : item.headRefOid === expectedHead));
      if (match && match.state !== "OPEN") throw new Error("The linked PR is closed or merged. Reopen it or start a new task.");
      if (prior && run.input?.fromComposer && match && !match.isDraft) throw new Error("The linked PR is no longer a draft. Review it before publishing.");
      if (prior && !match) throw new Error("Cannot verify the linked PR on GitHub.");
      return match ? linked(match.url) : null;
    }
    const existing = await findExisting();
    if (existing && published === commit) return existing;
    const body = path.join(tmp, "body.md");
    const markdown = ["## Task", detail.task.title, ...detail.task.criteria.map((/** @type {string} */ item) => "- " + item), "", ...reports].join("\n");
    const limit = 64000;
    await fs.writeFile(
      body,
      markdown.length <= limit ? markdown : markdown.slice(0, limit) + "\n\nAdditional findings omitted to fit the GitHub description limit.",
    );
    await checkApproval();
    await command("git", ["push", gitRemote, commit + ":refs/heads/" + branch]);
    if (existing) return existing;
    await checkApproval();
    try {
      const url = await command("gh", [
        "pr",
        "create",
        "--draft",
        "--repo",
        remote,
        "--base",
        base,
        "--head",
        branch,
        "--title",
        detail.task.title,
        "--body-file",
        body,
      ]);
      return linked(url);
    } catch (error) {
      const recovered = await findExisting(commit);
      if (recovered) return recovered;
      throw error;
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

/** @param {string} url */
export function prIdentity(url) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(url);
  if (!match) throw new Error("GitHub did not return a pull request URL.");
  return { repository: match[1], number: Number(match[2]) };
}

/** @param {string} url */
export async function readPrState(url) {
  const { repository, number } = prIdentity(url);
  const { stdout } = await exec("gh", ["pr", "view", String(number), "--repo", repository, "--json", "state,isDraft,mergedAt,headRefOid"], {
    timeout: 15000,
    env: { ...process.env, GH_PROMPT_DISABLED: "1" },
  });
  const { state, isDraft, mergedAt, headRefOid } = JSON.parse(stdout);
  if (!["OPEN", "CLOSED", "MERGED"].includes(state)) throw new Error("GitHub returned an unknown PR state.");
  return {
    repository,
    number,
    state,
    isDraft: state === "OPEN" && isDraft === true,
    mergedAt: state === "MERGED" ? mergedAt : null,
    headRefOid: /^[a-f0-9]{40}$/i.test(headRefOid) ? headRefOid : null,
    checkedAt: new Date().toISOString(),
  };
}
