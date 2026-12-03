//! Admin-only idempotent migration and schema DDL for `umbel_keyring` (phase 6 specification,
//! section 4.7; D138, D149).

use std::sync::Arc;

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::connect::PgAdminConnection;
use crate::error::map_pg_error;
use crate::keyservice::now_ms;
use crate::migrate::{
    MigrationReport, MigrationStatus, RlsKind, acquire_migration_lock, apply_rls_policies,
};
use crate::schema::{quote_ident, validate_pg_name};
use crate::tx::{TxMode, begin_write_tx};

/// Schema name holding the PostgreSQL keyring tables.
pub const KEYRING_SCHEMA: &str = "umbel_keyring";
/// Supported PostgreSQL keyring schema version (`2` adds `state_binding`).
pub const KEYRING_SCHEMA_VERSION: u32 = 2;
/// Required key-handle prefix for period keys (disjoint from [`ROOT_KEY_PREFIX`]).
pub(crate) const PERIOD_KEY_PREFIX: &str = "umbel-p-";
/// Required key-handle prefix for root keys (disjoint from [`PERIOD_KEY_PREFIX`]).
pub(crate) const ROOT_KEY_PREFIX: &str = "umbel-root-";
/// All tables inside `umbel_keyring`.
pub const KEYRING_TABLES: &[&str] = &[
    "schema_version",
    "state",
    "period_keys",
    "epoch_keys",
    "long_lived_keys",
    "pending_key_destructions",
    "state_binding",
];

fn keyring_tables_ddl() -> &'static str {
    r#"
CREATE TABLE IF NOT EXISTS umbel_keyring.schema_version (
    id         smallint PRIMARY KEY CHECK (id = 1),
    version    integer  NOT NULL CHECK (version >= 0),
    updated_at bigint   NOT NULL
);

CREATE TABLE IF NOT EXISTS umbel_keyring.state (
    id               smallint         PRIMARY KEY CHECK (id = 1),
    generation       bigint           NOT NULL DEFAULT 1 CHECK (generation >= 1),
    root_key_handle  text COLLATE "C" NOT NULL CHECK (root_key_handle LIKE 'umbel-root-%'),
    root_created_at  bigint           NOT NULL,
    last_verified_at bigint,
    updated_at       bigint           NOT NULL
);

CREATE TABLE IF NOT EXISTS umbel_keyring.period_keys (
    backend_id   text COLLATE "C" NOT NULL,
    period_id    bigint           NOT NULL CHECK (period_id >= 0),
    key_handle   text COLLATE "C" NOT NULL UNIQUE CHECK (key_handle LIKE 'umbel-p-%'),
    state        text COLLATE "C" NOT NULL,
    created_at   bigint           NOT NULL,
    destroyed_at bigint,
    PRIMARY KEY (backend_id, period_id)
);

CREATE TABLE IF NOT EXISTS umbel_keyring.epoch_keys (
    backend_id  text COLLATE "C" NOT NULL,
    schema_name text COLLATE "C" NOT NULL,
    epoch       bigint           NOT NULL CHECK (epoch >= 1),
    period_id   bigint           NOT NULL CHECK (period_id >= 0),
    state       text COLLATE "C" NOT NULL,
    wrapped_key bytea            NOT NULL,
    created_at  bigint           NOT NULL,
    switched_at bigint,
    retired_at  bigint,
    PRIMARY KEY (backend_id, schema_name, epoch),
    FOREIGN KEY (backend_id, period_id) REFERENCES umbel_keyring.period_keys (backend_id, period_id)
);
CREATE INDEX IF NOT EXISTS epoch_keys_period_idx ON umbel_keyring.epoch_keys (backend_id, period_id);

CREATE TABLE IF NOT EXISTS umbel_keyring.long_lived_keys (
    name            text COLLATE "C" PRIMARY KEY,
    version         bigint           NOT NULL DEFAULT 1 CHECK (version >= 1),
    root_key_handle text COLLATE "C" NOT NULL CHECK (root_key_handle LIKE 'umbel-root-%'),
    wrapped_key     bytea            NOT NULL,
    created_at      bigint           NOT NULL,
    updated_at      bigint           NOT NULL
);

