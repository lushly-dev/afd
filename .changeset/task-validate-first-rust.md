---
"afd-rust": minor
---

### Changed

- **A task's input is validated before the task is recorded** (#3011): an input the command's schema refuses is answered inline with the inline call's `VALIDATION_ERROR` and gets no task, where before it became a task that failed. `TaskCall::input`, which `TaskStore::create_for` sees, is now the validated input with the schema's defaults filled in, which is what the command runs with.

### Added

- **`TaskStoreError::Refused(Box<CommandError>)`**: `create_for` may refuse a call as a task for a reason of the host's, such as a caller who may not read the space it runs in, and the server answers the call inline with that error; nothing is recorded and nothing runs. `CommandError` and `Recovery` now derive `Eq`, so `TaskStoreError` keeps it.
