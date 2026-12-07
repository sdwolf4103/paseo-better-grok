<img src="assets/icon.png" alt="Better Grok icon" width="88" height="88">

# Better Grok for Paseo

Review Grok plans, track context and background work, and rewind conversations in Paseo.

## What you get

- **Plan review with comments.** Review numbered Markdown source lines, add whole-plan or line comments, and approve, request changes, or abandon a plan. Plans always wait for manual review, including in Always approve mode.
- **Native approval modes.** Choose **Ask**, **Auto-review**, or **Always approve** in Paseo's mode selector. Always approve answers eligible tool permission requests with the first one-time allow option.
- **Context usage and compaction progress.** Show the latest reported parent-session context usage against the current model's capacity, and follow native compaction status. Grok controls pruning and compaction policy.
- **Background work in one place.** Inspect commands, monitors, and subagents through **Grok activity**, including available output and progress. Compact tool rows keep the timeline readable.
- **Focused tasks and replies.** Keep active and reopened tasks visible while hiding routine task-update calls and raw reasoning updates from newly rendered turns.
- **Interactive clarification.** Answer single-choice, multiple-choice, custom **Other**, and free-text questions through Paseo forms.
- **Conversation rewind.** Remove one of your messages and everything after it while keeping workspace files unchanged. Rewind works in conversations started with version 0.2.0 or later.
- **Colored replies with native storage.** New Grok replies use purple headings, cyan inline code, and blue links with dashed underlines, with per-message Markdown Copy. They remain native assistant messages in storage, so their text stays readable after disabling or removing the plugin. Completed-turn timing and turn actions remain host-provided.

## Preview

Plugin components rendered with sample data in an isolated desktop preview. The surrounding presentation and host services are mocked; these images illustrate the components and are not full-app Paseo screenshots. The reply preview shows the renderer used for new Grok replies and earlier saved plugin replies.

### Markdown reply renderer

New Grok replies use this renderer while staying native messages in storage. Older native replies keep Paseo’s default styling. Earlier saved plugin replies still need the plugin.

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

Version **0.2.1** is available on Git `main`. The [Paseo plugin registry entry](https://github.com/getpaseo/plugins/pull/4486) is pinned to **0.1.0**. See [CHANGELOG.md](CHANGELOG.md) for release notes and [OVERVIEW.md](OVERVIEW.md) for the listing overview.

Install the currently published Git version:

```sh
paseo --host localhost:6767 plugin install git:sdwolf4103/paseo-better-grok --ref main
paseo --host localhost:6767 plugin ls grok-plan-approval
```

You can also pin a full commit SHA with `--ref <full-commit-sha>`. Git installs prepare production dependencies using the committed lockfile.

Confirm the plugin is `running`, then start a **new conversation** and select **Grok · Plan approval** (`grok-plan-approval`). Existing conversations retain their current provider.

## Rewind a conversation

- When Grok is idle, open one of your messages’ actions and choose **Rewind → Rewind conversation**. This removes that message and later history while keeping workspace files unchanged.
- Rewind works only in conversations started with version 0.2.0 or later. Older conversations and native-generated messages without rewind identity are unsupported. Paseo must support conversation rewind; this release was tested with Paseo 0.19.2.
- `/rewind` explains where to find Rewind in the message actions.

## Behavior and limitations

- Finish or stop an active turn and resolve pending permission prompts before changing approval modes. The adapter reapplies explicit mode-selection requests received from Paseo, including requests for the same mode. Same-mode clicks depend on the client sending that request.
- After a native `/always-approve` or `/yolo` command, the plugin suspends its automatic tool-permission replies. The composer retains the last acknowledged selection while Grok may have changed its policy. Use Paseo's mode control to apply the desired mode again when idle; automatic replies resume only after native confirmation.
- **Always approve** can allow requests raised by explicit ask rules, hooks, and protective checks. Plan reviews remain manual; tool requests without a supported one-time allow option remain manual.
- Paseo saves the selected approval mode per conversation. On first import, local Grok session records can restore a recorded Always approve state; missing or incomplete records fall back to Ask. Reselect Auto-review after import when its state cannot be recovered.
- **Grok activity** displays status and output. Stop running work through Grok's tools or Paseo's **Stop** action. Unconfirmed or replayed unfinished work may show `unknown` or a pending-confirmation label.
- New assistant replies remain native, including their text and message identity. Disabling or removing the plugin preserves their readability through Paseo. Earlier saved plugin messages and plugin-only cards still require the plugin; this update does not migrate existing conversation records.
- New Grok replies use colored Markdown and per-message Copy. Older native replies keep Paseo’s default styling; no saved history is rewritten. With the plugin disabled, native replies use host Markdown and copying. The plugin reports completed-turn `Elapsed` metrics; their visibility and placement depend on the host. Inline elapsed labels remain limited to earlier saved plugin replies. Context readings depend on native usage reports.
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

Use `npm run format` to format changed files. Paseo supplies its public plugin SDK and host modules. Development dependencies support standalone checks. Git preparation also installs the ACP SDK's locked runtime dependency tree, including Zod 4.6.7 to satisfy its peer requirement. The ACP SDK stays declared and locked as a runtime dependency.

For local-directory installation, prepare production dependencies in a separate plugin copy, then register it with your intended development daemon:

```sh
npm ci --ignore-scripts --omit=dev
paseo --host <development-host:port> plugin install "$PWD"
```

After editing installed local sources, use `paseo --host <development-host:port> plugin reload grok-plan-approval`. Plugins execute on the selected daemon; choose the endpoint deliberately.

</details>

## License

Apache-2.0 — see [LICENSE](LICENSE).