CREATE TABLE IF NOT EXISTS umbel_keyring.pending_key_destructions (
    key_handle   text COLLATE "C" PRIMARY KEY,
    kind         text COLLATE "C" NOT NULL,
    created_at   bigint           NOT NULL,
    destroyed_at bigint
);

CREATE TABLE IF NOT EXISTS umbel_keyring.state_binding (
    id                      smallint         PRIMARY KEY CHECK (id = 1),
    state_system_identifier text COLLATE "C" NOT NULL,
    state_database          text COLLATE "C" NOT NULL,
    state_endpoint          text COLLATE "C" NOT NULL DEFAULT '',
    state_timeline_id       integer          NOT NULL DEFAULT 1 CHECK (state_timeline_id >= 1),
    fence_seq               bigint           NOT NULL DEFAULT 1 CHECK (fence_seq >= 1),
    fence_nonce             text COLLATE "C" NOT NULL DEFAULT '',
    bound_at                bigint           NOT NULL
);
"#
}

/// Create or idempotently migrate `umbel_keyring` on the **keyring cluster** under the keyring
/// admin role, applying forced per-command RLS policies and least-privilege runtime grants.
///
/// # Errors
/// - [`StoreError::Invalid`] if `runtime_role` is invalid or equals the admin role.
/// - [`StoreError::SchemaMismatch`] if `umbel_keyring.schema_version` is newer than supported.
/// - [`StoreError::Corrupt`] if `schema_version` is empty or an unmanaged RLS policy exists.
pub fn migrate_keyring(
    admin: &PgAdminConnection,
    runtime_role: &str,
) -> Result<MigrationReport, StoreError> {
    validate_pg_name("runtime_role", runtime_role)?;
    if runtime_role == admin.user() {
        return Err(StoreError::invalid(
            "keyring runtime_role must be distinct from the keyring admin role (section 4.2)",
        ));
    }
    let runtime_role = runtime_role.to_owned();
    let client_mutex = Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let report = migrate_keyring_tx(&tx, &runtime_role).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(report)
    })
}

