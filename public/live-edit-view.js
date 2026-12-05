import { colourCode } from "/code-colour.js";
// The tool owns execution. This clock only controls how much received text is visible.
import { el } from "/dom.js";

export function createLiveEditView(speed) {
  const get = (id) => document.getElementById(id);
  const panel = get("live-edit"),
    text = get("live-edit-text-lines"),
    state = get("live-edit-state");
  const pace = get("live-edit-speed"),
    pause = get("live-edit-pause");
  pace.replaceChildren(...Array.from(speed.options, (option) => option.cloneNode(true)));
  pace.value = speed.value;
  let run,
    stream,
    draft,
    navigation,
    pendingNavigation,
    timer,
    shown = 0,
    paused = false,
    connected = true;

  function row(value, line, file, highlight) {
    const node = el("div", highlight ? "edit-line at-line" : "edit-line");
    node.append(el("span", "edit-no", line ? String(line) : ""), colourCode(el("code"), value, file));
    return node;
  }
  function showReason(key, reason) {
    const note = get("live-edit-reason");
    const balloon = note.closest("details");
    if (balloon.dataset.reason !== key) {
      balloon.dataset.reason = key;
      balloon.hidden = !reason;
      balloon.open = Boolean(reason);
    }
    note.textContent = reason ?? "";
  }

  function render() {
    if (navigation) {
      const { phase, file, rows = [], first, line, reason } = navigation;
      panel.hidden = !stream;
      panel.classList.toggle("awaiting-patch", !file);
      const status = !connected
        ? "Connection interrupted"
        : phase === "planned"
          ? "Planned edit · Line " + line
          : file
            ? "Reading file"
            : "Scanning repository";
      if (state.textContent !== status) state.textContent = status;
      pause.disabled = true;
      get("live-edit-file").textContent = file ?? "";
      text.replaceChildren(...rows.map((value, i) => row(value, first + i, file, first + i === line)));
      showReason(JSON.stringify([run.id, file, line, reason]), reason);
      return;
    }
    const waiting = !draft?.text;
    panel.hidden = !stream && waiting;
    panel.classList.toggle("awaiting-patch", waiting);
    const steps = (run?.events ?? [])
      .filter((e) => e.id === run.id)
      .map((e) => e.data.step)
      .filter(Boolean);
    const result = draft && steps.find((s) => s.stepId === draft.id && ["ok", "error"].includes(s.status));
    const status =
      result?.status === "ok" || draft?.phase === "applied"
        ? shown < draft.text.length
          ? "Edit applied · " + (paused ? "display paused" : "displaying at " + pace.selectedOptions[0].textContent)
          : "Edit applied"
        : result?.status === "error"
          ? "Edit failed"
          : !connected
            ? "Connection interrupted · awaiting confirmation"
            : !stream
              ? "Run ended · edit unconfirmed"
              : draft
                ? draft.phase === "proposed"
                  ? "Patch proposed · awaiting tool result"
                  : "Composing · awaiting tool result"
                : "Waiting for an edit";
    if (state.textContent !== status) state.textContent = status;
    pause.disabled = !draft;
    if (!draft) return;
    get("live-edit-file").textContent = draft.file;
    const lines = draft.text.slice(0, shown).split("\n");
    const first = Math.max(0, lines.length - 4);
    text.replaceChildren(...lines.slice(first).map((value, i) => row(value, draft.line && draft.line + first + i, draft.file, i + first === lines.length - 1)));
    const line = draft.line && draft.line + lines.length - 1;
    const anchor = draft.file + ":" + line + " — ";
    const start = steps.findIndex((s) => s.stepId === draft.id);
    const preceding = start < 0 ? steps : steps.slice(0, start);
    const previousEdit = preceding.findLastIndex((s) => s.type === "file" || (s.type === "tool" && ["Edit", "Write", "MultiEdit"].includes(s.tool)));
    const reason =
      line &&
      preceding
        .slice(previousEdit + 1)
        .filter((s) => s.type === "message")
        .flatMap((s) => s.declarations ?? s.label.split("\n"))
        .findLast((m) => m.trim().startsWith(anchor));
    const explanation = line === draft.line && draft.reason ? draft.reason : reason ? reason.trim().slice(anchor.length) : "";
    showReason(JSON.stringify([run.id, draft.file, line, explanation]), explanation);
  }
  function advance() {
    timer = undefined;
    if (!draft || paused || shown >= draft.text.length) return;
    shown = Number(pace.value) === 0 ? draft.text.length : shown + (draft.text.codePointAt(shown) > 65535 ? 2 : 1);
    render();
    if (shown >= draft.text.length && pendingNavigation) {
      navigation = pendingNavigation;
      pendingNavigation = null;
      render();
    }
    if (shown < draft.text.length) timer = window.setTimeout(advance, Number(pace.value));
  }
  function reschedule() {
    window.clearTimeout(timer);
    advance();
  }
  speed.addEventListener("change", () => {
    pace.value = speed.value;
    reschedule();
  });
  pace.onchange = () => {
    speed.value = pace.value;
    speed.dispatchEvent(new window.Event("change"));
  };
  pause.onclick = () => {
    paused = !paused;
    pause.textContent = paused ? "Resume display" : "Pause display";
    reschedule();
  };
  return function update(next) {
    if (run?.id !== next?.id) {
      stream?.close();
      window.clearTimeout(timer);
      stream = null;
      draft = null;
      navigation = pendingNavigation = null;
      timer = undefined;
      shown = 0;
      paused = false;
      pause.textContent = "Pause display";
      text.replaceChildren();
      get("live-edit-file").textContent = get("live-edit-reason").textContent = "";
    }
    run = next;
    const running =
      (run?.agent?.agent === "claude" || run?.events?.some((e) => e.id === run.id && e.data?.livePatchEvents)) &&
      ["preparing", "running"].includes(run.agent.phase);
    if (!running) {
      navigation = pendingNavigation = null;
      stream?.close();
      stream = null;
    }
    if (running && !stream) {
      const source = new EventSource("/workspace/live-edit?id=" + encodeURIComponent(run.id));
      stream = source;
      connected = true;
      source.onopen = () => {
        if (stream === source) {
          connected = true;
          render();
        }
      };
      source.onerror = () => {
        if (stream === source) {
          connected = false;
          render();
        }
      };
      source.onmessage = (event) => {
        if (source !== stream) return;
        const snapshot = JSON.parse(event.data);
        if (!snapshot) return;
        if (["scanning", "reading", "planned"].includes(snapshot.phase)) {
          if (draft && shown < draft.text.length) pendingNavigation = snapshot;
          else navigation = snapshot;
          render();
          return;
        }
        navigation = pendingNavigation = null;
        if (!draft || snapshot.id !== draft.id || !snapshot.text.startsWith(draft.text)) {
          window.clearTimeout(timer);
          timer = undefined;
          shown = 0;
        }
        draft = snapshot;
        render();
        if (timer === undefined) advance();
      };
    }
    render();
  };
}
