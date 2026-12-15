export const STAGES = ["received", "classify", "context", "capability", "route", "execute", "validate", "result"];

export const AGENT_LABELS = { claude: "Claude Code", codex: "Codex", copilot: "GitHub Copilot", cursor: "Cursor" };
export const STAGE_HELP = {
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
export const ms = (value) => (typeof value === "number" ? `${value < 10 ? value.toFixed(1) : Math.round(value)}ms` : "—");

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
      if (data.gateStatus === "not-run") return "gate not run";
      return data.valid ? "valid" : "invalid";
    default:
      return "";
  }
}

const NODE_W = 104;
const NODE_H = 54;
const NODE_GAP = 40;
const FLOW_STEP = NODE_W + NODE_GAP;
/** Eight stages and the agent. Keep in step with the viewBox in canvas.html. */
const FLOW_W = (STAGES.length + 1) * FLOW_STEP - NODE_GAP;
const FLOW_H = 264;
const WAVE_AMP = 72;
const WAVE_MID = 18 + WAVE_AMP + NODE_H / 2;
/** Two full swells across the nine boxes. */
const WAVE_LEN = 4.5 * FLOW_STEP;
/** Matches the `wave-drift` duration in canvas.css. */
const WAVE_DRIFT_S = 9;

const nodeX = (i) => i * FLOW_STEP;
/** The wave's height at x: every box is centred on it. `shift` and `amp` make the fainter echoes. */
const waveY = (x, amp = WAVE_AMP, shift = 0) => WAVE_MID - amp * Math.sin(((x - NODE_W / 2) / WAVE_LEN) * 2 * Math.PI + shift);
function wavePath(from, to, amp = WAVE_AMP, shift = 0) {
  const points = [];
  for (let x = from; x < to; x += 6) points.push(x);
  points.push(to);
  return points.map((x, i) => `${i ? "L" : "M"}${x.toFixed(1)} ${waveY(x, amp, shift).toFixed(1)}`).join(" ");
}

