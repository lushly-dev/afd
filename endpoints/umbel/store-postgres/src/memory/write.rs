//! PostgreSQL memory store write paths: `write`, `invalidate`, and `confirm` (phase 6
//! specification, section 4.9; phase 3 sections 4.1, 5.2, 8.2, 8.7 and 8.11).

use serde_json::{Value, json};
use tokio_postgres::Transaction;
use umbel_store::memory::{
    EntryReceipt, EntryState, HOUR_MS, Invalidation, InvalidationReason, MemoryBatch,
    MemoryChangeKind, MemoryReceipt, MemoryUsage, MemoryWrite, PURGE_BEFORE_WRITE, Quota,
    QuotaLimit, WriteRefusal, capture_key_under,
};
use umbel_store::{Authority, ContentHash, Millis, Rev, StoreError};

use crate::error::{map_pg_error, map_pool_error};
use crate::mirrors::MemoryRecordMirror;
use crate::seal::{
    AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, canonical_access_tokens,
    derive_partition_lookup_key, lookup_value, partition_id_lookup, partition_lookup_value,
};
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, parse_rev_i64, rev_to_i64, sorted_epochs};
use crate::tx::TxMode;

use super::PgMemoryStore;
use super::codec::{
    CHANGE_SELECT, FullMemoryVersion, MARKER_CAPTURE_ERASURE, MARKER_IDEMPOTENCY, MARKER_SELECT,
    MemoryChangePayload, MemoryMarkerPayload, MemoryRecordExtra, OpenedRecordRow, OpenedVersionRow,
    RECORD_SELECT_ALIASED, StoredObservation, VERSION_SELECT_ALIASED, all_epoch_lookups,
    build_body_plain, canonical_actor_string, encode_memory_flags, epoch_to_i64,
    find_key_for_record, idempotency_marker_id, lookup_epoch, open_full_version, open_marker_row,
    open_memory_change_row, open_memory_record_row, open_memory_version_row, open_record_body,
    parse_version_i64, seal_memory_change_row, seal_memory_key_row, seal_memory_record_row,
    sensitivity_str, tokenize_body_columns, upsert_erase_target_marker,
    upsert_marker_across_epochs,
};

