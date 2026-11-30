# Umbel task document access: re-checking a task's reader filter

- Date: 2026-11-30
- Area: phase 5, auth and hosted
- Pull request: [#3593](https://github.com/lushly-dev/afd/pull/3593), on `lush/umbel-task-document-access`

Implemented phase 1 of `docs/features/proposed/mcp-client-features/umbel-task-document-access.proposal.md`
(epic [#2497](https://github.com/lushly-dev/afd/issues/2497)), after [#3391](https://github.com/lushly-dev/afd/issues/3391)
landed in [#3476](https://github.com/lushly-dev/afd/pull/3476):

- Added `TaskRecord::readers` and `TaskAccessCheck` to `TaskStore::get` (`endpoints/umbel/store/src/state/tasks.rs`)
  so backends check both `space` and recorded reader digests before decoding `result`/`error`, purging, or
  settling a dead lease.
- Upgraded `umbel-store-embedded`'s `SqliteTasks` (`endpoints/umbel/store-embedded/src/state/tasks.rs`) to schema
  `user_version` 3 and table `tasks3` (adding `readers TEXT NOT NULL`, dropping the unused `content_until_ms`
  column), dropping pre-change `tasks`/`tasks2` tables on upgrade and keeping both names as empty views (`tasks2`
  preserving all 19 version 2 columns including `content_until_ms`) so older hosts fail closed. Post-commit WAL
  truncation is best effort while an older snapshot holds the WAL open and retries on later purging writes
  (`create`, `update`, `purge_expired`, and purge-on-read) once released. Malformed `readers` JSON is treated as unknown (`Ok(None)`) on caller-facing reads so it cannot act
  as an existence oracle (`-32603` vs `-32602`).
- Recorded per-row keyed digests of the creator's `reader_filter` in `SqliteTasks::create_for`
  (`endpoints/umbel/src/shared/tasks.rs`) via `keyed_name("reader", key, &["task-reader", task_id, token])`, and
  enforced non-empty containment in `SqliteTasks::get_for` for checked callers (exempting the operator and
  un-narrowed mode `none`, matching `#3011`).
- Added unit, conformance, two-host (`endpoints/umbel/tests/it/tasks.rs`), and two-OS-process
  (`endpoints/umbel/first-party/tests/it/exit_hosted/tasks.rs`) tests, and updated the phase 5 specification
  (`endpoints/umbel/docs/phases/5-auth-hosted/spec.md`), section 12.2's task-command rule, and the 2026-11-28
  follow-up row.

Verified 2026-11-30 on Linux (`umask 022`):
- `cargo test -p umbel-store --features conformance` (67 unit + 48 integration passed);
- `cargo test -p umbel-store-embedded --test it state_tasks` (11 passed), `conformance` (6 passed, embedded v4 certified), `suite_v4_detects` (7 passed);
- `cargo test --lib shared::tasks` (32 passed) and `cargo test --test it tasks::` (22 passed);
- `cargo test -p umbel-first-party --test it exit_hosted::tasks::a_task_is_unknown_across_two_os_processes_once_a_claim_group_is_lost` (1 passed across two `umbel-first-party serve --http` OS processes);
- `cargo clippy --workspace --all-targets -- -D warnings`, `cargo clippy --no-default-features -- -D warnings`, and `cargo fmt --all -- --check`;
- `pnpm check` (28/28 gates passed).
