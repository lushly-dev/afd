---
"@lushly-dev/afd-server": minor
"@lushly-dev/afd-core": minor
---

Asking a person in a task is now on by default (`tasks` profile 1.1, #2507 phase 4).

- `@lushly-dev/afd-server`: `TaskOptions.allowInput` defaults to `true`, so a gated command (`confirmPrompt`, `approval` or `confirmationMode`) may declare `task: 'optional' | 'required'` and asks its questions as `input_required`. `_meta["dev.afd/contract"]` advertises `tasks` 1.1, or 1.0 with `allowInput: false`, which keeps the 1.0 behaviour (gated task commands refused at registration). Only a gated command's task uses the new record fields and store changes; every other task runs as in 1.0, so a custom `TaskStore` keeps working on a host with no gated task commands. A custom store serving gated task commands must keep `inputSnapshot` and `handlerStarted` and apply the `input-requested`, `input-answered` and `handler-started` changes atomically (the README's "MCP tasks" section), or the host sets `allowInput: false`. A store whose `update` returns nothing is read back after `handler-started` and fails the task closed when it did not keep the flag, as Python and Rust do.
- `@lushly-dev/afd-core`: `TS_SUPPORTED_PROFILES.tasks` is `'1.1'`, and `createCommandRegistry` accepts a gated task command by default, as Python and Rust do; `{ allowTaskInput: false }` restores the refusal.
