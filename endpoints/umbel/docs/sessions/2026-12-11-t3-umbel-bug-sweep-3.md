# Umbel bug sweep: idle set-in-use test uses `lapsing_on_call` (#4855)

- Date: 2026-12-11
- Area: every other area
- Pull request: [#4929](https://github.com/lushly-dev/afd/pull/4929), on `t3/umbel-bug-sweep-3`

#4855: `idle::tests::a_set_in_use_keeps_its_lease_and_a_full_set_closes_what_is_put_back`
(`endpoints/umbel/store-embedded/src/idle.rs`) previously built its leased `Idle` set with
`Idle::with_lease(..., Duration::from_secs(4), true)`, leaving `idle_for` at the 500 ms
`IDLE_FOR` constant, and slept 20 ms per round before asserting `leased(&idle)` and
`exclusive_elsewhere(..., Duration::ZERO).is_none()`. A thread stall longer than 500 ms between
the last `put` and those assertions let the background reaper thread lapse the set on correct
code. The sibling test `this_process_closes_its_own_sets_before_it_deletes` also used
`Idle::with_lease(..., Duration::from_secs(60), true)`, whose `idle_for` was likewise capped at
500 ms by `IDLE_FOR.min(timeout / 4)`.

Both tests now build their sets with `lapsing_on_call` (one-hour `idle_for`), matching #4845's
fix for `a_leased_set_holds_handle_lock_shared_until_it_lapses`. In
`a_set_in_use_keeps_its_lease_and_a_full_set_closes_what_is_put_back`, the 20 ms sleep is
replaced by calling `idle.inner.lapse(...)` directly: round 0 checks at `Instant::now()` and
each later round checks at the previous round's deadline after waiting for `Instant::now()` to
tick past `last_used`, proving each `put` moves the deadline forward and keeps the lease without
depending on the 500 ms wall-clock lease.

Verified on 2026-12-11 on Windows: `cargo fmt --all --check`, `cargo clippy --locked -p umbel-store -p umbel-store-embedded --all-targets -- -D warnings`, `cargo test --locked -p umbel-store-embedded --lib idle::` (9 passed), `cargo test --no-fail-fast --locked -p umbel-store -p umbel-store-embedded` (99 unit tests in `umbel-store`, 84 unit tests and 340 integration tests passed in `umbel-store-embedded`, 1 ignored), and `node scripts/check-doc-lines.mjs`.

The rest of the sweep changed nothing in the code:

- #4696: no recurrence. 121 `umbel.yml` runs were created from 2026-12-10T04:15Z to
  2026-12-11T08:00Z (92 succeeded, 27 cancelled, 2 failed). The 2 failures —
  run 48684560675 (daily `main`, where both Windows jobs passed and
  `Umbel (fmt, clippy, test) (macos-latest)` failed in
  `migrate_fixtures::a_plugin_the_host_refuses_is_upgraded_from_its_own_workspace`) and run
  48667194202 (`Umbel knowledge (ubuntu-latest)` in
  `auto_approve::two_calls_at_once_apply_the_draft_once`) — contain no `did not exit`,
  `exited late`, or `still running`. Among the 27 cancelled runs, the only failed jobs were
  `Umbel (plugin isolation)` on runs 48553145506 and 48552660526; no cancelled run had a failed
  Windows job. Left open waiting for a recurrence with #4751's report.
- #4251: still held by the owner (design in #4726, `endpoints/umbel/docs/live-backup.spec.md`).
  Not started.
