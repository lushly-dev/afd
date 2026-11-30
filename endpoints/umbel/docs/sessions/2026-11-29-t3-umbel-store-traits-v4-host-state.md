# Phase 6 step 2, PR 3: the task, cursor and key stores

- Date: 2026-11-29
- Area: phase 6, backends
- Pull request: [#3400](https://github.com/lushly-dev/afd/pull/3400), on `t3/umbel-store-traits-v4-host-state`
- Issue: [#3284](https://github.com/lushly-dev/afd/issues/3284)

`umbel-store-embedded` now holds the host's task store (`SqliteTasks`, `state/shared/tasks.sqlite3`),
its cursor files (`FileCursors`, `state/spaces/<space>/cursors/`) and its keys (`FileKeys`,
`state/keys/`), each over the file the host already kept, in the same format. The host's
`src/shared/tasks.rs`, `src/events/store.rs` and `src/workspace/keys.rs` decide what a row may hold,
who owns it, which keys a principal's cursor has and how failures read, and leave the files to those
stores.

PR 2 left a follow-up: the host's `src/shared/` kept SQLite copies of the nonce, limit, person and
usage stores for builds without `store-embedded`. This PR resolves it. `umbel-store-embedded` gains
the features `store` (the default) and `sqlite`; with neither it holds the key and cursor files only.
The host links it in every build, `auth` turns on `sqlite` and `store-embedded` turns on `store`, so
the copies are deleted and the host links `rusqlite` only in its tests. `umbel.yml` lints `auth`
without `store-embedded`, which no job built before.

The traits PR 1 drafted changed where the host's behaviour did not fit them: `TaskStore` reads the
host's clock at each decision and takes the renewal window, a completed task carries the result for
either kind of command, and `CursorStore::read` names the key it found. A new host test compares
`umbel_store::state::task_lost_result` with AFD's own `TASK_LOST` result; it found that the draft
lacked `resultType: "complete"`. The specification's amendments from step 2 list each change.

`EventLog` is not here. Its trait is one atomic append of a journal entry and its events, while the
host's segmented journal appends under `state/lock` with a group commit and projects each space
later under its own lock (D230). Writing it over the host's files meant another format or a rewrite of
the journal, so it has a pull request of its own, before the suite's, which amends the trait first
(the specification's follow-ups).

Also from PR 2's last review: the two retire comments now cover a database without its schema, an
import whose rollback fails names each half that failed, and the schema-less retire test asserts
that `store/` is emptied.

The review (Opus 5.5 and GPT-6.2 Astra, both `high`) found five blockers, all fixed and re-checked:
key and cursor reads moved off the runtime with `block_in_place`, which panics in a Tokio `LocalSet`
(they now run inline under the blocking guard, as the host always read them, with a test that fails
the old way); a discarded progress message skipped the purge; `update` read the clock too early; a
duplicate id evicted a finished task before it was refused; and the import rollback dropped a failed
file removal.

Verified on 2026-11-29 on macOS, each `pnpm verify --list` step on its own: `cargo fmt`, the
workspace and store clippy legs, the four `--no-default-features` host builds (`auth` among them),
the wasm32-wasip2 lint and build, `hello-mcp`; tests: stores 339, host 1744, the rest of the
workspace 1207, `umbel-testkit-pg` 12, loam-os 240, Loam's mounted tests 31, the todo conformance
suites in all ten modes and `external-clients.sh`.
