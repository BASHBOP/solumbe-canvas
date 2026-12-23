import { requestsDraftPr } from "/pr-criterion.js";
import { setupSpeech } from "/speech.js";
import { createEditView } from "/edit-view.js";
import { drawPipeline } from "/pipeline-wave.js";
import {
  activityRunSummary,
  isCurrentTaskDetail,
  currentFailedCheck,
  criterionLinks,
  failureMessage,
  checkEvidence,
  reportEvidence,
  reviewGuidance,
  stageTab,
} from "/task-evidence.js";
import { decodeReferenceText, fileFormat, byteLimit, fileLimit, handoffMode } from "/attachment-formats.js";
import { api, el, pref } from "/dom.js";
import { setPresentation, shown } from "/mask-view.js";
import { createComposerPlan, createCriteriaEditor } from "/composer-plan.js";
import { renderDoc, resolveRelative } from "/viewer.js";
import { renderDiff } from "/diff.js";
import { renderMarkdown } from "/markdown.js";
import { createSteeringView } from "/steering-view.js";
import { createPlanView } from "/plan-view.js";
import { buildPhases, decisionLines } from "/plan-phases.js";
import { createFlowView } from "/flow-view.js";
import { changesInterface, isEvidencePath, taskScreens } from "/screens.js";
import { createScreensView } from "/screens-view.js";
import { setupReadingSwitches } from "/reading-switch.js";
import { canMessage, clip, marker, startMessage } from "/steering-store.js";

import { describeStage, taskProgress } from "/task-progress.js";
const byId = (id) => document.getElementById(id);
const runs = new Map();
const tasks = new Map();
const pendingWrites = new Map();
const draftFiles = new Map();
const draftText = new Map();
const savingInstructions = new Map();
const saveErrors = new Map();
let detailRequest = null;
let foregroundRefresh = null;
let detailError = "";
let listError = "";
let listingConfirmed = false;
const prErrors = new Map();
let taskDetail = null;
let agentChoice = "";
const agentLabels = { claude: "Claude Code", codex: "Codex CLI", copilot: "GitHub Copilot", cursor: "Cursor" };
/** Agents that can run a read-only decision: Codex's read-only sandbox, Copilot with only its read tool. */
const readOnlyAgents = ["codex", "copilot"];
let eventCursor = 0;
let pollingTasks = false;
const pendingActions = new Map();
const publishingTasks = new Set();
const refreshingPrs = new Set();
let restoringTask = Boolean(new URLSearchParams(window.location.search).get("task") || pref.get("workspace-task"));
let storage = null;
const phases = {
  received: "Preparing context",
  classify: "Reading the request",
  context: "Context prepared",
  capability: "Capability selected",
  route: "Ready to start",
  execute: "Analysis available",
  validate: "Output shape checked",
  result: "Analysis finished",
};
const terminal = ["done", "failed", "cancelled"];
const taskLabels = {
  draft: "Draft",
  ready: "Ready to start",
  running: "In progress",
  blocked: "Needs attention",
  review: "Ready to review",
  done: "Accepted",
  cancelled: "Cancelled",
};
/** The user asked to see the plan first, and it is ready: nothing went wrong, so the list does not say it did. */
const planReadyTask = (task) => task.state === "blocked" && Boolean(task.blockedReason?.startsWith("Decision needed: Go ahead with this plan?"));
const motion = window.matchMedia("(prefers-reduced-motion: no-preference)");
const compactLayout = window.matchMedia("(max-width: 999px)");
/** Wide enough for the activity and the evidence side by side. Below this they share one column, and Activity is a tab. */
const wideLayout = window.matchMedia("(min-width: 1181px)");
let selected = null;
let tab = "activity";
let health = null;
/** Agent readiness from /agents/status: installed, version, signed in, and what a launch may do. */
let agentStatus = null;
let checkingAgents = false;
let files = [];
let changesRequest = null;
let changesRoot = null;
let changeScope = null;
let chosenAttempt = null;
let savedAttempt = null;
let changesCache = "";
let documentOpen = false;
/** A file opened inside the task view: the tab it stands in for, and where that tab was scrolled. @type {{ tab: string, scroll: number }|null} */
let inlineDoc = null;
let reportsOpen = false;
let sidebarOpen = !compactLayout.matches && pref.get("workspace-sidebar") !== "closed";

function button(label, action, className = "") {
  const node = el("button", className, label);
  node.type = "button";
  const tip = {
    "Set run criteria": "Describe what the agent must accomplish before you start it.",
    "Prepare context": "Find relevant repository files and prepare the task for review or execution.",
    "Open PR": "Run lint, type checks and tests, then open a draft pull request.",
    "Run project checks": "Run the listed validation commands in the task worktree.",
    "Accept changes": "Record your approval of the changes after project checks pass.",
    "Accept analysis": "Mark the context-only task complete.",
  }[label];
  if (tip) node.dataset.tip = tip;
  node.addEventListener("click", action);
  return node;
}

function error(message) {
  byId("action-error").hidden = !message;
  byId("action-error").textContent = message;
}

async function post(url, body, method = "POST") {
  const semantic = { ...body };
  delete semantic.mutationId;
  delete semantic.version;
  const retryKey = body.mutationId ? `${method}:${url}:${JSON.stringify(semantic)}` : null;
  if (retryKey) {
    if (pendingWrites.has(retryKey)) body = pendingWrites.get(retryKey);
    else pendingWrites.set(retryKey, body);
  }
  const response = await fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const result = await response.json();
  if (retryKey) pendingWrites.delete(retryKey);
  if (!response.ok || result.ok === false) throw new Error(result.error ?? result.reason ?? `Request failed (${response.status})`);
  return result;
}

function setupProjectTasks() {
  const desktop = byId("desktop-projects"),
    status = byId("project-status"),
    dialog = byId("project-dialog"),
    body = byId("project-body"),
    history = byId("project-history"),
    start = byId("project-new"),
    error = byId("project-error");
  let projects = [],
    tasks = [],
    selected = null,
    signature = "",
    loading = false,
    pending = false;
  const permissions = { read: "Read only", edit: "Edit only", commit: "Edit + local commit" };
  const send = (action, values = {}) => post("/tasks/projects", { scope: desktop.dataset.scope, action, ...values });
  function open(id) {
    selected = id;
    detailKey = "";
    error.textContent = "";
    if (id) review();
    else compose();
    if (!dialog.open) dialog.showModal();
  }
  async function act(node, action, values) {
    if (pending) return;
    pending = true;
    node.disabled = true;
    error.textContent = "";
    try {
      const result = await send(action, values);
      selected = result.taskId;
      body.replaceChildren(el("p", null, "Updating projects…"));
      signature = "";
    } catch (e) {
      error.textContent = shown(e.message);
      node.disabled = false;
    } finally {
      pending = false;
      void refresh();
    }
  }
  async function compose() {
    body.replaceChildren(el("p", null, "Reading current branches…"));
    const scope = desktop.dataset.scope;
    let locations;
    try {
      ({ locations } = await send("locations"));
    } catch (e) {
      error.textContent = shown(e.message);
      return;
    }
    if (scope !== desktop.dataset.scope || selected) return;
    const request = el("textarea");
    request.placeholder = "Describe the shared change";
    request.setAttribute("aria-label", "Task request");
    request.maxLength = 16000;
    body.replaceChildren(
      request,
      el(
        "p",
        null,
        "Select the open project and at least one other. Each starts on a new branch from its current commit. The existing folder stays on that new branch unless you choose a separate worktree. Checks run on every selection before any local commit.",
      ),
    );
    const choices = projects.map((p) => {
      const row = el("fieldset"),
        label = el("label"),
        use = el("input");
      use.type = "checkbox";
      label.append(use, " " + shown(p.name) + (p.active ? " (open)" : ""));
      row.append(label);
      function select(title, items) {
        const field = el("select");
        field.setAttribute("aria-label", shown(p.name) + " " + title);
        for (const [value, text] of Object.entries(items)) field.add(new window.Option(text, value));
        row.append(field);
        return field;
      }
      const info = locations.find((item) => item.id === p.id);
      if (!info) {
        use.disabled = true;
        body.append(row);
        return () => null;
      }
      const location = select("location", { checkout: "New branch in current checkout", worktree: "Separate worktree" });
      row.append(
        el("small", null, shown([info.path, info.branch || "Detached HEAD", info.dirty ? "Dirty · choose a separate worktree" : "Clean"].join(" · "))),
      );
      if (info.dirty || !info.branch) {
        location.options[0].disabled = true;
        location.value = "worktree";
      }
      const permission = select("permission", permissions),
        agent = select("agent", { codex: "Codex", claude: "Claude" });
      body.append(row);
      return () =>
        use.checked ? { id: p.id, location: location.value, head: info.head, branch: info.branch, permission: permission.value, agent: agent.value } : null;
    });
    const launch = button(
      "Start projects",
      () => act(launch, "start", { request: request.value, projects: choices.map((read) => read()).filter(Boolean) }),
      "primary",
    );
    body.append(launch);
  }
  let detailKey = "";
  async function review() {
    const summary = tasks.find((t) => t.id === selected);
    const key = JSON.stringify([desktop.dataset.scope, selected, summary?.version, summary?.busy, summary?.owner]);
    if (key === detailKey && body.querySelector("details")) return;
    detailKey = key;
    let task;
    try {
      task = summary?.busy ? summary : (await send("detail", { taskId: selected })).task;
    } catch (e) {
      error.textContent = shown(e.message);
      detailKey = "";
      return;
    }
    if (key !== detailKey || task?.id !== selected) return;
    if (!task) {
      body.replaceChildren(el("p", null, "Task unavailable"));
      return;
    }
    const saved = body.querySelector("details[open]")?.dataset.id;
    body.replaceChildren(el("strong", null, shown(task.request)));
    for (const p of task.projects) {
      const section = el("details");
      section.dataset.id = p.id;
      section.open = p.id === saved;
      section.append(el("summary", null, shown(p.name) + " · " + p.state + " · " + p.agent + " · " + permissions[p.permission]));
      section.append(
        el(
          "pre",
          null,
          shown(
            [
              p.branch,
              p.location === "checkout" ? "Current checkout" : "Separate worktree",
              p.worktree,
              p.report,
              p.changes,
              ...(p.results ?? []).map((r) => r.command.join(" ") + " · " + r.status + "\n" + r.output),
            ]
              .filter(Boolean)
              .join("\n"),
          ),
        ),
      );
      body.append(section);
      if (p.error) body.append(el("p", null, shown(p.name) + " · " + shown(p.error)));
      if (p.commit) body.append(el("code", null, shown(p.name) + " · " + p.commit));
    }
    if (!task.owner) {
      body.append(el("p", null, "Return to " + shown(task.home) + " to manage this task."));
      return;
    }
    if (task.projects.every((p) => p.state === "done") || task.busy || !task.projects.every((p) => p.finished && !p.commit)) return;
    function action(label, key) {
      const control = button(label, () => act(control, key, { taskId: task.id, version: task.version }), "primary");
      body.append(control);
    }
    action("Check all projects", "check");
    if (task.projects.every((p) => p.state === "passed")) {
      const names = task.projects.filter((p) => p.permission === "commit").map((p) => shown(p.name));
      if (names.length) action("Commit locally · " + names.join(", "), "commit");
    }
  }
  async function refresh() {
    const scope = desktop.dataset.scope;
    if (!scope) {
      start.hidden = status.hidden = true;
      history.replaceChildren();
      signature = "";
      return;
    }
    if (loading) return;
    loading = true;
    try {
      const result = await send("list");
      if (scope !== desktop.dataset.scope) return;
      const key = JSON.stringify([scope, result.projects, result.tasks.map((t) => [t.id, t.version, t.owner, t.busy, t.projects.map((p) => p.state)])]);
      if (signature === key) return;
      signature = key;
      projects = result.projects;
      tasks = result.tasks;
      start.hidden = status.hidden = projects.length < 2;
      history.replaceChildren(...tasks.map((t) => button(shown(t.request), () => open(t.id), "subtle")));
      status.replaceChildren(
        ...projects.map((p) => {
          const task =
            tasks.find((t) => t.busy && t.projects.some((row) => row.id === p.id)) ??
            tasks.find((t) => t.id === selected && t.projects.some((row) => row.id === p.id)) ??
            tasks.find((t) => t.projects.some((row) => row.id === p.id));
          const row = task?.projects.find((row) => row.id === p.id);
          const item = button(shown(p.name) + " · " + (row?.state ?? p.activity?.state ?? "idle"), () => open(task?.id), "subtle");
          item.dataset.state = row?.state ?? p.activity?.state;
          if (row && p.activity) item.append(el("span", null, "Other task · " + p.activity.state));
          item.title = shown([task?.request, p.activity?.title].filter(Boolean).join("\n"));
          return item;
        }),
      );
      if (dialog.open && selected && !pending) review();
    } catch (e) {
      signature = "";
      status.hidden = false;
      status.textContent = "Project status unavailable";
      if (dialog.open) error.textContent = shown(e.message);
    } finally {
      loading = false;
    }
  }
  window.addEventListener("canvas:presentation", () => {
    signature = detailKey = "";
    void refresh();
  });
  start.onclick = () => open(null);
  window.addEventListener("workspace-projects", refresh);
  void refresh();
  window.setInterval(refresh, 1500);
}
setupProjectTasks();

function root(run = currentRun()) {
  if (run?.task) {
    const execution = [...run.detail.runs].reverse().find((item) => item.purpose === "execution" && item.outcome?.worktree);
    return execution?.outcome.workspaceId ?? execution?.id ?? run.detail.base?.workspaceId ?? "repo";
  }
  return run?.agent?.worktree ? run.id : "repo";
}

function status(run) {
  if (run.task) {
    if (run.task.archivedAt) return "Archived · History and changes are preserved";
    if (["review", "done"].includes(run.task.state)) {
      const agent = run.agent?.agent;
      const summary = activityRunSummary(
        run.detail,
        agent === "codex" ? "Codex" : (agentLabels[agent] ?? "Agent"),
        pendingActions.get(run.task.id) === "validate",
      );
      if (summary) return summary;
    }
    return {
      draft: run.task.criteria.length ? "Draft saved · Ready to prepare context" : "Draft saved · Add acceptance criteria",
      ready: "Ready to start",
      running: run.agent
        ? `${agentLabels[run.agent.agent] ?? "Coding agent"} ${run.agent.phase === "preparing" ? "is starting" : "is working"}`
        : "Preparing context",
      blocked: planAwaitsGo(run) ? "Plan ready · Waiting for your go-ahead" : (run.task.blockedReason ?? "Needs attention"),
      review: "Ready to review",
      done: "Accepted",
      cancelled: "Cancelled · Changes are preserved",
    }[run.task.state];
  }
  if (run.agent) {
    if (run.agent.phase === "done") return "Agent finished · Review changes and run project checks";
    if (run.agent.phase === "failed") return "Agent failed · Your changes are preserved";
    if (run.agent.phase === "cancelled") return "Cancelled · Your changes are preserved";
    return "Agent working";
  }
  if (run.failed) return "Analysis needs attention";
  if (run.done) return run.stages.get("execute")?.kind === "simulated" ? "Context ready · Execution is simulated" : "Context ready";
  return phases[run.latest?.stage] ?? "Preparing context";
}

function setSidebar(open) {
  sidebarOpen = open;
  document.body.classList.toggle("sidebar-closed", !open);
  updateSidebarScrim();
  if (!compactLayout.matches) pref.set("workspace-sidebar", open ? "open" : "closed");
}

const hiddenPanels = new Set((pref.get("workspace-hidden") ?? "").split(",").filter(Boolean));
function applyView() {
  for (const box of document.querySelectorAll("#view-menu [data-panel]")) {
    box.checked = !hiddenPanels.has(box.dataset.panel);
    document.body.classList.toggle(`hide-${box.dataset.panel}`, !box.checked);
  }
  const size = pref.get("workspace-zoom") ?? "1";
  byId("text-size").value = size;
  byId("frame").style.zoom = size;
}
function setPanel(name, shown) {
  if (shown) hiddenPanels.delete(name);
  else hiddenPanels.add(name);
  // Activity and evidence are the whole task: hiding one brings the other back.
  if (!shown && name !== "composer") hiddenPanels.delete(name === "activity" ? "evidence" : "activity");
  pref.set("workspace-hidden", [...hiddenPanels].join(","));
  applyView();
}
function showPanel(name) {
  if (hiddenPanels.has(name)) setPanel(name, true);
}
function focusRequest() {
  showPanel("composer");
  byId("request").focus();
}
for (const box of document.querySelectorAll("#view-menu [data-panel]")) box.addEventListener("change", () => setPanel(box.dataset.panel, box.checked));
byId("text-size").addEventListener("change", (event) => {
  pref.set("workspace-zoom", event.target.value);
  applyView();
});
byId("composer-show").addEventListener("click", focusRequest);
// WebKit does not focus a clicked button, so without this the one-line box would fold before the click lands.
// A message box folds only once the pointer is up: folding on the way down moves the button being clicked.
let pointerHeld = false;
const messageBoxes = [byId("ask"), byId("steering-form")];
function foldIdleBoxes() {
  if (pointerHeld) return;
  for (const form of messageBoxes) form.classList.toggle("folded", !form.contains(document.activeElement));
}
document.addEventListener("pointerdown", () => (pointerHeld = true), true);
for (const type of ["pointerup", "pointercancel"])
  document.addEventListener(
    type,
    () => {
      pointerHeld = false;
      window.setTimeout(foldIdleBoxes);
    },
    true,
  );
for (const form of messageBoxes) {
  form.addEventListener("focusin", () => form.classList.remove("folded"));
  form.addEventListener("focusout", () => window.setTimeout(foldIdleBoxes));
}
for (const id of ["ask", "steering-form"])
  byId(id).addEventListener("mousedown", (event) => {
    if (!event.target.closest("textarea, select, input")) event.preventDefault();
  });
document.addEventListener("click", (event) => {
  const menu = byId("view-menu");
  if (!menu.contains(event.target)) menu.open = false;
});
byId("view-menu").addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  event.currentTarget.open = false;
  event.currentTarget.querySelector("summary").focus();
});
applyView();

function updateSidebarScrim() {
  byId("sidebar-toggle").setAttribute("aria-expanded", String(sidebarOpen));
  byId("sidebar-scrim").hidden = !compactLayout.matches || !sidebarOpen;
}

function closeSidebar() {
  setSidebar(false);
  byId("sidebar-toggle").focus();
}

