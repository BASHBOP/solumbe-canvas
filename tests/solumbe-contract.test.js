// The contract with solumbe.
//
// This package reaches into solumbe's library files directly
// (`@bashbop/solumbe/src/lib/*.js`). solumbe publishes no `exports` map and no
// `main`, so those are internals, not a supported API: a rename, a moved file
// or an added `exports` field would break the canvas SILENTLY, at runtime, in a
// repository whose own CI never runs these tests.
//
// So this file is the tripwire. It asserts the imports resolve, the functions
// exist, and — the part that actually matters — that what they RETURN still has
// the shape the adapter reads. An export that survives a refactor but quietly
// stops filling `.data` would pass a presence check and fail in production.
//
// When this test breaks, it is telling you solumbe moved. Read the diff on
// solumbe's side and update `src/adapters/solumbe.js`; do not relax the assertion.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { classifyRequest, inspectContext, loadSolumbe, resetSolumbe, routeRequest, selectCapability } from "../src/adapters/solumbe.js";
import { EventBus } from "../src/bus.js";
import { runPipeline } from "../src/pipeline.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/sample-repo");
const REQUEST = "fix the session cookie in auth middleware";

test("every solumbe module the adapter imports still resolves", async () => {
  resetSolumbe();
  const solumbe = await loadSolumbe();
  assert.deepEqual(Object.keys(solumbe).sort(), ["ax", "context", "impact", "mcp", "route"]);
});

test("every solumbe function the adapter calls still exists", async () => {
  const solumbe = await loadSolumbe();
  /** @type {[string, string][]} */
  const required = [
    ["impact", "generateImpact"],
    ["impact", "weightedQueryTerms"],
    ["ax", "generateAxScore"],
    ["route", "signalsFrom"],
    ["route", "generateRoute"],
    ["context", "generateContextPack"],
  ];
  for (const [module, name] of required) {
    assert.equal(typeof solumbe[module][name], "function", `solumbe.${module}.${name} is no longer a function — the adapter calls it`);
  }
  assert.ok(Array.isArray(solumbe.mcp.tools), "solumbe.mcp.tools is no longer an array — capability selection reads it");
});

test("generateImpact still returns its payload under .data with the fields the adapter reads", async () => {
  const solumbe = await loadSolumbe();
  const result = solumbe.impact.generateImpact(REQUEST, { path: repo, top: 8 });
  assert.ok(result.data, "generateImpact no longer wraps its payload in .data");
  const { data } = result;
  assert.ok(Array.isArray(data.topFiles), "data.topFiles");
  assert.ok(data.repo && typeof data.repo.name === "string", "data.repo.name");
  for (const file of data.topFiles.slice(0, 3)) {
    assert.equal(typeof file.path, "string", "topFiles[].path");
    assert.ok(Array.isArray(file.reasons), "topFiles[].reasons — the canvas renders these as evidence");
  }
});

test("generateAxScore still exposes ax and the containment sub-score", async () => {
  const solumbe = await loadSolumbe();
  const impact = solumbe.impact.generateImpact(REQUEST, { path: repo, top: 8 }).data;
  const ax = solumbe.ax.generateAxScore(REQUEST, { path: repo, top: 8, impact });
  assert.equal(typeof ax.ax, "number");
  assert.equal(typeof ax.subScores?.containment, "number", "ax.subScores.containment — signalsFrom reads it");
});

test("signalsFrom still returns the fields the context stage publishes", async () => {
  const context = await inspectContext(REQUEST, { repo });
  for (const field of ["ax", "containment", "owners", "candidates", "moduleSpread"]) {
    assert.equal(typeof context.signals[field], "number", `signals.${field}`);
  }
  // repoName is the package name, or null in a directory without one.
  assert.ok(context.signals.repoName === null || typeof context.signals.repoName === "string", "signals.repoName");
  assert.ok(Array.isArray(context.signals.riskPaths), "signals.riskPaths");
  assert.ok(Array.isArray(context.signals.evidence), "signals.evidence");
});

