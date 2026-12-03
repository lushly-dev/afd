//! PostgreSQL memory store erasure, forget, purge/sweep, reindex, `memory-erase` two-person
//! requests/dry-runs, and atomic erasure outbox (phase 6 specification, section 4.9; phase 3
//! sections 5.4, 7.2 and 8.8; phase 5 sections 8.4 and 8.5; D82, D83, D118, D120).

use std::collections::{BTreeSet, HashSet};

use tokio_postgres::Transaction;
use umbel_store::memory::{
    Forget, ForgetReceipt, ForgetSelector, IDEMPOTENCY_KEEP_MS, MAX_FORGET_IDS, MAX_SWEEP_LIMIT,
    MemoryChangeKind, MemoryClass, Millis, ReindexReceipt, Retention, Sweep, SweepReceipt,
    WalState, capture_session_prefix, check_limit,
};
use umbel_store::{Rev, StoreError};

use crate::error::{map_pg_error, map_pool_error};
use crate::seal::{LookupDomain, lookup_value};
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, crash_point, sorted_epochs};
use crate::tx::TxMode;

use super::codec::{
    KEY_SELECT, MARKER_CAPTURE_ERASURE, MARKER_IDEMPOTENCY, MARKER_SELECT, MARKER_TOMBSTONE_FORGET,
    MemoryChangePayload, MemoryMarkerPayload, RECORD_COL_COUNT, RECORD_SELECT_ALIASED,
    VERSION_SELECT_ALIASED, capture_erasure_marker_id, delete_erase_target_marker,
    is_pending_mirror, load_keys_by_lookup, lookup_epoch, open_marker_row, open_memory_key_row,
    open_memory_record_row, open_memory_version_row, open_pending_record_row,
    open_pending_version_row, open_record_body, parse_class, parse_version_i64,
    seal_memory_change_row, tokenize_body_columns, upsert_marker_across_epochs,
};
use super::write::{
    insert_memory_terms_for_columns, insert_sealed_memory_change, update_memory_rev,
};
use super::{PgMemoryStore, require_provisioned};

/// Target record resolved inside a write transaction for `forget`, `erase`, or `purge`.
pub(crate) struct ResolvedTarget {
    pub(crate) record_lookup: Vec<u8>,
    pub(crate) record_id: String,
    pub(crate) owner: String,
    pub(crate) access: Vec<String>,
    pub(crate) capture_key: Option<String>,
    pub(crate) agent_id: Option<String>,
    pub(crate) latest_version: u32,
}

