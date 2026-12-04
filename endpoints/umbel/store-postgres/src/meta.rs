//! Host-facing metadata helpers over `umbel_meta` and per-space inspection for `store-init`,
//! `store-certify`, `workspace-doctor` and `store-show` (phase 6 specification, sections 4.3,
//! 4.7, 4.10, 4.11 and 7.1–7.3).

use std::collections::BTreeSet;

use tokio_postgres::types::Type;
use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::connect::{PgAdminConnection, PgPool};
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::{EpochState, Keyring, KeyringKind};
use crate::keyservice::now_ms;
use crate::migrate::{RlsKind, acquire_migration_lock, apply_rls_policies};
use crate::rotation_rows::{count_rows_below_epoch, count_rows_on_epoch};
use crate::schema::{
    CERTIFY_SCRATCH_TABLE, META_SCHEMA, SchemaName, quote_ident, validate_pg_name,
};
use crate::seal::{KEY_BYTES, LookupDomain, LookupKey, lookup_value};
use crate::space::PgSpaceContext;
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
    check_readable_head, read_head_raw,
};

/// Crate name recorded in `umbel_meta.certifications` and `certification.v1.json`.
pub const CRATE_NAME: &str = env!("CARGO_PKG_NAME");

/// Crate version recorded in `umbel_meta.certifications` and `certification.v1.json`.
pub const CRATE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// One persisted row of `umbel_meta.certifications` (sections 2.4, 4.3 and 4.11).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredCertification {
    /// Backend crate name (e.g. `"umbel-store-postgres"`).
    pub crate_name: String,
    /// Backend crate version.
    pub crate_version: String,
    /// Backend schema version.
    pub schema_version: u32,
    /// Database server product (`"postgresql"`).
    pub server_product: String,
    /// Database server major version.
    pub server_major: u32,
    /// Conformance suite version.
    pub suite_version: u32,
    /// Cluster `system_identifier` from `pg_control_system()`.
    pub system_identifier: String,
    /// Report outcome (`"passed"` or `"failed"`).
    pub outcome: String,
    /// Signed `certification.v1.json` UTF-8 bytes.
    pub report_json: Vec<u8>,
    /// Raw 32-byte HMAC-SHA256 tag (must match the `mac` field inside `report_json`).
    pub mac: Vec<u8>,
    /// Unix epoch milliseconds when the report was stored.
    pub recorded_at: i64,
}

/// Fault seeded on an ephemeral scratch schema during `store-certify` (`Hooks::damage`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScratchFault {
    /// Flip a byte inside a sealed document body.
    DamagedRow,
    /// Mutate an indexed column (`access`) without updating its sealed mirror.
    MirrorDisagrees,
    /// Delete revision `1` from `changes` to open a revision gap.
    RevisionGap,
    /// Advance `graph_applied.rev` past `head.doc_rev`.
    AppliedPastHead,
}

/// Epoch health snapshot for one PostgreSQL space (used by `store.epochs` and `store-show`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpaceEpochDiagnostics {
    /// Active write epoch on `<schema>.head`.
    pub current_epoch: u64,
    /// All epochs currently readable on `<schema>.head`.
    pub live_epochs: Vec<u64>,
    /// Unix ms when `current_epoch` became current (or was created if never switched).
    pub current_epoch_started_at: Option<i64>,
    /// Oldest epoch still listed in `head.live_epochs`.
    pub oldest_live_epoch: u64,
    /// Distance `current_epoch - oldest_live_epoch`.
    pub epochs_behind: u64,
    /// Number of rows across epoch-bearing tables still below `current_epoch`.
    pub rows_below_current: u64,
    /// Retired or destroyed epochs that still have rows in epoch-bearing tables (`EpochInUse`).
    pub retired_epochs_in_use: Vec<(u64, u64)>,
    /// Whether the space is frozen for a move.
    pub frozen: bool,
    /// Whether the space is retired after a move.
    pub retired: bool,
    /// Opaque `store_id` from `<schema>.head`.
    pub store_id: String,
}

