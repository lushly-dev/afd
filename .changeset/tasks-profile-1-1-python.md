---
"afd-python": minor
---

### Changed

- Asking a person in a task is on by default (`tasks` profile 1.1, #2507 phase 4): `TaskOptions.allow_input`, the registry's `allow_task_input` and `create_command_registry(allow_task_input=...)` default to `True`, and a server with no `task_options` accepts gated task commands. `_meta["dev.afd/contract"]` advertises `tasks` 1.1, or 1.0 with `TaskOptions(allow_input=False)`, which keeps the 1.0 behaviour. `PYTHON_SUPPORTED_PROFILES["tasks"]` is `"1.1"`. Only a gated command's task uses the new record fields and store changes; every other task runs as in 1.0, so a custom `TaskStore` keeps working on a host with no gated task commands. A custom store serving gated task commands must keep the input snapshot and `handler_started` and apply the `input-requested`, `input-answered` and `handler-started` changes, or the host sets `allow_input=False`.
