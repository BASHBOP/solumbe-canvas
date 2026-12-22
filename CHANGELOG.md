# Changelog

## Unreleased

## 0.2.12

- **Plan approval respects your whole reply.** “I don’t approve this plan” and “Continue planning” keep the task in planning. Reply “Go ahead” or use the approval button to start edits.
- **Claude Code can only inspect files during plan-only runs.** Shell commands, project scripts and MCP servers are unavailable. This requires a Claude Code CLI that supports `--restricted`.
- **Activity shows pending project checks.** If one of two checks passes and the other hasn’t run, the Check step stays open and shows “1 of 2 passed · 1 pending”.
- **Canvas stops promptly when a browser is still connected.** A connection that was open but unused, or a client that never hung up, could keep the server waiting until it was forced to exit. It now gives open connections one second to finish, then closes them.

## 0.2.11

- **A task opens as a picture, not a page of text.** Five steps (Understand, Plan, Edit, Check, Review) show where it stands, with a map of its files and one line about the selected step. The full timeline and report are under **Details**, closed until you open it. Questions, plan approvals and failed checks still show without it, and **See the plan** opens the plan you are asked to approve.
- **Take the wheel** and **Let it drive** are under the steps, in view with Details closed.
- **More room.** A **View** menu hides Activity, Evidence or the message box, and sets the text size. In a task the message box is one line until you use it, and the smallest text is larger.
- **Claude Code can read your workspace's other projects.** It can read their files and git history, and its edit tools are denied there. This includes ignored files such as `.env`.
- **Before and after screenshots pair up** when they are named `x-before.png` and `x-after.png`.
- **“npm test passes” is linked to its check.** A criterion that names an npm check shows that check's result without a link by hand.
- **Only your prompts are listed.** Subagent reports and other messages Claude Code writes for itself no longer appear as requests.

## 0.2.10

- **Choose the agent in the message box.** An **Agent** menu lets you start Codex, Claude Code, Copilot or Cursor straight away; before, only Codex had a shortcut. New tasks use your last choice, and a follow-up stays with the agent that last worked on the task unless you pick another. **Go ahead with this plan** now starts whichever agent wrote the plan.
- **Good attachments are no longer rejected on a busy computer.** Word, Excel and PDF files could be refused as “unreadable or corrupt” when the reader was slow to start.

## 0.2.9

- **Choose the model.** A **Model** menu sits next to the agent when you start a run, and beside **Start with Codex** in the message box. **Automatic** is the default and works as before: Codex uses the model in its own settings, and Solumbe picks Haiku, Sonnet or Opus for Claude Code. Your choice is remembered for each agent. Copilot and Cursor still choose their own model, so they show no menu.
- **"Don't write code yet, show me your plan" is now obeyed.** Before, the agent wrote its plan and Canvas then told it to make the change anyway. Now such a run is read-only and ends with the plan: the task shows **Plan ready** under Needs you, and nothing is edited until you press **Go ahead with this plan** or say so. Anything else you write updates the plan. It works for the first request, a follow-up, and a message sent while the agent is still planning. The approved plan goes to the agent with the next attempt. Canvas recognises fixed phrases such as "plan only", "don't write code yet" and "wait for my approval"; quoted text is ignored. A read-only Claude Code run no longer has its edit tools.

## 0.2.8

