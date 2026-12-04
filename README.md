<img src="assets/icon.png" alt="Better Grok icon" width="88" height="88">

# Better Grok for Paseo

A Paseo plugin for Grok with a cleaner timeline, native context tracking, background activity, tool approval controls, interactive clarification forms, and line-by-line plan review.

## What you get

- **Plan review with comments.** Review numbered Markdown source lines, add whole-plan or line comments, and approve, request changes, or abandon a plan. Plans always wait for manual review, including in Always approve mode.
- **Native approval modes.** Choose **Ask**, **Auto-review**, or **Always approve** in Paseo's mode selector. Selecting a mode again reapplies it while the conversation is idle. Always approve answers eligible tool permission requests with the first one-time allow option.
- **Context usage and compaction progress.** Show the latest reported parent-session context usage against the current model's capacity, and follow native compaction status. Grok controls pruning and compaction policy.
- **Background work in one place.** Inspect commands, monitors, and subagents through **Grok activity**, including available output and progress. Compact tool rows keep the timeline readable.
- **Focused tasks and replies.** Keep active and reopened tasks visible while hiding routine task-update calls and raw reasoning updates from newly rendered turns.
- **Interactive clarification.** Answer single-choice, multiple-choice, custom **Other**, and free-text questions through Paseo forms.
- **Markdown replies, copying, and timing.** Read formatted replies, copy each message block's original Markdown, and see completed-turn duration when available. Presentation follows the plugin and host client capabilities.

## Preview

Current plugin components rendered with sample data in an isolated desktop preview. The surrounding presentation and host services are mocked; these images illustrate the components and are not full-app Paseo screenshots.

### Read a fully rendered Markdown reply

Headings, inline code, links, lists, quotations, code blocks, and tables together in a complete reply. This original sample illustrates the desktop Markdown styling; presentation can vary with the host client.

[![Complete Markdown reply with purple headings, cyan inline code and links, a code block, and a table](assets/screenshots/markdown-colors.png)](assets/screenshots/markdown-colors.png)

### Review the plan before implementation

Select a source line, add precise feedback, and submit your review. Whole-plan and line comments can be sent together.

[![Plan review with source-line feedback and manual approval actions](assets/screenshots/plan-review-comments.png)](assets/screenshots/plan-review-comments.png)

### Follow background work without losing the conversation

Expand a command or subagent to inspect its details, while keeping completed work in compact timeline rows.

[![Grok activity with background work, expanded details, and compact timeline rows](assets/screenshots/grok-activity-compact.png)](assets/screenshots/grok-activity-compact.png)

## Requirements

- Paseo `>=0.18.2` with plugins enabled on the target daemon.
- An authenticated Grok CLI (`grok agent stdio`) available on the daemon machine.
- Compatible Node.js (`20.19+`, `22.12+`, or `24.0+`) with npm.

> **Trust and data:** Paseo plugins execute as trusted, unsandboxed code with access to the daemon machine's files, processes, credentials, and network. Grok processes prompts, tool results, and submitted plan comments through the configured agent provider. This is an independent community plugin with an original Grok-inspired icon.

## Install from Git

Version **0.1.0** is being prepared locally for release. Official registry review and listing are pending. See [CHANGELOG.md](CHANGELOG.md) for release notes and [OVERVIEW.md](OVERVIEW.md) for the listing overview.

Install the currently published Git version:

```sh
paseo --host localhost:6767 plugin install git:sdwolf4103/paseo-better-grok
paseo --host localhost:6767 plugin ls grok-plan-approval
```

The public default branch may differ from the local candidate. For a reproducible installation, append `--ref <full-commit-sha>` using the final published commit. Git installs prepare production dependencies using the committed lockfile.

Confirm the plugin is `running`, then start a **new conversation** and select **Grok · Plan approval** (`grok-plan-approval`). Existing conversations retain their current provider.

## Behavior and limitations

- Finish or stop an active turn and resolve pending permission prompts before changing approval modes.
- **Always approve** can allow requests raised by explicit ask rules, hooks, and protective checks. Plan reviews remain manual; tool requests without a supported one-time allow option remain manual.
- Paseo saves the selected approval mode per conversation. On first import, local Grok session records can restore a recorded Always approve state; missing or incomplete records fall back to Ask. Reselect Auto-review after import when its state cannot be recovered.
- **Grok activity** displays status and output. Stop running work through Grok's tools or Paseo's **Stop** action. Unconfirmed or replayed unfinished work may show `unknown` or a pending-confirmation label.
- Context readings depend on native usage reports. Markdown appearance and assistant actions vary by client; existing saved timeline rows can retain their earlier presentation.
- The daemon-resolved environment launches Grok. Per-session environment overrides and launch wraps are unsupported. Future Paseo and Grok releases require compatibility checks.

<details>
<summary>Development and local installation</summary>

Use Node.js `24.3+` and npm for development:

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
npm run lint
npm run format:check
```

Use `npm run format` to format changed files. Paseo supplies `@getpaseo/plugin` and Zod at runtime; their development dependencies support standalone checks. The ACP SDK stays declared and locked as a runtime dependency.

For local-directory installation, prepare production dependencies in a separate plugin copy, then register it with your intended development daemon:

```sh
npm ci --ignore-scripts --omit=dev
paseo --host <development-host:port> plugin install "$PWD"
```

After editing installed local sources, use `paseo --host <development-host:port> plugin reload grok-plan-approval`. Plugins execute on the selected daemon; choose the endpoint deliberately.

</details>

## License

Apache-2.0 — see [LICENSE](LICENSE).
