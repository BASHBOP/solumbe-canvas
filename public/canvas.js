// The canvas client. It holds no opinions of its own: it renders exactly what
// the stage events say, and where an event says a number was not measured it
// renders an em dash rather than a zero.
//
// Everything user-supplied (a request string, an error message, a file path)
// goes in through textContent. An observability surface displays strings from
// wherever the events came from, which is precisely the wrong place to trust.

const STAGES = ["received", "classify", "context", "capability", "route", "execute", "validate", "result"];

/** @type {Map<string, any>} */
const runs = new Map();
const nodes = new Map();

const runsEl = document.getElementById("runs");
const tilesEl = document.getElementById("tiles");
const dotEl = document.getElementById("dot");
const connEl = document.getElementById("conn");
const repoEl = document.getElementById("repo");
const formEl = document.getElementById("ask");
const inputEl = document.getElementById("request");

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const ms = (value) => (typeof value === "number" ? `${value < 10 ? value.toFixed(1) : Math.round(value)}ms` : "—");

/** A number that was never measured renders as an em dash, never as 0. */
const measured = (value, format) => {
  if (typeof value !== "number") {
    const span = el("span", "unmeasured", "—");
    return span;
  }
  return el("span", null, format ? format(value) : String(value));
};

function ensureRun(event) {
  let run = runs.get(event.id);
  if (!run) {
    run = { id: event.id, request: "(unknown request)", stages: new Map(), started: event.ts, source: event.source, failed: false };
    runs.set(event.id, run);
  }
  return run;
}

function apply(event) {
  const run = ensureRun(event);
  run.source = event.source ?? run.source;
  if (event.stage === "received") run.request = event.data?.request ?? run.request;
  if (event.stage === "route") {
    run.tier = event.data?.tier ?? null;
    run.routeSource = event.data?.source ?? null;
  }
  if (event.stage === "execute" && event.status === "ok") {
    run.lane = event.data?.lane ?? null;
    run.kind = event.kind;
    run.simulated = Boolean(event.data?.simulated);
  }
  if (event.stage === "result") {
    run.totalMs = event.data?.totalMs ?? event.latencyMs;
    run.tokens = event.tokens;
    run.costUsd = event.costUsd;
    run.done = true;
    if (event.status === "error") run.failed = true;
  }
  if (event.status === "error") run.failed = true;

  // A retried execute must not overwrite the attempt that preceded it: both
  // are real, and a canvas that shows only the last one hides the retry.
  const key = event.stage === "execute" ? `execute:${event.attempt ?? 1}` : event.stage;
  run.stages.set(key, event);
  return run;
}

function detailFor(event) {
  const data = event.data ?? {};
  if (event.status === "error") return String(data.error ?? "failed");
  switch (event.stage) {
    case "received":
      return `via ${event.source}`;
    case "classify":
      return `${data.action} · ${(data.topics ?? []).join(", ")}`;
    case "context":
      return `AX ${data.ax} · ${data.candidates ?? 0} files · ${(data.riskPaths ?? []).length ? `risk: ${data.riskPaths.join(", ")}` : "no risk flags"}`;
    case "capability":
      return `${data.capability} (${data.why})`;
    case "route": {
      const bumped = data.bumped ? `, bumped from ${data.baseTier}` : "";
      const advisory = data.advisory ? " · advisory" : "";
      return `${data.tier} · score ${data.score}${bumped} · ${data.source}${advisory}`;
    }
    case "execute":
      return `${data.lane} · ${data.engine}${data.willRetry ? " · retrying" : ""}`;
    case "validate":
      return data.ok ? `${(data.checks ?? []).length} checks passed` : `failed: ${(data.failedChecks ?? data.checks ?? []).length} check(s)`;
    case "result":
      return `${data.capability ?? "?"} · ${data.lane ?? "?"} · ${data.valid ? "valid" : "invalid"}`;
    default:
      return "";
  }
}

function kindClass(event) {
  if (event.status === "error") return "error";
  if (event.status === "retry") return "retry";
  return event.kind;
}

