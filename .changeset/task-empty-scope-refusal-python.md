---
"afd-python": patch
---

### Fixed

- **Task-creation `INSUFFICIENT_SCOPE` refusals with no named scopes** ([#6374](https://github.com/lushly-dev/afd/issues/6374)): when a gated task-creating call is refused with an empty `details.scopes` list (whether the `ScopeResolver` returned `"defer"` or `ScopeMissing(())`), the error message and suggestion now state that the server could not confirm the token may start the task with this input, point callers to check the input for unaccepted fields or unusable values, and note that calling without a task may give the exact reason while warning that it can run the command if accepted.
