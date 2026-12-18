# Pair programming view

Status: proposal, not implemented. Written 2026-12-17 against `main` at `a727b1d`.

## The idea

Watching an agent work should feel like sitting beside a pair programmer: the agent drives, you navigate. A good driver talks before typing. They say what they read, what they think is wrong, which ways they could fix it and which one they are taking. Then they type, and they check the result. The navigator can stop them at any point, point at a line and say "not there", and get an answer.

Today's live edit view shows the typing. This proposal adds the thinking before it, the checking after it, and a way to talk back.

## Who it's for

Two kinds of people watch a run, and both should enjoy it.

- **Developers** want the code: the real file and lines, the diff, the commands and test output, and a way to point at a line and say "not there".
- **Non-developers** (founders, product managers, designers, support) want to know what is changing and why, in the product's terms, whether it is safe, and what they are being asked to decide. They should never have to read a diff to follow a run or steer it.

The view has two readings of the same run, switched with **Plain** and **Code**:

|  | **Plain** | **Code** |
| --- | --- | --- |
| Understand | "Customers who lose a booking slot are still charged commission." | Files read, Solumbe's ranked files, the agent's problem statement. |
| Plan | The options as outcomes: "A: stop it at sign-up. B: stop it when payment settles." | The same options, with the files and functions each touches. |
| Type | One line per change: "Payments now skip commission when the slot was taken." | The edit in the real file, with margin reasons. |
| Check | "3 checks passed. Nothing checked that refunds still work." | Commands, exit codes, test names, fingerprints. |
| Decisions | Asked as a question with plain choices. | The same question, with the code each choice leads to. |

Rules for the plain reading:

- **It is the agent's own summary, labelled _agent said_.** Canvas asks the agent to write each plain line alongside its technical one. Canvas does not paraphrase code itself, so nothing on screen is an invention of the viewer.
- **It never hides risk.** Unchecked claims, blocked steps, failed checks and Solumbe risk flags show in both readings, in plain words in **Plain**. Simpler wording must not make a change look safer.
- **Every plain line opens its code.** Tapping a plain line shows the exact change it describes, so a developer reviewing later can check the summary against the code.
- **Anyone can steer in their own words.** A message in **Plain** ("don't charge them at all") goes to the agent like any other, anchored to the plain line it answers. The agent replies in plain words in **Plain** and technically in **Code**.
- **No jargon by default in Plain.** No file paths, function names or diff markers unless the user opens the code.

The agent writes its plain lines as `plain problem: …`, `| plain: …` on an option and on an edit declaration (`path:line — reason | plain: …`), and a closing `plain:` line; `docs/reference.md` has the form. **Plain** defaults to **Code** until the open question below is settled. Decision questions in plain words are built with step 7 (decision points exist from there).

The same rules apply to speech: **Listen** reads the plain line in **Plain** and the technical reason in **Code**.

## What the live edit view does today