export function drawPipeline(flowEl, run, fresh, detailFor = carriedFor) {
  flowEl.replaceChildren();
  const eventFor = (stage) => {
    if (stage !== "execute") return run.stages.get(stage);
    const attempts = [...run.stages.keys()].filter((key) => key.startsWith("execute:")).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
    return attempts.length ? run.stages.get(attempts[attempts.length - 1]) : run.stages.get("execute");
  };
  const events = STAGES.map(eventFor);
  const reached = events.map((event) => Boolean(event) && event.status !== "retry" && event.status !== "error");
  const attempts = [...run.stages.keys()].filter((key) => key.startsWith("execute:")).length;
  const agent = run.agent;
  const phase = agent?.phase;
  const agentSlot = STAGES.length;
  // One hop per stage: the last is result → agent, lit only once an agent is launched.
  const hops = STAGES.map((_, i) => {
    if (i === agentSlot - 1) return agent ? (phase === "running" || phase === "preparing" ? "live" : "done") : "idle";
    return reached[i] && reached[i + 1] ? "done" : reached[i] && !run.done && !run.failed ? "live" : "idle";
  });
  const head = agent ? agentSlot : reached.lastIndexOf(true);
  const reachX = head < 0 ? 0 : head === agentSlot ? FLOW_W : nodeX(head) + NODE_W / 2;
  const moving = hops.includes("live");

  const defs = svg("defs");
  for (const name of ["arrow", "arrow-live"]) {
    const marker = svg("marker", { id: name, viewBox: "0 0 8 8", refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: "auto" });
    marker.append(svg("path", { d: "M0 0 L8 4 L0 8 z", class: name }));
    defs.append(marker);
  }
  const waveGrad = svg("linearGradient", { id: "wave-grad", gradientUnits: "userSpaceOnUse", x1: 0, y1: 0, x2: FLOW_W, y2: 0 });
  ["deterministic", "model", "accent"].forEach((name, i) => waveGrad.append(svg("stop", { offset: i / 2, class: `stop-${name}` })));
  const swellGrad = svg("linearGradient", { id: "swell-grad", x1: 0, y1: 0, x2: 0, y2: 1 });
  swellGrad.append(svg("stop", { offset: 0, class: "swell-top" }), svg("stop", { offset: 1, class: "swell-bottom" }));
  const reach = svg("clipPath", { id: "wave-reach" });
  reach.append(svg("rect", { x: 0, y: 0, width: reachX, height: FLOW_H }));
  defs.append(waveGrad, swellGrad, reach);
  flowEl.append(defs);

  // The wave itself: a dotted course for the whole pipeline, lit as far as the run has got.
  // The echoes drift only while something is in flight; the delay keeps them in step across redraws.
  const crest = wavePath(0, FLOW_W);
  const drift = `--wave-len:${WAVE_LEN}px;animation-delay:-${((Date.now() / 1000) % WAVE_DRIFT_S).toFixed(2)}s`;
  const echoes = svg("g", { class: `wave-echoes${moving ? " moving" : ""}`, style: drift });
  echoes.append(
    svg("path", { d: wavePath(-WAVE_LEN, FLOW_W, WAVE_AMP * 1.12, -0.7), class: "wave-echo c" }),
    svg("path", { d: wavePath(-WAVE_LEN, FLOW_W, WAVE_AMP * 0.62, 0.9), class: "wave-echo a" }),
    svg("path", { d: wavePath(-WAVE_LEN, FLOW_W, WAVE_AMP * 0.36, 2.1), class: "wave-echo b" }),
  );
  flowEl.append(
    svg("path", { d: `${crest} L${FLOW_W} ${FLOW_H} L0 ${FLOW_H} Z`, class: "swell", fill: "url(#swell-grad)", "clip-path": "url(#wave-reach)" }),
    echoes,
    svg("path", { d: crest, class: "wave base" }),
    svg("path", { d: crest, class: "wave reached", stroke: "url(#wave-grad)", "clip-path": "url(#wave-reach)" }),
  );

  hops.forEach((state, i) => {
    const from = nodeX(i) + NODE_W;
    flowEl.append(
      svg("path", { d: wavePath(from + 2, from + NODE_GAP - 4), class: `edge ${state}`, "marker-end": `url(#${state === "live" ? "arrow-live" : "arrow"})` }),
    );
    if (state === "live") {
      const packet = svg("g", { class: "flow-packet" });
      packet.append(
        svg("path", { d: "M-5 -4 L5 0 L-5 4 Z", fill: "var(--accent)" }),
        svg("animateMotion", { path: wavePath(from + 2, from + NODE_GAP - 4), dur: "1s", repeatCount: "indefinite", rotate: "auto" }),
      );
      flowEl.append(packet);
    }
  });

  /** A box riding the wave, with what it handed on underneath. */
  const drawNode = (i, cls, tip, [name, kind, time], carried) => {
    const x = nodeX(i);
    const top = waveY(x + NODE_W / 2) - NODE_H / 2;
    const group = svg("g", { class: `fnode ${cls}`, transform: `translate(${x} ${top.toFixed(1)})` });
    group.dataset.tip = tip;
    group.append(svg("rect", { width: NODE_W, height: NODE_H, rx: 8 }));
    group.append(svg("text", { x: 10, y: 19, class: "n-name" }, name));
    group.append(svg("text", { x: 10, y: 34, class: "n-kind" }, kind));
    group.append(svg("text", { x: 10, y: 48, class: "n-ms" }, time));
    flowEl.append(group);
    if (carried)
      flowEl.append(svg("text", { x: x + NODE_W / 2, y: (top + NODE_H + 16).toFixed(1), class: "carried", "text-anchor": "middle" }, clip(carried, 17)));
    return top;
  };

  STAGES.forEach((stage, i) => {
    const event = events[i];
    const top = drawNode(
      i,
      `${event ? (event.status === "ok" ? event.kind : event.status) : "pending"}${fresh === stage ? " fresh" : ""}`,
      event ? `${STAGE_HELP[stage]}\n${detailFor(event)}` : STAGE_HELP[stage],
      [
        stage === "execute" && attempts > 1 ? `execute #${attempts}` : stage,
        event ? (event.status === "ok" ? event.kind : event.status) : "pending",
        event ? ms(event.latencyMs) : "",
      ],
      event ? carriedFor(event) : "",
    );
    if (stage === "execute" && attempts > 1) {
      flowEl.append(
        svg(
          "text",
          { x: nodeX(i) + NODE_W / 2, y: (top - 6).toFixed(1), class: "retries", "text-anchor": "middle" },
          `↻ ${attempts - 1} retr${attempts - 1 === 1 ? "y" : "ies"}`,
        ),
      );
    }
  });
  // The ninth box: the coding agent. Dashed while it is only a pick, lit once it is launched.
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
  drawNode(
    agentSlot,
    `${agentCls}${fresh === "agent" ? " fresh" : ""}`,
    `${STAGE_HELP.agent}${run.pick ? `\npicked ${AGENT_LABELS[run.pick.agent]}: ${run.pick.why}` : ""}`,
    ["agent", agent ? phase : run.pick && run.done ? "picked" : "pending", agent ? `${agent.steps?.size ?? agent.steps ?? 0} steps` : ""],
    agent ? (AGENT_LABELS[agent.name] ?? agent.name) : run.pick ? AGENT_LABELS[run.pick.agent] : "",
  );
  flowEl.append(svg("text", { x: 0, y: FLOW_H - 6, class: "carried-note" }, "under each box: what it handed to the next stage"));
}
