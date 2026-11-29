---
"@lushly-dev/violet-cli": minor
"@lushly-dev/specimen-cli": minor
---

Generate subcommands and flags for `@lushly-dev/violet-cli` and `@lushly-dev/specimen-cli` directly from their AFD command schemas instead of hand-written option tables (#1789). Both CLIs preserve existing subcommands, aliases, positional shortcuts, and terminal/JSON output formatting while automatically exposing every registered command and schema field, backed by schema-coverage tests that fail when a schema field lacks a CLI flag.
