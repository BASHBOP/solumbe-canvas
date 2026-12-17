// The acceptance bullet: `API_KEY=sk-…` in a file the agent reads is masked on
// screen (the event stream, the live edit stream, the file view), in the stage
// log, in replay and in speech. The agent's own read is unchanged.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createAgentManager } from "../src/agents.js";
import { EventBus, readLog } from "../src/bus.js";
import { replayLog } from "../src/replay.js";
import { createCanvasServer } from "../src/server/index.js";
import { MASK } from "../public/mask.js";

const SECRET = "sk-ant-FAKE0000111122223333444455556666";
const BEARER = "FAKEbearer0000111122223333";
const LINE = `const API_KEY = "${SECRET}";`;

/** A child process whose output the test writes by hand, so it can look at the server mid-run. */
function heldChild() {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  const stdin = [];
  child.stdin.on("data", (/** @type {Buffer} */ chunk) => stdin.push(chunk.toString("utf8")));
  child.kill = () => {
    child.stdout.end();
    setImmediate(() => child.emit("close", null, "SIGTERM"));
  };
  child.say = (/** @type {any} */ line) => child.stdout.write(JSON.stringify(line) + "\n");
  child.finish = () => {
    child.stdout.end();
    child.stdout.on("end", () => setImmediate(() => child.emit("close", 0, null)));
    child.stdout.resume();
  };
  child.stdin_ = stdin;
  return child;
}

async function firstEvent(/** @type {string} */ url, /** @type {(data: any) => boolean} */ wanted = () => true) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });
  const reader = /** @type {any} */ (response.body).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 8000;
  try {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (const chunk of buffer.split("\n\n").slice(0, -1)) {
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (line && wanted(JSON.parse(line.slice(6)))) return { data: JSON.parse(line.slice(6)), raw: buffer };
      }
    }
    throw new Error("timed out waiting for an event");
  } finally {
    controller.abort();
  }
}
// Built at runtime so no literal key header sits in the repository (fixtures are fake).
const PK = ["PRIVATE", "KEY"].join(" ");

