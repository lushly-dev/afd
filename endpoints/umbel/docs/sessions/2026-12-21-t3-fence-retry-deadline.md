# Measure `fence_retry_bounds_lock_wait_to_verify_deadline` from the retry window

- Date: 2026-12-21
- Area: phase 6, backends
- Pull request: on `t3/fence-retry-deadline` (Refs [#5531](https://github.com/lushly-dev/afd/issues/5531); PR number omitted under single-push delivery without post-PR fold or extra commit)

Scheduled Umbel run 50856313701 (`Umbel backends (ubuntu-latest, PostgreSQL 17)`, job 156966437727)
failed only `state_authority::fence_retry_bounds_lock_wait_to_verify_deadline` with
`elapsed=4.816316187s` against the `3_300ms` upper bound after returning `StoreError::Busy`. This
test was the unpatched sibling of the two `state_authority_fence.rs` deadline tests fixed in
[#4751](https://github.com/lushly-dev/afd/pull/4751) for [#4647](https://github.com/lushly-dev/afd/issues/4647).

Under controlled 1-core CPU saturation (24 busy-loop workers plus 4 parallel copies on isolated
disposable local PostgreSQL 16 clusters, `UMBEL_PG_BIN_DIR=/usr/lib/postgresql/16/bin`), the
unmodified test failed 4 of 4 (`elapsed=4.828s` to `5.031s`). In a separate instrumented trace run
under the same 1-core load (`elapsed=5.986s` to `6.319s`, 4 of 4 failed), the production 2-second
retry deadline (`advance_and_verify_authority_fence_on`) returned `StoreError::Busy` in `2.023s` to
`2.066s` across all 4 copies, while the test's pre-call timer included `~3.96s` to `4.27s` of
pre-deadline setup (initial Phase 1 `0.56s–0.62s`, peer dedicated connection and two 3-phase peer
advances `2.08s–2.27s`, lock-holder setup `1.09s–1.29s`, and the initial Phase 2 keyring call
`0.09s–0.11s` before the keyring-ahead mismatch starts `retry_started`). The lock holder also began
its 4-second sleep before the keyring mismatch completed.

`FenceHookKeyring` in `store-postgres/tests/it/state_authority.rs` now exposes `on_advance_after`,
matching `AdvanceHookKeyring` in `state_authority_fence.rs`. `on_advance` performs only the two
peer advances; `on_advance_after` acquires the EXCLUSIVE `{s}:deployment-instances` advisory lock,
records the retry-window start instant immediately before `retry_started` begins, and then releases
the lock holder to count its 4-second hold from that mark. The test retains `expose_pg_pool = true`,
`StoreError::Busy`, and the strict `< 3_300ms` deadline. No production code, workflow, timing
constant, `#5342` task, or release files changed.

Verified 2026-12-21 on Linux x64 with PostgreSQL 16 (`UMBEL_PG_BIN_DIR=/usr/lib/postgresql/16/bin`):

- Controlled 1-core saturation (24 busy loops + 4 parallel copies): 4 of 4 passed.
- Mutation check (temporarily removing `apply_deadline_lock_timeout_tx` in
  `read_observed_seq_on_client`, then restoring): failed as expected with `elapsed=4.004s`.
- `(endpoints/umbel) cargo fmt --all --check`: passed.
- `(endpoints/umbel) cargo clippy --locked -p umbel-testkit-pg -p umbel-store-postgres --all-targets -- -D warnings`: passed.
- `(endpoints/umbel) cargo test --locked --no-fail-fast -p umbel-testkit-pg -p umbel-store-postgres`:
  `umbel-store-postgres` 127 unit + 332 integration passed (1 ignored); `umbel-testkit-pg` 5 unit +
  7 integration passed.
- `pnpm check` (Node `v26.13.1`): 32/32 checks passed.