impl PgMemoryStore {
    pub(super) fn do_forget(&self, req: Forget) -> Result<ForgetReceipt, StoreError> {
        umbel_store::blocking::check()?;
        req.check()?;

        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        require_provisioned(&hint)?;

        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let req_c = req.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<(ForgetReceipt, bool), Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let (tx, head) = ctx_c
                        .begin_space_write_tx(&mut client, TxMode::Erase)
                        .await?;
                    require_provisioned(&head)?;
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
                    let (targets, not_found) = resolve_forget_targets(
                        &tx,
                        s,
                        &space_c,
                        &head.live_epochs,
                        &keys_c,
                        &req_c,
                    )
                    .await?;

                    crash_point("erasure-before-keys");

                    if targets.is_empty() {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(Ok((
                            ForgetReceipt {
                                erased: 0,
                                ids: Vec::new(),
                                not_found,
                                wal: WalState::Clean,
                            },
                            false,
                        )));
                    }

                    let session_forget = matches!(req_c.selector, ForgetSelector::Session(_));
                    let mut rev = head.memory_rev;
                    commit_erasure_in_tx(
                        &tx,
                        s,
                        &space_c,
                        &head.live_epochs,
                        head.current_epoch,
                        &keys_c,
                        &targets,
                        session_forget,
                        req_c.at,
                        req_c.trace_id.as_deref(),
                        Some(&req_c.owner),
                        MARKER_TOMBSTONE_FORGET,
                        "forget",
                        &mut rev,
                    )
                    .await?;
                    update_memory_rev(&tx, s, rev).await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;

                    let receipt = ForgetReceipt {
                        erased: targets.len() as u64,
                        ids: targets
                            .iter()
                            .take(MAX_FORGET_IDS)
                            .map(|t| t.record_id.clone())
                            .collect(),
                        not_found,
                        wal: WalState::Clean,
                    };
                    Ok(Ok((receipt, true)))
                })?;

            match outcome {
                Ok((receipt, did_erase)) => {
                    if did_erase {
                        // Phase 6 step 2 amendment: a backend that destroys keys and removes rows
                        // in one atomic transaction stops just after commit.
                        crash_point("forget-keys");
                    }
                    return Ok(receipt);
                }
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_sweep(&self, req: Sweep) -> Result<SweepReceipt, StoreError> {
        umbel_store::blocking::check()?;
        check_limit("sweep", req.limit, MAX_SWEEP_LIMIT)?;
        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        require_provisioned(&hint)?;
        self.purge_expired_erase_state(req.now)?;
        let (purged, remaining) = self.purge_inner(req.now, req.retention, req.limit, true)?;
        Ok(SweepReceipt { purged, remaining })
    }

    pub(super) fn purge_committed(
        &self,
        now: Millis,
        retention: Retention,
        limit: u32,
    ) -> Result<u64, StoreError> {
        self.purge_inner(now, retention, limit, false)
            .map(|(n, _)| n)
    }

    fn purge_inner(
        &self,
        now: Millis,
        retention: Retention,
        limit: u32,
        sweep: bool,
    ) -> Result<(u64, u64), StoreError> {
        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        require_provisioned(&hint)?;
        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<(u64, u64), Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let (tx, head) =
                        ctx_c.begin_space_write_tx(&mut client, TxMode::Erase).await?;
                    require_provisioned(&head)?;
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
                    let ep_line = now.saturating_sub(retention.purge_after_ms(MemoryClass::Episodic));
                    let sem_line = now.saturating_sub(retention.purge_after_ms(MemoryClass::Semantic));
                    let proc_line =
                        now.saturating_sub(retention.purge_after_ms(MemoryClass::Procedural));
                    let lim_i64 = i64::from(limit);

                    let due_where = "\
                        (r.expires_at OPERATOR(pg_catalog.<) (CASE r.class \
                            WHEN 'episodic' THEN $1::pg_catalog.int8 \
                            WHEN 'semantic' THEN $2::pg_catalog.int8 \
                            ELSE $3::pg_catalog.int8 END) \
                         OR (v.inv_at IS NOT NULL AND v.recorded_at OPERATOR(pg_catalog.<) (CASE r.class \
                            WHEN 'episodic' THEN $1::pg_catalog.int8 \
                            WHEN 'semantic' THEN $2::pg_catalog.int8 \
                            ELSE $3::pg_catalog.int8 END)))";

                    let rows = tx
                        .query(
                            &format!(
                                "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                                 FROM {s}.memory_records r \
                                 JOIN {s}.memory_versions v \
                                   ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                                  AND v.recorded_until IS NULL \
                                 WHERE {due_where} \
                                 ORDER BY r.created_rev ASC LIMIT $4"
                            ),
                            &[&ep_line, &sem_line, &proc_line, &lim_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    let lookups: Vec<Vec<u8>> = rows.iter().map(|r| r.get(0)).collect();
                    let key_map = load_keys_by_lookup(&tx, s, &space_c, &keys_c, &lookups).await?;

                    let mut purged = 0u64;
                    let mut rev = head.memory_rev;
                    let (ek_cur, lk_cur) = lookup_epoch(&keys_c, head.current_epoch)?;

                    for row in &rows {
                        let rec_lookup: Vec<u8> = row.get(0);
                        let sealed_mirror: Vec<u8> = row.get(21);
                        let (rec, ver) = if is_pending_mirror(&sealed_mirror) {
                            let rec = open_pending_record_row(row, 0, &space_c, &keys_c)?;
                            let ver =
                                open_pending_version_row(row, RECORD_COL_COUNT, &space_c, &keys_c)?;
                            (rec, ver)
                        } else if let Some((_, _, rk)) = key_map.get(&rec_lookup) {
                            let rec = open_memory_record_row(row, 0, &space_c, &keys_c, rk)?;
                            let ver = open_memory_version_row(
                                row,
                                RECORD_COL_COUNT,
                                &space_c,
                                &keys_c,
                                rk,
                            )?;
                            (rec, ver)
                        } else {
                            return Err(StoreError::Corrupt(
                                "missing record key for non-pending memory record during purge"
                                    .to_owned(),
                            ));
                        };
                        let cutoff = now.saturating_sub(
                            retention.purge_after_ms(parse_class(&rec.mirror.class)?),
                        );
                        let eligible = rec.mirror.expires_at < cutoff
                            || (ver.mirror.inv_at.is_some() && ver.mirror.recorded_at < cutoff);
                        if ver.mirror.recorded_until.is_some() || !eligible {
                            return Err(StoreError::Corrupt(format!(
                                "memory purge eligibility disagrees with verified mirror for {}",
                                rec.mirror.record_id
                            )));
                        }
                        let latest_ver = parse_version_i64(ver.mirror.record_version)?;
                        delete_record_rows(&tx, s, &rec_lookup).await?;
                        delete_erase_target_marker(
                            &tx,
                            s,
                            &keys_c,
                            &head.live_epochs,
                            &rec.mirror.record_id,
                        )
                        .await?;
                        rev += 1;
                        let change = seal_memory_change_row(
                            &space_c,
                            head.current_epoch,
                            ek_cur,
                            lk_cur,
                            rev,
                            MemoryChangeKind::Purged,
                            &rec.mirror.record_id,
                            latest_ver,
                            &rec.mirror.owner,
                            None,
                            now,
                            0,
                            &rec.mirror.access,
                            &MemoryChangePayload {
                                agent: rec.mirror.agent_id.clone(),
                                principal: None,
                                archived_bytes: None,
                            },
                        )?;
                        insert_sealed_memory_change(&tx, s, &change).await?;
                        purged += 1;
                    }

                    if purged > 0 {
                        update_memory_rev(&tx, s, rev).await?;
                    }

                    let mut remaining = 0u64;
                    if sweep {
                        let idem_cutoff = now.saturating_sub(IDEMPOTENCY_KEEP_MS);
                        let idem_rows = tx
                            .query(
                                &format!(
                                    "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                                     WHERE kind OPERATOR(pg_catalog.=) $1 \
                                       AND created_at OPERATOR(pg_catalog.<) $2"
                                ),
                                &[&MARKER_IDEMPOTENCY, &idem_cutoff],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        for mrow in &idem_rows {
                            let (mirror, _) = open_marker_row(mrow, &space_c, &keys_c)?;
                            if mirror.kind != MARKER_IDEMPOTENCY || mirror.created_at >= idem_cutoff
                            {
                                return Err(StoreError::Corrupt(
                                    "idempotency marker disagrees with verified mirror".to_owned(),
                                ));
                            }
                            let lookup: Vec<u8> = mrow.get(0);
                            tx.execute(
                                &format!(
                                    "DELETE FROM {s}.memory_markers \
                                     WHERE record_lookup OPERATOR(pg_catalog.=) $1"
                                ),
                                &[&lookup],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        }

                        let rem_i64: i64 = tx
                            .query_one(
                                &format!(
                                    "SELECT COUNT(*) FROM {s}.memory_records r \
                                     JOIN {s}.memory_versions v \
                                       ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                                      AND v.recorded_until IS NULL \
                                     WHERE {due_where}"
                                ),
                                &[&ep_line, &sem_line, &proc_line],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .get(0);
                        remaining = u64::try_from(rem_i64).unwrap_or(0);
                    }

                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(Ok((purged, remaining)))
                })?;

            match outcome {
                Ok(pair) => return Ok(pair),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_reindex(&self, remove_orphans: bool) -> Result<ReindexReceipt, StoreError> {
        umbel_store::blocking::check()?;
        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        require_provisioned(&hint)?;

        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<ReindexReceipt, Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let (tx, head) =
                        ctx_c.begin_space_write_tx(&mut client, TxMode::Admin).await?;
                    require_provisioned(&head)?;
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
                    // Rebuild all `memory_terms` rows from scratch.
                    tx.execute(&format!("DELETE FROM {s}.memory_terms"), &[])
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    let rec_rows = tx
                        .query(
                            &format!("SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r"),
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    let key_rows = tx
                        .query(&format!("SELECT {KEY_SELECT} FROM {s}.memory_keys"), &[])
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    let mut key_map = std::collections::HashMap::with_capacity(key_rows.len());
                    for kr in &key_rows {
                        let lookup: Vec<u8> = kr.get(0);
                        if let Ok((mirror, ep, rk, _)) = open_memory_key_row(kr, &space_c, &keys_c)
                        {
                            key_map.insert(lookup, (mirror, ep, rk));
                        }
                    }

                    let mut seen_lookups: HashSet<Vec<u8>> = HashSet::with_capacity(rec_rows.len());
                    let mut reindexed = 0u64;
                    let mut unreadable = 0u64;

                    for row in &rec_rows {
                        let rec_lookup: Vec<u8> = row.get(0);
                        seen_lookups.insert(rec_lookup.clone());
                        let Some((_, _, rk)) = key_map.get(&rec_lookup) else {
                            unreadable += 1;
                            continue;
                        };
                        let Ok(rec) = open_memory_record_row(row, 0, &space_c, &keys_c, rk) else {
                            unreadable += 1;
                            continue;
                        };
                        let Ok(body) = open_record_body(&space_c, &rec, rk) else {
                            unreadable += 1;
                            continue;
                        };
                        let (_, lk) = lookup_epoch(&keys_c, rec.epoch)?;
                        let pk = rec.mirror.partition_key(lk);
                        let pid: Vec<u8> = row.get(1);
                        let ep_i64: i64 = row.get(2);
                        let access_col: Vec<Vec<u8>> = row.get(19);
                        let cols = tokenize_body_columns(&body.subject, &body.tags, &body.text);

                        let ver_nums: Vec<i64> = tx
                            .query(
                                &format!(
                                    "SELECT record_version FROM {s}.memory_versions \
                                     WHERE record_lookup OPERATOR(pg_catalog.=) $1"
                                ),
                                &[&rec_lookup],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .into_iter()
                            .map(|r| r.get(0))
                            .collect();
                        for vnum in ver_nums {
                            insert_memory_terms_for_columns(
                                &tx,
                                s,
                                &rec_lookup,
                                vnum,
                                &pid,
                                ep_i64,
                                &access_col,
                                &pk,
                                &cols,
                            )
                            .await?;
                        }
                        reindexed += 1;
                    }

                    let orphan_lookups: Vec<Vec<u8>> = key_rows
                        .iter()
                        .map(|r| r.get::<_, Vec<u8>>(0))
                        .filter(|l| !seen_lookups.contains(l))
                        .collect();
                    let orphans = orphan_lookups.len() as u64;
                    let mut orphans_removed = 0u64;
                    if remove_orphans && !orphan_lookups.is_empty() {
                        let deleted = tx
                            .execute(
                                &format!(
                                    "DELETE FROM {s}.memory_keys WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                                ),
                                &[&orphan_lookups],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        orphans_removed = deleted;
                    }

                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(Ok(ReindexReceipt {
                        reindexed,
                        unreadable,
                        orphans,
                        orphans_removed,
                    }))
                })?;

            match outcome {
                Ok(receipt) => return Ok(receipt),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }
}

async fn delete_record_rows(
    tx: &Transaction<'_>,
    s: &str,
    record_lookup: &[u8],
) -> Result<(), StoreError> {
    // Destroy key first, then derived/content rows, all in the same ACID transaction (D82).
    tx.execute(
        &format!("DELETE FROM {s}.memory_keys WHERE record_lookup OPERATOR(pg_catalog.=) $1"),
        &[&record_lookup],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    tx.execute(
        &format!("DELETE FROM {s}.memory_terms WHERE record_lookup OPERATOR(pg_catalog.=) $1"),
        &[&record_lookup],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    tx.execute(
        &format!("DELETE FROM {s}.memory_versions WHERE record_lookup OPERATOR(pg_catalog.=) $1"),
        &[&record_lookup],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    tx.execute(
        &format!("DELETE FROM {s}.memory_records WHERE record_lookup OPERATOR(pg_catalog.=) $1"),
        &[&record_lookup],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Atomically destroy keys, delete rows, insert tombstones + capture erasures + `Erased` changes,
/// and append erasure notices to `memory_erasure_outbox` inside one open transaction.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn commit_erasure_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    live_epochs: &[u64],
    current_epoch: u64,
    keys: &EpochKeyMap,
    targets: &[ResolvedTarget],
    session_forget: bool,
    at: Millis,
    trace_id: Option<&str>,
    actor: Option<&str>,
    tombstone_marker_kind: &str,
    tombstone_kind: &str,
    rev: &mut Rev,
) -> Result<(), StoreError> {
    let (ek_cur, lk_cur) = lookup_epoch(keys, current_epoch)?;
    let mut erased_ids: Vec<String> = Vec::with_capacity(targets.len());

    for target in targets {
        // 1. Record erased capture-key prefixes across all live epochs before removing the row.
        if let Some(cap_key) = target.capture_key.as_deref() {
            let mut prefixes = vec![cap_key.to_owned()];
            if session_forget && let Some(sess_prefix) = capture_session_prefix(cap_key) {
                prefixes.push(sess_prefix);
            }
            for prefix in prefixes {
                let mid = capture_erasure_marker_id(&target.owner, &prefix);
                upsert_marker_across_epochs(
                    tx,
                    s,
                    space_id,
                    keys,
                    live_epochs,
                    current_epoch,
                    &mid,
                    MARKER_CAPTURE_ERASURE,
                    at,
                    trace_id.map(str::to_owned),
                    &MemoryMarkerPayload::CaptureErasure {
                        owner: target.owner.clone(),
                        key_prefix: prefix,
                    },
                )
                .await?;
            }
        }

        // 2. Delete key + terms + versions + record row + erase_target marker.
        delete_record_rows(tx, s, &target.record_lookup).await?;
        delete_erase_target_marker(tx, s, keys, live_epochs, &target.record_id).await?;

        // 3. Upsert tombstone marker across live epochs.
        upsert_marker_across_epochs(
            tx,
            s,
            space_id,
            keys,
            live_epochs,
            current_epoch,
            &target.record_id,
            tombstone_marker_kind,
            at,
            trace_id.map(str::to_owned),
            &MemoryMarkerPayload::Tombstone {
                tombstone_kind: tombstone_kind.to_owned(),
            },
        )
        .await?;

        // 4. Append `Erased` change with the access set the record held.
        *rev += 1;
        let change = seal_memory_change_row(
            space_id,
            current_epoch,
            ek_cur,
            lk_cur,
            *rev,
            MemoryChangeKind::Erased,
            &target.record_id,
            target.latest_version,
            &target.owner,
            trace_id.map(str::to_owned),
            at,
            0,
            &target.access,
            &MemoryChangePayload {
                agent: target.agent_id.clone(),
                principal: actor.map(str::to_owned),
                archived_bytes: None,
            },
        )?;
        insert_sealed_memory_change(tx, s, &change).await?;

        erased_ids.push(target.record_id.clone());
    }

    // 5. Append erased ids to `memory_erasure_outbox` in the same atomic transaction.
    append_outbox_notices(tx, s, space_id, current_epoch, keys, &erased_ids, at).await?;
    Ok(())
}

async fn resolve_forget_targets(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
    req: &Forget,
) -> Result<(Vec<ResolvedTarget>, Vec<String>), StoreError> {
    let owns = |owner: &str| owner == req.owner || req.equivalents.iter().any(|e| e == owner);
    let mut owner_lookups = Vec::new();
    for &ep in live_epochs {
        let (_, lk) = lookup_epoch(keys, ep)?;
        owner_lookups.push(lookup_value(lk, LookupDomain::Owner, req.owner.as_bytes()));
        for eq in &req.equivalents {
            owner_lookups.push(lookup_value(lk, LookupDomain::Owner, eq.as_bytes()));
        }
    }

    match &req.selector {
        ForgetSelector::Ids(ids) => {
            let mut all_id_lookups = Vec::with_capacity(ids.len() * live_epochs.len());
            for id in ids {
                for &ep in live_epochs {
                    let (_, lk) = lookup_epoch(keys, ep)?;
                    all_id_lookups.push(lookup_value(
                        lk,
                        LookupDomain::MemoryRecord,
                        id.as_bytes(),
                    ));
                }
            }
            let rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                         FROM {s}.memory_records r \
                         JOIN {s}.memory_versions v \
                           ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                          AND v.recorded_until IS NULL \
                         WHERE r.record_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND r.owner_lookup OPERATOR(pg_catalog.=) ANY($2)"
                    ),
                    &[&all_id_lookups, &owner_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let lookups: Vec<Vec<u8>> = rows.iter().map(|r| r.get(0)).collect();
            let key_map = load_keys_by_lookup(tx, s, space_id, keys, &lookups).await?;
            let mut by_id = std::collections::HashMap::with_capacity(rows.len());
            for row in &rows {
                let rec_lookup: Vec<u8> = row.get(0);
                let sealed_mirror: Vec<u8> = row.get(21);
                let (rec, ver) = if is_pending_mirror(&sealed_mirror) {
                    let rec = open_pending_record_row(row, 0, space_id, keys)?;
                    let ver = open_pending_version_row(row, RECORD_COL_COUNT, space_id, keys)?;
                    (rec, ver)
                } else if let Some((_, _, rk)) = key_map.get(&rec_lookup) {
                    let rec = open_memory_record_row(row, 0, space_id, keys, rk)?;
                    let ver = open_memory_version_row(row, RECORD_COL_COUNT, space_id, keys, rk)?;
                    (rec, ver)
                } else {
                    return Err(StoreError::Corrupt(
                        "missing record key for non-pending memory record during forget".to_owned(),
                    ));
                };
                let latest_ver = parse_version_i64(ver.mirror.record_version)?;
                if owns(&rec.mirror.owner) {
                    by_id.insert(
                        rec.mirror.record_id.clone(),
                        ResolvedTarget {
                            record_lookup: rec_lookup,
                            record_id: rec.mirror.record_id,
                            owner: rec.mirror.owner,
                            access: rec.mirror.access,
                            capture_key: rec.mirror.capture_key,
                            agent_id: rec.mirror.agent_id,
                            latest_version: latest_ver,
                        },
                    );
                }
            }

            let mut targets = Vec::new();
            let mut not_found = Vec::new();
            let mut seen = BTreeSet::new();
            for id in ids {
                if let Some(t) = by_id.remove(id) {
                    seen.insert(id.clone());
                    targets.push(t);
                } else if !seen.contains(id) {
                    not_found.push(id.clone());
                }
            }
            Ok((targets, not_found))
        }
        ForgetSelector::Before(t) => {
            let v1_cols = VERSION_SELECT_ALIASED.replace("v.", "v1.");
            let rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED}, {v1_cols} \
                         FROM {s}.memory_records r \
                         JOIN {s}.memory_versions v \
                           ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                          AND v.recorded_until IS NULL \
                         JOIN {s}.memory_versions v1 \
                           ON v1.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                          AND v1.record_version OPERATOR(pg_catalog.=) 1 \
                         WHERE r.owner_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND v1.recorded_at OPERATOR(pg_catalog.<) $2"
                    ),
                    &[&owner_lookups, t],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let lookups: Vec<Vec<u8>> = rows.iter().map(|r| r.get(0)).collect();
            let key_map = load_keys_by_lookup(tx, s, space_id, keys, &lookups).await?;
            let mut targets = Vec::new();
            for row in &rows {
                let rec_lookup: Vec<u8> = row.get(0);
                let sealed_mirror: Vec<u8> = row.get(21);
                let (rec, ver, v1) = if is_pending_mirror(&sealed_mirror) {
                    let rec = open_pending_record_row(row, 0, space_id, keys)?;
                    let ver = open_pending_version_row(row, RECORD_COL_COUNT, space_id, keys)?;
                    let v1 = open_pending_version_row(row, RECORD_COL_COUNT + 17, space_id, keys)?;
                    (rec, ver, v1)
                } else if let Some((_, _, rk)) = key_map.get(&rec_lookup) {
                    let rec = open_memory_record_row(row, 0, space_id, keys, rk)?;
                    let ver = open_memory_version_row(row, RECORD_COL_COUNT, space_id, keys, rk)?;
                    let v1 =
                        open_memory_version_row(row, RECORD_COL_COUNT + 17, space_id, keys, rk)?;
                    (rec, ver, v1)
                } else {
                    return Err(StoreError::Corrupt(
                        "missing record key for non-pending memory record during forget".to_owned(),
                    ));
                };
                if !owns(&rec.mirror.owner) {
                    continue;
                }
                if v1.mirror.record_version != 1 || v1.mirror.record_id != rec.mirror.record_id {
                    return Err(StoreError::Corrupt(format!(
                        "memory version 1 mismatch during forget for {}",
                        rec.mirror.record_id
                    )));
                }
                if v1.mirror.recorded_at >= *t {
                    return Err(StoreError::Corrupt(format!(
                        "memory version 1 recorded_at disagrees with verified mirror for {}",
                        rec.mirror.record_id
                    )));
                }
                let latest_ver = parse_version_i64(ver.mirror.record_version)?;
                targets.push(ResolvedTarget {
                    record_lookup: rec_lookup,
                    record_id: rec.mirror.record_id,
                    owner: rec.mirror.owner,
                    access: rec.mirror.access,
                    capture_key: rec.mirror.capture_key,
                    agent_id: rec.mirror.agent_id,
                    latest_version: latest_ver,
                });
            }
            targets.sort_by(|a, b| a.record_id.cmp(&b.record_id));
            Ok((targets, Vec::new()))
        }
        selector @ (ForgetSelector::Session(_) | ForgetSelector::Project(_)) => {
            let rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                         FROM {s}.memory_records r \
                         JOIN {s}.memory_versions v \
                           ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                          AND v.recorded_until IS NULL \
                         WHERE r.owner_lookup OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[&owner_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let lookups: Vec<Vec<u8>> = rows.iter().map(|r| r.get(0)).collect();
            let key_map = load_keys_by_lookup(tx, s, space_id, keys, &lookups).await?;
            let mut targets = Vec::new();
            for row in &rows {
                let rec_lookup: Vec<u8> = row.get(0);
                let sealed_mirror: Vec<u8> = row.get(21);
                let (rec, ver) = if is_pending_mirror(&sealed_mirror) {
                    let rec = open_pending_record_row(row, 0, space_id, keys)?;
                    let ver = open_pending_version_row(row, RECORD_COL_COUNT, space_id, keys)?;
                    (rec, ver)
                } else if let Some((_, _, rk)) = key_map.get(&rec_lookup) {
                    let rec = open_memory_record_row(row, 0, space_id, keys, rk)?;
                    let ver = open_memory_version_row(row, RECORD_COL_COUNT, space_id, keys, rk)?;
                    (rec, ver)
                } else {
                    return Err(StoreError::Corrupt(
                        "missing record key for non-pending memory record during forget".to_owned(),
                    ));
                };
                if !owns(&rec.mirror.owner) {
                    continue;
                }
                let matches_sel = match selector {
                    ForgetSelector::Session(sess) => {
                        rec.mirror.session.as_deref() == Some(sess.as_str())
                    }
                    ForgetSelector::Project(proj) => {
                        rec.mirror.project.as_deref() == Some(proj.as_str())
                    }
                    _ => unreachable!(),
                };
                if matches_sel {
                    let latest_ver = parse_version_i64(ver.mirror.record_version)?;
                    targets.push(ResolvedTarget {
                        record_lookup: rec_lookup,
                        record_id: rec.mirror.record_id,
                        owner: rec.mirror.owner,
                        access: rec.mirror.access,
                        capture_key: rec.mirror.capture_key,
                        agent_id: rec.mirror.agent_id,
                        latest_version: latest_ver,
                    });
                }
            }
            targets.sort_by(|a, b| a.record_id.cmp(&b.record_id));
            Ok((targets, Vec::new()))
        }
    }
}

pub(crate) use super::blind::append_outbox_notices;
