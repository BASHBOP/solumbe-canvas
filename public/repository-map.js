import { api, el } from "./dom.js";
const id = (name) => document.getElementById(name);
const dialog = id("code-map"),
  body = id("map-body"),
  select = id("map-file");
let map,
  view = "graph",
  generation = 0;
const control = (text, fn) => {
  const b = el("button", null, text);
  b.type = "button";
  b.onclick = fn;
  return b;
};
let observer;
function choose(path) {
  select.value = path;
  render();
}
function group(heading, paths) {
  const g = el("section", "map-neighbours");
  g.append(el("h3", null, heading));
  for (const path of paths) g.append(control(path, () => choose(path)));
  if (!paths.length) g.append(el("p", "quiet", "None resolved"));
  return g;
}
function connect(graph, center) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("aria-hidden", "true");
  graph.prepend(svg);
  const draw = () => {
    svg.replaceChildren();
    if (!graph.isConnected || window.matchMedia("(max-width:650px)").matches) return;
    const bounds = graph.getBoundingClientRect(),
      focus = center.getBoundingClientRect();
    graph.querySelectorAll(".map-neighbours").forEach((group, index) => {
      const area = group.getBoundingClientRect();
      for (const node of group.querySelectorAll("button")) {
        const rect = node.getBoundingClientRect(),
          mid = rect.top + rect.height / 2;
        if (mid < area.top || mid > area.bottom) continue;
        const x1 = (index ? focus.right : rect.right) - bounds.left,
          x2 = (index ? rect.left : focus.left) - bounds.left;
        const y1 = (index ? focus.top + focus.height / 2 : mid) - bounds.top,
          y2 = (index ? mid : focus.top + focus.height / 2) - bounds.top;
        const path = document.createElementNS(ns, "path"),
          x = (x1 + x2) / 2;
        path.setAttribute("d", `M ${x1} ${y1} C ${x} ${y1}, ${x} ${y2}, ${x2} ${y2}`);
        svg.append(path);
      }
    });
  };
  observer = new window.ResizeObserver(draw);
  observer.observe(graph);
  graph.addEventListener("scroll", draw, true);
  draw();
}
async function render() {
  const current = ++generation;
  observer?.disconnect();
  body.replaceChildren();
  for (const mode of ["graph", "detail"]) id("map-" + mode).setAttribute("aria-pressed", String(mode === view));
  const file = map?.files.find((f) => f.path === select.value);
  if (!file) return;
  const incoming = map.files.filter((f) => f.dependencies.includes(file.path)).map((f) => f.path);
  if (view === "graph") {
    const graph = el("div", "map-network"),
      center = el("div", "map-center");
    center.append(
      el("small", null, "Selected file"),
      el("strong", null, file.path),
      control("Inspect source →", () => {
        view = "detail";
        render();
      }),
    );
    graph.append(group("Imported by", incoming), center, group("Imports", file.dependencies));
    body.append(graph);
    connect(graph, center);
    return;
  }
  body.append(
    el("h3", null, file.path),
    el("p", "quiet", file.symbols.length + " indexed declarations · " + file.dependencies.length + " resolved file dependencies"),
  );
  const symbol = el("select");
  symbol.setAttribute("aria-label", "Declaration");
  const first = el("option", null, "Start of file");
  first.value = 1;
  symbol.append(first);
  for (const s of file.symbols) {
    const o = el("option", null, s.type + " " + s.name + " · L" + s.line);
    o.value = s.line;
    symbol.append(o);
  }
  const source = el("pre", "map-source"),
    explanation = el("section", "map-explanation");
  explanation.setAttribute("aria-live", "polite");
  const explain = control("Explain excerpt with local model", async () => {
    const line = Number(symbol.value);
    const token = ++attempt;
    explain.disabled = true;
    explanation.textContent = "Reading source with Ollama…";
    try {
      const response = await fetch("/workspace/map/explain", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: map.revision, path: file.path, line }),
      });
      const data = await response.json();
      if (current !== generation || token !== attempt) return;
      if (!response.ok) throw Error(data.error);
      explanation.replaceChildren(
        el("strong", null, "AI interpretation · " + data.model),
        el("p", null, data.description),
        el("code", null, "L" + data.line + " · " + data.quote),
      );
    } catch (error) {
      if (current === generation && token === attempt) explanation.textContent = error.message;
    } finally {
      if (current === generation && token === attempt) explain.disabled = false;
    }
  });
  let attempt = 0;
  explain.disabled = true;
  const imports = el("details");
  imports.append(el("summary", null, "Import specifiers (" + file.imports.length + ")"), el("pre", "map-source", file.imports.join("\n") || "None recorded"));
  body.append(symbol, source, explain, explanation, imports);
  source.textContent = "Loading source…";
  try {
    const { content } = await api("/workspace/map/source", { path: file.path, revision: map.revision });
    if (current !== generation) return;
    const lines = content.split("\n");
    symbol.onchange = () => {
      attempt++;
      explanation.replaceChildren();
      explain.disabled = false;
      const start = Number(symbol.value) - 1;
      source.textContent = lines
        .slice(start, start + 31)
        .map((s, i) => String(i + start + 1).padStart(4) + "  " + s)
        .join("\n");
    };
    symbol.onchange();
  } catch (error) {
    if (current === generation) source.textContent = error.message;
  }
}
id("map-open").onclick = async () => {
  dialog.showModal();
  const current = ++generation;
  body.textContent = "Reading the committed source…";
  id("map-revision").textContent = "";
  select.replaceChildren();
  map = null;
  try {
    const loaded = await api("/workspace/map");
    if (current !== generation || !dialog.open) return;
    map = loaded;
    id("map-revision").textContent = map.revision
      ? "Commit " + map.revision.slice(0, 8) + " · " + map.files.length + " of " + map.eligible + " source files indexed"
      : "No commits";
    if (!map.files.length) {
      body.textContent = "No supported source files at this revision.";
      return;
    }
    for (const f of map.files) {
      const opt = el("option", null, f.path);
      opt.value = f.path;
      select.append(opt);
    }
    choose(map.files.reduce((best, f) => (f.dependencies.length > best.dependencies.length ? f : best)).path);
  } catch (error) {
    if (current === generation) body.textContent = error.message;
  }
};
dialog.onclose = () => {
  generation++;
  observer?.disconnect();
};
select.onchange = render;
for (const mode of ["graph", "detail"])
  id("map-" + mode).onclick = () => {
    if (map?.files.length) {
      view = mode;
      render();
    }
  };

if (window.location.hash === "#code-map") id("map-open").click();
