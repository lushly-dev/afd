---
"afd-rust": minor
---

### Changed

- Asking a person in a task is on by default (`tasks` profile 1.1, #2507 phase 4): `TaskOptions::new()` has `allow_input` on and `CommandRegistry` accepts gated task commands. `_meta["dev.afd/contract"]` advertises `tasks` 1.1, or 1.0 with `TaskOptions::with_allow_input(false)`, which keeps the 1.0 behaviour; `CommandRegistry::set_allow_task_input(false)` restores the registration refusal. `RUST_SUPPORTED_PROFILES` lists `("tasks", "1.1")`. Only a gated command's task uses the new record fields and `TaskChange` variants; every other task runs as in 1.0, so a custom `TaskStore` keeps working on a host with no gated task commands. A custom store serving gated task commands must meet the `TaskStore` requirements (input snapshot, `handler_started`, `InputRequested`, `InputAnswered`, `HandlerStarted`), or the host serves it with `with_allow_input(false)`, as Umbel does.
