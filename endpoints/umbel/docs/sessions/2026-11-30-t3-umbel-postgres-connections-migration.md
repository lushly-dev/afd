# Phase 6 step 4a: PostgreSQL connections, roles and migration (`umbel-store-postgres`)

- Date: 2026-11-30
- Area: phase 6, backends
- Issue: [#3306](https://github.com/lushly-dev/afd/issues/3306)
- Pull request: [#3588](https://github.com/lushly-dev/afd/pull/3588)
- Branch: `t3/umbel-postgres-connections-migration`

Created `endpoints/umbel/store-postgres/` (`umbel-store-postgres`, `publish = false`,
`sublayer: "base"` in `architecture.json`, quarantined with `routes: []` in
`scripts/release/inventory.json`) implementing phase 6 specification sections 4.1 to 4.5 and 4.10:

- **Dependencies:** added `tokio-postgres` `0.7.18`, `tokio-postgres-rustls` `0.14.0` (feature
  `aws-lc-rs`) and `deadpool-postgres` `0.14.2`. Audited all 31 newly added crates in
  `endpoints/umbel/Cargo.lock`: zero crates younger than the 3-day release age limit (newest is
  `unicode-properties` 0.1.5 from 2026-10-31), all permissive licenses, MSRV 1.97 compatible.
  `cryptoki` is deferred to step 4b.
- **Connections, TLS, SCRAM, roles and pooling (`connect.rs`, `socket_guard.rs`, `runtime.rs`, `error.rs`):**
  - TCP always enforces TLS 1.2/1.3 (`rustls` with explicit `aws-lc-rs` provider, `verify-full`
    using `ca_file`-only roots via `WebPkiServerVerifier` or platform roots via
    `rustls-platform-verifier`) and SCRAM-SHA-256 with `channel_binding = require`
    (`tls-server-end-point`), refusing `trust`, `password` (cleartext) and `md5` before sending
    any secret. Unix sockets (`#[cfg(unix)]`) enforce `SocketAuthGuard` at the PostgreSQL v3
    wire layer: passworded sockets enforce `ScramOnly` (refusing `trust`, `password` and `md5`
    with zero secret bytes sent), passwordless sockets enforce `PeerOnly` (refusing password
    challenges; server `pg_hba.conf` still distinguishes `peer` from `trust`), and world-writable
    non-sticky socket directories are rejected.
  - `PgPool` (runtime) and `PgAdminConnection` (admin) separate role intent in Rust types while
    `backends.roles` (`check_runtime_role`) enforces server-side privilege separation (checking
    attributes across `CURRENT_USER` + assumable `SET` roles, ownership across `USAGE | SET`,
    and schema `CREATE` across `CURRENT_USER` + `USAGE | SET` roles without `MEMBER` false
    positives). Dedicated connections sit outside the pool for advisory locks; full handshake
    duration is bounded (`lock_timeout_ms`); pool wait timeout maps to `Busy`, connect/recycle
    timeout and lost connections to `Unavailable { retryable: true }`; session settings apply
    atomically at startup (`application_name`, `statement_timeout`, `lock_timeout`,
    `idle_in_transaction_session_timeout`, `plan_cache_mode = force_generic_plan`,
    `search_path = pg_catalog, pg_temp`); server major/EOL validation covers PG 16–19 (unlisted
    majors rejected); `backends.pooling` probes cross-transaction GUC + advisory-lock isolation.
  - `PgRuntime` enforces `umbel_store::blocking::check()` before setup and on every `block_on`,
    runs directly on plain OS threads, spawns onto the dedicated `umbel-pg` runtime + waits on
    `std::sync::mpsc` inside outer Tokio `spawn_blocking` threads holding `in_blocking`, and
    calls `shutdown_background()` in `Drop` when dropped from an async worker.
- **Schema v1, transactions, forced RLS and migration (`schema.rs`, `tx.rs`, `migrate.rs`):**
  - `SchemaName` validates `us_` + 26 lowercase base32 chars of `HMAC-SHA256(naming_key, space_id)`
    (including `@state`).
  - Admin-only idempotent `migrate_meta` and `migrate_space` create `umbel_meta` (`schema_version = 1`
    plus 5 metadata tables) and all 20 per-space tables (`bytea`, `text COLLATE "C"`, `bigint` ms
    times, zero `jsonb`, GIN indexes on `bytea[]`), grant least-privilege runtime access (no
    `CREATE`, no ownership, `SELECT`-only on `schema_version`), fail closed on empty
    `schema_version` or unmanaged RLS policies, and enable + force four per-command RLS policies
    (`umbel_rls_select`, `umbel_rls_insert`, `umbel_rls_update`, `umbel_rls_delete`) on every
    table so `DELETE` and `UPDATE` are blocked in `read` mode even on a read-write transaction.
    `check_rls` inspects exact policy count, commands, roles and canonical predicates.
  - `tx.rs` opens read/write transactions with bound `pg_catalog.set_config(..., true)` settings
    and provides `begin_space_write_tx` locking `<schema>.head FOR UPDATE` immediately and
    enforcing `ensure_writable` for dense commit-ordered revisions.
- **Tests and CI:** added `tests/it/{main,connect,migrate,rls}.rs` (9 unit + 17 integration tests
  against `umbel-testkit-pg`, including Unix socket wire-level auth guard, `pg_temp` table
  shadowing, `INHERIT`/`SET` role checks, async drop safety, stalled TCP handshakes, exact row
  identities and per-command write refusal across all 26 tables). Wired `umbel-store-postgres`
  into `.github/workflows/umbel.yml` (`backends` job on Linux PG 16/18/19 and macOS daily PG 18;
  excluded from non-PG `check` test step) and `scripts/sync-ci.mjs` (`pnpm ci:sync`).
