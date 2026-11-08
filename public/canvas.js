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
const rateEl = document.getElementById("rate");
const rateCaptionEl = document.getElementById("rate-caption");
const heatEl = document.getElementById("heat");
const flowEl = document.getElementById("flow");
const flowCaptionEl = document.getElementById("flow-caption");
const flowLiveEl = document.getElementById("flow-live");
const detailHeadEl = document.getElementById("detail-head");
const detailTrackEl = document.getElementById("detail-track");
const agentBodyEl = document.getElementById("agent-body");
const agentCaptionEl = document.getElementById("agent-caption");
const stagesNoteEl = document.getElementById("stages-note");
const runCountEl = document.getElementById("run-count");
const tabButtons = [...document.querySelectorAll(".tabs [data-tab]")];
const introEl = document.getElementById("intro");
const guideEl = /** @type {HTMLDialogElement} */ (document.getElementById("guide"));
const trendsEl = /** @type {HTMLDetailsElement} */ (document.getElementById("trends"));

/** Per-viewer conveniences only (intro dismissed, trends open, tiles expanded). Storage can be missing or throw. */
const pref = {
  get(key) {
    try {
      return window.localStorage.getItem(`canvas:${key}`);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      window.localStorage.setItem(`canvas:${key}`, value);
    } catch {
      /* private mode: the preference just won't stick */
    }
  },
};

/** The detail tab the reader chose. null means pick for them: Agent once a run has one, else Stages. */
let tab = null;
let tilesExpanded = pref.get("tiles") === "open";

/** What /health says about launching: off unless the server was started with --agents. */
let agentsInfo = { enabled: false, available: {}, auto: false };
/** The run whose launch is waiting on a confirm click, and which agent it would launch. */
let confirming = null;
const AGENT_LABELS = { claude: "Claude Code", codex: "Codex" };
/** Why the last flip of the auto-launch switch failed, shown beside it. null once one succeeds. */
let autoError = null;

/** The run the flow diagram shows. null means follow the newest run. */
let pinned = null;

const STAGE_HELP = {
  received: "An event arrived from a transport",
  classify: "What is being asked for",
  context: "What the repository says the request touches (AX = agent-experience score)",
  capability: "Which solumbe capability answers it",
  route: "Which model tier should spend on it (advisory)",
  execute: "The capability ran; a retry shows as a separate attempt",
  validate: "The output was checked for shape and citations, never correctness",
  result: "Terminal record for the run, with total time",
  agent: "The coding agent launched for this run: dashed means picked but not launched",
};
const KIND_HELP = {
  deterministic: "Computed by solumbe from repo state, no model, replayable",
  model: "A real vendor call that happened",
  simulated: "A stand-in: no model was called",
  error: "This stage failed",
  retry: "This attempt failed and is being retried",
  pending: "Not reached yet",
  tier: "Not reached yet",
};

const TIER_ORDER = ["cheap", "mid", "premium"];

const RATE_BUCKETS = 30;
const RATE_BUCKET_MS = 4000;
const HEAT_RUNS = 20;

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

/** Fold one `agent` event into the run's agent state. Steps that share a stepId (a tool and its result) merge. */
function applyAgent(run, event) {
  const data = event.data ?? {};
  // The auto-launch switch tried and the manager refused before starting: no agent ran, so the run keeps its pick.
  if (data.phase === "auto-refused") {
    run.autoRefused = data.error ?? "refused";
    return;
  }
  const agent = (run.agent ??= { steps: new Map(), startedAt: Date.parse(event.ts) });
  Object.assign(agent, {
    name: data.agent,
    label: data.label,
    model: data.model ?? null,
    picked: data.picked ?? null,
    auto: data.auto === true,
    branch: data.branch,
    worktree: data.worktree,
    latencyMs: event.latencyMs,
  });
  if (data.phase === "step" && data.step) {
    const step = data.step;
    const earlier = agent.steps.get(step.stepId);
    if (step.evidence?.length) {
      agent.evidence ??= [];
      for (const shot of step.evidence) if (!agent.evidence.some((seen) => seen.name === shot.name)) agent.evidence.push(shot);
    }
    if (earlier) {
      if (step.evidence?.length) earlier.evidence = [...(earlier.evidence ?? []), ...step.evidence];
      earlier.status = step.status ?? earlier.status;
      if (step.status === "error" && step.label) earlier.error = step.label;
      else if (step.label && !earlier.label) earlier.label = step.label;
    } else {
      agent.steps.set(step.stepId, { ...step });
    }
    if (step.model) agent.reportedModel = step.model;
    if (agent.phase !== "running") agent.phase = "running";
    return;
  }
  agent.phase = data.phase;
  if (data.phase === "running") {
    agent.baseCommit = data.baseCommit ?? null;
    agent.session = data.session ?? null;
  }
  if (["done", "failed", "cancelled"].includes(data.phase)) {
    agent.endedAt = Date.parse(event.ts);
    agent.tokens = event.tokens;
    agent.error = data.error ?? null;
    agent.result = data.result ?? null;
    agent.filesChanged = data.filesChanged ?? [];
    agent.reportedModel = data.reportedModel ?? agent.reportedModel ?? null;
    agent.reportedCostUsd = data.reportedCostUsd ?? null;
    agent.reportedCostIncludesSession = data.reportedCostIncludesSession === true;
    agent.suppressedSteps = data.suppressedSteps ?? 0;
    agent.next = data.next ?? null;
    agent.exitCode = data.exitCode;
    // The closing record lists every screenshot, the worktree's image files included.
    if (Array.isArray(data.evidence)) agent.evidence = data.evidence;
    agent.evidenceDropped = data.evidenceDropped ?? 0;
    // A step still marked running when the agent exits never finished.
    for (const step of agent.steps.values()) if (step.status === "running") step.status = data.phase === "done" ? "ok" : "error";
  }
  if (data.phase === "failed" && data.error) agent.error = data.error;
}

function apply(event) {
  const run = ensureRun(event);
  run.source = event.source ?? run.source;
  // Agent events ride the same run id but are not a pipeline stage: they never touch the strip, the heatmap or "failed".
  if (event.stage === "agent") {
    applyAgent(run, event);
    return run;
  }
  if (event.stage === "received") {
    run.request = event.data?.request ?? run.request;
    run.session = event.data?.session ?? null;
    run.receivedAt = Date.parse(event.ts);
  }
  if (event.stage === "route") {
    run.tier = event.data?.tier ?? null;
    run.routeSource = event.data?.source ?? null;
    run.pick = event.data?.agent ?? null;
    run.autoLaunch = event.data?.autoLaunch ?? null;
  }
  if (event.stage === "execute" && event.status === "ok") {
    run.lane = event.data?.lane ?? null;
    run.engine = event.data?.engine ?? null;
    run.requestedModel = event.data?.requestedModel ?? null;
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
      return `via ${event.source}${data.tool ? ` · ${data.tool}` : ""}`;
    case "classify":
      return `${data.action} · ${(data.topics ?? []).join(", ")}`;
    case "context":
      return `AX ${data.ax} · ${data.candidates ?? 0} files · ${(data.riskPaths ?? []).length ? `risk: ${data.riskPaths.join(", ")}` : "no risk flags"}`;
    case "capability":
      return `${data.capability} (${data.why})`;
    case "route": {
      const bumped = data.bumped ? `, bumped from ${data.baseTier}` : "";
      const advisory = data.advisory ? " · advisory" : "";
      const agent = data.agent ? ` · agent ${AGENT_LABELS[data.agent.agent] ?? data.agent.agent}` : "";
      return `${data.tier} · score ${data.score}${bumped} · ${data.source}${advisory}${agent}${readSummary(data.read)}`;
    }
    case "execute":
      return `${data.lane} · ${data.engine}${modelMismatch(data.requestedModel, data.engine) ? ` (asked ${data.requestedModel})` : ""}${data.willRetry ? " · retrying" : ""}`;
    case "validate":
      return data.ok ? `${(data.checks ?? []).length} checks passed` : `failed: ${(data.failedChecks ?? data.checks ?? []).length} check(s)`;
    case "result":
      return `${data.capability ?? "?"} · ${data.lane ?? "?"} · ${data.valid ? "valid" : "invalid"}`;
    default:
      return "";
  }
}

