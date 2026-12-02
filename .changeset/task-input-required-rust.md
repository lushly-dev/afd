---
"afd-rust": minor
---

### Added

- **Opt-in `input_required` support for gated MCP tasks** (#2507 phase 3, `spec/tasks.md` "Asking a person in a task"):
  - `CommandRegistry::set_allow_task_input(true)` and `TaskOptions::with_allow_input(true)` (both default `false`) allow `TaskSupport::Optional | Required` commands that also declare `confirm_prompt`, an approval policy other than `NotRequired`, or `CommandConfirmationMode::HostVerified` (as well as commands listed in `ApprovalMiddlewareOptions::new`). Tasks ask confirmation, approval, and host-verified relay questions through `TaskState::InputRequired` and `tasks/update`, enforce input-specific scope checks (with `ScopeDecision::Defer` failing closed) on creation, poll, and update, strip `details.approvalToken` for non-approver readers, and atomically gate `TaskChange::HandlerStarted` against `TaskChange::CancelRequested` via `TaskStore::apply_update` (defaulted to `update` so existing 1.0 stores keep compiling unchanged when `allow_input` is off; custom stores used with `allow_input(true)` must persist `handler_started`, `input_snapshot`, `pending_input`, `answered_input`, and `approval_refusal`, apply every `TaskChange` variant as `TaskRecord::apply` does, and override `apply_update` for atomic transitions). While `allow_input` is enabled, `_meta["dev.afd/contract"]` omits `"tasks"` until the 1.1 profile lands across all languages.