- **The workspace is rebuilt around one task.** The activity (Understand, Plan, Edit, Check, Review) and its evidence are now side by side, where before they were separate tabs. There is one message box: it goes to the running agent, or into the next attempt, and a question from the agent takes its place. Checks have their own tab, the changed file's diff opens under the file list, tasks are grouped as Needs you, Running and Done, and Accept is in the header as soon as checks pass. Code map and Help moved to the sidebar, and task actions to the ••• menu. Gradients, blur and shadows are gone. On a narrow window it is still one column with tabs.
- **Before and after screenshots.** A task that changes the interface gets a **Screens** tab, and its review opens there when there are screenshots. The agent is asked to capture each affected screen before its first edit and again when it finishes. Drag the divider, use the arrow keys, or view the two side by side. A missing before screenshot is reported, never made up. You can point the agent at a screen. These images stay out of the pull request.
- A **Listen** switch in Settings turns read-aloud off, for when you have no local Kokoro server: the Listen buttons are hidden, anything being read stops, and nothing is sent to the speech service. It is on by default. When the server is unavailable, the message also offers **Turn off Listen**.
- **Agent and Pair modes.** A run now has a mode, chosen when you launch it: **Agent** (the default, what you had before) or **Pair**. In Pair, the agent stops at each decision and waits for you: when its plan has two or more options, Canvas asks "Which way should the agent go?" with one choice per option, the agent's pick marked as its recommendation, and a box for your own words. The edit turn then follows your choice, recorded as "you said". The agent can also be asked to raise a decision of its own mid-run. In Agent, nothing waits: the agent's choice is recorded as "agent decided". **Take the wheel** and **Let it drive** switch mid-run, and each switch is recorded with its time. A choice the agent made before you took the wheel shows **Undo**, which asks the agent to reverse it. A message you send while Canvas waits is held and goes with your answer. With no answer in 15 minutes the run stops as "Stopped: waiting for your decision", and you can answer later to start a new attempt. Only Claude Code and Codex in the desktop app can pause; the other agents say so. The review lists every decision with who made it, the mode and the time, and Agent mode never accepts, merges or publishes. Plain shows the agent's plain lines for each question, labelled "agent said". A step the agent had no permission for is now shown as **blocked**, not failed, and no longer counts as "1 check failed", including a compound command Claude Code refused as a whole; that and its retry on its own are listed once. The choices, "Send my answer" and Take the wheel / Let it drive are buttons, and the agent's recommendation is a line of its own. An Agent-mode run that finishes, fails or is blocked shows a notice in the page, because Canvas has no desktop notification yet. Not yet built: replay pausing at decisions, and granting a blocked permission and resuming. Screenshots are in `docs/screenshots/agent-mode/`.
- The website has moved to its own repository, [BASHBOP/solumbe-canvas-site](https://github.com/BASHBOP/solumbe-canvas-site). The README links to it, and local copies of the site in `sites/` are now ignored.
- A **Plain** and **Code** switch on the run timeline and the live edit view. Code is the default and what you had before. Plain shows what the agent said in plain words: the problem, each plan option as an outcome, one line per change, and a closing summary, each labelled "agent said". Canvas asks the agent to write these beside its technical lines (`plain problem:`, `| plain:` on an option and on an edit reason, and a final `plain:` line). Canvas never writes one for it: a missing line shows "No plain line was written". The Check phase shows Canvas's own count ("0 checks passed. 1 failed."), labelled "Canvas counted". Plain shows no file names, line numbers or diff markers until you press a plain line, which opens the exact code it describes. A "Worth a look" list in both readings says, in plain words in Plain, which check failed, which changes had no check run after them, which files Solumbe flagged, and whether the agent edited before its plan. Reply on a plain line sends your message anchored to it, marked as sent from Plain, and the agent is asked to answer in plain words. Listen reads the plain line in Plain and the technical reason in Code. The choice is remembered. Screenshots are in `docs/screenshots/plain-reading/`.
- The plan is now a turn of its own for Claude Code and for Codex in the desktop app (or with `SOLUMBE_CODEX_LIVE=1`). The agent is first asked only for the plan and told not to edit; when it answers, Canvas sends "Now make the change, following your plan." and the run carries on. Before this, Claude Code usually skipped the plan and the run timeline said "No plan was written". If the agent writes no readable plan, the change is still made and the timeline says so. If it edits during the planning turn, the timeline says that. The Plan phase shows "planning turn" beside a plan written that way. Copilot, Cursor, `codex exec` and read-only consultations are unchanged, and `SOLUMBE_PLANNING_TURN=0` turns the planning turn off. A message you send while the agent is planning is saved at once and shows "Waiting for the plan. It goes to the agent with the edit turn.", then Delivered and Answered as usual. Screenshots are in `docs/screenshots/planning-turn/`.
- Tokens for a Claude Code run that took more than one turn now add up across the turns; before, only the last turn's were shown.
- A read-only run (an "ask before editing" consultation) is no longer asked to write a plan, and its run timeline says "This was a read-only consultation, so no plan was asked for" instead of "No plan was written".
- A plan the agent writes after the 400-step display limit is still kept and shown in the run timeline. It is stored as a short step of its own, at most 20 of them, so the limit on ordinary steps still holds.
- Run timeline screenshots for a run with no plan, a plan with one option, a reply anchored to a plan option, and the disagreements with Solumbe's ranking are in `docs/screenshots/plan-phases/`.
- Secrets are hidden before they reach the screen, the stage log, replay or read-aloud: `.env`-style assignments (`API_KEY=…`), private key blocks, tokens with a known prefix, long random strings next to a secret word, credentials in URLs and `Authorization` headers. The key stays, so the line still reads (`API_KEY=[hidden]`). The files themselves and what the agent reads are unchanged. A `.env`, `.pem`, `.key` or SSH key file shows "Secret file, contents hidden" instead of its lines in the live edit view, the edit history and the file view.
- Agent text is shown as plain text: terminal escape codes, hyperlinks and control characters are removed from it before it is displayed, stored or read aloud.
- Presentation mode, in Settings, hides more while you share your screen: email addresses, any long random string, and your home folder (`/Users/you/…` shows as `~/…`). It is off by default and applies to this window only.
- The live edit view shows the agent's reason in a margin beside the code instead of between its lines, so a statement is never split. On narrow screens the reason sits below the code. The reason is labelled "agent said", and says whether a test or check was recorded after the edit: which command passed or failed, or that none was recorded. It does not say the claim is true.
- When the agent edits a patch file, the live edit view shows the change as it lands in the target file, with that file's name and line numbers and added and removed lines marked. "Show raw patch" switches back to the patch text.
- Long lines wrap in the file view, the diff, and the edit and live edit views instead of scrolling sideways. Each wrapped line stays beside its own line number.
- Settings lists each coding agent: whether it is installed, its version, whether it is signed in, and what it may do in its worktree. The suggested agent shows the same note and warns when the agent is missing or signed out without a session key. Cursor's sign-in is not checked, because its status command starts a login.
- The universal macOS app includes the Intel build of the PDF renderer's canvas, so PDF pages render on Intel Macs. The release steps sign the bundled native modules, which Apple's notarization requires, and build the universal Node runtime without manual steps.
- You can message the agent about what you are looking at. Choose a line number in the live edit view or the edit replay, Reply on a reason, or Comment on a project check result, and the message is saved to the task with that anchor. A coding agent cannot take messages while it runs, so each shows "Next attempt", and goes into the next attempt's prompt, quoted, with what it is about, for Claude Code, Codex, Copilot and Cursor. It then shows "Sent with attempt N". Messages are kept in the stage log and cannot be edited or deleted.
- The message endpoint (`/tasks/<id>/steering`) refuses a page on another site, a rebound `Host` and a request that is not JSON, as the request endpoint does. Text copied from a file into a message's anchor is masked before it is stored.
- Messages reach Claude Code while it works. Canvas now keeps Claude Code's input open for the run, so a message you send is written to it at once and shows "Delivered", with the attempt it went to. When the agent takes it and says something next, the message shows "Answered" and the agent's next message appears beneath it. A message the agent never answers stays "Delivered, no reply". Codex takes messages live in the desktop app (or with `SOLUMBE_CODEX_LIVE=1`). GitHub Copilot and Cursor can't, so their messages still go into the next attempt, and the panel says which applies to the agent you are using. The send button says "Send" when the agent takes messages live.
- The agent's input is closed when the run should end: after its last result, on Stop agent, on an error and at the timeout, so it never waits forever. A message sent after that goes into the next attempt. The steering endpoint keeps its cross-site and rebound-Host guard, and a refused request never reaches a running agent.
- The Linux AppImage builds again: the release workflow packages only the glibc build of the PDF renderer's canvas, which stopped the 0.2.7 release.
- Task storage moves to schema 6 to record each message's delivery. Existing messages are kept as they were.

## 0.2.7

- Launch tasks and runs with GitHub Copilot and Cursor, beside Claude Code and Codex. Copilot can read, edit and run the project's checks, and can take a read-only decision. Cursor uses Grok Build's `grok` CLI when it is installed and the legacy `cursor-agent` otherwise.
- A web page open in your browser can no longer send the canvas a request, open its WebSocket, or read the event stream, the stage log or `/health`. With auto-launch on, such a request could start a coding agent. Local tools (curl, the prompt hook, solumbe's canvas tap) send no Origin and work as before.
- Bundle Solumbe 4.14.1 for repository analysis and the fallback MCP server.

## 0.2.6

- Follow live agent edits at a chosen speed, see an existing reason beside its matching line, and answer a task decision before implementation.
- Configure session keys for Codex, Claude, and TypeSafe. The macOS pilot guide covers credential handling, live review, and optional local Kokoro read-aloud.

## 0.2.5

- Show a steady red workspace border for critical repository findings and amber for high-severity findings. Open Reports to inspect the finding and rerun the scan.

## 0.2.4

- On macOS, check the private GitHub release feed for signed updates and offer to install and restart.
- Bundle Solumbe 4.14.0 for repository analysis and the fallback MCP server.

## 0.2.3

- Apply the Solumbe wordmark, desktop icon, and favicon.
- Use the tested light and dark palette across the workspace and diagnostics, with clearer keyboard focus and status icons.

## 0.2.2

- The desktop app is now Solumbe IDE. Its bundle identity and task history carry through the upgrade.
- The task workspace has a focused composer, clearer task status, and reduced-motion-aware transitions.
- The app skips an incompatible Canvas server on the default port so the upgraded workspace can start.

## 0.2.0

- Canvas opens on a task workspace with Activity, Changes, and Context tabs and a system, light, or dark appearance. The stage dashboard is available at `/diagnostics`.
- Tasks, acceptance criteria, conversations, and execution attempts persist in a local SQLite database. Settings includes backup and history export. Existing stage logs can be imported as unassigned observations.
- Follow-ups continue in the task worktree. Canvas records project checks against the reviewed content and requires explicit human acceptance to complete a task.
- Standalone serving requires Node 22.23.3 or later. The desktop app includes its own runtime.
