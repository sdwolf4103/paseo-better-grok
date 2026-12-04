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
- Copy a reply's raw Markdown and view completed-turn duration.

## Data and permissions

Plugins execute as trusted, unsandboxed code on the daemon machine with access to files, processes, credentials, and the network. The plugin starts Grok with the daemon-resolved environment and reads local Grok session records to restore permission modes. Prompts, tool results, and other conversation context are processed by the configured Grok agent provider according to its configuration. Plan comments are sent to Grok when submitted. Conversation and activity data appear in Paseo timelines.

Always approve can allow consequential tool actions, including requests produced by explicit ask rules or protective checks. Use it only in a trusted workspace. Requests without a supported one-time allow option remain manual.

## Limitations

Existing conversations retain their selected provider. Existing saved timeline rows may retain earlier presentation. Activity controls display status; stopping work uses Grok's tools or Paseo's Stop control. Unconfirmed or interrupted activity may display an unknown status. Launch wraps and per-session environment overrides are unsupported. Host-specific assistant actions and streaming presentation may differ from Paseo's built-in providers; Markdown styling also varies by client.
