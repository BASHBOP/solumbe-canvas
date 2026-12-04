// One workspace-scoped turn on the Codex app-server stdio protocol.
import { spawn } from "node:child_process";
import readline from "node:readline";
import fs from "node:fs";

const [bin, cwd, model, sandbox, ...providerArgs] = process.argv.slice(2);
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const child = spawn(bin, [...providerArgs, "app-server"], { cwd, stdio: ["pipe", "pipe", "inherit"] });
const send = (/** @type {any} */ data) => child.stdin.write(JSON.stringify(data) + "\n");
const emit = (/** @type {any} */ data) => process.stdout.write(JSON.stringify(data) + "\n");
let threadId = "",
  finished = false;
let usage = { input_tokens: 0, output_tokens: 0 },
  hasUsage = false;
function fail(/** @type {string} */ message) {
  if (finished) return;
  finished = true;
  emit({ type: "turn.failed", error: { message } });
  process.exitCode = 1;
  child.kill();
}
child.on("error", (e) => fail(e.message));
child.stdin.on("error", (e) => fail(e.message));
child.on("exit", () => {
  if (!finished) fail("Codex disconnected before the turn completed");
});
send({
  id: 1,
  method: "initialize",
  params: { clientInfo: { name: "solumbe_canvas", title: "Solumbe Canvas", version: "0.2" }, capabilities: { experimentalApi: true } },
});
for await (const raw of readline.createInterface({ input: child.stdout })) {
  const msg = JSON.parse(raw),
    p = msg.params;
  if (msg.method && msg.id !== undefined) {
    send({ id: msg.id, error: { code: -32601, message: "Interactive approvals are unavailable in this task launch" } });
    continue;
  }
  if (msg.error) {
    fail(msg.error.message);
    break;
  }
  if (msg.id === 1) {
    send({ method: "initialized" });
    send({ id: 2, method: "thread/start", params: { cwd, model: model || undefined, sandbox, approvalPolicy: "never" } });
  } else if (msg.id === 2) {
    threadId = msg.result.thread.id;
    emit({ type: "thread.started", model: msg.result.model });
    send({ id: 3, method: "turn/start", params: { threadId, input } });
  }
  if (!threadId || p?.threadId !== threadId) continue;
  if (msg.method === "thread/tokenUsage/updated") {
    const u = p.tokenUsage.total;
    usage = { input_tokens: u.inputTokens, output_tokens: u.outputTokens };
    hasUsage = true;
  }
  if (msg.method === "item/fileChange/patchUpdated") emit({ type: "item.updated", item: { type: "file_change", id: p.itemId, changes: p.changes } });
  if (["item/started", "item/completed"].includes(msg.method)) {
    const item = p.item;
    const types = /** @type {Record<string,string>} */ ({
      fileChange: "file_change",
      agentMessage: "agent_message",
      commandExecution: "command_execution",
      mcpToolCall: "mcp_tool_call",
      webSearch: "web_search",
    });
    if (types[item.type]) emit({ type: msg.method.replace("/", "."), item: { ...item, type: types[item.type], exit_code: item.exitCode } });
  }
  if (msg.method === "turn/completed") {
    if (p.turn.status !== "completed") {
      fail(p.turn.error?.message || p.turn.status);
      break;
    }
    finished = true;
    emit({ type: "turn.completed", ...(hasUsage ? { usage } : {}) });
    child.stdin.end();
    child.kill();
    break;
  }
}
