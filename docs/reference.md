# Canvas reference

Desktop setup, workspace behavior, agent integrations, and release procedures for the current source tree. For a first task, see the [project README](../README.md).

## Terminal workflows

Start the local server from a Canvas source checkout. Replace the repository path with a local Git checkout.

```sh
npm ci
node src/cli.js serve --repo /path/to/your/git-checkout
```

From a second terminal in the Canvas checkout, send a saved task to the running instance:

```sh
node src/cli.js task "Explain how the session cookie is validated"
```

Use `--port` or `SOLUMBE_CANVAS_PORT` to select a different instance. To inspect pipeline events against the bundled fixture, run:

```sh
node src/cli.js emit "fix the session cookie in auth middleware" --repo fixtures/sample-repo --json
```

For local development of both projects, `npm run link:solumbe` uses a neighboring `../solumbe` checkout. Set `SOLUMBE_DIR` to use another location.

## The desktop app

An installable app for macOS, Windows and Linux. It is a thin [Tauri](https://tauri.app) shell around the same server: it starts the server under a Node that ships inside the app, shows the page in a window, and stops the server when it quits. There is nothing to install first, not even Node.

Download an installer from the [releases page](https://github.com/BASHBOP/solumbe-canvas/releases), or build one:

```bash
npm install
npm run app:build      # needs Rust (https://rustup.rs); writes src-tauri/target/release/bundle/
npm run app:dev        # run the app from source
```

- **Multi-repository workspaces.** Choose **Workspace ▸ New Workspace…**, name the `.solumbe-workspace` file, and select the repository folders. Click **Add projects** in the sidebar to add more folders at once. Click a project to open its tasks and files. Standalone repository windows share a saved Projects list, and each named workspace keeps its own list. **Workspace ▸ Open Workspace…** reopens the saved collection.
- **Multiple windows.** Each workspace opens in its own window. **File ▸ New Window** opens an independent window for a single repository. Use **File ▸ Open Repository…**, **Open Recent**, or launch the executable again with `--repo <path>`. Windows on the same checkout share its running server. Switching repositories keeps background work running until the last window using that server closes.
- **Ports.** The first repository uses `7801` (or `SOLUMBE_CANVAS_PORT`) when available. Other repositories get a free loopback port. A running server on the preferred port can be reused for its matching repository and IDE version. CLI clients and hooks that target a fixed port continue to reach the repository served on that port.
- **Your shell's `PATH`.** An app started from the Dock gets a bare one, so the app reads `PATH` and `TYPESAFE_API_KEY` from your login shell and gives them to the server. That is how it finds `git`, `claude` and `codex`. A key alone does not enable online analysis; choose it in Settings.
- **macOS updates.** The app checks the GitHub release feed at launch using your existing GitHub CLI login. It downloads and verifies signed updates and asks when to install and restart. Use **Solumbe IDE ▸ Check for Updates…** to check again.
- **The page cannot reach the shell.** It is loaded from the local server and is granted no commands and no capabilities.

**Setting up solumbe.** On first launch the app offers to set solumbe up, and `File ▸ Set Up Solumbe…` offers it again. The same thing from a terminal:

```bash
node src/cli.js setup          # a dry run: says what it would do
node src/cli.js setup --yes    # do it
```

It installs the solumbe CLI (`npm install -g @bashbop/solumbe`) and registers the solumbe MCP server with Claude Code, Claude Desktop, Codex, Cursor, VS Code and Gemini, **only where either is missing**. A solumbe that is already installed is left at its version, and an MCP entry that already exists is never replaced, because replacing it would drop whatever you added to it.

The default CI build uses ad-hoc signing on macOS and ships unsigned installers on Windows. A notarized macOS installer is signed with a Developer ID and includes an Apple notarization ticket.

**Windows.** The canvas, the explorer and the diff views are built for Windows, but launching a coding agent there is untested: the launcher relies on process groups and POSIX paths.

## The workspace

The default page is a focused workspace: a task sidebar and one task as two regions. The activity is on the left: what the agent understood, planned, edited and checked, with one message box under it. The evidence is on the right, in Screens, Changes, Checks, and Context tabs. Below 1,181 pixels they share one column and Activity becomes a tab. There is one next action for the selected task. The sidebar groups tasks as Needs you, Running, and Done. The sidebar collapses with `⌘B` / `Ctrl+B`; on a narrow window it becomes a drawer. Background requests do not switch the selection.

Open **Reports** in the status bar to review Bouncer compliance controls and AIGlare findings on a dedicated page. From a task, Reports scans its working checkout. A failed control or red or amber finding can add its evidence and suggested fix to the current instructions for review. Both scans run locally when the workspace first connects. Results stay available for the server session. Use **Run again** after editing or switching branches. Bouncer reads the repository’s `bouncer.config.json` when present and otherwise uses its default UK OSA and AADC packs.

- The activity shows the run's phases, the outcome, and recent milestones. **Context** shows the request, relevant files, and suggested agent. **Changes** lists what differs from `HEAD`, using the selected agent's worktree when one exists, with the selected file's diff below the list. **Checks** shows the acceptance criteria, project checks, the Solumbe gate, and the state of the pull request.
- **Screens** appears for a task that changes the interface, and is where its review opens when there are screenshots. Canvas asks the agent to save each affected screen as `evidence/before/<screen>.png` before its first edit and `evidence/after/<screen>.png` when it finishes, and `evidence/new/<screen>.png` for a screen that did not exist. The same name on both sides is one screen: drag the divider, use the arrow keys, or choose **Side by side**. When a before screenshot is missing the tab says so. Canvas cannot take it, because it does not run your app, but it can ask the agent to. **Point the agent at this screen** anchors your next message to it. The images in those three folders are left out of the pull request.
- **Open file** searches repository files. A file replaces the evidence with a return button. Markdown has preview/source modes; images and changed-image comparisons are supported.
- **Settings** offers System, Light, and Dark appearance, applied before first paint. **Search** (`⌘K` / `Ctrl+K`) finds requests and commands.
- **Help** covers the task workflow, reports, shortcuts, and FAQ. Its feedback form can copy or download Markdown or open a GitHub issue draft.
- **Details** holds stage records and measured usage. The original pipeline dashboard is available at `/diagnostics` for deeper inspection.
- The file viewer is read-only. An agent finishing does not establish that project checks passed or that its change was accepted.
- Tasks retain instructions, acceptance criteria, attempts, and results across restarts. Follow-ups use the saved task worktree. Task settings lets you rename, archive, and restore tasks. Host observations stay under Unassigned activity.

### Saved tasks

Describe the task, add any success criteria, and pick an agent in the message box and choose **Start with** that agent. Solumbe prepares context and starts it in the task worktree. New tasks use your last choice, or Codex the first time; a follow-up uses the agent that last worked on the task unless you pick another. Choose **Prepare only** to inspect the context before selecting an agent. When no agent is available, **Start task** prepares context. Reopening Solumbe IDE restores the selected task and tab. [First task](screenshots/first-task-light.png) · [Prepared context](screenshots/task-context-dark.png) · [Review and checks](screenshots/task-review-dark.png)

New tasks prepare context in an isolated worktree at the fetched remote default branch. Set `git config solumbe.baseRemote upstream` or `git config solumbe.baseBranch develop` to override the defaults. The task header records the remote, branch and starting commit. Enter follow-up instructions and choose **Continue with Codex** to prepare fresh context and resume in the same worktree. If the task has a linked draft PR, Solumbe runs its publication checks and updates that PR.

In **Changes**, inspect the diff, and in **Checks** the listed commands, before choosing **Run project checks**. Canvas uses the project's `quality` script when present, otherwise its available `lint`, `typecheck`, and `test` scripts. For other projects, configure `.solumbe/canvas-checks.json` with a `commands` array, for example `{"commands":[["cargo","test"]]}`. Canvas runs these commands in the saved task worktree. **Accept changes** records your decision after checks pass for the current content. Before choosing **Accept changes**, inspect the final diff and compare it with the task’s acceptance criteria. You can request another revision on the same task and review the updated draft PR before accepting changes. Accepting changes records your local review decision and leaves the GitHub PR merge to the maintainer. For a context-only task, review the **Context** tab and choose **Accept analysis**.

A standalone **Open PR** or **Open a draft PR** acceptance criterion requests automatic publication when an execution succeeds. Further successful attempts on that task update the same open PR. Review the final diff and criterion evidence, then accept the checked snapshot when you are satisfied. Acceptance records your local decision independently of GitHub review or merge.

In Review, choose **Open PR** or send “Approved” or “Open PR now”. Solumbe uses your authenticated GitHub CLI to publish the task snapshot against the task base. Before publishing, Solumbe runs lint, type checks, tests, and additional project checks in the task worktree. Missing or failing checks block publication. The draft includes passing results and fresh Bouncer and AIGlare findings. Canvas refreshes the base and reports conflicting paths before publishing. **View PR** opens the saved link. Opening the task or choosing **Refresh PR status** checks GitHub for its current state.

Enable **Settings → Test watcher** to run npm test on changes in the selected checkout for this session. Review failing tests and output beside the instructions. In a prepared task, add the suggested follow-up to your draft and edit or send it when ready.

In Settings, **Export repository history** writes a versioned JSONL snapshot of this repository's tasks, messages, attempts, checks, artifact references, and events. For legacy stage logs, close the server for that repository and run `solumbe-canvas import-log <log.jsonl> --repo <repo>` with the same data directory. The importer reports malformed lines and duplicates and preserves each valid observation with its original provenance.

The server stores tasks in SQLite under the OS application-data directory (`com.bashbop.solumbe-canvas`). The desktop shell passes its native app-data directory to Node. Standalone serving uses the matching convention; `--data-dir <directory>` or `SOLUMBE_CANVAS_DATA_DIR` selects another local directory. Keep live databases off network filesystems and out of source control.

SQLite runs in a worker with foreign keys, full synchronous durability, transactions, mutation IDs, task versions, and persisted event cursors. One task service owns a repository in a data directory. Different worktrees share their Git common-directory identity; unrelated clones remain separate. An unfinished attempt becomes interrupted after restart and is never relaunched automatically. A disk error refuses new mutations and appears as “Could not save”; restart after resolving the storage problem.

Settings can create a consistent database backup. Archiving hides a task and preserves its history and worktrees. Appearance and the explicit model-assisted-analysis preference are saved in the same database. `--online` enables and saves online analysis; `--offline` disables it. Creating a server through the JavaScript factory without `dataDir` uses an isolated in-memory store for embedding/tests; the CLI always supplies a durable directory.

Task APIs use the same origin guards as workspace operations. Use `/tasks` to list or create tasks and `/tasks/<id>` to read or edit a task. Task actions include `messages`, `prepare`, `launch`, `cancel`, `validate`, `draft-pr`, `accept`, `accept-analysis`, and `reopen`. Task writes use a mutation ID and an expected version. `/task-events?after=<cursor>` pages through recorded events. Settings and storage operations use `/settings` and `/storage`. [Light appearance](screenshots/workspace-light.png) · [Dark appearance](screenshots/workspace-dark.png)

| Endpoint                                     | Returns                                                                                        |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /workspace/roots`                       | the repository, and each run that has a worktree on disk                                       |
| `GET /workspace/tree?root=`                  | tracked and untracked (not ignored) files, with a status letter for each changed path          |
| `GET /workspace/file?root=&path=[&rev=head]` | text as JSON, or the bytes of a PNG, JPEG, GIF or WebP. `rev=head` reads the committed version |
| `GET /workspace/changes?root=`               | changed files with line counts; `null` where nothing was counted                               |
| `GET /workspace/diff?root=&path=`            | a unified diff against `HEAD`                                                                  |

A `root` is `repo` or a run id, never a directory. A `path` is checked after symlinks resolve and cannot leave the root, and `.git` is refused. The endpoints answer only this server's own page: a non-loopback `Host`, another `Origin`, or a cross-site fetch is refused. SVG is only ever returned as text, because it can carry script.

## Two rules the whole package inherits

**A number is either measured or it is `null`.** There is no estimated latency, no assumed token count, no cost derived from a price list standing in for a billed one. `null` renders on the canvas as a dash meaning _not measured_, never as a zero. Where an estimate is genuinely useful, such as the context pack's token count, it travels with the method that produced it (`ceil(characters / 4)`) and is never placed beside a billed figure.

**Every stage says what produced it.** `deterministic` came out of solumbe and is replayable from repository state. `model` came from a vendor call that really happened. `simulated` came from a stand-in that made no call at all. The three are styled differently on the canvas because collapsing the last two is how a demo starts lying about what it proved.

## What actually runs

| Stage | Kind | What it does |
| --- | --- | --- |
| `received` | deterministic | an event arrived, from HTTP, a WebSocket, a replay or the CLI |
| `classify` | deterministic | action and topics, using solumbe's own tokenizer so both agree on what a word is |
| `context` | deterministic | one solumbe impact pass: AX, containment, candidate files, risk flags |
| `capability` | deterministic | which solumbe capability answers it, checked against the real MCP tool catalog |
| `route` | deterministic _or_ model | the tier, from `solumbe route`. Offline it is a labelled heuristic; with `--online` and a key it is a calibrated answer, badged `model`, with its tokens and cost |
| `execute` | any | the chosen lane runs |
| `validate` | deterministic | shape and citations, never content |
| `result` | inherits | terminal record, with measured totals |

### The three lanes

`deterministic` answers with solumbe alone: no model, no key, no network, nothing billed. A read-only capability over an _explain_ or _review_ request always lands here, **even at the premium tier**, because the answer is repository state, and asking a model to restate it would spend tokens to add uncertainty.

`fast` and `reasoning` are the model lanes, and they ship as **simulated** stand-ins. Register a real one to spend real tokens:

```js
import { registerExecutor } from "@bashbop/solumbe-canvas/src/executors.js";

registerExecutor(
  "reasoning",
  async ({ request, context, routing }) => {
    const response = await callYourModel(routing.hostModel, request, context);
    return {
      kind: "model",
      lane: "reasoning",
      engine: response.model,
      tokens: response.usage.total_tokens, // measured, or null
      costUsd: response.usage.cost ?? null, // measured, or null
      output: { text: response.text },
    };
  },
  { simulated: false },
);
```

### Live lanes (`--live`)

```bash
ANTHROPIC_API_KEY=… node src/cli.js serve --live --demo
```

Opt-in, and it refuses to start without a key rather than falling back to a simulation. The router's tier picks the model (cheap → Haiku 4.5, mid → Sonnet 5, premium → Opus 5). Tokens are what the API reports; cost stays "not measured" because the API returns no price. Only the request text, intent, relevant file **paths** and risk flags are sent, never file contents. Any client that can reach the loopback port can trigger a call, so keep it on `127.0.0.1`.

### Launching a coding agent (`--agents`)

```bash
node src/cli.js serve --repo /path/to/repo --agents
```

The route stage now also picks a **coding agent** for every request and says which rule picked it:

| Rule        | Agent       | When                                                               |
| ----------- | ----------- | ------------------------------------------------------------------ |
| `premium`   | Claude Code | the router put the request at the premium tier                     |
| `risk`      | Claude Code | solumbe flagged a risk path                                        |
| `broad`     | Claude Code | a migration, or more than 5 candidate files                        |
| `contained` | Codex       | a fix, add or remove touching 3 files or fewer, with no risk flags |
| `default`   | Claude Code | nothing else matched                                               |

The split is a starting judgement, not a measured one. Every launch records what was picked beside what was actually launched, which is the evidence any change to these rules should be argued from.

**The model.** The task page has a **Model** menu beside the agent, and beside the agent in the message box (`src/agent-models.js`). Automatic is the default: Claude Code gets Haiku, Sonnet or Opus from the routing tier, and Codex uses `model` in its own `config.toml`. The Claude Code choices are its `--model` aliases; the Codex choices are the ones its CLI lists for its own picker (`models_cache.json` in `CODEX_HOME`, or `~/.codex`). Copilot and Cursor offer no list Canvas can read, so they have no menu. The choice is remembered per agent in the browser, stored with the run, and passed on the agent's command line; a value that is not shaped like a model name is refused.

With `--agents`, the **Agent** panel offers to launch the pick (or the other agent) for a finished run. A launch asks for confirmation first. Then it:

- cuts a git worktree from `HEAD` on branch `canvas/<run id>` under `.solumbe/worktrees/` in the primary checkout. Uncommitted changes in your checkout are not included, and nothing is committed or pushed;
- runs `claude -p --input-format stream-json --output-format stream-json --replay-user-messages` (the prompt is the first user message on stdin; see Messages to a running agent below; permission mode `acceptEdits`; shell limited to read-only git and the project's checks; `--setting-sources project,local`, so your user hooks, which restart this canvas when a session opens elsewhere, do not fire), `codex exec --json --sandbox workspace-write`, `copilot -p … --output-format json --no-ask-user` (allowed to read, write and run the same read-only git and project checks; solumbe's `context_pack` is its only MCP tool), or Cursor (see below);
- streams each step (messages, file reads and edits, commands, and their success or failure) to the canvas as `agent` records under the run's id, adds a ninth box to the flow diagram, and ends with the files changed and a `git diff` command to review them.

New worktrees are excluded through Git’s local info/exclude file. Existing tasks resume in their recorded worktrees, including worktrees in the former home-directory layout.

**Screenshots as evidence.** Every image a tool hands back to the agent (a browser or Playwright screenshot, an image file it read), and every PNG, JPEG, GIF or WebP file it leaves in the worktree, is stored under `.solumbe/worktrees/<run id>.evidence/` (beside the worktree, so storing one never shows in the diff). The agent is told to save its own checks under `evidence/`, which do show up in the diff. The Agent panel shows them as a gallery, the step that returned one is marked 📷, and `GET /runs/<id>/evidence/<name>` serves each full size. Only the file name travels on the event stream, never the image. At most 40 per launch and 10 MB each; anything over that is counted as not kept. SVG is never stored, because it can carry script.

**From a Claude Code session.** The prompt hook sends the session along with each prompt (`{"request", "source", "session": {"id", "transcript"}}` on `/ingest`). A launched agent then gets the conversation, not just a guess from the last few prompts:

- **Claude Code resumes a fork of the session** (`claude --resume <id> --fork-session -p …`). It starts with the whole conversation and is told it now works in the worktree, not the main checkout. The fork gets a new session id, so the original session is never written to. This works from the worktree because Claude Code finds sessions by id, not by directory.
- **Codex, Copilot and Cursor get the transcript's last turns** (up to 12 turns, 6,000 characters): what was typed and what Claude said. Tool calls, tool results and harness messages are left out. These turns replace the earlier-requests list.
- If the transcript file is gone, the launch falls back to the earlier requests.

`/ingest` accepts only a session id with its own `<id>.jsonl` under `~/.claude/projects/`, so a caller can't point the canvas at any other file. The run publishes only the session id; the path stays on the server. The Agent panel shows where a run came from, plus a `forked session` or `transcript · N turns` badge on the agent. Two costs to know: a fork sends the whole session history again (about 150k tokens for a long session), and Claude Code's cost estimate for a fork also counts what the original session had already spent, so the panel labels it that way.

**Auto-launch.** With `--auto-launch` (which implies `--agents`), or the **Auto-launch the router's pick** switch in the Agent panel, a finished run launches the agent the router picked with no click or confirmation. The router decides _which_ agent. Separate gates decide _whether_ to launch at all, because every prompt reaches the canvas and most are not tasks. A run is launched only if it has at least 4 words, doesn't read as a question (a leading "what/how/can/is…", or a trailing `?`), its action is `fix`, `add`, `migrate` or `remove` (not `explain`, `review`, or the default `change` when no verb matched), and solumbe ranked at least one file for it. Every run records this decision and its reason on the `route` stage as `autoLaunch`, whether the switch is on or off, and the Agent panel shows it. An auto-launched agent is marked `auto-launched`. If the manager refuses before starting (the two-agent limit, a missing CLI), the run gets an `agent` record with phase `auto-refused` and the reason, and can still be launched by hand. The switch starts off. `POST /agents/auto` with `{"on": true|false}` flips it, behind the same guards as the launch endpoint, and `/health` reports it as `agents.auto`. The switch does not survive a restart.

Cancel stops the agent's whole process group. A launch times out after 30 minutes, and at most two run at once. Tokens are what the agent reported. Claude Code's own cost estimate is shown labelled as its estimate and never counted as cost. Canvas also checks other nvm Node installations for Copilot. If a CLI is not on the server's `PATH`, set `SOLUMBE_CLAUDE_BIN`, `SOLUMBE_CODEX_BIN`, `SOLUMBE_COPILOT_BIN` or `SOLUMBE_CURSOR_BIN`.

**Cursor.** Cursor's CLI became Grok Build's `grok` on 30 November 2026, and `cursor-agent` can still be switched back to the legacy build. Canvas uses `grok` when it is installed, otherwise `cursor-agent`, and reads `--version` to tell which build a `cursor-agent` is:

- legacy: `cursor-agent -p --output-format stream-json --workspace <worktree> --force --sandbox enabled`. Without `--force` an edit is only proposed, so a read-only run leaves it out.
- Grok Build: `grok -p … --output-format streaming-json --cwd <worktree> --always-approve`. Grok Build's event stream is not documented yet; Canvas reads messages, tool calls and the final result where they match the legacy names and ignores the rest, so a run may show fewer steps until that is pinned down.

Copilot (read tool only) and Codex (read-only sandbox) can take a decision-first run; Claude Code and Cursor cannot. Copilot and Cursor take text and code attachments but not images.

The desktop IDE streams Codex patches by default using an app-server-capable Codex CLI (tested with 0.171.0). Standalone workspace servers can opt in with `SOLUMBE_CODEX_LIVE=1`. Open the running task to follow a proposed patch at your chosen speed. The display marks the tool result as soon as it arrives. An existing agent declaration naming the file and line supplies the inline reason.

The launch endpoints (`POST /runs/<id>/launch` with `{"agent"?: "claude"|"codex"|"copilot"|"cursor"}`, and `POST /runs/<id>/cancel`) edit files, so they refuse anything a page on another origin could send: they require a JSON body, a loopback `Host`, and no `Origin` or this server's own.

### Messages to a running agent

A message the user sends while an agent runs is written to the agent's input when its CLI is known to take one, and shown as **Delivered**. Otherwise it goes into the next attempt's prompt (**Next attempt**, then **Sent**). Which agents take messages is read from `GET /agents/status` (`liveInput`) and each task's `steeringDelivery`, never guessed by the page.

| State | Meaning |
| --- | --- |
| `next_attempt` | Saved; the agent cannot take it now (Copilot, Cursor, input already closed, a write failed). It goes into the next attempt's prompt. |
| `delivered` | Written to the running agent's stdin. This says nothing about what the agent did with it. |
| `answered` | The agent took it (Claude echoed its `uuid`; Codex accepted `turn/steer`) and then said something: the agent's next message, kept beside the message. |
| `sent` | Went into a later attempt's prompt. |

A delivered message the run ended without answering stays `delivered` and the page says "Delivered, no reply". It is not repeated in the next attempt's prompt: the user can send it again. "Answered" means the agent's next message after it took yours; that message may be a progress note rather than a direct answer, so the page labels it "the agent's next message" and does not call it a reply to the question.

**Confirmed behaviour** (probed 17 December 2026 with Claude Code 2.1.337 and codex-cli 0.171.0, in a throwaway repository, with the flags Canvas uses, and once end to end through this server with Claude Code):

- **Claude Code.** With `--input-format stream-json` the CLI waits for the first user message on stdin before it emits anything (not even `system init`). A user message is one line: `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"…"}]},"parent_tool_use_id":null,"session_id":"","uuid":"<uuid>"}`.
  - A second message sent **mid-turn is accepted immediately** and folded into the turn that is running: the agent reads it between tool calls, and there is still a single `result`. It is not queued until the turn ends.
  - A message sent **after a `result`** starts a new turn, with its own `system init`, assistant messages and `result`.
  - With stdin still open after the last `result`, the process **waits indefinitely** (it was still alive 6 s later, and a probe left open ran until it was killed at 120 s). Closing stdin then exits it cleanly with **code 0**, about 0.5 s later. Canvas therefore closes stdin itself.
  - With `--replay-user-messages`, each user message is echoed on stdout with its own `uuid` and `isReplay: true` when the model takes it. A mid-turn message is echoed after the next tool result, before the agent's next assistant message. This is how a delivered message is told apart from one the agent has not yet read, and how "answered" is attributed.
- **Codex.** `codex exec --json` takes its prompt once and has no way to receive more input. `codex app-server` (JSON-RPC over stdio, what Canvas runs through `src/codex-live.js` when `SOLUMBE_CODEX_LIVE=1` or inside the desktop app) does: `turn/steer` with `{threadId, expectedTurnId, input}` during a turn returns `{turnId}`, the app-server echoes a `userMessage` item and the agent's following messages answer it; with a stale `expectedTurnId` it returns an error. Once the turn completes, stdin can be closed and the process exits with code 0. Canvas's wrapper now keeps stdin open for the turn and forwards each `{"type":"steer","id","text"}` line as `turn/steer`. Plain `codex exec` runs, and Codex outside the desktop app unless `SOLUMBE_CODEX_LIVE=1`, stay on Next attempt.
- **Copilot and Cursor.** No live input is known. They stay on Next attempt.

**When stdin closes.** After a `result` with no delivered message still waiting for its turn (not the planning turn's result: see below); on Stop agent; on a process error; when the 30-minute run timeout fires; and 60 seconds after a `result` if a delivered message was never taken (so a process never waits forever). A message posted once stdin is closed is saved as Next attempt. Writes are serialised per run in the order sent, and a failed write leaves the message as Next attempt.

### Plain reading

The run timeline and the live edit view have two readings of the same run, switched with **Plain** and **Code** (the choice is kept in `localStorage` as `canvas.reading`; the default is Code). Canvas asks the agent for a plain line beside each technical one, in one tagged line each:

- `plain problem: …` beside `problem:` in the plan block;
- `| plain: …` at the end of an option line (`option A: … | trade-off: … | plain: …`; the trade-off and plain parts may come in either order);
- `| plain: …` at the end of an edit declaration (`relative/path:line — reason | plain: …`);
- a closing line that starts `plain:`, with its following lines up to a blank line.

All of it is untrusted text: escapes and control characters are removed, each line is capped (300 characters; 600 for the summary), and the page sets it as text. Canvas never writes a plain line for the agent. A missing one shows "No plain line was written". In Plain, the Check phase shows Canvas's own counts of recorded checks, labelled "Canvas counted", and a "Worth a look" list names failed checks, changes with no check run after them, Solumbe risk flags, edits before the plan, and files neither the plan nor Solumbe named, in plain words. The same list is shown in Code with the files named. No file path, line number or diff marker shows in Plain until a plain line is pressed, which opens the code it describes: the edit's file and line for a change, the plan's files for an option, the files read for the problem. A message sent with **Reply** from Plain carries `reading: "plain"` in its anchor (the same `plan` and `reason` kinds), the thread says it was sent from Plain, and the text delivered to the agent ends with a note asking it to reply in plain words. **Listen** reads the plain line in Plain and the technical reason in Code. Plain decision questions wait for the decision points of step 7.

### The planning turn

An agent that has to be asked for a plan often does not write one: in five real runs Claude Code (Sonnet 5.5) went from Read to Edit to a final summary. So where an agent takes more than one turn in one process, the plan is a turn of its own.

- **Which agents.** Claude Code (`--input-format stream-json`) and Codex through `codex app-server` (`src/codex-live.js`: the desktop app, or `SOLUMBE_CODEX_LIVE=1`). Copilot, Cursor, plain `codex exec` and read-only (decision-first) runs are unchanged: a read-only run is asked for no plan, and the others keep the plan instruction in their one prompt. `SOLUMBE_PLANNING_TURN=0` turns the planning turn off.
- **Turn 1, the plan.** The first message is the task as before, with a plan-only instruction in place of the plan instruction: "Do not edit any file yet. Read what you need, then reply with only the plan block…". The closing instructions (the summary and report format) and, for Codex, the `apply_patch` note wait for turn 2.
- **Turn 2, the edit.** When turn 1 ends (Claude Code's `result`; Codex's `turn.completed`), Canvas reads the first plan block in what the agent said and writes "Now make the change, following your plan. If it changes, write a new plan block." plus the closing instructions. If no plan could be read it writes a different second message ("Canvas could not read a plan block from your last reply. Make the change now…") and goes on: no retry, and Canvas never writes a plan for the agent. The timeline then shows "No plan was written" or "…could not read".
- **stdin.** The planning turn's result does not close stdin; the run ends as before, after the edit turn's result. For Codex, the wrapper stays up after turn 1 (its first line is `{"type":"start","planning":true,"input":[…]}`), and the edit turn is `{"type":"turn","input":[…]}` on the same thread. Each `turn.completed` it emits carries that turn's own tokens.
- **Messages from the user** sent during the planning turn are held and written after the edit turn, in the order sent, so they reach the agent with the edit turn, not before it. The steering request does not wait: it returns the saved message at once (the task's `steeringDelivery.planning` is `true`, and the page says "Waiting for the plan. It goes to the agent with the edit turn."), and delivery finishes in the background, recorded as Delivered, then Answered or Next attempt as above. The page picks those up from the task events, with no reload. If the planning turn fails, or the run ends first, they were never written and stay Next attempt. Their `delivered`, `answered` and `next_attempt` states are otherwise as above.
- **When the user asked for a plan only.** `src/plan-only.js` looks for fixed phrases ("don't write code yet", "plan only", "show me your plan", "wait for my approval") in the user's own words; quoted text and code are ignored, and no model is used. Such a run is read-only (Codex's read-only sandbox; Claude Code in restricted mode with only `Read`, `Glob` and `Grep`; Copilot with only its read tool; Cursor without automatic approval), has one turn, and ends with the plan. The task becomes "Decision needed: Go ahead with this plan?". The request holds for every later attempt until the user clearly says to go ahead ("go ahead", "yes", "approved", or the button); a question or a comment gets an updated plan. The next attempt carries the plan, and says whether it was approved. Sent during a planning turn, the same words end the run at its plan. Claude planning requires a CLI with `--restricted` support. Project scripts and MCP servers are unavailable during that run.
- **If the agent edits anyway.** Claude Code's tools cannot be changed while it runs, so a planning turn is not stopped from editing. Canvas records which steps were in the planning turn (`turn: "planning"` on each step; `planningTurn: true` on the run's start event). The Plan phase says "planning turn" next to a plan from that turn, and says so when the agent edited a file during it; a plan written after the first edit is marked as written after it.
- **Cost and report.** The run timeout covers both turns. Tokens add up across turns (Claude Code's `result.usage` is per turn; probed 18 December 2026: output tokens 3 then 4, cache creation 37,228 then 16,790); the cost estimate is Claude Code's running total, so the last one is kept. The report is the edit turn's result.

## Transports

| Direction | Transport | Endpoint                                                   |
| --------- | --------- | ---------------------------------------------------------- |
| in        | HTTP      | `POST /ingest` with `{"request": "…", "source"?, "tool"?}` |
| in        | WebSocket | `ws://127.0.0.1:7801/ws`, one JSON message per event       |
| in        | replay    | `solumbe-canvas replay <log.jsonl>`                        |
| out       | SSE       | `GET /events`, buffered backfill then live                 |
| out       | WebSocket | every connected socket receives stage events               |
| out       | JSONL     | `GET /log`, or the file behind `--log`                     |

