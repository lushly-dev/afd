//! Batch rewrapping for memory tables during epoch rotation (phase 6 specification, sections
//! 4.7 and 4.9).
//!
//! Each memory record's key (`memory_keys`), record row (`memory_records`), version rows
//! (`memory_versions`) and term rows (`memory_terms`) rotate together as one atomic unit inside
//! the same `rotate_step` transaction so concurrent reads during an active rotation always see
//! consistent `(record_lookup, partition_id, epoch)` joins. Old-epoch `memory_partitions` rows
//! stay in place until zero `memory_records` reference them, then update or drop cleanly if a
//! concurrent write already created the new epoch's partition row.

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::error::map_pg_error;
use crate::mirrors::{MemoryKeyMirror, MemoryPartitionMirror};
use crate::rotation_rows::RewrapCtx;
use crate::seal::{
    AAD_VERSION_V2, DataKey, LookupDomain, access_lookups, derive_partition_lookup_key,
    lookup_value, open_mirror, partition_id_lookup, partition_lookup_value, unwrap_data_key,
    wrap_data_key,
};
use crate::space::EpochKeyMap;

use super::archive::reseal_pending_record_unit;
use super::codec::{
    KEY_SELECT, PendingKeyMirror, RECORD_SELECT_ALIASED, VERSION_SELECT_ALIASED,
    encode_column_terms, epoch_to_i64, is_pending_mirror, lookup_epoch, open_memory_record_row,
    open_memory_version_row, open_pending_mirror, open_record_body, open_version_payload_bytes,
    parse_epoch_i64, tokenize_body_columns,
};
use super::write::upsert_partition;