function selectTask(id) {
  if (selected === id) return;
  const input = byId("request");
  if (input.value) draftText.set(selected, input.value);
  else draftText.delete(selected);
  input.value = draftText.get(id) ?? "";
  selected = id;
  taskDetail = null;
  detailRequest = null;
  detailError = "";
  agentChoice = "";
  tab = "activity";
  changesCache = "";
  changesRequest = null;
  changesRoot = null;
  changeScope = chosenAttempt = savedAttempt = null;
  byId("panel-changes").replaceChildren();
}

function loadDetail(id, foreground = false) {
  if (detailRequest) return detailRequest;
  const previousPr = taskDetail?.linkedPr;
  const request = api(`/tasks/${id}`)
    .then((detail) => {
      if (detailRequest !== request) return;
      if (!isCurrentTaskDetail(detail, taskDetail) || detail.task.version < (tasks.get(id)?.version ?? 0)) return;
      // A PR refresh may have completed while this snapshot was in flight.
      if (taskDetail?.linkedPr !== previousPr) detail.linkedPr = taskDetail.linkedPr;
      taskDetail = detail;
      detailError = "";
      return detail;
    })
    .catch((problem) => {
      if (detailRequest === request) detailError = problem.message;
    })
    .finally(() => {
      window.clearTimeout(delay);
      if (foregroundRefresh === request) foregroundRefresh = null;
      if (detailRequest === request) {
        detailRequest = null;
        render();
      }
    });
  detailRequest = request;
  const delay =
    foreground && taskDetail
      ? window.setTimeout(() => {
          if (detailRequest === request) {
            foregroundRefresh = request;
            renderHeader(currentRun());
          }
        }, 300)
      : undefined;
  if (foreground || !taskDetail) render();
  return request;
}

async function pick(id) {
  overview.open = false;
  selectTask(id);
  pref.set("workspace-task", tasks.has(id) ? id : "");
  documentOpen = false;
  inlineDoc = null;
  error(saveErrors.get(id) ?? "");
  if (compactLayout.matches && sidebarOpen) closeSidebar();
  if (!tasks.has(id)) return render();
  const detail = await loadDetail(id, true);
  if (selected === id && detail?.linkedPr) void refreshPr(id);
}

async function refreshPr(id) {
  if (refreshingPrs.has(id)) return;
  refreshingPrs.add(id);
  prErrors.delete(id);
  if (selected === id) render();
  try {
    const detail = await post(`/tasks/${id}/pr-status`, {});
    if (selected === id && taskDetail) {
      taskDetail = { ...taskDetail, linkedPr: detail.linkedPr };
    }
  } catch (problem) {
    prErrors.set(id, problem.message);
  } finally {
    refreshingPrs.delete(id);
    if (selected === id) render();
  }
}

function currentRun() {
  if (!tasks.has(selected)) return runs.get(selected);
  const detail = taskDetail?.task.id === selected ? taskDetail : { task: tasks.get(selected), messages: [], runs: [], stages: [] };
  const latest = detail.runs.at(-1);
  const context = [...detail.runs].reverse().find((run) => run.purpose === "context");
  const events = detail.stages.filter((stage) => [latest?.id, context?.id].includes(stage.id));
  const stageMap = new Map(events.filter((stage) => stage.stage !== "agent").map((stage) => [stage.stage, stage]));
  let agent = null;
  if (latest?.purpose === "execution") {
    const phases = { queued: "preparing", running: "running", succeeded: "done", cancelled: "cancelled", interrupted: "failed", failed: "failed" };
    agent = {
      agent: latest.input?.agent,
      ...latest.outcome,
      phase: latest.status === "running" && latest.outcome?.phase === "preparing" ? "preparing" : phases[latest.status],
    };
  }
  return {
    id: latest?.id ?? selected,
    task: detail.task,
    detail,
    request: detail.task.request,
    stages: stageMap,
    events,
    agent,
    pick: context?.context.pick,
    contextStale: Boolean(context && context.input.revision !== detail.task.revision),
    done: ["ready", "review", "done"].includes(detail.task.state),
    failed: detail.task.state === "blocked",
  };
}

let renderedList = "";
function listRequests() {
  const run = currentRun();
  const container = byId("requests");
  const search = byId("request-search").value.trim().toLowerCase();
  const archived = byId("task-filter").value === "archived";
  const visible = [...tasks.values()].filter((task) => Boolean(task.archivedAt) === archived && `${task.title} ${task.request}`.toLowerCase().includes(search));
  const observations = [...runs.values()].reverse().filter((run) => run.request.toLowerCase().includes(search));
  // Preserve focus and the running indicator across activity-only updates.
  const signature = JSON.stringify([
    selected,
    search,
    archived,
    listingConfirmed,
    listError,
    visible.map((t) => [t.id, t.title, t.state, planReadyTask(t)]),
    observations.map((r) => [r.id, r.request]),
    Boolean(run?.task && waitingForDecision(run)),
  ]);
  if (signature === renderedList) return;
  renderedList = signature;
  container.replaceChildren();
  const waiting = selected && run?.task && waitingForDecision(run) ? selected : null;
  const groupOf = (task) =>
    task.archivedAt
      ? "Archived"
      : task.state === "running" && task.id !== waiting
        ? "Running"
        : ["done", "cancelled"].includes(task.state)
          ? "Done"
          : "Needs you";
  for (const label of ["Needs you", "Running", "Done", "Archived"]) {
    const group = visible.filter((task) => groupOf(task) === label);
    if (!group.length) continue;
    container.append(el("h2", "group-label", label));
    for (const task of group) {
      const item = button("", () => pick(task.id), "request-item");
      item.setAttribute("aria-current", String(task.id === selected));
      item.dataset.state = task.archivedAt ? "archived" : task.id === waiting || planReadyTask(task) ? "waiting" : task.state;
      const mark = el("i", "task-mark");
      mark.setAttribute("aria-hidden", "true");
      item.append(
        mark,
        el("span", null, task.title),
        el(
          "small",
          null,
          task.archivedAt ? "Archived" : task.id === waiting ? "Waiting for your decision" : planReadyTask(task) ? "Plan ready" : taskLabels[task.state],
        ),
      );
      const row = el("div", "task-list-row");
      const actions = button("⋯", () => openRowActions(task.id), "task-row-actions");
      actions.setAttribute("aria-label", `Actions for ${task.title}`);
      actions.setAttribute("aria-haspopup", "dialog");
      row.append(item, actions);
      container.append(row);
    }
  }
  if (!listingConfirmed && !listError) container.append(el("p", "quiet", "Loading tasks…"));
  if (!visible.length && listingConfirmed)
    container.append(el("p", "quiet", search ? "No matching tasks." : archived ? "No archived tasks." : "Your tasks will appear here."));
  if (observations.length) {
    const group = el("details", "unassigned");
    group.append(el("summary", null, `Unassigned activity (${observations.length})`));
    for (const run of observations) group.append(button(run.request, () => pick(run.id), "request-item"));
    container.append(group);
  }
}

let actionTarget;
function openRowActions(id) {
  actionTarget = tasks.get(id);
  if (!actionTarget) return;
  byId("action-task-title").textContent = actionTarget.title;
  byId("task-end-options").hidden = Boolean(actionTarget.archivedAt);
  byId("task-end-reason").selectedIndex = 0;
  byId("delete-warning").hidden = true;
  byId("delete-task").textContent = "Delete task…";
  const running = actionTarget.state === "running";
  byId("task-action-message").textContent = running ? "Stop the agent or wait for context preparation to finish first." : "";
  byId("end-task").disabled = byId("delete-task").disabled = running;
  openDialog("task-actions");
}

async function finishRowAction(deleting) {
  const task = actionTarget;
  const dialog = byId("task-actions");
  const remove = byId("delete-task");
  if (deleting && byId("delete-warning").hidden) {
    byId("task-end-options").hidden = true;
    byId("delete-warning").hidden = false;
    remove.textContent = "Permanently delete";
    return;
  }
  remove.disabled = byId("end-task").disabled = true;
  try {
    const body = { version: task.version, mutationId: window.crypto.randomUUID() };
    const result = deleting
      ? await post(`/tasks/${task.id}`, body, "DELETE")
      : await post(`/tasks/${task.id}/end`, { ...body, reason: byId("task-end-reason").value });
    if (deleting) tasks.delete(task.id);
    else tasks.set(task.id, result.task);
    if (actionTarget === task) dialog.close();
    if (selected === task.id) newRequest();
    await refreshTasks(true);
    render();
  } catch (problem) {
    if (actionTarget === task) {
      byId("task-action-message").textContent = problem.message;
      await refreshTasks(true);
      if (tasks.get(task.id)?.version === task.version) remove.disabled = byId("end-task").disabled = false;
    }
  }
}
byId("end-task").addEventListener("click", () => finishRowAction(false));
byId("delete-task").addEventListener("click", () => finishRowAction(true));

async function refreshTasks(force = false) {
  if (pollingTasks) return;
  pollingTasks = true;
  try {
    const events = await api("/task-events", { after: String(eventCursor), limit: "500" });
    if (!force && listingConfirmed && !listError && !events.events.length && !events.reset) return;
    const listing = await api("/tasks", { archived: "true", limit: "200" });
    let page = listing;
    const rows = [...listing.tasks];
    while (page.nextOffset != null) {
      page = await api("/tasks", { archived: "true", limit: "200", offset: String(page.nextOffset) });
      rows.push(...page.tasks);
    }
    if (tasks.has(selected) && !rows.some((task) => task.id === selected)) newRequest();
    if (!rows.some((task) => task.archivedAt)) byId("task-filter").value = "active";
    tasks.clear();
    for (const task of rows) tasks.set(task.id, task);
    listError = "";
    const firstListing = !listingConfirmed;
    listingConfirmed = true;
    if (firstListing && !selected) void restoreSelection();
    else if (tasks.has(selected)) await loadDetail(selected);
    render();
    eventCursor = listing.cursor;
  } catch (problem) {
    listError = problem.message;
    render();
  } finally {
    pollingTasks = false;
  }
}

async function taskAction(action, values = {}, method = "POST", task = currentRun()?.task) {
  if (!task || pendingActions.has(task.id)) return;
  const taskId = task.id;
  if (action === "draft-pr") {
    if (publishingTasks.has(taskId)) return;
    publishingTasks.add(taskId);
  }
  pendingActions.set(taskId, action);
  if (selected === taskId) error("");
  render();
  try {
    const result = await post(
      `/tasks/${taskId}${action ? `/${action}` : ""}`,
      { ...values, version: task.version, mutationId: window.crypto.randomUUID() },
      method,
    );
    if (selected === taskId && isCurrentTaskDetail(result, taskDetail) && result.task.version >= (tasks.get(taskId)?.version ?? 0)) {
      detailRequest = null;
      detailError = "";
      taskDetail = result;
      tasks.set(taskId, result.task);
    }
    await refreshTasks(true);
    if (action === "draft-pr" && result.linkedPr) void refreshPr(taskId);
    return result;
  } catch (problem) {
    await refreshTasks(true);
    if (selected === taskId) error(problem.message);
    throw problem;
  } finally {
    if (action === "draft-pr") publishingTasks.delete(taskId);
    pendingActions.delete(taskId);
    render();
  }
}

function runTaskAction(action) {
  taskAction(action).catch(() => {});
}

function setTab(next, focus = false) {
  // A choice lasts for the stage it was made in, so a review still opens on its own evidence.
  const task = tasks.get(selected);
  if (task) pref.set(`task-view-${selected}`, `${taskDetail?.task.state ?? task.state}:${next}`);
  tab = next;
  if (next !== "activity") showPanel("evidence");
  documentOpen = false;
  inlineDoc = null;
  render();
  if (focus) byId(`tab-${next}`).focus();
}

const wantsActivity = () => {
  if (!wideLayout.matches && tab !== "activity") setTab("activity");
};

/** The task's screenshots, and whether it changes the interface at all. */
function screensOf(run) {
  const attempts = run.task ? run.detail.runs : [{ id: run.id, purpose: "execution", outcome: run.agent }];
  const screens = taskScreens(attempts, run.events);
  const edited = run.agent ? buildPhases(run).type.edited : [];
  return { screens, relevant: screens.length > 0 || changesInterface([...edited, ...(changedFiles.key === titleDiffKey ? changedFiles.paths : [])]) };
}

function tabOrder() {
  return [...document.querySelectorAll("#tabs [data-tab]")]
    .filter((node) => !node.hidden && (node.dataset.tab !== "activity" || !wideLayout.matches))
    .map((node) => node.dataset.tab);
}

function selectStageTab(run) {
  const { screens, relevant } = screensOf(run);
  const wide = wideLayout.matches;
  byId("tab-screens").hidden = !relevant;
  if (relevant) screensView.update(run.task?.id ?? run.id, screens);
  if (run.task) {
    const [state, choice] = (pref.get(`task-view-${selected}`) ?? "").split(":");
    tab = stageTab(run.detail, state === run.task.state ? choice : null, {
      wide,
      screensTab: relevant,
      captured: screens.length > 0,
      failed: Boolean(currentFailedCheck(run.detail)),
      asked: waitingForDecision(run),
    });
  } else if (wide && tab === "activity") tab = "context";
  for (const node of document.querySelectorAll("#tabs [data-tab]")) {
    const current = node.dataset.tab === tab;
    node.setAttribute("aria-selected", String(current));
    node.tabIndex = current ? 0 : -1;
  }
  byId("task-split").dataset.tab = inlineDoc && tab === "activity" ? "doc" : tab;
  byId("count-screens").textContent = screens.length || "";
  const criteria = run.task?.criteria.length ?? 0;
  byId("count-checks").textContent = criteria && run.agent ? `${coveredCriteria(run)}/${criteria}` : "";
}

async function agentAction(run, action) {
  error("");
  const actionButton = byId("request-action").querySelector("button");
  if (actionButton) actionButton.disabled = true;
  try {
    await post(`/runs/${run.id}/${action}`, action === "launch" ? { agent: run.pick.agent } : {});
  } catch (problem) {
    error(problem.message);
    if (selected === run.id) renderHeader(run);
  }
}

/** The names short enough for a button. */
const shortAgent = { claude: "Claude Code", codex: "Codex", copilot: "Copilot", cursor: "Cursor" };
/** The agent picked in the message box for a task's next run. Once that run exists, the task goes on with the agent it used. */
const pickedAgents = new Map();

/**
 * The agent the message box starts: the one picked for this task, then the one that last worked on it, then the user's last
 * choice, then Codex, then whichever is installed. Null when none is.
 */
function composerAgent(run) {
  const available = health?.agents?.available ?? {};
  const attempts = run?.detail?.runs?.filter((attempt) => attempt.purpose === "execution") ?? [];
  const picked = pickedAgents.get(run?.task?.id);
  const order = [
    picked?.after === attempts.length ? picked.agent : null,
    attempts.at(-1)?.input.agent,
    pref.get("composer-agent"),
    "codex",
    ...Object.keys(shortAgent),
  ];
  return order.find((agent) => shortAgent[agent] && available[agent]) ?? null;
}

function fillAgents(select, chosen) {
  const available = health.agents.available ?? {};
  const signature = JSON.stringify(available);
  if (select.dataset.agents !== signature) {
    select.dataset.agents = signature;
    select.replaceChildren(
      ...Object.entries(shortAgent).map(([agent, label]) => {
        const option = new window.Option(label + (available[agent] ? "" : " (unavailable)"), agent);
        option.disabled = !available[agent];
        return option;
      }),
    );
  }
  if (select.value !== chosen) select.value = chosen;
}
byId("composer-agent").addEventListener("change", (event) => {
  const run = currentRun();
  if (run?.task)
    pickedAgents.set(run.task.id, { agent: event.target.value, after: run.detail.runs.filter((attempt) => attempt.purpose === "execution").length });
  pref.set("composer-agent", event.target.value);
  render();
});

/** The model the user last chose for this agent, while the agent still offers it. Empty is Automatic. */
function chosenModel(agent) {
  const saved = pref.get("model-" + agent) ?? "";
  return health?.agents?.models?.[agent]?.choices.some((model) => model.id === saved) ? saved : "";
}

/** Fill a Model menu for one agent. Returns whether there is anything to choose. */
function fillModels(select, agent) {
  const models = health?.agents?.models?.[agent];
  const choices = models?.choices ?? [];
  const signature = JSON.stringify([agent, models]);
  if (select.dataset.models !== signature) {
    select.dataset.models = signature;
    const automatic = choices.find((model) => model.id === models.automatic)?.label ?? models?.automatic;
    select.replaceChildren(
      new window.Option(automatic ? `Automatic (${automatic})` : "Automatic", ""),
      ...choices.map((model) => new window.Option(model.label, model.id)),
    );
    select.title =
      agent === "codex"
        ? "Automatic uses the model in your Codex settings."
        : agent === "claude"
          ? "Automatic: Solumbe picks Haiku, Sonnet or Opus for the task."
          : "";
    select.onchange = () => pref.set("model-" + agent, select.value);
  }
  const chosen = chosenModel(agent);
  if (select.value !== chosen) select.value = chosen;
  return choices.length > 0;
}

