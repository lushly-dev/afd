//! Deferred key rebinding and pending-row re-sealing helpers for `umbel-store-postgres`
//! (phase 6 specification, sections 4.9, 6.1 and 6.2; D82, D143).

use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::archive::base64url_decode;

use crate::error::{map_pg_error, map_pool_error};
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, access_lookups, canonical_access_tokens, derive_partition_lookup_key,
    lookup_value, open_memory_part, open_mirror, partition_id_lookup, partition_lookup_value,
    seal_mirror, unwrap_data_key, wrap_data_key,
};
use crate::space::{EpochKeyMap, PgSpaceContext};

use super::archive_copies::RecordCopy;
use super::codec::{
    KEY_SELECT, MemoryVersionExtra, PendingKeyMirror, RECORD_SELECT_ALIASED,
    VERSION_SELECT_ALIASED, epoch_to_i64, is_pending_mirror, is_v1_epoch_envelope, lookup_epoch,
    merge_version_sealed, mirror_requires_v1_envelope, open_memory_key_row, open_memory_record_row,
    open_pending_mirror, open_pending_record_row, open_pending_version_row, parse_version_i64,
    seal_memory_record_row, seal_memory_version_row, seal_pending_mirror, tokenize_body_columns,
    unwrap_v1_blob_keyed, unwrap_v1_blob_pending, wrap_v1_blob_keyed, wrap_v1_blob_pending,
};
use super::write::{insert_memory_terms_for_columns, upsert_partition};

