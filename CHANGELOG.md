# Changelog

## 0.1.0 — Initial release candidate

This version is prepared locally for Git distribution and official Paseo registry review. Publication and registry approval are pending.

### Features

- Public Paseo Plugin API integration with the `grok-plan-approval` provider.
- Original Grok-inspired PNG icon and Markdown, Plan review, and Activity component previews for the plugin listing and README.
- Manual Plan approval with whole-plan and source-line comments, revision requests, cancellation, and protection against stale review cards.
- Ask, Auto-review, and Always approve modes, including reapplying an explicitly selected mode and restoring saved conversation selections.
- Native-compatible Always permission responses using one-time allow options while keeping Plans manual.
- Native context usage and compaction lifecycle presentation; context policy remains controlled by Grok.
- Task and background activity views for commands, monitors, and subagents, including bounded snapshot restoration.
- Reply Markdown copying, completed-turn duration, and dedicated tool presentation.
- Filtering of synthetic hidden notifications and reasoning updates from newly rendered conversation content.

### Distribution and compatibility

- Paseo requirement: `>=0.18.2`; authenticated Grok CLI required on the daemon machine.
- Git dependency preparation uses the committed lockfile with lifecycle scripts disabled and development dependencies omitted.
- The ACP SDK remains a declared runtime dependency. Paseo supplies its plugin SDK and Zod at runtime.
- Plugins run as trusted, unsandboxed daemon code. See [OVERVIEW.md](OVERVIEW.md) for capabilities, data access, and limitations.
