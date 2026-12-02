//! Production binding of pending imported memory rows to caller-supplied per-record keys
//! (phase 6 specification, section 6.2; deferred from step 4e to step 6).
//!
//! When an archive was imported without its keys (leaving epoch-sealed pending rows in
//! `memory_records`/`memory_versions`, with or without pending `memory_keys` rows), an operator
//! can supply the per-record [`DataKey`]s in process to bind them under `head.current_epoch` in
//! one ACID transaction: authenticating every body, version and mirror, wrapping each record key
//! under `head.current_epoch`, and indexing `memory_terms`.

use std::collections::HashMap;

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::archive::{ArchiveHeads, base64url_decode};
use umbel_store::memory::MemoryChangeKind;
use umbel_store::{ContentHash, StoreError};

use crate::archive_keys::DestroyedMemoryKey;
use crate::error::{map_pg_error, map_pool_error};
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, access_lookups, canonical_access_tokens, derive_partition_lookup_key,
    lookup_value, open_memory_part, open_mirror, partition_id_lookup, seal_mirror, unwrap_data_key,
    wrap_data_key,
};
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, sorted_epochs};
use crate::tx::{TxMode, begin_space_write_tx, read_head_raw};

use super::archive_import::{verify_archived_record_mirror, verify_archived_version_mirror};
use super::codec::{
    KEY_SELECT, MARKER_CAPTURE_ERASURE, MARKER_TOMBSTONE_RECOVERED, MemoryChangePayload,
    MemoryMarkerPayload, MemoryVersionExtra, PendingKeyMirror, RECORD_SELECT_ALIASED,
    VERSION_SELECT_ALIASED, capture_erasure_marker_id, delete_erase_target_marker, epoch_to_i64,
    is_pending_mirror, lookup_epoch, merge_version_sealed, mirror_requires_v1_envelope,
    open_pending_mirror, open_pending_record_row, open_pending_version_row, parse_version_i64,
    seal_memory_change_row, seal_memory_record_row, seal_memory_version_row, tokenize_body_columns,
    unwrap_v1_blob_pending, upsert_marker_across_epochs, wrap_v1_blob_keyed,
};
use super::erase::append_outbox_notices;
use super::write::{
    insert_memory_terms_for_columns, insert_sealed_memory_change, update_memory_rev,
    upsert_partition,
};

/// Summary of binding pending imported memory rows to caller-supplied record keys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindMemoryKeysReport {
    /// Pending memory records authenticated, wrapped under `current_epoch`, and indexed.
    pub bound: u64,
    /// Pending memory records erased/purged by D83 destroyed-key markers.
    pub erased: u64,
    /// Pending memory records whose key was neither provided nor marked destroyed.
    pub still_pending: u64,
    /// Space heads committed by the binding transaction.
    pub heads: ArchiveHeads,
    /// Post-bind `archive_digest`, computed inside the binding transaction when rows changed.
    pub archive_digest: Option<ContentHash>,
    /// Post-bind `content_digest`, computed (and verified when `expected_content_digest` is
    /// supplied and no erasures occurred) inside the binding transaction when all pending rows
    /// are resolved.
    pub content_digest: Option<ContentHash>,
}

/// Count pending (unbound) memory records in `ctx` whose `sealed_mirror` uses the pending seal.
pub(crate) fn count_pending_memory_records(ctx: &PgSpaceContext) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    ctx.pool.runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = crate::tx::begin_read_tx(&mut client, &crate::tx::TxAccess::Admin, false).await?;
        let s = schema.as_str();
        let rows = tx
            .query(
                &format!("SELECT sealed_mirror FROM {s}.memory_records"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut count = 0u64;
        for row in rows {
            let sm: Vec<u8> = row.get(0);
            if is_pending_mirror(&sm) {
                count += 1;
            }
        }
        Ok(count)
    })
}

