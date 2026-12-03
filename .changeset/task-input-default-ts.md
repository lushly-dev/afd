---
"@lushly-dev/afd-server": minor
"@lushly-dev/afd-core": minor
---

Asking a person in an MCP task is on by default (`tasks` profile 1.1, #2507 phase 4):

- `@lushly-dev/afd-server`: `TaskOptions.allowInput` left unset now follows the task store. A new optional `TaskStore.keepsInput` says whether a store keeps a task's input, and the server reads it once, when it is built. `InMemoryTaskStore` sets it for itself but not for a subclass, whose own persistence may keep only 1.0's fields; a subclass that keeps every field declares `override readonly keepsInput = true`. So a default server lets a command with `confirmPrompt`, `approval` or `confirmationMode: 'host-verified'` be `task: 'optional' | 'required'` and asks through `input_required`. A host's own store without `keepsInput` keeps 1.0 behavior: it receives no input changes, and gated task commands are still refused at registration, with a message naming `keepsInput` and `allowInput`. `allowInput: true` or `false` still decides either way. `_meta["dev.afd/contract"]` now advertises `tasks` at `1.1` when the server asks and `1.0` when it does not; before, a server with `allowInput` on left `tasks` out.
- `@lushly-dev/afd-core`: `TS_SUPPORTED_PROFILES.tasks` is `'1.1'`.
