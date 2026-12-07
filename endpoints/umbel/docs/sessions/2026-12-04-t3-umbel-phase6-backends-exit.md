# Phase 6 step 11: the backends exit (`exit_backends`)

- Date: 2026-12-04
- Area: phase 6, backends
- Pull requests: [#4172](https://github.com/lushly-dev/afd/pull/4172) (`t3/umbel-pg-preflight-and-rtt`), [#4190](https://github.com/lushly-dev/afd/pull/4190) (`t3/umbel-pg-limits-cache`), [#4207](https://github.com/lushly-dev/afd/pull/4207) (`t3/umbel-pg-journal-batch`), and PR (d) on `t3/umbel-phase6-exit-backends` ([#3320](https://github.com/lushly-dev/afd/issues/3320))

Implements the phase 6 backends exit criterion (section 9 of the
[phase 6 specification](../phases/6-backends/spec.md)) and lands the PostgreSQL shared-deployment
throughput improvements required to clear exit point 5's `>= 300` journaled commands/s floor across
four stacked pull requests under the owner's two decisions of 2026-12-04 ([D242](../decisions.md)
and [D243](../decisions.md)):

1. **PR (a) [#4172](https://github.com/lushly-dev/afd/pull/4172) — Startup preflight and keyring
   RTTs.** Removes per-request keyring/preflight overhead on PostgreSQL spaces and `@state` while
   preserving certification tamper checks, expired-epoch reconciliation, and 30-second generation
   refresh bounds (`tests/it/preflight_hardening.rs`).
2. **PR (b) [#4190](https://github.com/lushly-dev/afd/pull/4190) — PostgreSQL rate-limit window
   digest cache.** Adds an ordered SHA-256 digest fast path for `PgLimitStore` with bracketed
   database-clock sampling (`simple_query` capturing `statement_timestamp()` and
   `clock_timestamp()` around the `REPEATABLE READ` snapshot) and exact `before == after` admission
   checks so warm calls skip redundant per-row AEAD without weakening cross-instance limits or
   retry-delay accuracy (`tests/it/state_hardening.rs`).
3. **PR (c) [#4207](https://github.com/lushly-dev/afd/pull/4207) — Journal group commit (D242).**
   Adds per-instance, per-space journal group commit (`store-postgres/src/state/events_batch.rs`,
   up to 64 entries per batch, bulk `unnest` inserts in 16 MiB chunks, bounded `lock_timeout_ms`
   queue waits with atomic cancellation, transaction-local `synchronous_commit >= local`, strict
   per-item sequence/space validation and panic isolation) and narrows non-journal `@state` writes
   from `FOR SHARE` to `FOR KEY SHARE` (`tests/it/event_batching.rs`).
4. **PR (d) `t3/umbel-phase6-exit-backends` — `exit_backends` suite, CI wiring, and D243.**
   Adds `first-party/tests/it/exit_backends/` behind `#[cfg(feature = "store-postgres")]` (8 tests
   covering all 7 exit points of section 9: certified embedded + PG with runtime-role
   `store-certify`, `mac` tamper refusal, and `STORE_BACKEND_UNCERTIFIED`; clean and mid-rotation
   knowledge, memory, and `knowledge-eval` parity; online space moves, `SPACE_MOVING`, D240
   `move.json` retention, revert refusal, move back, and post-`switched` crash recovery;
   cross-backend `store-backup`/`store-restore` and tamper refusal; two-machine
   `instances = "shared"` behind phase 5's balancer with OAuth approvals, cross-machine nonce
   replay refusal, `TASK_LOST`, usage, third-machine startup refusals including a real PG v3
   transaction-pooling proxy, `hosted_leaks` re-run on PostgreSQL, and 64-caller journal
   throughput; end-to-end erasure across `pg_dump`s, keyring copies, `PGDATA`/`pg_wal` canaries,
   and `files` keyring contrast via `TestKeyService` and `TestClock` for deterministic time-travel;
   and all-embedded `single` workspace unchanged). Wires
   `umbel-first-party --features store-postgres` clippy, isolated `--release --test-threads=1`
   `exit_backends::` (D243), and unchanged `--release` `exit_hosted::` into
   `.github/workflows/umbel.yml`'s `backends` job, sets `UMBEL_CERTIFICATION_OUT` on `knowledge`
   to retain the signed embedded certification report, registers `pg_dump` in `scripts/affected.mjs`,
   and syncs `scripts/affected/suites.generated.mjs`.

## Throughput measurements

Measured with 64 concurrent persistent-TLS callers across two `umbel-first-party serve --http`
instances (`instances = "shared"`, mode `oauth`, balancer `TCP_NODELAY`) sending 1,280 timed
journaled space-less `plugin-list` calls (the best case for D242 group commit: one stream, no
projected events) against local macOS PostgreSQL 17.11:

- Baseline before PRs (a)–(c), debug build: **126.9 cmd/s** (10,084 ms).
- After PRs (a)–(c), `--release` build (D243): **782.5 cmd/s** (1,635 ms) and **817.4 cmd/s**
  (1,565 ms) isolated (`--test-threads=1`; 572.8–612.5 cmd/s under parallel test load) — >2.6×
  the 300 cmd/s floor.
- Linux CI runners (PostgreSQL 16, 18, 19) log `UMBEL_EXIT_BACKENDS_THROUGHPUT` in `umbel.yml`'s
  `backends` job.
- First Linux CI figures, one burst each (release): PostgreSQL 16 288.1; PostgreSQL 18 385.3,
  390.3, 585.0; PostgreSQL 19 305.4, 482.4, 519.6 cmd/s. The twofold spread on one runner type led the
  owner to amend D243 on 2026-12-05: three bursts, the floor applies to the best, every figure printed.

## Verification

Verified 2026-12-04 on macOS (Apple Silicon, PostgreSQL 17.11, SoftHSM):

- `cargo fmt --all --check`
- `cargo clippy --locked -p umbel-first-party --features store-postgres --all-targets -- -D warnings`
- `cargo clippy --locked -p umbel-first-party --all-targets -- -D warnings`
- `cargo test --locked --release -p umbel-first-party --features store-postgres --test it -- exit_backends:: --nocapture` (8/8 passed, 612.5 cmd/s)
- `cargo test --locked -p umbel-first-party --test it -- hosted_leaks::`
- `cargo test --locked -p umbel --test it -- no_auth_server::`
- `node scripts/sync-ci.mjs --check`, `actionlint .github/workflows/umbel.yml`,
  `node scripts/check-file-size.mjs`, `node scripts/check-doc-lines.mjs`,
  `node scripts/check-orphan-files.mjs`
- `botcore-factory`: `uv lock --check`, `ruff check`, `ruff format --check`, `mypy src`,
  `pytest -q` (1,781 passed, 34 skipped)
- Not run locally: Linux CI PostgreSQL 16/18/19 legs, daily macOS PG 18 leg, Windows/wasm32 legs,
  and full `loam.yml`/`specimen.yml` suites (run remotely by CI).
