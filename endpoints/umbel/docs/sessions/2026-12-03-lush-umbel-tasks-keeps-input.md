# Asking a person in a task: Umbel's task store keeps a gated task's input

- Date: 2026-12-03
- Area: phase 5, auth and hosted
- Branch: `lush/umbel-tasks-keeps-input`
- Issue: [#2507](https://github.com/lushly-dev/afd/issues/2507), under the owner's decision D231

AFD made `tasks` 1.1 the default in #3961, with the option following the store. `umbel_store`'s
`TaskStore` gains `keeps_input` (`false` by default); the embedded store returns `true` and the
host's `SqliteTasks` forwards it, so every hosted process serves a gated task command as a task
that asks through `input_required` and `tasks/update`, and every surface advertises `tasks` at
1.1. The choices are in the phase 5 specification's
[amendments from D231](../phases/5-auth-hosted/spec.md#amendments-from-d231-asking-a-person-in-a-task).

- **Store.** `umbel_store`'s `TaskRecord` gains `input` (`handler_started`, the snapshot, the
  question, the answer, `approval_refusal`) and `apply`, which mirrors AFD's; `TaskUpdate` gains
  `InputRequested`, `InputAnswered`, `Working` and `HandlerStarted`. The embedded store moves to
  `user_version` 4, table `tasks4`: a version 3 store's rows are copied in as tasks that keep no
  input, and `tasks3`, `tasks2` and `tasks` stay as empty views. Every update reads and writes the
  row in one `BEGIN IMMEDIATE` transaction.
- **Record.** `task-record.v2` (`task-record.v1` is superseded in `versions.rs`), with five
  examples. A gated task's input never changes and goes with the row; a finished task holds no
  question or answer; the status message is a phase name or AFD's waiting message.
- **What asks.** Only an embedder's command: manifest version 5 still refuses `task` beside a
  plugin's gates, and a hosted mode holds `mcp.approvals` at `enforce`, so an approval's task is
  refused at once with a stored refusal.

A review then found ten points, all fixed on the branch: rows evicted to make room now truncate
the log as purged rows do; an answer is refused by the store's clock read under the write lock;
a failure before the handler started says the command did not run and keeps a fixed
`details.reason`; `keeps_input` moved onto the store trait; the waiting message must name the
task's own command in the wording of its change; the refusal tests use a caller who may run the
command in another space; "two processes" became two hosts sharing the store file, in one OS
process (no subprocess case: the binaries the tests spawn register no gated task command, and a
plugin's command cannot be one); `ttlMs`'s description follows D228; and a lost lease while
asking has two store tests. Each new check was run against the code without its fix and failed.

A second review, after main's PostgreSQL state stores were merged in: `PgTaskStore` was ported to the
new types and stays a `tasks` 1.0 store (no input kept, the asking changes refused, a message kept
only when it names the task's command); the trait and the specification now say the types changed
and why `STORE_TRAITS_VERSION` stays 4; the allowlist of fixed reasons gained AFD's other
pre-handler values; a run budget spent before the handler started is kept as retryable
`TIMEOUT`; the late-answer test waits for the store's first clock read; and an end-to-end test
keeps a question open past a lease. The PostgreSQL tests were not run: this machine has no
PostgreSQL binaries.

A third merge, of main's shared deployments and `store-rebind` (568fea8d7): the host adapter takes
main's `Arc<dyn TaskStore>` backend and `from_store`, which a shared deployment uses for
PostgreSQL's `@state`, and still forwards `keeps_input`, so those HTTP surfaces advertise `tasks`
1.0 and refuse gated task commands; AFD reads the answer from whichever store a server is built
with (stdio's per-connection in-memory store keeps input), and `store-rebind --state` is CLI-only
and swaps no running server's store. The embedded store reads its clock once, under the write
lock, as main now does, so the late-answer test sets the clock before the lock is let go and adds
a control at 4 999. Main's `store-move --state` export read `tasks3`; it now reads `tasks4` with
every column, and a version 3 file not yet moved as before, with a test for each.

Verified again on 2026-12-03 on Windows after the third merge: `cargo fmt --all --check`,
`check-doc-lines` and clippy pass (the workspace less the embedded store, the two store crates, the
PostgreSQL crates, and `umbel` with `store-postgres`). The host's library 470, `it` 1,315 and
`it_logs` pass, and the store crates 76 and 48, and the embedded store 53 and 253. Three failures
are main's on Windows and fail at 568fea8d7 too: `checkpoint_truncates…`, main's new
`sqlite_write_freeze_prepare_clean_close…`, and `it`'s `cli_and_legacy_stdio_session_fit_on_a_1mib…`,
whose 1 MiB thread overflows its stack. The PostgreSQL tests need binaries this machine lacks. The
knowledge and sources plugins, with four threads: 25, 292 and 73 pass.
The todo harness's `--suite tasks --mode modern` against `umbel` and `umbel-mounted` passed 2
of 9 cases before the review (the todo plugin declares no task, and a mode `none` server serves
no tasks); it was not rerun. Follow-ups are rows in STATUS.md's phase 5 table.
