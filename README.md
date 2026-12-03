# Grok Plan approval for Paseo

A standalone Paseo plugin (`grok-plan-approval`, shown as **Grok · Plan approval**) that lets you review Grok plans manually and submit whole-plan or source-line comments.

## Requirements

- **Paseo**: `>=0.18.2` declared in [paseo-plugin.json](paseo-plugin.json) with plugins enabled on the target daemon (compatibility with future Paseo releases is not guaranteed).
- **Grok CLI**: an authenticated `grok agent stdio` CLI on the daemon machine (historically verified with Grok CLI `1.0.97` on macOS; newer CLI versions are unverified).
- **Node.js & npm**: Node.js LTS (`20.19+`, `22.12+`, or `24+`) and npm.

> **Security notice:** Plugins run as trusted, unsandboxed code with access to the daemon machine's files, processes, credentials, and network. Install only on a daemon you intend to use.

## Install from Git

Public source: [sdwolf4103/paseo-better-grok](https://github.com/sdwolf4103/paseo-better-grok).

```sh
paseo --host localhost:6767 plugin install git:sdwolf4103/paseo-better-grok
paseo --host localhost:6767 plugin ls grok-plan-approval
```

For reproducible installs, append `--ref <full-commit-sha>` to the install command. Git installs run the manifest's dependency build command. No npm registry publication is needed; `private: true` intentionally prevents accidental npm publication. The package name remains `paseo-grok-plan-approval` and the provider ID remains `grok-plan-approval`.

## Install locally

Clone the public repository, then install dependencies and register the local directory:

```sh
git clone https://github.com/sdwolf4103/paseo-better-grok.git
cd paseo-better-grok
```

From the repository root:

```sh
npm ci --ignore-scripts --omit=dev
paseo --host localhost:6767 plugin install "$PWD"
paseo --host localhost:6767 plugin ls grok-plan-approval
```

Local-directory installs require `npm ci --ignore-scripts --omit=dev` before loading (the lockfile pins the ACP dependency; for Git installs, [paseo-plugin.json](paseo-plugin.json) declares the same `build` command).

Confirm the status is `running`, then start a **new** conversation and select **Grok · Plan approval** in the model picker. Ask Grok to enter Plan mode and submit a plan. Existing conversations keep their current provider.

After editing local plugin sources, reload the plugin:

```sh
paseo --host localhost:6767 plugin reload grok-plan-approval
```

## Review a plan

Every Grok plan waits for manual review—even when **Always approve** is selected:

- **Whole-plan comment**: open **Whole-plan comment** to write overall instructions.
- **Source-line comments**: click any numbered Markdown source line (line numbers include blank lines and indentation) to write a comment. Use **Add line comment** to queue multiple comments (which can be edited or removed), or submit an active line draft directly with either review action.
- **Approve without comments**: resumes the waiting Plan call directly.
- **Approve with comments**: once any whole-plan or line comment is present, the approval button switches to **Approve with comments**, implementing the reviewed plan with all comments in the same turn.
- **Request changes** (declines the plan): requires at least one whole-plan or line comment and sends your feedback to Grok for revision.
- **Abandon** or **Stop**: cancels the pending plan.

Draft comments stay local until submitted; whole-plan and line comments can be submitted together. If delivery or mode switching fails, approval stops and your draft comments stay on the card. Each subsequent plan still requires manual review. Commented approvals may show revision wording in Grok's native tool result; the review card records your approval.

## Tool approval modes

Use Paseo's mode selector beside the model picker when creating a conversation or between turns (finish or stop the current turn before switching):

| Mode               | Tool approval                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| **Ask** (default)  | Prompts for tools that require approval under Grok's rules.                                              |
| **Auto-review**    | Grok's native safety reviewer allows, asks about, or blocks tool actions.                                |
| **Always approve** | Skips ordinary tool prompts while still honoring Grok's hooks, deny rules, and explicit shell ask rules. |

- **Independent checks**: Plan review always stays manual. In **Auto-review**, Grok's safety reviewer can still block tools after plan approval. In **Always approve**, configured Bash restrictions (such as command substitutions like `$(...)`) can still prompt.
- **Mode restoration**: Paseo saves your chosen mode per conversation, and a saved Paseo selection takes precedence. On a first import, the plugin checks the session's local `events.jsonl` under `GROK_HOME` (default `~/.grok`) to restore a recorded **Always approve** state, falling back to **Ask** if data is missing, unreadable, or incomplete. Because Grok `1.0.97` event logs do not identify **Auto-review**, reselect **Auto-review** after a first import if needed.

- **Mode changes**: If Grok cannot confirm a mode change, the connection closes; reconnect before continuing.

## Features and limitations

- **Tasks**: Paseo's **Tasks** control reads Grok's full ACP plan while hiding routine `todo_write` / `Updating plan` tool rows (failed or canceled updates remain visible). To reduce noise, the plugin hides the leading consecutive completed prefix on initial load and appends, while keeping unfinished/new items and re-showing reopened items (an initially all-completed list stays hidden until new work appears). This is display-only; Grok's underlying todos and existing saved timeline rows remain unchanged.
- **Thinking**: Grok reasoning updates are hidden for incoming live and replayed turns while keeping replies, tool results, and Plan review visible. Existing saved timeline rows remain unchanged.
- **Grok activity**: Appears beside **Tasks** when a conversation has background commands, monitors, or subagents (restored from hidden timeline snapshots after reconnecting). Live command logs are polled once per second. Output is capped at the latest 16 KB per item, retaining all live items and up to 20 finished items per snapshot. Unconfirmed results, replayed unfinished work, or closed runtimes display **unknown** (unconfirmed subagent rows retain their launch status with **背景狀態待確認** in the detail). This control is display-only; use Grok's tools or Paseo's **Stop** button to stop work.
- **Conversation display & renderers**: Subagent launches update a single native `Subagent:` tool row (known child waits merge into it; mixed, unknown, failed, or canceled waits stay visible) and recognized MCP calls render as native `MCP server: tool` details; existing saved rows remain unchanged. New Grok replies and Subagent Markdown in **Grok activity** use a scoped palette (neutral text, purple headings, cyan inline code/links) on web/desktop via the public Markdown component—host-specific assistant actions and streaming-reveal controls are unavailable on those rows, and native mobile clients keep Paseo's default Markdown colors (the public Markdown API has no theme override).
- **Launch & environment**: The daemon-resolved environment starts Grok (`launchWrap: false`); per-session environment overrides and launch wraps are unsupported.

## Development

Use Node.js `20.19.4+`, `22.13+`, or `24.3+` for development to satisfy the locked React Native dependency.

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
npm run lint
npm run format:check
```

Run `npm run format` to format files. `@getpaseo/plugin` and `zod` are host-provided at runtime; their devDependencies support standalone typechecking and tests without a Paseo checkout.

## License

Apache-2.0. See [LICENSE](LICENSE) for the retained Paseo source attribution and license terms.
