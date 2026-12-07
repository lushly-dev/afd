---
"afd-rust": minor
---

### Added

- **`McpServer::with_inline_gated_tasks`** ([#4050](https://github.com/lushly-dev/afd/issues/4050)): a server serves the named commands that declare `task: "optional"` and ask a person (`confirm_prompt`, `confirmation_mode`, or an approval policy other than `not-required`) inline while it does not ask a person in a task, because `TaskOptions::with_allow_input` set it `false` or left it unset on a task store that keeps no input (`TaskStore::keeps_input`). Such a server builds instead of refusing the command, reports it as `task: "never"` in `tools/list`, grouped tools and `afd-detail`, and runs a call inline even when the request declares the tasks extension. The registry keeps the declaration, and the override holds for a task store set before or after it, so a host whose registry is shared by servers on different stores can name its gated task commands once. TypeScript and Python build a server with its commands, so they have no such override.