/** Under this, solumbe would demote the file from a context pack (`DEMOTE_BELOW`). */
const WEAK_RELEVANCE = 0.2;

/** The request read that rode the route call: reported by solumbe, never scored. Unsure answers say so. */
function readSummary(read) {
  if (!read) return "";
  const choice = (label, answer) => (answer ? `${label} ${answer.choice} ${answer.confidence ?? "?"}${answer.accepted ? "" : " (unsure)"}` : null);
  const weak = (read.relevance ?? []).filter((file) => typeof file.relevance === "number" && file.relevance < WEAK_RELEVANCE).length;
  const parts = [choice("intent", read.intent), choice("tool", read.capability), weak ? `${weak} file${weak === 1 ? "" : "s"} judged irrelevant` : null].filter(
    Boolean,
  );
  return parts.length ? ` · read: ${parts.join(", ")}` : "";
}

/** One line per ranked file: would the work need it? A dash is an answer that never came, not a zero. */
function readTooltip(read) {
  const files = read?.relevance ?? [];
  if (!files.length) return "";
  return [
    "Would the work need this file? (the model's read, never scored)",
    ...files.map((file) => `${typeof file.relevance === "number" ? file.relevance.toFixed(2) : " —  "}  ${file.path}`),
  ].join("\n");
}

/** Which host sent a request: an MCP host's label, or the Claude Code hook's. Local transports need no badge. */
function hostOf(source) {
  if (typeof source !== "string" || !source.startsWith("http:")) return null;
  const host = source.slice(5);
  return host && host !== "canvas" ? host : null;
}

/** The API may answer with a dated alias of the model asked for; only a different model family/version is a mismatch. */
const modelMismatch = (requested, actual) => Boolean(requested) && Boolean(actual) && !actual.startsWith(requested) && !requested.startsWith(actual);

function kindClass(event) {
  if (event.status === "error") return "error";
  if (event.status === "retry") return "retry";
  return event.kind;
}

/** Eight segments, one per pipeline stage, coloured by what produced it. */
function pipelineStrip(run) {
  const strip = el("span", "strip");
  for (const stage of STAGES) {
    const event =
      run.stages.get(stage) ??
      (stage === "execute" ? run.stages.get(`execute:${[...run.stages.keys()].filter((k) => k.startsWith("execute:")).length}`) : undefined);
    const seg = el("i", event ? kindClass(event) : "pending");
    seg.title = `${stage}${event ? ` · ${event.status === "ok" ? event.kind : event.status}` : " · pending"}`;
    strip.append(seg);
  }
  return strip;
}

/** A stage's bar sits where it really ran (t is measured at stage end). No latency, no bar. */
function waterfall(event, span) {
  const cell = el("span", "wf");
  if (!event || typeof event.latencyMs !== "number" || span <= 0) return cell;
  const start = Math.max(0, (event.t ?? 0) - event.latencyMs);
  const bar = el("i", kindClass(event));
  bar.style.left = `${(start / span) * 100}%`;
  bar.style.width = `max(2px, ${(event.latencyMs / span) * 100}%)`;
  cell.append(bar);
  return cell;
}

/** Proportional bar for a count breakdown: [{label, count, cls}] */
function splitBar(parts) {
  const total = parts.reduce((sum, part) => sum + part.count, 0);
  const bar = el("div", "split");
  if (!total) return bar;
  for (const part of parts.filter((p) => p.count)) {
    const seg = el("i", part.cls);
    seg.style.flex = String(part.count);
    seg.title = `${part.label}: ${part.count}`;
    bar.append(seg);
  }
  return bar;
}

/** Sparkline of measured values only; runs with no measurement leave a gap, not a zero. */
function sparkline(values) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 100 24");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("class", "spark");
  const nums = values.filter((v) => typeof v === "number");
  if (nums.length < 2) return svg;
  const max = Math.max(...nums);
  const min = Math.min(...nums);
  const range = max - min || 1;
  const step = 100 / (values.length - 1);
  const d = values
    .map((v, i) => (typeof v === "number" ? `${i ? "L" : "M"}${(i * step).toFixed(1)} ${(22 - ((v - min) / range) * 20).toFixed(1)}` : null))
    .filter(Boolean)
    .join(" ");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

/** Runs received per 4s bucket over the last two minutes. Counts only, so nothing here is estimated. */
function renderRate() {
  const now = Date.now();
  const counts = new Array(RATE_BUCKETS).fill(0);
  let total = 0;
  for (const run of runs.values()) {
    if (!Number.isFinite(run.receivedAt)) continue;
    const index = RATE_BUCKETS - 1 - Math.floor((now - run.receivedAt) / RATE_BUCKET_MS);
    if (index >= 0 && index < RATE_BUCKETS) {
      counts[index] += 1;
      total += 1;
    }
  }
  const peak = Math.max(...counts, 1);
  rateEl.replaceChildren();
  counts.forEach((count, i) => {
    const bar = el("i", count ? "on" : "");
    bar.style.height = count ? `${Math.max(8, (count / peak) * 100)}%` : "2px";
    bar.title = `${count} run${count === 1 ? "" : "s"} · ${(RATE_BUCKETS - 1 - i) * (RATE_BUCKET_MS / 1000)}s ago`;
    rateEl.append(bar);
  });
  rateCaptionEl.textContent = `${total} run${total === 1 ? "" : "s"} in the last 2 min · peak ${peak > 1 || counts.some(Boolean) ? peak : 0} per ${RATE_BUCKET_MS / 1000}s`;
}

