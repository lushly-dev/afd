# The todo example's gated task cases on Umbel

- Date: 2026-12-04
- Area: phase 5, auth and hosted
- Branch: `lush/umbel-todo-gated-tasks`
- Issue: [#3978](https://github.com/lushly-dev/afd/issues/3978), the last part, after
  [manifest version 8](2026-12-03-lush-umbel-plugin-gated-tasks.md)

Manifest version 8 lets a plugin's gated command run as a task. This change uses it in the todo
plugin, so the todo example's `tasks-accept` and `tasks-decline` cases, which confirm and decline
`todo-confirm-task`'s question through `tasks/update`, run on Umbel. CI refuses a plugin and the
host in one pull request, so nothing in the host changed.

- **The todo plugin** (`plugins/todo`) is at manifest version 8. `todo-create-batch` is
  `task = "optional"`, as the backend declares it, and two commands join the thirteen: the
  backend's `todo-slow-task` and the confirmation-gated `todo-confirm-task`, which its library now
  returns from `app::task_conformance_commands()`. Umbel runs a task only for a command whose
  effects are more than `inspect`, so both declare `plugin-state`, though they touch no store,
  and the plugin marks their definitions mutations to agree (`task_commands`).
- **Over stdio.** In auth mode `none`, Umbel's HTTP endpoint has one loopback principal for every
  caller and offers no tasks, so `dx/run-conformance.ts` starts `umbel-todo serve --stdio` for
  the tasks suite, where AFD's in-memory task store keeps a gated task's input.
- **The cases.** Every Rust case of `spec/task-cases.json` runs on `umbel`, with the
  `tasks/update`, `tasks/cancel` and `-32602` checks, but one: `afd-detail` reports
  `task: "never"` on `todo-create`, because the loader sets every plugin command's `task` from
  its manifest, so that case is `notOn` Umbel and the fix is a follow-up row for the host. The two
  gated cases stay off `umbel-mounted`, where a mounted tool cannot be a task. The retention and
  run-budget checks need the backend's `TASK_*` settings and run only on TypeScript, Python and
  Rust. `umbel.yml` runs the suite beside the other `umbel-todo` steps.

Verified 2026-12-04 on Windows: `cargo test --locked -p umbel-plugin-todo` (8 passed); the todo
example's `--suite tasks --mode modern` on `umbel` (13 of 13) and `rs` (16 of 16); on `umbel` and
on `umbel-mounted` alike, the todo suite in both modes (48 of 48 each), confirmations modern (5 of
5) and approvals in both modes (4 of 4 each); the backend crate's `cargo test` (51 passed), `cargo
fmt --check` and `cargo clippy --all-targets -- -D warnings`; and `cargo fmt --all --check`.
`cargo clippy --locked -p umbel-plugin-todo -p umbel-todo --all-targets -- -D warnings` stops on
three Windows-only warnings in the host's `src/surfaces/http/bearer.rs`, which this change does not
touch; without `-D warnings` neither crate of this change has a warning.