test("a secret the agent reads is masked on screen, in the stage log, in replay and in speech, and the files are unchanged", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mask-e2e-"));
  const repo = path.join(tmp, "repo");
  const trees = path.join(tmp, "trees");
  const worktree = path.join(trees, "run_mask1");
  for (const dir of [repo, worktree]) {
    fs.mkdirSync(path.join(dir, "config"), { recursive: true });
    fs.writeFileSync(path.join(dir, "config", "settings.js"), `${LINE}\nexport default API_KEY;\n`);
    fs.writeFileSync(path.join(dir, ".env"), `API_KEY=${SECRET}\n`);
  }
  const logPath = path.join(tmp, "stages.jsonl");
  const bus = new EventBus({ logPath, buffer: 1000 });
  const child = heldChild();
  const manager = createAgentManager({
    bus,
    repo,
    worktreeRoot: trees,
    resolveBin: (agent) => `/bin/${agent}`,
    mcpConfig: () => '{"mcpServers":{}}',
    linkDeps: () => 0,
    git: async (args) => (args[0] === "status" ? "" : args[0] === "rev-parse" ? "abc1234" : ""),
    spawnImpl: /** @type {any} */ (() => child),
  });
  const canvas = createCanvasServer({ repo, bus, agentManager: manager, offline: true, dataDir: null });
  const { url } = await canvas.listen({ port: 0 });
  t.after(async () => {
    await canvas.close?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const before = { settings: fs.readFileSync(path.join(worktree, "config", "settings.js"), "utf8"), env: fs.readFileSync(path.join(worktree, ".env"), "utf8") };
  const launched = await manager.launch({ id: "run_mask1", request: "rotate the key", agent: "claude" });
  assert.equal(launched.ok, true);

  // The agent reads the file, says what it saw, runs a command that prints a bearer token, and starts to rewrite the line.
  child.say({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "config/settings.js" } }] } });
  child.say({
    type: "assistant",
    message: { content: [{ type: "text", text: `config/settings.js:1 — replace API_KEY=${SECRET} with a value from the environment` }] },
  });
  child.say({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: `curl -H "Authorization: Bearer ${BEARER}" https://api.example.test` } }],
    },
  });
  const delta = (/** @type {string} */ partial_json) =>
    child.say({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } } });
  child.say({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { id: "w1", name: "Write" } } });
  delta(JSON.stringify({ file_path: "config/settings.js", content: LINE }).slice(0, -1));
  delta("}");
  await new Promise((resolve) => setTimeout(resolve, 150));

  // On screen, the live edit stream.
  const live = await firstEvent(`${url}/workspace/live-edit?id=run_mask1`, (d) => d?.text !== undefined);
  assert.ok(!live.raw.includes(SECRET), "the live edit stream never carries the secret");
  assert.ok(live.data.text.includes(`API_KEY = "${MASK}"`), live.data.text);

  // On screen, the event stream and its backfill.
  const events = await firstEvent(`${url}/events`, (d) => d.data?.step?.label?.includes("curl"));
  assert.ok(!events.raw.includes(SECRET) && !events.raw.includes(BEARER), events.raw);
  assert.ok(events.data.data.step.label.includes(`Bearer ${MASK}`));

  // In the stage log, on disk, and over /log.
  child.finish();
  await new Promise((resolve) => setTimeout(resolve, 150));
  const logged = fs.readFileSync(logPath, "utf8");
  assert.ok(logged.includes("run_mask1") && logged.includes("API_KEY"), "the log still says what happened");
  assert.ok(!logged.includes(SECRET) && !logged.includes(BEARER), "the stage log never holds the secret");
  assert.ok(logged.includes(`API_KEY=${MASK}`));
  const served = await (await fetch(`${url}/log`)).text();
  assert.ok(!served.includes(SECRET));

  // An older log, written before masking, is masked when it is read and replayed.
  const old = path.join(tmp, "old.jsonl");
  const [first] = logged.trim().split("\n");
  fs.writeFileSync(old, JSON.stringify({ ...JSON.parse(first), data: { note: `API_KEY=${SECRET}` } }) + "\n");
  assert.ok(fs.readFileSync(old, "utf8").includes(SECRET));
  assert.ok(!JSON.stringify(readLog(old).events).includes(SECRET));
  const replayBus = new EventBus({ buffer: 100 });
  await replayLog(old, { bus: replayBus });
  assert.ok(!JSON.stringify(replayBus.recent).includes(SECRET));
  assert.ok(JSON.stringify(replayBus.recent).includes(`API_KEY=${MASK}`));

  // The file view: the source file is masked, the .env file is never shown.
  const file = await (await fetch(`${url}/workspace/file?root=repo&path=config/settings.js`)).json();
  assert.ok(!file.content.includes(SECRET) && file.content.includes(`"${MASK}"`));
  const env = await (await fetch(`${url}/workspace/file?root=repo&path=.env`)).json();
  assert.equal(env.content, "");
  assert.equal(env.secret, true);

  // Speech reads masked plain text: what the page sends, and what the voice server is given.
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (
    async (/** @type {any} */ input, /** @type {any} */ init) => {
      if (String(input).includes("/v1/audio/speech")) {
        seen.push(JSON.parse(init.body).input);
        const wav = Buffer.alloc(64);
        wav.write("RIFF", 0, "ascii");
        wav.write("WAVE", 8, "ascii");
        return new globalThis.Response(wav, { status: 200 });
      }
      return realFetch(input, init);
    }
  );
  try {
    const asked = await realFetch(`${url}/speech/kokoro`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `Replace API_KEY=${SECRET}\u001b[31m now` }),
    });
    assert.equal(asked.status, 200);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(seen, [`Replace API_KEY=${MASK} now`]);

  // The agent's own read is unchanged: nothing was written to either tree, and nothing masked went to its input.
  assert.equal(fs.readFileSync(path.join(worktree, "config", "settings.js"), "utf8"), before.settings);
  assert.equal(fs.readFileSync(path.join(worktree, ".env"), "utf8"), before.env);
  assert.ok(before.settings.includes(SECRET) && before.env.includes(SECRET));
  assert.ok(!child.stdin_.join("").includes(MASK));
});

test("a live edit of a secret file shows no lines, and a private key is hidden line for line", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mask-live-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { createLiveEdit } = await import("../src/live-edit.js");
  const { maskSnapshot } = await import("../public/mask.js");
  fs.writeFileSync(path.join(tmp, ".env"), `API_KEY=${SECRET}\n`);
  fs.writeFileSync(path.join(tmp, "tls.js"), `const pem = \`\n-----BEGIN ${PK}-----\nMIIEvQIBADANBg\n-----END ${PK}-----\n\`;\n`);
  const live = createLiveEdit(tmp);
  const read = (/** @type {string} */ file) =>
    live.ingest({ type: "item.started", item: { id: "c", type: "command_execution", cwd: tmp, commandActions: [{ type: "read", path: file }] } });
  read(".env");
  const secret = maskSnapshot(live.snapshot());
  assert.equal(secret.secret, true);
  assert.deepEqual(secret.rows, []);
  assert.ok(!JSON.stringify(secret).includes(SECRET));
  read("tls.js");
  const key = maskSnapshot(live.snapshot());
  assert.equal(key.rows.length, 5);
  assert.ok(!key.rows.join("\n").includes("MIIEvQ"));
});
