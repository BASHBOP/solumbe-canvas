import { colourCode } from "/code-colour.js";
// Project the selected run's observed events. Playback never writes to the worktree.
import { api, el } from "/dom.js";
import { createLiveEditView } from "/live-edit-view.js";
import { parseDiff } from "/diff.js";
import { lineButton, marker, onSteeringChange } from "/steering-store.js";
import { SECRET_FILE_NOTE, isSecretFile, shown as safeText, shownRows } from "/mask-view.js";
import { NO_PLAIN, getReading, splitReason } from "/plain-reading.js";

export function fileEvents(run) {
  const entries = [],
    starts = new Map(),
    seen = new Set();
  for (const event of run?.events ?? []) {
    if (event.id !== run.id || event.stage !== "agent") continue;
    const { step, workspaceId, worktree } = event.data;
    if (!step) continue;
    if (step.status === "running") starts.set(step.stepId, step);
    const start = starts.get(step.stepId) ?? step;
    const read = step.status === "running" && step.tool === "Read";
    if (!read && (step.status !== "ok" || (!step.receipt && !start.files?.length && !step.files?.length))) continue;
    for (let file of read ? [step.label.slice(5)] : (step.files ?? start.files ?? [])) {
      if (worktree && file.startsWith(worktree + "/")) file = file.slice(worktree.length + 1);
      if (!file || file.startsWith("/") || file.split("/").includes("..")) continue;
      const key = JSON.stringify([run.id, step.stepId, file, read]);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ key, file, read, receipt: step.receipt, root: workspaceId ?? run.id, offset: step.readLine });
    }
  }
  return entries;
}

