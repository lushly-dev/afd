# Tighten PostgreSQL runtime role privileges on `umbel_keyring` tables (#4010)

- Date: 2026-12-16
- Area: phase 6, backends
- Pull request: [#5350](https://github.com/lushly-dev/afd/pull/5350), on `t3/umbel-keyring-privileges`

Closes [#4010](https://github.com/lushly-dev/afd/issues/4010) under epic
[#1546](https://github.com/lushly-dev/afd/issues/1546).

- Advances `umbel_keyring` from schema v3 to **schema v4** (`KEYRING_SCHEMA_VERSION = 4`) in
  `endpoints/umbel/store-postgres/src/keyring/pg_migrate.rs`, revoking all direct `INSERT`,
  `UPDATE`, `DELETE`, and `TRUNCATE` privileges (table- and column-level) from `runtime_role`
  across all eight `umbel_keyring` tables (`SELECT` only on the seven readable tables; zero
  grants of any kind, table- or column-level, on `move_reservations`).
- Adds 15 narrowly scoped `SECURITY DEFINER` PL/pgSQL state-machine functions in
  `endpoints/umbel/store-postgres/src/keyring/pg_migrate_fns.rs` (owned by keyring admin with
  `SET search_path = pg_catalog, pg_temp`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE` to
  `runtime_role`), enforcing `umbel.mode`, server-generated `umbel-p-<16hex>` period handles,
  DB-enforced `umbel_keyring:root`, `alloc_intent`, and per-period `period_item` advisory locks,
  monotonic `generation`/`fence_seq`/`last_verified_at` counters with a PostgreSQL clock upper
  bound on backup verification timestamps, move-reservation and extended-key batch guards without
  leaking `attempt_token`, insert-only `epoch_copy_batch` preserving source lifecycle timestamps,
  and forward-only period and epoch lifecycle transitions (refusing direct deletion of `'current'`
  epochs or `'active'` periods).
- Migrates all PostgreSQL runtime keyring callers (`postgres.rs`, `postgres_verify.rs`,
  `pg_long_lived.rs`, `pg_state_authority.rs`, `postgres_ops.rs`, `postgres_admin.rs`, `admin.rs`,
  `keyring/mod.rs`, `memory/testkit_carry.rs`) to invoke the v4 functions, chunks `copy_epoch_keys`
  in `<= 4096`-row batches, reconciles `'destroyed'` period rows whose HSM key is still live in
  `resume_pending_destructions_scoped`, and keeps backup verification (`verify.rs`) compatible
  with v2, v3, and v4 keyring copies.
- Adds `endpoints/umbel/store-postgres/tests/it/keyring_privileges.rs` (13 tests) proving fresh
  and upgraded v3 -> v4 catalog privilege lockdown, v3 `verify_pg_keyring_pool`, direct DML
  `42501` denial on every mutable table, and abuse/concurrency rejection across the v4 state
  machines, plus a legacy v3 dump verification test in `verify_tests.rs` and direct-admin
  `ShareLock` race coverage in `verify_backup.rs`.
- Updates `endpoints/umbel/docs/phases/6-backends/spec.md` and `endpoints/umbel/docs/STATUS.md`
  with the `#4010` schema v4 contract.

Verified 2026-12-16 on PostgreSQL 16 + SoftHSM and Node 26.13.1 (exact commands and results in
the PR test plan).