/// Atomically move one live memory record unit (`memory_keys`, `memory_records`, all
/// `memory_versions`, and all `memory_terms`) from its current epoch to `target_epoch`, returning
/// `(new_record_lookup, rows_updated)`.
///
/// Used by both `rewrap_memory_units` during `rotate_step` and mid-rotation mutations (`confirm`,
/// `invalidate`, `supersede`, and observation renewal) so section 4.7's write-after-switch rule
/// never writes new versions, terms, or record updates under a retired/old epoch.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn move_live_record_unit_to_epoch(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    target_epoch: u64,
    old_rec_lookup: &[u8],
    key_mirror: &MemoryKeyMirror,
    rk: &DataKey,
) -> Result<(Vec<u8>, u64), StoreError> {
    let (target_ek, target_lk) = lookup_epoch(keys, target_epoch)?;
    let cur = epoch_to_i64(target_epoch)?;
    let mut rows_updated = 0u64;

    let new_rec_lookup = lookup_value(
        target_lk,
        LookupDomain::MemoryRecord,
        key_mirror.record_id.as_bytes(),
    );
    let new_pid = partition_id_lookup(target_lk, &key_mirror.access);
    let new_access = access_lookups(target_lk, &key_mirror.access);
    let new_wrapped = wrap_data_key(
        target_ek,
        space_id,
        target_epoch,
        "memory_keys",
        &new_rec_lookup,
        rk,
    )?;

    // Ensure the target-epoch partition exists before moving the record onto `new_pid`.
    upsert_partition(
        tx,
        s,
        space_id,
        target_epoch,
        target_ek,
        target_lk,
        &key_mirror.access,
    )
    .await?;

    // 1. Update `memory_keys`.
    tx.execute(
        &format!(
            "UPDATE {s}.memory_keys \
             SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4, wrapped_key = $5 \
             WHERE record_lookup OPERATOR(pg_catalog.=) $6"
        ),
        &[
            &new_rec_lookup,
            &new_pid,
            &cur,
            &new_access,
            &new_wrapped,
            &old_rec_lookup,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    rows_updated += 1;

    // 2. Update `memory_records` (if present — a key row alone is also valid in tests).
    let rec_row_opt = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r \
                 WHERE r.record_lookup OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&old_rec_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    if let Some(rec_row) = rec_row_opt {
        let rec = open_memory_record_row(&rec_row, 0, space_id, keys, rk)?;
        // Authenticate the sealed body (including any required keyed AD v1 envelope) independently
        // of whether `memory_terms` rows exist so live rotation fails closed on damaged envelopes.
        let body = open_record_body(space_id, &rec, rk)?;
        let new_pk = derive_partition_lookup_key(target_lk, &rec.mirror.access);
        let new_owner = lookup_value(target_lk, LookupDomain::Owner, rec.mirror.owner.as_bytes());
        let new_proj = rec.mirror.project.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeProject, v.as_bytes())
        });
        let new_agent_id = rec.mirror.agent_id.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeAgentId, v.as_bytes())
        });
        let new_agent =
            rec.mirror.agent.as_deref().map(|v| {
                partition_lookup_value(&new_pk, LookupDomain::MemoryScopeAgent, v.as_bytes())
            });
        let new_session = rec.mirror.session.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeSession, v.as_bytes())
        });
        let new_cap = rec.mirror.capture_key.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeCaptureKey, v.as_bytes())
        });
        let new_hash = rec.mirror.content_hash.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryContentHash, v.as_bytes())
        });
        let new_tags: Vec<Vec<u8>> = crate::seal::canonical_access_tokens(&rec.mirror.tags)
            .iter()
            .map(|t| partition_lookup_value(&new_pk, LookupDomain::MemoryTag, t.as_bytes()))
            .collect();

        tx.execute(
            &format!(
                "UPDATE {s}.memory_records \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, owner_lookup = $4, \
                     project_lookup = $5, agent_id_lookup = $6, agent_lookup = $7, \
                     session_lookup = $8, capture_key_lookup = $9, content_hash_lookup = $10, \
                     tags = $11, access = $12 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $13"
            ),
            &[
                &new_rec_lookup,
                &new_pid,
                &cur,
                &new_owner,
                &new_proj,
                &new_agent_id,
                &new_agent,
                &new_session,
                &new_cap,
                &new_hash,
                &new_tags,
                &new_access,
                &old_rec_lookup,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        rows_updated += 1;

        // 3. Verify and update all `memory_versions` rows for this record.
        let ver_rows = tx
            .query(
                &format!(
                    "SELECT {VERSION_SELECT_ALIASED} FROM {s}.memory_versions v \
                     WHERE v.record_lookup OPERATOR(pg_catalog.=) $1 \
                     ORDER BY v.record_version ASC FOR UPDATE"
                ),
                &[&old_rec_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut ver_nums = Vec::with_capacity(ver_rows.len());
        for vrow in &ver_rows {
            let opened_ver = open_memory_version_row(vrow, 0, space_id, keys, rk)?;
            // Authenticate every version payload (and required keyed AD v1 envelope); an error
            // aborts the enclosing transaction and rolls back earlier UPDATEs atomically.
            let _ = open_version_payload_bytes(space_id, &rec.mirror.owner, &opened_ver, rk)?;
            ver_nums.push(opened_ver.mirror.record_version);
        }
        if !ver_nums.is_empty() {
            let updated_v = tx
                .execute(
                    &format!(
                        "UPDATE {s}.memory_versions \
                         SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4 \
                         WHERE record_lookup OPERATOR(pg_catalog.=) $5"
                    ),
                    &[
                        &new_rec_lookup,
                        &new_pid,
                        &cur,
                        &new_access,
                        &old_rec_lookup,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            rows_updated += updated_v;
        }

        // 4. Recompute partition-keyed `memory_terms` rows from the opened body (preserving
        //    unindexed records if they have no `memory_terms` rows).
        let existing_term_vers: Vec<i64> = tx
            .query(
                &format!(
                    "SELECT DISTINCT record_version FROM {s}.memory_terms \
                     WHERE record_lookup OPERATOR(pg_catalog.=) $1 \
                     ORDER BY record_version ASC"
                ),
                &[&old_rec_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .into_iter()
            .map(|r| r.get(0))
            .collect();

        if !existing_term_vers.is_empty() {
            let cols = tokenize_body_columns(&body.subject, &body.tags, &body.text);
            let deleted = tx
                .execute(
                    &format!(
                        "DELETE FROM {s}.memory_terms \
                         WHERE record_lookup OPERATOR(pg_catalog.=) $1"
                    ),
                    &[&old_rec_lookup],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for vnum in existing_term_vers {
                for (idx, col_toks) in cols.iter().enumerate() {
                    let col_idx = i16::try_from(idx).unwrap_or(0);
                    let (terms, prefixes) = encode_column_terms(&new_pk, col_toks)?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.memory_terms \
                             (record_lookup, record_version, column_idx, partition_id, epoch, \
                              access, terms, prefixes) \
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                        ),
                        &[
                            &new_rec_lookup,
                            &vnum,
                            &col_idx,
                            &new_pid,
                            &cur,
                            &new_access,
                            &terms,
                            &prefixes,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }
            }
            rows_updated += deleted;
        }
    }

    Ok((new_rec_lookup, rows_updated))
}

/// Count the rows (`memory_keys` + `memory_records` + `memory_versions` + `memory_terms`) that
/// rotating one record unit at `rec_lookup` will touch so `rewrap_memory_units` can defer a unit
/// that would overrun `limit` once the batch has already made progress.
async fn count_unit_rows(
    tx: &Transaction<'_>,
    s: &str,
    rec_lookup: &[u8],
    has_key: bool,
) -> Result<u64, StoreError> {
    let row = tx
        .query_one(
            &format!(
                "SELECT ((SELECT pg_catalog.count(*) FROM {s}.memory_records \
                          WHERE record_lookup OPERATOR(pg_catalog.=) $1) \
                         OPERATOR(pg_catalog.+) \
                         (SELECT pg_catalog.count(*) FROM {s}.memory_versions \
                          WHERE record_lookup OPERATOR(pg_catalog.=) $1) \
                         OPERATOR(pg_catalog.+) \
                         (SELECT pg_catalog.count(*) FROM {s}.memory_terms \
                          WHERE record_lookup OPERATOR(pg_catalog.=) $1))::bigint"
            ),
            &[&rec_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let dep: i64 = row.get(0);
    let dep_u64 = u64::try_from(dep).unwrap_or(0);
    Ok(dep_u64.saturating_add(u64::from(has_key)))
}

/// Rotate memory record units (each unit = 1 `memory_keys` row plus its dependent
/// `memory_records`, `memory_versions`, and `memory_terms` rows) from old epochs to
/// `ctx.current_epoch`, charging every rotated row against `limit`. When `allow_overshoot` is
/// `true` and no rows have been rotated yet in this batch, the first atomic unit is always
/// rotated even if its row count exceeds `limit` (guaranteeing forward progress for
/// `rotate_step(1)` and oversized long-history records); once any row has been rotated in the
/// batch, any subsequent unit whose row cost would exceed `limit` is deferred to the next step.
pub(crate) async fn rewrap_memory_units(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
    allow_overshoot: bool,
) -> Result<u64, StoreError> {
    if limit == 0 {
        return Ok(0);
    }
    let s = ctx.schema.as_str();
    let cur = epoch_to_i64(ctx.current_epoch)?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);

    let key_rows = tx
        .query(
            &format!(
                "SELECT {KEY_SELECT} FROM {s}.memory_keys \
                 WHERE epoch OPERATOR(pg_catalog.<) $1 \
                 ORDER BY record_lookup ASC LIMIT $2 FOR UPDATE"
            ),
            &[&cur, &lim],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut total_rows = 0u64;

    for krow in key_rows {
        let old_rec_lookup: Vec<u8> = krow.get(0);
        if total_rows >= limit {
            break;
        }
        if total_rows > 0 || !allow_overshoot {
            let unit_rows = count_unit_rows(tx, s, &old_rec_lookup, true).await?;
            if total_rows.saturating_add(unit_rows) > limit {
                break;
            }
        }
        let old_pid: Vec<u8> = krow.get(1);
        let old_epoch = parse_epoch_i64(krow.get(2))?;
        let old_access: Vec<Vec<u8>> = krow.get(3);
        let wrapped_key: Vec<u8> = krow.get(4);
        let key_mirror_blob: Vec<u8> = krow.get(5);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        if is_pending_mirror(&key_mirror_blob) {
            let (pending_key, _) = open_pending_mirror::<PendingKeyMirror>(
                old_ek,
                ctx.space_id,
                old_epoch,
                "memory_keys",
                AAD_VERSION_V2,
                &key_mirror_blob,
            )?;
            let km = MemoryKeyMirror {
                record_id: pending_key.record_id.clone(),
                access: pending_key.access.clone(),
            };
            km.verify(old_lk, &old_rec_lookup, &old_pid, &old_access)?;
            let updated = reseal_pending_record_unit(
                tx,
                s,
                ctx.space_id,
                ctx.epoch_keys,
                ctx.current_epoch,
                ctx.current_key,
                ctx.current_lk,
                &old_rec_lookup,
                Some(&pending_key),
            )
            .await?;
            total_rows += updated;
            continue;
        }
        let rk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "memory_keys",
            &old_rec_lookup,
            &wrapped_key,
        )?;
        let (key_mirror, _): (MemoryKeyMirror, _) = open_mirror(
            &rk,
            ctx.space_id,
            "memory_keys",
            AAD_VERSION_V2,
            &key_mirror_blob,
        )?;
        key_mirror.verify(old_lk, &old_rec_lookup, &old_pid, &old_access)?;

        let (_, updated) = move_live_record_unit_to_epoch(
            tx,
            s,
            ctx.space_id,
            ctx.epoch_keys,
            ctx.current_epoch,
            &old_rec_lookup,
            &key_mirror,
            &rk,
        )
        .await?;
        total_rows += updated;
    }

    // Rotate any pending `memory_records` rows that have no `memory_keys` row (e.g., Keyfile/None
    // archived records preserved as unreadable) while respecting the remaining row budget.
    if total_rows < limit {
        let orphan_lim = i64::try_from(limit - total_rows).unwrap_or(i64::MAX);
        let orphan_recs = tx
            .query(
                &format!(
                    "SELECT r.record_lookup, r.sealed_mirror FROM {s}.memory_records r \
                     WHERE r.epoch OPERATOR(pg_catalog.<) $1 \
                       AND NOT EXISTS ( \
                           SELECT 1 FROM {s}.memory_keys k \
                           WHERE k.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                       ) \
                     ORDER BY r.record_lookup ASC LIMIT $2 FOR UPDATE"
                ),
                &[&cur, &orphan_lim],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in orphan_recs {
            if total_rows >= limit {
                break;
            }
            let old_rec_lookup: Vec<u8> = row.get(0);
            if total_rows > 0 || !allow_overshoot {
                let unit_rows = count_unit_rows(tx, s, &old_rec_lookup, false).await?;
                if total_rows.saturating_add(unit_rows) > limit {
                    break;
                }
            }
            let rec_mirror_blob: Vec<u8> = row.get(1);
            if !is_pending_mirror(&rec_mirror_blob) {
                return Err(StoreError::Corrupt(
                    "memory_records row without memory_keys is not a pending mirror".to_owned(),
                ));
            }
            let updated = reseal_pending_record_unit(
                tx,
                s,
                ctx.space_id,
                ctx.epoch_keys,
                ctx.current_epoch,
                ctx.current_key,
                ctx.current_lk,
                &old_rec_lookup,
                None,
            )
            .await?;
            total_rows += updated;
        }
    }

    Ok(total_rows)
}

/// Safely rotate old-epoch `memory_partitions` rows once no `memory_records` still reference
/// them: if a concurrent write already created the new epoch's `new_pid` row, delete the obsolete
/// old-epoch row instead of colliding on primary key.
pub(crate) async fn rewrap_memory_partitions_safe(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur = epoch_to_i64(ctx.current_epoch)?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);

    let rows = tx
        .query(
            &format!(
                "SELECT p.partition_id, p.epoch, p.access, p.wrapped_key, p.sealed_mirror \
                 FROM {s}.memory_partitions p \
                 WHERE p.epoch OPERATOR(pg_catalog.<) $1 \
                   AND NOT EXISTS ( \
                       SELECT 1 FROM {s}.memory_records r \
                       WHERE r.partition_id OPERATOR(pg_catalog.=) p.partition_id \
                   ) \
                   AND NOT EXISTS ( \
                       SELECT 1 FROM {s}.memory_keys k \
                       WHERE k.partition_id OPERATOR(pg_catalog.=) p.partition_id \
                   ) \
                 ORDER BY p.partition_id ASC LIMIT $2 FOR UPDATE"
            ),
            &[&cur, &lim],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut count = 0u64;
    for row in rows {
        let old_pid: Vec<u8> = row.get(0);
        let old_epoch = parse_epoch_i64(row.get(1))?;
        let access: Vec<Vec<u8>> = row.get(2);
        let wrapped_key: Vec<u8> = row.get(3);
        let sealed_mirror: Vec<u8> = row.get(4);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "memory_partitions",
            &old_pid,
            &wrapped_key,
        )?;
        let (mirror, _): (MemoryPartitionMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "memory_partitions",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(old_lk, &old_pid, &access)?;

        let new_pid = partition_id_lookup(ctx.current_lk, &mirror.access);
        let target_exists: bool = tx
            .query_one(
                &format!(
                    "SELECT EXISTS ( \
                         SELECT 1 FROM {s}.memory_partitions \
                         WHERE partition_id OPERATOR(pg_catalog.=) $1 \
                     )"
                ),
                &[&new_pid],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);

        if target_exists {
            tx.execute(
                &format!(
                    "DELETE FROM {s}.memory_partitions WHERE partition_id OPERATOR(pg_catalog.=) $1"
                ),
                &[&old_pid],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        } else {
            let new_access = access_lookups(ctx.current_lk, &mirror.access);
            let new_wrapped = wrap_data_key(
                ctx.current_key,
                ctx.space_id,
                ctx.current_epoch,
                "memory_partitions",
                &new_pid,
                &dk,
            )?;
            tx.execute(
                &format!(
                    "UPDATE {s}.memory_partitions \
                     SET partition_id = $1, epoch = $2, access = $3, wrapped_key = $4 \
                     WHERE partition_id OPERATOR(pg_catalog.=) $5"
                ),
                &[&new_pid, &cur, &new_access, &new_wrapped, &old_pid],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
        count += 1;
    }

    Ok(count)
}