function renderTaskLaunch(actions, recommendation, disabled) {
  const selector = el("select");
  selector.setAttribute("aria-label", "Coding agent");
  const available = health.agents.available ?? {};
  for (const [agent, label] of Object.entries(agentLabels)) {
    const suffix = available[agent] === false ? " (unavailable)" : agent === recommendation ? " (recommended)" : "";
    const option = el("option", null, label + suffix);
    option.value = agent;
    option.disabled = available[agent] === false;
    selector.append(option);
  }
  const preferred =
    recommendation && available[recommendation] !== false ? recommendation : Object.keys(agentLabels).find((agent) => available[agent] !== false);
  const previousAgent = currentRun()?.detail?.runs.findLast((attempt) => attempt.purpose === "execution")?.input.agent;
  selector.value = [agentChoice, previousAgent, preferred].find((agent) => agentLabels[agent] && available[agent] !== false) ?? "";
  const mode = el("select");
  mode.setAttribute("aria-label", "Decision mode");
  const owner = selected;
  mode.append(new window.Option("Ask about material choices", "ask"), new window.Option("Decide within task scope", "delegate"));
  const consultation = new window.Option("Ask before editing (read-only)", "decision-first");
  mode.append(consultation);
  const hasAnswer = currentRun()?.detail?.messages.some((m) => m.role === "user" && m.runId);
  const preferredMode = pref.get("decision-mode-" + owner);
  mode.value = hasAnswer && preferredMode === "decision-first" ? "ask" : preferredMode || "ask";
  mode.disabled = disabled;
  mode.onchange = () => pref.set("decision-mode-" + owner, mode.value);
  // Who decides during the run. A new task starts in Agent mode, which is how runs have always behaved.
  const runMode = el("select");
  runMode.setAttribute("aria-label", "Who decides during the run");
  runMode.title = "Agent: the agent decides for itself and carries on. Pair: it waits for you at a decision.";
  runMode.append(new window.Option("Agent mode", "agent"), new window.Option("Pair mode", "pair"));
  runMode.value = pref.get("run-mode") === "pair" ? "pair" : "agent";
  runMode.disabled = disabled;
  runMode.onchange = () => pref.set("run-mode", runMode.value);
  const model = el("select");
  model.setAttribute("aria-label", "Model");
  model.disabled = disabled;
  const modelField = el("label", "launch-field");
  modelField.append(el("span", null, "Model"), model);
  const launch = button(
    "Start agent",
    () => taskAction("launch", { agent: selector.value, decisionMode: mode.value, mode: runMode.value, model: model.value }).catch(() => {}),
    "primary",
  );
  const manifest = el("div", "attachment-manifest");
  const files = currentRun()?.detail?.attachments ?? [];
  const syncLaunch = () => {
    // Copilot and Cursor choose their own model, and offer no list to choose from.
    modelField.hidden = !fillModels(model, selector.value);
    consultation.disabled = !readOnlyAgents.includes(selector.value);
    if (consultation.disabled && mode.value === "decision-first") mode.value = "ask";
    manifest.replaceChildren();
    if (files.length) {
      manifest.append(el("strong", null, "Files for " + (agentLabels[selector.value] ?? "next run")));
      for (const file of files) {
        const mode = handoffMode(file, selector.value);
        const label =
          mode === "original"
            ? file.type === "image/gif"
              ? "Original GIF · first frame"
              : "Original image"
            : mode === "text"
              ? "Share text · " + file.note
              : "Cannot read · skipped · " + file.note;
        manifest.append(el("div", null, file.name + " — " + label));
      }
    }
    launch.textContent = selector.value ? `Start ${agentLabels[selector.value]}` : "Start agent";
    launch.disabled = disabled || !selector.value || available[selector.value] === false;
  };
  selector.disabled = disabled;
  selector.addEventListener("change", () => {
    agentChoice = selector.value;
    syncLaunch();
  });
  syncLaunch();
  const field = (label, control) => {
    const node = el("label", "launch-field");
    node.append(el("span", null, label), control);
    return node;
  };
  const fields = el("div", "launch-fields");
  fields.append(field("Agent", selector), modelField, field("Material choices", mode), field("During the run", runMode));
  actions.append(fields, launch, el("p", "quiet", "It works in a separate worktree until you accept."));
  if (files.length) actions.append(manifest);
}

function latestAgentEvent(run) {
  return run.events.findLast((event) => event.id === run.id && event.stage === "agent" && event.data.step);
}

let evidenceTask;
let evidenceSignature;
function renderEvidence(run) {
  const overview = byId("review-overview");
  const panel = byId("review-evidence");
  overview.hidden =
    !run.task || !run.agent || run.task.blockedReason?.startsWith("Decision needed: ") || !["done", "review", "blocked", "cancelled"].includes(run.task.state);
  panel.hidden = byId("review-publication").hidden = overview.hidden;
  if (evidenceTask !== run.task?.id) {
    evidenceTask = run.task?.id;
    evidenceSignature = null;
  }
  if (overview.hidden || !run.task) return;
  const { detail, task } = run;
  const linked = detail.linkedPr;
  const pr = linked ? prStatusLabel(linked) : "No PR linked";
  const stalePr = Boolean(detailError || linked?.error || prErrors.has(task.id));
  const statuses = [
    ["Task", { done: "Accepted", blocked: "Blocked", cancelled: "Cancelled" }[task.state] ?? "Awaiting acceptance"],
    ["PR", pr + (linked && stalePr ? " · last known" : ""), linked?.url],
    ["Release", "Unverified"],
  ];
  const report = reportEvidence(shown(run.agent.result ?? ""));
  byId("review-overview").dataset.state = task.state;
  const checks = checkEvidence(detail);
  const guidance = reviewGuidance({
    task,
    checks,
    report,
    linkedDependencies: detail.dependencies,
    detailStale: Boolean(detailError),
    validating: pendingActions.get(task.id) === "validate",
  });
  const set = (id, value) => {
    const node = byId(id);
    if (node.textContent !== value) node.textContent = value;
  };
  const statusList = byId("review-statuses");
  const statusSignature = JSON.stringify(statuses);
  if (statusSignature !== statusList.dataset.statuses) {
    statusList.dataset.statuses = statusSignature;
    statusList.replaceChildren(
      ...statuses.map(([label, value, url]) => {
        const term = el("div");
        const definition = el("dd", null, value);
        if (url) {
          const link = el("a", null, value);
          link.href = url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.setAttribute("aria-label", "Open pull request: " + value);
          definition.replaceChildren(link);
        }
        term.append(el("dt", null, label), definition);
        return term;
      }),
    );
  }
  const change = report.change.split(/(?<=[.!?])\s+/)[0];
  set("review-change", change ? "Agent · " + clip(change, 145) : "No summary. See Changes.");
  set("review-verified", guidance.verified);
  set("review-reported-gap", guidance.reportedGap);
  byId("review-reported-gap").hidden = !guidance.reportedGap;
  set("review-next", guidance.next);

  function section(title, lines) {
    const group = el("section");
    group.append(el("h3", null, title));
    for (const line of lines) group.append(el("p", null, line));
    panel.append(group);
    return group;
  }
  // Every decision the run took: who made it (you said, agent decided), the mode it was taken in, and when. Agent mode changes who
  // decides during the run, nothing else: it ends here, waiting for explicit acceptance.
  const phases = buildPhases(run);
  const decided = decisionLines(phases.decisions, (line) => shown(line) ?? "");
  const blocked = phases.blocked.map((step) => shown(step.what) ?? "");
  const signature = JSON.stringify([decided, phases.decisions.mode, blocked, checks, report, detail.dependencies, task.blockedReason]);
  if (signature === evidenceSignature) return;
  evidenceSignature = signature;
  panel.replaceChildren();
  if (report.change !== change || change.length > 145) section("Agent report", [report.change]);
  if (report.claims.length)
    section(
      "Reported by the agent, not verified",
      report.claims.map((claim) => "Agent reported · " + claim),
    );
  if (decided.length || phases.decisions.mode)
    section("Decisions", decided.length ? decided : [`No decision point was reached in ${phases.decisions.mode === "pair" ? "Pair" : "Agent"} mode.`]);
  if (blocked.length)
    section(
      "Blocked",
      blocked.map((what) => `Blocked by execution policy · ${what} · action not completed; outcome unverified`),
    );
  const open = section("Still open", [
    ...report.gaps.map((gap) =>
      /blocked the browser test server|browser (?:verification|tests?) (?:did not run|not run)/i.test(gap)
        ? "Browser verification not run · Agent reported"
        : "Agent reported · " + gap,
    ),
    ...report.dependencies.map((line) => (detail.dependencies?.length ? "Agent reported · " : "Reported, unlinked · ") + line),
    ...(report.reportedTask && !detail.dependencies?.some((task) => task.id === report.reportedTask.id)
      ? ["Reported, unlinked · " + report.reportedTask.project + " task " + report.reportedTask.id]
      : []),
    ...(run.task.blockedReason ? [run.task.blockedReason] : []),
  ]);
  for (const task of detail.dependencies ?? []) {
    const link = el("a", null, task.project + " · " + task.title);
    link.href = "?task=" + encodeURIComponent(run.task.id) + "&linked=" + encodeURIComponent(task.id);
    const row = el("p");
    row.append(link, document.createTextNode(" · " + (taskLabels[task.state] ?? task.state)));
    open.append(row);
  }
  if (open.childElementCount === 1) open.append(el("p", null, checks.passed ? "No blockers recorded" : "Current project verification is incomplete"));
}

function openLinked(task) {
  byId("linked-title").textContent = task.title;
  const body = byId("linked-body");
  body.replaceChildren(
    el("p", "quiet", task.project + " · " + (taskLabels[task.state] ?? task.state)),
    el("p", null, task.request),
    el("h3", null, "Acceptance criteria"),
  );
  for (const criterion of task.criteria) body.append(el("p", null, criterion));
  openDialog("linked-dialog");
}

let replayTimer;
function showPipeline(replay) {
  window.clearInterval(replayTimer);
  const run = currentRun();
  const frames = byId("pipeline-frames");
  frames.replaceChildren();
  const events = run?.events ?? [];
  const wave = byId("task-wave");
  const view = { stages: new Map(), agent: null, done: false, failed: false };
  const add = (event) => {
    frames.append(el("li", null, describeStage(event, events) || event.stage));
    if (!replay) return;
    if (event.stage === "agent") {
      view.agent = { name: event.data.agent, phase: event.data.phase === "step" ? "running" : event.data.phase, steps: event.data.steps };
    } else {
      view.stages.set(event.stage === "execute" ? "execute:" + (event.attempt ?? 1) : event.stage, event);
      if (event.stage === "route") view.pick = event.data.agent;
      if (event.stage === "result") view.done = true;
      if (event.status === "error") view.failed = true;
    }
    drawPipeline(wave, view, event.stage);
  };
  if (!replay) drawPipeline(wave, { ...run, agent: run.agent && { ...run.agent, name: run.agent.agent } });
  if (!events.length) frames.append(el("li", "quiet", "No recorded stages"));
  else if (!replay) events.forEach(add);
  else {
    let index = 0;
    add(events[index++]);
    replayTimer = window.setInterval(() => {
      if (index === events.length) return window.clearInterval(replayTimer);
      add(events[index++]);
      frames.lastElementChild.scrollIntoView({ block: "nearest" });
    }, 400);
  }
  openDialog("pipeline-dialog");
}
byId("task-pipeline").onclick = () => showPipeline(false);
byId("task-replay").onclick = () => showPipeline(true);
byId("pipeline-dialog").onclose = () => window.clearInterval(replayTimer);

function prStatusLabel(pr) {
  return { OPEN: pr.isDraft ? "Open (Draft)" : "Open", CLOSED: "Closed without merging", MERGED: "Merged" }[pr.state] ?? "Unknown";
}

function renderPrStatus(pr, taskId) {
  const host = byId("pr-status");
  host.hidden = !pr;
  host.replaceChildren();
  if (pr) {
    const label = ["GitHub · " + prStatusLabel(pr)];
    if (pr.mergedAt) label.push("Merged " + new Date(pr.mergedAt).toLocaleString());
    const failure = prErrors.get(taskId) || pr.error;
    if (failure)
      label.push(prErrors.has(taskId) ? "Refresh failed: " + failure : "Refresh failed at " + new Date(pr.attemptedAt).toLocaleString() + ": " + pr.error);
    if (pr.checkedAt) label.push("Last confirmed " + new Date(pr.checkedAt).toLocaleString());
    if (failure && pr.checkedAt) label.push("Stale");
    const pending = refreshingPrs.has(taskId);
    const refresh = button(pending ? "Refreshing PR status…" : failure ? "Retry PR status" : "Refresh PR status", () => refreshPr(taskId));
    refresh.disabled = pending;
    const link = el("a", "published-pr", "View PR");
    link.href = pr.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    host.append(el("span", "", label.join(" · ")), link);
    const head = pr.publishedAtRefresh === pr.commit && pr.headRefOid;
    const sha = head || pr.commit;
    if (/^[a-f0-9]{40}$/i.test(sha)) {
      const description = head ? "PR head" : "Published";
      const commit = el("a", "pr-commit", description + " " + sha.slice(0, 7));
      commit.href = pr.url + "/commits/" + sha;
      commit.target = "_blank";
      commit.rel = "noopener noreferrer";
      commit.title = description + " " + sha;
      host.append(commit);
      if (head && pr.commit && head !== pr.commit) host.append(el("small", null, "Task published " + pr.commit.slice(0, 7)));
    }
    host.append(refresh);
  }
}

const overview = document.querySelector(".task-tools");
overview.addEventListener("click", (event) => {
  if (event.target.closest("button, a")) overview.open = false;
});
document.addEventListener("pointerdown", (event) => {
  if (overview.open && !overview.contains(event.target)) overview.open = false;
});
overview.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    overview.open = false;
    overview.querySelector("summary").focus();
    event.stopPropagation();
  }
});

// The header, overview and changes panel can ask for the same Git snapshot in one render.
const diffRequests = new Map();
function workspaceChanges(target) {
  if (!diffRequests.has(target)) {
    const request = api("/workspace/changes", { root: target }).finally(() => diffRequests.delete(target));
    diffRequests.set(target, request);
  }
  return diffRequests.get(target);
}

function lineTotals(files) {
  if (!files.length || !files.every((file) => Number.isFinite(file.added) && Number.isFinite(file.deleted))) return [];
  return [
    el("span", "overview-added", "+" + files.reduce((sum, file) => sum + file.added, 0).toLocaleString()),
    el("span", "overview-removed", "−" + files.reduce((sum, file) => sum + file.deleted, 0).toLocaleString()),
  ];
}

let titleDiffKey = "";
/** The paths the task's worktree changes, for the task `key` was made from. */
let changedFiles = { key: "", paths: [] };
async function refreshTitleDiff(run, force = false) {
  const target = run?.task && root(run);
  const key = target && target !== "repo" ? JSON.stringify([run.task.id, target, run.id, run.task.state]) : "";
  if (!force && key === titleDiffKey) return;
  const node = byId("title-diff");
  const count = byId("count-changes");
  if (!key || key !== titleDiffKey) {
    node.hidden = true;
    count.textContent = "";
  }
  titleDiffKey = key;
  if (!key) return;
  try {
    const answer = await workspaceChanges(target);
    if (titleDiffKey !== key || selected !== run.task.id) return;
    const files = answer.files.filter((file) => !isEvidencePath(file.path));
    const paths = files.map((file) => file.path);
    const same = changedFiles.key === key && JSON.stringify(changedFiles.paths) === JSON.stringify(paths);
    changedFiles = { key, paths };
    node.textContent = files.length + (files.length === 1 ? " file" : " files");
    for (const total of lineTotals(files)) node.append(" ", total);
    node.hidden = !files.length;
    count.textContent = files.length || "";
    // The first answer can show that this is an interface task, which adds the Screens tab.
    if (!same && changesInterface(paths) && byId("tab-screens").hidden) render();
    else if (!same) updateFlow(currentRun());
  } catch {
    if (titleDiffKey === key) node.hidden = true;
  }
}

/** Has the agent written the plan the user asked to see, and is it waiting for their go-ahead? */
function planAwaitsGo(run) {
  const attempt = run?.detail?.runs?.at(-1);
  return Boolean(run?.task?.blockedReason?.startsWith("Decision needed: ") && (attempt?.input?.planOnly || attempt?.outcome?.planOnly));
}

/** Approve the plan and start the attempt that makes the change, with the agent that wrote it where the app can start that one itself. */
async function goAhead() {
  const run = currentRun();
  if (!planAwaitsGo(run)) return;
  const attempt = run.detail.runs.at(-1);
  const startAgent = health?.agents?.available?.[attempt.input.agent] ? attempt.input.agent : null;
  try {
    const saved = await taskAction("messages", {
      body: "Go ahead with this plan.",
      decisionRunId: attempt.id,
      ...(startAgent && { startAgent, mode: byId("run-mode").value, model: chosenModel(startAgent) }),
    });
    if (saved && !startAgent) await taskAction("prepare", {}, "POST", saved.task);
  } catch {
    // taskAction already shows the error.
  }
}
byId("plan-go").addEventListener("click", goAhead);
byId("plan-see").addEventListener("click", () => {
  wantsActivity();
  showPanel("activity");
  flowView.see("plan");
});

/** Is a Pair-mode run waiting for the user's answer right now? Read from the last decision event the run recorded. */
function waitingForDecision(run) {
  const last = run.events.findLast((event) => event.id === run.id && event.stage === "agent" && event.data?.step?.type === "decision");
  return last?.data.step.state === "waiting" && ["preparing", "running"].includes(run.agent?.phase);
}

// A small in-page notice for a run in Agent mode, which does not wait for the user: when it finishes, fails or is blocked, it says
// so in plain words. The app has no desktop notification, so this is a notice on the page; it only speaks for runs this page watched
// running, and never claims anything was accepted or merged.
const watchedLive = new Set();
const noticed = new Set();
let noticeAttempt = null;
function notice(text) {
  byId("mode-notice-text").textContent = text;
  byId("mode-notice").hidden = false;
}
byId("mode-notice-close").addEventListener("click", () => (byId("mode-notice").hidden = true));
function runNotices(run) {
  const attempt = run.detail?.runs?.at(-1);
  if (noticeAttempt !== attempt?.id) {
    byId("mode-notice").hidden = true;
    noticeAttempt = attempt?.id;
  }
  if (!run.task || !run.agent || attempt?.id !== run.id || attempt?.purpose !== "execution" || attempt.input?.mode !== "agent") return;
  const live = ["preparing", "running"].includes(run.agent.phase);
  if (live) watchedLive.add(run.id);
  if (!watchedLive.has(run.id)) return;
  const title = '"' + (shown(run.task.title) ?? "") + '"';
  const blocked = buildPhases(run).blocked;
  if (live && blocked.length && !noticed.has(run.id + ":blocked:" + blocked.length)) {
    noticed.add(run.id + ":blocked:" + blocked.length);
    notice(
      `${title}: an action was blocked by execution policy. Its outcome is unverified. Review the reported edit or command in an authorized environment and return the result. A blocked check is not a product test failure. The run is still going.`,
    );
  }
  if (live || noticed.has(run.id + ":end")) return;
  noticed.add(run.id + ":end");
  if (planAwaitsGo(run)) notice(`${title}: the plan is ready. Nothing was edited. The agent is waiting for your go-ahead.`);
  else if (run.agent.phase === "done")
    notice(`${title} finished${blocked.length ? ", but some steps were blocked" : ""}. It is ready for your review. Nothing has been accepted or merged.`);
  else if (run.agent.phase === "failed")
    notice(
      blocked.length
        ? `${title} stopped: the agent was blocked from a step it needed. It is waiting for you to look.`
        : `${title} failed. Open it to see what went wrong.`,
    );
}

function activeAgentTask(run) {
  return run?.task?.state === "running" && Boolean(run.agent);
}