/// Persist or replace a signed certification row in `umbel_meta.certifications` under the runtime
/// role (`TxMode::Admin`).
///
/// # Errors
/// Database or conversion errors.
pub fn record_certification(pool: &PgPool, cert: &StoredCertification) -> Result<(), StoreError> {
    let schema_i32 = i32::try_from(cert.schema_version)
        .map_err(|_| StoreError::invalid("schema_version exceeds i32"))?;
    let major_i32 = i32::try_from(cert.server_major)
        .map_err(|_| StoreError::invalid("server_major exceeds i32"))?;
    let suite_i32 = i32::try_from(cert.suite_version)
        .map_err(|_| StoreError::invalid("suite_version exceeds i32"))?;
    let cert = cert.clone();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        tx.execute(
            "INSERT INTO umbel_meta.certifications \
             (crate_name, crate_version, schema_version, server_product, server_major, \
              suite_version, system_identifier, outcome, report_json, mac, recorded_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
             ON CONFLICT (crate_name, crate_version, schema_version, server_product, \
                          server_major, suite_version) \
             DO UPDATE SET \
                 system_identifier = EXCLUDED.system_identifier, \
                 outcome = EXCLUDED.outcome, \
                 report_json = EXCLUDED.report_json, \
                 mac = EXCLUDED.mac, \
                 recorded_at = EXCLUDED.recorded_at",
            &[
                &cert.crate_name,
                &cert.crate_version,
                &schema_i32,
                &cert.server_product,
                &major_i32,
                &suite_i32,
                &cert.system_identifier,
                &cert.outcome,
                &cert.report_json,
                &cert.mac,
                &cert.recorded_at,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Load the stored certification row matching the exact `(crate, version, schema, product, major,
/// suite)` key under the runtime role.
///
/// # Errors
/// Database or corrupt-column errors.
pub fn load_certification(
    pool: &PgPool,
    crate_name: &str,
    crate_version: &str,
    schema_version: u32,
    server_product: &str,
    server_major: u32,
    suite_version: u32,
) -> Result<Option<StoredCertification>, StoreError> {
    let schema_i32 = i32::try_from(schema_version)
        .map_err(|_| StoreError::invalid("schema_version exceeds i32"))?;
    let major_i32 =
        i32::try_from(server_major).map_err(|_| StoreError::invalid("server_major exceeds i32"))?;
    let suite_i32 = i32::try_from(suite_version)
        .map_err(|_| StoreError::invalid("suite_version exceeds i32"))?;
    let crate_name = crate_name.to_owned();
    let crate_version = crate_version.to_owned();
    let server_product = server_product.to_owned();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let row = tx
            .query_typed_opt(
                "SELECT system_identifier, outcome, report_json, mac, recorded_at \
                 FROM umbel_meta.certifications \
                 WHERE crate_name OPERATOR(pg_catalog.=) $1 \
                   AND crate_version OPERATOR(pg_catalog.=) $2 \
                   AND schema_version OPERATOR(pg_catalog.=) $3 \
                   AND server_product OPERATOR(pg_catalog.=) $4 \
                   AND server_major OPERATOR(pg_catalog.=) $5 \
                   AND suite_version OPERATOR(pg_catalog.=) $6",
                &[
                    (&crate_name, Type::TEXT),
                    (&crate_version, Type::TEXT),
                    (&schema_i32, Type::INT4),
                    (&server_product, Type::TEXT),
                    (&major_i32, Type::INT4),
                    (&suite_i32, Type::INT4),
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(row.map(|r| StoredCertification {
            crate_name,
            crate_version,
            schema_version,
            server_product,
            server_major,
            suite_version,
            system_identifier: r.get(0),
            outcome: r.get(1),
            report_json: r.get(2),
            mac: r.get(3),
            recorded_at: r.get(4),
        }))
    })
}

/// Idempotently register `(space_id -> schema)` in `umbel_meta.spaces` using the keyed
/// `space_lookup` digest (never writing plaintext `space_id`).
///
/// # Errors
/// [`StoreError::Corrupt`] if `space_lookup` already maps to a different `schema_name`; database
/// errors.
pub fn register_space(
    pool: &PgPool,
    naming_key: Zeroizing<[u8; KEY_BYTES]>,
    space_id: &str,
    schema: &SchemaName,
) -> Result<(), StoreError> {
    let lk = LookupKey::from_zeroizing(naming_key);
    let space_lookup = lookup_value(&lk, LookupDomain::Space, space_id.as_bytes());
    let schema_str = schema.as_str().to_owned();
    let now = now_ms();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        if let Some(existing) = tx
            .query_opt(
                "SELECT schema_name FROM umbel_meta.spaces \
                 WHERE space_lookup OPERATOR(pg_catalog.=) $1",
                &[&space_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        {
            let recorded: String = existing.get(0);
            if recorded != schema_str {
                return Err(StoreError::Corrupt(format!(
                    "umbel_meta.spaces maps space to `{recorded}`, expected `{schema_str}`"
                )));
            }
            tx.execute(
                "UPDATE umbel_meta.spaces SET updated_at = $1 \
                 WHERE space_lookup OPERATOR(pg_catalog.=) $2",
                &[&now, &space_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        } else {
            tx.execute(
                "INSERT INTO umbel_meta.spaces \
                 (space_lookup, schema_name, epoch, created_at, updated_at) \
                 VALUES ($1, $2, 1, $3, $3)",
                &[&space_lookup, &schema_str, &now],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Check whether `schema` exists in `pg_catalog.pg_namespace` under the runtime role.
///
/// # Errors
/// Database errors.
pub fn space_schema_exists(pool: &PgPool, schema: &SchemaName) -> Result<bool, StoreError> {
    let s = schema.as_str().to_owned();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let exists: bool = tx
            .query_one(
                "SELECT EXISTS ( \
                     SELECT 1 FROM pg_catalog.pg_namespace \
                     WHERE nspname OPERATOR(pg_catalog.=) $1 \
                 )",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(exists)
    })
}

/// Remove `umbel_meta.{spaces,epochs,index_files}` rows belonging to an ephemeral certification
/// scratch schema under the runtime role.
///
/// # Errors
/// Database errors.
pub fn cleanup_scratch_space_meta(pool: &PgPool, schema: &SchemaName) -> Result<(), StoreError> {
    let s = schema.as_str().to_owned();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        for table in ["index_files", "epochs", "spaces"] {
            tx.execute(
                &format!(
                    "DELETE FROM umbel_meta.{table} WHERE schema_name OPERATOR(pg_catalog.=) $1"
                ),
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Seed a conformance fault on an ephemeral scratch schema under the runtime role (`TxMode::Admin`)
/// so `store-certify` requires neither superuser credentials nor `psql`.
///
/// # Errors
/// Database errors.
pub fn seed_scratch_fault(
    pool: &PgPool,
    schema: &SchemaName,
    fault: ScratchFault,
) -> Result<(), StoreError> {
    let s = schema.as_str().to_owned();
    let inner = pool.inner().clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let sql = match fault {
            ScratchFault::DamagedRow => format!(
                "UPDATE {s}.documents \
                 SET sealed_body = pg_catalog.set_byte(sealed_body, 0, \
                     (pg_catalog.get_byte(sealed_body, 0) OPERATOR(pg_catalog.#) 255)) \
                 WHERE id_lookup OPERATOR(pg_catalog.=) (SELECT id_lookup FROM {s}.documents LIMIT 1)"
            ),
            ScratchFault::MirrorDisagrees => format!(
                "UPDATE {s}.documents \
                 SET access = pg_catalog.array_append(access, E'\\\\xdeadbeef'::bytea) \
                 WHERE id_lookup OPERATOR(pg_catalog.=) (SELECT id_lookup FROM {s}.documents LIMIT 1)"
            ),
            ScratchFault::RevisionGap => {
                format!("DELETE FROM {s}.changes WHERE rev OPERATOR(pg_catalog.=) 1")
            }
            ScratchFault::AppliedPastHead => format!(
                "UPDATE {s}.graph_applied \
                 SET rev = rev OPERATOR(pg_catalog.+) 5 \
                 WHERE id OPERATOR(pg_catalog.=) 1"
            ),
        };
        tx.execute(&sql, &[]).await.map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Query which epoch currently seals a document (`is_memory = false`) or memory record
/// (`is_memory = true`) in `ctx` (used by `store-certify` `Hooks::sealed_under`).
///
/// # Errors
/// [`StoreError::NotFound`] / [`StoreError::Busy`] / database or keyring errors.
pub fn query_row_epoch_for_certify(
    ctx: &PgSpaceContext,
    is_memory: bool,
    id: &str,
) -> Result<u64, StoreError> {
    let (domain, table, col) = if is_memory {
        (LookupDomain::MemoryRecord, "memory_keys", "record_lookup")
    } else {
        (LookupDomain::DocId, "documents", "id_lookup")
    };
    let schema = ctx.schema().clone();
    let pool = ctx.pool().clone();
    let keyring = std::sync::Arc::clone(ctx.keyring());
    let mut live: Vec<u64> = ctx.read_head_hint()?.live_epochs;

    for _ in 0..6 {
        let mut lookups = Vec::with_capacity(live.len());
        for &ep in &live {
            let lk = keyring.lookup_key(ctx.backend_id(), schema.as_str(), ctx.space_id(), ep)?;
            lookups.push(lookup_value(&lk, domain, id.as_bytes()));
        }
        let inner = pool.inner().clone();
        let sc = schema.clone();
        let live_c = live.clone();
        let fetched: Result<i64, Vec<u64>> = pool.runtime().block_on(async move {
            let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let head = check_readable_head(&tx, &sc).await?;
            if !head.live_epochs.iter().all(|e| live_c.contains(e)) {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(Err(head.live_epochs));
            }
            let s = sc.as_str();
            let row = tx
                .query_opt(
                    &format!("SELECT epoch FROM {s}.{table} WHERE {col} = ANY($1)"),
                    &[&lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or(StoreError::NotFound)?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(row.get(0)))
        })?;
        match fetched {
            Ok(ep_i64) => {
                return u64::try_from(ep_i64)
                    .map_err(|_| StoreError::Corrupt("negative epoch".to_owned()));
            }
            Err(newer) => live = newer,
        }
    }
    Err(StoreError::Busy)
}

/// Inspect epoch rotation health for one PostgreSQL space under the runtime role (used by
/// `workspace-doctor`'s `store.epochs` check and `store-show`).
///
/// # Errors
/// Database, keyring, or corrupt-metadata errors.
pub fn inspect_space_epochs(
    pool: &PgPool,
    keyring: &Keyring,
    backend_id: &str,
    schema: &SchemaName,
) -> Result<SpaceEpochDiagnostics, StoreError> {
    let kr_epochs = keyring.backend().list_epochs(backend_id, schema.as_str())?;
    let mut retired_candidates: BTreeSet<u64> = kr_epochs
        .iter()
        .filter(|e| e.state == EpochState::Retired)
        .map(|e| e.epoch)
        .collect();
    let kr_current_started: Option<i64> = kr_epochs
        .iter()
        .find(|e| e.state == EpochState::Current)
        .map(|e| e.switched_at.unwrap_or(e.created_at));

    let inner = pool.inner().clone();
    let sc = schema.clone();
    pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Rotation, true).await?;
        let head = read_head_raw(&tx, &sc).await?;
        let s = sc.as_str();

        // Read epoch timestamps and retired/destroyed candidates from `umbel_meta.epochs`.
        let meta_rows = tx
            .query(
                "SELECT epoch, state, created_at, switched_at \
                 FROM umbel_meta.epochs \
                 WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                 ORDER BY epoch ASC",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut meta_current_started: Option<i64> = None;
        for row in meta_rows {
            let ep_i64: i64 = row.get(0);
            let ep = u64::try_from(ep_i64).map_err(|_| {
                StoreError::Corrupt("negative epoch in umbel_meta.epochs".to_owned())
            })?;
            let state: String = row.get(1);
            let created_at: i64 = row.get(2);
            let switched_at: Option<i64> = row.get(3);
            if ep == head.current_epoch {
                meta_current_started = Some(switched_at.unwrap_or(created_at));
            }
            if matches!(state.as_str(), "retired" | "destroyed") {
                retired_candidates.insert(ep);
            }
        }

        let rows_below_current = count_rows_below_epoch(&tx, &sc, head.current_epoch).await?;
        let mut retired_epochs_in_use = Vec::new();
        for ep in retired_candidates {
            let count = count_rows_on_epoch(&tx, &sc, ep).await?;
            if count > 0 {
                retired_epochs_in_use.push((ep, count));
            }
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;

        let oldest_live_epoch = head
            .live_epochs
            .iter()
            .copied()
            .min()
            .unwrap_or(head.current_epoch);
        let epochs_behind = head.current_epoch.saturating_sub(oldest_live_epoch);
        let current_epoch_started_at = meta_current_started.or(kr_current_started);

        Ok(SpaceEpochDiagnostics {
            current_epoch: head.current_epoch,
            live_epochs: head.live_epochs,
            current_epoch_started_at,
            oldest_live_epoch,
            epochs_behind,
            rows_below_current,
            retired_epochs_in_use,
            frozen: head.frozen_move_id.is_some(),
            retired: head.retired_move_id.is_some(),
            store_id: head.store_id,
        })
    })
}

/// Strictly read-only space-open verification (used by `workspace-doctor`): reads `<schema>.head`
/// in a read transaction, reports [`StoreError::Retired`] without rolling forward retirements,
/// and verifies the current epoch key is loadable without taking `RotationLease` or resuming
/// pending period destructions.
pub(crate) fn verify_space_open_readonly(
    pool: &PgPool,
    keyring: &Keyring,
    backend_id: &str,
    schema: &SchemaName,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let inner = pool.inner().clone();
    let sc = schema.clone();
    let head = pool.runtime().block_on(async move {
        let mut client = inner.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let head = read_head_raw(&tx, &sc).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok::<_, StoreError>(head)
    })?;
    if head.retired_move_id.is_some() {
        return Err(StoreError::Retired {
            to: head.retired_target,
        });
    }
    let _ = keyring
        .backend()
        .load_epoch_key(backend_id, schema.as_str(), head.current_epoch)?;
    Ok(())
}

/// Persisted record of an ephemeral `store-certify` scratch schema in `umbel_meta.certify_scratch`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CertifyScratchRecord {
    /// Ephemeral scratch schema name (`us_<26 base32>`).
    pub schema_name: SchemaName,
    /// `true` when this scratch schema was created for `@state` certification (and may also have
    /// `certify:<schema_name>:*` long-lived keyring entries).
    pub is_state: bool,
    /// Backend alias under which the scratch schema's epoch keys were stored in the keyring.
    pub backend_id: String,
    /// Keyed fingerprint binding this scratch schema to the keyring that created its keys.
    pub keyring_fingerprint: String,
    /// Unix epoch milliseconds when the scratch schema was recorded.
    pub created_at: i64,
}

/// Compute a stable, secret-free keyring fingerprint from `kind`, the keyring's `naming` key,
/// and (for PostgreSQL keyrings) the keyring's cluster/database identity (`system_identifier` +
/// `current_database()`) so `umbel_meta.certify_scratch` distinguishes both independently
/// initialized keyrings and logical copies of a PostgreSQL keyring on another cluster or database.
///
/// # Errors
/// [`StoreError::Invalid`] if `kind == KeyringKind::Postgres` and `pg_identity` is `None`, or if
/// `kind == KeyringKind::Files` and `pg_identity` is `Some`.
pub fn certify_keyring_fingerprint(
    kind: KeyringKind,
    naming_key: &[u8; KEY_BYTES],
    pg_identity: Option<&crate::keyring::PgKeyringIdentity>,
) -> Result<String, StoreError> {
    use hmac::{Hmac, KeyInit, Mac};
    use sha2::Sha256;

    let kind_str = match kind {
        KeyringKind::Postgres => "postgres",
        KeyringKind::Files => "files",
    };
    let mut mac = match Hmac::<Sha256>::new_from_slice(naming_key) {
        Ok(mac) => mac,
        Err(_) => unreachable!("HMAC-SHA256 accepts 32-byte keys"),
    };
    mac.update(b"umbel-certify-keyring-fingerprint/2\0");
    mac.update(kind_str.as_bytes());
    match (kind, pg_identity) {
        (KeyringKind::Postgres, Some(id)) => {
            mac.update(&(id.system_identifier.len() as u64).to_be_bytes());
            mac.update(id.system_identifier.as_bytes());
            mac.update(&(id.database_name.len() as u64).to_be_bytes());
            mac.update(id.database_name.as_bytes());
        }
        (KeyringKind::Postgres, None) => {
            return Err(StoreError::invalid(
                "PostgreSQL certify keyring fingerprint requires PgKeyringIdentity",
            ));
        }
        (KeyringKind::Files, None) => {}
        (KeyringKind::Files, Some(_)) => {
            return Err(StoreError::invalid(
                "Files certify keyring fingerprint must not carry PgKeyringIdentity",
            ));
        }
    }
    let tag = mac.finalize().into_bytes();
    Ok(format!("{kind_str}:{}", crate::seal::encode_hex(&tag)))
}

/// Acquire the exclusive session-level advisory lock on `admin` serializing `store-certify` runs
/// against the same PostgreSQL database so concurrent runs never drop each other's active scratch
/// schemas. Automatically released by PostgreSQL if the process crashes or is `SIGKILL`'d.
///
/// # Errors
/// [`StoreError::Busy`] if another `store-certify` run already holds the lock on this database.
pub fn try_acquire_certify_lock(admin: &PgAdminConnection) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let (k1, k2) = advisory_lock_key(AdvisoryNamespace::Migration, "umbel:store-certify");
    let client_mutex = std::sync::Arc::clone(admin.client());
    let acquired: bool = admin.runtime().block_on(async move {
        let client = client_mutex.lock().await;
        let got: bool = client
            .query_one(
                "SELECT pg_catalog.pg_try_advisory_lock($1, $2)",
                &[&k1, &k2],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        Ok(got)
    })?;
    if !acquired {
        return Err(StoreError::Busy);
    }
    Ok(())
}

/// Idempotently ensure `umbel_meta.certify_scratch` exists with forced RLS and `SELECT`-only
/// runtime grant (allowing `store-certify` to run seamlessly on v2 databases initialized by older
/// builds before `certify_scratch` existed).
///
/// # Errors
/// [`StoreError::Invalid`] if `runtime_role` is invalid or equals the admin role; database errors.
pub fn ensure_certify_scratch_table(
    admin: &PgAdminConnection,
    runtime_role: &str,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    validate_pg_name("runtime_role", runtime_role)?;
    if runtime_role == admin.user() {
        return Err(StoreError::invalid(
            "runtime_role must be distinct from the admin role (section 4.2)",
        ));
    }
    let role_q = quote_ident(runtime_role);
    let client_mutex = std::sync::Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        acquire_migration_lock(&tx, META_SCHEMA).await?;
        tx.batch_execute(&format!(
            "CREATE TABLE IF NOT EXISTS {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE} (\n\
                 schema_name         text COLLATE \"C\" PRIMARY KEY,\n\
                 is_state            boolean          NOT NULL,\n\
                 backend_id          text COLLATE \"C\" NOT NULL DEFAULT '',\n\
                 keyring_fingerprint text COLLATE \"C\" NOT NULL DEFAULT '',\n\
                 created_at          bigint           NOT NULL\n\
             );\n\
             ALTER TABLE {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE}\n\
                 ADD COLUMN IF NOT EXISTS backend_id text COLLATE \"C\" NOT NULL DEFAULT '';\n\
             ALTER TABLE {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE}\n\
                 ADD COLUMN IF NOT EXISTS keyring_fingerprint text COLLATE \"C\" NOT NULL DEFAULT '';"
        ))
        .await
        .map_err(|e| map_pg_error(&e))?;
        apply_rls_policies(&tx, META_SCHEMA, CERTIFY_SCRATCH_TABLE, RlsKind::Meta).await?;
        tx.batch_execute(&format!(
            "REVOKE ALL ON TABLE {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE} FROM PUBLIC, {role_q};\n\
             GRANT SELECT ON TABLE {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE} TO {role_q};"
        ))
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// Durably record an ephemeral `store-certify` scratch schema in `umbel_meta.certify_scratch`
/// BEFORE creating the schema so a hard-stopped (`SIGKILL`) run can be cleaned up completely on
/// the next `store-certify` invocation.
///
/// Refuses to record any schema already registered in `umbel_meta.spaces`.
///
/// # Errors
/// [`StoreError::Invalid`] if `schema` is registered in `umbel_meta.spaces`; database errors.
pub fn record_certify_scratch(
    admin: &PgAdminConnection,
    schema: &SchemaName,
    is_state: bool,
    backend_id: &str,
    keyring_fingerprint: &str,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    if backend_id.is_empty() || keyring_fingerprint.is_empty() {
        return Err(StoreError::invalid(
            "backend_id and keyring_fingerprint must be non-empty when recording certify scratch",
        ));
    }
    let schema_str = schema.as_str().to_owned();
    let backend_owned = backend_id.to_owned();
    let fp_owned = keyring_fingerprint.to_owned();
    let now = now_ms();
    let client_mutex = std::sync::Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        let registered: bool = tx
            .query_one(
                "SELECT EXISTS ( \
                     SELECT 1 FROM umbel_meta.spaces \
                     WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                 )",
                &[&schema_str],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if registered {
            return Err(StoreError::invalid(format!(
                "refusing to record registered production space schema `{schema_str}` as certify scratch"
            )));
        }
        if let Some(existing) = tx
            .query_opt(
                &format!(
                    "SELECT backend_id, keyring_fingerprint \
                     FROM {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE} \
                     WHERE schema_name OPERATOR(pg_catalog.=) $1 FOR UPDATE"
                ),
                &[&schema_str],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        {
            let ex_backend: String = existing.get(0);
            let ex_fp: String = existing.get(1);
            if (!ex_backend.is_empty() && ex_backend != backend_owned)
                || (!ex_fp.is_empty() && ex_fp != fp_owned)
            {
                return Err(StoreError::Conflict {
                    current: Some(format!(
                        "certify scratch `{schema_str}` is already recorded under a different backend or keyring"
                    )),
                });
            }
        }
        tx.execute(
            &format!(
                "INSERT INTO {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE} \
                 (schema_name, is_state, backend_id, keyring_fingerprint, created_at) \
                 VALUES ($1, $2, $3, $4, $5) \
                 ON CONFLICT (schema_name) DO UPDATE \
                 SET is_state = {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE}.is_state OR EXCLUDED.is_state, \
                     backend_id = EXCLUDED.backend_id, \
                     keyring_fingerprint = EXCLUDED.keyring_fingerprint"
            ),
            &[&schema_str, &is_state, &backend_owned, &fp_owned, &now],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}

/// List all durably recorded `store-certify` scratch schemas in `umbel_meta.certify_scratch`,
/// excluding none so callers can verify and sweep every abandoned run before creating fresh
/// scratch schemas.
///
/// # Errors
/// [`StoreError::Corrupt`] on invalid stored schema name; database errors.
pub fn list_certify_scratch(
    admin: &PgAdminConnection,
) -> Result<Vec<CertifyScratchRecord>, StoreError> {
    umbel_store::blocking::check()?;
    let client_mutex = std::sync::Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
        let rows = tx
            .query(
                &format!(
                    "SELECT cs.schema_name, cs.is_state, cs.backend_id, cs.keyring_fingerprint, \
                            cs.created_at, (sp.schema_name IS NOT NULL) AS is_registered_space \
                     FROM {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE} cs \
                     LEFT JOIN umbel_meta.spaces sp \
                       ON sp.schema_name OPERATOR(pg_catalog.=) cs.schema_name \
                     ORDER BY cs.created_at ASC, cs.schema_name ASC"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let raw_name: String = row.get(0);
            let is_registered: bool = row.get(5);
            if is_registered {
                return Err(StoreError::Corrupt(format!(
                    "umbel_meta.certify_scratch references registered production space schema `{raw_name}`"
                )));
            }
            let schema_name = SchemaName::parse(&raw_name).map_err(|_| {
                StoreError::Corrupt(format!(
                    "invalid schema name `{raw_name}` in umbel_meta.certify_scratch"
                ))
            })?;
            out.push(CertifyScratchRecord {
                schema_name,
                is_state: row.get(1),
                backend_id: row.get(2),
                keyring_fingerprint: row.get(3),
                created_at: row.get(4),
            });
        }
        Ok(out)
    })
}

/// Remove a scratch schema's tracking row from `umbel_meta.certify_scratch` ONLY after all
/// cleanup for that schema (epoch keys, `umbel_meta` rows, schema drop, and certify keyring keys)
/// has succeeded.
///
/// # Errors
/// Database errors.
pub fn delete_certify_scratch(
    admin: &PgAdminConnection,
    schema: &SchemaName,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let schema_str = schema.as_str().to_owned();
    let client_mutex = std::sync::Arc::clone(admin.client());
    admin.runtime().block_on(async move {
        let mut client = client_mutex.lock().await;
        let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
        tx.execute(
            &format!(
                "DELETE FROM {META_SCHEMA}.{CERTIFY_SCRATCH_TABLE} \
                 WHERE schema_name OPERATOR(pg_catalog.=) $1"
            ),
            &[&schema_str],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })
}
