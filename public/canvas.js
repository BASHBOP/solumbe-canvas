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

function apply(event) {
  const run = ensureRun(event);
  run.source = event.source ?? run.source;
  if (event.stage === "received") {
    run.request = event.data?.request ?? run.request;
    run.receivedAt = Date.parse(event.ts);
  }
  if (event.stage === "route") {
    run.tier = event.data?.tier ?? null;
    run.routeSource = event.data?.source ?? null;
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
      return `${data.lane} · ${data.engine}${modelMismatch(data.requestedModel, data.engine) ? ` (asked ${data.requestedModel})` : ""}${data.willRetry ? " · retrying" : ""}`;
    case "validate":
      return data.ok ? `${(data.checks ?? []).length} checks passed` : `failed: ${(data.failedChecks ?? data.checks ?? []).length} check(s)`;
    case "result":
      return `${data.capability ?? "?"} · ${data.lane ?? "?"} · ${data.valid ? "valid" : "invalid"}`;
    default:
      return "";
  }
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
      return `tier ${data.tier ?? "?"}`;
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

/** Redraws the flow diagram for the pinned run, or the newest one. `fresh` is the stage that just arrived, so only it pulses. */
function renderFlow(fresh) {
  const all = [...runs.values()];
  const run = pinned ? runs.get(pinned) : all[all.length - 1];
  flowEl.replaceChildren();
  flowLiveEl.classList.toggle("on", !pinned);
  flowLiveEl.textContent = pinned ? "Follow live" : "Following live";
  if (!run) {
    flowCaptionEl.textContent = "waiting for a run";
    return;
  }
  const state = run.failed ? "failed" : run.done ? "complete" : "in flight";
  flowCaptionEl.textContent = `${clip(run.request, 60)} · ${state}`;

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
    node = el("details", "run");
    node.open = true;
    const head = el("summary");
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

  const summary = node.querySelector("summary");
  summary.replaceChildren();
  summary.append(el("span", "request", run.request));
  summary.append(pipelineStrip(run));
  if (run.tier) {
    const tierBadge = el("span", "badge tier", `tier ${run.tier}`);
    tierBadge.title = "Model tier the router suggested. Advisory: graded, not yet shown to order outcomes.";
    summary.append(tierBadge);
  }
  if (run.lane) {
    const kind = run.simulated ? "simulated" : (run.kind ?? "deterministic");
    const laneBadge = el("span", `badge ${kind}`, run.simulated ? `${run.lane} · simulated` : run.lane);
    laneBadge.title = `Execution lane: ${KIND_HELP[kind]}`;
    summary.append(laneBadge);
    if (kind === "model" && run.engine) {
      const wrong = modelMismatch(run.requestedModel, run.engine);
      const modelBadge = el("span", `badge ${wrong ? "error" : "model"}`, wrong ? `asked ${run.requestedModel} · ran ${run.engine}` : `ran ${run.engine}`);
      modelBadge.title = wrong
        ? "The API answered with a different model than the tier's mapping asked for."
        : "The model the API reported answering. This, not the tier badge, is what actually ran.";
      summary.append(modelBadge);
    }
  }
  if (run.failed) summary.append(el("span", "badge error", "failed"));
  const meta = el("span", "meta");
  meta.title = "Total time · tokens · cost. — means not measured (nothing billed), never zero.";
  meta.append(
    document.createTextNode(`${ms(run.totalMs)} · `),
    measured(run.tokens, (v) => `${v} tok`),
    document.createTextNode(" · "),
    measured(run.costUsd, (v) => `$${v.toFixed(6)}`),
  );
  summary.append(meta);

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
    row.append(el("span", "detail", event ? detailFor(event) : "waiting"));
    row.append(waterfall(event, span));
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
  // A completed run that really called a model: if it reported no tokens, "none billed" would be a claim we cannot make.
  const modelRuns = done.filter((run) => run.kind === "model").length;
  const tiers = done.reduce((acc, run) => ((acc[run.tier ?? "?"] = (acc[run.tier ?? "?"] ?? 0) + 1), acc), {});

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
      label: "Simulated",
      tip: "Runs where a stand-in lane was reached instead of a model. Nothing was called, so nothing is measured for them.",
      value: String(simulated),
      sub: simulated ? "no model was called" : "none",
    },
    {
      label: "Tokens",
      tip: "Tokens a provider reported as billed. — means none were billed, not zero.",
      node: measured(tokens.length ? tokens.reduce((a, b) => a + b, 0) : null),
      sub: tokens.length ? "billed" : modelRuns ? "not reported" : "none billed",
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
    },
    {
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
  for (const tile of tiles) {
    const node = el("div", "tile");
    node.title = tile.tip ?? "";
    node.append(el("div", "label", tile.label));
    const value = el("div", tile.small ? "value small" : "value");
    if (tile.node) value.append(tile.node);
    else value.textContent = tile.value;
    node.append(value, el("div", "sub", tile.sub));
    if (tile.extra) node.append(tile.extra);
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

flowLiveEl.addEventListener("click", () => {
  pinned = null;
  renderFlow();
});

renderTiles();
renderRate();
renderHeat();
renderFlow();
window.setInterval(renderRate, 2000);
connect();
