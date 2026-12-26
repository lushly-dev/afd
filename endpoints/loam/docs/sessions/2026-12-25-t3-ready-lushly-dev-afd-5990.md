# Loam automation polls skip idle state writes and reuse the event head

- Date: 2026-12-25
- Area: phase 7, builder
- Pull request: on `t3/ready-lushly-dev-afd-5990`, for [#5990](https://github.com/lushly-dev/afd/issues/5990)

`claimRound` in `endpoints/loam/packages/kernel/src/automations/store.ts` wrote a new `automation_state_ver` key and `automation_state` row for every enabled automation on every 30-second poll even when no events arrived, and read `app_event_head` once per automation instead of once per round. In addition, `stateOps` used `op: 'put'` (which shallow-merges with the existing row in every `local-db` adapter), leaving a settled or interrupted run's `open` field on `automation_state` so subsequent idle polls kept seeing `state.open`.

- **Skip idle writes:** `claimRound` tracks whether an automation's state actually changed (cleared `open`, unpersisted `interrupt`, `missed` run, cursor advance, or claimed run) and skips `stateOps` / `written` when nothing changed. After `interrupt` persists a lapsed run's state, `claimRound` does not perform a second idle write.
- **Read `app_event_head` once per round:** `claimRound` lazily caches `headOf(person)` for the round, cutting 20 idle polls across 5 automations from 100 head reads to 20 (80 fewer reads).
- **Clear `open` on replace:** `stateOps` writes `automation_state` with `op: 'create'` (full-row replace without `createOnly`) so clearing `open` removes it from the stored row and subsequent idle polls stay write-free after a run settles or is interrupted. If an existing store holds a stale `open` whose ended run and end rows were pruned by retention, `interrupt` clears `open` without counting a spurious failure.
- **Measured (20 `claimRound` calls, 5 enabled automations, nothing new):** write transactions `100 -> 0` (batch ops `200 -> 0`, `automation_state_ver` rows `100 -> 0`), `app_event_head` reads `100 -> 20` (total `store.get` reads `300 -> 220`).

Verified on 2026-12-25 on Linux by `automations/store.test.ts` (25 tests, including the `#5990` idle-poll, post-settle, stale-open, pruned-open, delete-race, and post-interrupt cases) and all 5 automation suites (43 tests before -> 44 tests after).
