# A plugin's gated task on a task store supplied after seal

- Date: 2026-12-06
- Area: phase 5, auth and hosted
- Branch: `t3/server-gated-tasks-idempotency-cap`
- Issue: [#4050](https://github.com/lushly-dev/afd/issues/4050)
- Pull request: [#4484](https://github.com/lushly-dev/afd/pull/4484)

The owner chose option B on the issue: a per-server override in AFD Rust alone, with a parity
note, and no change to `spec/tasks.md`.

**AFD.** `McpServer::with_inline_gated_tasks(names)` serves a named command that declares
`task = "optional"` and asks a person inline while the server does not ask a person in a task (its
store keeps no input and `TaskOptions::with_allow_input` is not `true`). It decides when asked,
not when set, so it holds for a store set before or after it and carries to every clone. Such a
server builds, reports the command as `task: "never"` in `tools/list`, grouped tools and
`afd-detail`, and runs a call inline when the request declares the tasks extension. A server
whose store keeps input serves the declared task, and the registry keeps the declaration.

**Umbel.** The loader records each plugin's gated task commands (`LoadedPlugins::gated_tasks`),
and seal names them to the host's server. Seal's own downgrade, from the state overrides' store,
is unchanged. The testkit's stdio seam and an embedder's store on `Host::mcp_server()` now serve
such a command inline instead of failing closed.

**Verified** 2026-12-06: `packages/rust/tests/server_task_input_review.rs`'s
`inline_gated_tasks_serve_a_gated_optional_command_inline_over_a_one_zero_store`, and
`src/surfaces/mcp_tests.rs`'s
`stdio_on_a_store_that_keeps_no_input_serves_a_plugin_s_gated_task_inline`. The Umbel test is a
v8 plugin with a gated `optional` command, served through `serve_stdio_on_transport_with_store`
on a store that keeps no input. It also fails when the host names nothing.