function renderHeader(run) {
  const pending = pendingActions.get(run.task?.id);
  const busyTask = pending !== undefined;
  const working = run.task
    ? !run.task.archivedAt && (run.task.state === "running" || ["prepare", "validate", "draft-pr"].includes(pending))
    : run.agent
      ? ["preparing", "running"].includes(run.agent.phase)
      : !run.done && !run.failed;
  byId("tab-activity").setAttribute("aria-label", working ? "Activity, work in progress" : "Activity");
  renderPrStatus(run.detail?.linkedPr, run.task?.id);
  const title = run.task?.title ?? run.request;
  const generated = run.task && title === run.task.request.split("\n")[0].slice(0, 100);
  const heading = byId("request-title");
  heading.textContent = (generated && title.match(/^.+?[.!?](?=\s|$)/)?.[0]) || title;
  heading.title = generated ? run.task.request : title;
  byId("request-source").textContent = run.agent?.branch ?? (run.task ? "" : "Unassigned activity");
  const base = run.detail?.base;
  if (base) byId("request-source").textContent = base.remote + "/" + base.branch + " · " + base.commit.slice(0, 8);
  byId("request-source").title = base?.commit ?? "";
  byId("request-source").hidden = !byId("request-source").textContent;
  for (const id of ["task-options-open", "rename-task", "task-archive-open", "task-end-open", "task-usage-open"]) byId(id).hidden = !run.task;
  byId("task-archive-open").textContent = run.task?.archivedAt ? "Restore task" : "Archive task";
  refreshTitleDiff(run);
  const agentWorking = activeAgentTask(run);
  const progress = agentWorking ? taskProgress(run) : null;
  const statusText =
    detailRequest && foregroundRefresh === detailRequest && !detailError && !pending
      ? "Loading task…"
      : pending === "prepare" || (run.task?.state === "running" && !run.agent)
        ? "Preparing context…"
        : agentWorking && waitingForDecision(run)
          ? "Waiting for your decision · Pair mode"
          : (progress?.[1] ?? status(run));
  const statusNode = byId("request-status");
  statusNode.hidden = !statusText;
  const model = byId("request-model");
  const modelName = agentWorking ? (progress?.[2] ?? "") : "";
  model.hidden = !modelName;
  if (model.textContent !== modelName) model.textContent = modelName;
  statusNode.classList.toggle("agent-working", agentWorking);
  const failureLabel = "Project checks failed";
  const showFailure = Boolean(currentFailedCheck(run.detail)) && statusText?.endsWith(" · " + failureLabel);
  if (statusNode.textContent !== statusText || Boolean(statusNode.firstElementChild) !== Boolean(showFailure)) {
    if (showFailure) {
      const link = button(
        failureLabel,
        () => {
          showFailedCheck();
        },
        "check-failure-link",
      );
      statusNode.replaceChildren(document.createTextNode(statusText.slice(0, -failureLabel.length)), link);
    } else statusNode.textContent = statusText;
  }
  const stepNode = byId("request-live-step");
  const latest = agentWorking && latestAgentEvent(run)?.data.step;
  const step = latest?.type === "message" ? shown(latest.label) : "";
  stepNode.hidden = !step;
  if (stepNode.textContent !== step) stepNode.textContent = step;
  const actions = byId("request-action");
  const actionHost =
    !agentWorking && run.task && taskProgress(run) && byId("review-overview").hidden ? byId("task-progress") : byId("request-title").closest("header");
  if (actions.parentElement !== actionHost) {
    if (actionHost === byId("task-progress")) actionHost.append(actions);
    else actionHost.querySelector(".task-tools").before(actions);
  }
  // Leave a native selector in place while someone is choosing an agent.
  if (
    actions.contains(document.activeElement) &&
    document.activeElement.tagName === "SELECT" &&
    run.task?.state === "ready" &&
    !busyTask &&
    storage?.healthy !== false
  )
    return;
  actions.replaceChildren();
  if (run.task) {
    const task = run.task;
    if (!task.archivedAt && task.state === "ready" && health?.agents?.enabled && run.pick && !task.criteria.length)
      actions.append(
        button(
          "Set run criteria",
          () => {
            setTab("context");
            render();
            criteriaEditor?.editor.focus();
          },
          "primary",
        ),
      );
    else if (task.state === "blocked" && task.blockedReason?.startsWith("Decision needed: ")) {
      /* The answer belongs in the task composer. */
    } else if (!task.archivedAt && ["draft", "blocked", "cancelled"].includes(task.state))
      actions.append(button(pending === "prepare" ? "Preparing context…" : "Prepare context", () => runTaskAction("prepare"), "primary"));
    else if (!task.archivedAt && task.state === "ready" && health?.agents?.enabled && run.detail.runs.length) {
      renderTaskLaunch(actions, run.pick?.agent, busyTask || storage?.healthy === false);
      return;
    } else if (task.state === "running" && run.agent) actions.append(button("Stop", () => runTaskAction("cancel")));
    else if (!task.archivedAt && task.state === "review") {
      const passed = checkEvidence(run.detail).passed;
      const needsPublish = passed && task.criteria.some(requestsDraftPr) && !run.detail.draftCurrent;
      actions.append(
        button(
          pending === "validate" || pending === "draft-pr"
            ? "Running checks…"
            : needsPublish
              ? "Awaiting PR handoff"
              : passed
                ? "Accept changes"
                : "Run project checks",
          () => {
            if (!passed && tab !== "checks") setTab("checks");
            runTaskAction(passed ? "accept" : "validate");
          },
          "primary",
        ),
      );
      if (needsPublish) actions.lastElementChild.disabled = true;
    } else if (!task.archivedAt && task.state === "done") actions.append(button("Reopen task", () => runTaskAction("reopen")));
    else if (!task.archivedAt && task.state === "ready" && !run.detail.runs.some((item) => item.purpose === "execution"))
      actions.append(button("Accept analysis", () => runTaskAction("accept-analysis"), "primary"));
    else if (task.state === "ready" && tab !== "context") actions.append(button("Inspect context", () => setTab("context"), "primary"));
    for (const node of actions.querySelectorAll("button")) node.disabled ||= (busyTask && task.state !== "running") || storage?.healthy === false;
    if (run.detail?.canOpenDraft && !run.detail.draftCurrent && !["CLOSED", "MERGED"].includes(run.detail.linkedPr?.state)) {
      const pending = publishingTasks.has(task.id);
      const create = button(pending ? "Opening PR…" : run.detail.linkedPr ? "Update PR" : "Open PR", () => runTaskAction("draft-pr"));
      create.disabled = pending || busyTask || storage?.healthy === false;
      actions.prepend(create);
    }
    return;
  }
  if (run.agent && !terminal.includes(run.agent.phase)) {
    actions.append(button("Stop", () => agentAction(run, "cancel")));
  } else if (run.agent && terminal.includes(run.agent.phase)) {
    actions.append(button("Review changes", () => setTab("changes"), "primary"));
  } else if (run.done && !run.failed && run.pick && health?.agents?.enabled) {
    const launch = button(`Start ${run.pick.label ?? run.pick.agent}`, () => agentAction(run, "launch"), "primary");
    launch.disabled = health.agents.available?.[run.pick.agent] === false;
    actions.append(launch);
  } else if (run.done) {
    actions.append(button("Inspect context", () => setTab("context"), "primary"));
  }
}

function renderAgentReport(text, attempt) {
  const worktree = attempt?.outcome?.worktree;
  const reportRoot = worktree ? (attempt.outcome.workspaceId ?? attempt.id) : "repo";
  return renderMarkdown(text, {
    resolveLink(href) {
      let file;
      try {
        file = decodeURIComponent(href.split("#")[0]).replace(/:\d+(?::\d+)?$/, "");
      } catch {
        return null;
      }
      if (file.startsWith("/")) {
        if (worktree && file.startsWith(`${worktree}/`)) file = file.slice(worktree.length + 1);
        else if (reportRoot === "repo" && health?.repo && file.startsWith(`${health.repo}/`)) file = file.slice(health.repo.length + 1);
        else return null;
      }
      return resolveRelative("", file);
    },
    onLink: (path) => openDoc({ kind: "file", root: reportRoot, path }),
  });
}

const usagePanel = byId("task-usage");
usagePanel.open = pref.get("workspace-usage") === "open";
function saveUsagePreference() {
  pref.set("workspace-usage", usagePanel.open ? "open" : "closed");
}
window.addEventListener("pagehide", saveUsagePreference);

api("/workspace/overview")
  .then(({ description, source }) => {
    byId("repo-description").textContent = description;
    if (source) {
      const button = byId("repo-description-source");
      button.textContent = source;
      button.hidden = false;
      button.addEventListener("click", () => openDoc({ kind: "file", root: "repo", path: source }));
    }
  })
  .catch(() => {
    byId("repo-description").textContent = "Could not read the repository description.";
  });

function renderProgress(run) {
  const progress = run.task && taskProgress(run);
  const card = byId("task-progress");
  const asked = run.task?.blockedReason?.startsWith("Decision needed: ");
  // The dock says what the user can do next. A review says it in the thread and in the header instead.
  card.hidden = activeAgentTask(run) || !progress || asked || Boolean(run.task.archivedAt) || (!byId("review-overview").hidden && run.task.state !== "blocked");
  if (progress && !card.hidden) {
    card.dataset.state = ["validate", "draft-pr"].includes(pendingActions.get(run.task.id)) ? "running" : run.task.state;
    card.dataset.tone = run.task.state === "blocked" ? "danger" : "";
    if (run.task.state === "ready" && byId("request-action").querySelector(".launch-fields")) progress[1] = "Start the agent";
    for (const [i, id] of ["progress-phase", "progress-action", "progress-detail"].entries()) {
      const value =
        ["validate", "draft-pr"].includes(pendingActions.get(run.task.id)) && i < 2 ? ["In progress", "Running project checks…"][i] : progress[i] || "";
      if (byId(id).textContent !== value) byId(id).textContent = value;
    }
  }
  byId("task-usage-open").disabled = !run.task || run.task.state === "draft";
  usagePanel.hidden = !run.task || !["ready", "review", "done", "blocked", "cancelled"].includes(run.task.state);
  byId("task-replay").disabled = !run.events.length;
  if (usagePanel.hidden || !usagePanel.open) return;
  const records = run.detail.usage ?? [];
  const values = byId("usage-values");
  values.replaceChildren();
  const hasReportedCost = records.some((record) => Number.isFinite(record.costUsd));
  const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 8 });
  for (const [key, label] of [
    ["tokens", "Total tokens"],
    ["inputTokens", "Input tokens"],
    ["outputTokens", "Output tokens"],
    ["costUsd", "Cost ($)"],
    ["estimate", "CLI cost estimate ($)"],
  ]) {
    const estimateOnly = key === "costUsd" && !hasReportedCost && records.some((record) => Number.isFinite(record.estimate));
    if (key === "estimate" && !hasReportedCost) continue;
    const measured = records.map((record) => record[estimateOnly ? "estimate" : key]).filter(Number.isFinite);
    if (key === "estimate" && !measured.length) continue;
    const row = el("div");
    const money = key === "estimate" || key === "costUsd";
    const includesSession = (key === "estimate" || estimateOnly) && records.some((record) => Number.isFinite(record.estimate) && record.includesSession);
    const total = measured.reduce((a, b) => a + b, 0);
    let value = measured.length ? (money ? usd.format(total) : total.toLocaleString(undefined, { maximumFractionDigits: 0 })) : "Not reported";
    if (includesSession)
      value =
        "Includes prior session · " +
        records
          .filter((record) => Number.isFinite(record.estimate))
          .map((record) => usd.format(record.estimate))
          .join(", ");
    else if (measured.length && measured.length < records.length) value += " (partial)";
    if (estimateOnly) value += " (CLI estimate)";
    row.append(el("dt", null, label), el("dd", null, value));
    values.append(row);
  }
}
usagePanel.addEventListener("toggle", () => {
  saveUsagePreference();
  const run = currentRun();
  if (run && usagePanel.open) renderProgress(run);
});

function renderActivity(run) {
  const panel = byId("panel-activity");
  const scroll = byId("thread-scroll").scrollTop;
  const filesAlreadyShown = panel.dataset.runId === run.id && panel.querySelector(".ranked-files");
  const activityWasOpen = panel.dataset.runId === run.id && panel.querySelector(".recent-activity")?.open;
  const conversationWasOpen = panel.dataset.runId === run.id && panel.querySelector(".task-conversation")?.open;
  panel.dataset.runId = run.id;
  panel.replaceChildren();

  const execution = run.stages.get("execute");
  const hasAgentOutput = Boolean(run.agent?.result || run.agent?.error);
  if (run.task && run.agent) {
    if (hasAgentOutput) panel.append(el("h3", "result-heading", "The agent's report"));
  } else if (run.task && run.stages.has("context")) panel.append(el("h3", "result-heading", "Repository context"));
  else if (execution)
    panel.append(
      el(
        "span",
        "provenance",
        execution.kind === "simulated" ? "Simulation · no execution" : execution.kind === "model" ? "Model output" : "Deterministic analysis",
      ),
    );
  const result = shown(run.agent?.result ?? (run.task ? null : execution?.data?.output?.text));
  const latestEvent = latestAgentEvent(run);
  const summary =
    result ??
    shown(run.agent?.error) ??
    (run.task?.state === "draft"
      ? run.task.criteria.length
        ? "Ready to prepare repository context."
        : "What would make this task complete?"
      : run.task?.state === "blocked"
        ? run.task.blockedReason
        : run.agent && !terminal.includes(run.agent.phase)
          ? ((latestEvent && describeStage(latestEvent, run.events)) ?? "The agent is working in its own worktree.")
          : run.done
            ? "Repository context is ready to inspect."
            : "Solumbe is preparing the repository context for this request.");
  const context = run.stages.get("context")?.data;
  const matches = execution?.data?.output?.matches;
  const ranked = matches ?? context?.topFiles ?? context?.summary?.topFiles ?? [];
  if ((!run.agent && matches) || (run.task && !run.agent && run.task.state === "ready")) {
    panel.append(el("p", "context-intro", ranked.length ? "Solumbe identified these files for your task." : "Solumbe found no matching files for this task."));
    const group = el("div", filesAlreadyShown ? "ranked-files" : "ranked-files files-arriving");
    for (const item of ranked.slice(0, 4)) {
      const path = typeof item === "string" ? item : item.path;
      if (!path) continue;
      const row = button("", () => openDoc({ kind: "file", root: root(run), path }), "ranked-file");
      row.style.setProperty("--step-delay", `${group.childElementCount * 45}ms`);
      row.append(el("strong", null, path.split("/").at(-1)), el("small", null, path));
      if (item.reasons?.length) row.append(el("small", null, item.reasons.join(" · ")));
      group.append(row);
    }
    if (group.childElementCount) panel.append(group);
  } else if (!activeAgentTask(run) || hasAgentOutput) {
    const overview = el("div", result ? "activity-summary report-markdown" : "activity-summary");
    if (result) {
      const attempt = run.detail?.runs.find((entry) => entry.id === run.id) ?? { id: run.id, outcome: run.agent };
      overview.append(renderAgentReport(result, attempt));
    } else overview.textContent = run.task?.state === "done" ? "Task accepted." : summary;
    panel.append(overview);
  }
  const caption =
    run.agent?.phase === "done"
      ? "Agent completion is separate from project validation and human acceptance."
      : execution?.kind === "simulated"
        ? "No code was changed by this execution lane. Start an agent to work on the request."
        : "The Context tab contains the files and scope identified by Solumbe.";
  if (!run.task) panel.append(el("p", "activity-caption", caption));
  const useful = run.events
    .filter(
      (event) =>
        Boolean(run.task && describeStage(event, run.events)) ||
        event.status === "error" ||
        ["received", "context", "result"].includes(event.stage) ||
        (event.stage === "agent" && terminal.includes(event.data.phase)),
    )
    .slice(-8);
  const activity = el("details", "output-details recent-activity");
  activity.open = Boolean(activityWasOpen);
  activity.append(el("summary", null, "Recent activity"));
  for (const event of useful) {
    const row = el("div", "activity-row");
    const label =
      (run.task && describeStage(event, run.events)) ||
      (event.status === "error"
        ? (event.data.error ?? `${event.stage} failed`)
        : event.stage === "agent"
          ? `Agent ${event.data.phase === "done" ? "finished" : event.data.phase}`
          : phases[event.stage]);
    row.append(
      el("span", event.status === "error" ? "failed" : null, label),
      el("small", null, new Date(event.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })),
    );
    activity.append(row);
    const step = event.data.step;
    if (step?.label && (step.type === "command" || step.tool === "Bash")) activity.append(el("code", "command-detail", shown(step.label)));
  }
  if (useful.length) panel.append(activity);
  const displayedReport = run.agent?.result;
  const messages = (run.detail?.messages ?? []).filter(
    (message) => !(displayedReport && message.role === "assistant" && message.runId === run.id && message.body === displayedReport),
  );
  if (messages.length) {
    const conversation = el("details", "output-details task-conversation");
    conversation.open = Boolean(conversationWasOpen);
    conversation.append(el("summary", null, `Conversation · ${messages.length} message${messages.length === 1 ? "" : "s"}`));
    for (const message of messages) {
      const item = el("section", "conversation-message");
      item.append(el("h3", null, message.role === "user" ? "You" : message.role === "assistant" ? "Agent" : "Workspace"));
      if (message.role === "assistant") {
        const report = el("div", "report-markdown");
        report.append(
          renderAgentReport(
            message.body,
            run.detail.runs.find((entry) => entry.id === message.runId),
          ),
        );
        item.append(report);
      } else item.append(el("p", null, message.body));
      const images = run.detail.attachments?.filter((image) => image.messageId === message.id);
      if (images?.length) {
        const gallery = el("div", "instruction-images");
        for (const image of images) {
          gallery.append(savedAttachment(run.task.id, image));
        }
        item.append(gallery);
      }
      conversation.append(item);
    }
    panel.append(conversation);
  }

  byId("thread-scroll").scrollTop = scroll;
}

/** @type {{ taskId: string, base: string[], editor: ReturnType<typeof createCriteriaEditor>, node: HTMLElement, dirty: boolean }|null} */
let criteriaEditor = null;

/** True while the criteria in the Context tab are being edited: re-rendering would lose the edit. */
function editingCriteria() {
  return Boolean(criteriaEditor && criteriaEditor.taskId === selected && (criteriaEditor.dirty || criteriaEditor.node.contains(document.activeElement)));
}

