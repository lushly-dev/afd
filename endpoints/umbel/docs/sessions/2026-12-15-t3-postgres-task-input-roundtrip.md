# PostgreSQL task store keeps task input (AFD tasks 1.1)

- Date: 2026-12-15
- Area: phase 6, backends
- Issue: [#4544](https://github.com/lushly-dev/afd/issues/4544), on `t3/postgres-task-input-roundtrip`

Closes row 5 of the [store backends review](../review-store-backends-2026-12-06.md) under
[D231](../decisions.md), [D241](../decisions.md), and [D245](../decisions.md): `PgTaskStore`
now keeps a gated task's `TaskInput` sealed and delegates task updates to the shared
`TaskRecord::apply`, so shared deployments advertise AFD `tasks` 1.1 and certify suite version 5
([#4543](https://github.com/lushly-dev/afd/issues/4543)).

- **Baseline gap reproduction:** flipping `PgTaskStore::keeps_input()` to `true` before
  implementation failed suite version 5 on PostgreSQL 16.16 (38 groups, 268 cases, 0 skipped, 4
  failed — all four `state_tasks` input cases failed on the `tasks 1.0` creation refusal).
- **Implementation (`store-postgres/src/state/tasks.rs`, `tasks_room.rs`, `src/backends/config_digest.rs`, `src/moves/verify.rs`):**
  - Added `#[serde(default)] input: StoredTaskInput` to `TaskBody` so all input fields
    (`handler_started`, `snapshot`, `question`, `answer`, `approval_refusal`) round-trip sealed
    inside `sealed_body`, distinguishing `snapshot: None` (omitted) from `snapshot: Some(Value::Null)`
    (explicit `null`) while pre-#4544 rows without `"input"` decode as `TaskInput::default()`;
    updated `task_digest_value` to preserve the pre-#4544 digest shape for absent and non-null
    snapshots (keeping interrupted `store-move --state` cleanup receipts compatible) and add
    `"snapshotPresent": true` only for `Some(Value::Null)`.
  - Replaced the manual 1.0 update logic in `PgTaskStore::update` with the shared
    `TaskRecord::apply` under `FOR UPDATE`, preserving `StateClockMode::Database` timestamping
    on `updated_ms` while enforcing both caller-stamped `answer.at_ms` and PostgreSQL
    `clock_timestamp()` deadlines against `question.expires_ms`.
  - Updated `get`, `heartbeat`, `apply_task_lost`, and `tasks_room` (`finish_dead_leases_tx`,
    `make_room_tx`) to treat `TaskStatus::InputRequired` as unfinished alongside `Working`,
    clearing `question`, `answer`, `status_message`, and `approval_refusal` on `TASK_LOST` while
    preserving `snapshot` and `handler_started`.
  - Lifted the 1.0 `TaskInput` refusals in `create` and `import_task` while retaining all
    unrelated creation refusals (missing lease, non-working status, pre-populated
    question/answer/approval_refusal, duplicate id), returned `true` from `keeps_input`, and
    updated `store/capabilities.json` (`tasks.keeps_input.postgres.supports = true`).
  - Bumped `umbel-store-postgres` (`publish = false`) from `0.1.0` to `0.2.0` so pre-#4544
    certificates that only proved `claims_no_input` are rejected (`STORE_BACKEND_UNCERTIFIED`) until
    recertified, and bumped `deployment_config_digest` to `v11` with `tasksProfile: "1.1"` so
    pre-#4544 `tasks` 1.0 peers cannot register alongside `tasks` 1.1 peers.
- **Verification:**
  - Local PostgreSQL 16.16 + SoftHSM: `umbel-store-postgres` unit tests, suite version 5 full
    certification (38/38 groups, 268/268 cases, 0 skipped, 0 failed), `capability_register`,
    `state`, `canary` (five `TaskInput` plaintext canaries absent from `pg_dump`/PGDATA/WAL),
    `differential_state` (with tasks 1.1 operations), `umbel` `config_digest::` (v10 vs v11 peer
    digest separation) and `deployment::` (stale `0.1.0` cert refusal, mismatched-digest peer
    refusal, `TaskSupport::Optional` on gated plugin tasks, `store-move --state` task-input
    round-trip, and `tasks` 1.1 on `server/discover` + `initialize`), and `umbel-first-party`
    `exit_backends::shared_machines`.
  - Remote PostgreSQL 16, 18, and 19: passed in CI run `49744962436` on earlier PR `#5342` head
    `3280f906103d`; rerun of `umbel.yml`'s `backends` CI matrix (including the two changed
    `deployment::` tests in `Test (host backends)`) is pending on the rebased head.

Memory extraction work in [#4540](https://github.com/lushly-dev/afd/issues/4540) /
[#5269](https://github.com/lushly-dev/afd/pull/5269) was left untouched and
[#1546](https://github.com/lushly-dev/afd/issues/1546) remains untouched.
