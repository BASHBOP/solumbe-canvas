import { colourCode } from "/code-colour.js";
// The tool owns execution. This clock only controls how much received text is visible.
import { el } from "/dom.js";
import { SECRET_FILE_NOTE, isSecretFile, presenting, shown as safeText, shownRows } from "./mask-view.js";
import { checkAfter, checkedText, declarationIndex, isPatchFile, patchTarget } from "./pair-margin.js";
import { NO_PLAIN, getReading, onReadingChange, splitReason } from "./plain-reading.js";
import { canMessage, clip, lineButton, marker, onSteeringChange, startMessage } from "./steering-store.js";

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
    showRaw = false,
    codeOpened = false,
    connected = true;
  // What the page may show of a snapshot. Agent text is untrusted: it is masked, stripped of
  // escape codes, and set as text only. A secret file shows a note and no lines.
  const seen = new WeakMap();
  function safe(snapshot) {
    if (!snapshot) return snapshot;
    const mode = presenting();
    const known = seen.get(snapshot);
    if (known?.mode === mode) return known.value;
    const secret = Boolean(snapshot.secret) || isSecretFile(snapshot.file);
    // A reason is `technical reason | plain: plain line`: Code shows the first, Plain the second.
    const split = snapshot.reason === undefined ? null : splitReason(snapshot.reason);
    const value = {
      ...snapshot,
      secret,
      rows: secret ? [] : shownRows(snapshot.rows ?? []),
      reason: split ? safeText(split.reason) : undefined,
      plain: split ? safeText(split.plain) : "",
      text: secret ? "" : snapshot.text,
    };
    seen.set(snapshot, { mode, value });
    return value;
  }
  function secretNote() {
    const note = el("div", "edit-line secret-note", SECRET_FILE_NOTE);
    note.setAttribute("role", "note");
    return note;
  }
  const margin = get("live-edit-margin"),
    raw = get("live-edit-raw"),
    targetNote = get("live-edit-target");

  function row(value, line, file, highlight) {
    const node = el("div", highlight ? "edit-line at-line" : "edit-line");
    node.append(lineButton(file, line, value), colourCode(el("code"), value, file));
    const messages = line && marker("line", { file, line });
    if (messages) node.append(messages);
    return node;
  }
  let lastContext, lastTarget;
  function context(snapshot, line, length) {
    if (lastContext === snapshot) return;
    lastContext = snapshot;
    const rows = snapshot?.rows ?? [];
    const start = line ? line - 1 : 0;
    for (const [id, from, to] of [
      ["live-edit-before", 0, start],
      ["live-edit-after", start + length, rows.length],
    ]) {
      const container = get(id);
      const values = rows.slice(from, to);
      // Keep large files scrollable without a syntax tree for every token.
      if (rows.length > 1000) container.textContent = values.map((v, i) => String(from + i + 1).padStart(6) + "  " + v).join("\n");
      else container.replaceChildren(...values.map((v, i) => row(v, from + i + 1, snapshot.file, false)));
    }
  }
  function follow(file, line) {
    const target = JSON.stringify([run?.id, file, line]);
    if (target === lastTarget) return;
    lastTarget = target;
    const viewport = get("live-edit-text");
    const active = text.querySelector(".at-line");
    if (!active) {
      viewport.scrollTop = 0;
      return;
    }
    const top = active.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    if (top < 0 || top + active.offsetHeight > viewport.clientHeight) viewport.scrollTop += top - viewport.clientHeight / 3;
  }
  // The reason sits in a margin beside the code, never between its lines.
  // "Checked" says only whether a test or check was recorded after the edit.
  let reasonAnchor = null;
  const PLAIN_CHECKED = {
    passed: "A check passed after this change.",
    failed: "A check failed after this change.",
    none: "Nothing was run after this change to check it.",
  };
  function showMargin(reason, line, evidence, file, plain = "") {
    const plainMode = getReading() === "plain";
    // Plain shows the agent's plain line, or says there was none. It never shows a line Canvas wrote about the code.
    margin.hidden = plainMode ? !(reason || plain) : !reason;
    // What a reply is about: this file, this line, and the words as the agent wrote them in the reading shown.
    const words = plainMode ? plain : reason;
    reasonAnchor = words && file && line ? { kind: "reason", file, line, reason: clip(safeText(words)), ...(plainMode ? { reading: "plain" } : {}) } : null;
    const reply = get("live-edit-reply"),
      marked = get("live-edit-reason-marker");
    reply.hidden = !reasonAnchor || !canMessage();
    reply.setAttribute(
      "aria-label",
      reasonAnchor ? (plainMode ? "Reply to this change, in your own words" : `Reply to the reason at ${file} line ${line}`) : "Reply",
    );
    marked.replaceChildren(...[reasonAnchor && marker("reason", { file, line })].filter(Boolean));
    get("live-edit-margin-title").textContent = plainMode ? "What changed" : line ? "Reason · line " + line : "Reason";
    get("live-edit-reason").textContent = (plainMode ? plain || NO_PLAIN + " for this change." : safeText(reason)) ?? "";
    get("live-edit-listen").hidden = plainMode && !plain;
    const opener = get("live-edit-open");
    opener.hidden = !plainMode || margin.hidden;
    opener.textContent = codeOpened ? "Hide the code" : "Show the code";
    opener.setAttribute("aria-expanded", String(codeOpened));
    const checked = get("live-edit-checked");
    checked.textContent = reason || plain ? (plainMode ? PLAIN_CHECKED[evidence.state] : checkedText(evidence)) : "";
    checked.dataset.state = evidence.state;
  }
  function alignMargin() {
    if (margin.hidden) return;
    const viewport = get("live-edit-text");
    const active = text.querySelector(".at-line");
    const room = Math.max(0, viewport.clientHeight - margin.offsetHeight);
    const top = active ? active.getBoundingClientRect().top - viewport.getBoundingClientRect().top : 0;
    margin.style.setProperty("--margin-offset", Math.min(Math.max(top, 0), room) + "px");
  }
  // An edit to a patch file is shown as the change it makes to the target file.
  function targetRow(row, path, current) {
    const kind = row.type === "add" ? " added" : row.type === "del" ? " removed" : "";
    const node = el("div", "edit-line" + kind + (current ? " at-line" : ""));
    const mark = el("span", "edit-mark", row.type === "add" ? "+" : row.type === "del" ? "−" : "");
    if (kind) mark.setAttribute("aria-label", row.type === "add" ? "added" : "removed");
    node.append(
      row.newNo === undefined ? el("span", "edit-no", String(row.oldNo ?? "")) : lineButton(path, row.newNo, row.text),
      mark,
      colourCode(el("code"), row.text, path),
    );
    const messages = row.newNo !== undefined && marker("line", { file: path, line: row.newNo });
    if (messages) node.append(messages);
    return node;
  }
  function patchDraw(snapshot, line) {
    const target = isPatchFile(snapshot?.file) && line && snapshot.rows ? patchTarget(snapshot.rows, line) : null;
    raw.hidden = !target;
    targetNote.hidden = !target || showRaw;
    if (!target || showRaw) return null;
    targetNote.textContent = "Changes " + target.path + " · line " + target.line;
    lastContext = null;
    get("live-edit-before").replaceChildren();
    get("live-edit-after").replaceChildren();
    const drawn = target.rows.map((row, i) => [row, i === target.current && !target.onHeader]).filter(([row]) => ["add", "del", "ctx"].includes(row.type));
    text.replaceChildren(...drawn.map(([row, current]) => targetRow(row, target.path, current)));
    return target;
  }

  function paint() {
    panel.classList.toggle("live-progress", Boolean(stream && connected && !paused && (navigation ? navigation.file : draft?.text)));
    const steps = (run?.events ?? [])
      .filter((e) => e.id === run.id)
      .map((e) => e.data.step)
      .filter(Boolean);
    if (navigation) {
      const view = safe(navigation);
      const { phase, file, rows = [], line, reason } = view;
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
      const target = view.secret ? null : patchDraw(view, line);
      if (view.secret) {
        raw.hidden = targetNote.hidden = true;
        context(null, null, 0);
        text.replaceChildren(secretNote());
      } else if (!target) {
        context(view, line, line ? 1 : 0);
        text.replaceChildren(...(line ? [row(rows[line - 1] ?? "", line, file, true)] : []));
      }
      const declared = declarationIndex(steps, file, line);
      showMargin(reason, target?.line ?? line, checkAfter(steps, declared < 0 ? steps.length : declared), target?.path ?? file, view.plain);
      follow(file, line);
      return;
    }
    const waiting = !draft?.text;
    panel.hidden = !stream && waiting;
    panel.classList.toggle("awaiting-patch", waiting);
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
    const view = safe(draft);
    // Mask the part shown so far: a half-typed value is hidden as soon as its key is.
    const lines = view.secret ? [""] : safeText(draft.text.slice(0, shown)).split("\n");
    const line = draft.line && draft.line + lines.length - 1;
    const target = view.secret ? null : patchDraw(view, line);
    if (view.secret) {
      raw.hidden = targetNote.hidden = true;
      context(null, null, 0);
      text.replaceChildren(secretNote());
    } else if (!target) {
      context(view, draft.line, draft.text.split("\n").length);
      text.replaceChildren(...lines.map((value, i) => row(value, draft.line && draft.line + i, draft.file, i === lines.length - 1)));
    }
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
    const declaredText = reason ? splitReason(reason.trim().slice(anchor.length)) : { reason: "", plain: "" };
    const fromView = line === draft.line && (view.reason || view.plain);
    const explanation = fromView ? view.reason : safeText(declaredText.reason);
    const plainLine = fromView ? view.plain : safeText(declaredText.plain);
    showMargin(explanation, target?.line ?? line, checkAfter(steps, start < 0 ? steps.length : start), target?.path ?? draft.file, plainLine);
    follow(draft.file, line);
  }
  function render() {
    panel.dataset.reading = getReading();
    panel.dataset.opened = String(codeOpened);
    paint();
    alignMargin();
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
  raw.onclick = () => {
    showRaw = !showRaw;
    raw.setAttribute("aria-pressed", String(showRaw));
    lastContext = lastTarget = null;
    render();
  };
  get("live-edit-text").addEventListener("scroll", alignMargin, { passive: true });
  get("live-edit-open").onclick = () => {
    codeOpened = !codeOpened;
    lastContext = lastTarget = null;
    render();
  };
  onReadingChange(() => {
    lastContext = lastTarget = null;
    render();
  });
  get("live-edit-reply").onclick = () => reasonAnchor && startMessage(reasonAnchor);
  onSteeringChange(() => {
    lastContext = lastTarget = null;
    render();
  });
  window.addEventListener("canvas:presentation", () => {
    lastContext = lastTarget = null;
    render();
  });
  pause.onclick = () => {
    paused = !paused;
    render();
    pause.textContent = paused ? "Resume display" : "Pause display";
    reschedule();
  };
  return function update(next) {
    if (run?.id !== next?.id) {
      stream?.close();
      window.clearTimeout(timer);
      stream = null;
      draft = null;
      context(null, null, 0);
      lastTarget = null;
      navigation = pendingNavigation = null;
      timer = undefined;
      shown = 0;
      paused = false;
      codeOpened = false;
      pause.textContent = "Pause display";
      text.replaceChildren();
      get("live-edit-file").textContent = get("live-edit-reason").textContent = "";
      margin.hidden = targetNote.hidden = raw.hidden = true;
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
