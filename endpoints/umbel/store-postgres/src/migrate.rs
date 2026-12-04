//! Admin-role schema migration, least-privilege runtime grants, forced row-level security
//! policies, and schema/RLS inspection (phase 6 specification, sections 4.3, 4.5, 4.10 and 7.2;
//! D136, D148).
//!
//! Only [`PgAdminConnection`] can run migrations; `serve` and runtime stores never change the
//! database's schema (section 4.10). Every migration runs inside one transaction and is
//! idempotent.

use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::connect::{PgAdminConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::schema::{
    CERTIFY_SCRATCH_TABLE, META_SCHEMA, META_TABLES, SCHEMA_VERSION, SPACE_ACCESS_TABLES,
    SPACE_PRIVILEGED_TABLES, SPACE_SHARED_TABLES, SchemaName, all_space_tables, meta_tables_ddl,
    quote_ident, space_tables_ddl, validate_pg_name,
};
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

const POLICY_SELECT: &str = "umbel_rls_select";
const POLICY_INSERT: &str = "umbel_rls_insert";
const POLICY_UPDATE: &str = "umbel_rls_update";
const POLICY_DELETE: &str = "umbel_rls_delete";
const MANAGED_POLICIES: &[&str] = &[POLICY_SELECT, POLICY_INSERT, POLICY_UPDATE, POLICY_DELETE];

/// Outcome of a schema migration call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MigrationStatus {
    /// Fresh schema created at [`SCHEMA_VERSION`].
    Created,
    /// Existing older schema upgraded atomically to [`SCHEMA_VERSION`].
    Upgraded {
        /// Version present before the upgrade.
        from: u32,
    },
    /// Schema was already at [`SCHEMA_VERSION`]; tables, forced RLS and grants verified.
    UpToDate,
}

/// Summary returned by [`migrate_meta`] and [`migrate_space`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationReport {
    /// Schema name (`umbel_meta` or `us_*`).
    pub schema: String,
    /// Schema version after migration (always [`SCHEMA_VERSION`]).
    pub version: u32,
    /// Whether the schema was newly created, upgraded, or already current.
    pub status: MigrationStatus,
}

/// Result of inspecting forced RLS and policy coverage (`backends.rls`, section 7.2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RlsCheckReport {
    /// Qualified tables missing `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, or exact
    /// Umbel RLS policies (including extra unexpected policies or tampered predicates).
    pub missing: Vec<String>,
}

impl RlsCheckReport {
    /// Whether every inspected table has forced row security and its exact policies.
    #[must_use]
    pub fn is_ok(&self) -> bool {
        self.missing.is_empty()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MetaVersionState {
    MissingTable,
    EmptyTable,
    Version(u32),
}

/// Create or idempotently migrate `umbel_meta` to [`SCHEMA_VERSION`], apply forced RLS to all
/// metadata tables, and grant least-privilege access to `runtime_role` (sections 4.3, 4.5, 4.10).
///
/// Runs in one transaction under an advisory migration lock. Refuses a database whose schema
/// version is newer than [`SCHEMA_VERSION`] with [`StoreError::SchemaMismatch`], an empty
/// `schema_version` table with [`StoreError::Corrupt`], and any unmanaged RLS policy with
/// [`StoreError::Corrupt`].
///
/// # Errors
/// - [`StoreError::Invalid`] if `runtime_role` is malformed or equals the admin role.
/// - [`StoreError::SchemaMismatch`] if `umbel_meta.schema_version` is newer than [`SCHEMA_VERSION`].
/// - [`StoreError::Corrupt`] if `umbel_meta.schema_version` exists without its singleton row or
///   an unexpected RLS policy is present on an Umbel table.
/// - [`StoreError::Unavailable`] / [`StoreError::Busy`] / [`StoreError::Io`] on database error.
pub fn migrate_meta(
    admin: &PgAdminConnection,
    runtime_role: &str,
) -> Result<MigrationReport, StoreError> {
    validate_pg_name("runtime_role", runtime_role)?;
    if runtime_role == admin.user() {
        return Err(StoreError::invalid(
            "runtime_role must be distinct from the admin role (section 4.2)",
        ));
    }
    let runtime_role = runtime_role.to_owned();
    let client_mutex = std::sync::Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let report = migrate_meta_tx(&tx, &runtime_role).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(report)
    })
}