export function createEditView() {
  const get = (id) => document.getElementById(id);
  const host = get("edit-stage"),
    picker = get("edit-event"),
    speed = get("edit-speed"),
    follow = get("edit-follow"),
    play = get("edit-play");
  const toggle = get("history-toggle");
  const after = get("edit-code-after");
  const code = get("edit-code-lines"),
    state = get("edit-state"),
    note = get("edit-note"),
    label = get("edit-note-label"),
    original = get("edit-original");
  let entries = [],
    runId,
    active,
    generation = 0,
    timer,
    paused = false,
    frames = [],
    index = 0,
    count = 0,
    delivered = "",
    provenance = "";
  let messages = [],
    selectedFile = "";
  const cache = new Map();
  speed.value = window.localStorage.getItem("canvas-edit-speed") ?? (window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "0" : "150");
  function stop() {
    window.clearTimeout(timer);
  }
  function renderLines() {
    const target = frames[index];
    if (!target) return;
    code.replaceChildren();
    after.replaceChildren();
    const rows = target.rows.slice(Math.max(0, target.i - 2), target.i + 3);
    for (const r of rows) {
      const line = el("div", r === target.row ? "edit-line at-line" : "edit-line");
      line.append(
        r.newNo === undefined ? el("span", "edit-no", String(r.oldNo ?? "")) : lineButton(selectedFile, r.newNo, r.text),
        colourCode(el("code"), r === target.row ? r.text.slice(0, count) : r.text, selectedFile),
      );
      const messages = r.newNo !== undefined && marker("line", { file: selectedFile, line: r.newNo });
      if (messages) line.append(messages);
      (rows.indexOf(r) > rows.indexOf(target.row) ? after : code).append(line);
    }
    renderNote(target);
    const lineStatus = provenance + " · Line " + target.row.newNo + " · " + (paused ? "Paused" : "Playing");
    if (state.textContent !== lineStatus) state.textContent = lineStatus;
  }
  function renderNote(target) {
    const anchor = selectedFile + ":" + target.row.newNo;
    const uniqueEdit = entries.filter((entry) => !entry.read && entry.file === selectedFile).length === 1;
    const declaration = provenance === "Recorded edit" && uniqueEdit ? messages.find((text) => text.startsWith(anchor + " — ")) : undefined;
    label.textContent = target.reason
      ? provenance === "Recorded edit"
        ? "Comment added with this edit"
        : "Comment in current diff"
      : declaration
        ? "Agent explanation · recorded message"
        : "Reason";
    const balloon = note.closest("details");
    const key = JSON.stringify([active, anchor, target.reason, declaration, getReading()]);
    if (balloon.dataset.reason !== key) {
      balloon.dataset.reason = key;
      balloon.hidden = !(target.reason || declaration);
      balloon.open = !balloon.hidden;
    }
    // `technical reason | plain: plain line`: Code shows the first part, Plain the agent's plain line or a gap.
    const split = splitReason(target.reason || declaration?.slice(anchor.length + 3) || "");
    note.textContent = safeText(getReading() === "plain" ? (split.plain ? split.plain : split.reason ? NO_PLAIN + "." : "") : split.reason);
  }
  function tick() {
    stop();
    if (paused || !frames.length) return;
    const instant = Number(speed.value) === 0;
    if (instant) index = frames.length - 1;
    const t = frames[index],
      length = t.row.text.length;
    count = instant ? length : Math.min(length, count + 1);
    renderLines();
    if (count < length) {
      timer = window.setTimeout(tick, Number(speed.value));
      return;
    }
    if (index + 1 < frames.length) {
      timer = window.setTimeout(
        () => {
          index++;
          count = 0;
          tick();
        },
        Number(speed.value) * 2,
      );
      return;
    }
    state.textContent = provenance + " · Playback complete";
    play.textContent = "Replay";
    const next = entries[entries.findIndex((e) => e.key === active) + 1];
    if (next && follow.checked) timer = window.setTimeout(() => show(next), 850);
  }
  async function show(entry) {
    stop();
    const token = ++generation;
    active = entry.key;
    selectedFile = entry.file;
    picker.value = active;
    frames = [];
    paused = false;
    count = 0;
    index = 0;
    get("edit-file").textContent = entry.file;
    picker.closest("label").hidden = entries.length < 2;
    state.textContent = "Loading file…";
    code.replaceChildren();
    label.textContent = "";
    note.textContent = "";
    after.replaceChildren();
    note.closest("details").hidden = true;
    delete note.closest("details").dataset.reason;
    original.hidden = true;
    original.querySelector("pre").textContent = "";
    play.disabled = true;
    try {
      if (entry.read) {
        const data = await api("/workspace/file", { root: entry.root, path: entry.file });
        if (token !== generation) return;
        if (typeof data.content !== "string") throw Error("File preview unavailable");
        const start = Math.max(0, (entry.offset ?? 1) - 1);
        // A secret file is never shown; any other file is masked, with one row per line so numbers stay true.
        code.textContent =
          data.secret || isSecretFile(entry.file)
            ? SECRET_FILE_NOTE
            : shownRows(data.content.split("\n"))
                .slice(start, start + 6)
                .map((l, i) => start + i + 1 + "   " + l)
                .join("\n");
        state.textContent = entry.offset ? "Read requested from line " + entry.offset : "Read requested · file preview";
        play.textContent = "Next event";
        const next = entries[entries.findIndex((e) => e.key === active) + 1];
        if (next && follow.checked) timer = window.setTimeout(() => show(next), 1200);
        return;
      }
      let data = cache.get(entry.key);
      if (!data) {
        if (entry.receipt) {
          try {
            data = await api("/workspace/edit-receipt", { id: entry.receipt });
            data.exact = true;
          } catch {
            /* A restarted server may only have the current worktree. */
          }
        }
        if (!data) data = await api("/workspace/diff", { root: entry.root, path: entry.file });
        if (token !== generation) return;
        if (data.exact && data.file !== entry.file) throw Error("Patch path mismatch");
        if (data.exact) {
          if (cache.size >= 64) cache.delete(cache.keys().next().value);
          cache.set(entry.key, data);
        }
      }
      if (token !== generation) return;
      provenance = data.exact ? "Recorded edit" : "Current worktree diff against HEAD";
      if (data.secret || isSecretFile(entry.file)) {
        state.textContent = provenance + " · " + SECRET_FILE_NOTE;
        code.textContent = SECRET_FILE_NOTE;
        return;
      }
      const diff = safeText(data.diff ?? "");
      const rows = parseDiff(diff).rows;
      original.querySelector("pre").textContent = diff;
      original.hidden = !diff;
      let comments = [];
      for (const [i, row] of rows.entries()) {
        if (row.type !== "add") {
          comments = [];
          continue;
        }
        const marker = row.text.trim().match(/^(?:\/\/|#(?![!]))\s+(.+)$/);
        const commentSyntax = /\.(?:js|jsx|ts|tsx|swift|rs|c|cpp|java)$/.test(entry.file)
          ? row.text.trim().startsWith("//")
          : /\.(?:sh|py|rb|ya?ml)$/.test(entry.file) && row.text.trim().startsWith("#");
        if (marker && commentSyntax) {
          comments.push(marker[1]);
          continue;
        }
        if (row.text.trim()) frames.push({ row, rows, i, reason: comments.join(" ") });
        comments = [];
      }
      if (!frames.length) {
        state.textContent = provenance + " · No added code line to play";
        if (diff) original.open = true;
        return;
      }
      play.disabled = false;
      play.textContent = "Pause";
      tick();
    } catch {
      if (token === generation) state.textContent = "File evidence unavailable for this event.";
    }
  }
  get("edit-start").onclick = () => {
    follow.checked = true;
    if (entries.length) void show(entries[0]);
  };
  picker.onchange = () => {
    follow.checked = false;
    const e = entries.find((e) => e.key === picker.value);
    if (e) void show(e);
  };
  follow.onchange = () => {
    if (!follow.checked && play.textContent !== "Pause") stop();
    if (follow.checked && entries.length) void show(entries.at(-1));
  };
  play.onclick = () => {
    stop();
    if (play.textContent === "Replay") {
      index = 0;
      count = 0;
      paused = false;
    } else paused = !paused;
    play.textContent = paused ? "Resume" : "Pause";
    if (paused) renderLines();
    else tick();
  };
  speed.onchange = () => {
    window.localStorage.setItem("canvas-edit-speed", speed.value);
    if (!paused && play.textContent === "Pause") tick();
  };
  onSteeringChange(() => {
    if (frames[index]) renderLines();
  });
  const updateLive = createLiveEditView(speed);
  function setHistory(open) {
    toggle.setAttribute("aria-expanded", String(open));
    toggle.textContent = open ? "Close edit history" : "Edit history";
    host.hidden = !open;
    stop();
    generation++;
    active = null;
    frames = [];
    if (open && entries.length) void show(entries.at(-1));
  }
  toggle.onclick = () => setHistory(host.hidden);
  window.addEventListener("canvas:presentation", () => {
    const entry = entries.find((e) => e.key === active);
    if (entry && !host.hidden) void show(entry);
  });
  return {
    update(run) {
      updateLive(run);
      if (run?.id !== runId) {
        stop();
        generation++;
        setHistory(false);
        runId = run?.id;
        active = null;
        frames = [];
        delivered = "";
        entries = [];
        picker.replaceChildren();
        follow.checked = true;
      }
      messages = [
        ...(run?.events ?? [])
          .filter((e) => e.id === run.id && e.data?.step?.type === "message")
          .flatMap((e) => e.data.step.declarations ?? [e.data.step.label]),
        run?.agent?.result ?? "",
      ]
        .flatMap((t) => String(t).split("\n"))
        .map((t) => t.trim());
      const next = fileEvents(run);
      entries = next;
      picker.closest("label").hidden = entries.length < 2;
      get("edit-start").hidden = entries.length < 2;
      follow.closest("label").hidden = !["running", "preparing"].includes(run?.agent?.phase) && entries.length < 2;
      if (frames[index] && active) renderNote(frames[index]);
      toggle.hidden = !next.length;
      if (!next.length && !host.hidden) setHistory(false);
      if (!next.length) return;
      const newest = next.at(-1).key;
      if (newest === delivered) return;
      delivered = newest;
      picker.replaceChildren(...entries.map((e) => new window.Option((e.read ? "Read " : "Edit ") + e.file, e.key)));
      if (host.hidden) return;
      if (!active) void show(entries.at(-1));
      else if (follow.checked && !paused && play.textContent !== "Pause") {
        const pos = entries.findIndex((e) => e.key === active);
        void show(pos >= 0 && pos + 1 < entries.length ? entries[pos + 1] : entries.at(-1));
      } else picker.value = active;
    },
  };
}
