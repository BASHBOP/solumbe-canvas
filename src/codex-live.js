// One workspace-scoped turn on the Codex app-server stdio protocol.
//
// stdin: the first line is the turn's input (a JSON array). The parent keeps stdin open for the run, and each later line
// `{"type":"steer","id","text"}` is a message from the user, sent to the running turn with `turn/steer`. The wrapper answers
// on stdout with `steer.accepted` or `steer.failed` for that id. Nothing is assumed: the app-server's own reply decides.
import { spawn } from "node:child_process";
import readline from "node:readline";

const [bin, cwd, model, sandbox, ...providerArgs] = process.argv.slice(2);
/** @type {any} */
let input = null;
const steers = /** @type {Map<number,string>} */ (new Map());
let steerRequest = 100,
  turnId = "";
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
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (raw) => {
  let line;
  try {
    line = JSON.parse(raw);
  } catch {
    return;
  }
  if (input === null) {
    input = line;
    return begin();
  }
  if (line?.type !== "steer" || typeof line.id !== "string" || typeof line.text !== "string") return;
  if (!threadId || !turnId || finished) return emit({ type: "steer.failed", id: line.id, error: "The turn is not running" });
  steers.set(++steerRequest, line.id);
  send({ id: steerRequest, method: "turn/steer", params: { threadId, expectedTurnId: turnId, input: [{ type: "text", text: line.text }] } });
});
async function begin() {
  send({
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "solumbe_canvas", title: "Solumbe Canvas", version: "0.2" }, capabilities: { experimentalApi: true } },
  });
  for await (const raw of readline.createInterface({ input: child.stdout })) {
    const msg = JSON.parse(raw),
      p = msg.params;
    if (steers.has(msg.id)) {
      const id = /** @type {string} */ (steers.get(msg.id));
      steers.delete(msg.id);
      emit(msg.error ? { type: "steer.failed", id, error: msg.error.message } : { type: "steer.accepted", id });
      continue;
    }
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
    } else if (msg.id === 3 && msg.result?.turn?.id) {
      turnId = msg.result.turn.id;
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
    if (msg.method === "turn/started" && p.turn?.id) turnId = p.turn.id;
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
  lines.close();
  process.stdin.destroy();
}
