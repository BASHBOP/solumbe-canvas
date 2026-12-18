# Solumbe Canvas

Solumbe Canvas is a desktop workspace for running coding agents and reviewing their changes. Give an agent a task in its own Git worktree, inspect the diff, and run the project’s checks before accepting the result. [Solumbe](https://github.com/BASHBOP/solumbe) supplies the repository context.

[Getting started](https://solumbe-canvas.nimblegrebe64.chatgpt.site/docs/getting-started/) · [Desktop releases](https://github.com/BASHBOP/solumbe-canvas/releases) · [Canvas reference](docs/reference.md)

![Sample live edit in Canvas Activity showing the SameSite cookie change and follow-up composer](docs/media/solumbe-ide-walkthrough.gif)

## Install the desktop app

Download an installer for your operating system from [Releases](https://github.com/BASHBOP/solumbe-canvas/releases). The 0.2.5 installer is named **Solumbe IDE** and includes Node.js. On macOS, open the DMG and drag the app into Applications. Choose **File → Open Repository…** and select a local Git checkout. To run an agent, install and authenticate its CLI first. Agent execution on Windows is unverified for this release.

## Run your first task

1. Choose **New task**. Try “Add the existing test command to the README.” Use a repository that already has a test script.
2. In desktop 0.2.5, choose **Start task**, inspect **Context**, then choose **Set run criteria**. Enter “Only the README changes” and “The documented command matches the test script.” Save the criteria, select an available agent, and start it. On the current source branch, you can enter criteria in the composer and choose **Start with Codex** or **Prepare only**.
3. Open **Changes**, read the diff, and choose **Run project checks**. If a check fails, read its output and request a revision in the same task.
4. When the current changes pass and satisfy your criteria, choose **Accept changes** to record your review. Opening or merging a GitHub pull request is a separate action.

## Run from source

Use Git and Node.js 22.23.3 or newer. From the root of this repository:

```sh
npm ci
node src/cli.js serve --repo /path/to/your/git-checkout --agents
```

Open <http://127.0.0.1:7801>. For a desktop development build, install [Tauri’s platform prerequisites](https://v2.tauri.app/start/prerequisites/) and run `npm run app:dev`.

## Contribute

Open a pull request with the problem, the change, and the checks you ran. Run `npm run quality` before submitting. It checks version consistency, formatting, lint, types, and the test suite. Use a disposable repository for screenshots and include only the files and task details you intend to share.

- [Canvas reference](docs/reference.md) — agent launch options, task storage, integrations, and desktop builds.
- [Website source](https://github.com/BASHBOP/solumbe-canvas-site) — the public site and getting-started guide live in their own repository. Send site changes there.
- [macOS setup and provider credentials](docs/macos-pilot.md) — session key handling and local verification.
- [Changelog](CHANGELOG.md) · [MIT license](LICENSE).
