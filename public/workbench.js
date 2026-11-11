// The workspace around the run: which files the explorer and the changes list
// are looking at, and what is open in the main area's tabs.
//
// A "root" is what the server calls one: "repo" for the main checkout, or a
// run id for the worktree that run's agent worked in. By default the views
// follow the selected run: its worktree when it has one, the main checkout
// when it does not. The switch in the side panel overrides that until another
// run is selected.

import { api, el } from "/dom.js";
import { createChanges, createExplorer } from "/explorer.js";
import { createDocs, createShell } from "/shell.js";
import { renderDoc } from "/viewer.js";

const REFRESH_MS = 5000;
const byId = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

const state = {
  /** @type {any} */ run: null,
  repoName: "repo",
  /** @type {string|null} */ branch: null,
  /** @type {"repo"|"run"|null} null follows the selected run */ override: null,
  root: "repo",
  /** The last answers drawn, as text, so an unchanged refresh redraws nothing. */
  seen: { tree: "", changes: "" },
};

const hasWorktree = () => Boolean(state.run?.agent?.worktree);
const rootLabel = (/** @type {string} */ root) =>
  root === "repo" ? `${state.repoName}${state.branch ? ` ▸ ${state.branch}` : ""}` : `agent worktree · canvas/${root}`;

/** @param {{ kind: string, root: string, path: string, status?: string|null }} doc */
function openDoc(doc) {
  const name = doc.path.slice(doc.path.lastIndexOf("/") + 1);
  docs.open({
    ...doc,
    id: `${doc.kind}:${doc.root}:${doc.path}`,
    label: doc.kind === "diff" ? `± ${name}` : name,
    title: `${doc.kind === "diff" ? "Changes in " : ""}${doc.path} · ${rootLabel(doc.root)}`,
  });
  shell.dismissIfNarrow();
  markActive();
}

const docs = createDocs({ render: (doc, pane) => renderDoc(doc, pane, { open: openDoc, rootLabel }) });
const explorer = createExplorer({
  treeEl: byId("tree"),
  filterEl: /** @type {HTMLInputElement} */ (byId("tree-filter")),
  noteEl: byId("tree-note"),
  // A deleted file has no contents to open, so it opens as its diff.
  open: (file, status) => openDoc({ kind: status === "D" ? "diff" : "file", root: state.root, path: file, status }),
});
const changes = createChanges({
  listEl: byId("changes"),
  noteEl: byId("changes-note"),
  open: (file, status) => openDoc({ kind: "diff", root: state.root, path: file, status }),
});
const shell = createShell({
  onView: (view, open) => {
    // Deferred: the first call arrives while this module is still being set up.
    if (open && (view === "files" || view === "changes")) window.setTimeout(refresh, 0);
  },
});

function markActive() {
  const active = docs.active();
  const here = active && active.root === state.root ? active.path : null;
  explorer.setActive(here);
  changes.setActive(here);
}

function drawRootSwitch() {
  for (const box of document.querySelectorAll("[data-root-switch]")) {
    box.replaceChildren();
    const option = (
      /** @type {string} */ label,
      /** @type {boolean} */ on,
      /** @type {boolean} */ enabled,
      /** @type {string} */ title,
      /** @type {() => void} */ pick,
    ) => {
      const button = el("button", null, label);
      button.type = "button";
      button.setAttribute("aria-pressed", String(on));
      button.disabled = !enabled;
      button.title = title;
      button.addEventListener("click", pick);
      box.append(button);
    };
    option("Main checkout", state.root === "repo", true, rootLabel("repo"), () => setOverride("repo"));
    option(
      "Agent worktree",
      state.root !== "repo",
      hasWorktree(),
      hasWorktree() ? rootLabel(state.run.id) : "The selected run has no agent worktree. Launch an agent for it, or pick a run that has one.",
      () => setOverride("run"),
    );
  }
  for (const label of document.querySelectorAll("[data-root-label]")) label.textContent = rootLabel(state.root);
}

/** @param {"repo"|"run"} choice */
function setOverride(choice) {
  state.override = choice;
  settleRoot();
}

/** Work out the root from the selected run and the switch, and reload if it moved. */
function settleRoot() {
  const next = hasWorktree() && state.override !== "repo" ? state.run.id : "repo";
  const moved = next !== state.root;
  state.root = next;
  drawRootSwitch();
  if (moved) {
    state.seen = { tree: "", changes: "" };
    refresh();
    markActive();
  }
}

/** @type {number|undefined} */
let pending;
/** Reload what is on screen. The changes count is always kept; the tree only while it is showing. */
function refresh() {
  window.clearTimeout(pending);
  const root = state.root;
  api("/workspace/changes", { root })
    .then((data) => {
      if (root !== state.root) return;
      shell.badge("changes", data.files.length ? String(data.files.length) : "");
      const text = JSON.stringify(data);
      if (text === state.seen.changes) return;
      const first = state.seen.changes === "";
      state.seen.changes = text;
      changes.show(data);
      markActive();
      // A diff or a file on screen is stale once the files under it changed.
      if (!first && docs.active()?.root === root) docs.refresh();
    })
    .catch((error) => {
      if (root !== state.root) return;
      state.seen.changes = "";
      shell.badge("changes", "");
      changes.fail(String(error.message ?? error));
    });
  if (!shell.isOpen() || shell.view() !== "files") return;
  api("/workspace/tree", { root })
    .then((data) => {
      if (root !== state.root) return;
      const text = JSON.stringify(data);
      if (text === state.seen.tree) return;
      state.seen.tree = text;
      explorer.show(data);
      markActive();
    })
    .catch((error) => {
      if (root !== state.root) return;
      state.seen.tree = "";
      explorer.fail(String(error.message ?? error));
    });
}

for (const button of document.querySelectorAll("[data-refresh]")) button.addEventListener("click", refresh);
window.setInterval(() => {
  if (document.visibilityState === "visible") refresh();
}, REFRESH_MS);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh();
});

export const workbench = {
  /** The run on screen changed, or the same run gained an agent. Called on every event, so it does nothing unless something moved. */
  setRun(/** @type {any} */ run) {
    const sameRun = (run?.id ?? null) === (state.run?.id ?? null);
    const hadWorktree = hasWorktree();
    state.run = run;
    if (!sameRun) state.override = null;
    if (!sameRun || hadWorktree !== hasWorktree()) settleRoot();
  },
  /** @param {string} name @param {string|null} branch */
  setRepo(name, branch) {
    if (name === state.repoName && branch === state.branch) return;
    state.repoName = name;
    state.branch = branch;
    drawRootSwitch();
  },
  /** An agent step arrived. If it is the selected run's, the files may have changed. */
  agentEvent(/** @type {any} */ event) {
    if (event.id !== state.run?.id) return;
    window.clearTimeout(pending);
    pending = window.setTimeout(refresh, 400);
  },
  /** @param {string} root @param {string} file */
  openDiff(root, file) {
    openDoc({ kind: "diff", root, path: file, status: null });
  },
  /** A screenshot from the evidence store, which is not a file in any root. */
  openImage(/** @type {string} */ src, /** @type {string} */ name) {
    docs.open({ kind: "image", id: `image:${src}`, src, path: name, label: name.slice(name.lastIndexOf("/") + 1), title: `Screenshot ${name}` });
    shell.dismissIfNarrow();
  },
  showRun() {
    docs.showRun();
    shell.dismissIfNarrow();
  },
  /** Open the Changes view on a run's worktree. */
  showChanges(/** @type {string} */ runId) {
    if (state.run?.id === runId) setOverride("run");
    shell.show("changes");
  },
};

drawRootSwitch();
refresh();
