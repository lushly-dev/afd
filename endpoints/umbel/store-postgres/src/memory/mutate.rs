//! PostgreSQL memory store version mutations (`invalidate`, `confirm`, version closing) and
//! shared SQL insert helpers.

use tokio_postgres::Transaction;
use umbel_store::memory::{
    Confirm, Invalidate, Invalidation, MemoryChangeKind, MemoryVersionMeta,
    content_hash_prefix_matches, format_instant, refuse_derivation,
};
use umbel_store::{Authority, Confirmation, Millis, ReaderFilter, Rev, StoreError};

use crate::error::{map_pg_error, map_pool_error};
use crate::mirrors::{MemoryKeyMirror, MemoryVersionMirror};
use crate::seal::{AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey};
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, rev_to_i64, sorted_epochs};
use crate::tx::TxMode;

use super::codec::{
    FullMemoryVersion, MemoryChangePayload, MemoryVersionExtra, OpenedRecordRow, OpenedVersionRow,
    RECORD_SELECT_ALIASED, SealedMemoryChangeRow, SealedMemoryRecordRow, SealedMemoryVersionRow,
    VERSION_SELECT_ALIASED, all_epoch_lookups, encode_column_terms, lookup_epoch,
    open_full_version, open_memory_record_row, open_memory_version_row, open_record_body,
    parse_class, seal_memory_change_row, seal_memory_version_row, seal_partition_row,
    split_version_envelope, upsert_erase_target_marker,
};
use super::{PgMemoryStore, require_provisioned};

