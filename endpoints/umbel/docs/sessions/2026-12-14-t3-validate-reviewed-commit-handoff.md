# Umbel confirm_binding Windows shared-store timeout (#5116)

- Date: 2026-12-14
- Area: phase 5, auth and hosted
- Issue: [#5116](https://github.com/lushly-dev/afd/issues/5116)
- Pull request: [#5238](https://github.com/lushly-dev/afd/pull/5238), on `t3/validate-reviewed-commit-handoff`

Investigated [#5116](https://github.com/lushly-dev/afd/issues/5116) by comparing the failing Windows
`Umbel (Windows, host)` run (`49151981352`, job `151225625109`) against the passing push run on the
same commit `86106224b` (`49151822113`, job `151200349600`):

- **Root cause (fixture timeout, not an ordering defect):** Immediately before
  `confirm_binding::an_approval_is_bound_to_its_actor_and_spent_once_across_instances` failed at
  `tests/it/confirm_binding.rs:150` (at `86106224b`), the host logged
  `WARN umbel::shared: the read limit's check took past store.lock_timeout_ms; the call is refused`
  (`src/shared/read_limit.rs:185`, the outer `tokio::time::timeout(store.lock_timeout_ms + 1s)`).
  The entire `tests/it` runner stalled for 7-12 s in that window (including mode-`none`
  `confirmations::*` tests that open no SQLite shared store, vs 1.16 s total in the passing run),
  so the first lazy open of `state/keys/limits.key` and `state/shared/limits.sqlite3` exceeded the
  6 s bound (`store.lock_timeout_ms` defaults to and is capped at 5 000 ms in hosted mode). No
  approval token had been minted and `second` was idle, ruling out an ordering defect.
- **Fix:** Added bounded retries (up to 5 attempts, 50 ms backoff) in
  `endpoints/umbel/tests/it/confirm_binding.rs` only on retryable `WORKSPACE_SHARED_TIMEOUT`
  responses (`call_through_shared_timeout` for registry calls, plus HTTP 503 / `structuredContent`
  timeout handling in `elicited` so the sibling HTTP confirmation test is guarded against the same
  read-limit stall, sharing `retry_shared_timeout`). Tightened actor-binding and replay refusal
  assertions in `an_approval_is_bound_to_its_actor_and_spent_once_across_instances` from bare
  `!success` to `APPROVAL_REQUIRED` and asserted exactly one minted token on the initial hold.
- **Verification:** On 2026-12-13 (`t3/fix-windows-binding-contention`, local commit `6d043c93e`),
  reproduced the shared nonce-store timeout path locally with `BEGIN IMMEDIATE` contention on
  `state/shared/nonces.sqlite3` (`spend_failures`) to confirm `call_through_shared_timeout` retries
  through `WORKSPACE_SHARED_TIMEOUT` without weakening actor binding or single-use guarantees;
  traced the read-limit outer timeout (`src/shared/read_limit.rs` `Err(_)` arm, which returns the
  same `shared_timeout("limits")` error shape) by reading (`pnpm verify` was interrupted
  mid-`umbel.yml` before push). On 2026-12-14 (`t3/validate-reviewed-commit-handoff`, reusing
  `6d043c93e`'s `confirm_binding.rs` byte-for-byte on Linux x86_64 with Node `v26.13.1` and
  PostgreSQL 16 tools in `/usr/lib/postgresql/16/bin` on `PATH`), ran full `pnpm verify` against
  base `2a47d19cf` (passing all triggered local suites: `specimen.yml`, `loam.yml`,
  `umbel-release-build.yml`, and `umbel.yml`, including PostgreSQL backend tests and
  `@afd/example-todo` conformance), synced base to `07b98d30e`, and confirmed `pnpm check`,
  `cargo fmt --all --check`, `cargo test --locked -p umbel --test it confirm_binding::`, and
  `node scripts/check-doc-lines.mjs`. Remote `Umbel (Windows, host)` runs in `umbel.yml` remain
  CI-only.