- `public/live-edit-view.js` replays an edit at a chosen speed with the surrounding file, highlights the current line, and shows an **Agent's reason** balloon. **Listen to reason** reads it aloud, through the local Kokoro server when one is set up (`src/kokoro.js`, which only talks to a loopback address).
- Reasons come from the agent's own messages. The agent declares a line before it edits it, as `file:line — reason`. `src/live-edit.js` turns a declaration into a **planned edit** (`phase: "planned"`), and `src/agents.js` keeps the declared text with the step (`declarations`).
- **Pause display** pauses the replay, not the agent. Stopping the agent is a separate action (`cancel` in `src/agents.js`, which sends SIGTERM to the agent's process group).
- The task has one composer, **Add instructions to this task…**. A message sent there is saved to the task (`tasks.message` in `src/tasks/service.js`). It reaches the agent only when a follow-up attempt starts. The running agent never sees it: `src/agents.js` writes the prompt to the agent's stdin and closes it at once.
- A task can wait on a decision before implementation (0.2.6). That is the only point where the user can steer a run before it ends.
- Nothing in `src/` or `public/` masks secrets. File contents, commands and command output reach the screen, the stage log and speech as the agent produced them.

### What goes wrong in the screenshot

The screenshot that prompted this was a planned edit at line 1770 of `evidence/event-linked-vendor-booking-api.patch`.

- The reason balloon sits between `const commission =` and `Math.round(…)`, splitting the statement the reader is trying to follow.
- The reason restates the change ("clear the outstanding balance after verified Stripe settlement"). It does not say why this approach, or what else was considered.
- "Verified Stripe settlement" reads as a fact. Nothing on screen says whether anything verified it.
- The file being edited is a patch, so the reader sees patch line numbers and `+`/`@@` markers instead of the code the patch changes.
- The only way to respond is the general composer at the bottom, and what is typed there waits for the next attempt.

## The four phases

A run is shown as four phases on one timeline. Each phase shows only what was actually recorded, labelled with where it came from (see [Provenance](#provenance)).

| Phase | What the agent shows | Where it comes from today | What is missing |
| --- | --- | --- | --- |
| **Understand** | What it read, and the problem in its own words. | Solumbe context (ranked files, impact), the agent's first messages, Read/Grep/Glob tool calls. | A prompt instruction asking the agent to state the problem before editing. |
| **Plan** | Options it considered, the trade-off of each, the one it chose and why, and the files it expects to touch. | The pre-implementation decision (0.2.6) and the agent's planning messages. | A structured plan block the agent is asked to write, and a check of its expected files against Solumbe's. |
| **Type** | Each edit in the real file, with its reason in the margin, tied to the plan step it carries out. | Live edits, declarations and edit receipts (`src/edit-receipts.js`). | Margin layout, and a link from each edit to its plan step. |
| **Check** | What it ran, what passed or failed, and what it would still worry about. | Bash tool calls, project checks recorded against a fingerprint, convergence and review gate. | A closing "what I'd still check" message. |

The phases are a reading of the event stream, not separate states the agent must pass through. An agent that skips planning shows an empty **Plan** phase labelled "No plan was written". Canvas never writes one for it.

### Layout

```
┌ timeline ──────────────────────────────┐┌ code ───────────────────────────────┬ margin ──────────────┐
│ ● Understand  read 6 files              ││ 1769  const amount = balance ? …    │                      │
│ ● Plan        2 options · chose B   ▸   ││ 1770  const commission =            │ ◆ Plan step 2        │
│ ◉ Type        edit 3 of 5               ││ 1771    Math.round(amount * …);     │ Keep the charge for  │
│ ○ Check                                 ││ 1772 + const lostSlot = …           │ receipts. agent said │
│                                         ││                                     │ unchecked            │
│ live run is 2 steps ahead ▸ jump        ││                                     │ [Reply]              │
└─────────────────────────────────────────┘└─────────────────────────────────────┴──────────────────────┘
┌ conversation ─────────────────────────────────────────────────────────────────────────────────────────┐
│ You on line 1772: "Do this at enrolment, not at settlement."      delivered · agent replied ▸          │
│ Message the agent…                                                                                      │
└───────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- Code and reasons never share a column. A reason sits in the margin beside its line, so a statement is never split.
- An edit to a patch file is shown as the change it makes to the target file, with that file's line numbers. The raw patch stays one click away.
- The timeline shows how far behind the live run the replay is, with a way to jump to the present.

## Two-way: the conversation

The composer becomes a conversation with the running agent, like the chat box a pair programmer would use. Everything the user says and everything the agent says back sits in one thread. Any message can be anchored to what it is about:

- a line of code: "not here";
- a reason in the margin: "why not use the existing helper?";
- a plan option: "take option A";
- a check result: "this test is flaky, ignore it".

An anchored message shows in the thread with its anchor ("You on line 1772"), and as a marker on the anchor itself. The agent's reply is threaded under it, so a margin reason can turn into a short discussion in place.

### Delivery is shown, not implied

A message can be in one of these states, and the thread shows which:

| State            | Meaning                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| **Queued**       | Saved to the task. The agent has not received it.                                              |
| **Delivered**    | Written to the running agent's input.                                                          |
| **Answered**     | The agent replied in the thread.                                                               |
| **Next attempt** | The agent cannot take input while it runs, so the message goes into the next attempt's prompt. |

Live delivery needs the agent's input kept open for the whole run instead of closed after the prompt.

- **Claude Code:** `--input-format stream-json` already carries the first message, and can take further user messages over stdin.
- **Codex:** the live mode runs `codex app-server`, which takes new input during a turn.
- **Copilot and Cursor:** no live input is known yet. They get **Next attempt**.

Each of these must be confirmed against the CLI before the state is offered. Until an agent's live delivery is tested, its messages are **Next attempt**, and the UI says so.

When a message changes the plan, the agent should say so in the thread ("Switching to option A, the edit at line 1772 will be undone"). A steer the agent did not acknowledge stays visibly unanswered.

## Modes: pair or agent

Pairing is not always what the user wants. For a routine change, or one the user will review at the end anyway, they should be able to let the agent run on its own. Each task has a mode:

|  | **Pair** | **Agent** |
| --- | --- | --- |
| Decision points | The agent waits for the user's choice. With no answer, the run stops. | The agent takes its own choice, records it as a decision it made, and carries on. |
| Replay | Follows the live run at the chosen speed and pauses on decision points. | Off by default. The timeline fills in as the run goes, and can be replayed afterwards. |
| Messages | Delivered live where the agent supports it. | Still delivered. The user can steer at any time, but the agent does not wait for them. |
| Notifications | None needed, because the user is watching. | One when the run finishes, fails or is blocked, in plain words. |

Agent mode changes who decides during the run. It does not change anything else:

- **The agent's permissions are the same in both modes.** Agent mode does not widen the launch arguments. When the agent needs something outside them, such as a new command, network access, or a file outside the worktree, the run records it as **blocked** and that step does not happen. The user can grant it and resume, or end the run.
- **The record is the same.** Every phase, reason, decision and check is recorded as in Pair mode. A decision the agent took for itself is labelled _agent decided_, so a review can find each one.
- **Acceptance is the same.** The run ends in the same review, checks and explicit acceptance as a paired run. Agent mode never merges, publishes or accepts anything on its own.

The mode is chosen when the task launches and can be switched during the run:

- **Take the wheel** (agent to pair): the agent waits at its next decision point. A choice it already made stays made, and is shown with an option to undo it.
- **Let it drive** (pair to agent): a decision the agent is currently waiting on is handed back to it.

Switching is recorded in the stage log as a _you said_ event with its time, so the record shows which decisions were made under which mode.

## Principles

These are requirements. Each lists what it means in practice.

### Truth

1. **Every shown thought has a source.** Each item is labelled _agent said_, _tool ran_, _test checked_, _Solumbe inferred_, _agent decided_ or _you said_. A step with no recorded reasoning shows a gap. Canvas never generates reasoning to fill one.
2. **A reason is a claim.** When a reason asserts something checkable, such as "after verified settlement", the margin shows whether anything checked it: a test that ran, a type check, or _unchecked_. Canvas does not decide whether the claim is true. It shows whether any evidence was recorded.
3. **The navigator gets an independent view.** Solumbe's risk flags and predicted files sit beside the agent's own plan. Where the two disagree, for example the agent edits a file neither predicted, the timeline marks it. A pair works because the navigator does not only listen to the driver.
4. **Only real alternatives.** **Plan** shows the options the agent wrote down. If it wrote one, the phase says "one option considered". Canvas does not stage a debate.

### Security

5. **Agent output is untrusted.** Reasons, messages, file contents and command output can carry prompt injection, HTML, terminal escape codes or misleading links. All of it goes in through `textContent`, as `public/diff.js` already does. Links in it are shown as plain text, never made clickable or opened automatically. Escape codes are stripped before display. Speech reads the same plain text.
6. **Secrets are masked before display.** Values that look like secrets (`.env` assignments, private keys, tokens with known prefixes, high-entropy strings next to `key`, `token`, `secret` or `password`) are masked before they reach the screen, the stage log, replay or speech. The agent still sees the real file, because masking is for display only. Files the repository marks as secret (`.env*`, `*.pem`, `*.key`) are shown as "secret file, contents hidden". A **presentation mode** for screen sharing masks more aggressively and hides absolute paths.
7. **Steering is privileged.** A message that reaches the agent can make it run commands, so the endpoint takes the same guard as `/ingest`: JSON content type, loopback `Host`, no cross-site `Origin` (`refuseCrossSite`). Shared and review views are read-only and cannot steer. Text from GitHub reviewers, other agents or files is information until the user promotes it into a message, and a promoted message is shown as quoted.
8. **Permissions are visible.** The session header shows what the agent may do, from the same launch arguments the agent status page reads (`src/agent-status.js`). Anything outside that, such as a new command, network access or a file outside the worktree, is shown as a decision point for the user, never only as a line in the replay.

### Control

9. **Replay is not the present.** When the replay is behind the live run, the timeline says by how much. A decision or steer applies to the agent's current state, and the UI never offers to approve or reject a step that has already happened.
10. **Decision points really stop the agent.** In Pair mode, when the agent asks the user to choose, it waits. If nobody answers, the run stops. It does not carry on with a default. In Agent mode, it chooses for itself, and the choice is recorded as _agent decided_. Neither mode lets the agent act outside its permissions. **Pause display** and **Stop agent** stay separate and clearly named.
11. **The evidence trail is append-only.** Every message, with who sent it and when, goes into the stage log beside the agent's events. Each shown reason links to the final diff. A reason whose code was later changed or reverted is marked as such, so a stale explanation never looks current.

### Privacy and calm

12. **Local by default.** Code, reasons and conversation stay on the machine. Read-aloud uses the local Kokoro server, and nothing is sent to a cloud voice. Any cloud summary of a run is opt-in and names where the text goes.
13. **No persuasion by performance.** The typing effect is optional, respects `prefers-reduced-motion`, and can always be skipped to the result. Uncertainty the agent states is shown, not smoothed over. Narration must not make a weak change feel sound.

## Provenance

Every item on the timeline carries one source label.

| Label            | Meaning                                                               | Examples                                     |
| ---------------- | --------------------------------------------------------------------- | -------------------------------------------- |
| agent said       | Text the agent wrote. A claim, not evidence.                          | Messages, declarations, plan options         |
| tool ran         | A tool call and its recorded result.                                  | Read, Edit, Bash with exit code              |
| test checked     | A project check recorded against the task's fingerprint.              | `npm test` passed at fingerprint X           |
| Solumbe inferred | Deterministic analysis, or labelled model advice.                     | Context pack, change impact, convergence     |
| Canvas counted   | A count Canvas made of recorded steps, shown in **Plain**.            | "0 checks passed. 1 failed."                 |
| agent decided    | A choice the agent made for itself at a decision point in Agent mode. | Took option B because tests already cover it |
| you said         | The user's own messages and decisions.                                | Steers, approvals, mode switches             |

A reason's "checked" marker only counts _tool ran_ and _test checked_ evidence. _Agent said_ never verifies _agent said_.

## Out of scope

- Generating explanations for edits the agent did not explain.
- Hidden model reasoning the agent's CLI does not expose. Where a CLI exposes a reasoning summary, it is shown as _agent said_, labelled as a summary.
- Multi-user pairing. The navigator is the local user. Remote collaborators stay read-only.
- Changing what agents are allowed to do. This view shows permissions and asks for decisions, but the launch arguments stay the source of truth.

## Plan

1. **Margin and real files.** Move reasons into a margin beside their line, and show patch-file edits as the change to the target file. Add source labels and the "checked" marker. No agent changes.
2. **Secret masking and untrusted rendering.** One masking module used by the live view, the stage log writer, replay and speech, with tests for each pattern and for presentation mode. Escape codes stripped.
3. **Anchored messages, Next attempt delivery.** Anchors on lines, reasons, plan options and checks. Messages go into the next attempt's prompt with their anchors, which works for every agent.
4. **Live delivery for Claude Code and Codex.** Keep stdin open for the run and deliver messages as they are sent, behind the cross-site guard, with delivery states. Confirm each CLI's behaviour first.
5. **Understand and Plan phases.** Ask agents for a short problem statement and a plan block before editing, and compare the plan's files with Solumbe's.
6. **Plain reading.** Ask agents for a plain line beside each technical one, add the **Plain** and **Code** switch, and plain decision questions. It depends on the phases from step 5.
7. **Agent mode.** _Built._ Per-task mode at launch, switching during the run, _agent decided_ labels, blocked steps and the finish notification. It depends on decision points from step 5. Built with the user's decisions: a new task starts in Agent, and a Pair decision waits 15 minutes. Not built: replay pausing at decision points, and a control to grant a blocked permission and resume (a blocked step is recorded and named). See "Agent and Pair modes" in `docs/reference.md`.

Each step ships on its own and is useful without the next.

## Acceptance

- A planned edit with a reason never splits the code it explains.
- An edit to a `.patch` file shows the target file's line numbers.
- A reason that claims verification with no recorded test shows _unchecked_.
- A run with no plan messages shows "No plan was written", and no generated plan.
- `API_KEY=sk-…` in a file the agent reads is masked on screen, in the stage log, in replay and in speech. The agent's own read is unchanged.
- An agent message containing `<img src=x onerror=…>` or an escape sequence is displayed as inert text.
- A steering request with a cross-site `Origin`, or a rebound `Host`, is refused and never reaches the agent.
- A message sent to a Copilot run shows **Next attempt**, and appears in the next attempt's prompt with its anchor.
- With the replay behind the live run, the user cannot approve or reject a step the agent already finished.
- In Pair mode, a decision point with no answer stops the run instead of continuing.
- In Agent mode, the same decision point is taken by the agent, labelled _agent decided_, and listed in the review.
- In Agent mode, a step that needs a permission the agent lacks is recorded as blocked and does not run.
- An Agent-mode run ends at review and explicit acceptance. It never accepts, merges or publishes on its own.
- Switching mode during a run is recorded with its time, and a decision taken before the switch keeps the label of the mode it was taken in.
- In **Plain**, a run with a failed check or an unchecked claim says so in plain words, and shows no file paths or diff markers until a line is opened.
- Every plain line opens the code change it describes, and a step the agent gave no plain line for shows a gap, not a Canvas-written summary.

## Open questions

- Should a steer interrupt the agent's current tool call, or wait until it finishes? Interrupting is closer to pairing, but can leave a half-written file.
- ~~How long should a decision point wait before stopping the run, and should that be per task?~~ Decided: **15 minutes**, a manager option (`waitLimitMs`), not per task. On timeout the run stops as "Stopped: waiting for your decision" and a later answer starts a new attempt that carries the decision. The run timeout counts agent time only and is paused during a wait.
- ~~Which mode should a new task start in: always Pair, the last mode used in the repository, or a setting?~~ Decided: **Agent**, today's behaviour. The mode select defaults to Agent and remembers your last pick on this machine, so after you choose Pair it stays Pair until you change it.
- Should **Plain** be the default for someone who has never opened the code view?
- Should Agent mode be offered for an agent whose sign-in or install is not ready on the agent status page?
- Should presentation mode be automatic when the screen is being shared, where the OS can tell?
- Where a CLI offers a reasoning summary, is showing it worth the risk that users read it as the full reasoning?
