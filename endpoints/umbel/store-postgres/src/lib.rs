//! `umbel-store-postgres`: Umbel's PostgreSQL store backend (phase 6 specification, section 4).
//!
//! Step 4a implements sections 4.1 to 4.5 and 4.10:
//! - [`connect`]: verified TLS 1.2/1.3 (`verify-full` on `aws-lc-rs`), SCRAM-SHA-256 with
//!   required `tls-server-end-point` channel binding, Unix sockets with wire-level auth guard
//!   (SCRAM-only when passworded; password-challenge refusal when passwordless, with server
//!   `pg_hba.conf` distinguishing `peer` from `trust`), runtime vs admin role separation, bounded
//!   pooling, session settings, server major/EOL checks and `backends.pooling`.
//! - [`runtime`]: dedicated Tokio runtime wrapper respecting [`umbel_store::blocking::check`]
//!   and safe to drop from an async runtime context.
//! - [`schema`]: validated HMAC-derived space schema names (`us_<26 base32>`), `umbel_meta` and
//!   all 20 per-space tables (`bytea`, `text COLLATE "C"`, `bigint` times, zero `jsonb`).
//! - [`tx`]: transaction-local `search_path = pg_catalog, pg_temp`, `umbel.mode` and
//!   `umbel.reader` via `pg_catalog.set_config`, `head`-row serialisation, and advisory lock keys.
//! - [`migrate`]: admin-role-only idempotent schema v1 creation and upgrade, least-privilege
//!   runtime grants, forced per-command row-level security policies, and schema/RLS inspection.

pub mod connect;
mod error;
pub mod migrate;
pub mod runtime;
pub mod schema;
#[cfg(unix)]
mod socket_guard;
pub mod tx;

pub use connect::{
    DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS, DEFAULT_LOCK_TIMEOUT_MS, DEFAULT_POOL_SIZE,
    DEFAULT_STATEMENT_TIMEOUT_MS, MIN_SUPPORTED_MAJOR, PgAdminConnection, PgConnectConfig,
    PgDedicatedConnection, PgEndpoint, PgPool, PgRole, PgRoleCredentials, RoleCheckReport,
    SUPPORTED_MAJORS, check_pooling_roundtrip, check_server_support, today_utc,
};
pub use migrate::{
    MigrationReport, MigrationStatus, RlsCheckReport, check_database_schemas, check_rls,
    check_schema_version, drop_space_schema, migrate_meta, migrate_space,
};
pub use runtime::PgRuntime;
pub use schema::{
    META_SCHEMA, META_TABLES, SCHEMA_VERSION, SPACE_ACCESS_TABLES, SPACE_PRIVILEGED_TABLES,
    SPACE_SHARED_TABLES, STATE_SPACE_NAME, SchemaName, all_space_tables,
};
pub use tx::{
    AdvisoryNamespace, HeadRow, TxAccess, TxMode, advisory_lock_key, begin_read_tx,
    begin_space_write_tx, begin_write_tx, check_readable_head, format_bytea_array, lock_head,
    next_doc_rev, next_memory_rev,
};