async fn migrate_keyring_tx(
    tx: &Transaction<'_>,
    runtime_role: &str,
) -> Result<MigrationReport, StoreError> {
    acquire_migration_lock(tx, KEYRING_SCHEMA).await?;
    let existing = read_keyring_version_state(tx).await?;
    match existing {
        VersionState::EmptyTable => {
            return Err(StoreError::Corrupt(
                "umbel_keyring.schema_version exists with no version row".to_owned(),
            ));
        }
        VersionState::Version(found) if found > KEYRING_SCHEMA_VERSION => {
            return Err(StoreError::SchemaMismatch {
                found,
                supported: KEYRING_SCHEMA_VERSION,
            });
        }
        VersionState::MissingTable | VersionState::Version(_) => {}
    }

    let role_q = quote_ident(runtime_role);
    tx.batch_execute(&format!(
        "CREATE SCHEMA IF NOT EXISTS {KEYRING_SCHEMA};\n\
         REVOKE ALL ON SCHEMA {KEYRING_SCHEMA} FROM PUBLIC;\n\
         REVOKE CREATE ON SCHEMA {KEYRING_SCHEMA} FROM {role_q};\n\
         GRANT USAGE ON SCHEMA {KEYRING_SCHEMA} TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;

    tx.batch_execute(keyring_tables_ddl())
        .await
        .map_err(|e| map_pg_error(&e))?;

    for table in KEYRING_TABLES {
        apply_rls_policies(tx, KEYRING_SCHEMA, table, RlsKind::Meta).await?;
    }

    // Enforce least-privilege runtime grants at the database level (section 4.7):
    // - `schema_version`: SELECT only.
    // - `state`: SELECT, INSERT (bootstrap) and UPDATE ONLY on `(generation, last_verified_at,
    //   updated_at)` so the runtime role can NEVER switch `root_key_handle` or delete state.
    // - `long_lived_keys`: SELECT, INSERT only so only the keyring admin role can rewrap/UPDATE.
    // - `pending_key_destructions`: SELECT and UPDATE (`destroyed_at`) only so only admin can
    //   schedule root destructions while runtime can resume interrupted destructions.
    // - `period_keys`, `epoch_keys`: CRUD needed by rotation and epoch destruction.
    tx.batch_execute(&format!(
        "REVOKE ALL ON TABLE {KEYRING_SCHEMA}.schema_version FROM PUBLIC, {role_q};\n\
         GRANT SELECT ON TABLE {KEYRING_SCHEMA}.schema_version TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.state FROM PUBLIC, {role_q};\n\
         GRANT SELECT, INSERT, UPDATE (generation, last_verified_at, updated_at) \
             ON TABLE {KEYRING_SCHEMA}.state TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.long_lived_keys FROM PUBLIC, {role_q};\n\
         GRANT SELECT, INSERT ON TABLE {KEYRING_SCHEMA}.long_lived_keys TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.pending_key_destructions FROM PUBLIC, {role_q};\n\
         GRANT SELECT, UPDATE (destroyed_at) ON TABLE {KEYRING_SCHEMA}.pending_key_destructions TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.period_keys FROM PUBLIC, {role_q};\n\
         GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE {KEYRING_SCHEMA}.period_keys TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.epoch_keys FROM PUBLIC, {role_q};\n\
         GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE {KEYRING_SCHEMA}.epoch_keys TO {role_q};\n\
         REVOKE ALL ON TABLE {KEYRING_SCHEMA}.state_binding FROM PUBLIC, {role_q};\n\
         GRANT SELECT, INSERT, UPDATE (fence_seq, fence_nonce, bound_at) \
             ON TABLE {KEYRING_SCHEMA}.state_binding TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;

    let now = now_ms();
    let ver_i32 = i32::try_from(KEYRING_SCHEMA_VERSION)
        .map_err(|_| StoreError::Corrupt("KEYRING_SCHEMA_VERSION exceeds i32".to_owned()))?;
    let status = match existing {
        VersionState::MissingTable => {
            tx.execute(
                "INSERT INTO umbel_keyring.schema_version (id, version, updated_at) \
                 VALUES (1, $1, $2)",
                &[&ver_i32, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            MigrationStatus::Created
        }
        VersionState::Version(found) if found < KEYRING_SCHEMA_VERSION => {
            tx.execute(
                "UPDATE umbel_keyring.schema_version SET version = $1, updated_at = $2 \
                 WHERE id OPERATOR(pg_catalog.=) 1",
                &[&ver_i32, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            MigrationStatus::Upgraded { from: found }
        }
        VersionState::Version(_) => MigrationStatus::UpToDate,
        VersionState::EmptyTable => unreachable!("handled above"),
    };

    Ok(MigrationReport {
        schema: KEYRING_SCHEMA.to_owned(),
        version: KEYRING_SCHEMA_VERSION,
        status,
    })
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum VersionState {
    MissingTable,
    EmptyTable,
    Version(u32),
}

pub(crate) async fn read_keyring_version_state(
    tx: &Transaction<'_>,
) -> Result<VersionState, StoreError> {
    let exists: bool = tx
        .query_one(
            "SELECT EXISTS ( \
                 SELECT 1 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                 WHERE n.nspname OPERATOR(pg_catalog.=) 'umbel_keyring' \
                   AND c.relname OPERATOR(pg_catalog.=) 'schema_version' \
                   AND c.relkind OPERATOR(pg_catalog.=) 'r' \
             )",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if !exists {
        return Ok(VersionState::MissingTable);
    }
    let row = tx
        .query_opt(
            "SELECT version FROM umbel_keyring.schema_version WHERE id OPERATOR(pg_catalog.=) 1",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    match row {
        None => Ok(VersionState::EmptyTable),
        Some(r) => {
            let v: i32 = r.get(0);
            let v_u32 = u32::try_from(v).map_err(|_| {
                StoreError::Corrupt(format!("negative umbel_keyring.schema_version: {v}"))
            })?;
            Ok(VersionState::Version(v_u32))
        }
    }
}