impl PgMemoryStore {
    pub(super) fn do_write(&self, batch: MemoryBatch) -> Result<MemoryReceipt, StoreError> {
        umbel_store::blocking::check()?;
        let (owner, authority, hashes) = batch.check(&self.ctx.space_id)?;

        // Check retired / frozen and run pre-write maintenance outside the write transaction.
        let hint = self.ctx.read_head_hint()?;
        if hint.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        if hint.memory_rev > 0 {
            match self.purge_committed(batch.at, batch.retention, PURGE_BEFORE_WRITE) {
                Ok(_) | Err(StoreError::Busy | StoreError::NotProvisioned) => {}
                Err(other) => return Err(other),
            }
            match self.purge_expired_erase_state(batch.at) {
                Ok(()) | Err(StoreError::Busy | StoreError::NotProvisioned) => {}
                Err(other) => return Err(other),
            }
        }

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
            let batch_c = batch.clone();
            let owner_c = owner.clone();
            let hashes_c = hashes.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<MemoryReceipt, Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let (tx, head) = ctx_c
                        .begin_space_write_tx(&mut client, TxMode::Admin)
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
                    let receipt = apply_batch(
                        &tx,
                        schema_c.as_str(),
                        &space_c,
                        &head,
                        &keys_c,
                        &batch_c,
                        &owner_c,
                        authority,
                        &hashes_c,
                    )
                    .await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(Ok(receipt))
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

#[allow(clippy::too_many_arguments)]
async fn apply_batch(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    head: &crate::tx::HeadRow,
    keys: &EpochKeyMap,
    batch: &MemoryBatch,
    owner: &str,
    authority: Authority,
    hashes: &[ContentHash],
) -> Result<MemoryReceipt, StoreError> {
    // 1. Idempotency replay on (owner, authority, key).
    if let Some(idem_key) = &batch.idempotency {
        let marker_id = idempotency_marker_id(owner, authority.as_str(), idem_key);
        let lookups = all_epoch_lookups(
            keys,
            &head.live_epochs,
            LookupDomain::MemoryRecord,
            marker_id.as_bytes(),
        )?;
        let rows = tx
            .query(
                &format!(
                    "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                     WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1) AND kind OPERATOR(pg_catalog.=) $2"
                ),
                &[&lookups, &MARKER_IDEMPOTENCY],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in rows {
            let (mirror, payload) = open_marker_row(&row, space_id, keys)?;
            if mirror.record_id == marker_id
                && let MemoryMarkerPayload::Idempotency { receipt, .. } = payload
            {
                let mut parsed = receipt_from_json(&receipt)?;
                parsed.replayed = true;
                return Ok(parsed);
            }
        }
    }

    // 2. Capture-key erased prefix refusal.
    if let Some(capture_key) = &batch.capture_key {
        let rows = tx
            .query(
                &format!(
                    "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                     WHERE kind OPERATOR(pg_catalog.=) $1"
                ),
                &[&MARKER_CAPTURE_ERASURE],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for row in rows {
            let (_, payload) = open_marker_row(&row, space_id, keys)?;
            if let MemoryMarkerPayload::CaptureErasure {
                owner: erased_owner,
                key_prefix,
            } = payload
                && erased_owner == owner
                && capture_key_under(&key_prefix, capture_key)
            {
                return Ok(MemoryReceipt {
                    entries: Vec::new(),
                    superseded: Vec::new(),
                    from_rev: None,
                    to_rev: None,
                    replayed: false,
                    refused: Some(WriteRefusal::Erased),
                });
            }
        }
    }

    let first_rev = head.memory_rev + 1;
    let mut rev = head.memory_rev;
    let mut entries = Vec::with_capacity(batch.entries.len());
    let mut superseded = Vec::new();
    let (ek_cur, lk_cur) = lookup_epoch(keys, head.current_epoch)?;

    for (entry, hash) in batch.entries.iter().zip(hashes) {
        if let Some(observed) = observe_entry(
            tx, s, space_id, head, keys, batch, entry, hash, owner, authority, &mut rev,
        )
        .await?
        {
            entries.push(observed);
            continue;
        }
        let created = create_entry(
            tx, s, space_id, head, keys, ek_cur, lk_cur, batch, entry, hash, owner, &mut rev,
        )
        .await?;
        entries.push(created);

        for target in &entry.supersedes {
            supersede_target(
                tx, s, space_id, head, keys, ek_cur, lk_cur, batch.at, entry, target, owner,
                &mut rev,
            )
            .await?;
            superseded.push(target.clone());
        }
    }

    // 3. Check quota over the post-batch state inside the transaction.
    check_quota_in_tx(tx, s, space_id, head, keys, batch, owner, first_rev).await?;

    let taken = rev >= first_rev;
    if taken {
        update_memory_rev(tx, s, rev).await?;
    }

    let receipt = MemoryReceipt {
        entries,
        superseded,
        from_rev: taken.then_some(first_rev),
        to_rev: taken.then_some(rev),
        replayed: false,
        refused: None,
    };

    if let Some(idem_key) = &batch.idempotency {
        let marker_id = idempotency_marker_id(owner, authority.as_str(), idem_key);
        upsert_marker_across_epochs(
            tx,
            s,
            space_id,
            keys,
            &head.live_epochs,
            head.current_epoch,
            &marker_id,
            MARKER_IDEMPOTENCY,
            batch.at,
            None,
            &MemoryMarkerPayload::Idempotency {
                owner: owner.to_owned(),
                authority: authority.as_str().to_owned(),
                key: idem_key.clone(),
                rev: receipt.to_rev.unwrap_or(0),
                receipt: receipt_to_json(&receipt),
            },
        )
        .await?;
    }

    Ok(receipt)
}

#[allow(clippy::too_many_arguments)]
async fn observe_entry(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    head: &crate::tx::HeadRow,
    keys: &EpochKeyMap,
    batch: &MemoryBatch,
    entry: &MemoryWrite,
    hash: &ContentHash,
    owner: &str,
    authority: Authority,
    rev: &mut Rev,
) -> Result<Option<EntryReceipt>, StoreError> {
    let at = batch.at;
    let canonical_access = canonical_access_tokens(entry.access.tokens());
    let class_str = entry.class.as_str();
    let auth_str = authority.as_str();

    // Find the earliest live candidate across all live epochs.
    let mut best: Option<(
        i64,
        Vec<u8>,
        u64,
        DataKey,
        OpenedRecordRow,
        OpenedVersionRow,
    )> = None;

    for &ep in &head.live_epochs {
        let (_, lk) = lookup_epoch(keys, ep)?;
        let pk = derive_partition_lookup_key(lk, &canonical_access);
        let pid = partition_id_lookup(lk, &canonical_access);
        let owner_l = lookup_value(lk, LookupDomain::Owner, owner.as_bytes());
        let hash_l = partition_lookup_value(
            &pk,
            LookupDomain::MemoryContentHash,
            hash.as_str().as_bytes(),
        );
        let ep_i64 = epoch_to_i64(ep)?;

        let rows = if let Some(proj) = entry.scope.project.as_deref() {
            let proj_l =
                partition_lookup_value(&pk, LookupDomain::MemoryScopeProject, proj.as_bytes());
            tx.query(
                &format!(
                    "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                     FROM {s}.memory_records r \
                     JOIN {s}.memory_versions v \
                       ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                      AND v.recorded_until IS NULL \
                     WHERE r.epoch OPERATOR(pg_catalog.=) $1 \
                       AND r.partition_id OPERATOR(pg_catalog.=) $2 \
                       AND r.owner_lookup OPERATOR(pg_catalog.=) $3 \
                       AND r.project_lookup OPERATOR(pg_catalog.=) $4 \
                       AND r.class OPERATOR(pg_catalog.=) $5 \
                       AND r.content_hash_lookup OPERATOR(pg_catalog.=) $6 \
                       AND v.authority OPERATOR(pg_catalog.=) $7 \
                       AND r.expires_at OPERATOR(pg_catalog.>) $8 \
                       AND v.inv_at IS NULL \
                       AND (v.valid_until IS NULL OR v.valid_until OPERATOR(pg_catalog.>) $8) \
                     ORDER BY r.created_rev ASC LIMIT 4"
                ),
                &[
                    &ep_i64, &pid, &owner_l, &proj_l, &class_str, &hash_l, &auth_str, &at,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        } else {
            tx.query(
                &format!(
                    "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                     FROM {s}.memory_records r \
                     JOIN {s}.memory_versions v \
                       ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                      AND v.recorded_until IS NULL \
                     WHERE r.epoch OPERATOR(pg_catalog.=) $1 \
                       AND r.partition_id OPERATOR(pg_catalog.=) $2 \
                       AND r.owner_lookup OPERATOR(pg_catalog.=) $3 \
                       AND r.project_lookup IS NULL \
                       AND r.class OPERATOR(pg_catalog.=) $4 \
                       AND r.content_hash_lookup OPERATOR(pg_catalog.=) $5 \
                       AND v.authority OPERATOR(pg_catalog.=) $6 \
                       AND r.expires_at OPERATOR(pg_catalog.>) $7 \
                       AND v.inv_at IS NULL \
                       AND (v.valid_until IS NULL OR v.valid_until OPERATOR(pg_catalog.>) $7) \
                     ORDER BY r.created_rev ASC LIMIT 4"
                ),
                &[&ep_i64, &pid, &owner_l, &class_str, &hash_l, &auth_str, &at],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
        };

        for row in rows {
            let rec_lookup: Vec<u8> = row.get(0);
            let key_row = tx
                .query_opt(
                    &format!(
                        "SELECT {} FROM {s}.memory_keys WHERE record_lookup OPERATOR(pg_catalog.=) $1",
                        super::codec::KEY_SELECT
                    ),
                    &[&rec_lookup],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let Some(kr) = key_row else {
                continue;
            };
            let (_, _, rk, _) = super::codec::open_memory_key_row(&kr, space_id, keys)?;
            let opened_rec = open_memory_record_row(&row, 0, space_id, keys, &rk)?;
            let opened_ver =
                open_memory_version_row(&row, super::codec::RECORD_COL_COUNT, space_id, keys, &rk)?;
            if opened_rec.mirror.owner == owner
                && opened_rec.mirror.project == entry.scope.project
                && opened_rec.mirror.class == class_str
                && opened_rec.mirror.content_hash.as_deref() == Some(hash.as_str())
                && opened_ver.mirror.authority == auth_str
                && opened_rec.mirror.access == canonical_access
            {
                let created_rev = opened_rec.mirror.created_rev;
                if best.as_ref().is_none_or(|b| created_rev < b.0) {
                    best = Some((created_rev, rec_lookup, ep, rk, opened_rec, opened_ver));
                }
            }
        }
    }

    let Some((_, rec_lookup, rec_epoch, rk, mut rec, ver)) = best else {
        return Ok(None);
    };

    // Append observation and optionally renew expires_at.
    rec.extra.observations.push(StoredObservation {
        session: entry.scope.session.clone(),
        at,
    });
    let mut expires = rec.mirror.expires_at;
    if let Some(renew) = entry.renew {
        let v1_row = tx
            .query_one(
                &format!(
                    "SELECT {VERSION_SELECT_ALIASED} FROM {s}.memory_versions v \
                     WHERE v.record_lookup OPERATOR(pg_catalog.=) $1 \
                       AND v.record_version OPERATOR(pg_catalog.=) 1"
                ),
                &[&rec_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let v1 = open_memory_version_row(&v1_row, 0, space_id, keys, &rk)?;
        let until = at
            .saturating_add(renew.ttl_ms)
            .min(v1.mirror.recorded_at.saturating_add(renew.max_ttl_ms));
        expires = expires.max(until);
    }

    // If this record still sits on an older epoch during rotation, move its entire unit
    // (`memory_keys`, `memory_records`, `memory_versions`, `memory_terms`) onto
    // `head.current_epoch` first so post-switch mutations never write under an old epoch (§4.7).
    let (effective_lookup, effective_epoch) = if rec_epoch != head.current_epoch {
        let key_mirror = crate::mirrors::MemoryKeyMirror {
            record_id: rec.mirror.record_id.clone(),
            access: rec.mirror.access.clone(),
        };
        let (new_lookup, _) = super::rotation::move_live_record_unit_to_epoch(
            tx,
            s,
            space_id,
            keys,
            head.current_epoch,
            &rec_lookup,
            &key_mirror,
            &rk,
        )
        .await?;
        (new_lookup, head.current_epoch)
    } else {
        (rec_lookup, rec_epoch)
    };

    let (_, rec_lk) = lookup_epoch(keys, effective_epoch)?;
    // For AD v2, changing `sealed_mirror` changes `mirror_sha256`, so we re-seal `sealed_record`
    // from its opened body plaintext; for AD v1, `sealed_record` is independent of the mirror.
    let (body_plain_opt, existing_sealed_opt) = if rec.mirror.aad_version == AAD_VERSION_V2 {
        let body = open_record_body(space_id, &rec, &rk)?;
        (
            Some(build_body_plain(
                &body.subject,
                &body.text,
                &body.tags,
                &body.content_hash,
            )),
            None,
        )
    } else {
        (None, Some(rec.sealed_record.clone()))
    };

    rec.mirror.expires_at = expires;
    let extra_val = serde_json::to_value(&rec.extra)
        .map_err(|e| StoreError::Corrupt(format!("record extra json: {e}")))?;
    match (rec.mirror.meta.as_mut(), extra_val) {
        (Some(Value::Object(existing)), Value::Object(updated_extra)) => {
            for (k, v) in updated_extra {
                existing.insert(k, v);
            }
        }
        (_, v) => {
            rec.mirror.meta = Some(v);
        }
    }
    let updated = seal_memory_record_row(
        space_id,
        effective_epoch,
        rec_lk,
        &rk,
        &rec.mirror,
        body_plain_opt.as_deref(),
        existing_sealed_opt,
    )?;

    tx.execute(
        &format!(
            "UPDATE {s}.memory_records \
             SET expires_at = $1, sealed_record = $2, sealed_mirror = $3 \
             WHERE record_lookup OPERATOR(pg_catalog.=) $4"
        ),
        &[
            &updated.expires_at,
            &updated.sealed_record,
            &updated.sealed_mirror,
            &effective_lookup,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let (ek_cur, lk_cur) = lookup_epoch(keys, head.current_epoch)?;
    let version_num = parse_version_i64(ver.mirror.record_version)?;
    *rev += 1;
    let change = seal_memory_change_row(
        space_id,
        head.current_epoch,
        ek_cur,
        lk_cur,
        *rev,
        MemoryChangeKind::Observed,
        &rec.mirror.record_id,
        version_num,
        owner,
        entry.envelope.trace_id.clone(),
        at,
        0,
        &rec.mirror.access,
        &MemoryChangePayload {
            agent: entry.scope.agent_id().map(str::to_owned),
            principal: Some(owner.to_owned()),
            archived_bytes: None,
        },
    )?;
    insert_sealed_memory_change(tx, s, &change).await?;
    if rec_epoch != head.current_epoch {
        upsert_erase_target_marker(
            tx,
            s,
            space_id,
            keys,
            &head.live_epochs,
            head.current_epoch,
            &rec.mirror.record_id,
            &rec.mirror.owner,
            version_num,
            &rec.mirror.access,
            rec.mirror.capture_key.as_deref(),
            rec.mirror.agent_id.as_deref(),
            at,
        )
        .await?;
    }

    Ok(Some(EntryReceipt {
        id: rec.mirror.record_id,
        record_version: version_num,
        state: EntryState::Observed,
        expires_at: expires,
    }))
}

#[allow(clippy::too_many_arguments)]
async fn create_entry(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    head: &crate::tx::HeadRow,
    keys: &EpochKeyMap,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    batch: &MemoryBatch,
    entry: &MemoryWrite,
    hash: &ContentHash,
    owner: &str,
    rev: &mut Rev,
) -> Result<EntryReceipt, StoreError> {
    let lookups = all_epoch_lookups(
        keys,
        &head.live_epochs,
        LookupDomain::MemoryRecord,
        entry.id.as_bytes(),
    )?;
    let used: bool = tx
        .query_one(
            &format!(
                "SELECT EXISTS (SELECT 1 FROM {s}.memory_records WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)) \
                 OR EXISTS (SELECT 1 FROM {s}.memory_changes WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)) \
                 OR EXISTS (SELECT 1 FROM {s}.memory_markers WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1))"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if used {
        return Err(StoreError::invalid(format!(
            "memory write: id {} is already used; there is no update path",
            entry.id
        )));
    }

    let ep = head.current_epoch;
    let canonical_access = canonical_access_tokens(entry.access.tokens());
    let rk = DataKey::generate()?;
    let body_plain = build_body_plain(&entry.subject, &entry.text, &entry.tags, hash);

    // Upsert memory_partitions for (partition_id, current_epoch).
    upsert_partition(tx, s, space_id, ep, ek_cur, lk_cur, &canonical_access).await?;

    // Insert memory_keys row.
    let key_row = seal_memory_key_row(
        space_id,
        ep,
        ek_cur,
        lk_cur,
        &entry.id,
        &canonical_access,
        &rk,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_keys \
             (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
             VALUES ($1, $2, $3, $4, $5, $6)"
        ),
        &[
            &key_row.record_lookup,
            &key_row.partition_id,
            &key_row.epoch_i64,
            &key_row.access,
            &key_row.wrapped_key,
            &key_row.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    // Bucketed ciphertext length (256-byte Content padding + framing) so plain quota accounting
    // never reveals exact plaintext subject/tags/text byte length beyond section 4.12.
    let padded_body_len =
        crate::seal::padded_len(body_plain.len(), crate::seal::PaddingBucket::Content)?
            + 1
            + 24
            + 16;
    let stored_bytes = padded_body_len as u64;
    let stored_bytes_i64 = i64::try_from(stored_bytes)
        .map_err(|_| StoreError::TooLarge("stored_bytes overflow".to_owned()))?;

    *rev += 1;
    let created_rev_i64 = rev_to_i64(*rev)?;
    let extra = MemoryRecordExtra {
        agent: entry.scope.agent.clone(),
        supersedes: entry.supersedes.clone(),
        observations: vec![StoredObservation {
            session: entry.scope.session.clone(),
            at: batch.at,
        }],
    };
    let flags_mask = encode_memory_flags(&entry.flags);
    let rec_mirror = MemoryRecordMirror {
        record_id: entry.id.clone(),
        class: entry.class.as_str().to_owned(),
        owner: owner.to_owned(),
        project: entry.scope.project.clone(),
        agent_id: entry.scope.agent_id().map(str::to_owned),
        agent: canonical_actor_string(entry.scope.agent.as_ref())?,
        session: entry.scope.session.clone(),
        capture_key: batch.capture_key.clone(),
        content_hash: Some(hash.as_str().to_owned()),
        tags: canonical_access_tokens(&entry.tags),
        flags: flags_mask,
        flagged: !entry.flags.is_empty(),
        expires_at: entry.expires_at,
        created_rev: created_rev_i64,
        stored_bytes: stored_bytes_i64,
        sensitivity: sensitivity_str(entry.sensitivity)?,
        aad_version: AAD_VERSION_V2,
        access: canonical_access.clone(),
        meta: Some(
            serde_json::to_value(&extra)
                .map_err(|e| StoreError::Corrupt(format!("record extra json: {e}")))?,
        ),
    };
    let sealed_rec = seal_memory_record_row(
        space_id,
        ep,
        lk_cur,
        &rk,
        &rec_mirror,
        Some(&body_plain),
        None,
    )?;
    insert_sealed_memory_record(tx, s, &sealed_rec).await?;

    // Tokenize body for version token counts and partition-keyed `memory_terms`.
    let cols = tokenize_body_columns(&entry.subject, &entry.tags, &entry.text);
    let subject_tokens = i32::try_from(cols[0].len()).unwrap_or(i32::MAX);
    let tags_tokens = i32::try_from(cols[1].len()).unwrap_or(i32::MAX);
    let text_tokens = i32::try_from(cols[2].len()).unwrap_or(i32::MAX);

    let full_v1 = FullMemoryVersion {
        number: 1,
        valid_from: entry.valid_from,
        valid_until: entry.valid_until,
        recorded_at: batch.at,
        recorded_until: None,
        invalidation: None,
        superseded_by: None,
        envelope: entry.envelope.clone(),
    };
    let sealed_v1 = build_sealed_version(
        space_id,
        ep,
        lk_cur,
        &rk,
        &entry.id,
        owner,
        &canonical_access,
        &full_v1,
        subject_tokens,
        tags_tokens,
        text_tokens,
        AAD_VERSION_V2,
    )?;
    insert_sealed_memory_version(tx, s, &sealed_v1).await?;

    let pk = rec_mirror.partition_key(lk_cur);
    insert_memory_terms_for_columns(
        tx,
        s,
        &sealed_rec.record_lookup,
        1,
        &sealed_rec.partition_id,
        sealed_rec.epoch_i64,
        &sealed_rec.access,
        &pk,
        &cols,
    )
    .await?;

    let change = seal_memory_change_row(
        space_id,
        ep,
        ek_cur,
        lk_cur,
        *rev,
        MemoryChangeKind::Created,
        &entry.id,
        1,
        owner,
        entry.envelope.trace_id.clone(),
        batch.at,
        stored_bytes,
        &canonical_access,
        &MemoryChangePayload {
            agent: entry.scope.agent_id().map(str::to_owned),
            principal: Some(owner.to_owned()),
            archived_bytes: None,
        },
    )?;
    insert_sealed_memory_change(tx, s, &change).await?;
    upsert_erase_target_marker(
        tx,
        s,
        space_id,
        keys,
        &head.live_epochs,
        ep,
        &entry.id,
        owner,
        1,
        &canonical_access,
        batch.capture_key.as_deref(),
        entry.scope.agent_id(),
        batch.at,
    )
    .await?;

    Ok(EntryReceipt {
        id: entry.id.clone(),
        record_version: 1,
        state: EntryState::Created,
        expires_at: entry.expires_at,
    })
}

#[allow(clippy::too_many_arguments)]
async fn supersede_target(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    head: &crate::tx::HeadRow,
    keys: &EpochKeyMap,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    at: Millis,
    entry: &MemoryWrite,
    target_id: &str,
    owner: &str,
    rev: &mut Rev,
) -> Result<(), StoreError> {
    let Some((rec_lookup, _, _, rk)) =
        find_key_for_record(tx, s, space_id, keys, &head.live_epochs, target_id).await?
    else {
        return Err(StoreError::NotFound);
    };
    let row = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                 FROM {s}.memory_records r \
                 JOIN {s}.memory_versions v \
                   ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                  AND v.recorded_until IS NULL \
                 WHERE r.record_lookup OPERATOR(pg_catalog.=) $1"
            ),
            &[&rec_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or(StoreError::NotFound)?;
    let rec = open_memory_record_row(&row, 0, space_id, keys, &rk)?;
    let cur_row =
        open_memory_version_row(&row, super::codec::RECORD_COL_COUNT, space_id, keys, &rk)?;
    let current = open_full_version(space_id, &rec.mirror.owner, &cur_row, &rk)?;

    let recorded = at.max(current.recorded_at);
    let until = entry.valid_from.max(current.valid_from.saturating_add(1));
    let next_num = close_and_insert_version(
        tx,
        s,
        space_id,
        keys,
        head.current_epoch,
        &rec_lookup,
        &rec,
        &rk,
        &cur_row,
        &current,
        recorded,
        entry.envelope.trace_id.clone(),
        |v| {
            v.valid_until = Some(until);
            v.superseded_by = Some(entry.id.clone());
            v.invalidation = Some(Invalidation {
                at: recorded,
                by: owner.to_owned(),
                reason: InvalidationReason::Other,
                note: None,
            });
        },
    )
    .await?;

    *rev += 1;
    let change = seal_memory_change_row(
        space_id,
        head.current_epoch,
        ek_cur,
        lk_cur,
        *rev,
        MemoryChangeKind::Invalidated,
        target_id,
        next_num,
        &rec.mirror.owner,
        entry.envelope.trace_id.clone(),
        recorded,
        0,
        &rec.mirror.access,
        &MemoryChangePayload {
            agent: rec.mirror.agent_id.clone(),
            principal: Some(owner.to_owned()),
            archived_bytes: None,
        },
    )?;
    insert_sealed_memory_change(tx, s, &change).await?;
    upsert_erase_target_marker(
        tx,
        s,
        space_id,
        keys,
        &head.live_epochs,
        head.current_epoch,
        target_id,
        &rec.mirror.owner,
        next_num,
        &rec.mirror.access,
        rec.mirror.capture_key.as_deref(),
        rec.mirror.agent_id.as_deref(),
        recorded,
    )
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn check_quota_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    head: &crate::tx::HeadRow,
    keys: &EpochKeyMap,
    batch: &MemoryBatch,
    owner: &str,
    first_rev: Rev,
) -> Result<(), StoreError> {
    let q: Quota = batch.quota;
    let agent = batch.entries[0].scope.agent_id();
    let since = batch.at - HOUR_MS + 1;
    let (now, oldest_prior) = usage_and_oldest_in_tx(
        tx,
        s,
        space_id,
        &head.live_epochs,
        keys,
        owner,
        agent,
        since,
        Some(first_rev),
    )
    .await?;

    if now.stored_records > q.stored_records {
        return Err(StoreError::QuotaExceeded {
            limit: QuotaLimit::StoredRecords,
            retry_after_ms: None,
        });
    }
    if now.stored_bytes > q.stored_bytes {
        return Err(StoreError::QuotaExceeded {
            limit: QuotaLimit::StoredBytes,
            retry_after_ms: None,
        });
    }
    if now.writes <= q.writes_per_hour && now.bytes <= q.bytes_per_hour {
        return Ok(());
    }
    let retry = oldest_prior.map_or(1, |o| (o + HOUR_MS - batch.at).max(1));
    let retry = Some(u64::try_from(retry).unwrap_or(1));
    if now.writes > q.writes_per_hour {
        Err(StoreError::QuotaExceeded {
            limit: QuotaLimit::WritesPerHour,
            retry_after_ms: retry,
        })
    } else {
        Err(StoreError::QuotaExceeded {
            limit: QuotaLimit::BytesPerHour,
            retry_after_ms: retry,
        })
    }
}

/// Compute `MemoryUsage` (and optionally the oldest `at` among prior writes with `rev < before_rev`)
/// inside an open transaction.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn usage_and_oldest_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
    owner: &str,
    agent: Option<&str>,
    since: Millis,
    before_rev: Option<Rev>,
) -> Result<(MemoryUsage, Option<Millis>), StoreError> {
    let owner_lookups =
        all_epoch_lookups(keys, live_epochs, LookupDomain::Owner, owner.as_bytes())?;
    let row = tx
        .query_one(
            &format!(
                "SELECT COUNT(*), COALESCE(SUM(stored_bytes), 0)::bigint \
                 FROM {s}.memory_records \
                 WHERE owner_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&owner_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let stored_records = parse_rev_i64(row.get(0))?;
    let stored_bytes = parse_rev_i64(row.get(1))?;

    let change_rows = tx
        .query(
            &format!(
                "SELECT {CHANGE_SELECT} FROM {s}.memory_changes \
                 WHERE owner_lookup OPERATOR(pg_catalog.=) ANY($1) \
                   AND at OPERATOR(pg_catalog.>=) $2 \
                   AND kind IN ('created', 'observed')"
            ),
            &[&owner_lookups, &since],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut writes = 0u64;
    let mut written_bytes = 0u64;
    let mut oldest_prior: Option<Millis> = None;

    for ch_row in change_rows {
        let (ch, mirror, payload) = open_memory_change_row(&ch_row, space_id, keys)?;
        if mirror.owner != owner {
            continue;
        }
        if payload.agent.as_deref() != agent {
            continue;
        }
        writes += 1;
        written_bytes = written_bytes.saturating_add(parse_rev_i64(mirror.bytes)?);
        if let Some(limit_rev) = before_rev
            && ch.rev < limit_rev
        {
            oldest_prior = Some(oldest_prior.map_or(ch.at, |prev| prev.min(ch.at)));
        }
    }

    Ok((
        MemoryUsage {
            stored_records,
            stored_bytes,
            writes,
            bytes: written_bytes,
        },
        oldest_prior,
    ))
}

fn receipt_to_json(receipt: &MemoryReceipt) -> String {
    json!({
        "entries": receipt.entries.iter().map(|e| json!({
            "id": e.id,
            "recordVersion": e.record_version,
            "state": match e.state {
                EntryState::Created => "created",
                EntryState::Observed => "observed",
            },
            "expiresAt": e.expires_at,
        })).collect::<Vec<_>>(),
        "superseded": receipt.superseded,
        "fromRev": receipt.from_rev,
        "toRev": receipt.to_rev,
    })
    .to_string()
}

fn receipt_from_json(text: &str) -> Result<MemoryReceipt, StoreError> {
    let corrupt = || StoreError::Corrupt("a stored receipt is unreadable".to_owned());
    let value: Value = serde_json::from_str(text).map_err(|_| corrupt())?;
    let rev = |key: &str| -> Result<Option<Rev>, StoreError> {
        match &value[key] {
            Value::Null => Ok(None),
            v => v.as_u64().map(Some).ok_or_else(corrupt),
        }
    };
    let entries = value["entries"]
        .as_array()
        .ok_or_else(corrupt)?
        .iter()
        .map(|e| {
            Ok(EntryReceipt {
                id: e["id"].as_str().ok_or_else(corrupt)?.to_owned(),
                record_version: e["recordVersion"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .ok_or_else(corrupt)?,
                state: match e["state"].as_str() {
                    Some("created") => EntryState::Created,
                    Some("observed") => EntryState::Observed,
                    _ => return Err(corrupt()),
                },
                expires_at: e["expiresAt"].as_i64().ok_or_else(corrupt)?,
            })
        })
        .collect::<Result<Vec<_>, StoreError>>()?;
    let superseded = value["superseded"]
        .as_array()
        .ok_or_else(corrupt)?
        .iter()
        .map(|s| s.as_str().map(str::to_owned).ok_or_else(corrupt))
        .collect::<Result<Vec<_>, StoreError>>()?;
    Ok(MemoryReceipt {
        entries,
        superseded,
        from_rev: rev("fromRev")?,
        to_rev: rev("toRev")?,
        replayed: false,
        refused: None,
    })
}

pub(crate) use super::mutate::*;
