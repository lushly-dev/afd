---
"afd-python": minor
---

### Changed

- **Asking a person in a task is on by default when the task store keeps a task's input** (#2507 phase 4, `spec/tasks.md` "Asking a person in a task", `tasks` profile 1.1):
  - `TaskOptions.allow_input` is now `bool | None`, default `None`. Unset, the server asks when its task store keeps a task's input, which a store says with the new optional `keeps_input = True` attribute (documented on `TaskStore`, not a Protocol member). `InMemoryTaskStore` sets it for itself, so a server with no `task_store` asks, and a gated command (`confirm_prompt`, an `approval` other than `"not-required"`, `confirmation_mode="host-verified"`, or a command listed by approval middleware) may now declare `task="optional" | "required"` on a default server. `True` or `False` still decides either way; `True` with a store that does not set `keeps_input` vouches that it keeps every `TaskRecord` field.
  - A custom store without `keeps_input` keeps 1.0 behavior when the option is unset: it never receives `TaskHandlerStartedChange` or the input changes, and its server refuses gated task commands at registration or when it is built. A subclass of `InMemoryTaskStore` does not inherit `keeps_input`: it is a 1.0 store unless it declares `keeps_input = True` in its own body, which it does when its own persistence keeps every field. The server reads `keeps_input` once, when it is built, so registration and the running tasks always agree. The refusal message now says the server asks only when its task store keeps a task's input (`keeps_input`) or `task_options.allow_input` is `True`.
  - `_meta["dev.afd/contract"]` advertises `tasks` at 1.1 when the server asks a person in a task and at 1.0 when it does not; it used to omit `tasks` with the option on. `PYTHON_SUPPORTED_PROFILES["tasks"]` is `"1.1"`.