impl PgMemoryStore {
    pub(super) fn do_invalidate(
        &self,
        req: Invalidate,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        umbel_store::blocking::check()?;
        refuse_derivation(reader)?;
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
            let reader_c = reader.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<MemoryVersionMeta, Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let (tx, head) = ctx_c
                        .begin_space_write_tx(&mut client, TxMode::Admin)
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
                    let (rec_lookup, rk, rec, cur_row, current) = load_changeable_record(
                        &tx,
                        s,
                        &space_c,
                        &keys_c,
                        &head.live_epochs,
                        &req_c.id,
                        &reader_c,
                    )
                    .await?;

                    if req_c.expect_version.is_some_and(|v| v != current.number) {
                        return Err(StoreError::Conflict {
                            current: Some(current.number.to_string()),
                        });
                    }
                    if req_c.valid_until <= current.valid_from || req_c.valid_until > req_c.at {
                        return Err(StoreError::invalid(
                            "an invalidation's validUntil must follow validFrom and not pass now",
                        ));
                    }

                    let recorded = req_c.at.max(current.recorded_at);
                    let invalidation = Invalidation {
                        at: recorded,
                        by: req_c.by.clone(),
                        reason: req_c.reason,
                        note: req_c.note.clone(),
                    };
                    let next_num = close_and_insert_version(
                        &tx,
                        s,
                        &space_c,
                        &keys_c,
                        head.current_epoch,
                        &rec_lookup,
                        &rec,
                        &rk,
                        &cur_row,
                        &current,
                        recorded,
                        req_c.trace_id.clone(),
                        |v| {
                            v.valid_until = Some(req_c.valid_until);
                            v.invalidation = Some(invalidation);
                        },
                    )
                    .await?;

                    let mut rev = head.memory_rev;
                    let (ek, lk) = lookup_epoch(&keys_c, head.current_epoch)?;
                    rev += 1;
                    let change = seal_memory_change_row(
                        &space_c,
                        head.current_epoch,
                        ek,
                        lk,
                        rev,
                        MemoryChangeKind::Invalidated,
                        &rec.mirror.record_id,
                        next_num,
                        &rec.mirror.owner,
                        req_c.trace_id.clone(),
                        recorded,
                        0,
                        &rec.mirror.access,
                        &MemoryChangePayload {
                            agent: rec.mirror.agent_id.clone(),
                            principal: Some(req_c.by.clone()),
                            archived_bytes: None,
                        },
                    )?;
                    insert_sealed_memory_change(&tx, s, &change).await?;
                    upsert_erase_target_marker(
                        &tx,
                        s,
                        &space_c,
                        &keys_c,
                        &head.live_epochs,
                        head.current_epoch,
                        &rec.mirror.record_id,
                        &rec.mirror.owner,
                        next_num,
                        &rec.mirror.access,
                        rec.mirror.capture_key.as_deref(),
                        rec.mirror.agent_id.as_deref(),
                        recorded,
                    )
                    .await?;
                    update_memory_rev(&tx, s, rev).await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;

                    Ok(Ok(MemoryVersionMeta {
                        id: rec.mirror.record_id,
                        record_version: next_num,
                        valid_until: Some(req_c.valid_until),
                        recorded_at: recorded,
                        rev,
                    }))
                })?;

            match outcome {
                Ok(meta) => return Ok(meta),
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

    pub(super) fn do_confirm(
        &self,
        req: Confirm,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        umbel_store::blocking::check()?;
        refuse_derivation(reader)?;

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
            let reader_c = reader.clone();

            let ctx_c = self.ctx.clone();
            let outcome: Result<MemoryVersionMeta, Vec<u64>> =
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
                    let (rec_lookup, rk, rec, cur_row, current) = load_changeable_record(
                        &tx,
                        s,
                        &space_c,
                        &keys_c,
                        &head.live_epochs,
                        &req_c.id,
                        &reader_c,
                    )
                    .await?;

                    let prior = current.authority()?;
                    if rec.mirror.owner != req_c.by && !req_c.equivalents.contains(&rec.mirror.owner)
                    {
                        return Err(StoreError::invalid(
                            "memory-confirm: a person confirms only their own records",
                        ));
                    }
                    if rec.mirror.flags != 0
                        || matches!(prior, Authority::Transcript | Authority::Person)
                    {
                        return Err(StoreError::invalid(
                            "memory-confirm: flagged, transcript and person records are not confirmed",
                        ));
                    }
                    let Some(assurance) = req_c.assurance.clone().filter(|a| {
                        a.is_valid(umbel_store::MEMORY_ENVELOPE_VERSION)
                            || (a.level == "declared"
                                && a.is_valid(umbel_store::DECLARED_ASSURANCE_ENVELOPE_VERSION))
                    }) else {
                        return Err(StoreError::invalid(
                            "memory-confirm: the host records how the person was proven (assurance)",
                        ));
                    };
                    let body = open_record_body(&space_c, &rec, &rk)?;
                    if !content_hash_prefix_matches(&body.content_hash, &req_c.content_hash) {
                        return Err(StoreError::Conflict { current: None });
                    }

                    let recorded = req_c.at.max(current.recorded_at);
                    let next_num = close_and_insert_version(
                        &tx,
                        s,
                        &space_c,
                        &keys_c,
                        head.current_epoch,
                        &rec_lookup,
                        &rec,
                        &rk,
                        &cur_row,
                        &current,
                        recorded,
                        req_c.trace_id.clone(),
                        |v| {
                            v.envelope.authority = Some(Authority::Person.as_str().to_owned());
                            v.envelope.version = if assurance.level == "declared" {
                                umbel_store::DECLARED_ASSURANCE_ENVELOPE_VERSION
                            } else {
                                umbel_store::MEMORY_ENVELOPE_VERSION
                            };
                            if v.envelope.delegation_chain.is_none() {
                                v.envelope.delegation_chain = Some(Vec::new());
                            }
                            v.envelope.confirmation = Some(Confirmation {
                                by: req_c.by.clone(),
                                at: format_instant(recorded),
                                prior_authority: prior,
                                assurance: Some(assurance.clone()),
                            });
                        },
                    )
                    .await?;

                    let mut rev = head.memory_rev;
                    let (ek, lk) = lookup_epoch(&keys_c, head.current_epoch)?;
                    rev += 1;
                    let change = seal_memory_change_row(
                        &space_c,
                        head.current_epoch,
                        ek,
                        lk,
                        rev,
                        MemoryChangeKind::Confirmed,
                        &rec.mirror.record_id,
                        next_num,
                        &rec.mirror.owner,
                        req_c.trace_id.clone(),
                        recorded,
                        0,
                        &rec.mirror.access,
                        &MemoryChangePayload {
                            agent: rec.mirror.agent_id.clone(),
                            principal: Some(req_c.by.clone()),
                            archived_bytes: None,
                        },
                    )?;
                    insert_sealed_memory_change(&tx, s, &change).await?;
                    upsert_erase_target_marker(
                        &tx,
                        s,
                        &space_c,
                        &keys_c,
                        &head.live_epochs,
                        head.current_epoch,
                        &rec.mirror.record_id,
                        &rec.mirror.owner,
                        next_num,
                        &rec.mirror.access,
                        rec.mirror.capture_key.as_deref(),
                        rec.mirror.agent_id.as_deref(),
                        recorded,
                    )
                    .await?;
                    update_memory_rev(&tx, s, rev).await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;

                    Ok(Ok(MemoryVersionMeta {
                        id: rec.mirror.record_id,
                        record_version: next_num,
                        valid_until: current.valid_until,
                        recorded_at: recorded,
                        rev,
                    }))
                })?;

            match outcome {
                Ok(meta) => return Ok(meta),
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

/// Close `cur_row` (`recorded_until = recorded`) and insert the next version. When the record
/// still sits on an older epoch during rotation, atomically moves the entire record unit
/// (`memory_keys`, `memory_records`, `memory_versions`, `memory_terms`) to `target_epoch` first
/// so all post-switch writes land on `head.current_epoch` (§4.7).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn close_and_insert_version(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    target_epoch: u64,
    rec_lookup: &[u8],
    rec: &OpenedRecordRow,
    rk: &DataKey,
    cur_row: &OpenedVersionRow,
    current: &FullMemoryVersion,
    recorded: Millis,
    trace: Option<String>,
    edit: impl FnOnce(&mut FullMemoryVersion),
) -> Result<u32, StoreError> {
    let (effective_lookup, effective_epoch) =
        if rec.epoch != target_epoch || cur_row.epoch != target_epoch {
            let key_mirror = MemoryKeyMirror {
                record_id: rec.mirror.record_id.clone(),
                access: rec.mirror.access.clone(),
            };
            let (new_lookup, _) = super::rotation::move_live_record_unit_to_epoch(
                tx,
                s,
                space_id,
                keys,
                target_epoch,
                rec_lookup,
                &key_mirror,
                rk,
            )
            .await?;
            (new_lookup, target_epoch)
        } else {
            (rec_lookup.to_vec(), rec.epoch)
        };
    let (_, ver_lk) = lookup_epoch(keys, effective_epoch)?;

    // Re-seal closed version mirror (and v2 sealed_version if non-empty).
    let (closed_plain, closed_existing) = if cur_row.sealed_version.is_empty() {
        (None, Some(Vec::new()))
    } else if cur_row.mirror.aad_version == AAD_VERSION_V2 {
        let (_, sealed_bytes) = split_version_envelope(
            &current.envelope,
            current
                .invalidation
                .as_ref()
                .and_then(|i| i.note.as_deref()),
        );
        (sealed_bytes, None)
    } else {
        (None, Some(cur_row.sealed_version.clone()))
    };
    let mut closed_mirror = cur_row.mirror.clone();
    closed_mirror.recorded_until = Some(recorded);
    let closed_sealed = seal_memory_version_row(
        space_id,
        effective_epoch,
        ver_lk,
        rk,
        &rec.mirror.owner,
        &closed_mirror,
        closed_plain.as_deref(),
        closed_existing,
    )?;
    tx.execute(
        &format!(
            "UPDATE {s}.memory_versions \
             SET recorded_until = $1, sealed_version = $2, sealed_mirror = $3 \
             WHERE record_lookup OPERATOR(pg_catalog.=) $4 \
               AND record_version OPERATOR(pg_catalog.=) $5"
        ),
        &[
            &closed_sealed.recorded_until,
            &closed_sealed.sealed_version,
            &closed_sealed.sealed_mirror,
            &effective_lookup,
            &closed_sealed.record_version,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let mut next = current.clone();
    next.number += 1;
    next.recorded_at = recorded;
    next.recorded_until = None;
    next.envelope.trace_id = trace;
    next.envelope.observed_at = format_instant(recorded);
    edit(&mut next);
    next.envelope.valid_until = next.valid_until.map(format_instant);

    let sealed_next = build_sealed_version(
        space_id,
        effective_epoch,
        ver_lk,
        rk,
        &rec.mirror.record_id,
        &rec.mirror.owner,
        &rec.mirror.access,
        &next,
        cur_row.mirror.subject_tokens,
        cur_row.mirror.tags_tokens,
        cur_row.mirror.text_tokens,
        rec.mirror.aad_version,
    )?;
    insert_sealed_memory_version(tx, s, &sealed_next).await?;

    // Copy the record's `memory_terms` rows to the new version so recall matching at any
    // historical `as_of` version finds terms by `(record_lookup, record_version)`.
    let next_ver_i64 = i64::from(next.number);
    let cur_ver_i64 = cur_row.mirror.record_version;
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_terms \
             (record_lookup, record_version, column_idx, partition_id, epoch, access, terms, prefixes) \
             SELECT record_lookup, $1, column_idx, partition_id, epoch, access, terms, prefixes \
             FROM {s}.memory_terms \
             WHERE record_lookup OPERATOR(pg_catalog.=) $2 \
               AND record_version OPERATOR(pg_catalog.=) $3"
        ),
        &[&next_ver_i64, &effective_lookup, &cur_ver_i64],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    Ok(next.number)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_sealed_version(
    space_id: &str,
    epoch: u64,
    lk: &LookupKey,
    rk: &DataKey,
    record_id: &str,
    owner: &str,
    canonical_access: &[String],
    v: &FullMemoryVersion,
    subject_tokens: i32,
    tags_tokens: i32,
    text_tokens: i32,
    aad_version: i16,
) -> Result<SealedMemoryVersionRow, StoreError> {
    let (clear_env, sealed_plain) = split_version_envelope(
        &v.envelope,
        v.invalidation.as_ref().and_then(|i| i.note.as_deref()),
    );
    let extra = MemoryVersionExtra {
        envelope: clear_env,
        inv_by: v.invalidation.as_ref().map(|i| i.by.clone()),
        inv_reason: v
            .invalidation
            .as_ref()
            .map(|i| i.reason.as_str().to_owned()),
        superseded_by: v.superseded_by.clone(),
    };
    let authority = v.authority()?;
    let mut meta_val = serde_json::to_value(&extra)
        .map_err(|e| StoreError::Corrupt(format!("version extra json: {e}")))?;
    if aad_version == crate::seal::AAD_VERSION_V1
        && let Some(obj) = meta_val.as_object_mut()
    {
        obj.insert("_v1Envelope".to_owned(), serde_json::Value::Bool(true));
    }
    let mirror = MemoryVersionMirror {
        record_id: record_id.to_owned(),
        record_version: i64::from(v.number),
        valid_from: v.valid_from,
        valid_until: v.valid_until,
        recorded_at: v.recorded_at,
        recorded_until: v.recorded_until,
        authority: authority.as_str().to_owned(),
        inv_at: v.invalidation.as_ref().map(|i| i.at),
        subject_tokens,
        tags_tokens,
        text_tokens,
        aad_version,
        access: canonical_access.to_vec(),
        meta: Some(meta_val),
    };
    seal_memory_version_row(
        space_id,
        epoch,
        lk,
        rk,
        owner,
        &mirror,
        sealed_plain.as_deref(),
        None,
    )
}

async fn load_changeable_record(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    id: &str,
    reader: &ReaderFilter,
) -> Result<
    (
        Vec<u8>,
        DataKey,
        OpenedRecordRow,
        OpenedVersionRow,
        FullMemoryVersion,
    ),
    StoreError,
> {
    let lookups = all_epoch_lookups(keys, live_epochs, LookupDomain::MemoryRecord, id.as_bytes())?;
    let row = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                 FROM {s}.memory_records r \
                 JOIN {s}.memory_versions v \
                   ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                  AND v.recorded_until IS NULL \
                 WHERE r.record_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or(StoreError::NotFound)?;

    let rec_lookup: Vec<u8> = row.get(0);
    let access_col: Vec<Vec<u8>> = row.get(19);
    let rec_epoch = super::codec::parse_epoch_i64(row.get(2))?;
    let (_, rec_lk) = lookup_epoch(keys, rec_epoch)?;
    // Verify reader filter BEFORE opening key so unreadable records always answer `NotFound`.
    if let Some(tokens) = reader.token_list() {
        let reader_l = crate::seal::access_lookups(rec_lk, tokens);
        if !access_col.iter().any(|a| reader_l.contains(a)) {
            return Err(StoreError::NotFound);
        }
    }

    let key_row = tx
        .query_opt(
            &format!(
                "SELECT {} FROM {s}.memory_keys WHERE record_lookup OPERATOR(pg_catalog.=) $1",
                super::codec::KEY_SELECT
            ),
            &[&rec_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::KeyAbsent { id: id.to_owned() })?;
    let (_, _, rk, _) = super::codec::open_memory_key_row(&key_row, space_id, keys)
        .map_err(|_| StoreError::KeyAbsent { id: id.to_owned() })?;

    let rec = open_memory_record_row(&row, 0, space_id, keys, &rk)?;
    if rec.mirror.record_id != id {
        return Err(StoreError::NotFound);
    }
    let access_set = umbel_store::AccessSet::new(rec.mirror.access.clone())?;
    if !reader.admits(&access_set) {
        return Err(StoreError::NotFound);
    }
    let cur_row =
        open_memory_version_row(&row, super::codec::RECORD_COL_COUNT, space_id, keys, &rk)?;
    let current = open_full_version(space_id, &rec.mirror.owner, &cur_row, &rk)?;
    let _ = parse_class(&rec.mirror.class)?;
    Ok((rec_lookup, rk, rec, cur_row, current))
}

// ---------------------------------------------------------------------------
// Shared SQL insert helpers
// ---------------------------------------------------------------------------

pub(crate) async fn upsert_partition(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    canonical_access: &[String],
) -> Result<(), StoreError> {
    let row = seal_partition_row(space_id, epoch, ek, lk, canonical_access)?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_partitions \
             (partition_id, epoch, access, wrapped_key, sealed_access, sealed_mirror) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             ON CONFLICT (partition_id) DO NOTHING"
        ),
        &[
            &row.partition_id,
            &row.epoch_i64,
            &row.access,
            &row.wrapped_key,
            &row.sealed_access,
            &row.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

pub(crate) async fn insert_sealed_memory_record(
    tx: &Transaction<'_>,
    s: &str,
    r: &SealedMemoryRecordRow,
) -> Result<(), StoreError> {
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_records \
             (record_lookup, partition_id, epoch, class, owner_lookup, project_lookup, \
              agent_id_lookup, agent_lookup, session_lookup, capture_key_lookup, \
              content_hash_lookup, tags, flags, flagged, expires_at, created_rev, stored_bytes, \
              sensitivity, aad_version, access, sealed_record, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)"
        ),
        &[
            &r.record_lookup,
            &r.partition_id,
            &r.epoch_i64,
            &r.class,
            &r.owner_lookup,
            &r.project_lookup,
            &r.agent_id_lookup,
            &r.agent_lookup,
            &r.session_lookup,
            &r.capture_key_lookup,
            &r.content_hash_lookup,
            &r.tags,
            &r.flags,
            &r.flagged,
            &r.expires_at,
            &r.created_rev,
            &r.stored_bytes,
            &r.sensitivity,
            &r.aad_version,
            &r.access,
            &r.sealed_record,
            &r.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

pub(crate) async fn insert_sealed_memory_version(
    tx: &Transaction<'_>,
    s: &str,
    v: &SealedMemoryVersionRow,
) -> Result<(), StoreError> {
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_versions \
             (record_lookup, record_version, partition_id, epoch, valid_from, valid_until, \
              recorded_at, recorded_until, authority, inv_at, subject_tokens, tags_tokens, \
              text_tokens, aad_version, access, sealed_version, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)"
        ),
        &[
            &v.record_lookup,
            &v.record_version,
            &v.partition_id,
            &v.epoch_i64,
            &v.valid_from,
            &v.valid_until,
            &v.recorded_at,
            &v.recorded_until,
            &v.authority,
            &v.inv_at,
            &v.subject_tokens,
            &v.tags_tokens,
            &v.text_tokens,
            &v.aad_version,
            &v.access,
            &v.sealed_version,
            &v.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_memory_terms_for_columns(
    tx: &Transaction<'_>,
    s: &str,
    record_lookup: &[u8],
    record_version: i64,
    partition_id: &[u8],
    epoch_i64: i64,
    access: &[Vec<u8>],
    pk: &crate::seal::PartitionLookupKey,
    columns: &[Vec<String>; 3],
) -> Result<(), StoreError> {
    for (idx, col_tokens) in columns.iter().enumerate() {
        let col_idx = i16::try_from(idx).unwrap_or(0);
        let (terms, prefixes) = encode_column_terms(pk, col_tokens)?;
        tx.execute(
            &format!(
                "INSERT INTO {s}.memory_terms \
                 (record_lookup, record_version, column_idx, partition_id, epoch, access, terms, prefixes) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
                 ON CONFLICT (record_lookup, record_version, column_idx) DO UPDATE SET \
                     partition_id = EXCLUDED.partition_id, \
                     epoch = EXCLUDED.epoch, \
                     access = EXCLUDED.access, \
                     terms = EXCLUDED.terms, \
                     prefixes = EXCLUDED.prefixes"
            ),
            &[
                &record_lookup,
                &record_version,
                &col_idx,
                &partition_id,
                &epoch_i64,
                &access,
                &terms,
                &prefixes,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }
    Ok(())
}

pub(crate) async fn insert_sealed_memory_change(
    tx: &Transaction<'_>,
    s: &str,
    c: &SealedMemoryChangeRow,
) -> Result<(), StoreError> {
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_changes \
             (rev, kind, epoch, record_lookup, record_version, owner_lookup, trace_id, at, bytes, \
              access, wrapped_key, sealed_change, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)"
        ),
        &[
            &c.rev,
            &c.kind,
            &c.epoch_i64,
            &c.record_lookup,
            &c.record_version,
            &c.owner_lookup,
            &c.trace_id,
            &c.at,
            &c.bytes,
            &c.access,
            &c.wrapped_key,
            &c.sealed_change,
            &c.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

pub(crate) async fn insert_sealed_marker(
    tx: &Transaction<'_>,
    s: &str,
    m: &super::codec::SealedMarkerRow,
) -> Result<(), StoreError> {
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_markers \
             (record_lookup, kind, epoch, created_at, trace_id, wrapped_key, sealed_marker, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) \
             ON CONFLICT (record_lookup) DO NOTHING"
        ),
        &[
            &m.record_lookup,
            &m.kind,
            &m.epoch_i64,
            &m.created_at,
            &m.trace_id,
            &m.wrapped_key,
            &m.sealed_marker,
            &m.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

pub(crate) async fn update_memory_rev(
    tx: &Transaction<'_>,
    s: &str,
    rev: Rev,
) -> Result<(), StoreError> {
    let rev_i64 = rev_to_i64(rev)?;
    tx.execute(
        &format!("UPDATE {s}.head SET memory_rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
        &[&rev_i64],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}