async fn migrate_meta_tx(
    tx: &Transaction<'_>,
    runtime_role: &str,
) -> Result<MigrationReport, StoreError> {
    acquire_migration_lock(tx, META_SCHEMA).await?;
    let existing = read_meta_version_state(tx).await?;
    match existing {
        MetaVersionState::EmptyTable => {
            return Err(StoreError::Corrupt(
                "umbel_meta.schema_version exists with no version row".to_owned(),
            ));
        }
        MetaVersionState::Version(found) if found > SCHEMA_VERSION => {
            return Err(StoreError::SchemaMismatch {
                found,
                supported: SCHEMA_VERSION,
            });
        }
        MetaVersionState::MissingTable | MetaVersionState::Version(_) => {}
    }

    let role_q = quote_ident(runtime_role);
    tx.batch_execute(&format!(
        "CREATE SCHEMA IF NOT EXISTS {META_SCHEMA};\n\
         REVOKE ALL ON SCHEMA {META_SCHEMA} FROM PUBLIC;\n\
         REVOKE CREATE ON SCHEMA {META_SCHEMA} FROM {role_q};\n\
         GRANT USAGE ON SCHEMA {META_SCHEMA} TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;

    tx.batch_execute(meta_tables_ddl())
        .await
        .map_err(|e| map_pg_error(&e))?;

    // Forced per-command RLS on every umbel_meta table (section 4.5); fail closed on extra policies.
    for table in META_TABLES {
        apply_rls_policies(tx, META_SCHEMA, table, RlsKind::Meta).await?;
    }
    apply_rls_policies(tx, META_SCHEMA, CERTIFY_SCRATCH_TABLE, RlsKind::Meta).await?;

    // Least-privilege runtime grants: SELECT only on schema_version and admin-owned
    // certify_scratch; CRUD on metadata registries.
    tx.batch_execute(&format!(
        "REVOKE ALL ON TABLE {META_SCHEMA}.schema_version FROM PUBLIC, {role_q};\n\
         GRANT SELECT ON TABLE {META_SCHEMA}.schema_version TO {role_q};\n\
         REVOKE ALL ON TABLE {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE} FROM PUBLIC, {role_q};\n\
         GRANT SELECT ON TABLE {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE} TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;
    for table in META_TABLES
        .iter()
        .copied()
        .filter(|t| *t != "schema_version")
    {
        tx.batch_execute(&format!(
            "REVOKE ALL ON TABLE {META_SCHEMA}.{table} FROM PUBLIC, {role_q};\n\
             GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE {META_SCHEMA}.{table} TO {role_q};"
        ))
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    let now = now_ms();
    let version_i32 = i32::try_from(SCHEMA_VERSION)
        .map_err(|_| StoreError::Corrupt("SCHEMA_VERSION exceeds i32".to_owned()))?;
    let status = match existing {
        MetaVersionState::MissingTable => {
            tx.execute(
                "INSERT INTO umbel_meta.schema_version (id, version, updated_at) \
                 VALUES (1, $1, $2) \
                 ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, updated_at = EXCLUDED.updated_at",
                &[&version_i32, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            MigrationStatus::Created
        }
        MetaVersionState::Version(found) if found < SCHEMA_VERSION => {
            let updated = tx
                .execute(
                    "UPDATE umbel_meta.schema_version SET version = $1, updated_at = $2 WHERE id = 1",
                    &[&version_i32, &now],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            if updated != 1 {
                return Err(StoreError::Corrupt(
                    "umbel_meta.schema_version upgrade updated zero rows".to_owned(),
                ));
            }
            MigrationStatus::Upgraded { from: found }
        }
        MetaVersionState::Version(_) => MigrationStatus::UpToDate,
        MetaVersionState::EmptyTable => unreachable!("handled above"),
    };

    Ok(MigrationReport {
        schema: META_SCHEMA.to_owned(),
        version: SCHEMA_VERSION,
        status,
    })
}

/// Create or idempotently migrate one space schema (`us_*`) with all 20 tables, forced RLS
/// policies and least-privilege runtime grants (sections 4.3, 4.5, 4.10).
///
/// Requires `umbel_meta` to be at [`SCHEMA_VERSION`] first and fails closed if any unexpected
/// RLS policy exists on any table.
///
/// # Errors
/// - [`StoreError::Invalid`] if `runtime_role` or `store_id` is invalid, or `runtime_role` equals
///   the admin role.
/// - [`StoreError::SchemaMismatch`] if `umbel_meta` is missing or not at [`SCHEMA_VERSION`].
/// - [`StoreError::Corrupt`] if `umbel_meta.schema_version` is empty or an unmanaged RLS policy
///   exists on any table.
/// - Database errors mapped through [`StoreError`].
pub fn migrate_space(
    admin: &PgAdminConnection,
    schema: &SchemaName,
    runtime_role: &str,
    store_id: &str,
) -> Result<MigrationReport, StoreError> {
    validate_pg_name("runtime_role", runtime_role)?;
    if runtime_role == admin.user() {
        return Err(StoreError::invalid(
            "runtime_role must be distinct from the admin role (section 4.2)",
        ));
    }
    if store_id.is_empty()
        || store_id.len() > 128
        || !store_id.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(StoreError::invalid(
            "store_id must be 1 to 128 visible ASCII characters",
        ));
    }
    let schema = schema.clone();
    let runtime_role = runtime_role.to_owned();
    let store_id = store_id.to_owned();
    let client_mutex = std::sync::Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let report = migrate_space_tx(&tx, &schema, &runtime_role, &store_id).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(report)
    })
}

async fn migrate_space_tx(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    runtime_role: &str,
    store_id: &str,
) -> Result<MigrationReport, StoreError> {
    acquire_migration_lock(tx, schema.as_str()).await?;
    match read_meta_version_state(tx).await? {
        MetaVersionState::MissingTable => {
            return Err(StoreError::SchemaMismatch {
                found: 0,
                supported: SCHEMA_VERSION,
            });
        }
        MetaVersionState::EmptyTable => {
            return Err(StoreError::Corrupt(
                "umbel_meta.schema_version exists with no version row".to_owned(),
            ));
        }
        MetaVersionState::Version(found) if found != SCHEMA_VERSION => {
            return Err(StoreError::SchemaMismatch {
                found,
                supported: SCHEMA_VERSION,
            });
        }
        MetaVersionState::Version(_) => {}
    }

    let s = schema.as_str();
    let existed: bool = tx
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) $1)",
            &[&s],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    const V2_TABLES: [&str; 10] = [
        "record_kinds",
        "record_lane_meta",
        "doc_standing",
        "record_lane",
        "record_terms",
        "record_keys",
        "record_vectors",
        "record_evidence",
        "record_decisions",
        "record_charges",
    ];
    let had_v2_tables: bool = if existed {
        let v2_names: Vec<&str> = V2_TABLES.to_vec();
        let existing_v2_count: i64 = tx
            .query_one(
                "SELECT pg_catalog.count(*)::bigint FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                 WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
                   AND c.relname OPERATOR(pg_catalog.=) ANY($2) \
                   AND c.relkind OPERATOR(pg_catalog.=) 'r'",
                &[&s, &v2_names],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        let has_rec_uid: bool = tx
            .query_one(
                "SELECT EXISTS ( \
                     SELECT 1 FROM pg_catalog.pg_attribute a \
                     JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) a.attrelid \
                     JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                     WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
                       AND c.relname OPERATOR(pg_catalog.=) 'records' \
                       AND a.attname OPERATOR(pg_catalog.=) 'rec_uid' \
                       AND NOT a.attisdropped \
                 )",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        match (existing_v2_count, has_rec_uid) {
            (0, false) => false,
            (10, true) => true,
            _ => {
                return Err(StoreError::Corrupt(format!(
                    "existing space schema `{s}` has a partial v2 lane schema \
                     ({existing_v2_count}/10 tables, rec_uid={has_rec_uid})"
                )));
            }
        }
    } else {
        false
    };

    let role_q = quote_ident(runtime_role);
    tx.batch_execute(&format!(
        "CREATE SCHEMA IF NOT EXISTS {s};\n\
         REVOKE ALL ON SCHEMA {s} FROM PUBLIC;\n\
         REVOKE CREATE ON SCHEMA {s} FROM {role_q};\n\
         GRANT USAGE ON SCHEMA {s} TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;

    // Upgrade existing v1 `{s}.records` table in place with a stable surrogate parent identity
    // (`rec_uid`) BEFORE creating v2 `record_lane` (which references `records(rec_uid) ON DELETE
    // CASCADE`). PostgreSQL automatically backfills unique `rec_uid` values for existing rows.
    if existed && !had_v2_tables {
        tx.batch_execute(&format!(
            "ALTER TABLE {s}.records \
                 ADD COLUMN IF NOT EXISTS rec_uid bigint GENERATED ALWAYS AS IDENTITY NOT NULL;\n\
             CREATE UNIQUE INDEX IF NOT EXISTS records_rec_uid_uidx ON {s}.records (rec_uid);"
        ))
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    tx.batch_execute(&space_tables_ddl(schema))
        .await
        .map_err(|e| map_pg_error(&e))?;

    // Forced per-command RLS policies on every table in the space schema (section 4.5).
    for table in SPACE_ACCESS_TABLES {
        apply_rls_policies(tx, s, table, RlsKind::RowAccess).await?;
    }
    for table in SPACE_SHARED_TABLES {
        apply_rls_policies(tx, s, table, RlsKind::AnyDeclaredMode).await?;
    }
    for table in SPACE_PRIVILEGED_TABLES {
        apply_rls_policies(tx, s, table, RlsKind::PrivilegedOnly).await?;
    }

    // Seed singleton rows on fresh space creation; on an existing space schema, fail closed if
    // `head` is missing so migration can never silently reset revisions, epoch, or freeze/retire
    // state to zero (runs under `umbel.mode = 'admin'`, which satisfies forced RLS).
    if existed {
        let has_head: bool = tx
            .query_one(
                &format!(
                    "SELECT EXISTS (SELECT 1 FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1)"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if !has_head {
            return Err(StoreError::Corrupt(format!(
                "existing space schema `{s}` is missing its singleton head row"
            )));
        }
    } else {
        tx.execute(
            &format!(
                "INSERT INTO {s}.head (id, doc_rev, memory_rev, current_epoch, live_epochs, store_id) \
                 VALUES (1, 0, 0, 1, ARRAY[1]::bigint[], $1)"
            ),
            &[&store_id],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }
    tx.execute(
        &format!(
            "INSERT INTO {s}.graph_applied (id, rev) VALUES (1, 0) ON CONFLICT (id) DO NOTHING"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.index_meta (id, generation, applied_rev, updated_at) \
             VALUES (1, 0, 0, 0) ON CONFLICT (id) DO NOTHING"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    if existed && had_v2_tables {
        // Existing v2 space: fail closed if `record_lane_meta` is missing or regressed below any
        // allocated `record_lane.lane`, so re-running migration can never reset `next_lane` to 0.
        let meta_next: Option<i64> = tx
            .query_opt(
                &format!(
                    "SELECT next_lane FROM {s}.record_lane_meta WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .map(|r| r.get(0));
        let Some(next_lane) = meta_next else {
            return Err(StoreError::Corrupt(format!(
                "existing v2 space schema `{s}` is missing its singleton record_lane_meta row"
            )));
        };
        let max_lane: i64 = tx
            .query_one(
                &format!("SELECT COALESCE(pg_catalog.max(lane), 0)::bigint FROM {s}.record_lane"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if next_lane < max_lane {
            return Err(StoreError::Corrupt(format!(
                "existing v2 space schema `{s}` has regressed record_lane_meta.next_lane ({next_lane} < max lane {max_lane})"
            )));
        }
    } else {
        tx.execute(
            &format!(
                "INSERT INTO {s}.record_lane_meta (id, next_lane) \
                 VALUES (1, 0) ON CONFLICT (id) DO NOTHING"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        // On v1 -> v2 upgrade, seed stale sentinels in `record_kinds` for every `(ns, kind)`
        // already present in `records` so reader-mode readiness resolves solely from
        // `record_kinds` identically for all readers.
        if existed {
            tx.execute(
                &format!(
                    "INSERT INTO {s}.record_kinds \
                     (ns, kind, decl_hash, decl_json, stale, generation, postings, updated_rev) \
                     SELECT DISTINCT ns, kind, '', '', true, 1, 0, 0 FROM {s}.records \
                     ON CONFLICT (ns, kind) DO NOTHING"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
    }

    // Least-privilege runtime grants on all 30 space tables and identity sequences (never CREATE,
    // never ownership).
    for table in all_space_tables() {
        tx.batch_execute(&format!(
            "REVOKE ALL ON TABLE {s}.{table} FROM PUBLIC, {role_q};\n\
             GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE {s}.{table} TO {role_q};"
        ))
        .await
        .map_err(|e| map_pg_error(&e))?;
    }
    tx.batch_execute(&format!(
        "REVOKE ALL ON ALL SEQUENCES IN SCHEMA {s} FROM PUBLIC, {role_q};\n\
         GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA {s} TO {role_q};"
    ))
    .await
    .map_err(|e| map_pg_error(&e))?;

    Ok(MigrationReport {
        schema: s.to_owned(),
        version: SCHEMA_VERSION,
        status: if !existed {
            MigrationStatus::Created
        } else if !had_v2_tables {
            MigrationStatus::Upgraded { from: 1 }
        } else {
            MigrationStatus::UpToDate
        },
    })
}

/// Drop a space schema (`us_*` only, used by `store-certify` scratch cleanup and tests; section
/// 4.11). Never drops `umbel_meta` or non-Umbel schemas because `SchemaName` accepts only `us_*`.
///
/// # Errors
/// Database errors mapped through [`StoreError`].
pub fn drop_space_schema(admin: &PgAdminConnection, schema: &SchemaName) -> Result<(), StoreError> {
    let s = schema.as_str().to_owned();
    let client_mutex = std::sync::Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        acquire_migration_lock(&tx, &s).await?;
        tx.batch_execute(&format!("DROP SCHEMA IF EXISTS {s} CASCADE"))
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Check `umbel_meta.schema_version` under the runtime role (section 4.10).
///
/// Returns `Ok(SCHEMA_VERSION)` when the schema matches, [`StoreError::SchemaMismatch`] when
/// `umbel_meta` is missing (`found: 0`, outdated), older (`found < SCHEMA_VERSION`), or newer
/// (`found > SCHEMA_VERSION`), and [`StoreError::Corrupt`] if `umbel_meta.schema_version` exists
/// without a version row.
///
/// # Errors
/// [`StoreError::SchemaMismatch`], [`StoreError::Corrupt`], [`StoreError::Unavailable`],
/// [`StoreError::Busy`], [`StoreError::Io`].
pub fn check_schema_version(pool: &PgPool) -> Result<u32, StoreError> {
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), false).await?;
        let state = read_meta_version_state(&tx).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        match state {
            MetaVersionState::MissingTable => Err(StoreError::SchemaMismatch {
                found: 0,
                supported: SCHEMA_VERSION,
            }),
            MetaVersionState::EmptyTable => Err(StoreError::Corrupt(
                "umbel_meta.schema_version exists with no version row".to_owned(),
            )),
            MetaVersionState::Version(found) if found != SCHEMA_VERSION => {
                Err(StoreError::SchemaMismatch {
                    found,
                    supported: SCHEMA_VERSION,
                })
            }
            MetaVersionState::Version(found) => Ok(found),
        }
    })
}

/// Inspect forced RLS and exact policy semantics on `umbel_meta` and every listed space schema
/// (`backends.rls`, section 7.2).
///
/// Verifies for every table:
/// 1. `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` are both active.
/// 2. Exactly the four managed policies (`umbel_rls_select`, `umbel_rls_insert`,
///    `umbel_rls_update`, `umbel_rls_delete`) exist with zero extra policies.
/// 3. Each policy is `PERMISSIVE`, targets `PUBLIC` (`polroles = {0}`), matches its command
///    (`SELECT`/`INSERT`/`UPDATE`/`DELETE`), and holds the expected fail-closed `USING` /
///    `WITH CHECK` predicate for that table's [`RlsKind`].
///
/// # Errors
/// Database errors mapped through [`StoreError`].
pub fn check_rls(pool: &PgPool, spaces: &[SchemaName]) -> Result<RlsCheckReport, StoreError> {
    let mut expected: Vec<(String, &'static str, RlsKind)> = META_TABLES
        .iter()
        .map(|t| (META_SCHEMA.to_owned(), *t, RlsKind::Meta))
        .collect();
    // Verify `umbel_meta.certify_scratch` whenever present (always created by `migrate_meta` and
    // `store-certify`, while remaining absent on un-upgraded v2 databases created by older builds).
    let has_certify_scratch = {
        let inner = pool.inner().clone();
        pool.runtime().block_on(async move {
            let client = inner.get().await.map_err(|e| map_pool_error(&e))?;
            let exists: bool = client
                .query_one(
                    "SELECT EXISTS ( \
                         SELECT 1 FROM pg_catalog.pg_class c \
                         JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                         WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
                           AND c.relname OPERATOR(pg_catalog.=) $2 \
                           AND c.relkind OPERATOR(pg_catalog.=) 'r' \
                     )",
                    &[&META_SCHEMA, &CERTIFY_SCRATCH_TABLE],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            Ok::<_, StoreError>(exists)
        })?
    };
    if has_certify_scratch {
        expected.push((META_SCHEMA.to_owned(), CERTIFY_SCRATCH_TABLE, RlsKind::Meta));
    }
    for space in spaces {
        let s = space.as_str().to_owned();
        for table in SPACE_ACCESS_TABLES {
            expected.push((s.clone(), table, RlsKind::RowAccess));
        }
        for table in SPACE_SHARED_TABLES {
            expected.push((s.clone(), table, RlsKind::AnyDeclaredMode));
        }
        for table in SPACE_PRIVILEGED_TABLES {
            expected.push((s.clone(), table, RlsKind::PrivilegedOnly));
        }
    }
    check_rls_entries(pool, expected)
}

pub(crate) fn check_rls_entries(
    pool: &PgPool,
    expected: Vec<(String, &'static str, RlsKind)>,
) -> Result<RlsCheckReport, StoreError> {
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let mut missing = Vec::new();
        for (schema, table, kind) in expected {
            let tbl_row = client
                .query_opt(
                    "SELECT c.oid, c.relrowsecurity, c.relforcerowsecurity \
                     FROM pg_catalog.pg_class c \
                     JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                     WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
                       AND c.relname OPERATOR(pg_catalog.=) $2 \
                       AND c.relkind OPERATOR(pg_catalog.=) 'r'",
                    &[&schema, &table],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let Some(tbl_row) = tbl_row else {
                missing.push(format!("{schema}.{table}"));
                continue;
            };
            let rel_oid: u32 = tbl_row.get(0);
            let rls_on: bool = tbl_row.get(1);
            let rls_forced: bool = tbl_row.get(2);
            if !rls_on || !rls_forced {
                missing.push(format!("{schema}.{table}"));
                continue;
            }
            let pol_rows = client
                .query(
                    "SELECT p.polname::text, \
                            p.polpermissive, \
                            p.polcmd::text, \
                            p.polroles::oid[], \
                            pg_catalog.pg_get_expr(p.polqual, p.polrelid), \
                            pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) \
                     FROM pg_catalog.pg_policy p \
                     WHERE p.polrelid OPERATOR(pg_catalog.=) $1",
                    &[&rel_oid],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let policies: Vec<InspectedPolicy> = pol_rows
                .into_iter()
                .map(|r| InspectedPolicy {
                    name: r.get(0),
                    permissive: r.get(1),
                    cmd: r.get(2),
                    roles: r.get(3),
                    qual: r.get(4),
                    with_check: r.get(5),
                })
                .collect();
            if !policies_match_kind(&policies, kind) {
                missing.push(format!("{schema}.{table}"));
            }
        }
        Ok(RlsCheckReport { missing })
    })
}

/// Verify inside a rotation/destruction transaction that every table in the space schema carries
/// the exact managed step 4b RLS policies (with zero restrictive or unmanaged policies) so
/// `KeyAdmin` cannot silently undercount epoch references on an unmigrated schema or under a
/// hidden-row SELECT policy.
pub(crate) async fn verify_tables_rls_in_tx(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    expected: impl IntoIterator<Item = (&'static str, RlsKind)>,
    migrate_hint: &str,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    for (table, kind) in expected {
        tx.execute(&format!("LOCK TABLE {s}.{table} IN ACCESS SHARE MODE"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        let tbl_row = tx
            .query_opt(
                "SELECT c.oid, c.relrowsecurity, c.relforcerowsecurity \
                 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                 WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
                   AND c.relname OPERATOR(pg_catalog.=) $2 \
                   AND c.relkind OPERATOR(pg_catalog.=) 'r'",
                &[&s, &table],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .ok_or_else(|| {
                StoreError::Corrupt(format!("missing table `{s}.{table}` during rotation"))
            })?;
        let rel_oid: u32 = tbl_row.get(0);
        let rls_on: bool = tbl_row.get(1);
        let rls_forced: bool = tbl_row.get(2);
        let pol_rows = tx
            .query(
                "SELECT p.polname::text, \
                        p.polpermissive, \
                        p.polcmd::text, \
                        p.polroles::oid[], \
                        pg_catalog.pg_get_expr(p.polqual, p.polrelid), \
                        pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) \
                 FROM pg_catalog.pg_policy p \
                 WHERE p.polrelid OPERATOR(pg_catalog.=) $1",
                &[&rel_oid],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let policies: Vec<InspectedPolicy> = pol_rows
            .into_iter()
            .map(|r| InspectedPolicy {
                name: r.get(0),
                permissive: r.get(1),
                cmd: r.get(2),
                roles: r.get(3),
                qual: r.get(4),
                with_check: r.get(5),
            })
            .collect();
        if !rls_on || !rls_forced || !policies_match_kind(&policies, kind) {
            return Err(StoreError::Corrupt(format!(
                "table `{s}.{table}` does not match managed rotation RLS policies; \
                 re-run {migrate_hint} or remove unmanaged policies before rotating/destroying"
            )));
        }
    }
    Ok(())
}

pub(crate) async fn verify_space_rotation_rls(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<(), StoreError> {
    let mut expected: Vec<(&'static str, RlsKind)> = Vec::with_capacity(
        SPACE_ACCESS_TABLES.len() + SPACE_SHARED_TABLES.len() + SPACE_PRIVILEGED_TABLES.len(),
    );
    for &t in SPACE_ACCESS_TABLES {
        expected.push((t, RlsKind::RowAccess));
    }
    for &t in SPACE_SHARED_TABLES {
        expected.push((t, RlsKind::AnyDeclaredMode));
    }
    for &t in SPACE_PRIVILEGED_TABLES {
        expected.push((t, RlsKind::PrivilegedOnly));
    }
    verify_tables_rls_in_tx(tx, schema, expected, "migrate_space").await
}

/// List any non-system, non-Umbel schemas present in the database (`backends.database`, sections
/// 4.3 and 7.2). Note: the built-in `public` schema is excluded only if empty; any user schema
/// outside `umbel_meta` / `us_*` / `pg_*` / `information_schema` is reported.
///
/// # Errors
/// Database errors mapped through [`StoreError`].
pub fn check_database_schemas(pool: &PgPool) -> Result<Vec<String>, StoreError> {
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let rows = client
            .query(
                "SELECT n.nspname::text \
                 FROM pg_catalog.pg_namespace n \
                 WHERE n.nspname OPERATOR(pg_catalog.<>) 'umbel_meta' \
                   AND NOT (n.nspname OPERATOR(pg_catalog.~) '^us_[a-z2-7]{26}$') \
                   AND n.nspname NOT LIKE 'pg\\_%' ESCAPE '\\' \
                   AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema' \
                   AND ( \
                       n.nspname OPERATOR(pg_catalog.<>) 'public' \
                       OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace OPERATOR(pg_catalog.=) n.oid) \
                   ) \
                 ORDER BY n.nspname::text COLLATE \"C\"",
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        Ok(rows.into_iter().map(|r| r.get::<_, String>(0)).collect())
    })
}

#[derive(Clone, Copy)]
pub(crate) enum RlsKind {
    Meta,
    RowAccess,
    AnyDeclaredMode,
    PrivilegedOnly,
}

struct InspectedPolicy {
    name: String,
    permissive: bool,
    cmd: String,
    roles: Vec<u32>,
    qual: Option<String>,
    with_check: Option<String>,
}

fn policies_match_kind(policies: &[InspectedPolicy], kind: RlsKind) -> bool {
    if policies.len() != MANAGED_POLICIES.len() {
        return false;
    }
    let by_name: BTreeMap<&str, &InspectedPolicy> =
        policies.iter().map(|p| (p.name.as_str(), p)).collect();
    if by_name.len() != MANAGED_POLICIES.len() {
        return false;
    }

    let check_common =
        |p: &InspectedPolicy, cmd: &str| p.permissive && p.cmd == cmd && p.roles == [0u32];

    let Some(sel) = by_name.get(POLICY_SELECT) else {
        return false;
    };
    let Some(ins) = by_name.get(POLICY_INSERT) else {
        return false;
    };
    let Some(upd) = by_name.get(POLICY_UPDATE) else {
        return false;
    };
    let Some(del) = by_name.get(POLICY_DELETE) else {
        return false;
    };

    if !check_common(sel, "r")
        || !check_common(ins, "a")
        || !check_common(upd, "w")
        || !check_common(del, "d")
    {
        return false;
    }
    if sel.with_check.is_some() || ins.qual.is_some() || del.with_check.is_some() {
        return false;
    }

    let select_ok = match (kind, sel.qual.as_deref()) {
        (RlsKind::RowAccess, Some(q)) => is_row_access_select_expr(q),
        (RlsKind::AnyDeclaredMode | RlsKind::Meta, Some(q)) => {
            is_mode_list_expr(q, &["read", "derivation", "admin", "rotation", "erase"])
        }
        (RlsKind::PrivilegedOnly, Some(q)) => {
            is_mode_list_expr(q, &["derivation", "admin", "rotation", "erase"])
        }
        (_, None) => false,
    };
    let write_modes: &[&str] = &["derivation", "admin", "rotation", "erase"];
    let write_ok = |expr: Option<&str>| expr.is_some_and(|e| is_mode_list_expr(e, write_modes));

    select_ok
        && write_ok(ins.with_check.as_deref())
        && write_ok(upd.qual.as_deref())
        && write_ok(upd.with_check.as_deref())
        && write_ok(del.qual.as_deref())
}

/// Normalize PostgreSQL `pg_get_expr` output outside single-quoted string literals so quoted
/// setting names and mode values are preserved verbatim.
fn normalize_pg_expr(expr: &str) -> String {
    let mut out = String::with_capacity(expr.len());
    let mut chars = expr.char_indices().peekable();
    let mut code_start = 0usize;

    let flush_code = |slice: &str, dst: &mut String| {
        let cleaned = slice
            .replace("OPERATOR(pg_catalog.&&)", "&&")
            .replace("pg_catalog.", "")
            .replace("::text", "");
        let mut prev_ws = dst.ends_with(' ');
        for ch in cleaned.chars() {
            if ch.is_ascii_whitespace() {
                if !dst.is_empty() && !prev_ws {
                    dst.push(' ');
                    prev_ws = true;
                }
            } else {
                dst.push(ch);
                prev_ws = false;
            }
        }
    };

    while let Some((idx, ch)) = chars.next() {
        if ch == '\'' {
            flush_code(&expr[code_start..idx], &mut out);
            let lit_start = idx;
            let mut lit_end = expr.len();
            while let Some((j, c)) = chars.next() {
                if c == '\'' {
                    if let Some(&(_, '\'')) = chars.peek() {
                        // Escaped `''` inside SQL string literal.
                        let _ = chars.next();
                    } else {
                        lit_end = j + 1;
                        break;
                    }
                }
            }
            out.push_str(&expr[lit_start..lit_end]);
            code_start = lit_end;
        }
    }
    if code_start < expr.len() {
        flush_code(&expr[code_start..], &mut out);
    }
    out.trim().to_owned()
}

fn strip_outer_parens(mut s: &str) -> &str {
    while let Some(inner) = s.strip_prefix('(').and_then(|t| t.strip_suffix(')')) {
        // Only strip when the opening `(` matches the final `)`.
        let mut depth = 0i32;
        let mut wraps_whole = true;
        for (idx, ch) in inner.char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth < 0 {
                        wraps_whole = false;
                        break;
                    }
                }
                _ => {}
            }
            let _ = idx;
        }
        if wraps_whole && depth == 0 {
            s = inner.trim();
        } else {
            break;
        }
    }
    s
}

fn is_mode_list_expr(expr: &str, allowed: &[&str]) -> bool {
    let norm = normalize_pg_expr(expr);
    let inner = strip_outer_parens(&norm);
    let array_items = allowed
        .iter()
        .map(|m| format!("'{m}'"))
        .collect::<Vec<_>>()
        .join(", ");
    let expected = format!("current_setting('umbel.mode', true) = ANY (ARRAY[{array_items}])");
    inner == expected
}

fn is_row_access_select_expr(expr: &str) -> bool {
    let norm = normalize_pg_expr(expr);
    let inner = strip_outer_parens(&norm);
    let expected_unwrapped = "CASE current_setting('umbel.mode', true) \
         WHEN 'derivation' THEN true \
         WHEN 'admin' THEN true \
         WHEN 'rotation' THEN true \
         WHEN 'erase' THEN true \
         WHEN 'read' THEN (access && (NULLIF(current_setting('umbel.reader', true), ''))::bytea[]) \
         ELSE false END";
    let expected_direct = "CASE current_setting('umbel.mode', true) \
         WHEN 'derivation' THEN true \
         WHEN 'admin' THEN true \
         WHEN 'rotation' THEN true \
         WHEN 'erase' THEN true \
         WHEN 'read' THEN (access && NULLIF(current_setting('umbel.reader', true), '')::bytea[]) \
         ELSE false END";
    inner == expected_unwrapped || inner == expected_direct
}

pub(crate) async fn apply_rls_policies(
    tx: &Transaction<'_>,
    schema: &str,
    table: &str,
    kind: RlsKind,
) -> Result<(), StoreError> {
    // Fail closed if any unmanaged policy already exists on this table: in PostgreSQL, extra
    // permissive policies are OR'd with Umbel's policies and would silently widen access.
    let rogue = tx
        .query(
            "SELECT p.polname::text \
             FROM pg_catalog.pg_policy p \
             JOIN pg_catalog.pg_class c ON c.oid OPERATOR(pg_catalog.=) p.polrelid \
             JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
             WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
               AND c.relname OPERATOR(pg_catalog.=) $2 \
               AND p.polname NOT IN ('umbel_rls_select', 'umbel_rls_insert', 'umbel_rls_update', 'umbel_rls_delete')",
            &[&schema, &table],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if let Some(first) = rogue.first() {
        let name: String = first.get(0);
        return Err(StoreError::Corrupt(format!(
            "unexpected RLS policy `{name}` on {schema}.{table}; remove it before migrating"
        )));
    }

    // Separate SELECT vs INSERT/UPDATE/DELETE policies so `DELETE` (which PostgreSQL checks
    // against `USING` alone, never `WITH CHECK`) is strictly refused in `umbel.mode = 'read'`
    // even inside a read-write transaction.
    let select_expr = match kind {
        RlsKind::RowAccess => {
            "CASE pg_catalog.current_setting('umbel.mode', true) \
                 WHEN 'derivation' THEN true \
                 WHEN 'admin' THEN true \
                 WHEN 'rotation' THEN true \
                 WHEN 'erase' THEN true \
                 WHEN 'read' THEN \
                     access OPERATOR(pg_catalog.&&) \
                     NULLIF(pg_catalog.current_setting('umbel.reader', true), '')::bytea[] \
                 ELSE false \
             END"
        }
        RlsKind::AnyDeclaredMode | RlsKind::Meta => {
            "pg_catalog.current_setting('umbel.mode', true) IN ('read', 'derivation', 'admin', 'rotation', 'erase')"
        }
        RlsKind::PrivilegedOnly => {
            "pg_catalog.current_setting('umbel.mode', true) IN ('derivation', 'admin', 'rotation', 'erase')"
        }
    };
    let write_expr = "pg_catalog.current_setting('umbel.mode', true) IN ('derivation', 'admin', 'rotation', 'erase')";

    let sql = format!(
        "ALTER TABLE {schema}.{table} ENABLE ROW LEVEL SECURITY;\n\
         ALTER TABLE {schema}.{table} FORCE ROW LEVEL SECURITY;\n\
         DROP POLICY IF EXISTS {POLICY_SELECT} ON {schema}.{table};\n\
         DROP POLICY IF EXISTS {POLICY_INSERT} ON {schema}.{table};\n\
         DROP POLICY IF EXISTS {POLICY_UPDATE} ON {schema}.{table};\n\
         DROP POLICY IF EXISTS {POLICY_DELETE} ON {schema}.{table};\n\
         CREATE POLICY {POLICY_SELECT} ON {schema}.{table} \
             AS PERMISSIVE FOR SELECT USING ({select_expr});\n\
         CREATE POLICY {POLICY_INSERT} ON {schema}.{table} \
             AS PERMISSIVE FOR INSERT WITH CHECK ({write_expr});\n\
         CREATE POLICY {POLICY_UPDATE} ON {schema}.{table} \
             AS PERMISSIVE FOR UPDATE USING ({write_expr}) WITH CHECK ({write_expr});\n\
         CREATE POLICY {POLICY_DELETE} ON {schema}.{table} \
             AS PERMISSIVE FOR DELETE USING ({write_expr});"
    );
    tx.batch_execute(&sql).await.map_err(|e| map_pg_error(&e))
}

pub(crate) async fn acquire_migration_lock(
    tx: &Transaction<'_>,
    scope: &str,
) -> Result<(), StoreError> {
    let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, scope);
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
        &[&k1, &k2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

pub(crate) async fn ensure_meta_schema_current(tx: &Transaction<'_>) -> Result<(), StoreError> {
    match read_meta_version_state(tx).await? {
        MetaVersionState::MissingTable => Err(StoreError::SchemaMismatch {
            found: 0,
            supported: SCHEMA_VERSION,
        }),
        MetaVersionState::EmptyTable => Err(StoreError::Corrupt(
            "umbel_meta.schema_version exists with no version row".to_owned(),
        )),
        MetaVersionState::Version(found) if found != SCHEMA_VERSION => {
            Err(StoreError::SchemaMismatch {
                found,
                supported: SCHEMA_VERSION,
            })
        }
        MetaVersionState::Version(_) => Ok(()),
    }
}

async fn read_meta_version_state(tx: &Transaction<'_>) -> Result<MetaVersionState, StoreError> {
    let exists: bool = tx
        .query_typed_one(
            "SELECT EXISTS ( \
                 SELECT 1 FROM pg_catalog.pg_class c \
                 JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
                 WHERE n.nspname OPERATOR(pg_catalog.=) 'umbel_meta' \
                   AND c.relname OPERATOR(pg_catalog.=) 'schema_version' \
                   AND c.relkind OPERATOR(pg_catalog.=) 'r' \
             )",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if !exists {
        return Ok(MetaVersionState::MissingTable);
    }
    let row = tx
        .query_typed_opt(
            "SELECT version FROM umbel_meta.schema_version WHERE id OPERATOR(pg_catalog.=) 1",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    match row {
        None => Ok(MetaVersionState::EmptyTable),
        Some(r) => {
            let v: i32 = r.get(0);
            let v_u32 = u32::try_from(v).map_err(|_| {
                StoreError::Corrupt(format!("negative umbel_meta.schema_version: {v}"))
            })?;
            Ok(MetaVersionState::Version(v_u32))
        }
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}
