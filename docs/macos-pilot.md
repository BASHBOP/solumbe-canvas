# Solumbe IDE 0.2.6 for macOS

## Install and open a repository

Open the universal disk image and drag **Solumbe IDE** to **Applications**. Quit the previous copy before replacing it. Open the installed app and choose **File → Open Repository**. The launcher and bundled Node runtime support Apple silicon and Intel. Agent execution requires the corresponding local Codex or Claude CLI. The disk image contains the IDE and its runtime. Agent tools and the optional Kokoro speech service are separate installations.

## Choose who authenticates a run

Open **Settings → Analysis and agent keys**. Choose a provider, paste its API key into the masked field, and select **Use key**. The field clears after saving. Switching the provider lets you inspect or remove that provider’s session key. Saving a key does not contact the provider, validate your balance, or start a task.

| Provider | Where the key goes | When it is used |
| --- | --- | --- |
| OpenAI · Codex agent | The selected Codex child process receives a session credential and a provider configuration for the OpenAI Responses API. | The next Codex agent launch in this workspace server. |
| Anthropic · Claude agent | The selected Claude child receives an Anthropic API key and the Anthropic API endpoint. | The next Claude agent launch in this workspace server. |
| TypeSafe · analysis | The workspace server passes the analysis key to the Solumbe adapter. | A model-assisted analysis request when online analysis is enabled. |

Without an agent session key, the IDE delegates authentication to that agent’s CLI. Its status describes that choice, and does not verify that you are signed in. The model-assisted analysis checkbox controls TypeSafe analysis. Launching a Codex or Claude task can consume provider tokens independently of that checkbox. A model must be available to the selected account.

## From a click to a provider request

![Settings routes each session key to its matching agent or analysis provider.](provider-flow.svg)

In plain language, the workspace holds one optional key per provider. An agent launch looks up the selected agent’s key. The separate analysis path reads the TypeSafe key. Provider selection in Settings edits credentials. Agent selection on a task determines which CLI runs.

## Watch and review changes

Enter the task, check the repository and success criteria, then start the intended agent. **Activity** carries the agent’s messages. **Changes** shows the worktree diff. Starting Codex in the desktop IDE opens the live editor in Activity. Activity shows repository scans and opens file previews when Codex identifies a read. A file-and-line declaration highlights the planned edit and shows its reason. Navigation is immediate. The typing speed controls the incoming patch display. Shell commands that modify files may only appear in the final diff.

Open the watched edit and adjust its speed to read at your pace. The animation presents incoming patch data. It does not change how quickly the CLI writes to disk. Read the ordinary diff before accepting the result. The view uses existing event evidence and needs no additional model call to animate it. Kokoro read-aloud requires a running local speech service, normally at port 8880.

### Read a reason beside the line

For example, an agent might already have written “format.js:3 — Return an empty label when the input is missing.” While the matching line is displayed, the live view can show that declaration alongside it. The match uses the file and line in the agent’s message since the preceding edit. A general explanation remains in Activity. A line without a matching declaration has no reason balloon. A proposed patch can appear before the tool reports whether it applied.

### Answer a question before an edit

Use the Codex read-only decision mode when a product choice must precede a change. For example, ask what a label formatter should return for missing input. When the task shows **Decision needed**, choose **Write your answer** and record the behavior you want. The decision belongs to the task, and a subsequent implementation attempt can use it. The read-only step and the implementation step are separate agent runs and can each consume tokens.

## Credential lifetime and recovery

- Windows connected to the same workspace server share its session keys. Closing a window only clears the keys if the server exits. A restart clears every session key. The IDE does not save entered keys to its settings database or macOS Keychain.
- **Remove session key** affects future launches. An already-running CLI retains its launch environment. To revoke a compromised key, revoke it at the provider and stop any affected runs.
- A CLI and its subprocesses can access credentials supplied in their environment. Run agents only in workspaces and with tools you trust.
- If authentication fails, check the selected provider, key permissions, account billing and model availability. To use the CLI’s normal login again, remove its session key. If Settings looks out of date, quit the old app and reopen the installed copy.
- The local task database is separate from the application bundle. Replacing the app leaves task history in the application-data directory.

## Verify the installed build

```sh
app="/Applications/Solumbe IDE.app"
lipo -archs "$app/Contents/MacOS/solumbe-canvas"
lipo -archs "$app/Contents/MacOS/node"
codesign --verify --deep --strict "$app"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose "$app"
```

Both architecture checks should list arm64 and x86_64. The ticket and Gatekeeper checks verify Apple’s assessment of this signed bundle. They do not exercise a paid agent request.

## How this local installer was produced

1. Use the live-edit checkout. Record its base commit and the local modifications. This build includes pilot changes in the working tree, so the base commit alone cannot reproduce its contents.
2. Run `npm run quality`. Keep the package version, npm lockfile and Cargo manifests synchronized with `node scripts/version.mjs bump` when creating a new build.
3. Install the Rust targets `aarch64-apple-darwin` and `x86_64-apple-darwin`. Fetch the pinned Node binaries with `node scripts/fetch-node.mjs <target>` for each architecture. Create the Tauri sidecar with `lipo -create` over those two binaries, writing `src-tauri/binaries/node-universal-apple-darwin`.
4. Run `npm run tauri -- build --target universal-apple-darwin --bundles app`. Compare the bundled server and public assets with the checkout. Verify the native canvas dependency for each architecture against the lockfile and the target architecture.
5. Sign nested native modules, the Node runtime, the launcher and finally the outer app with the Developer ID Application identity. Use hardened runtime, a secure timestamp and the repository’s executable entitlements.
6. Zip the signed app with `ditto` and submit it with `xcrun notarytool submit`. Wait for **Accepted** before stapling and validating the app. Put the stapled app, offline guide and Applications shortcut into the disk image. Sign, submit, staple and validate the disk image separately.
7. Verify the mounted image and the installed app, open a repository and check the served version and Settings form. Exercise each provider with disposable fixture values for local verification. An authenticated provider run is a separate, potentially billable check.
