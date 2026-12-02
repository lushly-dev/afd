---
"afd-python": minor
---

### Added

- **Opt-in `input_required` support for gated MCP tasks** (#2507 phase 2, `spec/tasks.md` "Asking a person in a task"):
  - `TaskOptions(allow_input=True)` (default `False`) allows `task="optional" | "required"` commands that also declare `confirm_prompt`, `approval`, or `confirmation_mode="host-verified"`. Tasks ask confirmation, approval, and host-verified relay questions through `status="input_required"` and `tasks/update`, enforce input-specific scope checks (`ScopeView.decide_task_input`, with resolver `"defer"` failing closed) on creation, poll, and update, strip `details.approvalToken` for non-approver readers, and atomically gate `TaskHandlerStartedChange` against `TaskCancelRequestedChange`. While `allow_input` is enabled, `_meta["dev.afd/contract"]` omits `tasks` until the 1.1 profile lands across all languages.
  - `McpClient` handles `status="input_required"` during task polling by invoking `on_elicitation` and submitting answers through `update_task()` (`tasks/update`) at most once per question key, returning an `INPUT_REQUIRED` result with `data.taskId` and `data.inputRequests` when no elicitation handler is configured or the request is not form elicitation.
