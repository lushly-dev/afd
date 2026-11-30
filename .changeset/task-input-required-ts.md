---
"@lushly-dev/afd-server": minor
"@lushly-dev/afd-client": minor
---

Added opt-in `input_required` support for gated MCP tasks (#2507 phase 1, `spec/tasks.md` "Asking a person in a task"):

- `@lushly-dev/afd-server`: `TaskOptions.allowInput` (default `false`) allows `task: 'optional' | 'required'` commands that also declare `confirmPrompt`, `approval`, or `confirmationMode: 'host-verified'`. Tasks ask confirmation, approval, and host-verified relay questions through `status: 'input_required'` and `tasks/update`, enforce input-specific scope checks (`ScopeView.decideTaskInput`, with resolver `defer` failing closed) on creation, poll, and update, strip `details.approvalToken` for non-approver readers, and atomically gate `handler-started` against `cancel-requested`. While `allowInput` is enabled, `_meta["dev.afd/contract"]` omits `tasks` until the 1.1 profile lands across all languages.
- `@lushly-dev/afd-client`: `McpClient` handles `status: 'input_required'` in task polling by invoking `onElicitation` and submitting answers through `updateTask()` (`tasks/update`) at most once per question key, returning an `INPUT_REQUIRED` result with `taskId` and `inputRequests` when no elicitation handler is configured.
