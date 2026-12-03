// Run synchronous scanners outside the server's event loop.
import fs from "node:fs";
import path from "node:path";

const repo = fs.realpathSync(process.cwd());

function insideRepo(file) {
  const resolved = path.resolve(file);
  const relative = path.relative(repo, fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("Bouncer configuration refers to a path outside the connected repository.");
  }
}

async function bouncer() {
  const { loadConfig, resolveConfig } = await import("@nugehs/bouncer/src/lib/config.js");
  const { runCheck } = await import("@nugehs/bouncer/src/lib/packs.js");
  const file = path.join(repo, "bouncer.config.json");
  insideRepo(file);
  const configured = fs.existsSync(file);
  const config = configured ? loadConfig(file) : resolveConfig({}, repo);
  insideRepo(config.target.repoRoot);
  for (const dir of [...config.target.roots, ...config.docs]) insideRepo(path.resolve(config.target.repoRoot, dir));
  for (const dir of config.packDirs) insideRepo(dir);
  const { totals, findings, meta } = runCheck(config);
  const { pass, fail, unknown } = totals;
  const blocked = config.failOn.some((status) => totals[status] > 0);
  const incomplete = (!pass && !fail) || meta.missingRoots.length > 0;
  const state = blocked ? "Gate blocked" : incomplete ? "Inconclusive" : "Gate passed";
  return {
    state,
    counts: totals,
    summary: `${pass} passed · ${fail} failed · ${unknown} unknown`,
    scope: `${configured ? "Configured packs" : "Default packs"} · ${meta.packs.map((pack) => pack.id).join(", ")} · ${meta.filesScanned} files scanned`,
    warnings: [...meta.warnings, ...meta.missingRoots.map((root) => "Missing scan root: " + root)],
    findings: findings.map((finding) => ({
      status: finding.status,
      severity: finding.status === "fail" ? finding.severity : null,
      title: finding.ruleId,
      detail: finding.intent,
      note: [finding.reason, finding.status === "fail" ? finding.fix : null].filter(Boolean).join(" · "),
      evidence: finding.hits.map((hit) => ({
        path: path.relative(repo, path.resolve(config.target.repoRoot, hit.file)).split(path.sep).join("/"),
        line: hit.line,
      })),
    })),
  };
}

async function aiglare() {
  const { runAudit } = await import("@nugehs/aiglare/src/audit.js");
  const { surfaceCount, summary, gate, surfaces } = runAudit({ path: repo, ci: true });
  const guardrails = {
    confidence: "Confidence handling",
    fallback: "Fallback",
    validation: "Output validation",
    humanInLoop: "Human review",
    errorIsolation: "Error isolation",
  };
  const order = { red: 0, amber: 1, green: 2 };
  return {
    state: !surfaceCount ? "No AI surfaces found" : gate.passed ? "Gate passed" : "Gate blocked",
    counts: summary,
    summary: `${summary.red} red · ${summary.amber} amber · ${summary.green} green`,
    scope: `${surfaceCount} JS/TS AI surfaces · ${gate.blocking} blocking`,
    findings: surfaces
      .sort((a, b) => order[a.severity] - order[b.severity])
      .map((surface) => {
        const missing = Object.entries(guardrails)
          .filter(([key]) => surface.guardrails[key] === false)
          .map(([, label]) => label);
        return {
          status: surface.severity,
          severity: { red: "critical", amber: "high" }[surface.severity] ?? null,
          title: surface.file,
          detail: [surface.providerLabel, surface.sink, ...surface.sideEffects].join(" · "),
          note: missing.length ? `Guardrails not detected: ${missing.join(", ")}` : "",
          evidence: surface.evidence.map((source) => {
            const match = /^[^\r\n]*?:(\d+) ([^\r\n]*)/.exec(source);
            return { path: surface.file, line: match ? Number(match[1]) : undefined, label: match?.[2].slice(0, 100) };
          }),
        };
      }),
  };
}

try {
  const result = process.argv[2] === "bouncer" ? await bouncer() : await aiglare();
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