function criteriaLockReason(task) {
  if (task.archivedAt) return "Restore this task to edit its criteria.";
  if (task.state === "running") return "Criteria can be edited when the active attempt finishes.";
  if (task.blockedReason?.startsWith("Decision needed: ")) return "Answer the pending decision before changing criteria.";
  return "";
}
function criteriaBlock(task) {
  const section = el("section", "context-block criteria-block");
  const locked = criteriaLockReason(task);
  if (locked) {
    section.append(el("h3", null, "Acceptance criteria"));
    if (task.criteria.length) {
      const list = el("ul");
      for (const item of task.criteria) list.append(el("li", null, item));
      section.append(list);
    } else section.append(el("p", "quiet", "No acceptance criteria."));
    section.append(el("p", "quiet", locked));
    criteriaEditor = null;
    return section;
  }
  const actions = el("div", "criteria-actions");
  const save = button(
    "Save criteria",
    async () => {
      save.disabled = true;
      try {
        const saved = await taskAction("", { criteria: editor.value() }, "PATCH", task);
        if (!saved) {
          save.disabled = false;
          return;
        }
        criteriaEditor = null;
        render();
        if (saved.task.id === selected && !saved.task.archivedAt) await taskAction("prepare", {}, "POST", saved.task);
      } catch {
        save.disabled = false;
      }
    },
    "primary",
  );
  const discard = button(
    "Discard",
    () => {
      criteriaEditor = null;
      render();
    },
    "subtle",
  );
  actions.append(save, discard);
  const editor = createCriteriaEditor({
    label: "Acceptance criteria",
    items: task.criteria,
    onChange: (items) => {
      if (!criteriaEditor) return;
      criteriaEditor.dirty = JSON.stringify(items) !== JSON.stringify(criteriaEditor.base);
      actions.hidden = !criteriaEditor.dirty;
    },
  });
  actions.hidden = true;
  section.append(editor.node, actions);
  criteriaEditor = { taskId: task.id, base: [...task.criteria], editor, node: section, dirty: false };
  return section;
}

function renderContext(run) {
  const panel = byId("panel-context");
  const evidenceOpen = panel.dataset.taskId === selected && panel.querySelector(".event-details")?.open;
  panel.dataset.taskId = selected;
  panel.replaceChildren();
  const request = el("section", "context-block");
  request.append(el("h3", null, "Request"), el("p", null, run.request));
  if (run.contextStale)
    request.append(el("p", "quiet", "The task instructions changed after this context was prepared. Prepare context again before starting an agent."));
  panel.append(request);
  if (run.task) {
    if (run.detail.attachments?.length) {
      const references = el("section", "context-block");
      references.append(el("h3", null, "Instruction files"));
      const list = el("div", "instruction-images");
      for (const file of run.detail.attachments) list.append(savedAttachment(run.task.id, file));
      references.append(list);
      panel.append(references);
    }
    panel.append(criteriaBlock(run.task));
    const prepared = [...run.detail.runs].reverse().find((item) => item.purpose === "context");
    if (prepared?.context.snapshot) {
      const evidence = el("details", "event-details");
      evidence.open = Boolean(evidenceOpen);
      evidence.append(el("summary", null, "Context evidence"), el("pre", null, JSON.stringify(prepared.context.snapshot, null, 2)));
      if (!run.task.archivedAt && run.task.state === "ready") {
        const refresh = button(pendingActions.get(selected) === "prepare" ? "Preparing context…" : "Refresh context", () => runTaskAction("prepare"));
        refresh.disabled = pendingActions.has(selected);
        evidence.append(refresh);
        if (health?.agents?.enabled && !run.detail.runs.some((item) => item.purpose === "execution"))
          evidence.append(button("Accept analysis", () => runTaskAction("accept-analysis")));
      }
      panel.append(evidence);
    }
  }
  const context = run.stages.get("context")?.data;
  const files = run.stages.get("execute")?.data?.output?.matches ?? context?.topFiles ?? context?.summary?.topFiles ?? [];
  const candidates = el("section", "context-block");
  candidates.append(el("h3", null, "Relevant files"));
  for (const file of files) {
    const path = typeof file === "string" ? file : file.path;
    if (path) candidates.append(button(path, () => openDoc({ kind: "file", root: root(run), path }), "file-row"));
  }
  if (!files.length) {
    const preparing = pendingActions.get(selected) === "prepare" || (run.task ? run.task.state === "running" && !run.agent : !run.done && !run.failed);
    const message = context ? "Solumbe did not rank relevant files for this request." : preparing ? "Preparing context…" : "No prepared context yet.";
    candidates.append(el("p", "quiet", message));
  }
  panel.append(candidates);
  if (run.pick) {
    const agent = el("section", "context-block");
    agent.append(el("h3", null, "Suggested agent"), el("p", null, `${run.pick.label ?? run.pick.agent} · ${run.pick.why ?? "Selected by Solumbe routing"}`));
    const status = agentStatus?.agents.find((item) => item.name === run.pick.agent);
    if (status?.installed) agent.append(el("p", "quiet", describeAccess(status.access)));
    if (status && !status.installed) agent.append(el("p", "agent-warning", `${status.label} is not installed. ${status.hint}`));
    else if (status?.signedIn === false && !status.sessionKey) agent.append(el("p", "agent-warning", `${status.label} is not signed in. ${status.hint}`));
    panel.append(agent);
  }
}

function coveredCriteria(run) {
  const rows = checkEvidence(run.detail).rows;
  const links = criterionLinks(run.detail, rows);
  return run.task.criteria.filter((criterion, index) => (requestsDraftPr(criterion) ? run.detail.draftCurrent : rows[links[index]]?.status === "Passed"))
    .length;
}

