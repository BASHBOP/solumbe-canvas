# Solumbe Canvas: a focused agent workspace

Version 0.2.0 is implemented and available for review.

Reviewed: 2026-11-22, checkout `d18eed3` on `feat/flow-wave`.

Priority: reduce visual noise first, add durable task tracking second.

## Implementation status

- Implemented: calm shell and appearance. The default route serves the two-region task workspace with the activity beside Screens/Changes/Checks/Context, file previews, keyboard search, optional Details, and System/Light/Dark. The original dashboard remains at `/diagnostics`; unassigned host observations do not take over the selected task.
- SQLite stores tasks, messages, and attempts. It supports archive and restore, migrations and backups, version conflicts, idempotent writes, repository isolation, and interrupted-attempt recovery. Settings exports repository history to JSONL. The CLI imports legacy stage logs as unassigned observations.
- The empty workspace pairs one question with one composer. **Start task** saves the request and queues Solumbe context immediately. Ranked files appear in Activity. New instructions refresh context when the task is idle. Execution requires saved criteria and a separate launch decision. Returning users resume the selected task and tab.
- Context captures the Solumbe version, HEAD, index, dirty files, untracked content, and required commands. Launch checks the snapshot. Follow-ups reuse the saved task worktree. Project checks record command results against a fingerprint, and acceptance checks the fingerprint again. Analysis-only tasks can be accepted explicitly. Settings persists the online-analysis choice.
- The version files agree on 0.2.0. The bundled Node smoke test passed on macOS, Linux, and Windows, including SQLite task creation, project checks, and shutdown. [Desktop verification run](https://github.com/BASHBOP/solumbe-canvas/actions/runs/45086479493)

The source review below describes the starting implementation at `d18eed3`. It is retained as the rationale, not a claim that those UI elements remain on the default screen.

The initial workspace checks covered `npm run quality` (146 tests passed), bundled macOS Node `npm run app:smoke`, and browser checks for request submission, stable selection during incoming events, source/Markdown previews, real working-tree diffs, optional Details, theme persistence/system changes, and a 390px drawer layout without horizontal overflow.

## Product decision

The November 25 browser walkthrough covered first submission, automatic context preparation, file inspection, explicit agent launch, diff review, a real project test, service restart, restored Changes tab, and explicit acceptance at 390px. The agent executable was a local fixture. The Node suite passed all 158 tests. Repository-wide formatting also scans unrelated generated video directories, which currently fail that check. [First submission](../screenshots/first-task-light.png) · [Prepared context in light mode](../screenshots/task-context-light.png) · [Prepared context in dark mode](../screenshots/task-context-dark.png) · [Restored review](../screenshots/task-review-dark.png)

Solumbe Canvas should be a calm, local workspace for taking one software task from context to reviewed changes. Its default screen should answer three questions: what am I working on, what happened, and what do I do next?

Keep the existing Tauri shell and lightweight web UI. The current product is a desktop/web application, not a terminal TUI. Treat the request for an IDE as a request for a focused, keyboard-friendly agent workspace. A separate terminal renderer can use the same task service later; building one now would add a second interface to maintain.

Positioning: **An agent workspace with context and evidence you can inspect.**

“Deterministic” describes recorded workflow transitions and reproducible repository checks for captured inputs. Agent output and optional model advice remain model output. Solumbe supplies context, impact, and its existing review capabilities; Canvas stores workflow history and presents evidence. PullPass remains the product lane for merge safety. Avoid copying either tool's scoring rules into the UI.

## Review of the current implementation

This is a source-based product and architecture review, not a fresh browser or native usability test. The worktree was clean before this specification.

- `public/canvas.html` presents a navigation rail, side panel, document tabs, a large pipeline diagram, Agent/Stages tabs, a live-follow button, composer, and totals footer. There are several competing levels of navigation before the user can evaluate a change.
- `public/canvas.css` starts with a dark-only palette and adds a grid background, gradients, glass, glow, and provenance colors. `public/shell.css` layers workspace styling over it. The visual emphasis is spread across too many elements.
- `public/canvas.js` owns run reduction, diagrams, agent rendering, metrics, and interaction in 1,363 lines. Together, the two stylesheets contain 2,833 lines. These are maintenance signals, not proof that a framework rewrite is needed.
- Runs are the primary object. `src/server/index.js` retains launch information and request context in bounded memory maps. `src/bus.js` offers a bounded event buffer and optional JSONL append, but no task model or automatic durable task restoration.
- `src/bus.js` continues broadcasting when a log append fails. Its counters acknowledge loss, but durable task transitions need a stronger commit-before-publish contract.
- `src/pipeline.js` validates execution shape and citations. `src/agents.js` reports agent completion from process outcome. Neither establishes that the requested change passed its required project checks or received human acceptance.
- `src/adapters/solumbe.js` already centralizes imports of Solumbe internals and has contract coverage. Preserve that boundary, while adding explicit version/capability information to stored evidence.
- The CLI defaults to offline routing, but `src-tauri/src/main.rs` adds `--online` when a TypeSafe key is available. The product needs an explicit persisted choice before enabling model-assisted analysis.

Keep the useful foundations: native repository picker, repository/worktree isolation, file/diff/Markdown/image previews, measured-versus-unknown metrics, provenance labels, and the existing origin/path restrictions.

Solumbe context and change-impact analysis found the pipeline, agent manager, adapter, and server. The separate `impact-map` also surfaced the HTML shell. Direct inspection was necessary for theme ownership in both CSS files and navigation in `public/shell.js`; ranked context is guidance, not a complete UI inventory.

## The default screen

Use a task sidebar and the selected task's work area. On a window of at least 1,181 pixels the work area has two regions, always both open: the activity with one message box, and the evidence. This replaced the single tabbed column in December 2026, so that what the agent says and what shows it can be read together. No permanent icon rail.

```text
S  sample-repo / main        [ Find or run anything  ⌘K ]       Settings
────────────────────────────────────────────────────────────────────────
New task          Fix session cookie             [Open PR] [Accept changes] •••
                  Agent finished · Project checks passed · 3 files
Needs you         ──────────────────────────────────────────────────────
  Fix session     Understand  read 2 files   │ Screens 2  Changes 3  Checks 2/2  Context
  Ready to review Plan        2 options      │
Running           Edit        3 files        │  [Slide | Side by side]        1 of 2
  Add export      Check       1 check        │  ┌─────────────┬─────────────┐
Done              Review      what changed   │  │   before    ‹›   after    │
  Update readme   ┌────────────────────────┐ │  └─────────────┴─────────────┘
                  │ Add instructions…      │ │
Code map · Help   └────────────────────────┘ │  Point the agent at this screen
────────────────────────────────────────────────────────────────────────
Local analysis · Saved                                  Reports   Details
```

The example is a proposed state, not a claim about a tested task. A fresh workspace shows a short explanation, New task, and the chosen repository; it does not show empty diagrams or zero-valued metrics.

### Navigation and hierarchy

- The sidebar lists tasks by title and plain-language status. Default groups: Needs you, Running, and Done. Search and a filter menu handle archived tasks; avoid a row of permanent filter chips.
- The task header contains title, status, a secondary repository/worktree label, and one primary next action. Agent controls appear only when relevant to that task.
- Evidence tabs: Screens (interface tasks only), Changes, Checks, Context. A review opens on the failed check, else on the screenshots, else on the changes. Below 1,181 pixels, Activity is a tab too and is the default while work runs. Keep the selected tab stable when background events arrive. Opening a file uses the evidence region with a clear return to the task, rather than adding another permanent tab strip above task tabs.
- Screens compares the agent's before and after screenshots of the same screen. It shows only real screenshots and says when one is missing. Changes lists changed files and opens their diff/preview. Checks holds criteria, project checks, and the gate.
- There is one message box: to the running agent, or for the next attempt. A question from the agent takes its place. Context shows the request, acceptance checklist, scope, ranked files, and evidence freshness. Repository-wide browsing is an explicit Open file command; it is not a second persistent sidebar mode.
- Settings contains appearance, agent defaults, analysis mode, storage/export, and diagnostics. Help stays in Settings or the command palette, without a prominent permanent Guide button.
- The status strip shows connection, agent state, and persistence health in compact text. Task-specific errors appear beside the affected action. Full counters belong in Details.

### Remove from the default view

Move the animated eight-stage pipeline, route arithmetic, AX/containment scores, engine metadata, raw event log, token/cost breakdowns, latency heatmap, throughput, and replay controls into an optional Details inspector. Preserve access to evidence without requiring users to read infrastructure telemetry to manage a task.

Show only the latest useful progress sentence while running. Expand tool calls and intermediate steps on demand. Group repeated reads. Keep failures and decisions that need attention visible. Do not automatically switch tasks when a hook produces a new run, or scroll away from content the user is reading.

Replace the seven-step initial tour with a brief dismissible introduction and optional help. Remove decorative grid lines, glows, animated waves, corner brackets, and background gradients from the working UI. Use spacing, readable type, subtle dividers, and a single accent.

### Interaction requirements

- Support New task, task search, Open file, command palette, sidebar toggle, and inspector toggle from the keyboard. Publish actual shortcuts in the palette, avoid editable-field conflicts, and account for native menu bindings.
- Keep Cancel available during a running agent operation. Follow-up instructions are saved immediately and queued for a subsequent attempt; they do not silently interrupt the active process.
- At widths below 1,000px, the task sidebar becomes a drawer. The inspector replaces the main view or opens as a drawer; never squeeze three columns into a narrow window.
- At 1,280 × 800, the task title, status, primary action, and useful activity must fit without scrolling past a pipeline illustration.
- Use proper focus states, accessible names, status text in addition to color, and reduced-motion behavior. Only active progress may animate; no decorative idle motion.

## Light, dark, and system appearance

Provide a three-way preference: System, Light, Dark. Default to System. Resolve it before first paint; follow OS changes only while System is selected. Store the preference locally in the shared settings store; a small browser preference may cache the last resolved value to avoid a flash.

Use one semantic token vocabulary across the shell, activity, diff, Markdown preview, dialogs, and inspector: background, surface, elevated surface, text, muted text, border, accent, focus, success, warning, danger, added, removed, and selected. Replace hardcoded SVG and inline diagram colors with the same tokens.

Suggested neutral starting palette, subject to contrast testing:

- Light: background `#F7F8FA`, surface `#FFFFFF`, text `#18212F`, muted `#526174`, border `#D9DFE7`, accent `#2458D3`.
- Dark: background `#111318`, surface `#181C23`, text `#E8ECF2`, muted `#A2ADBC`, border `#343C49`, accent `#8CADFF`.

Use color mainly for selection, actionable controls, and meaningful status. Display Deterministic, Model, and Simulation as text badges in Details and wherever output provenance affects interpretation. Do not paint the whole activity feed in different engine colors.

Acceptance: both themes cover every view; normal text reaches 4.5:1 contrast and applicable non-text controls reach 3:1; diffs remain readable without color alone; OS switching and explicit overrides work after reload. Verify desktop, narrow layout, keyboard navigation, and first paint in both themes.

## A task owns its runs

A task is the durable user intention: title, request, acceptance criteria, repository, scope, and progress. A run is one context analysis or execution attempt. A task can have many runs, retries, and follow-ups. Store messages on the task, rather than inferring conversation from the most recent prompts from the same host.

Task states: `draft`, `ready`, `running`, `blocked`, `review`, `done`, `cancelled`. Archive is a separate timestamp, not another execution state.

- A new task starts as a saved draft. Submitting from the workspace starts context preparation. A current successful result makes the context ready. Criteria are required for agent execution.
- Start agent creates an execution attempt and moves ready to running after durable acceptance. This is an explicit action; a model tier or action classifier is advisory.
- Successful agent exit moves the task to review. A failed attempt, missing required check, stale context that needs a decision, or interruption moves it to blocked with a concrete reason. An analysis-only task can enter review after its result is available.
- Review changes opens the diff and validation evidence. Mark done requires required checks to be satisfied for the current content and explicit human acceptance. For analysis-only work, the acceptance checklist can require review of the answer rather than project tests. Do not invent checks that do not apply.
- Retry or Request changes creates a new attempt and retains earlier evidence. Cancel stops the selected execution, preserves changes/history, and records cancellation. A follow-up on a done task reopens it through ready with refreshed scope.

Run statuses are independent: queued, running, succeeded, failed, cancelled, interrupted. “Agent finished,” “checks passed,” “ready for review,” and “accepted” must remain distinguishable.

Keep hook/MCP observations as unassigned activity until the user attaches them to a task or a trusted task/session identifier correlates them. Text similarity and the existing 60-second deduplication window cannot determine task identity. An observed host request must not start a second agent by default.

## Workflow evidence and tool boundaries

Canvas owns task state, attempts, messages, settings, and presentation. Solumbe owns repository context and impact calculations. Existing Solumbe review output and an optional PullPass integration are displayed as attributed tool results, not recalculated as a Canvas “trust score.”

For each context/check result, capture the tool and version, command/options, repository identity, base/head references, dirty working-tree content fingerprint, relevant configuration digest, timestamp, outcome, and evidence reference. A commit SHA alone does not identify uncommitted work. Mark evidence stale whenever its inputs change. Recheck freshness before execution and before acceptance.

Model routing can suggest an agent, with an inspectable reason and an override. Model confidence never marks validation passed. Shape/citation validation remains a distinct check. Record project command, working directory, exit code, and output reference when running required validation.

Persist a separate online-analysis setting. Having an API key available enables configuration, not consent to an online call. Show Local analysis or Model-assisted analysis near relevant actions, and label simulations unmistakably. Preserve unknown usage values as null, separate from estimates and measured figures.

Task history is local application state; Solumbe's gate must not start depending on task completion flags or mutable Canvas preferences. Exported receipts can reference repository and tool evidence without treating the task database as a source of code correctness.

## SQLite persistence

Recommendation: SQLite with plain SQL migrations and a small repository layer owned by the Node service. The browser and Rust shell use that service; neither opens a second competing store. No ORM or separate database service is needed for this scope.

Store one database in the OS user application-data directory, with records partitioned by repository identity. Tauri should pass the resolved app-data directory to Node; standalone CLI mode should use the same documented per-platform convention, with an explicit data-directory override. Keep the live database outside the repository, Git worktrees, and network/sync folders. Store artifacts beside it by generated identifiers.

### Runtime choice

Prefer `node:sqlite` behind a narrow storage adapter on the bundled Node runtime. The app currently bundles Node 22.23.3, but `package.json` allows Node 20.11. SQLite support therefore requires an explicit minimum-runtime decision for the CLI before release. Proposed minimum: Node 22.23.3, validated in CI and the packaged app. The Node 22 API is still marked experimental/active development; pin and test the supported runtime and SQLite version. Do not silently use ephemeral storage on an unsupported runtime. See [Node 22 SQLite documentation](https://nodejs.org/download/release/v22.23.0/docs/api/sqlite.html).

Use a dedicated storage worker if using the synchronous SQLite API, so import, backup, and lock waits do not block agent stream handling. Persist accepted state before publishing it. Avoid adding a Rust-only database plugin because terminal serving needs the same persistence behavior.

### Initial data model

- `repositories`: generated ID, canonical Git common-directory identity, display name, last-known root, timestamps. Worktrees share repository identity; unrelated clones with the same remote stay distinct. A moved checkout requires an explicit relink when its old location no longer resolves.
- `tasks`: ID, repository ID, title, original request, acceptance criteria, state, blocked reason, scope revision, optimistic-lock version, creation/update/archive timestamps.
- `messages`: ID, task ID, role/source, body, timestamp, optional run ID. Preserve follow-ups without merging unrelated host conversations.
- `runs`: ID, task ID, attempt number, purpose, status, agent/session, branch/worktree reference, base/head, input fingerprint, timestamps, exit outcome, nullable measured usage.
- `events`: global persisted sequence, unique event ID, task/run reference, event type, schema version, source, timestamp, provenance kind, JSON payload.
- `checks`: task/run IDs, check type, tool/version, input fingerprint, command/config reference, verdict, output artifact reference, timing. Unknown, skipped, stale, failed, and passed are distinct.
- `artifacts`: ID, task/run IDs, generated relative file reference, media type, byte count, content hash, creation time. Keep screenshots and large logs out of event rows.
- `settings` and `schema_migrations`: versioned app preferences and applied SQL migrations.

Add foreign keys, constrained status values, unique task/attempt and event identities, and indexes for repository/task state, task update time, and event sequence. State changes and their event records commit in one transaction. Use expected task version on mutation; stale updates return a conflict, not an overwritten decision. Client mutation IDs and event IDs make retries idempotent.

### Durability and recovery

- Use one writer, short transactions, foreign keys, a bounded busy timeout, and explicit durability settings (`synchronous=FULL` initially). WAL is appropriate for local readers alongside a writer, but verify the SQLite version shipped in each supported runtime against current SQLite advisories before enabling it. WAL has sidecar/checkpoint considerations and is unsuitable for network filesystems; see [SQLite WAL documentation](https://www.sqlite.org/wal.html).
- On storage failure, reject new task mutations and agent launches with a clear “Could not save” state. Existing processes may continue, but show that their history is incomplete; reconcile their changes on recovery. Never claim unsaved work is saved or verified.
- Commit a queued attempt and launch intent before spawning. A database transaction cannot atomically spawn an OS process: use a launcher claim/heartbeat and recovery reconciliation. On restart, unknown active attempts become interrupted until their process identity/session is verified. Do not relaunch automatically or identify a process by PID alone.
- Reconnect streams by durable sequence, with bounded pages and a reset/snapshot response when history is unavailable. Do not rely on the current in-memory `seq`, which starts again after restart.
- Use SQLite's backup support or `VACUUM INTO` for consistent backups; never copy only a live database file while ignoring its WAL. Back up before a migration; fail visibly on a newer unsupported schema. See [SQLite backup guidance](https://www.sqlite.org/backup.html).
- JSONL remains an optional export/replay format. Import legacy logs explicitly and idempotently, retaining provenance and reporting malformed/skipped records. Imported observations must not invent accepted task states or automatically launch agents. SQLite becomes the authority for new task state; avoid two authoritative write paths.
- Archive hides tasks without removing history or worktrees. Deleting history, deleting artifacts, and removing worktrees are separate explicit operations. No automatic deletion of user changes. MVP retains history until the user removes it and reports disk usage in Settings.

## Service contract

Add task APIs alongside the existing transports: list/create/get/update tasks; append a message; prepare context; start/cancel an attempt; run validation; accept/reopen/archive a task; page task events; export history. Use task and run IDs rather than caller-selected filesystem paths.

Mutation responses return the saved task version and event cursor. Validate repository ownership, allowed transitions, request bounds, and expected version on every action. Preserve loopback/origin protections and workspace path containment. Artifact URLs resolve generated IDs through stored task ownership.

Existing `/ingest`, stage events, and replay consumers continue to work during migration. Add an optional task correlation field without changing the meaning of the existing run `id`. Do not replay historical events through a path that launches tools. Version new envelopes independently and contract-test legacy consumers.

## Implementation slices

1. **Calm shell and appearance.** Remove the rail, decorative effects, permanent diagram/totals, and stacked navigation; introduce semantic themes and the compact inspector. Keep current runs underneath the first UI slice so the visual improvement does not wait for storage. Validate screenshots in light/dark at desktop and narrow widths, first paint, focus, and stable selection during background activity.
2. **Durable tasks.** Add migrations, the storage adapter/worker, task/run model, APIs, task sidebar, task messages, archive, and restart restoration. Test atomic transitions, idempotency, update conflicts, import, repository isolation, disk/lock failures, stream resume, and process interruption recovery.
3. **Evidence to review.** Add context freshness, required check records, distinct review/accept states, and explicit online-analysis preference. Test that agent success alone cannot complete a task, changed inputs invalidate evidence, simulations cannot satisfy checks, and key presence alone makes no online call.
4. **Release readiness.** Verify the declared minimum Node and packaged Node, all three desktop platforms, existing path/origin restrictions, Solumbe contract tests, and JSONL compatibility. Update install help, migration notes, screenshots, release notes, and semantic version using the existing release tooling.

Likely implementation owners: `public/canvas.html`, `public/canvas.css`, `public/shell.css`, `public/shell.js`, `public/canvas.js`, `public/workbench.js`, `public/tour.js`, `src/bus.js`, `src/server/index.js`, `src/schema.js`, `src/agents.js`, `src/adapters/solumbe.js`, `src/cli.js`, and `src-tauri/src/main.rs`. New task/store/theme modules should have one clear responsibility. Extract code as each slice needs it; avoid a wholesale framework migration.

Use focused tests for each slice, then the existing `npm run quality`. Desktop changes also need packaged-runtime smoke checks and the repository's Rust checks. Track implementation and validation separately from the original source review.

## MVP completion criteria

- A user can identify their task, current outcome, and next action without opening telemetry.
- The default layout has two regions, three task tabs, one primary next action, and no decorative animation or persistent metrics dashboard.
- System, Light, and Dark cover the entire workspace and survive restart.
- A task retains messages, attempts, changes references, and evidence after app restart or repository switching.
- Successful execution, validation, and human acceptance remain visibly distinct.
- Context and check freshness are tied to actual repository inputs, including dirty changes.
- Solumbe logic stays behind its adapter; Canvas owns workflow persistence and presentation.

Defer a full code editor, embedded terminal, plugin marketplace, cloud sync, autonomous multi-agent scheduling, automatic merge/deploy, and a separate terminal TUI. Preserve useful file inspection while concentrating the next release on clarity and task continuity.