/// Insert an epoch-sealed pending `memory_keys` row at `cur_ep` for an unresolved wrapped key.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_pending_key_row_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    id: &str,
    canonical_access: &[String],
    source_epoch: u64,
    wk: &[u8],
) -> Result<(), StoreError> {
    let rec_lookup_cur = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
    let pid_cur = partition_id_lookup(lk_cur, canonical_access);
    let acc_cur = access_lookups(lk_cur, canonical_access);
    let cur_i64 = epoch_to_i64(cur_ep)?;
    let pending_key = PendingKeyMirror {
        record_id: id.to_owned(),
        access: canonical_access.to_vec(),
        source_epoch,
    };
    let (key_sm, _) = seal_pending_mirror(
        ek_cur,
        space_id,
        cur_ep,
        "memory_keys",
        AAD_VERSION_V2,
        &pending_key,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_keys \
             (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6)"
        ),
        &[&rec_lookup_cur, &pid_cur, &cur_i64, &acc_cur, &wk, &key_sm],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Attach `_archivedKeyfileStoreId` onto an already-staged pending `memory_records` row when a
/// `MemoryKey::Keyfile` arrives after `Memory` in canonical archive order.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn attach_keyfile_store_id_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    id: &str,
    store_id: &str,
) -> Result<(), StoreError> {
    let rec_lookup_cur = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
    let row_opt = tx
        .query_opt(
            &format!(
                "SELECT aad_version, sealed_mirror FROM {s}.memory_records \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $1"
            ),
            &[&rec_lookup_cur],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let Some(row) = row_opt else {
        return Ok(());
    };
    let aad_v: i16 = row.get(0);
    let rec_sm_blob: Vec<u8> = row.get(1);
    let (mut rec_mirror, _) = open_pending_mirror::<MemoryRecordMirror>(
        ek_cur,
        space_id,
        cur_ep,
        "memory_records",
        aad_v,
        &rec_sm_blob,
    )?;
    if let Some(obj_map) = rec_mirror.meta.as_mut().and_then(Value::as_object_mut) {
        obj_map.insert(
            "_archivedKeyfileStoreId".to_owned(),
            Value::String(store_id.to_owned()),
        );
    }
    let (new_sm, _) = seal_pending_mirror(
        ek_cur,
        space_id,
        cur_ep,
        "memory_records",
        aad_v,
        &rec_mirror,
    )?;
    tx.execute(
        &format!(
            "UPDATE {s}.memory_records SET sealed_mirror = $1 \
             WHERE record_lookup OPERATOR(pg_catalog.=) $2"
        ),
        &[&new_sm, &rec_lookup_cur],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Insert an epoch-sealed pending `memory_records` row at `cur_ep`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_pending_memory_record_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    id: &str,
    owner: &str,
    canonical_access: &[String],
    rec_mirror: &MemoryRecordMirror,
    stored_body_blob: &[u8],
) -> Result<(), StoreError> {
    let rec_lookup_cur = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
    let pid_cur = partition_id_lookup(lk_cur, canonical_access);
    let acc_cur = access_lookups(lk_cur, canonical_access);
    let cur_i64 = epoch_to_i64(cur_ep)?;
    let (rec_sm, _) = seal_pending_mirror(
        ek_cur,
        space_id,
        cur_ep,
        "memory_records",
        rec_mirror.aad_version,
        rec_mirror,
    )?;
    let pk_cur = rec_mirror.partition_key(lk_cur);
    let owner_l = lookup_value(lk_cur, LookupDomain::Owner, owner.as_bytes());
    let proj_l = rec_mirror
        .project
        .as_deref()
        .map(|v| partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeProject, v.as_bytes()));
    let aid_l = rec_mirror
        .agent_id
        .as_deref()
        .map(|v| partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeAgentId, v.as_bytes()));
    let ag_l = rec_mirror
        .agent
        .as_deref()
        .map(|v| partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeAgent, v.as_bytes()));
    let sess_l = rec_mirror
        .session
        .as_deref()
        .map(|v| partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeSession, v.as_bytes()));
    let cap_l = rec_mirror.capture_key.as_deref().map(|v| {
        partition_lookup_value(&pk_cur, LookupDomain::MemoryScopeCaptureKey, v.as_bytes())
    });
    let empty_tags: Vec<Vec<u8>> = Vec::new();
    let none_hash: Option<Vec<u8>> = None;
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_records \
             (record_lookup, partition_id, epoch, class, owner_lookup, \
              project_lookup, agent_id_lookup, agent_lookup, session_lookup, \
              capture_key_lookup, content_hash_lookup, tags, flags, flagged, \
              expires_at, created_rev, stored_bytes, sensitivity, aad_version, \
              access, sealed_record, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)"
        ),
        &[
            &rec_lookup_cur,
            &pid_cur,
            &cur_i64,
            &rec_mirror.class,
            &owner_l,
            &proj_l,
            &aid_l,
            &ag_l,
            &sess_l,
            &cap_l,
            &none_hash,
            &empty_tags,
            &rec_mirror.flags,
            &rec_mirror.flagged,
            &rec_mirror.expires_at,
            &rec_mirror.created_rev,
            &rec_mirror.stored_bytes,
            &rec_mirror.sensitivity,
            &rec_mirror.aad_version,
            &acc_cur,
            &stored_body_blob,
            &rec_sm,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Insert an epoch-sealed pending `memory_versions` row at `cur_ep`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_pending_memory_version_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    cur_ep: u64,
    ek_cur: &EpochKey,
    lk_cur: &LookupKey,
    id: &str,
    version: u32,
    canonical_access: &[String],
    ver_mirror: &MemoryVersionMirror,
    ver_blob: Vec<u8>,
) -> Result<(), StoreError> {
    let rec_lookup_cur = lookup_value(lk_cur, LookupDomain::MemoryRecord, id.as_bytes());
    let pid_cur = partition_id_lookup(lk_cur, canonical_access);
    let acc_cur = access_lookups(lk_cur, canonical_access);
    let cur_i64 = epoch_to_i64(cur_ep)?;
    let stored_ver_blob = if ver_mirror.aad_version == AAD_VERSION_V1 {
        wrap_v1_blob_pending(
            ek_cur,
            space_id,
            cur_ep,
            "memory_versions",
            id,
            u64::from(version),
            &ver_blob,
        )?
    } else {
        ver_blob
    };
    let (ver_sm, _) = seal_pending_mirror(
        ek_cur,
        space_id,
        cur_ep,
        "memory_versions",
        ver_mirror.aad_version,
        ver_mirror,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.memory_versions \
             (record_lookup, record_version, partition_id, epoch, valid_from, \
              valid_until, recorded_at, recorded_until, authority, inv_at, \
              subject_tokens, tags_tokens, text_tokens, aad_version, access, \
              sealed_version, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)"
        ),
        &[
            &rec_lookup_cur,
            &ver_mirror.record_version,
            &pid_cur,
            &cur_i64,
            &ver_mirror.valid_from,
            &ver_mirror.valid_until,
            &ver_mirror.recorded_at,
            &ver_mirror.recorded_until,
            &ver_mirror.authority,
            &ver_mirror.inv_at,
            &ver_mirror.subject_tokens,
            &ver_mirror.tags_tokens,
            &ver_mirror.text_tokens,
            &ver_mirror.aad_version,
            &acc_cur,
            &stored_ver_blob,
            &ver_sm,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Re-open a single already-bound live record's `DataKey` and tokenized body columns from `tx`
/// when a non-canonical archive delivers an additional version of that record after another record
/// evicted the importer's O(1) last-record cache.
pub(crate) async fn load_live_record_key_and_cols_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    row_ep: u64,
    id: &str,
) -> Result<(DataKey, [Vec<String>; 3]), StoreError> {
    let (_, lk_row) = lookup_epoch(keys, row_ep)?;
    let rec_lookup = lookup_value(lk_row, LookupDomain::MemoryRecord, id.as_bytes());
    let key_row = tx
        .query_opt(
            &format!(
                "SELECT {KEY_SELECT} FROM {s}.memory_keys \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $1"
            ),
            &[&rec_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::Corrupt(format!("missing live memory_keys row for `{id}`")))?;
    let (_, _, rk, _) = open_memory_key_row(&key_row, space_id, keys)?;

    let rec_row = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r \
                 WHERE r.record_lookup OPERATOR(pg_catalog.=) $1"
            ),
            &[&rec_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| {
            StoreError::Corrupt(format!("missing live memory_records row for `{id}`"))
        })?;
    let opened = open_memory_record_row(&rec_row, 0, space_id, keys, &rk)?;
    let raw_body = if opened.mirror.aad_version == AAD_VERSION_V1 {
        let req_env = mirror_requires_v1_envelope(opened.mirror.meta.as_ref());
        unwrap_v1_blob_keyed(
            &rk,
            space_id,
            "memory_records",
            &opened.mirror.record_id,
            0,
            &opened.sealed_record,
            req_env,
        )?
    } else {
        opened.sealed_record
    };
    let body_plain = open_memory_part(
        &rk,
        &MemoryAad {
            aad_version: opened.mirror.aad_version,
            space_id,
            record_id: &opened.mirror.record_id,
            owner: &opened.mirror.owner,
            part: MemorySealPart::Body,
            mirror_sha256: (opened.mirror.aad_version == AAD_VERSION_V2)
                .then_some(&opened.mirror_sha256),
        },
        &raw_body,
    )
    .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })?;
    let parsed = super::codec::parse_body_plain(id, &body_plain)?;
    let cols = tokenize_body_columns(&parsed.subject, &parsed.tags, &parsed.text);
    Ok((rk, cols))
}