function renderCriterionReview(run, panel, rows, check) {
  const group = el("section", "criterion-review");
  const header = el("header");
  const criteria = run.task.criteria;
  const links = criterionLinks(run.detail, rows);
  const covered = coveredCriteria(run);
  header.append(
    el("h3", null, "Acceptance criteria"),
    el("span", "quiet", covered + " of " + criteria.length + (criteria.some(requestsDraftPr) ? " with current evidence" : " with a passing check")),
  );
  group.append(header);
  for (const [index, criterion] of criteria.entries()) {
    if (requestsDraftPr(criterion)) {
      const item = el("details");
      const title = el("summary");
      const badge = el(
        "span",
        "criterion-status",
        run.detail.draftCurrent ? "Published to PR #" + run.detail.draftPr.number : run.detail.draftError ? "Publication failed" : "Awaiting publication",
      );
      badge.dataset.status = run.detail.draftCurrent ? "published" : run.detail.draftError ? "Failed" : "pending";
      title.append(el("strong", null, criterion), badge);
      item.append(
        title,
        el(
          "p",
          "criterion-body",
          run.detail.draftError || run.detail.linkedPr?.url || "Solumbe opens a draft after the execution succeeds and publication checks pass.",
        ),
      );
      group.append(item);
      continue;
    }
    const linked = links[index];
    const row = rows[linked];
    const status = row?.status ?? "Needs verification";
    const item = el("details");
    item.dataset.criterion = String(index);
    const title = el("summary");
    const badge = el("span", "criterion-status", status === "Passed" ? "Check passed" : status);
    badge.dataset.status = status;
    const evidence = el("span", "criterion-check");
    if (row) evidence.append(el("code", null, row.command));
    evidence.append(badge);
    title.append(el("strong", null, criterion), evidence);
    item.append(title);
    const body = el("div", "criterion-body");
    if (row) {
      const result = check?.evidence?.results?.[linked];
      if (
        result &&
        check.run_id === run.detail.runs.at(-1)?.id &&
        JSON.stringify(result.command) === JSON.stringify(run.detail.runs.at(-1)?.input.context?.commands?.[linked])
      ) {
        body.append(
          el(
            "p",
            "quiet",
            [
              check.created_at && new Date(check.created_at).toLocaleString(),
              "Exit " + (result.exitCode ?? "unknown"),
              check.fingerprint && "Snapshot " + check.fingerprint.slice(0, 12),
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        );
        if (result.output) body.append(el("pre", null, shown(result.output)));
      }
    } else body.append(el("p", "quiet", "No project check linked to this criterion."));
    if (rows.length && run.task.state === "review" && !run.task.archivedAt) {
      const label = el("label", null, "Linked check ");
      const select = el("select");
      const empty = el("option", null, "Choose a check…");
      empty.value = "";
      select.append(empty);
      rows.forEach((r, n) => {
        const option = el("option", null, r.command);
        option.value = String(n);
        select.append(option);
      });
      select.value = linked == null ? "" : String(linked);
      select.onchange = () => {
        select.disabled = true;
        taskAction(
          "criterion-link",
          { runId: run.detail.runs.at(-1).id, criterion: index, commandIndex: select.value === "" ? null : Number(select.value) },
          "POST",
          run.task,
        )
          .catch(() => {
            select.value = linked == null ? "" : String(linked);
          })
          .finally(() => {
            select.disabled = false;
          });
      };
      label.append(select);
      body.append(label);
    }
    item.append(body);
    group.append(item);
  }
  panel.append(group);
}

function renderFailedCheck(check) {
  const section = byId("failed-check-detail");
  section.hidden = !check;
  if (section.dataset.checkId === (check?.id ?? "")) return;
  section.dataset.checkId = check?.id ?? "";
  section.replaceChildren();
  if (!check) return;
  section.append(el("h3", null, "Failed project check"));
  const results = check.evidence.results ?? [];
  for (const [index, result] of results.entries()) {
    if (result.passed !== false && !result.error) continue;
    const command = result.command ?? check.evidence.commands?.[index];
    const line = el("p");
    if (command) line.append(el("code", null, command.join(" ")), " · ");
    line.append(typeof result.exitCode === "number" ? "Exit code " + result.exitCode : "Exit code unavailable");
    section.append(line, el("pre", null, shown(failureMessage(result))));
  }
  if (section.childElementCount === 1) section.append(el("p", null, "No command result recorded."));
}

function showFailedCheck() {
  setTab("checks");
  byId("failed-check-detail").focus();
}

/** The failure, above the message box, with the next thing to do about it. */
function renderFailedCard(run) {
  const check = currentFailedCheck(run.detail);
  const card = byId("failed-card");
  card.hidden = !check || run.task.state !== "review" || Boolean(run.task.archivedAt) || pendingActions.get(run.task.id) === "validate";
  if (card.hidden) return;
  const results = check.evidence.results ?? [];
  const index = Math.max(
    0,
    results.findIndex((result) => result.passed === false || result.error),
  );
  const command = (results[index]?.command ?? check.evidence.commands?.[index] ?? []).join(" ");
  const text = shown(`${command || "The check"}: ${clip(failureMessage(results[index] ?? {}), 220)}`) ?? "";
  if (byId("failed-card-text").textContent !== text) byId("failed-card-text").textContent = text;
  byId("failed-card-ask").onclick = () => appendSuggestion(`Fix the failing check, then run it again: ${command}\n${text}`);
}
byId("failed-card-open").addEventListener("click", showFailedCheck);

let checksSignature = "";
function renderChecks(run) {
  const host = byId("checks-record");
  renderFailedCheck(run.task ? currentFailedCheck(run.detail) : null);
  if (!run.task) {
    checksSignature = "";
    host.replaceChildren(el("p", "doc-note", "Checks belong to a task. This is activity Solumbe observed, with no task."));
    return;
  }
  const { detail, task } = run;
  const check = detail.checks?.at(-1);
  const evidence = checkEvidence(detail);
  const latest = detail.runs.at(-1);
  const pending = pendingActions.get(task.id);
  const signature = JSON.stringify([
    task.id,
    task.version,
    run.id,
    latest?.status,
    check,
    evidence,
    detail.checkFreshness,
    document.documentElement.dataset.presentation,
    detail.gate,
    detail.gateCurrent,
    pending,
    detail.criterionLinks,
    detail.draftCurrent,
    detail.draftPr,
    detail.draftError,
    detail.steering,
    canMessage(),
  ]);
  if (signature === checksSignature) return;
  checksSignature = signature;
  const same = host.dataset.taskId === task.id;
  const expanded = new Set(same ? Array.from(host.querySelectorAll("details[open]"), (node) => node.dataset.criterion ?? "record") : []);
  host.dataset.taskId = task.id;
  host.replaceChildren();
  if (task.criteria.length) renderCriterionReview(run, host, evidence.rows, check);
  const results = el("section", "project-results");
  const status = !check
    ? "Not run"
    : detail.checkFreshness === "stale"
      ? "Stale evidence"
      : check.verdict === "passed" && !evidence.passed
        ? "Unverified snapshot"
        : check.verdict;
  results.dataset.status = status;
  results.append(el("h3", null, "Project checks · " + status));
  if (check) {
    const provenance = check.evidence?.provenance;
    results.append(
      el("p", "quiet", "Freshness: " + (detail.checkFreshness ?? "unknown")),
      el(
        "p",
        "quiet",
        provenance
          ? shown(
              `Source: ${provenance.source} · Attempt: ${provenance.attempt} · Worktree: ${provenance.worktree} · HEAD: ${provenance.head} · Snapshot: ${provenance.snapshot} · Started: ${provenance.startedAt} · Finished: ${provenance.endedAt ?? "pending"}`,
            )
          : "Unknown legacy provenance. Run project checks again to verify this work.",
      ),
      el("p", "quiet", "These results verify only the recorded commands. Database, browser and provider coverage require separate evidence."),
    );
  }
  for (const row of evidence.rows) {
    const line = el("p", "check-row");
    line.dataset.status = row.status;
    line.append(el("code", null, row.command), el("span", "criterion-status", row.status));
    // Point at this result: the message goes to the agent anchored to the check.
    if (canMessage()) {
      const comment = button("Comment", () => startMessage({ kind: "check", name: clip(row.command), result: clip(row.status, 100) }));
      comment.classList.add("subtle", "check-comment");
      comment.setAttribute("aria-label", `Message the agent about check ${row.command}`);
      line.append(comment);
    }
    const messages = marker("check", { name: clip(row.command) });
    if (messages) line.append(messages);
    results.append(line);
  }
  if (!evidence.rows.length) results.append(el("p", "quiet", "No project checks captured. Configure checks and prepare context again."));
  if (!task.archivedAt && task.state === "review" && evidence.passed) {
    const repeat = button(pending === "validate" ? "Running checks…" : "Run checks again", () => runTaskAction("validate"));
    repeat.disabled = pendingActions.has(task.id);
    results.append(repeat);
  }
  if (check) {
    const record = el("details", "event-details");
    record.append(el("summary", null, "Full check record"), el("pre", null, shown(JSON.stringify(check.evidence, null, 2))));
    results.append(record);
  }
  host.append(results);
  if (latest?.purpose === "execution" && latest.outcome?.worktree && !["queued", "running"].includes(latest.status)) {
    const gate = detail.gate;
    const section = el("section", "gate-results");
    section.append(el("h3", null, "Solumbe gate"));
    if (gate) {
      section.append(
        el("strong", null, (detail.gateCurrent ? "" : "Stale · ") + gate.verdict),
        el("p", "quiet", "Base " + gate.base + " · Evaluated tree " + gate.tree),
      );
      if (gate.verdict === "PASS") section.append(el("p", "quiet", "The evaluated change passed the local gate."));
      for (const item of gate.checks.filter((item) => item.status === "WARN" || item.status === "FAIL"))
        section.append(el("p", null, item.name + " · " + item.summary));
    }
    const control = button(pending === "gate" ? "Running Solumbe gate…" : "Run Solumbe gate", () => runTaskAction("gate"));
    control.disabled = pendingActions.has(task.id);
    section.append(control);
    host.append(section);
  }
  for (const node of host.querySelectorAll("details")) node.open = expanded.has(node.dataset.criterion ?? "record");
}

/** The one message box on screen: the live one while the agent runs, otherwise the task composer. */
const messageBox = () => steeringView.box() ?? byId("request");

function draftChangeQuestion(taskId, attemptNumber, path, row) {
  const input = messageBox();
  if (selected !== taskId || input.closest("[hidden]") || input.readOnly) return;
  wantsActivity();
  const added = row.type === "add";
  const location = path + ":" + (added ? row.newNo : row.oldNo);
  const reference = `Attempt ${attemptNumber}, ${location} (${added ? "added" : "removed"}):\n${added ? "+" : "-"}${row.text}`;
  const separator = input.value && !input.value.endsWith("\n\n") ? "\n\n" : "";
  const draft = input.value + separator + reference + "\n\n";
  if (draft.length > input.maxLength) {
    error("This line and your draft exceed the follow-up character limit.");
    return;
  }
  input.value = draft;
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

/** The changed file whose diff is open in the Changes tab. */
let openChange = "";
async function renderChanges(run, retry = false) {
  if (!run || (run.task && !taskDetail)) return;
  const selectedRoot = root(run);
  const panel = byId("panel-changes");
  const attempts = (run.detail?.runs ?? []).filter((item) => item.purpose === "execution");
  const attempt = attempts.find((item) => item.id === chosenAttempt) ?? attempts.at(-1);
  const scope = attempt ? (changeScope ?? (attempts.length > 1 ? "attempt" : "task")) : "task";
  const scopeKey = JSON.stringify([selected, selectedRoot, scope, scope === "attempt" && [attempt.id, attempt.status]]);
  if (changesRoot !== scopeKey) {
    changesRoot = scopeKey;
    changesCache = "";
    changesRequest = null;
    panel.replaceChildren();
  }
  if (changesRequest) return;
  const pending = attempt && ["queued", "running"].includes(attempt.status);
  const request =
    scope === "task"
      ? workspaceChanges(selectedRoot)
      : pending
        ? Promise.resolve({ files: [], pending: true })
        : savedAttempt?.id === attempt.id
          ? Promise.resolve(savedAttempt.answer)
          : api("/tasks/" + selected + "/attempt-diff", { run: attempt.id });

  changesRequest = request;
  const feedback = byId("changes-feedback");
  if (retry || !changesCache) {
    feedback.hidden = false;
    byId("changes-feedback-text").textContent = changesCache ? "Refreshing changes…" : "Loading changes…";
    byId("retry-changes").hidden = true;
  }
  try {
    const answer = await request;
    if (changesRequest !== request || tab !== "changes" || documentOpen) return;
    if (scope === "attempt" && !pending) savedAttempt = { id: attempt.id, answer };
    run = currentRun();
    feedback.hidden = true;
    const serialized = JSON.stringify([selectedRoot, run.id, answer, run.task?.archivedAt, canMessage()]);
    if (serialized === changesCache) return;
    changesCache = serialized;
    panel.replaceChildren();
    if (attempts.length) {
      const controls = el("div", "change-scopes");
      function choose(value, id) {
        changeScope = value;
        chosenAttempt = id;
        renderChanges(currentRun());
      }
      for (const [value, label] of [
        ["task", "All task changes"],
        ["attempt", "This attempt"],
      ]) {
        const control = button(label, () => choose(value, chosenAttempt));
        control.setAttribute("aria-pressed", String(value === scope));
        controls.append(control);
      }
      if (scope === "attempt") {
        const picker = el("select");
        picker.setAttribute("aria-label", "Review attempt");
        attempts.forEach((item, index) => picker.add(new window.Option("Attempt " + (index + 1), item.id)));
        picker.value = attempt.id;
        picker.onchange = () => choose("attempt", picker.value);
        controls.append(picker);
      }
      panel.append(controls);
    }
    const files = answer.files.filter((file) => !isEvidencePath(file.path));
    const pictures = answer.files.length - files.length;
    if (pictures) {
      const line = el("p", "changes-note", `${pictures} screenshot file${pictures === 1 ? "" : "s"} saved for this review. `);
      line.append(button("See Screens", () => setTab("screens", true), "link"));
      panel.append(line);
    }
    if (scope === "attempt") {
      if (!answer.files.length)
        panel.append(
          el(
            "p",
            "doc-note",
            answer.pending
              ? "Changes will appear when this attempt finishes."
              : answer.unavailable
                ? "No diff was recorded for this attempt."
                : "This attempt made no file changes.",
          ),
        );
      for (const [index, file] of files.entries()) {
        const detail = el("details", "attempt-file");
        const summary = el("summary", "file-row");
        summary.append(el("span", "file-status", file.status), el("span", "file-path", file.path));
        if (file.added !== null) summary.append(el("span", "file-count", `+${file.added} −${file.deleted}`));
        detail.append(summary);
        detail.ontoggle = () => {
          if (!detail.open || detail.children.length > 1) return;
          const ask = run.task.archivedAt ? null : (row) => draftChangeQuestion(run.task.id, attempts.indexOf(attempt) + 1, file.path, row);
          const diff = file.patch
            ? renderDiff(file.patch, file.path, ask)
            : el("p", "doc-note", file.added === null ? "Binary file changed." : "Patch preview unavailable.");
          if (file.patch) diff.setAttribute("aria-label", "Changes in this attempt");
          detail.append(diff);
        };
        panel.append(detail);
        detail.open = !index;
      }
      return;
    }
    if (selectedRoot === "repo") panel.append(el("h3", "changes-heading", "Changes in main checkout"));
    if (!files.length) {
      panel.append(
        el("p", "doc-note", run.task?.state === "running" ? "No changes yet. Edits appear here as the agent makes them." : "No changes against HEAD."),
      );
      return;
    }
    const list = el("div", "changed-files");
    const preview = el("div", "changed-file-diff");
    const open = (file) => {
      openChange = file.path;
      for (const row of list.children) row.setAttribute("aria-current", String(row.dataset.path === file.path));
      renderDoc({ kind: "diff", root: selectedRoot, path: file.path, status: file.status }, preview, docContext);
    };
    for (const file of files) {
      const row = button("", () => open(file), "file-row");
      row.dataset.path = file.path;
      row.append(el("span", "file-status", file.status), el("span", "file-path", file.path));
      if (typeof file.added === "number") row.append(el("span", "file-count", `+${file.added} −${file.deleted ?? 0}`));
      list.append(row);
    }
    panel.append(list, preview);
    open(files.find((file) => file.path === openChange) ?? files[0]);
  } catch (problem) {
    if (changesRequest !== request) return;
    feedback.hidden = false;
    byId("changes-feedback-text").textContent = (changesCache ? "Changes are stale. " : "Could not load changes. ") + problem.message;
    byId("retry-changes").hidden = false;
  } finally {
    if (changesRequest === request) changesRequest = null;
  }
}

byId("edit-answer").addEventListener("click", focusRequest);
byId("steering-later").addEventListener("click", () => {
  steeringView.writeLater(true);
  focusRequest();
});
byId("ask-live").addEventListener("click", () => {
  steeringView.writeLater(false);
  showPanel("composer");
  messageBox().focus();
});
const editView = createEditView();
const planView = createPlanView({ post });
const flowView = createFlowView({ open: (path) => openDoc({ kind: "file", root: root(), path }) });

/** The project checks with a result worth showing. */
const recordedChecks = (run) => checkEvidence(run.detail).rows.filter((row) => ["Passed", "Failed", "Unverified snapshot"].includes(row.status));

/** A task's run as five steps and its files. */
function updateFlow(run) {
  if (!run?.task || !run.detail?.runs) return flowView.update(null);
  const checks = checkEvidence(run.detail).rows;
  flowView.update({
    id: run.task.id,
    title: run.task.title,
    model: buildPhases(run, { checks: recordedChecks(run) }),
    facts: {
      phase: run.agent?.phase,
      error: run.agent?.error,
      taskState: run.task.state,
      blockedReason: run.task.blockedReason,
      waiting: waitingForDecision(run),
      planReady: planAwaitsGo(run),
      checks,
      changed: changedFiles.key === titleDiffKey ? changedFiles.paths : [],
      next: byId("review-overview").hidden ? "" : byId("review-next").textContent,
    },
  });
}
{
  const composerMode = byId("run-mode");
  composerMode.value = pref.get("run-mode") === "pair" ? "pair" : "agent";
  composerMode.onchange = () => pref.set("run-mode", composerMode.value);
}
setupReadingSwitches();
const screensView = createScreensView({
  ask: () =>
    appendSuggestion("Capture every screen this task changes, before and after, as asked in the task instructions. Say which ones you could not capture."),
});
const steeringView = createSteeringView({
  post,
  changed: () => render(),
  reveal: wantsActivity,
  saved(taskId, steering, steeringDelivery) {
    if (taskDetail?.task.id !== taskId) return;
    taskDetail = { ...taskDetail, steering, ...(steeringDelivery ? { steeringDelivery } : {}) };
    render();
  },
});
const stopSpeech = setupSpeech();
let speechSelection;
function render() {
  if (speechSelection !== selected || documentOpen) {
    stopSpeech();
    speechSelection = selected;
  }
  listRequests();
  const run = currentRun();
  if (run) runNotices(run);
  if (reportsOpen && root(run) !== reportRoot) selectReportRoot(root(run));
  renderWatchFailure(run);
  editView.update(run);
  planView.update(run, run?.task && run.detail?.runs ? recordedChecks(run) : []);
  const asking = Boolean(run?.task && waitingForDecision(run));
  steeringView.update(run?.task && taskDetail?.task.id === run.task.id ? taskDetail : null, asking);
  const composer = byId("ask");
  const welcome = byId("welcome");
  const showWelcome = !run && !restoringTask;
  // One message box: docked under the thread in a task, under the heading for a new one.
  const host = byId("composer-host");
  const place = run && !documentOpen && !(tasks.has(selected) && !taskDetail) ? byId("task-dock") : byId("main");
  if (host.parentElement !== place) {
    const active = host.contains(document.activeElement) ? document.activeElement : null;
    place.append(host);
    active?.focus({ preventScroll: true });
  }
  const wasWelcome = !welcome.hidden;
  const composerMoves = motion.matches && !composer.hidden && wasWelcome !== showWelcome;
  const from = composerMoves ? composer.getBoundingClientRect() : null;
  const saving = savingInstructions.get(selected);
  byId("send").disabled = Boolean(saving) || pendingActions.has(selected) || (tasks.has(selected) && !taskDetail);
  byId("attach-file").disabled = Boolean(saving);
  const input = byId("request");
  if (input.readOnly !== Boolean(saving)) input.readOnly = Boolean(saving);
  composer.setAttribute("aria-busy", String(Boolean(saving)));
  const awaitingDecision = run?.task?.blockedReason?.startsWith("Decision needed: ");
  const planReady = planAwaitsGo(run);
  const quick = byId("start-agent");
  const starter = composerAgent(run);
  quick.hidden = Boolean(run && (!run.task || ["running", "ready"].includes(run.task.state) || run.task.archivedAt)) || !health?.agents?.enabled || !starter;
  quick.textContent = (run?.task ? "Continue with " : "Start with ") + (shortAgent[starter] ?? "");
  byId("composer-agent").hidden = quick.hidden;
  if (!quick.hidden) fillAgents(byId("composer-agent"), starter);
  byId("run-mode").hidden = quick.hidden;
  byId("composer-model").hidden = quick.hidden || !fillModels(byId("composer-model"), starter);
  byId("send").hidden = Boolean(run?.task && !quick.hidden);
  quick.disabled = byId("send").disabled;
  byId("send").setAttribute("aria-keyshortcuts", quick.hidden ? "Meta+Enter Control+Enter" : "");
  byId("send-label").textContent = saving ?? (awaitingDecision ? "Save answer" : run?.task ? "Add instructions" : quick.hidden ? "Start task" : "Prepare only");
  composer.classList.toggle("follow-up", Boolean(run?.task));
  byId("send").classList.toggle("primary", !run?.task && quick.hidden);
  // One main action at a time: in a review that is the header's, so continuing is the quieter choice here.
  quick.classList.toggle("primary", run?.task?.state !== "review" && !planReady);
  byId("composer-caption").classList.toggle("linked-follow-up", Boolean(!quick.hidden && run?.detail?.linkedPr));
  byId("composer-caption").textContent = run?.task
    ? run.task.state === "running"
      ? "Saved for the next attempt"
      : planReady
        ? "Other instructions update the plan. Nothing is edited yet."
        : !quick.hidden && run.detail?.linkedPr
          ? "Updates PR #" + run.detail.linkedPr.number + " after checks"
          : "Instructions stay with this task"
    : "Solumbe will find the relevant files.";
  byId("request-search").hidden = tasks.size < 6;
  byId("task-filter").hidden = ![...tasks.values()].some((task) => task.archivedAt);
  const placeholder = planReady
    ? "Say what to change in the plan…"
    : awaitingDecision
      ? "Your decision for this task…"
      : run?.task
        ? "Add instructions to this task…"
        : "Describe what you want to work on…";
  if (input.placeholder !== placeholder) input.placeholder = placeholder;
  renderComposerFiles();
  composer.hidden = (!run && restoringTask) || Boolean(run?.task?.archivedAt) || asking || steeringView.showing();
  byId("ask-live").hidden = !steeringView.canWriteNow();
  byId("request-view").classList.toggle("preparing", run?.task?.state === "running" && !run.agent);
  welcome.hidden = !showWelcome;
  const loading = Boolean(detailRequest && !taskDetail && !detailError) || (!listingConfirmed && !listError && restoringTask);
  const feedback = byId("task-feedback");
  const problem = detailError || listError;
  const waitingForDetail = Boolean(run?.task && !taskDetail);
  const loadingTitle = byId("loading-task-title");
  loadingTitle.hidden = !waitingForDetail;
  loadingTitle.textContent = waitingForDetail ? run.task.title : "";
  feedback.classList.toggle("awaiting-detail", waitingForDetail);
  feedback.classList.toggle("refresh-failed", Boolean(problem) && !loading);
  byId("task-placeholder").hidden = !waitingForDetail || !loading;
  feedback.hidden = documentOpen || (!loading && !problem);
  byId("task-feedback-text").textContent = loading
    ? "Loading task…"
    : problem
      ? (detailError ? (taskDetail ? "Task data is stale. " : "Could not load task. ") : listingConfirmed ? "Task list is stale. " : "Could not load tasks. ") +
        problem
      : "";
  byId("retry-task").hidden = loading || !problem;
  byId("retry-task").disabled = Boolean(detailError && detailRequest);
  byId("request-view").hidden = !run || documentOpen || (tasks.has(selected) && !taskDetail);
  byId("document-view").hidden = !documentOpen;
  if (run && (!run.task || taskDetail)) {
    selectStageTab(run);
    renderEvidence(run);
    renderHeader(run);
    if (run.task) renderFailedCard(run);
    else byId("failed-card").hidden = true;
    const question = run.task?.state === "blocked" && run.task.blockedReason?.match(/^Decision needed: (.+)/)?.[1];
    byId("edit-question").hidden = !question;
    byId("edit-question-text").textContent = question || "";
    byId("edit-question-title").textContent = planReady ? "Plan ready" : "Decision needed";
    byId("plan-go").hidden = byId("plan-see").hidden = !planReady;
    byId("plan-go").disabled = pendingActions.has(selected) || Boolean(saving) || storage?.healthy === false;
    byId("edit-answer").textContent = planReady ? "Change the plan" : "Write your answer";
    renderProgress(run);
    const viewing = inlineDoc ? "doc" : tab;
    for (const id of ["changes-status", "changes-tools"]) byId(id).hidden = viewing !== "changes";
    byId("evidence-pane").dataset.tab = viewing;
    for (const name of ["screens", "changes", "checks", "context"]) byId(`panel-${name}`).hidden = name !== viewing;
    byId("inline-doc").hidden = !inlineDoc;
    if (!documentOpen) {
      renderActivity(run);
      updateFlow(run);
      if (viewing === "context" && !editingCriteria()) renderContext(run);
      if (viewing === "checks") renderChecks(run);
      if (viewing === "changes") renderChanges(run);
    }
  }
  if (from && !composer.hidden) {
    for (const animation of composer.getAnimations()) {
      if (animation.id === "composer-move") animation.cancel();
    }
    const to = composer.getBoundingClientRect();
    composer.animate(
      [
        { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)`, opacity: 0.65 },
        { transform: "none", opacity: 1 },
      ],
      { id: "composer-move", duration: 290, easing: "cubic-bezier(0.2, 0.75, 0.25, 1)" },
    );
  }
}

const tabNames = { activity: "Activity", screens: "Screens", changes: "Changes", checks: "Checks", context: "Context" };
const docContext = { open: openDoc, rootLabel: (id) => (id === "repo" ? "Main checkout" : "Agent worktree") };

/**
 * Open a file, diff or image. Inside a task it takes the place of the current
 * tab's panel, so the task header, tabs and composer stay put; with no task on
 * screen it takes the whole work area.
 */
function openDoc(doc) {
  showPanel("evidence");
  if (inlineDoc || (currentRun() && !documentOpen && !byId("request-view").hidden)) {
    const first = !inlineDoc;
    if (first) inlineDoc = { tab, scroll: byId("evidence-pane").scrollTop };
    for (const node of byId("evidence-pane").children) if (node.id !== "live-edit" && node.id !== "edit-stage") node.hidden = node.id !== "inline-doc";
    byId("evidence-pane").dataset.tab = "doc";
    if (tab === "activity") byId("task-split").dataset.tab = "doc";
    byId("evidence-pane").scrollTop = 0;
    byId("inline-doc-back").textContent = `← Back to ${tabNames[inlineDoc.tab] ?? "task"}`;
    renderDoc(doc, byId("inline-doc-content"), docContext);
    if (first) byId("inline-doc-back").focus({ preventScroll: true });
    return;
  }
  documentOpen = true;
  byId("welcome").hidden = true;
  byId("request-view").hidden = true;
  byId("document-view").hidden = false;
  renderDoc(doc, byId("document-content"), docContext);
  if (compactLayout.matches) setSidebar(false);
}

function applyEvent(event) {
  if (event.source === "task") {
    // Task events reach this stream after the store has committed them.
    if (taskDetail?.runs.at(-1)?.id === event.id) void refreshTasks();
    return;
  }
  let run = runs.get(event.id);
  if (!run) {
    run = { id: event.id, request: "Earlier request", stages: new Map(), events: [], agent: null, done: false, failed: false };
    runs.set(event.id, run);
  }
  run.events.push(event);
  if (run.events.length > 500) run.events.shift();
  run.latest = event;
  if (event.stage === "received") run.request = event.data.request ?? run.request;
  if (event.stage === "route") run.pick = event.data.agent;
  if (event.stage === "agent") {
    run.agent = { ...run.agent, ...event.data, phase: event.data.phase === "step" ? "running" : event.data.phase };
  } else {
    run.stages.set(event.stage, event);
  }
  if (event.stage === "result") run.done = true;
  if (event.status === "error") run.failed = true;
  listRequests();
  if (selected === event.id) render();
  else if (!selected && new URLSearchParams(window.location.search).get("run") === event.id) void pick(event.id);
}

function openDialog(id) {
  const dialog = byId(id);
  if (!dialog.open) dialog.showModal();
}

function details() {
  const run = currentRun();
  const panel = byId("details-content");
  panel.replaceChildren();
  if (!run) panel.append(el("p", "doc-note", "Select a request to inspect its recorded events."));
  for (const event of run?.events ?? []) {
    const item = el("details", "event-details");
    const latency = typeof event.latencyMs === "number" ? `${Math.round(event.latencyMs)} ms` : "duration not measured";
    item.append(el("summary", null, `${event.stage} · ${event.kind} · ${event.status} · ${latency}`), el("pre", null, JSON.stringify(event, null, 2)));
    panel.append(item);
  }
  openDialog("details");
}

function newRequest() {
  overview.open = false;
  selectTask(null);
  restoringTask = false;
  pref.set("workspace-task", "");
  documentOpen = false;
  inlineDoc = null;
  error(saveErrors.get(null) ?? "");
  render();
  if (compactLayout.matches) setSidebar(false);
  focusRequest();
}

function commands() {
  const query = byId("command-search").value.trim().toLowerCase();
  const panel = byId("command-results");
  panel.replaceChildren();
  const choices = [
    ["New task", newRequest],
    ["Open file", openFiles],
    ["Code map", () => byId("map-open").click()],
    ["Settings", () => openPage("settings")],
    ["Help", () => window.open("/help", "_blank", "noopener")],
    ["Repository reports", () => openPage("reports")],
    ["Details", details],
    ...[...tasks.values()].map((task) => [task.title, () => pick(task.id)]),
    ...[...runs.values()].reverse().map((run) => [run.request, () => pick(run.id)]),
  ];
  for (const [label, action] of choices.filter(([label]) => label.toLowerCase().includes(query)).slice(0, 30)) {
    panel.append(
      button(label, () => {
        byId("search").close();
        action();
      }),
    );
  }
  if (!panel.children.length) panel.append(el("p", "doc-note", "No matching requests or commands."));
}

function drawFiles() {
  const query = byId("file-search").value.trim().toLowerCase();
  const panel = byId("file-results");
  panel.replaceChildren();
  for (const file of files.filter((file) => file.path.toLowerCase().includes(query)).slice(0, 100)) {
    panel.append(
      button(file.path, () => {
        byId("files").close();
        openDoc({ kind: "file", root: root(), path: file.path });
      }),
    );
  }
  if (!panel.children.length) panel.append(el("p", "doc-note", "No matching files."));
}

async function openFiles() {
  openDialog("files");
  byId("file-results").replaceChildren(el("p", "doc-note", "Loading files…"));
  try {
    const answer = await api("/workspace/tree", { root: root() });
    files = answer.files.map((path) => ({ path }));
    drawFiles();
  } catch (problem) {
    byId("file-results").replaceChildren(el("p", "failed", problem.message));
  }
}

function savedAttachment(taskId, file) {
  const figure = el("div", "instruction-image");
  const url = "/tasks/" + taskId + "/files/" + file.id;
  const link = el("a", null, fileLabel(file.name, file.bytes));
  link.href = url;
  link.download = file.name;
  if (file.type.startsWith("image/")) {
    const preview = el("img");
    preview.src = url;
    preview.alt = file.name;
    preview.loading = "lazy";
    figure.append(preview);
  }
  figure.append(link, el("small", null, file.note || "Local image preview"));
  return figure;
}
function fileLabel(name, size) {
  return name + " · " + (name.split(".").at(-1) ?? "").toUpperCase() + " · " + size.toLocaleString() + " bytes";
}
function renderComposerFiles() {
  const previews = byId("composer-files");
  const images = draftFiles.get(selected) ?? [];
  previews.replaceChildren();
  const savedFiles = byId("start-agent").hidden ? [] : (currentRun()?.detail?.attachments ?? []);
  const starter = composerAgent(currentRun());
  previews.hidden = !images.length && !savedFiles.length;
  for (const file of savedFiles) {
    const mode = handoffMode(file, starter);
    previews.append(
      el(
        "small",
        null,
        file.name + " · " + shortAgent[starter] + " · " + (mode === "original" ? "original image" : mode === "text" ? "extracted text" : "skipped"),
      ),
    );
  }
  for (const image of images) {
    const figure = el("div", "instruction-image");
    const preview = el("img");
    if (fileFormat(image.file.name)?.reader === "image") preview.src = image.url;
    preview.alt = image.file.name;
    const remove = button(
      "Remove",
      () => {
        URL.revokeObjectURL(image.url);
        images.splice(images.indexOf(image), 1);
        if (!images.length) draftFiles.delete(selected);
        renderComposerFiles();
      },
      "subtle",
    );
    remove.setAttribute("aria-label", `Remove ${image.file.name}`);
    remove.disabled = savingInstructions.has(selected);
    if (fileFormat(image.file.name)?.reader === "image") figure.append(preview);
    figure.append(el("span", null, fileLabel(image.file.name, image.file.size)), remove);
    if (!byId("start-agent").hidden) {
      const format = fileFormat(image.file.name);
      const sharing = format?.reader === "image" ? (format.native?.includes(starter) ? "original image" : "skipped") : "text if readable";
      figure.append(el("small", null, shortAgent[starter] + " · " + sharing));
    }
    previews.append(figure);
  }
}

function attachFiles(files) {
  if (savingInstructions.has(selected) || byId("ask").hidden) return;
  const images = draftFiles.get(selected) ?? [];
  const used = currentRun()?.detail?.attachments?.length ?? 0;
  if (files.length + images.length + used > fileLimit) return error("Attach up to four files per task.");
  for (const file of files) {
    if (!fileFormat(file.name)) return error("Unsupported file: " + file.name);
    if (!file.size || file.size > byteLimit) return error(file.name + " must contain 1 byte to 2 MiB.");
  }
  for (const file of files) images.push({ file, url: URL.createObjectURL(file) });
  if (images.length) draftFiles.set(selected, images);
  error("");
  renderComposerFiles();
}

async function readFile(file) {
  const format = fileFormat(file.name);
  if (format.reader === "text" || format.reader === "json") {
    try {
      const text = decodeReferenceText(new Uint8Array(await file.arrayBuffer()));
      if (format.reader === "json") JSON.parse(text);
    } catch (problem) {
      throw Error(file.name + ": " + problem.message);
    }
  }
  return new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.addEventListener("error", () => reject(new Error(`Could not read ${file.name}.`)));
    reader.addEventListener("load", () => resolve({ name: file.name, type: format.type, data: String(reader.result).split(",")[1] }));
    reader.readAsDataURL(file);
  });
}

byId("attach-file").addEventListener("click", () => byId("file-input").click());
byId("file-input").addEventListener("change", (event) => {
  attachFiles([...event.target.files]);
  event.target.value = "";
});
const composer = byId("ask");
document.addEventListener("dragover", (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  composer.classList.toggle("image-drop-target", composer.contains(event.target) && !composer.hidden && !savingInstructions.has(selected));
});
document.addEventListener("dragleave", (event) => {
  if (!composer.contains(event.relatedTarget)) composer.classList.remove("image-drop-target");
});
document.addEventListener("drop", (event) => {
  if (!event.dataTransfer?.files.length) return;
  event.preventDefault();
  composer.classList.remove("image-drop-target");
  if (composer.contains(event.target)) attachFiles([...event.dataTransfer.files]);
});

const plan = createComposerPlan({
  host: byId("composer-plan"),
  async fetchSuggestions(request, signal) {
    const response = await fetch("/tasks/suggest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request }),
      signal,
    });
    const result = await response.json();
    if (!response.ok || result.ok === false) throw new Error(result.error ?? `Request failed (${response.status})`);
    return result.suggestions;
  },
});
byId("request").addEventListener("input", () => {
  if (!currentRun()?.task) plan.update(byId("request").value);
});
byId("ask").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = byId("request");
  const text = input.value.trim();
  if (!text || byId("send").disabled) return;
  const startAgent = event.submitter === byId("start-agent") ? composerAgent(currentRun()) : null;
  const taskKey = selected;
  const images = draftFiles.get(taskKey) ?? [];
  const current = currentRun();
  const existingTask = current?.task;
  const decisionRunId = existingTask?.blockedReason?.startsWith("Decision needed: ") ? current.detail.runs.at(-1)?.id : undefined;
  const savingLabel = existingTask ? "Saving instructions…" : "Preparing context…";
  saveErrors.delete(taskKey);
  savingInstructions.set(taskKey, images.length ? "Attaching files…" : savingLabel);
  error("");
  render();
  try {
    const attachments = await Promise.all(images.map(({ file }) => readFile(file)));
    let saved;
    if (existingTask) {
      saved = await taskAction(
        "messages",
        { body: text, attachments, decisionRunId, ...(startAgent && { startAgent, mode: byId("run-mode").value, model: chosenModel(startAgent) }) },
        "POST",
        existingTask,
      );
      if (!saved) return;
    } else {
      const { criteria, notes, open } = plan.collect();
      const request = [
        text,
        notes.length ? `Notes:\n${notes.map((note) => `- ${note}`).join("\n")}` : "",
        open.length ? `Left open by the author:\n${open.map((question) => `- ${question}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      saved = await post("/tasks", {
        request,
        criteria,
        attachments,
        prepare: true,
        ...(startAgent && { startAgent, mode: byId("run-mode").value, model: chosenModel(startAgent) }),
        mutationId: window.crypto.randomUUID(),
      });
      tasks.set(saved.task.id, saved.task);
      plan.reset();
    }
    draftText.delete(taskKey);
    if (selected === taskKey) input.value = "";
    for (const image of images) URL.revokeObjectURL(image.url);
    draftFiles.delete(taskKey);
    if (!existingTask) {
      if (selected !== taskKey) return;
      await pick(saved.task.id);
      if (selected === saved.task.id && saved.preparationError) error(saved.preparationError);
    } else if (saved.preparationError) {
      if (selected === taskKey) error(saved.preparationError);
    } else if (!startAgent && saved.task.state === "draft") {
      savingInstructions.set(taskKey, "Preparing context…");
      await taskAction("prepare", {}, "POST", saved.task);
    }
  } catch (problem) {
    saveErrors.set(taskKey, problem.message);
    if (selected === taskKey) error(problem.message);
  } finally {
    savingInstructions.delete(taskKey);
    render();
  }
});
byId("retry-changes").onclick = () => renderChanges(currentRun(), true);
byId("retry-task").onclick = () => (detailError ? pick(selected) : refreshTasks(true));
byId("request-search").addEventListener("input", listRequests);
byId("task-filter").addEventListener("change", listRequests);
byId("sidebar-toggle").addEventListener("click", () => setSidebar(!sidebarOpen));
byId("sidebar-scrim").addEventListener("click", closeSidebar);
byId("new-request").addEventListener("click", newRequest);
byId("details-open").addEventListener("click", details);
const keyForm = byId("analysis-key-form"),
  keyInput = byId("analysis-key"),
  keyStatus = byId("analysis-key-status"),
  removeKey = byId("remove-analysis-key");
let keyRequest = 0;
async function updateKey(action) {
  const request = ++keyRequest;
  const route = "/settings/analysis-key?provider=" + encodeURIComponent(byId("key-provider").value);
  try {
    const result =
      action === "status"
        ? await api(route)
        : await post(route, action === "save" ? { key: keyInput.value.trim() } : {}, action === "save" ? "POST" : "DELETE");
    if (request !== keyRequest) return;
    if (action !== "status") {
      keyInput.value = "";
      void refreshAgentStatus();
    }
    removeKey.hidden = result.source !== "session";
    keyStatus.textContent = {
      session: "Session key configured.",
      host: "Using the host’s configured key.",
      cli: "Using the agent CLI’s configured authentication.",
      none: "No analysis key configured.",
    }[result.source];
  } catch (problem) {
    if (request === keyRequest) keyStatus.textContent = problem.message;
  }
}
byId("key-provider").addEventListener("change", () => {
  keyInput.value = "";
  removeKey.hidden = true;
  keyStatus.textContent = "";
  void updateKey("status");
});
keyForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void updateKey("save");
});
removeKey.addEventListener("click", () => void updateKey("remove"));
/** What a launched agent may do, in one sentence, from the command line the server builds. */
function describeAccess(access) {
  if (!access) return "";
  if (access.approvalPolicy)
    return (
      `Configured: ${access.sandbox}. Approval policy: ${access.approvalPolicy}; interactive approval is unavailable. ` +
      "Command execution, network and loopback access (including databases and browsers), and git metadata writes are unverified and may be blocked. " +
      "If blocked, run the reported command in an authorized environment and return the result."
    );
  if (access.sandbox) return `Runs in its own git worktree. Can edit files and run commands there, inside ${access.sandbox}.`;
  const commands = access.commands?.length ? ` The only commands it may run are ${access.commands.join(", ")}.` : " It may not run commands.";
  return `Runs in its own git worktree. ${access.edits ? "Can edit files there without asking." : "Cannot edit files."}${commands}`;
}

/** One line on whether an agent can be launched. Unknown stays unknown. */
function agentState(agent) {
  if (!agent.installed) return { text: "Not installed", tone: "bad" };
  const version = agent.version ? ` · ${agent.version}` : "";
  if (agent.sessionKey) return { text: `Ready · session API key${version}`, tone: "ok" };
  if (agent.signedIn === true) return { text: `Ready${agent.method ? ` · signed in with ${agent.method}` : ""}${version}`, tone: "ok" };
  if (agent.signedIn === false) return { text: `Not signed in${version}`, tone: "bad" };
  return { text: `Installed · sign-in not checked${version}`, tone: "unknown" };
}

function checkedAgo(at) {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return "Checked just now";
  if (minutes < 60) return `Checked ${minutes} min ago`;
  return `Checked at ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function renderAgentStatus(error) {
  const list = byId("agents-list");
  list.replaceChildren();
  byId("agents-refresh").disabled = checkingAgents;
  byId("agents-refresh").textContent = checkingAgents ? "Checking…" : "Check again";
  if (error) {
    byId("agents-summary").textContent = `Could not check agents: ${error}`;
    return;
  }
  if (!agentStatus) {
    byId("agents-summary").textContent = "Checking agents…";
    return;
  }
  const ready = agentStatus.agents.filter((agent) => agent.ready).length;
  byId("agents-summary").textContent =
    `${ready} of ${agentStatus.agents.length} agents ready.` +
    (agentStatus.launching ? "" : " Launching agents is off for this server: start the canvas with --agents to turn it on.");
  for (const agent of agentStatus.agents) {
    const state = agentState(agent);
    const row = el("li", "agent-status");
    const head = el("div", "agent-status-head");
    head.append(el("strong", null, agent.label), el("span", `agent-state ${state.tone}`, state.text));
    row.append(head);
    if (agent.hint) row.append(el("small", null, agent.hint));
    if (agent.error) row.append(el("small", "agent-error", `The check failed: ${agent.error}`));
    if (agent.installed) row.append(el("small", null, describeAccess(agent.access)));
    list.append(row);
  }
  byId("agents-checked").textContent = checkedAgo(agentStatus.checkedAt);
}

async function refreshAgentStatus(refresh = false) {
  if (checkingAgents) return;
  checkingAgents = true;
  renderAgentStatus();
  let error = null;
  try {
    agentStatus = await api("/agents/status", { refresh: refresh ? "1" : null });
  } catch (failure) {
    error = String(failure.message ?? failure);
  }
  checkingAgents = false;
  renderAgentStatus(error);
  if (currentRun() && tab === "context" && !documentOpen) render();
}
byId("agents-refresh").addEventListener("click", () => refreshAgentStatus(true));

let afterPageReturn;
function syncPage() {
  const settings = byId("settings");
  const showSettings = window.location.hash === "#settings";
  const showReports = window.location.hash === "#reports";
  if (showSettings === !settings.hidden && showReports === reportsOpen) return;
  const fromReports = reportsOpen;
  if (!settings.hidden && !showSettings) {
    ++keyRequest;
    keyInput.value = "";
  }
  reportsOpen = showReports;
  settings.hidden = !showSettings;
  byId("repo-checks").hidden = !showReports;
  byId("checks-open").setAttribute("aria-expanded", String(showReports));
  for (const node of document.querySelectorAll(".app-header, .skip-workspace, #frame, .status-strip")) node.hidden = showSettings || showReports;
  if (showSettings) {
    settings.scrollTop = 0;
    byId("settings-title").focus();
    void updateKey("status");
    void refreshHealth();
    void refreshAgentStatus();
  } else if (showReports) {
    byId("repo-checks").scrollTop = 0;
    byId("checks-title").focus();
    selectReportRoot(root());
  } else {
    if (fromReports && reportRoot !== "repo") selectReportRoot("repo");
    byId(fromReports ? "checks-open" : "settings-open").focus();
    afterPageReturn?.();
    afterPageReturn = null;
  }
}
function openPage(name) {
  window.history.pushState({ workspacePage: true }, "", "#" + name);
  syncPage();
}
function leavePage() {
  if (window.history.state?.workspacePage) window.history.back();
  else {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    syncPage();
  }
}
window.addEventListener("hashchange", syncPage);
byId("settings-back").addEventListener("click", leavePage);
byId("settings-open").addEventListener("click", () => openPage("settings"));
byId("file-open").addEventListener("click", openFiles);
byId("document-back").addEventListener("click", () => {
  documentOpen = false;
  render();
});
function closeInlineDoc() {
  if (!inlineDoc) return;
  const { tab: from, scroll } = inlineDoc;
  inlineDoc = null;
  // Opening a file replaced what the diff viewer was drawing, so the changes are drawn again.
  changesCache = "";
  render();
  byId("evidence-pane").scrollTop = scroll;
  byId(`tab-${from}`)?.focus({ preventScroll: true });
}
byId("inline-doc-back").addEventListener("click", closeInlineDoc);
byId("search-open").addEventListener("click", () => {
  commands();
  openDialog("search");
});
byId("command-search").addEventListener("input", commands);
byId("file-search").addEventListener("input", drawFiles);
for (const node of document.querySelectorAll("[data-close]")) node.addEventListener("click", () => byId(node.dataset.close).close());
for (const node of document.querySelectorAll("#tabs [data-tab]")) node.addEventListener("click", () => setTab(node.dataset.tab));
byId("tabs").addEventListener("keydown", (event) => {
  const names = tabOrder();
  const index = names.indexOf(tab);
  const count = names.length;
  const next =
    event.key === "ArrowRight"
      ? (index + 1) % count
      : event.key === "ArrowLeft"
        ? (index + count - 1) % count
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? count - 1
            : null;
  if (next === null) return;
  event.preventDefault();
  setTab(names[next], true);
});
const editorTheme = byId("editor-theme");
function setEditorTheme(value) {
  editorTheme.value = [...editorTheme.options].some((option) => option.value === value) ? value : "auto";
  document.documentElement.dataset.editorTheme = editorTheme.value;
}
setEditorTheme(pref.get("editor-theme"));
editorTheme.onchange = () => {
  setEditorTheme(editorTheme.value);
  pref.set("editor-theme", editorTheme.value);
};
window.addEventListener("storage", (event) => {
  if (event.key === "canvas:editor-theme" || event.key === null) setEditorTheme(pref.get("editor-theme"));
});
// Presentation mode: the server already masks the normal patterns; this hides more, for screen sharing.
const presentation = byId("presentation-mode");
presentation.checked = pref.get("presentation") === "on";
setPresentation(presentation.checked);
presentation.addEventListener("change", () => {
  pref.set("presentation", presentation.checked ? "on" : "off");
  setPresentation(presentation.checked);
  render();
});
window.addEventListener("storage", (event) => {
  if (event.key === "canvas:presentation" || event.key === null) {
    presentation.checked = pref.get("presentation") === "on";
    setPresentation(presentation.checked);
    render();
  }
});
const appearance = byId("appearance");
appearance.value = document.documentElement.dataset.appearance;
appearance.addEventListener("change", async () => {
  pref.set("appearance", appearance.value);
  window.dispatchEvent(new window.CustomEvent("canvas:appearance", { detail: appearance.value }));
  try {
    await post("/settings", { values: { appearance: appearance.value } });
    byId("settings-error").textContent = "";
  } catch (problem) {
    byId("settings-error").textContent = `Appearance changed for this window but could not be saved: ${problem.message}`;
  }
});
byId("online-analysis").addEventListener("change", async (event) => {
  const input = event.target;
  try {
    await post("/settings", { values: { online: input.checked } });
    await refreshHealth();
    byId("settings-error").textContent = "";
  } catch (problem) {
    input.checked = !input.checked;
    byId("settings-error").textContent = problem.message;
  }
});
let settingsSession = null;
const taskSettings = byId("task-settings");
const titleInput = byId("task-title-input");
const saveSettings = byId("task-settings-form").querySelector("button[type=submit]");
const archiveTask = byId("task-archive");

function openTaskSettings() {
  const task = currentRun()?.task;
  if (!task) return;
  const editor = createCriteriaEditor({ label: "Acceptance criteria", items: task.criteria });
  const container = byId("task-settings-criteria");
  const reason = criteriaLockReason(task);
  const fields = el("fieldset");
  fields.disabled = Boolean(reason);
  fields.className = "settings-criteria-fields";
  fields.append(editor.node);
  container.replaceChildren(fields);
  if (reason) container.append(el("p", "quiet", reason));
  settingsSession = { id: task.id, original: task, editor, fields };
  titleInput.value = task.title;
  titleInput.readOnly = saveSettings.disabled = archiveTask.disabled = false;
  archiveTask.textContent = task.archivedAt ? "Restore task" : "Archive task";
  byId("task-settings-error").textContent = "";
  openDialog("task-settings");
  titleInput.focus();
  titleInput.select();
}
byId("title-diff").addEventListener("click", () => setTab("changes", true));
byId("rename-task").addEventListener("click", openTaskSettings);
byId("task-archive-open").addEventListener("click", () => {
  const task = currentRun()?.task;
  if (task) taskAction("", { archived: !task.archivedAt }, "PATCH", task).catch(() => {});
});
byId("task-end-open").addEventListener("click", () => openRowActions(selected));
byId("task-usage-open").addEventListener("click", () => {
  usagePanel.open = true;
  wantsActivity();
  usagePanel.scrollIntoView({ block: "start" });
  usagePanel.querySelector("summary").focus();
});
byId("task-options-open").addEventListener("click", openTaskSettings);
async function updateTaskSettings(values) {
  const session = settingsSession;
  const task = currentRun()?.task;
  if (!taskSettings.open || !session || task?.id !== session.id || saveSettings.disabled) return;
  const message = byId("task-settings-error");
  if (pendingActions.has(task.id)) {
    message.textContent = "Another task action is in progress. Try again when it finishes.";
    return;
  }
  if (values.criteria && (criteriaLockReason(task) || JSON.stringify(task.criteria) !== JSON.stringify(session.original.criteria))) {
    message.textContent = criteriaLockReason(task) || "The criteria changed while you were editing. Reopen Task settings to see the latest version.";
    return;
  }
  message.textContent = "";
  session.fields.disabled = true;
  titleInput.readOnly = saveSettings.disabled = archiveTask.disabled = true;
  try {
    const saved = await taskAction("", values, "PATCH", task);
    if (settingsSession === session && taskSettings.open) taskSettings.close();
    if (values.criteria && saved?.task.id === selected) await taskAction("prepare", {}, "POST", saved.task);
  } catch (problem) {
    if (settingsSession === session && taskSettings.open) message.textContent = problem.message;
  } finally {
    if (settingsSession === session) {
      titleInput.readOnly = saveSettings.disabled = archiveTask.disabled = false;
      session.fields.disabled = Boolean(criteriaLockReason(currentRun()?.task ?? task));
    }
  }
}
byId("task-settings-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const { original, editor } = settingsSession;
  const values = {};
  if (titleInput.value !== original.title) values.title = titleInput.value;
  const criteria = editor.value();
  if (JSON.stringify(criteria) !== JSON.stringify(original.criteria)) values.criteria = criteria;
  if (Object.keys(values).length) void updateTaskSettings(values);
  else if (!saveSettings.disabled) taskSettings.close();
});
archiveTask.addEventListener("click", () => {
  void updateTaskSettings({ archived: !currentRun()?.task?.archivedAt });
});
byId("storage-export").addEventListener("click", async () => {
  try {
    const result = await post("/storage", { action: "export" });
    byId("settings-error").textContent = `Export saved to ${result.file}`;
  } catch (problem) {
    byId("settings-error").textContent = problem.message;
  }
});
byId("storage-backup").addEventListener("click", async () => {
  try {
    const result = await post("/storage", { action: "backup" });
    byId("storage-status").textContent = `Backup saved: ${result.name}`;
  } catch (problem) {
    byId("settings-error").textContent = problem.message;
  }
});
document.addEventListener("keydown", (event) => {
  if (!byId("settings").hidden || reportsOpen) {
    if (event.key === "Escape") leavePage();
    return;
  }
  if (event.key === "Escape" && compactLayout.matches && sidebarOpen && !document.querySelector("dialog[open]")) {
    closeSidebar();
    return;
  }
  if (event.key === "Escape" && inlineDoc && !document.querySelector("dialog[open]") && !event.target.closest?.("input, textarea, select, [contenteditable]")) {
    event.preventDefault();
    closeInlineDoc();
    return;
  }
  const modifier = event.metaKey || event.ctrlKey;
  if (!modifier || event.altKey || document.querySelector("dialog[open]")) return;
  if (event.key === "Enter" && byId("ask").contains(event.target) && !event.isComposing && !event.shiftKey) {
    event.preventDefault();
    byId("ask").requestSubmit(byId("start-agent").hidden ? byId("send") : byId("start-agent"));
  }
  if (event.key.toLowerCase() === "k") {
    event.preventDefault();
    commands();
    openDialog("search");
  }
  if (event.key.toLowerCase() === "b" && !event.shiftKey) {
    event.preventDefault();
    byId("sidebar-toggle").click();
  }
});
if (!navigator.platform.startsWith("Mac")) {
  byId("search-open").querySelector("kbd").textContent = "Ctrl K";
  byId("submit-shortcut").textContent = "Ctrl ↵";
}
wideLayout.addEventListener("change", () => render());
compactLayout.addEventListener("change", () => setSidebar(!compactLayout.matches && pref.get("workspace-sidebar") !== "closed"));

let watcherState;
let watcherRevision = 0;
function renderWatchFailure(run) {
  const failure = watcherState?.root === root(run) && !documentOpen && (!selected || run) ? watcherState.failure : null;
  byId("watch-failure").hidden = !failure;
  if (!failure) return;
  const title = "Failing tests · " + failure.tests.join(" · ");
  if (byId("watch-failure-title").textContent !== title) byId("watch-failure-title").textContent = title;
  const output = shown(failure.output);
  if (byId("watch-output").textContent !== output) byId("watch-output").textContent = output;
  byId("watch-suggest").hidden = !run?.task || !run.detail?.base?.workspaceId;
}
byId("watch-suggest").addEventListener("click", () => {
  if (!watcherState?.failure || watcherState.root !== root()) return;
  const text = "Investigate and fix the failing test in this workspace, then rerun npm test.\n" + watcherState.failure.tests.join("\n");
  appendSuggestion(text);
});
function appendSuggestion(text) {
  wantsActivity();
  const input = messageBox();
  if (!input.value.includes(text)) input.value = [input.value, text].filter(Boolean).join("\n\n");
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  input.focus();
}
function showWatcher(state) {
  watcherState = state;
  watcherInput.checked = state.enabled;
  byId("watch-status").textContent = state.enabled && state.root !== root() ? state.message + " · Watching another checkout in this session" : state.message;
  renderWatchFailure(currentRun());
}
const watcherInput = byId("watch-tests");
watcherInput.addEventListener("change", async () => {
  ++watcherRevision;
  watcherInput.disabled = true;
  try {
    const state = await post("/test-watcher", { enabled: watcherInput.checked, root: root() });
    showWatcher(state);
  } catch (problem) {
    watcherInput.checked = !watcherInput.checked;
    byId("settings-error").textContent = problem.message;
  } finally {
    watcherInput.disabled = false;
  }
});

async function refreshHealth() {
  try {
    const codexWasAvailable = Boolean(health?.agents?.enabled && health.agents.available?.codex);
    health = await api("/health");
    byId("repo").textContent = `${health.repo.split(/[/\\]/).at(-1)}${health.branch ? ` / ${health.branch}` : ""}`;
    byId("analysis-mode").textContent = health.online ? "Model-assisted routing" : "Deterministic analysis";
    byId("settings-analysis").textContent = health.online
      ? "Model-assisted analysis is enabled for this server. Routing may call an external model."
      : "Repository analysis runs locally. An explicitly launched coding agent may use its own model provider.";
    if (!watcherInput.disabled) {
      const revision = ++watcherRevision;
      const watcher = await api("/test-watcher");
      if (revision === watcherRevision) showWatcher(watcher);
    }
    storage = await api("/storage");
    byId("online-analysis").checked = health.online;
    if (!storage.healthy) byId("connection").textContent = "Could not save · Open Settings";
    else if (health.dropped?.appends) byId("connection").textContent = "JSONL export incomplete · Tasks saved";
    else byId("connection").textContent = storage.durable ? "Connected · Saved" : "Connected · In-memory session";
    byId("storage-status").textContent = storage.healthy
      ? `${storage.durable ? "SQLite history" : "In-memory test session"} · ${Math.ceil((storage.bytes ?? 0) / 1024)} KB`
      : storage.error;
    byId("storage-backup").disabled = !storage.durable || !storage.healthy;
    byId("storage-export").disabled = !storage.durable || !storage.healthy;
    if (codexWasAvailable !== Boolean(health.agents?.enabled && health.agents.available?.codex)) render();
    else if (currentRun()) renderHeader(currentRun());
  } catch {
    byId("connection").textContent = "Disconnected · Reconnecting";
  }
}
const stream = new EventSource("/events");
stream.addEventListener("message", (event) => {
  try {
    applyEvent(JSON.parse(event.data));
  } catch {
    error("An event could not be displayed. Open Details to inspect the recorded history.");
  }
});
stream.addEventListener("error", () => {
  byId("connection").textContent = "Disconnected · Reconnecting";
});
stream.addEventListener("open", refreshHealth);
window.setInterval(() => {
  if (document.visibilityState !== "visible") return;
  refreshHealth();
  if (selected && !documentOpen) refreshTitleDiff(currentRun(), true);
  if (selected && tab === "changes" && !documentOpen) renderChanges(currentRun());
}, 5000);
let lastEvidenceRefresh = 0;
window.setInterval(() => {
  if (document.visibilityState !== "visible") return;
  const refreshEvidence = taskDetail && (taskDetail.gate || ["review", "done"].includes(taskDetail.task.state)) && Date.now() - lastEvidenceRefresh > 30000;
  if (refreshEvidence) lastEvidenceRefresh = Date.now();
  refreshTasks(refreshEvidence);
}, 1000);
setSidebar(sidebarOpen);
render();
refreshHealth();
refreshAgentStatus();
async function restoreSelection() {
  const params = new URLSearchParams(window.location.search);
  const saved = params.get("task") ?? pref.get("workspace-task");
  if (!selected && tasks.has(saved)) await pick(saved);
  else if (!selected && saved !== "") {
    const latest = [...tasks.values()].find((task) => !task.archivedAt);
    if (latest) await pick(latest.id);
  }
  const linked = selected === saved && taskDetail?.dependencies?.find((task) => task.id === params.get("linked"));
  if (linked) openLinked(linked);
  restoringTask = false;
  render();
}
void refreshTasks(true);
api("/settings")
  .then(({ settings }) => {
    appearance.value = settings.appearance;
    pref.set("appearance", settings.appearance);
    window.dispatchEvent(new window.CustomEvent("canvas:appearance", { detail: settings.appearance }));
  })
  .catch((problem) => {
    byId("settings-error").textContent = problem.message;
  });

const verdictTones = {
  "Gate passed": "success",
  pass: "success",
  green: "success",
  "Gate blocked": "danger",
  "Scan error": "danger",
  fail: "danger",
  red: "danger",
  Inconclusive: "warning",
  unknown: "warning",
  amber: "warning",
  Running: "active",
};
const checkNames = { bouncer: "Bouncer", aiglare: "AIGlare" };
const statLabels = { pass: "Passed", fail: "Failed", unknown: "Unknown", red: "Red", amber: "Amber", green: "Green" };

function renderCheckStats(counts) {
  const stats = el("div", "check-stats");
  const bar = el("div", "check-bar");
  bar.setAttribute("aria-hidden", "true");
  for (const [status, count] of Object.entries(counts)) {
    const metric = el("div", "check-metric");
    metric.dataset.tone = verdictTones[status];
    metric.append(el("strong", "", String(count)), el("span", "", statLabels[status]));
    stats.append(metric);
    if (count > 0) {
      const segment = el("span");
      segment.dataset.tone = verdictTones[status];
      segment.style.flexGrow = String(count);
      bar.append(segment);
    }
  }
  return [stats, bar];
}
const checkRows = new Map();
let reportRoot = "repo";
let requests = { loading: false, starting: new Set(), revision: 0 };
function selectReportRoot(id) {
  if (reportRoot !== id) {
    reportRoot = id;
    requests = { loading: false, starting: new Set(), revision: 0 };
    checkRows.clear();
    byId("checks-content").replaceChildren();
    byId("checks-repo").textContent = "";
    byId("checks-error").textContent = "";
  }
  void refreshChecks("connect");
}
async function refreshChecks(tool) {
  const batch = requests,
    startingChecks = batch.starting;
  if (tool ? startingChecks.has(tool) : batch.loading || startingChecks.size) return;
  const revision = tool ? ++batch.revision : batch.revision;
  if (tool) startingChecks.add(tool);
  else batch.loading = true;
  if (tool && checkRows.has(tool)) {
    const row = checkRows.get(tool);
    row.button.disabled = true;
    row.button.textContent = "Running checks…";
  }
  try {
    const endpoint = "/repository-checks?root=" + encodeURIComponent(reportRoot);
    const data = tool ? await post(endpoint, tool === "connect" ? { action: "connect" } : { tool }) : await api(endpoint);
    if (batch !== requests) return;
    if (!tool && revision !== batch.revision) return;
    if (tool && startingChecks.size > 1) return;
    byId("checks-error").textContent = "";
    byId("checks-repo").textContent = data.repo;
    const label = data.checks.some((check) => check.state === "Running")
      ? "Running"
      : data.checks.some((check) => ["Gate blocked", "Scan error", "Inconclusive"].includes(check.state))
        ? "Review"
        : "Ready";
    const severity = ["critical", "high"].find((level) => data.checks.some((check) => check.severity === level));
    if (severity) document.body.dataset.findingSeverity = severity;
    else delete document.body.dataset.findingSeverity;
    const findingLabel = severity === "critical" ? "Critical finding" : "High-severity finding";
    byId("checks-open").textContent = severity ? "Reports · " + findingLabel + (label === "Running" ? " · Running" : "") : "Reports · " + label;
    byId("checks-open").dataset.tone = { Running: "active", Review: "warning" }[label] ?? "";
    for (const check of data.checks) {
      let row = checkRows.get(check.tool);
      if (!row) {
        const section = el("section", "repo-check");
        const button = el("button", "subtle", "Run");
        button.type = "button";
        button.dataset.tip = "Scan the connected checkout using " + checkNames[check.tool] + ".";
        button.onclick = () => refreshChecks(check.tool);
        const status = el("p", "check-status");
        status.setAttribute("role", "status");
        const content = el("div");
        section.append(button, el("h3", "", checkNames[check.tool]), status, content);
        byId("checks-content").append(section);
        row = { button, status, content };
        checkRows.set(check.tool, row);
      }
      const version = [data.repo, check.state, check.checkedAt].join("|");
      row.button.disabled = check.state === "Running" || (startingChecks.has(check.tool) && check.tool !== tool);
      row.button.textContent = row.button.disabled ? "Running checks…" : check.checkedAt ? "Run again" : "Run";
      row.button.setAttribute("aria-label", row.button.textContent + " " + checkNames[check.tool]);
      if (version === row.version) continue;
      row.version = version;
      row.status.replaceChildren(el("span", "verdict", check.state));
      row.status.firstElementChild.dataset.tone = verdictTones[check.state] ?? "";
      if (check.summary && !check.counts) row.status.append(el("span", "quiet", check.summary));
      row.content.replaceChildren();
      if (check.counts) row.content.append(...renderCheckStats(check.counts));
      if (check.checkedAt) row.content.append(el("small", "quiet", "Last run " + new Date(check.checkedAt).toLocaleString()));
      if (check.scope) row.content.append(el("p", "quiet", check.scope));
      for (const warning of check.warnings ?? []) row.content.append(el("p", "", warning));
      if (check.findings?.length) {
        const details = el("details");
        details.open = row.content.dataset.findingsOpen === "true";
        details.ontoggle = () => {
          row.content.dataset.findingsOpen = String(details.open);
        };
        const list = el("ul");
        for (const finding of check.findings) {
          const item = el("li");
          const severityLabel = ["critical", "high"].includes(finding.severity) ? " · " + finding.severity : "";
          const verdict = el("span", "verdict", finding.status + severityLabel);
          verdict.dataset.tone = verdictTones[finding.status] ?? "";
          item.append(verdict, el("strong", "", finding.title), el("p", "", finding.detail));
          if (finding.note) item.append(el("p", "quiet", finding.note));
          for (const source of finding.evidence) {
            const location = source.line ? `${source.path}:${source.line}` : source.path;
            const caption = source.label ? `${location} · ${source.label}` : location;
            item.append(
              button(
                caption,
                () => {
                  const target = reportRoot;
                  afterPageReturn = () => openDoc({ kind: "file", root: target, path: source.path });
                  leavePage();
                },
                "subtle check-evidence",
              ),
            );
          }
          if (["fail", "red", "amber"].includes(finding.status) && !currentRun()?.task?.archivedAt) {
            item.append(
              button(
                "Add fix suggestion to instructions",
                () => {
                  const evidence = finding.evidence.map((source) => source.path + (source.line ? ":" + source.line : "")).join(", ");
                  const suggestion = [
                    "Investigate and address this " + checkNames[check.tool] + " finding in this workspace: " + finding.title,
                    finding.detail,
                    finding.note,
                    evidence,
                  ]
                    .filter(Boolean)
                    .join("\n");
                  afterPageReturn = () => {
                    documentOpen = false;
                    render();
                    appendSuggestion(suggestion);
                  };
                  leavePage();
                },
                "subtle",
              ),
            );
          }
          list.append(item);
        }
        details.append(el("summary", "", "Findings (" + check.findings.length + ")"), list);
        row.content.append(details);
      }
    }
  } catch (problem) {
    if (batch !== requests) return;
    byId("checks-error").replaceChildren(
      document.createTextNode((checkRows.size ? "Reports are stale. " : "") + problem.message + " "),
      button("Retry", () => refreshChecks(tool)),
    );
    if (tool && checkRows.has(tool)) {
      checkRows.get(tool).button.disabled = false;
      checkRows.get(tool).button.textContent = "Retry";
    }
  } finally {
    if (tool) startingChecks.delete(tool);
    else batch.loading = false;
  }
}
byId("checks-open").onclick = () => openPage("reports");
byId("checks-close").onclick = leavePage;
window.setInterval(() => {
  if ((reportsOpen || [...checkRows.values()].some((row) => row.button.disabled)) && document.visibilityState === "visible") refreshChecks();
}, 1500);
refreshChecks("connect");

syncPage();