The WebSocket server is ~200 lines of `node:crypto` and buffer arithmetic in [`src/server/websocket.js`](../src/server/websocket.js), because the package has no dependencies. Scope: text, binary and continuation frames, ping/pong, close. No extensions, no compression.

### Agent and Pair modes

A run has a **mode**: `agent` (the default; the agent decides for itself, as before) or `pair` (the agent stops at each decision and waits for you). The mode is chosen at launch (`mode` in `POST /tasks/:id/launch`, the Mode select in the task launcher, and the composer's mode select beside Start), stored in the run's input (`input.mode`, no schema change) and on its start event (`mode`, `decisionPoints`, `waitLimitMs`), and shown on the run as "Pair mode" or "Agent mode". It is separate from `decisionMode` (ask, delegate, decision-first), which is the older flow where the agent ends a run with a "Decision needed:" line and your answer starts a new attempt. Both can apply to one task.

- **Which agents.** Decision points need a live input: Claude Code (stream-json) and Codex through `codex app-server`, with the planning turn on and not read-only. Copilot, Cursor, plain `codex exec` and read-only runs have none, and the Decisions block says so. A mode is still recorded for them.
- **The plan decision.** When the agent's plan has two or more options, the edit turn is held. In Pair, the page asks "Which way should the agent go?" with one choice per option, in the agent's words, the agent's own pick marked "the agent's recommendation", and a free-text answer. The edit turn then names your choice, recorded as **you said**. In Agent, the edit turn is sent as before and the option the agent chose is recorded as **agent decided**.
- **A mid-run decision.** The edit turn asks the agent, briefly, to write a `decision` block when it reaches a real fork: `question:`, `plain question:`, `option A: … | plain: …`, `option B: …`, `recommend: A — because …`. It is parsed as untrusted text: escapes are stripped, lengths are capped, it is shown as text, and options are never invented. A block needs a question and at least two options. In Pair, Canvas waits. In Agent, it sends "Go with your recommendation." at once and records **agent decided**.
- **Waiting.** stdin stays open and the gate holds the answer turn. A message you send meanwhile is queued (`steeringDelivery.waitingDecision` is `true`) and goes to the agent with the answer. The wait limit is the manager option `waitLimitMs` (15 minutes). On timeout the run stops as "Stopped: waiting for your decision", the task becomes blocked with that question as its "Decision needed", and your later answer starts a new attempt that carries it. The run timeout (30 minutes) counts agent time only and is paused during a wait.
- **Switching.** `POST /tasks/:id/mode` with `{"mode":"pair"|"agent"}`. **Take the wheel** (to Pair): the agent waits at its next decision. A choice already made stays made and shows **Undo**, which sends a steering message asking the agent to reverse it. **Let it drive** (to Pair's opposite): a decision that is waiting is handed back with "Go with your recommendation." and recorded **agent decided**. Each switch is recorded in the stage log as **you said** with its time. A decision keeps the label of the mode it was taken in.
- **The controls.** "Choose A", "Choose B" and "Undo" are outlined buttons, "Send my answer" is the primary button, and "Take the wheel" / "Let it drive" is an outlined button beside the current mode, under the task's five steps, so it is in view with **Details** closed. All are focusable with a visible focus ring. The agent's recommendation is a line of its own under the option, "Agent recommends", with its reason quoted in Code.
- **Answering.** `POST /tasks/:id/decision` with `{"decisionId","choice"?,"text"?}`. It returns 409 when nothing is waiting.
- **Blocked.** A tool call refused for permission (a command outside its allowlist, a Claude permission denial or "requires approval" result, including a compound command refused as a whole ("The following parts require approval"), a Codex approval) is recorded `blocked`, not `failed`, whatever command it holds, and is never counted as a failed check. A refused compound command and the same command retried on its own are listed once. It shows in "Worth a look" ("1 step was blocked: the agent did not have permission, so it did not happen" in Plain; "Blocked, no permission: …" in Code), and is not counted in "N checks failed". Canvas does not grant the permission or resume the run; the note names what was refused.
- **Review.** The review lists every decision with who decided (**you said** or **agent decided**), the mode and the time. Agent mode never accepts, merges or publishes: a run ends in review, and acceptance stays yours.
- **Plain.** Plain shows the agent's plain lines for a question and its options, labelled "agent said". Canvas's own plan question has no label. A missing plain line shows "No plain line was written for this choice."
- **Notices.** Canvas has no desktop notification, so an Agent-mode run that finishes, fails or is blocked shows an in-page notice (`#mode-notice`), for the task you have open.
- **Not built.** Replay does not yet pause at decision points. There is no control to grant a blocked permission and resume.

### Every MCP host, not just Claude Code

Claude Code reaches the canvas through a prompt hook. Any other MCP host (Cursor, VS Code, Claude Desktop, Codex) reaches it through solumbe's own MCP server: set `SOLUMBE_CANVAS_URL=http://127.0.0.1:7801` and `SOLUMBE_HOST=<label>` in that host's solumbe entry, and each request-bearing tool call arrives as `{ request, source: <label>, tool }`. Each run shows its host as a badge and the tool on its `received` stage. solumbe's [MCP guide](https://github.com/BASHBOP/solumbe/blob/main/docs/02-mcp-agent-workflows/README.md#realtime-canvas-and-model-routing-opt-in) has the configs.

An agent usually asks several tools about one request in a turn, so an identical request inside 60 seconds is folded into the run already showing it (`"duplicate": true` and that run's `id`), and `/health` counts them under `stats.deduplicated`. A request typed into the canvas itself is never folded: whoever typed it means to run it again.

### The request read (`--online`)

`serve --online` lets the route stage call TypeSafe's Jev when `TYPESAFE_API_KEY` is set, and `/health` reports `online`. solumbe folds three more questions into that same call: what kind of work the request is, which solumbe tool answers it, and whether each ranked file matters. The route row shows them (`read: intent add 1, tool context_pack 0.37 (unsure), 1 file judged irrelevant`), and hovering it lists every file's score. The read is reported and never scored. An answer under its confidence floor is marked unsure, not hidden. It needs an solumbe that asks the read; an older one simply shows none.

### Three constraints, because this listens on a socket

1. **It binds `127.0.0.1`.** A dev surface with no authentication has no business on `0.0.0.0`, and the flag that changes that says so at the call site.
2. **An ingested event cannot choose the repository.** The repo is fixed when the server starts. Otherwise anything reaching the port could walk solumbe across the filesystem and read back what it found.
3. **Concurrency is bounded.** Each run does real work, so one noisy producer cannot queue the machine into the ground.

## Replay

```bash
node src/cli.js replay .solumbe/canvas.jsonl --speed 1 --serve    # re-run an incident at its real pace
node src/cli.js usage --limit 100                               # solumbe's own usage log, mapped
```

Replaying solumbe's `~/.solumbe/usage.jsonl` is lossy and the mapping says so: that log records a command, an outcome and a duration, and it knows nothing about tier, lane, tokens or cost. Those come back `null`, listed in each run's `notRecorded`, rather than being invented to fill the track.

## What this cannot show

- Whether a model's answer was **correct**. Validation checks shape and citations, never content.
- Anything about a **simulated** lane beyond the fact that it was reached.
- Whether a routing **tier was the right one**. The router is advisory: it has been graded against outcomes (docs/18 in solumbe) and no tier arithmetic has yet been shown to order them.

That last one is the open question, and it is deliberately _not_ solved here. The roadmap item it belongs to, "solumbe uses its own telemetry to improve routing", would have solumbe tuning a heuristic on its own output before any arithmetic has been shown to order outcomes. It needs the treatment `solumbe calibrate` gives the gate: replay history, join to outcomes, measure **regret**, and change a weight as a reviewed code change. The canvas's job is to produce the evidence that backtest will need, not to close the loop on its own.

## Versions and releases

The version follows [Semantic Versioning](https://semver.org). It is written once, in `package.json`; the desktop app reads it from there, and `/health` and `solumbe-canvas --version` report it. A release tag is that version with a `v` in front (`v1.4.0`, `v2.0.0-rc.1`) and nothing else.

What each part means for this package:

| Bump | When | Examples |
| --- | --- | --- |
| **major** | something a caller relies on is removed or changes meaning | an HTTP or WebSocket endpoint, a field of a stage event or of `/health`, a CLI command or flag, the `--repo` handoff between the app and a second launch |
| **minor** | something is added and nothing existing changes | a new endpoint, event field, CLI command or side view |
| **patch** | a fix or an internal change with no new surface | a bug fix, a styling fix, a dependency update |

While the version is `0.x`, a breaking change bumps the **minor** and everything else bumps the patch, as semver allows before 1.0.

To release:

```bash
npm run version:bump -- minor     # or major, patch, prerelease, or an exact version. Writes every file that carries it.
# commit that on a branch, open a pull request, merge it. Then, on the merged main:
npm run version:tag               # tags HEAD as v<version>. Local only.
git push origin "v$(node -p 'require("./package.json").version')"
```

`version:tag` refuses unless the tag would be true: the version files agree, nothing is uncommitted, `HEAD` is exactly `origin/main`, the tag is new, and the version is higher than the newest tag. The Release workflow checks the same thing from its side before it builds anything: a tag that does not match the version in the files fails the run. It then builds the installers into a **draft** release for a person to publish. A tag with a prerelease part (`-rc.1`) is published as a prerelease.

`npm run version:check` is part of `npm run quality`, so a pull request in which one copy of the version has drifted from the others fails CI.

### Signed macOS updates

Build, sign, notarize and publish the universal **Solumbe** app on the release Mac, from the commit being released. The Mac needs the `Developer ID Application: BASHBOP LTD (H4272QZF9P)` certificate in its keychain, a `notarytool` keychain profile named `solumbe-notary`, both Rust targets (`rustup target add aarch64-apple-darwin x86_64-apple-darwin`) and Rosetta, which runs the Intel load checks.

```bash
npm ci
node scripts/fetch-node.mjs universal-apple-darwin   # both Node builds, checked against SHASUMS256.txt, then lipo'd into one
node scripts/fetch-canvas-darwin.mjs                 # the Apple silicon and Intel @napi-rs/canvas packages, checked against the lockfile
export APPLE_SIGNING_IDENTITY="Developer ID Application: BASHBOP LTD (H4272QZF9P)"
env -u APPLE_ID -u APPLE_PASSWORD -u APPLE_API_KEY -u APPLE_API_ISSUER -u APPLE_API_KEY_PATH \
  npm run tauri -- build --target universal-apple-darwin --bundles app --config '{"productName":"Solumbe"}'
app=src-tauri/target/universal-apple-darwin/release/bundle/macos/Solumbe.app
bash scripts/sign-macos-resources.sh "$app"
ditto -c -k --keepParent "$app" src-tauri/target/Solumbe-notarize.zip
xcrun notarytool submit src-tauri/target/Solumbe-notarize.zip --keychain-profile solumbe-notary --wait
xcrun stapler staple "$app"
spctl --assess --type execute --verbose "$app"
bash scripts/publish-macos-update.sh "$app"
```

What each step is for:

- **`fetch-node.mjs universal-apple-darwin`** writes `src-tauri/binaries/node-aarch64-apple-darwin`, `node-x86_64-apple-darwin` and, merged from them, `node-universal-apple-darwin`. Tauri compiles each slice against its own sidecar and bundles the merged one.
- **`fetch-canvas-darwin.mjs`** adds `@napi-rs/canvas-darwin-x64` beside the Apple silicon package that `npm ci` installs, so PDF pages render on Intel Macs too. It loads the canvas under each architecture's Node before it finishes. Run it after `npm ci`, which removes it.
- **The build** signs the app's executables with the Developer ID. Clearing the `APPLE_ID` and `APPLE_API_*` variables stops Tauri notarizing the bundle itself, which Apple would reject: Tauri does not sign the native Node modules bundled as resources.
- **`sign-macos-resources.sh`** signs every Mach-O file under `Contents/Resources` (`skia.darwin-arm64.node`, `skia.darwin-x64.node`) and the Node sidecar with a secure timestamp and the hardened runtime, then re-signs the app with `src-tauri/entitlements.plist`. It fails unless every Mach-O file in the bundle carries the team's signature, a timestamp and the runtime flag, and it loads `@napi-rs/canvas` from the bundle under both architectures.
- **`notarytool submit --wait`** uploads the archive with the credentials stored in the keychain profile and waits for Apple's verdict. Anything other than `Accepted` stops the release: `xcrun notarytool log <submission id> --keychain-profile solumbe-notary` lists the files Apple objected to. **`stapler staple`** attaches the ticket to the app, so Gatekeeper accepts it offline. `spctl` should report `accepted` and `source=Notarized Developer ID`.

The publisher verifies the stapled app, signs the archive with the updater key stored on the release Mac, and publishes a `desktop-update-v<version>` release after both assets are uploaded. Keep the updater signing key backed up in secure storage. Installed apps use its corresponding public key to verify future releases.

## Tests

```bash
npm install
npm run quality   # format:check, lint, typecheck, tests: the whole gate
```

Run the pieces on their own with `npm test`, `npm run lint`, `npm run typecheck` and `npm run format` while working.

The desktop shell has its own checks, run in CI on Linux, macOS and Windows:

```bash
npm run app:node && npm run app:smoke     # the server under the Node the app ships, started and stopped the way the app does it
cd src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

### The contract with solumbe

This package imports solumbe's library files directly (`@bashbop/solumbe/src/lib/*.js`). solumbe publishes no `exports` map and no `main`, so those are **internals, not a supported API**: a rename or a moved file would break the canvas silently, at runtime, in a repository whose own CI never runs these tests.

[`types/solumbe.d.ts`](../types/solumbe.d.ts) declares what this package expects of solumbe, narrowly, covering only the functions the adapter calls. That is the static half. [`tests/solumbe-contract.test.js`](../tests/solumbe-contract.test.js) is the runtime half, and the tripwire. It asserts the imports resolve, the functions exist, and, the part that matters, that what they _return_ still has the shape the adapter reads. When it breaks, solumbe moved: read the diff on solumbe's side and update [`src/adapters/solumbe.js`](../src/adapters/solumbe.js), which is the single file every one of those imports goes through. Do not relax the assertion.

One test in there is not about solumbe at all. `generateRoute` calls Jev whenever `TYPESAFE_API_KEY` is set and `offline` is not explicitly true, so every entry point in this package has to pass `offline` deliberately. If one ever stops, that test fails loudly rather than quietly spending money on every run.

## Local read-aloud

In the task workspace, use **Listen to reason** or **Listen to question** to hear the displayed text, and **Stop speech** to cancel. Canvas requests WAV audio from a local Kokoro service at `http://127.0.0.1:8880/v1/audio/speech`. Set `SOLUMBE_KOKORO_URL` to change the loopback base address or `SOLUMBE_KOKORO_VOICE` to change the default voice (`bf_emma`). The speech model runs separately from the IDE.

**Listen** in Settings turns read-aloud off: the buttons are hidden, anything being read stops, and no text is sent to the speech service. It is on by default, is remembered in this browser and applies to its other tabs. When the service is unavailable, the message offers **Turn off Listen**, which changes the same setting.
