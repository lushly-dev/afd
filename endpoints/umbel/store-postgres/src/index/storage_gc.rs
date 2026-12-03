//! Orphan-segment reconciliation, deferred deletion, fail-closed purge and live-byte accounting
//! for [`super::PgDirectory`] (phase 6 specification, section 4.8).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use umbel_store::StoreError;

use crate::connect::PgDedicatedConnection;
use crate::error::{map_pg_error, map_pool_error};
use crate::index::codec::{
    INDEX_ATOMIC_SELECT, INDEX_FILES_SELECT, OpenedFileRow, is_file_live_in_metadata,
    open_index_file_row, reseal_deleted_file_mirror, validate_atomic_manifest_rows,
};
use crate::index::storage::pg_clock_ms;
use crate::seal::LookupDomain;
use crate::space::{MAX_EPOCH_RETRIES, PgSpaceContext, all_epoch_lookups, sorted_epochs};
use crate::tx::{TxAccess, TxMode, begin_read_tx};

/// Reconcile any live (`deleted_at IS NULL`) `index_files` rows absent from committed `meta.json`
/// and `.managed.json` (segments uploaded by a crashed or aborted prior writer session).
///
/// Must ONLY be called while holding `INDEX_WRITER_LOCK` on `conn`, which guarantees no other
/// index writer is actively uploading segments.
pub(crate) fn reconcile_uncommitted_segments(
    ctx: &PgSpaceContext,
    conn: &Arc<PgDedicatedConnection>,
) -> Result<u64, StoreError> {
    let hint = ctx.read_head_hint()?;
    if hint.frozen_move_id.is_some() {
        return Err(StoreError::Frozen);
    }
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);

    for _ in 0..MAX_EPOCH_RETRIES {
        let schema_c = ctx.schema.clone();
        let space_c = ctx.space_id.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();

        let ctx_c = ctx.clone();
        let outcome: Result<u64, Vec<u64>> = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let s = schema_c.as_str();

            // 1. Unlocked read pre-scan: validate manifests strictly and check whether any orphan
            //    rows exist before taking `head FOR UPDATE` (the common path takes zero write
            //    locks on `head`).
            let has_candidates = {
                let rtx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let head = ctx_c.check_readable_head_auth(&rtx).await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }
                let meta_row = rtx
                    .query_opt(
                        &format!(
                            "SELECT generation, applied_rev FROM {s}.index_meta \
                             WHERE id OPERATOR(pg_catalog.=) 1"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or_else(|| StoreError::Corrupt(format!("missing {s}.index_meta row")))?;
                let atomic_rows = rtx
                    .query(
                        &format!("SELECT {INDEX_ATOMIC_SELECT} FROM {s}.index_atomic"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let manifests = validate_atomic_manifest_rows(
                    meta_row.get(0),
                    meta_row.get(1),
                    &atomic_rows,
                    &space_c,
                    &keys_c,
                )?;
                let live_rows = rtx
                    .query(
                        &format!(
                            "SELECT {INDEX_FILES_SELECT} FROM {s}.index_files \
                             WHERE deleted_at IS NULL"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                rtx.commit().await.map_err(|e| map_pg_error(&e))?;

                let mut found = false;
                for row in &live_rows {
                    let opened = open_index_file_row(row, &space_c, &keys_c)?;
                    if !is_file_live_in_metadata(
                        &opened.name,
                        &manifests.managed,
                        &manifests.live_files,
                    ) {
                        found = true;
                        break;
                    }
                }
                found
            };
            if !has_candidates {
                return Ok(Ok(0));
            }

            // 2. Orphans found: acquire write tx, re-validate both manifests strictly inside the
            //    destructive transaction, and soft-delete only verified orphan rows.
            let (tx, head) = ctx_c
                .begin_space_write_tx(&mut client, TxMode::Derivation)
                .await?;
            let missing: Vec<u64> = head
                .live_epochs
                .iter()
                .copied()
                .filter(|ep| !preloaded_c.contains(ep))
                .collect();
            if !missing.is_empty() {
                return Ok(Err(missing));
            }
            let meta_row = tx
                .query_opt(
                    &format!(
                        "SELECT generation, applied_rev FROM {s}.index_meta \
                         WHERE id OPERATOR(pg_catalog.=) 1"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .ok_or_else(|| StoreError::Corrupt(format!("missing {s}.index_meta row")))?;
            let atomic_rows = tx
                .query(
                    &format!("SELECT {INDEX_ATOMIC_SELECT} FROM {s}.index_atomic"),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let manifests = validate_atomic_manifest_rows(
                meta_row.get(0),
                meta_row.get(1),
                &atomic_rows,
                &space_c,
                &keys_c,
            )?;

            let live_rows = tx
                .query(
                    &format!(
                        "SELECT {INDEX_FILES_SELECT} FROM {s}.index_files \
                         WHERE deleted_at IS NULL \
                         ORDER BY name_lookup ASC FOR UPDATE"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut orphan_rows: Vec<OpenedFileRow> = Vec::new();
            for row in &live_rows {
                let opened = open_index_file_row(row, &space_c, &keys_c)?;
                if !is_file_live_in_metadata(
                    &opened.name,
                    &manifests.managed,
                    &manifests.live_files,
                ) {
                    orphan_rows.push(opened);
                }
            }
            if orphan_rows.is_empty() {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(Ok(0));
            }

            let ts = pg_clock_ms(&tx).await?;
            let update_sql = format!(
                "UPDATE {s}.index_files \
                 SET deleted_at = $1, sealed_mirror = $2 \
                 WHERE name_lookup OPERATOR(pg_catalog.=) $3"
            );
            let mut orphan_lookups: Vec<Vec<u8>> = Vec::with_capacity(orphan_rows.len());
            let mut distinct_names: BTreeSet<String> = BTreeSet::new();
            for opened in &orphan_rows {
                let new_mirror = reseal_deleted_file_mirror(opened, &space_c, ts)?;
                tx.execute(&update_sql, &[&ts, &new_mirror, &opened.name_lookup])
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                orphan_lookups.push(opened.name_lookup.clone());
                distinct_names.insert(opened.name.clone());
            }
            tx.execute(
                "UPDATE umbel_meta.index_files \
                 SET deleted_at = COALESCE(deleted_at, $1) \
                 WHERE schema_name OPERATOR(pg_catalog.=) $2 \
                   AND name_lookup = ANY($3)",
                &[&ts, &s, &orphan_lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(u64::try_from(distinct_names.len()).unwrap_or(0)))
        })?;

        match outcome {
            Ok(count) => return Ok(count),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

/// Soft-delete a batch of segment filenames on `conn` while holding `INDEX_WRITER_LOCK` (used
/// immediately when an uncommitted writer session aborts or fails).
pub(crate) fn soft_delete_names_on_conn(
    ctx: &PgSpaceContext,
    conn: &Arc<PgDedicatedConnection>,
    names: &[String],
) -> Result<(), StoreError> {
    if names.is_empty() {
        return Ok(());
    }
    let hint = ctx.read_head_hint()?;
    if hint.frozen_move_id.is_some() {
        return Err(StoreError::Frozen);
    }
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);

    for _ in 0..MAX_EPOCH_RETRIES {
        let schema_c = ctx.schema.clone();
        let space_c = ctx.space_id.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let names_c = names.to_vec();

        let ctx_c = ctx.clone();
        let outcome: Result<(), Vec<u64>> = conn.with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let (tx, head) = ctx_c
                .begin_space_write_tx(&mut client, TxMode::Derivation)
                .await?;
            let missing: Vec<u64> = head
                .live_epochs
                .iter()
                .copied()
                .filter(|ep| !preloaded_c.contains(ep))
                .collect();
            if !missing.is_empty() {
                return Ok(Err(missing));
            }
            let mut all_lookups = Vec::new();
            let target_set: HashSet<&str> = names_c.iter().map(String::as_str).collect();
            for name in &names_c {
                let lookups = all_epoch_lookups(
                    LookupDomain::IndexFile,
                    name.as_bytes(),
                    &head.live_epochs,
                    &keys_c,
                )?;
                all_lookups.extend(lookups);
            }
            let s = schema_c.as_str();
            let rows = tx
                .query(
                    &format!(
                        "SELECT {INDEX_FILES_SELECT} FROM {s}.index_files \
                         WHERE name_lookup = ANY($1) AND deleted_at IS NULL \
                         ORDER BY name_lookup ASC FOR UPDATE"
                    ),
                    &[&all_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            if rows.is_empty() {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(Ok(()));
            }
            let ts = pg_clock_ms(&tx).await?;
            let update_sql = format!(
                "UPDATE {s}.index_files \
                 SET deleted_at = $1, sealed_mirror = $2 \
                 WHERE name_lookup OPERATOR(pg_catalog.=) $3"
            );
            let mut updated_lookups = Vec::with_capacity(rows.len());
            for row in &rows {
                let opened = open_index_file_row(row, &space_c, &keys_c)?;
                if target_set.contains(opened.name.as_str()) && opened.deleted_at.is_none() {
                    let new_mirror = reseal_deleted_file_mirror(&opened, &space_c, ts)?;
                    tx.execute(&update_sql, &[&ts, &new_mirror, &opened.name_lookup])
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    updated_lookups.push(opened.name_lookup);
                }
            }
            if !updated_lookups.is_empty() {
                tx.execute(
                    "UPDATE umbel_meta.index_files \
                     SET deleted_at = COALESCE(deleted_at, $1) \
                     WHERE schema_name OPERATOR(pg_catalog.=) $2 \
                       AND name_lookup = ANY($3)",
                    &[&ts, &s, &updated_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(()))
        })?;

        match outcome {
            Ok(()) => return Ok(()),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

pub(crate) fn mark_deleted(ctx: &PgSpaceContext, name: &str) -> Result<bool, StoreError> {
    let hint = ctx.read_head_hint()?;
    if hint.frozen_move_id.is_some() {
        return Err(StoreError::Frozen);
    }
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let name_owned = name.to_owned();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let name_c = name_owned.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();

        let ctx_c = ctx.clone();
        let outcome: Result<bool, Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let (tx, head) = ctx_c
                .begin_space_write_tx(&mut client, TxMode::Derivation)
                .await?;
            let missing: Vec<u64> = head
                .live_epochs
                .iter()
                .copied()
                .filter(|ep| !preloaded_c.contains(ep))
                .collect();
            if !missing.is_empty() {
                return Ok(Err(missing));
            }
            let lookups = all_epoch_lookups(
                LookupDomain::IndexFile,
                name_c.as_bytes(),
                &head.live_epochs,
                &keys_c,
            )?;
            let s = schema_c.as_str();
            let rows = tx
                .query(
                    &format!(
                        "SELECT {INDEX_FILES_SELECT} FROM {s}.index_files \
                         WHERE name_lookup = ANY($1) \
                         ORDER BY name_lookup ASC FOR UPDATE"
                    ),
                    &[&lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut opened_rows = Vec::with_capacity(rows.len());
            let mut any_live = false;
            for row in &rows {
                let opened = open_index_file_row(row, &space_c, &keys_c)?;
                if opened.name != name_c {
                    return Err(StoreError::Corrupt(format!(
                        "index_files delete lookup mismatch `{}` != `{name_c}`",
                        opened.name
                    )));
                }
                if opened.deleted_at.is_none() {
                    any_live = true;
                }
                opened_rows.push(opened);
            }
            if !any_live {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(Ok(false));
            }

            let ts = pg_clock_ms(&tx).await?;
            let update_sql = format!(
                "UPDATE {s}.index_files \
                 SET deleted_at = $1, sealed_mirror = $2 \
                 WHERE name_lookup OPERATOR(pg_catalog.=) $3"
            );
            let mut verified_lookups = Vec::with_capacity(opened_rows.len());
            for opened in &opened_rows {
                if opened.deleted_at.is_none() {
                    let new_mirror = reseal_deleted_file_mirror(opened, &space_c, ts)?;
                    tx.execute(&update_sql, &[&ts, &new_mirror, &opened.name_lookup])
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    verified_lookups.push(opened.name_lookup.clone());
                }
            }
            tx.execute(
                "UPDATE umbel_meta.index_files \
                 SET deleted_at = COALESCE(deleted_at, $1) \
                 WHERE schema_name OPERATOR(pg_catalog.=) $2 \
                   AND name_lookup = ANY($3)",
                &[&ts, &s, &verified_lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(true))
        })?;

        match outcome {
            Ok(deleted) => return Ok(deleted),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

/// Hard-delete segment files whose deferred-deletion grace period has elapsed according to
/// PostgreSQL's server clock.
///
/// Fails closed with [`StoreError::Corrupt`] if any candidate row fails mirror/AEAD verification
/// or its authenticated `deleted_at` disagrees with the expiry cutoff, and deletes strictly by
/// verified `name_lookup` keys from both `<schema>.index_files` and `umbel_meta.index_files`.
/// Returns `(distinct_logical_file_count, sorted_distinct_filenames)`.
pub(crate) fn purge_deleted_files(
    ctx: &PgSpaceContext,
    delete_grace: Duration,
) -> Result<(u64, Vec<String>), StoreError> {
    let grace_ms = i64::try_from(delete_grace.as_millis()).unwrap_or(i64::MAX);

    let hint = ctx.read_head_hint()?;
    if hint.frozen_move_id.is_some() {
        return Err(StoreError::Frozen);
    }
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();

        let ctx_c = ctx.clone();
        let outcome: Result<(u64, Vec<String>), Vec<u64>> =
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let s = schema_c.as_str();

                // Cheap unlocked pre-check: avoid locking `head FOR UPDATE` on idle maintenance
                // ticks when zero soft-deleted files have expired.
                let has_expired: bool = {
                    let rtx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                    let head = ctx_c.check_readable_head_auth(&rtx).await?;
                    if head.frozen_move_id.is_some() {
                        return Err(StoreError::Frozen);
                    }
                    let db_now = pg_clock_ms(&rtx).await?;
                    let cutoff = db_now.saturating_sub(grace_ms);
                    let exists: bool = rtx
                        .query_one(
                            &format!(
                                "SELECT EXISTS (SELECT 1 FROM {s}.index_files \
                                 WHERE deleted_at IS NOT NULL \
                                   AND deleted_at OPERATOR(pg_catalog.<=) $1)"
                            ),
                            &[&cutoff],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    rtx.commit().await.map_err(|e| map_pg_error(&e))?;
                    exists
                };
                if !has_expired {
                    return Ok(Ok((0, Vec::new())));
                }

                let (tx, head) = ctx_c
                    .begin_space_write_tx(&mut client, TxMode::Derivation)
                    .await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }
                let db_now = pg_clock_ms(&tx).await?;
                let cutoff = db_now.saturating_sub(grace_ms);

                let expired_rows = tx
                    .query(
                        &format!(
                            "SELECT {INDEX_FILES_SELECT} FROM {s}.index_files \
                             WHERE deleted_at IS NOT NULL \
                               AND deleted_at OPERATOR(pg_catalog.<=) $1 \
                             ORDER BY name_lookup ASC FOR UPDATE"
                        ),
                        &[&cutoff],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if expired_rows.is_empty() {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(Ok((0, Vec::new())));
                }

                // Fail closed on any verification error so a tampered plaintext `deleted_at` can
                // never cause a live segment to be purged.
                let mut verified_lookups: Vec<Vec<u8>> = Vec::with_capacity(expired_rows.len());
                let mut distinct_names: BTreeSet<String> = BTreeSet::new();
                for row in &expired_rows {
                    let opened = open_index_file_row(row, &space_c, &keys_c)?;
                    if !opened.deleted_at.is_some_and(|ts| ts <= cutoff) {
                        return Err(StoreError::Corrupt(format!(
                            "index_files `{}` authenticated deleted_at disagrees with purge cutoff",
                            opened.name
                        )));
                    }
                    verified_lookups.push(opened.name_lookup);
                    distinct_names.insert(opened.name);
                }

                tx.execute(
                    &format!("DELETE FROM {s}.index_files WHERE name_lookup = ANY($1)"),
                    &[&verified_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                tx.execute(
                    "DELETE FROM umbel_meta.index_files \
                     WHERE schema_name OPERATOR(pg_catalog.=) $1 \
                       AND name_lookup = ANY($2)",
                    &[&s, &verified_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;

                let names: Vec<String> = distinct_names.into_iter().collect();
                let count = u64::try_from(names.len()).unwrap_or(0);
                Ok(Ok((count, names)))
            })?;

        match outcome {
            Ok(pair) => return Ok(pair),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

/// Atomic `(generation, snapshot, live_file_names, live_bytes)` read from ONE `REPEATABLE READ`
/// transaction so `PgIndex::info()` pairs exact `live_bytes` with the generation's `applied`/
/// `chunks` and `PgIndex::check()` verifies required live `index_files` headers against the same
/// manifest snapshot even when the local cache is warm.
pub(crate) struct VerifiedIndexSnapshot {
    pub(crate) generation: u64,
    pub(crate) snapshot: crate::index::directory::PinnedSnapshot,
    pub(crate) live_file_names: HashSet<String>,
    pub(crate) live_bytes: u64,
}

pub(crate) fn load_verified_index_snapshot(
    ctx: &PgSpaceContext,
) -> Result<VerifiedIndexSnapshot, StoreError> {
    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let ctx_c = ctx.clone();

        let outcome: Result<VerifiedIndexSnapshot, Vec<u64>> =
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
                let head = ctx_c.check_readable_head_auth(&tx).await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }
                let s = schema_c.as_str();
                let meta_row = tx
                    .query_opt(
                        &format!(
                            "SELECT generation, applied_rev FROM {s}.index_meta \
                             WHERE id OPERATOR(pg_catalog.=) 1"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or_else(|| StoreError::Corrupt(format!("missing {s}.index_meta row")))?;
                let gen_i64: i64 = meta_row.get(0);
                let applied_i64: i64 = meta_row.get(1);
                let atomic_rows = tx
                    .query(
                        &format!("SELECT {INDEX_ATOMIC_SELECT} FROM {s}.index_atomic"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let file_rows = tx
                    .query(
                        &format!(
                            "SELECT {INDEX_FILES_SELECT} FROM {s}.index_files \
                             WHERE deleted_at IS NULL"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;

                let manifests = validate_atomic_manifest_rows(
                    gen_i64,
                    applied_i64,
                    &atomic_rows,
                    &space_c,
                    &keys_c,
                )?;
                let gen_u64 = u64::try_from(gen_i64)
                    .map_err(|_| StoreError::Corrupt(format!("negative generation {gen_i64}")))?;
                let mut by_name: HashMap<String, u64> = HashMap::with_capacity(file_rows.len());
                for row in &file_rows {
                    let opened = open_index_file_row(row, &space_c, &keys_c)?;
                    by_name.entry(opened.name).or_insert(opened.size_bytes);
                }
                let live_bytes: u64 = by_name
                    .iter()
                    .filter(|(name, _)| {
                        is_file_live_in_metadata(name, &manifests.managed, &manifests.live_files)
                    })
                    .map(|(_, &sz)| sz)
                    .sum();
                let live_file_names: HashSet<String> = by_name.into_keys().collect();
                Ok(Ok(VerifiedIndexSnapshot {
                    generation: gen_u64,
                    snapshot: crate::index::directory::PinnedSnapshot {
                        generation: gen_i64,
                        files: manifests.files,
                    },
                    live_file_names,
                    live_bytes,
                }))
            })?;

        match outcome {
            Ok(snap) => return Ok(snap),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}
