---
"afd-python": minor
---

### Changed

- **A task's input is validated before the task is recorded** (#3011): an input the command's schema refuses is answered inline with the inline call's `VALIDATION_ERROR` and gets no task, where before it became a task that failed. `TaskCall.input`, which a store's `create` sees, is now a deep copy of the validated input (defaults applied; a Pydantic model stays a model), and the task runs on that same validated value, so a computed default is the one both see, except for a command function a host's own decorator wraps, which validates what it is handed again, as on every call.

### Added

- **`TaskStoreError("refused", message, error)`**: a store's `create` may refuse a call as a task for a reason of the host's, and the server answers the call inline with `error`; nothing is recorded and nothing runs.