/** Stages down, recent runs across. An unmeasured cell is hatched, never the coolest colour. */
function renderHeat() {
  const recent = [...runs.values()].slice(-HEAT_RUNS);
  heatEl.replaceChildren();
  if (!recent.length) {
    heatEl.append(el("div", "empty", "No runs yet."));
    return;
  }
  for (const stage of STAGES) {
    const cells = recent.map((run) => {
      if (stage !== "execute") return run.stages.get(stage);
      const attempts = [...run.stages.keys()].filter((key) => key.startsWith("execute:")).sort();
      return attempts.length ? run.stages.get(attempts[attempts.length - 1]) : undefined;
    });
    const values = cells.map((event) => event?.latencyMs).filter((value) => typeof value === "number");
    const max = Math.max(...values, 0);
    const row = el("div", "heat-row");
    row.append(el("span", "heat-label", stage));
    const strip = el("div", "heat-cells");
    cells.forEach((event, i) => {
      const cell = el("i");
      if (event && typeof event.latencyMs === "number") {
        const share = max > 0 ? event.latencyMs / max : 0;
        cell.style.background = event.status === "error" ? "var(--error)" : `color-mix(in srgb, var(--accent) ${Math.round(12 + share * 88)}%, var(--line))`;
        cell.title = `${stage} · ${ms(event.latencyMs)} · ${recent[i].request}`;
      } else {
        cell.className = "na";
        cell.title = `${stage} · not measured`;
      }
      strip.append(cell);
    });
    row.append(strip, el("span", "heat-max", max > 0 ? ms(max) : "—"));
    heatEl.append(row);
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";
const svg = (tag, attrs = {}, text) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
};
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** What a stage handed on to the next one, in a few characters. Absent data says so rather than guessing. */
function carriedFor(event) {
  const data = event.data ?? {};
  if (event.status === "error") return String(data.error ?? "failed");
  switch (event.stage) {
    case "received":
      return data.request ?? "request";
    case "classify":
      return `${data.action ?? "?"} · ${(data.topics ?? []).length} topics`;
    case "context":
      return `AX ${data.ax ?? "?"} · ${data.candidates ?? 0} files`;
    case "capability":
      return data.capability ?? "?";
    case "route":
      return data.agent ? `${data.tier ?? "?"} → ${data.agent.agent}` : `tier ${data.tier ?? "?"}`;
    case "execute":
      return event.kind === "model" && data.engine ? data.engine : `${data.lane ?? "?"} lane`;
    case "validate":
      return data.ok ? `${(data.checks ?? []).length} checks ok` : "checks failed";
    case "result":
      return data.valid ? "valid" : "invalid";
    default:
      return "";
  }
}

const NODE_W = 104;
const NODE_H = 54;
const NODE_GAP = 28;

/** Which tab to show: the reader's choice, else Agent once the run has a pick or a launch, else Stages. */
function applyTab(run) {
  const auto = run && (run.agent || (run.pick && run.done)) ? "agent" : "stages";
  const active = tab ?? auto;
  for (const button of tabButtons) {
    const on = button.dataset.tab === active;
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = on ? 0 : -1;
    document.getElementById(button.getAttribute("aria-controls")).hidden = !on;
  }
}

/** The detail pane: the selected run's full summary, its stage track, and whichever tab is open. */
function renderDetail(run) {
  renderAgent(run);
  applyTab(run);
  for (const [id, node] of nodes) node.classList.toggle("selected", Boolean(run) && id === run?.id);
  const node = run ? nodes.get(run.id) : undefined;
  if (!node) {
    const lede = el("div", "lede");
    lede.append(el("b", null, "Nothing to show yet"), document.createTextNode("Send a request above and watch it travel through the eight stages below."));
    detailHeadEl.replaceChildren(lede);
    detailTrackEl.replaceChildren();
    stagesNoteEl.textContent = "";
    return;
  }
  detailHeadEl.replaceChildren(el("span", "request", run.request), pipelineStrip(run), ...runBadges(run, true), runMeta(run));
  detailTrackEl.replaceChildren(...node.querySelector(".track").cloneNode(true).childNodes);
  const reached = STAGES.filter((stage) =>
    stage === "execute" ? [...run.stages.keys()].some((key) => key.startsWith("execute:")) : run.stages.has(stage),
  ).length;
  stagesNoteEl.textContent = `${reached}/${STAGES.length}`;
}

/** Redraws the flow diagram for the pinned run, or the newest one. `fresh` is the stage that just arrived, so only it pulses. */
function renderFlow(fresh) {
  const all = [...runs.values()];
  const run = pinned ? runs.get(pinned) : all[all.length - 1];
  flowEl.replaceChildren();
  flowLiveEl.classList.toggle("on", !pinned);
  flowLiveEl.textContent = pinned ? "Follow live" : "Following live";
  renderDetail(run);
  if (!run) {
    flowCaptionEl.textContent = "waiting for a run";
    return;
  }
  const state = run.failed ? "failed" : run.done ? "complete" : "in flight";
  flowCaptionEl.textContent = `${state} · hover a box for what it did`;

  const defs = svg("defs");
  for (const name of ["arrow", "arrow-live"]) {
    const marker = svg("marker", { id: name, viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: "auto" });
    marker.append(svg("path", { d: "M0 0 L8 4 L0 8 z", class: name }));
    defs.append(marker);
  }
  flowEl.append(defs);

  const eventFor = (stage) => {
    if (stage !== "execute") return run.stages.get(stage);
    const attempts = [...run.stages.keys()].filter((key) => key.startsWith("execute:")).sort();
    return attempts.length ? run.stages.get(attempts[attempts.length - 1]) : undefined;
  };
  const events = STAGES.map(eventFor);
  const reached = events.map((event) => Boolean(event) && event.status !== "retry" && event.status !== "error");
  const attempts = [...run.stages.keys()].filter((key) => key.startsWith("execute:")).length;

  STAGES.forEach((stage, i) => {
    const x = i * (NODE_W + NODE_GAP);
    const event = events[i];
    const next = i < STAGES.length - 1;

    if (next) {
      const from = x + NODE_W;
      const to = from + NODE_GAP;
      const state = reached[i] && reached[i + 1] ? "done" : reached[i] && !run.done && !run.failed ? "live" : "idle";
      flowEl.append(
        svg("line", { x1: from + 2, y1: 47, x2: to - 3, y2: 47, class: `edge ${state}`, "marker-end": `url(#${state === "live" ? "arrow-live" : "arrow"})` }),
      );
    }

    const cls = event ? kindClass(event) : "pending";
    const group = svg("g", { class: `fnode ${cls}${fresh === stage ? " fresh" : ""}`, transform: `translate(${x} 20)` });
    group.dataset.tip = event ? `${STAGE_HELP[stage]}\n${detailFor(event)}` : STAGE_HELP[stage];
    group.append(svg("rect", { width: NODE_W, height: NODE_H, rx: 8 }));
    group.append(svg("text", { x: 10, y: 19, class: "n-name" }, stage === "execute" && attempts > 1 ? `execute #${attempts}` : stage));
    group.append(svg("text", { x: 10, y: 34, class: "n-kind" }, event ? (event.status === "ok" ? event.kind : event.status) : "pending"));
    group.append(svg("text", { x: 10, y: 48, class: "n-ms" }, event ? ms(event.latencyMs) : ""));
    flowEl.append(group);

    if (event) flowEl.append(svg("text", { x: x + NODE_W / 2, y: 100, class: "carried", "text-anchor": "middle" }, clip(carriedFor(event), 17)));
    if (stage === "execute" && attempts > 1) {
      flowEl.append(
        svg("text", { x: x + NODE_W / 2, y: 14, class: "retries", "text-anchor": "middle" }, `↻ ${attempts - 1} retr${attempts - 1 === 1 ? "y" : "ies"}`),
      );
    }
  });
  // The ninth box: the coding agent. Dashed while it is only a pick, lit once it is launched.
  const ax = STAGES.length * (NODE_W + NODE_GAP);
  const agent = run.agent;
  const phase = agent?.phase;
  const agentCls = !agent
    ? run.pick && run.done
      ? "offer"
      : "pending"
    : phase === "done"
      ? "model"
      : phase === "failed"
        ? "error"
        : phase === "cancelled"
          ? "retry"
          : "running";
  flowEl.append(
    svg("line", {
      x1: ax - NODE_GAP + 2,
      y1: 47,
      x2: ax - 3,
      y2: 47,
      class: `edge ${agent ? (phase === "running" || phase === "preparing" ? "live" : "done") : "idle"}`,
      "marker-end": `url(#${phase === "running" || phase === "preparing" ? "arrow-live" : "arrow"})`,
    }),
  );
  const agentGroup = svg("g", { class: `fnode ${agentCls}${fresh === "agent" ? " fresh" : ""}`, transform: `translate(${ax} 20)` });
  const agentName = agent ? (AGENT_LABELS[agent.name] ?? agent.name) : run.pick ? AGENT_LABELS[run.pick.agent] : null;
  agentGroup.dataset.tip = `${STAGE_HELP.agent}${run.pick ? `\npicked ${AGENT_LABELS[run.pick.agent]}: ${run.pick.why}` : ""}`;
  agentGroup.append(svg("rect", { width: NODE_W, height: NODE_H, rx: 8 }));
  agentGroup.append(svg("text", { x: 10, y: 19, class: "n-name" }, "agent"));
  agentGroup.append(svg("text", { x: 10, y: 34, class: "n-kind" }, agent ? phase : run.pick && run.done ? "picked" : "pending"));
  agentGroup.append(svg("text", { x: 10, y: 48, class: "n-ms" }, agent ? `${agent.steps.size} steps` : ""));
  flowEl.append(agentGroup);
  if (agentName) flowEl.append(svg("text", { x: ax + NODE_W / 2, y: 100, class: "carried", "text-anchor": "middle" }, clip(agentName, 17)));
  flowEl.append(svg("text", { x: 0, y: 122, class: "carried-note" }, "under each box: what it handed to the next stage"));
}

/** Tooltips. Native `title` boxes can't be themed, are slow, and can't wrap sensibly, so the first hover moves each title into data-tip and this element shows it. */
const tipEl = el("div", "tip");
tipEl.setAttribute("role", "tooltip");
document.body.append(tipEl);

function showTip(target) {
  const host = target.closest?.("[title], [data-tip]");
  if (!host) return hideTip();
  if (host.hasAttribute("title")) {
    host.dataset.tip = host.getAttribute("title");
    host.removeAttribute("title");
  }
  if (!host.dataset.tip) return hideTip();
  tipEl.textContent = host.dataset.tip;
  tipEl.classList.add("show");
  const box = host.getBoundingClientRect();
  const width = tipEl.offsetWidth;
  const height = tipEl.offsetHeight;
  const left = Math.min(Math.max(8, box.left + box.width / 2 - width / 2), window.innerWidth - width - 8);
  const below = box.bottom + 8 + height <= window.innerHeight;
  tipEl.style.left = `${left}px`;
  tipEl.style.top = `${below ? box.bottom + 8 : Math.max(8, box.top - 8 - height)}px`;
}
function hideTip() {
  tipEl.classList.remove("show");
}
document.addEventListener("mouseover", (event) => showTip(event.target));
document.addEventListener("focusin", (event) => showTip(event.target));
document.addEventListener("mouseout", hideTip);
document.addEventListener("focusout", hideTip);
document.addEventListener("scroll", hideTip, { passive: true });

/**
 * A run's badges. `full` is the detail pane: host, tier, lane, the model that ran, the agent.
 * The list gets the essentials only: host, the agent if there is one (else the lane), and failure.
 */
function runBadges(run, full) {
  const badges = [];
  const host = hostOf(run.source);
  if (host) {
    const hostBadge = el("span", "badge host", host);
    hostBadge.title = "The host that sent this request: an MCP host's SOLUMBE_HOST label, or the Claude Code hook.";
    badges.push(hostBadge);
  }
  if (full && run.tier) {
    const tierBadge = el("span", "badge tier", `tier ${run.tier}`);
    tierBadge.title = "Model tier the router suggested. Advisory: graded, not yet shown to order outcomes.";
    badges.push(tierBadge);
  }
  const hasAgent = Boolean(run.agent) || Boolean(run.pick && run.done);
  if (run.lane && (full || !hasAgent)) {
    const kind = run.simulated ? "simulated" : (run.kind ?? "deterministic");
    const laneBadge = el("span", `badge ${kind}`, run.simulated ? `${run.lane} · simulated` : run.lane);
    laneBadge.title = `Execution lane: ${KIND_HELP[kind]}`;
    badges.push(laneBadge);
    if (full && kind === "model" && run.engine) {
      const wrong = modelMismatch(run.requestedModel, run.engine);
      const modelBadge = el("span", `badge ${wrong ? "error" : "model"}`, wrong ? `asked ${run.requestedModel} · ran ${run.engine}` : `ran ${run.engine}`);
      modelBadge.title = wrong
        ? "The API answered with a different model than the tier's mapping asked for."
        : "The model the API reported answering. This, not the tier badge, is what actually ran.";
      badges.push(modelBadge);
    }
  }
  if (run.agent) {
    const phase = run.agent.phase;
    const agentBadge = el("span", `badge agent ${phase === "preparing" ? "running" : phase}`, `${AGENT_LABELS[run.agent.name] ?? run.agent.name} · ${phase}`);
    agentBadge.title = "The coding agent launched for this run, and where it is.";
    badges.push(agentBadge);
  } else if (run.pick && run.done) {
    const pickBadge = el("span", "badge agent", `→ ${AGENT_LABELS[run.pick.agent] ?? run.pick.agent}`);
    pickBadge.title = `Picked, not launched: ${run.pick.why}`;
    badges.push(pickBadge);
  }
  if (run.failed) badges.push(el("span", "badge error", "failed"));
  return badges;
}

/** Total time · tokens · cost, with — for anything not measured. */
function runMeta(run) {
  const meta = el("span", "meta");
  meta.title = "Total time · tokens · cost. — means not measured (nothing billed), never zero.";
  meta.append(
    document.createTextNode(`${ms(run.totalMs)} · `),
    measured(run.tokens, (v) => `${v} tok`),
    document.createTextNode(" · "),
    measured(run.costUsd, (v) => `$${v.toFixed(6)}`),
  );
  return meta;
}

let filter = "all";
const matches = (run) =>
  filter === "all" ||
  (filter === "failed" && run.failed) ||
  (filter === "simulated" && run.simulated) ||
  (filter === "deterministic" && run.lane === "deterministic");

function render(run) {
  let node = nodes.get(run.id);
  if (!node) {
    const empty = runsEl.querySelector(".empty");
    if (empty) empty.remove();
    node = el("article", "run");
    const head = el("button", "run-head");
    head.type = "button";
    head.addEventListener("click", () => {
      pinned = run.id;
      renderFlow();
    });
    node.append(head, el("div", "track"));
    nodes.set(run.id, node);
    runsEl.prepend(node);
  }
  node.classList.toggle("failed", Boolean(run.failed));
  node.hidden = !matches(run);

  // The list stays scannable: request, strip, and the one or two badges that say where the run is. The rest lives in the detail pane.
  const summary = node.querySelector(".run-head");
  summary.replaceChildren(el("span", "request", run.request), pipelineStrip(run), ...runBadges(run, false), runMeta(run));

  const track = node.querySelector(".track");
  track.replaceChildren();
  const span = Math.max(...[...run.stages.values()].map((event) => event.t ?? 0), 0);
  const keys = [...run.stages.keys()];
  const ordered = STAGES.flatMap((stage) =>
    stage === "execute" ? keys.filter((key) => key.startsWith("execute:")).sort() : keys.includes(stage) ? [stage] : [stage],
  );

  for (const key of [...new Set(ordered)]) {
    const event = run.stages.get(key);
    const row = el("div", `stage ${event ? kindClass(event) : "pending"}`);
    const name = el("span", "name", key.startsWith("execute:") ? `execute #${key.split(":")[1]}` : key);
    name.title = STAGE_HELP[key.split(":")[0]] ?? "";
    row.append(name);
    const kindBadge = el("span", `badge ${event ? kindClass(event) : "tier"}`, event ? (event.status === "ok" ? event.kind : event.status) : "pending");
    kindBadge.title = KIND_HELP[event ? kindClass(event) : "pending"];
    row.append(kindBadge);
    const detail = el("span", "detail", event ? detailFor(event) : "waiting");
    if (event?.stage === "route" && event.data?.read) detail.title = readTooltip(event.data.read);
    row.append(detail);
    row.append(waterfall(event, span));
    row.append(el("span", "ms", event ? ms(event.latencyMs) : ""));
    track.append(row);
  }
}

const elapsed = (from, to) => {
  if (!Number.isFinite(from)) return "—";
  const seconds = Math.max(0, Math.round(((Number.isFinite(to) ? to : Date.now()) - from) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
};

function button(label, className, onClick, { disabled = false, tip } = {}) {
  const node = el("button", `agent-btn ${className ?? ""}`, label);
  node.type = "button";
  node.disabled = disabled;
  if (tip) node.title = tip;
  node.addEventListener("click", onClick);
  return node;
}

/**
 * The auto-launch switch, and what it decided (or would decide) for this run.
 * The router picks the agent; the gates decide whether a run is launched at all.
 */
function autoSwitch(run) {
  const box = el("div", "agent-auto");
  const label = el("label");
  const input = el("input");
  input.type = "checkbox";
  input.checked = agentsInfo.auto;
  input.addEventListener("change", () => setAuto(input.checked, input));
  label.append(input, document.createTextNode(" Auto-launch the router's pick"));
  box.append(label);
  const decision = run.autoLaunch;
  let note = null;
  if (run.autoRefused) note = `Auto-launch tried and was refused: ${run.autoRefused}`;
  else if (decision && !decision.launch) note = `${agentsInfo.auto ? "Auto-launch skipped this run" : "Auto-launch would skip this run"}: ${decision.reason}.`;
  else if (decision?.launch && !agentsInfo.auto) note = `Auto-launch would launch this run: ${decision.reason}.`;
  // On, yet this run passed and has no agent: it finished before the switch was turned on.
  else if (decision?.launch) note = "This run finished before auto-launch was on; it applies to runs that finish from now on.";
  if (note) box.append(el("span", "agent-why", note));
  if (autoError) box.append(el("span", "agent-why s-err", autoError));
  return box;
}

async function setAuto(on, input) {
  input.disabled = true;
  try {
    const response = await fetch("/agents/auto", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }) });
    const outcome = await response.json().catch(() => ({}));
    if (response.ok) {
      agentsInfo.auto = Boolean(outcome.auto);
      autoError = null;
    } else if (response.status === 404) {
      // The page is newer than the server process: it was started before the switch existed.
      autoError = "This canvas server predates the auto-launch switch. Restart it to use the switch.";
    } else autoError = outcome.error ?? `the switch failed (${response.status})`;
  } catch (error) {
    autoError = `the switch failed: ${String(error?.message ?? error)}`;
  } finally {
    input.disabled = false;
    renderFlow();
  }
}