/// Bind pending memory rows in `ctx` whose `record_id` appears in `provided_keys` under
/// `head.current_epoch`, apply any D83 `destroyed_keys` (forget/purge) markers, verify
/// `expected_archive_digest` against the pending rows' stamped archive digest before mutating,
/// and optionally verify `expected_content_digest` before commit — all in one ACID transaction.
///
/// Any authentication or digest failure rolls back the transaction completely.
///
/// # Errors
/// [`StoreError::SealInvalid`], [`StoreError::Conflict`], [`StoreError::Invalid`],
/// [`StoreError::Retired`], [`StoreError::Frozen`], [`StoreError::EpochMissing`],
/// [`StoreError::Busy`], [`StoreError::Corrupt`], [`StoreError::Unavailable`], [`StoreError::Io`].
pub(crate) fn bind_pending_memory_keys_in_space(
    ctx: &PgSpaceContext,
    provided_keys: &HashMap<String, DataKey>,
    destroyed_keys: &HashMap<String, DestroyedMemoryKey>,
    expected_archive_digest: Option<&str>,
    expected_content_digest: Option<&ContentHash>,
) -> Result<BindMemoryKeysReport, StoreError> {
    umbel_store::blocking::check()?;
    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let provided = std::sync::Arc::new(provided_keys.clone());
    let destroyed = std::sync::Arc::new(destroyed_keys.clone());
    let expected_arch_dig = expected_archive_digest.map(str::to_owned);
    let expected_cont_dig = expected_content_digest.cloned();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let provided_c = std::sync::Arc::clone(&provided);
        let destroyed_c = std::sync::Arc::clone(&destroyed);
        let expected_arch_c = expected_arch_dig.clone();
        let expected_cont_c = expected_cont_dig.clone();

        let outcome: Result<BindMemoryKeysReport, Vec<u64>> =
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let (tx, head) = begin_space_write_tx(&mut client, &schema_c, TxMode::Admin).await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }

                let cur_ep = head.current_epoch;
                let (ek_cur, lk_cur) = lookup_epoch(&keys_c, cur_ep)?;
                let cur_ep_i64 = epoch_to_i64(cur_ep)?;
                let s = schema_c.as_str();

                let rec_rows = tx
                    .query(
                        &format!("SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r FOR UPDATE"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                let mut bound = 0u64;
                let mut erased = 0u64;
                let mut still_pending = 0u64;
                let mut next_change_rev = head.memory_rev;
                let mut tombstones: Vec<String> = Vec::new();
                let mut latest_tomb_at: i64 = 0;

                for rec_row in rec_rows {
                    let old_lookup: Vec<u8> = rec_row.get(0);
                    let rec_sm_blob: Vec<u8> = rec_row.get(21);
                    if !is_pending_mirror(&rec_sm_blob) {
                        continue;
                    }

                    let opened = open_pending_record_row(&rec_row, 0, &space_c, &keys_c)?;
                    let rec_epoch = opened.epoch;
                    let mut rec_mirror = opened.mirror;
                    let rec_id = rec_mirror.record_id.clone();

                    if let Some(exp) = expected_arch_c.as_deref() {
                        let row_dig = rec_mirror
                            .meta
                            .as_ref()
                            .and_then(|v| v.get("_pendingArchiveDigest"))
                            .and_then(Value::as_str);
                        if row_dig != Some(exp) {
                            return Err(StoreError::Conflict {
                                current: Some(
                                    "pending memory rows in target space do not match this archive's digest"
                                        .to_owned(),
                                ),
                            });
                        }
                    }

                    if let Some(&dk) = destroyed_c.get(&rec_id) {
                        let max_ver_i64: i64 = tx
                            .query_one(
                                &format!(
                                    "SELECT COALESCE(MAX(record_version), 1) \
                                     FROM {s}.memory_versions \
                                     WHERE record_lookup OPERATOR(pg_catalog.=) $1"
                                ),
                                &[&old_lookup],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .get(0);
                        let max_ver = parse_version_i64(max_ver_i64)?;
                        for tbl in [
                            "memory_terms",
                            "memory_versions",
                            "memory_keys",
                            "memory_records",
                        ] {
                            tx.execute(
                                &format!(
                                    "DELETE FROM {s}.{tbl} \
                                     WHERE record_lookup OPERATOR(pg_catalog.=) $1"
                                ),
                                &[&old_lookup],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        }
                        delete_erase_target_marker(&tx, s, &keys_c, &head.live_epochs, &rec_id)
                            .await?;

                        next_change_rev = next_change_rev.saturating_add(1);
                        let canonical_access = canonical_access_tokens(&rec_mirror.access);
                        let change_kind = if dk.forget {
                            upsert_marker_across_epochs(
                                &tx,
                                s,
                                &space_c,
                                &keys_c,
                                &head.live_epochs,
                                cur_ep,
                                &rec_id,
                                MARKER_TOMBSTONE_RECOVERED,
                                dk.at,
                                None,
                                &MemoryMarkerPayload::Tombstone {
                                    tombstone_kind: "forget-recovered".to_owned(),
                                },
                            )
                            .await?;
                            tombstones.push(rec_id.clone());
                            latest_tomb_at = latest_tomb_at.max(dk.at);
                            if let Some(ck) = &rec_mirror.capture_key {
                                let mid = capture_erasure_marker_id(&rec_mirror.owner, ck);
                                upsert_marker_across_epochs(
                                    &tx,
                                    s,
                                    &space_c,
                                    &keys_c,
                                    &head.live_epochs,
                                    cur_ep,
                                    &mid,
                                    MARKER_CAPTURE_ERASURE,
                                    dk.at,
                                    None,
                                    &MemoryMarkerPayload::CaptureErasure {
                                        owner: rec_mirror.owner.clone(),
                                        key_prefix: ck.clone(),
                                    },
                                )
                                .await?;
                            }
                            MemoryChangeKind::Erased
                        } else {
                            MemoryChangeKind::Purged
                        };
                        let sealed_c = seal_memory_change_row(
                            &space_c,
                            cur_ep,
                            ek_cur,
                            lk_cur,
                            next_change_rev,
                            change_kind,
                            &rec_id,
                            max_ver,
                            &rec_mirror.owner,
                            None,
                            dk.at,
                            0,
                            &canonical_access,
                            &MemoryChangePayload {
                                agent: rec_mirror.agent_id.clone(),
                                principal: None,
                                archived_bytes: None,
                            },
                        )?;
                        insert_sealed_memory_change(&tx, s, &sealed_c).await?;
                        erased += 1;
                        continue;
                    }

                    let Some(rk) = provided_c.get(&rec_id) else {
                        still_pending += 1;
                        continue;
                    };

                    let canonical_access = canonical_access_tokens(&rec_mirror.access);
                    let rec_aad = rec_mirror.aad_version;

                    // Strip pending-only staging fields before authenticating/re-sealing.
                    let archived_rec_sm: Option<Vec<u8>> = rec_mirror
                        .meta
                        .as_mut()
                        .and_then(Value::as_object_mut)
                        .and_then(|m| {
                            m.remove("_pendingArchiveDigest");
                            m.remove("_archivedKeyfileStoreId");
                            m.remove("_archivedRecordMirror")
                        })
                        .and_then(|v| v.as_str().map(str::to_owned))
                        .map(|b64| base64url_decode(&b64))
                        .transpose()?;

                    let (old_ek, _) = lookup_epoch(&keys_c, rec_epoch)?;
                    let (mut effective_rec_mirror, exact_rec_sm, body_plain, stored_body_blob) =
                        if rec_aad == AAD_VERSION_V2 {
                            let arch_sm = archived_rec_sm
                                .ok_or_else(|| StoreError::SealInvalid { id: rec_id.clone() })?;
                            let (opened_m, sha) = open_mirror::<MemoryRecordMirror>(
                                rk,
                                &space_c,
                                "memory_records",
                                AAD_VERSION_V2,
                                &arch_sm,
                            )?;
                            verify_archived_record_mirror(&rec_id, &opened_m, &rec_mirror)?;
                            let plain = open_memory_part(
                                rk,
                                &MemoryAad {
                                    aad_version: AAD_VERSION_V2,
                                    space_id: &space_c,
                                    record_id: &opened_m.record_id,
                                    owner: &opened_m.owner,
                                    part: MemorySealPart::Body,
                                    mirror_sha256: Some(&sha),
                                },
                                &opened.sealed_record,
                            )
                            .map_err(|_| StoreError::SealInvalid { id: rec_id.clone() })?;
                            (opened_m, Some(arch_sm), plain, opened.sealed_record)
                        } else {
                            let rec_req_env = mirror_requires_v1_envelope(rec_mirror.meta.as_ref());
                            let raw_v1 = unwrap_v1_blob_pending(
                                old_ek,
                                &space_c,
                                rec_epoch,
                                "memory_records",
                                &rec_id,
                                0,
                                &opened.sealed_record,
                                rec_req_env,
                            )?;
                            let plain = open_memory_part(
                                rk,
                                &MemoryAad {
                                    aad_version: AAD_VERSION_V1,
                                    space_id: &space_c,
                                    record_id: &rec_id,
                                    owner: &rec_mirror.owner,
                                    part: MemorySealPart::Body,
                                    mirror_sha256: None,
                                },
                                &raw_v1,
                            )
                            .map_err(|_| StoreError::SealInvalid { id: rec_id.clone() })?;
                            let wrapped_v1 = wrap_v1_blob_keyed(
                                rk,
                                &space_c,
                                "memory_records",
                                &rec_id,
                                0,
                                &raw_v1,
                            )?;
                            (rec_mirror, None, plain, wrapped_v1)
                        };

                    let parsed = super::codec::parse_body_plain(&rec_id, &body_plain)?;
                    if rec_aad == AAD_VERSION_V1 {
                        effective_rec_mirror.content_hash =
                            Some(parsed.content_hash.as_str().to_owned());
                        effective_rec_mirror.tags = canonical_access_tokens(&parsed.tags);
                        effective_rec_mirror.stored_bytes =
                            i64::try_from(stored_body_blob.len()).map_err(|_| {
                                StoreError::TooLarge("stored_bytes overflow".to_owned())
                            })?;
                    }
                    let cols = tokenize_body_columns(&parsed.subject, &parsed.tags, &parsed.text);
                    let tok_counts = [
                        i32::try_from(cols[0].len()).unwrap_or(i32::MAX),
                        i32::try_from(cols[1].len()).unwrap_or(i32::MAX),
                        i32::try_from(cols[2].len()).unwrap_or(i32::MAX),
                    ];

                    upsert_partition(
                        &tx,
                        s,
                        &space_c,
                        cur_ep,
                        ek_cur,
                        lk_cur,
                        &canonical_access,
                    )
                    .await?;

                    let new_lookup =
                        lookup_value(lk_cur, LookupDomain::MemoryRecord, rec_id.as_bytes());
                    let new_pid = partition_id_lookup(lk_cur, &canonical_access);
                    let new_access = access_lookups(lk_cur, &canonical_access);
                    let wrapped_key = wrap_data_key(
                        ek_cur,
                        &space_c,
                        cur_ep,
                        "memory_keys",
                        &new_lookup,
                        rk,
                    )?;
                    let key_mirror = MemoryKeyMirror {
                        record_id: rec_id.clone(),
                        access: canonical_access.clone(),
                    };
                    let (key_sm, _) =
                        seal_mirror(rk, &space_c, "memory_keys", AAD_VERSION_V2, &key_mirror)?;

                    // Delete any prior pending key row and insert the bound key row.
                    tx.execute(
                        &format!(
                            "DELETE FROM {s}.memory_keys WHERE record_lookup OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&old_lookup],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.memory_keys \
                             (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
                             VALUES ($1,$2,$3,$4,$5,$6)"
                        ),
                        &[
                            &new_lookup,
                            &new_pid,
                            &cur_ep_i64,
                            &new_access,
                            &wrapped_key,
                            &key_sm,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                    let mut sealed_rec = seal_memory_record_row(
                        &space_c,
                        cur_ep,
                        lk_cur,
                        rk,
                        &effective_rec_mirror,
                        None,
                        Some(stored_body_blob),
                    )?;
                    if let Some(exact_sm) = exact_rec_sm {
                        sealed_rec.sealed_mirror = exact_sm;
                    }
                    tx.execute(
                        &format!(
                            "UPDATE {s}.memory_records \
                             SET record_lookup = $1, partition_id = $2, epoch = $3, owner_lookup = $4, \
                                 project_lookup = $5, agent_id_lookup = $6, agent_lookup = $7, \
                                 session_lookup = $8, capture_key_lookup = $9, content_hash_lookup = $10, \
                                 tags = $11, stored_bytes = $12, access = $13, sealed_record = $14, \
                                 sealed_mirror = $15 \
                             WHERE record_lookup OPERATOR(pg_catalog.=) $16"
                        ),
                        &[
                            &sealed_rec.record_lookup,
                            &sealed_rec.partition_id,
                            &sealed_rec.epoch_i64,
                            &sealed_rec.owner_lookup,
                            &sealed_rec.project_lookup,
                            &sealed_rec.agent_id_lookup,
                            &sealed_rec.agent_lookup,
                            &sealed_rec.session_lookup,
                            &sealed_rec.capture_key_lookup,
                            &sealed_rec.content_hash_lookup,
                            &sealed_rec.tags,
                            &sealed_rec.stored_bytes,
                            &sealed_rec.access,
                            &sealed_rec.sealed_record,
                            &sealed_rec.sealed_mirror,
                            &old_lookup,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                    let ver_rows = tx
                        .query(
                            &format!(
                                "SELECT {VERSION_SELECT_ALIASED} FROM {s}.memory_versions v \
                                 WHERE v.record_lookup OPERATOR(pg_catalog.=) $1 \
                                 ORDER BY v.record_version ASC FOR UPDATE"
                            ),
                            &[&old_lookup],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let new_pk = derive_partition_lookup_key(lk_cur, &canonical_access);
                    for vrow in ver_rows {
                        let opened_v = open_pending_version_row(&vrow, 0, &space_c, &keys_c)?;
                        let ver_epoch = opened_v.epoch;
                        let mut ver_mirror = opened_v.mirror;
                        let ver_num = ver_mirror.record_version;
                        let ver_u32 = parse_version_i64(ver_num)?;
                        let ver_aad = ver_mirror.aad_version;
                        let archived_ver_sm: Option<Vec<u8>> = ver_mirror
                            .meta
                            .as_mut()
                            .and_then(Value::as_object_mut)
                            .and_then(|m| m.remove("_archivedVersionMirror"))
                            .and_then(|v| v.as_str().map(str::to_owned))
                            .map(|b64| base64url_decode(&b64))
                            .transpose()?;
                        ver_mirror.subject_tokens = tok_counts[0];
                        ver_mirror.tags_tokens = tok_counts[1];
                        ver_mirror.text_tokens = tok_counts[2];

                        let (effective_vm, exact_vsm, ver_sha) = if ver_aad == AAD_VERSION_V2 {
                            let arch_vsm = archived_ver_sm
                                .ok_or_else(|| StoreError::SealInvalid { id: rec_id.clone() })?;
                            let (opened_vm, sha) = open_mirror::<MemoryVersionMirror>(
                                rk,
                                &space_c,
                                "memory_versions",
                                AAD_VERSION_V2,
                                &arch_vsm,
                            )?;
                            verify_archived_version_mirror(&rec_id, &opened_vm, &ver_mirror)?;
                            (opened_vm, Some(arch_vsm), Some(sha))
                        } else {
                            (ver_mirror, None, None)
                        };

                        let raw_ver_blob = if effective_vm.aad_version == AAD_VERSION_V1 {
                            let (old_ver_ek, _) = lookup_epoch(&keys_c, ver_epoch)?;
                            let ver_req_env =
                                mirror_requires_v1_envelope(effective_vm.meta.as_ref())
                                    || mirror_requires_v1_envelope(
                                        effective_rec_mirror.meta.as_ref(),
                                    );
                            unwrap_v1_blob_pending(
                                old_ver_ek,
                                &space_c,
                                ver_epoch,
                                "memory_versions",
                                &rec_id,
                                u64::from(ver_u32),
                                &opened_v.sealed_version,
                                ver_req_env,
                            )?
                        } else {
                            opened_v.sealed_version
                        };
                        if effective_vm.aad_version >= AAD_VERSION_V2 && raw_ver_blob.is_empty() {
                            return Err(StoreError::SealInvalid { id: rec_id.clone() });
                        }
                        let ver_plain_opt = if raw_ver_blob.is_empty() {
                            None
                        } else {
                            let plain = open_memory_part(
                                rk,
                                &MemoryAad {
                                    aad_version: effective_vm.aad_version,
                                    space_id: &space_c,
                                    record_id: &rec_id,
                                    owner: &effective_rec_mirror.owner,
                                    part: MemorySealPart::Version(ver_u32),
                                    mirror_sha256: ver_sha.as_ref(),
                                },
                                &raw_ver_blob,
                            )
                            .map_err(|_| StoreError::SealInvalid { id: rec_id.clone() })?;
                            Some(plain)
                        };
                        let effective_ver_extra: MemoryVersionExtra = effective_vm
                            .meta
                            .as_ref()
                            .ok_or_else(|| StoreError::SealInvalid { id: rec_id.clone() })
                            .and_then(|v| {
                                serde_json::from_value(v.clone())
                                    .map_err(|_| StoreError::SealInvalid { id: rec_id.clone() })
                            })?;
                        merge_version_sealed(
                            &rec_id,
                            &effective_ver_extra,
                            &effective_vm,
                            ver_plain_opt.as_deref(),
                        )?;

                        let stored_ver_blob = if effective_vm.aad_version == AAD_VERSION_V1 {
                            wrap_v1_blob_keyed(
                                rk,
                                &space_c,
                                "memory_versions",
                                &rec_id,
                                u64::from(ver_u32),
                                &raw_ver_blob,
                            )?
                        } else {
                            raw_ver_blob
                        };

                        let mut sealed_v = seal_memory_version_row(
                            &space_c,
                            cur_ep,
                            lk_cur,
                            rk,
                            &effective_rec_mirror.owner,
                            &effective_vm,
                            None,
                            Some(stored_ver_blob),
                        )?;
                        if let Some(vsm) = exact_vsm {
                            sealed_v.sealed_mirror = vsm;
                        }
                        tx.execute(
                            &format!(
                                "UPDATE {s}.memory_versions \
                                 SET record_lookup = $1, partition_id = $2, epoch = $3, \
                                     subject_tokens = $4, tags_tokens = $5, text_tokens = $6, \
                                     access = $7, sealed_version = $8, sealed_mirror = $9 \
                                 WHERE record_lookup OPERATOR(pg_catalog.=) $10 \
                                   AND record_version OPERATOR(pg_catalog.=) $11"
                            ),
                            &[
                                &sealed_v.record_lookup,
                                &sealed_v.partition_id,
                                &sealed_v.epoch_i64,
                                &sealed_v.subject_tokens,
                                &sealed_v.tags_tokens,
                                &sealed_v.text_tokens,
                                &sealed_v.access,
                                &sealed_v.sealed_version,
                                &sealed_v.sealed_mirror,
                                &old_lookup,
                                &ver_num,
                            ],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                        insert_memory_terms_for_columns(
                            &tx,
                            s,
                            &sealed_v.record_lookup,
                            ver_num,
                            &sealed_v.partition_id,
                            sealed_v.epoch_i64,
                            &sealed_v.access,
                            &new_pk,
                            &cols,
                        )
                        .await?;
                    }
                    bound += 1;
                }

                if !tombstones.is_empty() {
                    append_outbox_notices(
                        &tx,
                        s,
                        &space_c,
                        cur_ep,
                        &keys_c,
                        &tombstones,
                        latest_tomb_at,
                    )
                    .await?;
                }
                if erased > 0 {
                    update_memory_rev(&tx, s, next_change_rev).await?;
                }

                let head_after = read_head_raw(&tx, &schema_c).await?;
                let heads = ArchiveHeads {
                    documents: head_after.doc_rev,
                    memory: head_after.memory_rev,
                };
                let (actual_arch, actual_cont) = if bound > 0 || erased > 0 {
                    let want_content = still_pending == 0;
                    let (arch_opt, cont_opt) = crate::archive_stream::stream_digests_in_tx(
                        &tx,
                        &schema_c,
                        &space_c,
                        &keys_c,
                        &head_after,
                        true,
                        want_content,
                        None,
                    )
                    .await?;
                    if erased == 0
                        && let (Some(actual), Some(exp)) = (&cont_opt, &expected_cont_c)
                        && actual != exp
                    {
                        return Err(StoreError::invalid(format!(
                            "restored content digest mismatch before commit (expected {}, got {})",
                            exp.as_str(),
                            actual.as_str()
                        )));
                    }
                    (arch_opt, cont_opt)
                } else {
                    (None, None)
                };

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Ok(BindMemoryKeysReport {
                    bound,
                    erased,
                    still_pending,
                    heads,
                    archive_digest: actual_arch,
                    content_digest: actual_cont,
                }))
            })?;

        match outcome {
            Ok(report) => {
                ctx.id_cache.clear();
                return Ok(report);
            }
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

/// Bind pending imported memory rows after keys have been carried into `ctx`'s keyring (e.g.
/// `pg_carry_keys` in conformance tests or `store-restore --keys`), preserving exact wrapped keys
/// and sealed body/version ciphertexts while sealing mirrors under each record's `DataKey` and
/// rebuilding `memory_terms`. Any pending row whose source epoch is still absent/destroyed is
/// re-sealed onto `(new_cur_ep, new_ek, new_lk)` so the target space stays consistent.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn bind_pending_memory_rows(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    old_keys: &EpochKeyMap,
    old_epoch: u64,
    new_cur_ep: u64,
    new_ek: &EpochKey,
    new_lk: &LookupKey,
    keys: &EpochKeyMap,
) -> Result<(), StoreError> {
    let (old_ek, _) = lookup_epoch(old_keys, old_epoch)?;
    let key_rows = tx
        .query(&format!("SELECT {KEY_SELECT} FROM {s}.memory_keys"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    for kr in key_rows {
        let old_lookup: Vec<u8> = kr.get(0);
        let wrapped_key: Vec<u8> = kr.get(4);
        let mirror_blob: Vec<u8> = kr.get(5);
        if !is_pending_mirror(&mirror_blob) {
            continue;
        }

        let (pending_key, _) = open_pending_mirror::<PendingKeyMirror>(
            old_ek,
            space_id,
            old_epoch,
            "memory_keys",
            AAD_VERSION_V2,
            &mirror_blob,
        )?;
        let source_epoch = pending_key.source_epoch;
        let canonical_access = canonical_access_tokens(&pending_key.access);

        let Some((ek_row, lk_row)) = keys.get(&source_epoch) else {
            // Source epoch is still destroyed/unavailable: move the pending key/record/versions
            // onto `(new_cur_ep, new_ek, new_lk)` so rotation and `check()` remain healthy.
            super::archive::reseal_pending_record_unit(
                tx,
                s,
                space_id,
                old_keys,
                new_cur_ep,
                new_ek,
                new_lk,
                &old_lookup,
                Some(&pending_key),
            )
            .await?;
            continue;
        };

        let new_lookup = lookup_value(
            lk_row,
            LookupDomain::MemoryRecord,
            pending_key.record_id.as_bytes(),
        );
        let rk = unwrap_data_key(
            ek_row,
            space_id,
            source_epoch,
            "memory_keys",
            &new_lookup,
            &wrapped_key,
        )
        .map_err(|_| StoreError::SealInvalid {
            id: pending_key.record_id.clone(),
        })?;

        let new_pid = partition_id_lookup(lk_row, &canonical_access);
        let new_access = access_lookups(lk_row, &canonical_access);
        let ep_i64 = epoch_to_i64(source_epoch)?;

        upsert_partition(
            tx,
            s,
            space_id,
            source_epoch,
            ek_row,
            lk_row,
            &canonical_access,
        )
        .await?;

        // Update `memory_keys` preserving exact `wrapped_key` and `source_epoch`.
        let key_mirror = MemoryKeyMirror {
            record_id: pending_key.record_id.clone(),
            access: canonical_access.clone(),
        };
        let (key_sm, _) = seal_mirror(&rk, space_id, "memory_keys", AAD_VERSION_V2, &key_mirror)?;
        tx.execute(
            &format!(
                "UPDATE {s}.memory_keys \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4, sealed_mirror = $5 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $6"
            ),
            &[&new_lookup, &new_pid, &ep_i64, &new_access, &key_sm, &old_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        // Bind `memory_records` row.
        let rec_row_opt = tx
            .query_opt(
                &format!(
                    "SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r \
                     WHERE r.record_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[&old_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let Some(rec_row) = rec_row_opt else {
            continue;
        };
        let rec_aad: i16 = rec_row.get(18);
        let sealed_record: Vec<u8> = rec_row.get(20);
        let rec_sm_blob: Vec<u8> = rec_row.get(21);
        let (mut rec_mirror, _) = open_pending_mirror::<MemoryRecordMirror>(
            old_ek,
            space_id,
            old_epoch,
            "memory_records",
            rec_aad,
            &rec_sm_blob,
        )?;

        // Extract any archived AD v2 `recordMirror` saved inside the pending mirror's meta.
        let archived_rec_sm: Option<Vec<u8>> = rec_mirror
            .meta
            .as_mut()
            .and_then(Value::as_object_mut)
            .and_then(|m| m.remove("_archivedRecordMirror"))
            .and_then(|v| v.as_str().map(str::to_owned))
            .map(|b64| base64url_decode(&b64))
            .transpose()?;

        let (effective_rec_mirror, exact_rec_sm, body_plain, stored_body_blob) =
            if rec_aad == AAD_VERSION_V2 {
                let arch_sm = archived_rec_sm.ok_or_else(|| StoreError::SealInvalid {
                    id: rec_mirror.record_id.clone(),
                })?;
                let (opened_m, sha) = open_mirror::<MemoryRecordMirror>(
                    &rk,
                    space_id,
                    "memory_records",
                    AAD_VERSION_V2,
                    &arch_sm,
                )?;
                super::archive_import::verify_archived_record_mirror(
                    &rec_mirror.record_id,
                    &opened_m,
                    &rec_mirror,
                )?;
                let plain = open_memory_part(
                    &rk,
                    &MemoryAad {
                        aad_version: AAD_VERSION_V2,
                        space_id,
                        record_id: &opened_m.record_id,
                        owner: &opened_m.owner,
                        part: MemorySealPart::Body,
                        mirror_sha256: Some(&sha),
                    },
                    &sealed_record,
                )
                .map_err(|_| StoreError::SealInvalid {
                    id: opened_m.record_id.clone(),
                })?;
                (opened_m, Some(arch_sm), plain, sealed_record)
            } else {
                let rec_req_env = mirror_requires_v1_envelope(rec_mirror.meta.as_ref());
                let raw_v1 = unwrap_v1_blob_pending(
                    old_ek,
                    space_id,
                    old_epoch,
                    "memory_records",
                    &rec_mirror.record_id,
                    0,
                    &sealed_record,
                    rec_req_env,
                )?;
                let plain = open_memory_part(
                    &rk,
                    &MemoryAad {
                        aad_version: AAD_VERSION_V1,
                        space_id,
                        record_id: &rec_mirror.record_id,
                        owner: &rec_mirror.owner,
                        part: MemorySealPart::Body,
                        mirror_sha256: None,
                    },
                    &raw_v1,
                )
                .map_err(|_| StoreError::SealInvalid {
                    id: rec_mirror.record_id.clone(),
                })?;
                let wrapped_v1 = wrap_v1_blob_keyed(
                    &rk,
                    space_id,
                    "memory_records",
                    &rec_mirror.record_id,
                    0,
                    &raw_v1,
                )?;
                (rec_mirror, None, plain, wrapped_v1)
            };
        let mut rec_mirror = effective_rec_mirror;

        let parsed = super::codec::parse_body_plain(&rec_mirror.record_id, &body_plain)?;
        if rec_aad == AAD_VERSION_V1 {
            rec_mirror.content_hash = Some(parsed.content_hash.as_str().to_owned());
            rec_mirror.tags = canonical_access_tokens(&parsed.tags);
            rec_mirror.stored_bytes = i64::try_from(stored_body_blob.len())
                .map_err(|_| StoreError::TooLarge("stored_bytes overflow".to_owned()))?;
        }
        let cols = tokenize_body_columns(&parsed.subject, &parsed.tags, &parsed.text);
        let tok_counts = [
            i32::try_from(cols[0].len()).unwrap_or(i32::MAX),
            i32::try_from(cols[1].len()).unwrap_or(i32::MAX),
            i32::try_from(cols[2].len()).unwrap_or(i32::MAX),
        ];

        let mut sealed_rec = seal_memory_record_row(
            space_id,
            source_epoch,
            lk_row,
            &rk,
            &rec_mirror,
            None,
            Some(stored_body_blob),
        )?;
        if let Some(exact_sm) = exact_rec_sm {
            sealed_rec.sealed_mirror = exact_sm;
        }
        tx.execute(
            &format!(
                "UPDATE {s}.memory_records \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, owner_lookup = $4, \
                     project_lookup = $5, agent_id_lookup = $6, agent_lookup = $7, \
                     session_lookup = $8, capture_key_lookup = $9, content_hash_lookup = $10, \
                     tags = $11, stored_bytes = $12, access = $13, sealed_record = $14, \
                     sealed_mirror = $15 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $16"
            ),
            &[
                &sealed_rec.record_lookup,
                &sealed_rec.partition_id,
                &sealed_rec.epoch_i64,
                &sealed_rec.owner_lookup,
                &sealed_rec.project_lookup,
                &sealed_rec.agent_id_lookup,
                &sealed_rec.agent_lookup,
                &sealed_rec.session_lookup,
                &sealed_rec.capture_key_lookup,
                &sealed_rec.content_hash_lookup,
                &sealed_rec.tags,
                &sealed_rec.stored_bytes,
                &sealed_rec.access,
                &sealed_rec.sealed_record,
                &sealed_rec.sealed_mirror,
                &old_lookup,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        // Bind all `memory_versions` rows for this record in bounded keyset pages and insert `memory_terms`.
        let new_pk = derive_partition_lookup_key(lk_row, &canonical_access);
        let page_limit = i64::try_from(crate::archive_stream::EXPORT_BATCH_SIZE).unwrap_or(64);
        let mut after_ver: i64 = 0;
        loop {
            let ver_rows = tx
                .query(
                    &format!(
                        "SELECT {VERSION_SELECT_ALIASED} FROM {s}.memory_versions v \
                         WHERE v.record_lookup OPERATOR(pg_catalog.=) $1 \
                           AND v.record_version OPERATOR(pg_catalog.>) $2 \
                         ORDER BY v.record_version ASC \
                         LIMIT $3"
                    ),
                    &[&old_lookup, &after_ver, &page_limit],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            if ver_rows.is_empty() {
                break;
            }
            for vrow in ver_rows {
                let ver_num: i64 = vrow.get(1);
                after_ver = ver_num;
                let ver_aad: i16 = vrow.get(13);
                let ver_blob: Vec<u8> = vrow.get(15);
                let ver_sm_blob: Vec<u8> = vrow.get(16);
                let (mut ver_mirror, _) = open_pending_mirror::<MemoryVersionMirror>(
                    old_ek,
                    space_id,
                    old_epoch,
                    "memory_versions",
                    ver_aad,
                    &ver_sm_blob,
                )?;
                let archived_ver_sm: Option<Vec<u8>> = ver_mirror
                    .meta
                    .as_mut()
                    .and_then(Value::as_object_mut)
                    .and_then(|m| m.remove("_archivedVersionMirror"))
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .map(|b64| base64url_decode(&b64))
                    .transpose()?;
                ver_mirror.subject_tokens = tok_counts[0];
                ver_mirror.tags_tokens = tok_counts[1];
                ver_mirror.text_tokens = tok_counts[2];
                let (effective_vm, exact_vsm, ver_sha) = if ver_aad == AAD_VERSION_V2 {
                    let arch_vsm = archived_ver_sm.ok_or_else(|| StoreError::SealInvalid {
                        id: rec_mirror.record_id.clone(),
                    })?;
                    let (opened_vm, sha) = open_mirror::<MemoryVersionMirror>(
                        &rk,
                        space_id,
                        "memory_versions",
                        AAD_VERSION_V2,
                        &arch_vsm,
                    )?;
                    super::archive_import::verify_archived_version_mirror(
                        &rec_mirror.record_id,
                        &opened_vm,
                        &ver_mirror,
                    )?;
                    (opened_vm, Some(arch_vsm), Some(sha))
                } else {
                    (ver_mirror, None, None)
                };

                // Authenticate version ciphertext before committing.
                let ver_u32 = parse_version_i64(ver_num)?;
                let raw_ver_blob = if effective_vm.aad_version == AAD_VERSION_V1 {
                    let ver_req_env = mirror_requires_v1_envelope(effective_vm.meta.as_ref())
                        || mirror_requires_v1_envelope(rec_mirror.meta.as_ref());
                    unwrap_v1_blob_pending(
                        old_ek,
                        space_id,
                        old_epoch,
                        "memory_versions",
                        &effective_vm.record_id,
                        u64::from(ver_u32),
                        &ver_blob,
                        ver_req_env,
                    )?
                } else {
                    ver_blob
                };
                if effective_vm.aad_version >= AAD_VERSION_V2 && raw_ver_blob.is_empty() {
                    return Err(StoreError::SealInvalid {
                        id: rec_mirror.record_id.clone(),
                    });
                }
                let ver_plain_opt = if raw_ver_blob.is_empty() {
                    None
                } else {
                    let plain = open_memory_part(
                        &rk,
                        &MemoryAad {
                            aad_version: effective_vm.aad_version,
                            space_id,
                            record_id: &effective_vm.record_id,
                            owner: &rec_mirror.owner,
                            part: MemorySealPart::Version(ver_u32),
                            mirror_sha256: ver_sha.as_ref(),
                        },
                        &raw_ver_blob,
                    )
                    .map_err(|_| StoreError::SealInvalid {
                        id: rec_mirror.record_id.clone(),
                    })?;
                    Some(plain)
                };
                let effective_ver_extra: MemoryVersionExtra = effective_vm
                    .meta
                    .as_ref()
                    .ok_or_else(|| StoreError::SealInvalid {
                        id: rec_mirror.record_id.clone(),
                    })
                    .and_then(|v| {
                        serde_json::from_value(v.clone()).map_err(|_| StoreError::SealInvalid {
                            id: rec_mirror.record_id.clone(),
                        })
                    })?;
                merge_version_sealed(
                    &effective_vm.record_id,
                    &effective_ver_extra,
                    &effective_vm,
                    ver_plain_opt.as_deref(),
                )?;

                let stored_ver_blob = if effective_vm.aad_version == AAD_VERSION_V1 {
                    wrap_v1_blob_keyed(
                        &rk,
                        space_id,
                        "memory_versions",
                        &effective_vm.record_id,
                        u64::from(ver_u32),
                        &raw_ver_blob,
                    )?
                } else {
                    raw_ver_blob
                };

                let mut sealed_v = seal_memory_version_row(
                    space_id,
                    source_epoch,
                    lk_row,
                    &rk,
                    &rec_mirror.owner,
                    &effective_vm,
                    None,
                    Some(stored_ver_blob),
                )?;
                if let Some(vsm) = exact_vsm {
                    sealed_v.sealed_mirror = vsm;
                }
                tx.execute(
                    &format!(
                        "UPDATE {s}.memory_versions \
                     SET record_lookup = $1, partition_id = $2, epoch = $3, \
                         subject_tokens = $4, tags_tokens = $5, text_tokens = $6, \
                         access = $7, sealed_version = $8, sealed_mirror = $9 \
                     WHERE record_lookup OPERATOR(pg_catalog.=) $10 \
                       AND record_version OPERATOR(pg_catalog.=) $11"
                    ),
                    &[
                        &sealed_v.record_lookup,
                        &sealed_v.partition_id,
                        &sealed_v.epoch_i64,
                        &sealed_v.subject_tokens,
                        &sealed_v.tags_tokens,
                        &sealed_v.text_tokens,
                        &sealed_v.access,
                        &sealed_v.sealed_version,
                        &sealed_v.sealed_mirror,
                        &old_lookup,
                        &ver_num,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

                insert_memory_terms_for_columns(
                    tx,
                    s,
                    &sealed_v.record_lookup,
                    ver_num,
                    &sealed_v.partition_id,
                    sealed_v.epoch_i64,
                    &sealed_v.access,
                    &new_pk,
                    &cols,
                )
                .await?;
            }
        }
    }

    // Re-seal any remaining pending `memory_records` without a `memory_keys` row (Keyfile/None).
    let orphan_recs = tx
        .query(
            &format!(
                "SELECT r.record_lookup, r.sealed_mirror FROM {s}.memory_records r \
                 WHERE NOT EXISTS ( \
                     SELECT 1 FROM {s}.memory_keys k \
                     WHERE k.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                 )"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in orphan_recs {
        let old_lookup: Vec<u8> = row.get(0);
        let rec_sm: Vec<u8> = row.get(1);
        if is_pending_mirror(&rec_sm) {
            super::archive::reseal_pending_record_unit(
                tx,
                s,
                space_id,
                old_keys,
                new_cur_ep,
                new_ek,
                new_lk,
                &old_lookup,
                None,
            )
            .await?;
        }
    }

    Ok(())
}
