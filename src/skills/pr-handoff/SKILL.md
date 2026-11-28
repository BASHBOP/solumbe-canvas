---
name: pr-handoff
description: Prepare and review a Solumbe IDE task for a human-approved GitHub draft pull request.
---

## Pull request handoff

When preparing changes for review or answering a PR request:

- Inspect the branch, working-tree diff, and untracked files. Check the scope against the task and flag unrelated edits, generated files, or sensitive material. Keep credentials out of reports and screenshots.
- Review behavior and regression risk first. Reference the affected paths, explain the user-visible change, and identify missing coverage or unresolved findings. Use the Solumbe review tools when available.
- Run the repository's lint, type checks, and tests when available. Record the commands and their actual outcomes. Identify anything missing, skipped, failed, or run against an earlier snapshot.
- Give the reviewer a concise PR title, change summary, validation results, and outstanding risks. Include relevant UI evidence for a visual change.
- Do not commit, push, open, or merge from the coding agent. A reviewer can choose **Open PR** in the IDE. The IDE validates the snapshot and publishes a draft only after the required checks pass. Report a PR as opened only when GitHub returns its URL.
- For an existing PR, distinguish local validation from hosted CI and human review. Verify the current head, required checks and unresolved review threads before describing it as merge-ready. When that evidence is unavailable, say so.
