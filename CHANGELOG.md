# Changelog

## 0.2.2

- Share Activity and Tasks subscriptions and bound history reads.

## 0.2.1

- Style links in blue with dashed underlines.

## 0.2.0

- Rewind a conversation from one of your messages. That message and everything after it are removed; workspace files stay unchanged. Rewind works in conversations started with this version.
- Restore purple Markdown headings, cyan inline code and links, and per-message Markdown Copy for new Grok replies. Replies still stay readable when the plugin is disabled.

Existing messages keep their current appearance. `/rewind` explains how to use the message actions.

## 0.1.0

First public release.

### Features

- Public Paseo Plugin API integration with the `grok-plan-approval` provider.
- Original Grok-inspired PNG icon and Markdown, Plan review, and Activity component previews for the plugin listing and README.
- Manual Plan approval with whole-plan and source-line comments, revision requests, cancellation, and protection against stale review cards.
- Ask, Auto-review, and Always approve modes, including reapplying an explicitly selected mode and restoring saved conversation selections.
- Native-compatible Always permission responses using one-time allow options while keeping Plans manual.
- Suspend plugin automatic permission replies after native mode commands until an explicit mode selection receives native confirmation; historical session events do not confirm a live command.
- Render tight, loose, nested and ordered Markdown task lists with one checkbox marker per item on native and compact surfaces.
- Native context usage and compaction lifecycle presentation; context policy remains controlled by Grok.
- Task and background activity views for commands, monitors, and subagents, including bounded snapshot restoration.
- Native assistant reply storage preserves new reply text when the plugin is disabled or removed, with host-native Markdown and copying plus public completed-turn metrics.
- Retain the legacy message renderer for earlier saved plugin replies; existing plugin rows and plugin-only cards remain plugin-dependent and are not migrated.
- Dedicated tool presentation.
- Filtering of synthetic hidden notifications and reasoning updates from newly rendered conversation content.

### Distribution and compatibility

- Paseo requirement: `>=0.18.2`; authenticated Grok CLI required on the daemon machine.
- Git dependency preparation uses the committed lockfile with lifecycle scripts disabled and development dependencies omitted.
- The ACP SDK remains a declared runtime dependency. Paseo supplies its public plugin SDK and host modules; Git preparation also installs the locked Zod dependency needed by the ACP SDK peer requirement.
- Plugins run as trusted, unsandboxed daemon code. See [OVERVIEW.md](OVERVIEW.md) for capabilities, data access, and limitations.