function render(run) {
  let node = nodes.get(run.id);
  if (!node) {
    const empty = runsEl.querySelector(".empty");
    if (empty) empty.remove();
    node = el("details", "run");
    node.open = true;
    node.append(el("summary"), el("div", "track"));
    nodes.set(run.id, node);
    runsEl.prepend(node);
  }
  node.classList.toggle("failed", Boolean(run.failed));

  const summary = node.querySelector("summary");
  summary.replaceChildren();
  summary.append(el("span", "request", run.request));
  if (run.tier) summary.append(el("span", "badge tier", `tier ${run.tier}`));
  if (run.lane) {
    const kind = run.simulated ? "simulated" : (run.kind ?? "deterministic");
    summary.append(el("span", `badge ${kind}`, run.simulated ? `${run.lane} · simulated` : run.lane));
  }
  if (run.failed) summary.append(el("span", "badge error", "failed"));
  const meta = el("span", "meta");
  meta.append(
    document.createTextNode(`${ms(run.totalMs)} · `),
    measured(run.tokens, (v) => `${v} tok`),
    document.createTextNode(" · "),
    measured(run.costUsd, (v) => `$${v.toFixed(6)}`),
  );
  summary.append(meta);

  const track = node.querySelector(".track");
  track.replaceChildren();
  const keys = [...run.stages.keys()];
  const ordered = STAGES.flatMap((stage) =>
    stage === "execute" ? keys.filter((key) => key.startsWith("execute:")).sort() : keys.includes(stage) ? [stage] : [stage],
  );

  for (const key of [...new Set(ordered)]) {
    const event = run.stages.get(key);
    const row = el("div", `stage ${event ? kindClass(event) : "pending"}`);
    row.append(el("span", "name", key.startsWith("execute:") ? `execute #${key.split(":")[1]}` : key));
    row.append(el("span", `badge ${event ? kindClass(event) : "tier"}`, event ? (event.status === "ok" ? event.kind : event.status) : "pending"));
    row.append(el("span", "detail", event ? detailFor(event) : "waiting"));
    row.append(el("span", "ms", event ? ms(event.latencyMs) : ""));
    track.append(row);
  }
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function renderTiles() {
  const all = [...runs.values()];
  const done = all.filter((run) => run.done);
  const durations = done.map((run) => run.totalMs).filter((value) => typeof value === "number");
  const tokens = done.map((run) => run.tokens).filter((value) => typeof value === "number");
  const costs = done.map((run) => run.costUsd).filter((value) => typeof value === "number");
  const deterministic = done.filter((run) => run.lane === "deterministic").length;
  const simulated = done.filter((run) => run.simulated).length;
  const failed = all.filter((run) => run.failed).length;
  const tiers = done.reduce((acc, run) => ((acc[run.tier ?? "?"] = (acc[run.tier ?? "?"] ?? 0) + 1), acc), {});

  const tiles = [
    { label: "Runs", value: String(all.length), sub: `${done.length} complete` },
    { label: "p50 latency", value: ms(percentile(durations, 50)), sub: `p95 ${ms(percentile(durations, 95))}` },
    { label: "Deterministic", value: `${deterministic}/${done.length || 0}`, sub: "answered with no model" },
    { label: "Simulated", value: String(simulated), sub: simulated ? "no model was called" : "none" },
    { label: "Tokens", node: measured(tokens.length ? tokens.reduce((a, b) => a + b, 0) : null), sub: tokens.length ? "billed" : "none billed" },
    {
      label: "Cost",
      node: measured(costs.length ? costs.reduce((a, b) => a + b, 0) : null, (v) => `$${v.toFixed(4)}`),
      sub: costs.length ? "measured" : "nothing spent",
    },
    { label: "Errors", value: String(failed), sub: failed ? "see failed runs" : "none" },
    {
      label: "Tier mix",
      value:
        Object.entries(tiers)
          .map(([tier, count]) => `${tier}:${count}`)
          .join(" ") || "—",
      sub: "advisory",
    },
  ];

  tilesEl.replaceChildren();
  for (const tile of tiles) {
    const node = el("div", "tile");
    node.append(el("div", "label", tile.label));
    const value = el("div", "value");
    if (tile.node) value.append(tile.node);
    else value.textContent = tile.value;
    node.append(value, el("div", "sub", tile.sub));
    tilesEl.append(node);
  }
}

let source = null;
function connect() {
  source = new EventSource("/events");
  source.onopen = () => {
    dotEl.className = "dot live";
    connEl.textContent = "live";
  };
  source.onerror = () => {
    dotEl.className = "dot down";
    connEl.textContent = "reconnecting…";
  };
  source.onmessage = (message) => {
    let event;
    try {
      event = JSON.parse(message.data);
    } catch {
      return;
    }
    render(apply(event));
    renderTiles();
  };
}

formEl.addEventListener("submit", async (submitEvent) => {
  submitEvent.preventDefault();
  const request = inputEl.value.trim();
  if (!request) return;
  const button = formEl.querySelector("button");
  button.disabled = true;
  try {
    await fetch("/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request, source: "canvas" }) });
    inputEl.value = "";
  } finally {
    button.disabled = false;
  }
});

fetch("/health")
  .then((response) => response.json())
  .then((health) => {
    repoEl.textContent = `· ${health.repo}`;
  })
  .catch(() => {
    repoEl.textContent = "· repo unknown";
  });

renderTiles();
connect();
