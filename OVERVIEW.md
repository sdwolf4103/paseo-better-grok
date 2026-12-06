# Better Grok for Paseo

Review Grok plans and follow Grok work inside Paseo using the public plugin API.

## How it works

The plugin registers the **Grok · Plan approval** provider and runs the authenticated Grok CLI on the daemon machine through `grok agent stdio`. It translates native agent events into Paseo timeline cards and controls.

## Requirements

Use Paseo 0.18.2 or later with plugins enabled and an authenticated Grok CLI available to the daemon. Compatibility with future Paseo and Grok versions requires verification. Conversations must use this plugin's provider to receive its features.

## Capabilities

- Manually approve plans, request revisions, and submit whole-plan or numbered source-line comments.
- Choose Ask, Auto-review, or Always approve for tool permissions. Plan review remains manual in every mode. Always approve selects the first available one-time allow option for eligible tool permission requests.
- Inspect background commands, monitors, subagents, and task progress.
- Display native context usage and compaction progress. Grok owns context pruning and compaction policy.
- Rewind a conversation from one of your messages without changing workspace files. Works in conversations started with version 0.2.0 or later when Paseo supports conversation rewind.
- Keep new assistant replies in Paseo’s native format, with purple headings, cyan inline code and links, per-message Markdown Copy, and host-provided turn actions and timing.

## Data and permissions

Plugins execute as trusted, unsandboxed code on the daemon machine with access to files, processes, credentials, and the network. The plugin starts Grok with the daemon-resolved environment and reads local Grok session records to restore permission modes. Prompts, tool results, and other conversation context are processed by the configured Grok agent provider according to its configuration. Plan comments are sent to Grok when submitted. Conversation and activity data appear in Paseo timelines.

Always approve can allow consequential tool actions, including requests produced by explicit ask rules or protective checks. Use it only in a trusted workspace. Requests without a supported one-time allow option remain manual. After a native `/always-approve` or `/yolo` command, the plugin suspends automatic tool-permission replies until an explicit mode selection receives native confirmation. The composer retains the last acknowledged selection while native policy may differ.

## Limitations

Existing conversations retain their selected provider. New assistant reply text remains host-renderable after disabling or removing the plugin. Earlier saved plugin messages and plugin-only cards still depend on the plugin; this update does not migrate stored conversations. New Grok replies use the colored renderer and per-message raw Markdown Copy while the plugin is enabled. Older native replies keep Paseo’s default styling. Inline elapsed labels remain limited to earlier plugin replies; turn actions and timing placement follow the host client. Activity controls display status; stopping work uses Grok's tools or Paseo's Stop control. Unconfirmed or interrupted activity may display an unknown status. Launch wraps and per-session environment overrides are unsupported. Host-specific assistant actions and streaming presentation may differ from Paseo's built-in providers; Markdown styling also varies by client.
