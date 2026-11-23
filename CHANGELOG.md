# Changelog

## 0.2.0 (unreleased)

- Canvas opens on a task workspace with Activity, Changes, and Context tabs and a system, light, or dark appearance. The stage dashboard is available at `/diagnostics`.
- Tasks, acceptance criteria, conversations, and execution attempts persist in a local SQLite database. Settings includes backup and history export. Existing stage logs can be imported as unassigned observations.
- Follow-ups continue in the task worktree. Canvas records project checks against the reviewed content and requires explicit human acceptance to complete a task.
- Standalone serving requires Node 22.23.3 or later. The desktop app includes its own runtime.
