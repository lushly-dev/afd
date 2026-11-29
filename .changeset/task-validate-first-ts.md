---
"@lushly-dev/afd-server": minor
---

A task's input is validated before the task is recorded (#3011): an input the command's schema refuses is answered inline with the inline call's `VALIDATION_ERROR` and gets no task, where before it became a task that failed. The `TaskCall.input` a store's `create` sees is now the validated input (defaults applied) as JSON, a copy of its own, and the task runs on that same validated value, so a computed default is the one both see. A store may also refuse a call as a task by throwing `TaskStoreError` of the new kind `'refused'` with an `error`, which the server answers inline; nothing is recorded and nothing runs.
