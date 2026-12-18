// One workspace-scoped turn on the Codex app-server stdio protocol.
//
// stdin: the first line is the turn's input (a JSON array), or `{"type":"start","planning":true,"input":[...]}` when that turn
// is the plan and the run goes on after it. The parent keeps stdin open for the run, and each later line
// `{"type":"steer","id","text"}` is a message from the user, sent to the running turn with `turn/steer`. The wrapper answers
// on stdout with `steer.accepted` or `steer.failed` for that id. Nothing is assumed: the app-server's own reply decides.
// After a planning turn completes (`turn.completed` is emitted, the wrapper stays up), one line `{"type":"turn","input":[...]}`
// starts the edit turn on the same thread. Usage in each `turn.completed` is that turn's own, not the thread's running total.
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
  hasUsage = false,
  planning = false,
  holds = false,
  awaitingEdit = false;
let nextTurnRequest = 4;
/** The thread's total when the current turn began, so each turn reports its own tokens. */
let before = { input_tokens: 0, output_tokens: 0 };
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
lines.on("close", () => {
  // The parent closed stdin while the wrapper was holding for another turn: the run is over.
  if (awaitingEdit && holds && !finished) {
    finished = true;
    child.stdin.end();
    child.kill();
  }
});
lines.on("line", (raw) => {
  let line;
  try {
    line = JSON.parse(raw);
  } catch {
    return;
  }
  if (input === null) {
    if (line?.type === "start" && Array.isArray(line.input)) {
      planning = line.planning === true;
      // `holds`: the run has decision points, so no turn is the last until the parent closes stdin. The wrapper stays up after
      // every turn for the next `turn` line (the answer to a decision) and finishes when stdin ends.
      holds = line.holds === true;
      input = line.input;
    } else input = line;
    return begin();
  }
  if (line?.type === "turn" && Array.isArray(line.input) && awaitingEdit && !finished) {
    awaitingEdit = false;
    before = { ...usage };
    turnId = "";
    return send({ id: nextTurnRequest++, method: "turn/start", params: { threadId, input: line.input } });
  }
  if (line?.type !== "steer" || typeof line.id !== "string" || typeof line.text !== "string") return;
  if (!threadId || finished || awaitingEdit) return emit({ type: "steer.failed", id: line.id, error: "The turn is not running" });
  // The edit turn was just started and the app-server has not named it yet: the message waits for its id.
  if (!turnId) return void waiting.push(line);
  steer(line);
});
/** @type {any[]} */
const waiting = [];
function steer(/** @type {any} */ line) {
  steers.set(++steerRequest, line.id);
  send({ id: steerRequest, method: "turn/steer", params: { threadId, expectedTurnId: turnId, input: [{ type: "text", text: line.text }] } });
}
function named(/** @type {string} */ id) {
  turnId = id;
  for (const line of waiting.splice(0)) steer(line);
}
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
      // Say so to Canvas: a refused approval is a blocked step, which did not happen, not a failed one.
      if (/requestApproval$/.test(String(msg.method)))
        emit({
          type: "approval.blocked",
          id: String(msg.params?.itemId ?? msg.id),
          kind: /fileChange/.test(String(msg.method)) ? "file" : "command",
          command: typeof msg.params?.command === "string" ? msg.params.command : null,
          reason: typeof msg.params?.reason === "string" ? msg.params.reason : null,
        });
      continue;
    }
    if (msg.error) {
      fail(msg.error.message);
      break;
    }
    if (msg.id === 1) {
      send({ method: "initialized" });
      send({ id: 2, method: "thread/start", params: { cwd, model: model || undefined, sandbox, approvalPolicy: "never" } });
    } else if ((msg.id === 3 || (msg.id >= 4 && msg.id < 100)) && msg.result?.turn?.id) {
      named(msg.result.turn.id);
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
    if (msg.method === "turn/started" && p.turn?.id) named(p.turn.id);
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
      const own = { input_tokens: usage.input_tokens - before.input_tokens, output_tokens: usage.output_tokens - before.output_tokens };
      if (planning || holds) {
        // The plan (or a turn that may end in a decision) is done; the parent reads it and sends the next turn, or closes stdin.
        planning = false;
        awaitingEdit = true;
        emit({ type: "turn.completed", ...(hasUsage ? { usage: own } : {}) });
        continue;
      }
      finished = true;
      emit({ type: "turn.completed", ...(hasUsage ? { usage: own } : {}) });
      child.stdin.end();
      child.kill();
      break;
    }
  }
  lines.close();
  process.stdin.destroy();
}