async function agentCall(run, action, body = {}) {
  try {
    const response = await fetch(`/runs/${encodeURIComponent(run.id)}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const outcome = await response.json().catch(() => ({}));
    if (!response.ok) run.agentError = outcome.error ?? `${action} failed (${response.status})`;
    else run.agentError = null;
  } catch (error) {
    run.agentError = String(error?.message ?? error);
  }
  refreshHealth();
  renderAgent(run);
}

/**
 * The agent's closing report is Markdown. Render the subset agents actually
 * write (headings, paragraphs, lists, tables, quotes, code, bold, italics,
 * links) with DOM calls only: the text came from a model, so none of it is
 * ever parsed as HTML, and only http(s) links become anchors.
 */
function renderMarkdown(source) {
  const root = document.createDocumentFragment();
  const lines = String(source ?? "").split("\n");
  let paragraph = [];
  let list = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      const p = el("p");
      inlineMarkdown(p, paragraph.join(" "));
      root.append(p);
    }
    paragraph = [];
  };
  const closeList = () => {
    list = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      flushParagraph();
      closeList();
      const code = [];
      for (i += 1; i < lines.length && !lines[i].trim().startsWith("```"); i += 1) code.push(lines[i]);
      const pre = el("pre");
      pre.append(el("code", null, code.join("\n")));
      root.append(pre);
      continue;
    }
    if (!trimmed) {
      flushParagraph();
      closeList();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      closeList();
      const h = el(heading[1].length <= 2 ? "h4" : "h5");
      inlineMarkdown(h, heading[2].replace(/\s+#+$/, ""));
      root.append(h);
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      closeList();
      root.append(el("hr"));
      continue;
    }
    if (trimmed.startsWith("|")) {
      flushParagraph();
      closeList();
      const table = el("table");
      const cells = (row) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((cell) => cell.trim());
      let header = true;
      for (; i < lines.length && lines[i].trim().startsWith("|"); i += 1) {
        if (/^\|?[\s:|-]+\|?$/.test(lines[i].trim())) continue; // the |---|---| separator
        const tr = el("tr");
        for (const cell of cells(lines[i])) {
          const td = el(header ? "th" : "td");
          inlineMarkdown(td, cell);
          tr.append(td);
        }
        table.append(tr);
        header = false;
      }
      i -= 1;
      const wrap = el("div", "md-table");
      wrap.append(table);
      root.append(wrap);
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flushParagraph();
      const ordered = /\d/.test(item[2]);
      if (!list || list.ordered !== ordered) {
        list = { ordered, node: el(ordered ? "ol" : "ul") };
        root.append(list.node);
      }
      const li = el("li");
      inlineMarkdown(li, item[3]);
      list.node.append(li);
      continue;
    }
    if (trimmed.startsWith(">")) {
      flushParagraph();
      closeList();
      const quote = el("blockquote");
      inlineMarkdown(quote, trimmed.replace(/^>\s?/, ""));
      root.append(quote);
      continue;
    }
    if (list && /^\s{2,}/.test(line)) {
      // a wrapped list item continues the last bullet
      const last = list.node.lastElementChild;
      last.append(document.createTextNode(" "));
      inlineMarkdown(last, trimmed);
      continue;
    }
    closeList();
    paragraph.push(trimmed);
  }
  flushParagraph();
  return root;
}

/** Inline Markdown: `code`, **bold**, *italic* / _italic_, and [text](http…) links. Everything else stays text. */
function inlineMarkdown(parent, text) {
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|\*([^*\s][^*]*)\*|\b_([^_]+)_\b/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const [, code, bold, bold2, linkText, href, em, em2] = match;
    if (code !== undefined) parent.append(el("code", null, code));
    else if (bold !== undefined || bold2 !== undefined) {
      const strong = el("strong");
      inlineMarkdown(strong, bold ?? bold2);
      parent.append(strong);
    } else if (linkText !== undefined) {
      const a = el("a", null, linkText);
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      parent.append(a);
    } else parent.append(el("em", null, em ?? em2));
    last = match.index + match[0].length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

/** Asking to launch pins the run, so a newer run arriving cannot swap the panel out from under the confirm. */
function startConfirm(run, agent) {
  confirming = { id: run.id, agent };
  pinned = run.id;
  renderFlow();
}

/** The Agent panel for the selected run: the pick and its launch, or the launched agent's live steps. */
function renderAgent(run) {
  // Keep the step list where the reader left it: pinned to the bottom if they were following, else where they scrolled to.
  const oldList = agentBodyEl.querySelector(".agent-steps");
  const following = !oldList || oldList.scrollTop + oldList.clientHeight >= oldList.scrollHeight - 8;
  const oldScroll = oldList?.scrollTop ?? 0;
  agentBodyEl.replaceChildren();
  agentCaptionEl.classList.remove("live");
  if (!run) {
    agentCaptionEl.textContent = "";
    agentBodyEl.append(el("div", "agent-note", "No run selected."));
    return;
  }
  const pick = run.pick;
  const agent = run.agent;
  if (run.agentError) agentBodyEl.append(el("div", "agent-note s-err", run.agentError));

  if (!agent) {
    if (!pick) {
      agentCaptionEl.textContent = run.done ? "no pick" : "waiting for the route stage";
      agentBodyEl.append(el("div", "agent-note", run.done ? "This run ended before an agent was picked." : "The agent is picked at the route stage."));
      return;
    }
    const name = AGENT_LABELS[pick.agent] ?? pick.agent;
    const other = AGENT_LABELS[pick.alternative] ?? pick.alternative;
    agentCaptionEl.textContent = run.done ? "picked · not launched" : "picked · run still finishing";
    const head = el("div", "agent-pick");
    head.append(
      el("span", "agent-name", name),
      el("span", "badge tier", pick.model ? `model ${pick.model}` : "model: agent's default"),
      el("span", "badge tier", `rule ${pick.rule}`),
    );
    head.append(el("span", "agent-why", pick.why));
    agentBodyEl.append(head);
    if (run.session) {
      agentBodyEl.append(
        el(
          "div",
          "agent-note",
          `From Claude Code session ${run.session.id.slice(0, 8)}. Claude Code resumes a fork of it (the whole conversation; the original is not touched); Codex gets its last turns.`,
        ),
      );
    }
    if (agentsInfo.enabled) agentBodyEl.append(autoSwitch(run));

    const available = agentsInfo.available ?? {};
    if (!agentsInfo.enabled) {
      const note = el("div", "agent-note");
      note.append(
        document.createTextNode("Launching is off. Restart the canvas with "),
        el("code", null, "--agents"),
        document.createTextNode(" to run the picked agent from here."),
      );
      agentBodyEl.append(note);
      return;
    }
    if (confirming?.id === run.id) {
      const box = el("div", "agent-confirm");
      const label = AGENT_LABELS[confirming.agent];
      const text = el("div");
      text.append(
        document.createTextNode(`${label} will run headless in a new git worktree on branch `),
        el("code", null, `canvas/${run.id}`),
        document.createTextNode(
          ", cut from HEAD, and may edit files there. Uncommitted changes in your checkout are not included. Nothing is committed or pushed.",
        ),
      );
      const row = el("div", "agent-actions");
      row.append(
        button(`Confirm: launch ${label}`, "primary", () => {
          const chosen = confirming.agent;
          confirming = null;
          agentCall(run, "launch", { agent: chosen });
        }),
        button("Back", "", () => {
          confirming = null;
          renderAgent(run);
        }),
      );
      box.append(text, row);
      agentBodyEl.append(box);
      return;
    }
    const row = el("div", "agent-actions");
    const missing = (key) => (available[key] === false ? `${AGENT_LABELS[key]} CLI was not found on this machine` : undefined);
    row.append(
      button(`Launch ${name}`, "primary", () => startConfirm(run, pick.agent), {
        disabled: !run.done || available[pick.agent] === false,
        tip: missing(pick.agent) ?? (run.done ? undefined : "wait for the run to finish"),
      }),
      button(`Use ${other} instead`, "", () => startConfirm(run, pick.alternative), {
        disabled: !run.done || available[pick.alternative] === false,
        tip: missing(pick.alternative),
      }),
    );
    agentBodyEl.append(row);
    return;
  }

  const phase = agent.phase ?? "preparing";
  const live = phase === "running" || phase === "preparing";
  agentCaptionEl.textContent = phase;
  agentCaptionEl.classList.toggle("live", live);
  const status = el("div", "agent-status");
  status.append(el("span", `agent-pill ${phase}`, phase), el("span", "agent-name", agent.label ?? agent.name));
  if (agent.auto) status.append(el("span", "badge tier", "auto-launched"));
  if (agent.session?.mode === "resume") status.append(el("span", "badge tier", `forked session ${agent.session.id.slice(0, 8)}`));
  else if (agent.session?.mode === "transcript") status.append(el("span", "badge tier", `transcript · ${agent.session.turns} turns`));
  if (agent.picked && agent.picked !== agent.name) status.append(el("span", "badge tier", `picked ${AGENT_LABELS[agent.picked] ?? agent.picked}, switched`));
  const asked = agent.model ?? "agent default";
  const ran = agent.reportedModel;
  // An alias ("haiku") resolving to its full id ("claude-haiku-5-5") is the same model, not a switch.
  const differs = Boolean(ran) && Boolean(agent.model) && !ran.includes(agent.model);
  const modelBadge = el("span", `badge ${differs ? "error" : "tier"}`, differs ? `asked ${asked} · ran ${ran}` : `model ${ran ?? asked}`);
  modelBadge.title = "The model asked for, and the one the agent reported running.";
  status.append(modelBadge);
  const meta = el("span", "agent-meta");
  meta.append(el("span", null, `⏱ ${elapsed(agent.startedAt, agent.endedAt)}`), el("span", null, `${agent.steps.size} steps`));
  const tok = el("span");
  tok.append(measured(agent.tokens, (v) => `${v} tok`));
  tok.title = "Tokens the agent reported. — means none reported yet.";
  meta.append(tok);
  if (typeof agent.reportedCostUsd === "number") {
    const cost = el(
      "span",
      null,
      `~$${agent.reportedCostUsd.toFixed(4)} (CLI estimate${agent.reportedCostIncludesSession ? ", incl. the original session" : ""})`,
    );
    cost.title = `Claude Code's own estimate from a price list. Not a billed figure, so it is not counted in Cost.${
      agent.reportedCostIncludesSession ? " A resumed fork's estimate also counts what the session it was forked from had already spent." : ""
    }`;
    meta.append(cost);
  }
  status.append(meta);
  if (live) status.append(button("Cancel", "danger", () => agentCall(run, "cancel")));
  agentBodyEl.append(status);

  const where = el("div", "agent-meta");
  if (agent.branch) where.append(el("code", null, agent.branch));
  if (agent.worktree) where.append(el("code", null, agent.worktree));
  agentBodyEl.append(where);

  const list = el("ul", "agent-steps");
  const steps = [...agent.steps.values()];
  if (!steps.length) list.append(el("li", "running", phase === "preparing" ? "creating worktree…" : "waiting for the agent's first step…"));
  for (const step of steps) {
    const item = el("li", `${step.status ?? "ok"} ${step.type}`);
    // An MCP tool's full name (mcp__playwright__browser_take_screenshot) overruns the column; its last part says what it did.
    const type = el("span", "s-type", String(step.tool ?? step.type).replace(/^mcp__.+__/, ""));
    if (step.tool) type.title = step.tool;
    item.append(el("span", "s-dot"), type);
    const label = el("span", "s-label", step.label || step.type);
    if (step.error) label.append(el("span", "s-err", step.error));
    if (step.evidence?.length) label.append(el("span", "s-shot", ` 📷 ${step.evidence.length}`));
    item.append(label);
    list.append(item);
  }
  if (agent.suppressedSteps) list.append(el("li", "", `… ${agent.suppressedSteps} more steps not shown`));
  agentBodyEl.append(list);
  list.scrollTop = following ? list.scrollHeight : oldScroll;

  if (phase === "failed" && agent.error) agentBodyEl.append(el("div", "agent-result failed", agent.error));
  else if (agent.result) {
    const report = el("div", "agent-result md");
    report.append(renderMarkdown(agent.result));
    agentBodyEl.append(report);
  }
  if (agent.evidence?.length || agent.evidenceDropped) agentBodyEl.append(evidenceGallery(run, agent));
  if (agent.filesChanged?.length) {
    const files = el("div", "agent-files");
    files.append(el("span", "agent-note", `${agent.filesChanged.length} file(s) changed:`));
    for (const file of agent.filesChanged) files.append(el("code", null, file));
    agentBodyEl.append(files);
  } else if (!live) agentBodyEl.append(el("div", "agent-note", "No files changed in the worktree."));
  if (agent.next) {
    const next = el("div", "agent-note");
    next.append(document.createTextNode("Review it: "), el("code", null, agent.next));
    agentBodyEl.append(next);
  }
}

/** Screenshots the agent took (a tool's result) or left in the worktree, each opening full size in a new tab. */
function evidenceGallery(run, agent) {
  const box = el("div", "agent-evidence");
  const count = agent.evidence?.length ?? 0;
  const head = el("span", "agent-note", `${count} screenshot${count === 1 ? "" : "s"} as evidence`);
  if (agent.evidenceDropped) head.append(document.createTextNode(` · ${agent.evidenceDropped} not kept (over the limit or unreadable)`));
  box.append(head);
  const grid = el("div", "evidence-grid");
  for (const shot of agent.evidence ?? []) {
    const href = `/runs/${encodeURIComponent(run.id)}/evidence/${encodeURIComponent(shot.name)}`;
    const link = el("a", "evidence-item");
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener";
    const img = el("img");
    img.src = href;
    img.loading = "lazy";
    const caption = shot.from === "worktree" ? shot.path : `from ${String(agent.steps.get(shot.stepId)?.tool ?? "a tool").replace(/^mcp__.+__/, "")}`;
    img.alt = `Screenshot ${shot.name}, ${caption}`;
    link.title = `${caption} · ${Math.max(1, Math.round(shot.bytes / 1024))} KB`;
    link.append(img, el("span", "evidence-cap", caption));
    grid.append(link);
  }
  box.append(grid);
  return box;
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
  // A completed run that really called a model: if it reported no tokens, "none billed" would be a claim we cannot make.
  const modelRuns = done.filter((run) => run.kind === "model").length;
  const tiers = done.reduce((acc, run) => ((acc[run.tier ?? "?"] = (acc[run.tier ?? "?"] ?? 0) + 1), acc), {});

  // Four headline numbers; the rest sit behind "more". Errors jump to the front the moment there is one.
  const tiles = [
    {
      label: "Runs",
      value: String(all.length),
      sub: `${done.length} complete`,
      tip: "Runs seen since this page connected, plus the server's buffer. Complete means the run reached its result stage.",
    },
    {
      label: "p50 latency",
      tip: "Median total time per completed run; p95 is the slow tail. The line is the last 30 runs, and unmeasured runs leave gaps.",
      value: ms(percentile(durations, 50)),
      sub: `p95 ${ms(percentile(durations, 95))}`,
      extra: sparkline(done.slice(-30).map((run) => run.totalMs)),
    },
    {
      label: "Deterministic",
      tip: "Completed runs answered by solumbe alone, with no model. The bar splits deterministic (green), model (purple) and simulated (striped).",
      value: `${deterministic}/${done.length || 0}`,
      sub: "answered with no model",
      extra: splitBar([
        { label: "deterministic", count: deterministic, cls: "deterministic" },
        { label: "model", count: done.filter((run) => run.lane && run.lane !== "deterministic" && !run.simulated).length, cls: "model" },
        { label: "simulated", count: simulated, cls: "simulated" },
      ]),
    },
    {
      label: "Cost",
      tip: "Only when tokens and a price were both known. — means nothing was spent, or spend exists but could not be priced (the API returns no price). Never an estimate.",
      node: measured(costs.length ? costs.reduce((a, b) => a + b, 0) : null, (v) => `$${v.toFixed(4)}`),
      sub: costs.length ? "measured" : tokens.length ? "not priced: the API returns none" : modelRuns ? "not measured" : "nothing spent",
    },
    {
      label: "Errors",
      tip: "Runs where any stage failed. Failed runs get a red outline; use the Failed filter to isolate them.",
      value: String(failed),
      sub: failed ? "see failed runs" : "none",
      secondary: !failed,
      alert: failed > 0,
    },
    {
      label: "Simulated",
      tip: "Runs where a stand-in lane was reached instead of a model. Nothing was called, so nothing is measured for them.",
      value: String(simulated),
      sub: simulated ? "no model was called" : "none",
      secondary: true,
    },
    {
      label: "Tokens",
      tip: "Tokens a provider reported as billed. — means none were billed, not zero.",
      node: measured(tokens.length ? tokens.reduce((a, b) => a + b, 0) : null),
      sub: tokens.length ? "billed" : modelRuns ? "not reported" : "none billed",
      secondary: true,
    },
    {
      secondary: true,
      label: "Tier mix",
      tip: "How completed runs were routed: c = cheap, m = mid, p = premium. Advisory: graded against outcomes, but no tier arithmetic has yet been shown to order them.",
      small: true,
      value:
        TIER_ORDER.filter((tier) => tiers[tier])
          .map((tier) => `${tier[0]}${tiers[tier]}`)
          .join(" ") || "—",
      sub: "c · m · p tiers",
      extra: splitBar(TIER_ORDER.filter((tier) => tiers[tier]).map((tier, i) => ({ label: `tier ${tier}`, count: tiers[tier], cls: `t${i % 4}` }))),
    },
  ];

  tilesEl.replaceChildren();
  tilesEl.classList.toggle("expanded", tilesExpanded);
  runCountEl.textContent = all.length ? String(all.length) : "";
  const hidden = tiles.filter((tile) => tile.secondary).length;
  for (const tile of tiles) {
    const node = el("div", `tile${tile.secondary ? " secondary" : ""}${tile.alert ? " alert" : ""}`);
    node.title = tile.tip ?? "";
    node.append(el("div", "label", tile.label));
    const value = el("div", tile.small ? "value small" : "value");
    if (tile.node) value.append(tile.node);
    else value.textContent = tile.value;
    node.append(value, el("div", "sub", tile.sub));
    if (tile.extra) node.append(tile.extra);
    tilesEl.append(node);
  }
  const more = el("button", "tile-more");
  more.type = "button";
  more.setAttribute("aria-expanded", String(tilesExpanded));
  more.append(el("b", null, tilesExpanded ? "–" : `+${hidden}`), document.createTextNode(tilesExpanded ? "fewer" : "more totals"));
  more.addEventListener("click", () => {
    tilesExpanded = !tilesExpanded;
    pref.set("tiles", tilesExpanded ? "open" : "closed");
    renderTiles();
    tilesEl.querySelector(".tile-more")?.focus();
  });
  tilesEl.append(more);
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
    renderRate();
    renderHeat();
    renderFlow(event.stage);
  };
}

document.getElementById("filters").addEventListener("click", (clickEvent) => {
  const chip = clickEvent.target.closest("button[data-filter]");
  if (!chip) return;
  filter = chip.dataset.filter;
  for (const other of document.querySelectorAll("#filters button")) other.classList.toggle("on", other === chip);
  for (const run of runs.values()) render(run);
});

formEl.addEventListener("submit", async (submitEvent) => {
  submitEvent.preventDefault();
  const request = inputEl.value.trim();
  if (!request) return;
  const button = formEl.querySelector("button");
  button.disabled = true;
  try {
    await fetch("/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ request, source: "canvas" }) });
    inputEl.value = "";
    // Whoever just typed a request wants to watch it, not whatever run was pinned before.
    pinned = null;
    confirming = null;
  } finally {
    button.disabled = false;
  }
});

function refreshHealth() {
  return fetch("/health")
    .then((response) => response.json())
    .then((health) => {
      repoEl.textContent = `· ${health.repo}`;
      const changed = Boolean(health.agents?.enabled) !== agentsInfo.enabled || Boolean(health.agents?.auto) !== agentsInfo.auto;
      agentsInfo = { enabled: Boolean(health.agents?.enabled), available: health.agents?.available ?? {}, auto: Boolean(health.agents?.auto) };
      if (changed) renderFlow();
    })
    .catch(() => {
      repoEl.textContent = "· repo unknown";
    });
}
refreshHealth();

/** While an agent runs, its elapsed clock ticks even when no event arrives. */
window.setInterval(() => {
  const all = [...runs.values()];
  const run = pinned ? runs.get(pinned) : all[all.length - 1];
  if (run?.agent && (run.agent.phase === "running" || run.agent.phase === "preparing") && confirming === null) renderAgent(run);
}, 1000);

flowLiveEl.addEventListener("click", () => {
  pinned = null;
  renderFlow();
});

/** The run on screen right now: the pinned one, else the newest. */
const currentRun = () => {
  const all = [...runs.values()];
  return pinned ? runs.get(pinned) : all[all.length - 1];
};

function selectTab(name) {
  tab = name;
  applyTab(currentRun());
}
for (const button of tabButtons) button.addEventListener("click", () => selectTab(button.dataset.tab));
document.querySelector(".tabs").addEventListener("keydown", (keyEvent) => {
  if (keyEvent.key !== "ArrowLeft" && keyEvent.key !== "ArrowRight") return;
  const index = tabButtons.findIndex((button) => button.getAttribute("aria-selected") === "true");
  const next = tabButtons[(index + (keyEvent.key === "ArrowRight" ? 1 : tabButtons.length - 1)) % tabButtons.length];
  selectTab(next.dataset.tab);
  next.focus();
});

/** j / k walk the visible list, newest first, the same order it is drawn in. */
function step(delta) {
  const visible = [...runsEl.querySelectorAll(".run:not([hidden])")];
  if (!visible.length) return;
  const ids = visible.map((node) => [...nodes].find(([, value]) => value === node)?.[0]);
  const at = ids.indexOf(currentRun()?.id);
  const id = ids[Math.min(ids.length - 1, Math.max(0, at === -1 ? 0 : at + delta))];
  pinned = id;
  renderFlow();
  nodes.get(id)?.scrollIntoView({ block: "nearest" });
}

const openGuide = () => {
  if (!guideEl.open) guideEl.showModal();
};
document.getElementById("guide-open").addEventListener("click", openGuide);
document.getElementById("guide-close").addEventListener("click", () => guideEl.close());
guideEl.addEventListener("click", (clickEvent) => {
  if (clickEvent.target === guideEl) guideEl.close(); // a click on the backdrop
});

document.addEventListener("keydown", (keyEvent) => {
  if (keyEvent.metaKey || keyEvent.ctrlKey || keyEvent.altKey || guideEl.open) return;
  const typing = typeof keyEvent.target?.closest === "function" && keyEvent.target.closest("input, textarea, [contenteditable]");
  if (typing) {
    if (keyEvent.key === "Escape") inputEl.blur();
    return;
  }
  const actions = {
    "/": () => inputEl.focus(),
    "?": openGuide,
    j: () => step(1),
    k: () => step(-1),
    l: () => flowLiveEl.click(),
    1: () => selectTab("agent"),
    2: () => selectTab("stages"),
  };
  const action = actions[keyEvent.key];
  if (!action) return;
  keyEvent.preventDefault();
  action();
});

// First visit: a three-step intro, until the reader says "Got it".
if (pref.get("intro") !== "done") introEl.hidden = false;
document.getElementById("intro-close").addEventListener("click", () => {
  introEl.hidden = true;
  pref.set("intro", "done");
});
document.getElementById("intro-guide").addEventListener("click", openGuide);

if (pref.get("trends") === "open") trendsEl.open = true;
trendsEl.addEventListener("toggle", () => pref.set("trends", trendsEl.open ? "open" : "closed"));

renderTiles();
renderRate();
renderHeat();
renderFlow();
window.setInterval(renderRate, 2000);
connect();