test("generateRoute still returns the tier, the arithmetic and the model provenance", async () => {
  const route = await routeRequest(REQUEST, { repo });
  assert.ok(["cheap", "mid", "premium"].includes(route.tier), "route.tier");
  assert.equal(route.advisory, true, "the router must keep reporting itself as advisory");
  assert.equal(typeof route.scoring.route, "number", "scoring.route");
  assert.ok(["cheap", "mid", "premium"].includes(route.scoring.baseTier), "scoring.baseTier");
  assert.ok(Array.isArray(route.scoring.bumps), "scoring.bumps");

  // The canvas draws the waterfall straight off these, so their shape is load
  // bearing, not incidental.
  assert.ok(route.scoring.steps.length >= 1, "scoring.steps");
  for (const step of route.scoring.steps) {
    assert.equal(typeof step.label, "string", "steps[].label");
    assert.equal(typeof step.to, "number", "steps[].to");
    assert.ok(step.delta === null || typeof step.delta === "number", "steps[].delta is a number or null");
  }
  assert.equal(typeof route.model.source, "string", "model.source — the canvas badges jev vs offline from this");
});

test("the MCP tool catalog still carries the names and read-only hints capability selection reads", async () => {
  const solumbe = await loadSolumbe();
  const byName = new Map(solumbe.mcp.tools.map((/** @type {any} */ tool) => [tool.name, tool]));
  // Every capability the adapter can choose must exist in the live catalog.
  for (const name of ["change_impact", "context_pack", "repo_search", "review_gate", "review_context"]) {
    assert.ok(byName.has(name), `solumbe no longer ships the ${name} tool — CAPABILITY_BY_ACTION points at it`);
  }
  for (const tool of byName.values()) {
    assert.equal(typeof tool.annotations?.readOnlyHint, "boolean", `${tool.name} lost annotations.readOnlyHint — laneFor reads it`);
  }
});

test("generateContextPack still returns primaryFiles and a labelled token estimate", async () => {
  const solumbe = await loadSolumbe();
  const { data } = solumbe.context.generateContextPack(REQUEST, { path: repo, limit: 5 });
  assert.ok(Array.isArray(data.primaryFiles), "data.primaryFiles");
  assert.ok(Array.isArray(data.commands), "data.commands");
  // The estimate must keep travelling with its method, or the canvas would be
  // printing an estimated number beside billed ones with nothing to tell them
  // apart.
  assert.equal(typeof data.tokenEstimate?.total, "number", "tokenEstimate.total");
  assert.equal(typeof data.tokenEstimate?.method, "string", "tokenEstimate.method");
});

test("weightedQueryTerms still returns a Map, which classify sorts", async () => {
  const solumbe = await loadSolumbe();
  const weighted = solumbe.impact.weightedQueryTerms(REQUEST);
  assert.ok(weighted instanceof Map, "weightedQueryTerms no longer returns a Map");
  const intent = classifyRequest(REQUEST, solumbe);
  assert.equal(intent.action, "fix");
  assert.ok(intent.topics.length > 0);
});

test("selectCapability only ever returns a name the live catalog has", async () => {
  const solumbe = await loadSolumbe();
  const context = await inspectContext(REQUEST, { repo });
  const names = new Set(solumbe.mcp.tools.map((/** @type {any} */ tool) => tool.name));
  for (const action of ["fix", "add", "migrate", "remove", "explain", "review", "change", "nonsense"]) {
    const chosen = selectCapability({ action }, context, solumbe);
    assert.ok(names.has(chosen.capability), `${action} selected ${chosen.capability}, which is not in the catalog`);
  }
});

// This one is not about solumbe moving. It is about money.
//
// TYPESAFE_API_KEY is now exported on this machine, and `generateRoute` calls
// Jev whenever a key is present and `offline` is not explicitly true. Every
// entry point in this package therefore has to pass offline deliberately. If
// one ever stops, this test spends real money on every CI run before anyone
// notices — so it fails loudly instead.
test("no canvas entry point calls a vendor unless it is explicitly told to", async (t) => {
  const realFetch = globalThis.fetch;
  /** @type {string[]} */
  const calls = [];
  globalThis.fetch = /** @type {any} */ (
    async (/** @type {any} */ input) => {
      calls.push(String(input));
      throw new Error("a test made a network call");
    }
  );
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  process.env.TYPESAFE_API_KEY ??= "test-key-not-a-real-one";

  const direct = await routeRequest(REQUEST, { repo });
  assert.equal(direct.model.source, "offline", "routeRequest must default to offline even with a key present");

  const bus = new EventBus();
  const run = await runPipeline(REQUEST, { bus, repo });
  const route = run.events.find((event) => event.stage === "route");
  assert.equal(route?.data.source, "offline", "runPipeline must default to offline even with a key present");

  assert.deepEqual(calls, [], "something in the canvas reached the network without being asked to");
});
