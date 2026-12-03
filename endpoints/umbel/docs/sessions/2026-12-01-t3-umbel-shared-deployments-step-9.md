# Phase 6 step 9: shared deployments

- Date: 2026-12-01 (completed 2026-12-03 across stacked PRs 1–3)
- Area: phase 6, backends
- Issue: [#3317](https://github.com/lushly-dev/afd/issues/3317)
- PRs: [#3756](https://github.com/lushly-dev/afd/pull/3756) (1/3, merged), [#3986](https://github.com/lushly-dev/afd/pull/3986) (2/3), PR 3/3 (`t3/umbel-phase6-shared-state-pr3`)
- Decisions: [D134–D149, D235](../decisions.md)

Implemented PostgreSQL's `umbel_store::state` backend, upgraded PostgreSQL certification from `Space` to `Full` (38 groups, 249 cases, 0 failures, 0 skips), wired `deployment.instances = "shared"` across the Umbel host with multi-instance startup guards, per-connection authority fences, and `store-rebind --state`, and implemented `store-move --state --to <backend>` and `store-move-abort --state`:

- **PR 1/3 (#3756, merged) — PostgreSQL `@state` stores & `Full` certification:**
  - Built all eight `umbel_store::state` stores across 14 `@state` tables (13 epoch-bearing with canonical JSON mirrors, 4 per-command forced RLS policies per table, `StateClockMode::Database` for live stores, `state_lookup` + `state_lookup_prev` rotation).
  - Upgraded `store-postgres/tests/it/conformance.rs` and `store-certify` from `Space` to `Full` (38 groups, 249 cases, 0 failures, 0 skips) with live `Database`-clock verification and durable `umbel_meta.certify_scratch` crash recovery.
- **PR 2/3 (#3986) — Shared deployments, authority fences, and `store-rebind --state`:**
  - Advanced `umbel_keyring` to schema v2 (`state_binding`), added per-physical-connection authority fencing (`PgConnectionManager`, `AuthorityPinnedConn`, primary-identity binding across pool and serving lease), `HostKeyBootstrapLock`, `StartupKeyLoadFence`, `SharedStateHub`, exhaustive `deployment_config_digest`, `ActiveDispatches` draining across HTTP and stdio surfaces, and CLI-only `umbel store rebind --state`.
- **PR 3/3 — `store-move --state` and `store-move-abort --state`:**
  - Advanced `umbel_keyring` to **schema v3** (`KEYRING_SCHEMA_VERSION = 3`, idempotent v2 -> v3 upgrade): added forced-RLS `umbel_keyring.move_reservations` with **zero** direct runtime table grants (`REVOKE ALL` from `PUBLIC` and `runtime_role`), enforcing forward-only `absent -> open -> sealed -> cleaning` transitions and token redaction through narrowly scoped `SECURITY DEFINER` state-machine functions (`SET search_path = pg_catalog, pg_temp`).
  - Added CLI-only, operator-only `store-move --state --to <backend>` and `store-move-abort --state` (`src/moves/{mod,inventory,state,state_abort,verify}.rs`, `src/commands/store_move.rs`, `store-postgres/src/state/{move_reserve,fs_cleanup}.rs`, `store-postgres/src/keyring/pg_move_keys.rs`, `windows/src/delete.rs`), pinning `AuthorityPinnedConn` across copy/verification/host-key import/receipt commit, requiring authority-verified `inspect_state_move_ownership` before ever removing `state/state-move.json`, preserving matching active moves across `store-rebind --state`, and adding `"store-move"` + `"store-move-abort"` to `loam-os`'s `LOCAL` table.
  - Added integration coverage in `store-postgres/tests/it/state_move.rs`, `endpoints/umbel/tests/it/{deployment,certify,journal_required}.rs`.