/// Bind one staged/pending memory record (and all of its staged `memory_versions` rows) from
/// `(old_epoch, old_ek, old_lookup)` into live rows under `(target_ep, ek_row, lk_row, rk)`,
/// either inserting a fresh `memory_keys` row (`insert_key = true`, used when a `MemoryKey`
/// arrives during streaming import) or updating an existing pending `memory_keys` row
/// (`insert_key = false`, used by `bind_pending_memory_rows`).
///
/// Strips pending-only staging metadata (`_pendingArchiveDigest`, `_archivedKeyfileStoreId`,
/// `_archivedRecordMirror`, `_archivedVersionMirror`, a later version's [`RecordCopy`]) from bound
/// mirrors. When `preserved_wrapped_key` is `None`, reseals staged AD v1 rows to native AD v2 with
/// bucketed `stored_bytes` while preserving `_archivedStoredBytes` for content-digest stability
/// (D250, #4749); when `Some(_)`, preserves AD v1 via `wrap_v1_blob_keyed` so same-keyring verbatim
/// restores keep their exact `archive_digest`.
///
/// Returns `Ok(Some(tok_counts))` when a `memory_records` row was found and bound, or `Ok(None)`
/// if no `memory_records` row existed for `old_lookup`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn bind_one_staged_memory_record_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    old_epoch: u64,
    old_ek: &EpochKey,
    old_lookup: &[u8],
    record_id: &str,
    canonical_access: &[String],
    target_ep: u64,
    ek_row: &EpochKey,
    lk_row: &LookupKey,
    rk: &DataKey,
    preserved_wrapped_key: Option<&[u8]>,
    insert_key: bool,
) -> Result<Option<[i32; 3]>, StoreError> {
    let new_lookup = lookup_value(lk_row, LookupDomain::MemoryRecord, record_id.as_bytes());
    let new_pid = partition_id_lookup(lk_row, canonical_access);
    let new_access = access_lookups(lk_row, canonical_access);
    let ep_i64 = epoch_to_i64(target_ep)?;

    upsert_partition(tx, s, space_id, target_ep, ek_row, lk_row, canonical_access).await?;

    let key_mirror = MemoryKeyMirror {
        record_id: record_id.to_owned(),
        access: canonical_access.to_vec(),
    };
    let (key_sm, _) = seal_mirror(rk, space_id, "memory_keys", AAD_VERSION_V2, &key_mirror)?;
    if insert_key {
        let wk = match preserved_wrapped_key {
            Some(bytes) => bytes.to_vec(),
            None => wrap_data_key(ek_row, space_id, target_ep, "memory_keys", &new_lookup, rk)?,
        };
        tx.execute(
            &format!(
                "INSERT INTO {s}.memory_keys \
                 (record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror) \
                 VALUES ($1,$2,$3,$4,$5,$6)"
            ),
            &[&new_lookup, &new_pid, &ep_i64, &new_access, &wk, &key_sm],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    } else {
        tx.execute(
            &format!(
                "UPDATE {s}.memory_keys \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4, sealed_mirror = $5 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $6"
            ),
            &[
                &new_lookup,
                &new_pid,
                &ep_i64,
                &new_access,
                &key_sm,
                &old_lookup,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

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
        return Ok(None);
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

    // Strip pending-only staging markers before authenticating/sealing live mirrors.
    let archived_rec_sm: Option<Vec<u8>> = rec_mirror
        .meta
        .as_mut()
        .and_then(Value::as_object_mut)
        .and_then(|m| {
            let _ = m.remove("_pendingArchiveDigest");
            let _ = m.remove("_archivedKeyfileStoreId");
            m.remove("_archivedRecordMirror")
        })
        .and_then(|v| v.as_str().map(str::to_owned))
        .map(|b64| base64url_decode(&b64))
        .transpose()?;

    let rec_had_v1_env = mirror_requires_v1_envelope(rec_mirror.meta.as_ref());
    let reseal_v1_to_v2 = rec_aad == AAD_VERSION_V1 && preserved_wrapped_key.is_none();
    let (mut rec_mirror, exact_rec_sm, body_plain, existing_body_blob) =
        if rec_aad == AAD_VERSION_V2 {
            let arch_sm = archived_rec_sm.ok_or_else(|| StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            })?;
            // The mirror came from the archive: one that does not open is its damage (#4735).
            let (opened_m, sha) = open_mirror::<MemoryRecordMirror>(
                rk,
                space_id,
                "memory_records",
                AAD_VERSION_V2,
                &arch_sm,
            )
            .map_err(|_| StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            })?;
            verify_archived_record_mirror(&rec_mirror.record_id, &opened_m, &rec_mirror)?;
            let plain = zeroize::Zeroizing::new(
                open_memory_part(
                    rk,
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
                })?,
            );
            (opened_m, Some(arch_sm), plain, Some(sealed_record))
        } else {
            let raw_v1 = unwrap_v1_blob_pending(
                old_ek,
                space_id,
                old_epoch,
                "memory_records",
                &rec_mirror.record_id,
                0,
                &sealed_record,
                rec_had_v1_env,
            )?;
            let plain = zeroize::Zeroizing::new(
                open_memory_part(
                    rk,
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
                })?,
            );
            let existing = if reseal_v1_to_v2 {
                None
            } else {
                Some(wrap_v1_blob_keyed(
                    rk,
                    space_id,
                    "memory_records",
                    &rec_mirror.record_id,
                    0,
                    &raw_v1,
                )?)
            };
            (rec_mirror, None, plain, existing)
        };

    let parsed = super::codec::parse_body_plain(&rec_mirror.record_id, &body_plain)?;
    if reseal_v1_to_v2 {
        let padded_body_len =
            crate::seal::padded_len(body_plain.len(), crate::seal::PaddingBucket::Content)?
                + 1
                + 24
                + 16;
        let bucketed_body_len = i64::try_from(padded_body_len)
            .map_err(|_| StoreError::TooLarge("stored_bytes overflow".to_owned()))?;
        let meta = rec_mirror
            .meta
            .get_or_insert_with(|| Value::Object(serde_json::Map::new()));
        if let Some(map) = meta.as_object_mut() {
            map.entry("_archivedStoredBytes".to_owned())
                .or_insert_with(|| Value::from(rec_mirror.stored_bytes));
            map.remove("_v1Envelope");
        }
        rec_mirror.content_hash = Some(parsed.content_hash.as_str().to_owned());
        rec_mirror.tags = canonical_access_tokens(&parsed.tags);
        rec_mirror.stored_bytes = bucketed_body_len;
        rec_mirror.aad_version = AAD_VERSION_V2;
    } else if rec_aad == AAD_VERSION_V1 {
        rec_mirror.content_hash = Some(parsed.content_hash.as_str().to_owned());
        rec_mirror.tags = canonical_access_tokens(&parsed.tags);
        if let Some(ref blob) = existing_body_blob {
            rec_mirror.stored_bytes = i64::try_from(blob.len())
                .map_err(|_| StoreError::TooLarge("stored_bytes overflow".to_owned()))?;
        }
    }
    let cols = tokenize_body_columns(&parsed.subject, &parsed.tags, &parsed.text);
    let tok_counts = [
        i32::try_from(cols[0].len()).unwrap_or(i32::MAX),
        i32::try_from(cols[1].len()).unwrap_or(i32::MAX),
        i32::try_from(cols[2].len()).unwrap_or(i32::MAX),
    ];

    let mut sealed_rec = seal_memory_record_row(
        space_id,
        target_ep,
        lk_row,
        rk,
        &rec_mirror,
        existing_body_blob
            .is_none()
            .then_some(body_plain.as_slice()),
        existing_body_blob,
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
                 tags = $11, stored_bytes = $12, aad_version = $13, access = $14, \
                 sealed_record = $15, sealed_mirror = $16 \
             WHERE record_lookup OPERATOR(pg_catalog.=) $17"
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
            &sealed_rec.aad_version,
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
                 ORDER BY v.record_version ASC"
            ),
            &[&old_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let new_pk = derive_partition_lookup_key(lk_row, canonical_access);
    for vrow in ver_rows {
        let ver_num: i64 = vrow.get(1);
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
        let mut ver_meta = ver_mirror.meta.as_mut().and_then(Value::as_object_mut);
        // This version's own copy of the record's sealed parts, kept when it differs from the
        // stored one, must open too (#5424).
        if let Some(meta) = ver_meta.as_deref_mut()
            && let Some(copy) = RecordCopy::take(ver_aad, meta)?
        {
            copy.authenticate(rk, space_id, &rec_mirror.record_id, &rec_mirror.owner)?;
        }
        let archived_ver_sm: Option<Vec<u8>> = ver_meta
            .and_then(|m| m.remove("_archivedVersionMirror"))
            .and_then(|v| v.as_str().map(str::to_owned))
            .map(|b64| base64url_decode(&b64))
            .transpose()?;
        ver_mirror.subject_tokens = tok_counts[0];
        ver_mirror.tags_tokens = tok_counts[1];
        ver_mirror.text_tokens = tok_counts[2];
        let (mut effective_vm, exact_vsm, ver_sha) = if ver_aad == AAD_VERSION_V2 {
            let arch_vsm = archived_ver_sm.ok_or_else(|| StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            })?;
            let (opened_vm, sha) = open_mirror::<MemoryVersionMirror>(
                rk,
                space_id,
                "memory_versions",
                AAD_VERSION_V2,
                &arch_vsm,
            )
            .map_err(|_| StoreError::SealInvalid {
                id: rec_mirror.record_id.clone(),
            })?;
            verify_archived_version_mirror(&rec_mirror.record_id, &opened_vm, &ver_mirror)?;
            (opened_vm, Some(arch_vsm), Some(sha))
        } else {
            (ver_mirror, None, None)
        };

        let ver_u32 = parse_version_i64(ver_num)?;
        let raw_ver_blob = if effective_vm.aad_version == AAD_VERSION_V1 {
            let ver_req_env =
                mirror_requires_v1_envelope(effective_vm.meta.as_ref()) || rec_had_v1_env;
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
            let plain = zeroize::Zeroizing::new(
                open_memory_part(
                    rk,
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
                })?,
            );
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
        // The copy the store keeps: at aad 2 the sealed mirror's, not the plaintext (#3855).
        umbel_store::archive::check_archived_memory_envelope(
            &effective_ver_extra.envelope,
            &rec_mirror.record_id,
        )?;
        merge_version_sealed(
            &effective_vm.record_id,
            &effective_ver_extra,
            &effective_vm,
            ver_plain_opt.as_deref().map(Vec::as_slice),
        )?;

        let (ver_plain_for_seal, existing_ver_blob) =
            if effective_vm.aad_version == AAD_VERSION_V1 && preserved_wrapped_key.is_none() {
                if let Some(map) = effective_vm.meta.as_mut().and_then(Value::as_object_mut) {
                    map.remove("_v1Envelope");
                }
                effective_vm.aad_version = AAD_VERSION_V2;
                (ver_plain_opt.as_deref().map(Vec::as_slice), None)
            } else if effective_vm.aad_version == AAD_VERSION_V1 {
                let wrapped = wrap_v1_blob_keyed(
                    rk,
                    space_id,
                    "memory_versions",
                    &effective_vm.record_id,
                    u64::from(ver_u32),
                    &raw_ver_blob,
                )?;
                (None, Some(wrapped))
            } else {
                (None, Some(raw_ver_blob))
            };

        let mut sealed_v = seal_memory_version_row(
            space_id,
            target_ep,
            lk_row,
            rk,
            &rec_mirror.owner,
            &effective_vm,
            ver_plain_for_seal,
            existing_ver_blob,
        )?;
        if let Some(vsm) = exact_vsm {
            sealed_v.sealed_mirror = vsm;
        }
        tx.execute(
            &format!(
                "UPDATE {s}.memory_versions \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, \
                     subject_tokens = $4, tags_tokens = $5, text_tokens = $6, \
                     aad_version = $7, access = $8, sealed_version = $9, sealed_mirror = $10 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $11 \
                   AND record_version OPERATOR(pg_catalog.=) $12"
            ),
            &[
                &sealed_v.record_lookup,
                &sealed_v.partition_id,
                &sealed_v.epoch_i64,
                &sealed_v.subject_tokens,
                &sealed_v.tags_tokens,
                &sealed_v.text_tokens,
                &sealed_v.aad_version,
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

    Ok(Some(tok_counts))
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
            reseal_pending_record_unit(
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

        let _ = bind_one_staged_memory_record_in_tx(
            tx,
            s,
            space_id,
            old_epoch,
            old_ek,
            &old_lookup,
            &pending_key.record_id,
            &canonical_access,
            source_epoch,
            ek_row,
            lk_row,
            &rk,
            Some(&wrapped_key),
            false,
        )
        .await?;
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
            reseal_pending_record_unit(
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

/// Re-seal an unreadable pending record unit (optional pending `memory_keys` row + pending
/// `memory_records` row + all pending `memory_versions` rows) from its old epoch in `old_keys` to
/// `new_epoch`, verifying every plain column and preserving wrapped keys and sealed ciphertexts.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn reseal_pending_record_unit(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    old_keys: &EpochKeyMap,
    new_epoch: u64,
    new_ek: &EpochKey,
    new_lk: &LookupKey,
    old_lookup: &[u8],
    pending_key: Option<&PendingKeyMirror>,
) -> Result<u64, StoreError> {
    let mut updated = 0u64;
    let new_ep_i64 = epoch_to_i64(new_epoch)?;

    let rec_row_opt = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r \
                 WHERE r.record_lookup OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&old_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let (record_id, canonical_access, opened_rec_opt) = if let Some(ref rec_row) = rec_row_opt {
        let opened = open_pending_record_row(rec_row, 0, space_id, old_keys)?;
        let canonical = canonical_access_tokens(&opened.mirror.access);
        let id = opened.mirror.record_id.clone();
        (id, canonical, Some(opened))
    } else if let Some(pk_m) = pending_key {
        let canonical = canonical_access_tokens(&pk_m.access);
        (pk_m.record_id.clone(), canonical, None)
    } else {
        return Ok(0);
    };

    upsert_partition(
        tx,
        s,
        space_id,
        new_epoch,
        new_ek,
        new_lk,
        &canonical_access,
    )
    .await?;
    let new_lookup = lookup_value(new_lk, LookupDomain::MemoryRecord, record_id.as_bytes());
    let new_pid = partition_id_lookup(new_lk, &canonical_access);
    let new_access = access_lookups(new_lk, &canonical_access);

    if let Some(pk_m) = pending_key {
        let (new_key_sm, _) = seal_pending_mirror(
            new_ek,
            space_id,
            new_epoch,
            "memory_keys",
            AAD_VERSION_V2,
            pk_m,
        )?;
        tx.execute(
            &format!(
                "UPDATE {s}.memory_keys \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4, sealed_mirror = $5 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $6"
            ),
            &[
                &new_lookup,
                &new_pid,
                &new_ep_i64,
                &new_access,
                &new_key_sm,
                &old_lookup,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        updated += 1;
    }

    if let Some(opened_rec) = opened_rec_opt {
        let rec_mirror = opened_rec.mirror;
        let rec_aad = rec_mirror.aad_version;
        let rec_req_env = mirror_requires_v1_envelope(rec_mirror.meta.as_ref());
        let new_sealed_record = if rec_aad == AAD_VERSION_V1
            && (rec_req_env || is_v1_epoch_envelope(&opened_rec.sealed_record))
        {
            let (old_rec_ek, _) = lookup_epoch(old_keys, opened_rec.epoch)?;
            let raw = unwrap_v1_blob_pending(
                old_rec_ek,
                space_id,
                opened_rec.epoch,
                "memory_records",
                &rec_mirror.record_id,
                0,
                &opened_rec.sealed_record,
                rec_req_env,
            )?;
            wrap_v1_blob_pending(
                new_ek,
                space_id,
                new_epoch,
                "memory_records",
                &rec_mirror.record_id,
                0,
                &raw,
            )?
        } else {
            opened_rec.sealed_record
        };
        let new_pk = derive_partition_lookup_key(new_lk, &canonical_access);
        let new_owner = lookup_value(new_lk, LookupDomain::Owner, rec_mirror.owner.as_bytes());
        let new_proj = rec_mirror.project.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeProject, v.as_bytes())
        });
        let new_aid = rec_mirror.agent_id.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeAgentId, v.as_bytes())
        });
        let new_ag = rec_mirror
            .agent
            .as_deref()
            .map(|v| partition_lookup_value(&new_pk, LookupDomain::MemoryScopeAgent, v.as_bytes()));
        let new_sess = rec_mirror.session.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeSession, v.as_bytes())
        });
        let new_cap = rec_mirror.capture_key.as_deref().map(|v| {
            partition_lookup_value(&new_pk, LookupDomain::MemoryScopeCaptureKey, v.as_bytes())
        });
        let (new_rec_sm, _) = seal_pending_mirror(
            new_ek,
            space_id,
            new_epoch,
            "memory_records",
            rec_aad,
            &rec_mirror,
        )?;
        tx.execute(
            &format!(
                "UPDATE {s}.memory_records \
                 SET record_lookup = $1, partition_id = $2, epoch = $3, owner_lookup = $4, \
                     project_lookup = $5, agent_id_lookup = $6, agent_lookup = $7, \
                     session_lookup = $8, capture_key_lookup = $9, access = $10, \
                     sealed_record = $11, sealed_mirror = $12 \
                 WHERE record_lookup OPERATOR(pg_catalog.=) $13"
            ),
            &[
                &new_lookup,
                &new_pid,
                &new_ep_i64,
                &new_owner,
                &new_proj,
                &new_aid,
                &new_ag,
                &new_sess,
                &new_cap,
                &new_access,
                &new_sealed_record,
                &new_rec_sm,
                &old_lookup,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        updated += 1;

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
        for vrow in ver_rows {
            let opened_v = open_pending_version_row(&vrow, 0, space_id, old_keys)?;
            let ver_num = opened_v.mirror.record_version;
            let ver_u32 = parse_version_i64(ver_num)?;
            let ver_aad = opened_v.mirror.aad_version;
            let ver_req_env =
                mirror_requires_v1_envelope(opened_v.mirror.meta.as_ref()) || rec_req_env;
            let new_sealed_ver = if ver_aad == AAD_VERSION_V1
                && (ver_req_env || is_v1_epoch_envelope(&opened_v.sealed_version))
            {
                let (old_ver_ek, _) = lookup_epoch(old_keys, opened_v.epoch)?;
                let raw = unwrap_v1_blob_pending(
                    old_ver_ek,
                    space_id,
                    opened_v.epoch,
                    "memory_versions",
                    &opened_v.mirror.record_id,
                    u64::from(ver_u32),
                    &opened_v.sealed_version,
                    ver_req_env,
                )?;
                wrap_v1_blob_pending(
                    new_ek,
                    space_id,
                    new_epoch,
                    "memory_versions",
                    &opened_v.mirror.record_id,
                    u64::from(ver_u32),
                    &raw,
                )?
            } else {
                opened_v.sealed_version
            };
            let (new_ver_sm, _) = seal_pending_mirror(
                new_ek,
                space_id,
                new_epoch,
                "memory_versions",
                ver_aad,
                &opened_v.mirror,
            )?;
            tx.execute(
                &format!(
                    "UPDATE {s}.memory_versions \
                     SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4, \
                         sealed_version = $5, sealed_mirror = $6 \
                     WHERE record_lookup OPERATOR(pg_catalog.=) $7 \
                       AND record_version OPERATOR(pg_catalog.=) $8"
                ),
                &[
                    &new_lookup,
                    &new_pid,
                    &new_ep_i64,
                    &new_access,
                    &new_sealed_ver,
                    &new_ver_sm,
                    &old_lookup,
                    &ver_num,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            updated += 1;
        }
    }

    Ok(updated)
}

pub(crate) use super::check::check_memory_in_tx;

/// Check an archived record's opened mirror against the one its metadata implies.
pub(crate) fn verify_archived_record_mirror(
    id: &str,
    opened: &MemoryRecordMirror,
    expected: &MemoryRecordMirror,
) -> Result<(), StoreError> {
    let opened_stored_bytes = opened
        .meta
        .as_ref()
        .and_then(|v| v.get("_archivedStoredBytes"))
        .and_then(Value::as_i64)
        .unwrap_or(opened.stored_bytes);
    let matches = opened.record_id == expected.record_id
        && opened.class == expected.class
        && opened.owner == expected.owner
        && opened.project == expected.project
        && opened.agent_id == expected.agent_id
        && opened.agent == expected.agent
        && opened.session == expected.session
        && opened.capture_key == expected.capture_key
        && opened.flags == expected.flags
        && opened.flagged == expected.flagged
        && opened.expires_at == expected.expires_at
        && opened.created_rev == expected.created_rev
        && opened_stored_bytes == expected.stored_bytes
        && opened.sensitivity == expected.sensitivity
        && opened.aad_version == expected.aad_version
        && opened.access == expected.access;
    if !matches {
        return Err(StoreError::SealInvalid { id: id.to_owned() });
    }
    Ok(())
}

/// Check an archived version's opened mirror against the one its metadata implies.
pub(crate) fn verify_archived_version_mirror(
    id: &str,
    opened: &MemoryVersionMirror,
    expected: &MemoryVersionMirror,
) -> Result<(), StoreError> {
    let matches = opened.record_id == expected.record_id
        && opened.record_version == expected.record_version
        && opened.valid_from == expected.valid_from
        && opened.valid_until == expected.valid_until
        && opened.recorded_at == expected.recorded_at
        && opened.recorded_until == expected.recorded_until
        && opened.authority == expected.authority
        && opened.inv_at == expected.inv_at
        && opened.subject_tokens == expected.subject_tokens
        && opened.tags_tokens == expected.tags_tokens
        && opened.text_tokens == expected.text_tokens
        && opened.aad_version == expected.aad_version
        && opened.access == expected.access;
    if !matches {
        return Err(StoreError::SealInvalid { id: id.to_owned() });
    }
    Ok(())
}

/// Count pending (unbound) memory records in `ctx` whose `sealed_mirror` uses the pending seal.
pub(crate) fn count_pending_memory_records(ctx: &PgSpaceContext) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let ctx_c = ctx.clone();
    ctx.pool.runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = crate::tx::begin_read_tx(&mut client, &crate::tx::TxAccess::Admin, false).await?;
        let _head = ctx_c.check_readable_head_auth(&tx).await?;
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
