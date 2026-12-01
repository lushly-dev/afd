//! Space archive export/import, `content_digest` plaintext hashing, deferred key rebinding, and
//! `StoreAdmin::{show, check}` memory integrity helpers for `umbel-store-postgres` (phase 6
//! specification, sections 4.9, 6.1 and 6.2; D82, D143).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Value, json};
use tokio_postgres::Transaction;
#[cfg(feature = "testkit")]
use umbel_store::archive::base64url_decode;
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_encode};
use umbel_store::memory::{MemoryFlag, format_instant};
use umbel_store::{ContentHash, StoreError, canonical_json};

use crate::error::map_pg_error;
#[cfg(feature = "testkit")]
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror, MemoryVersionMirror};
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, access_lookups, canonical_access_tokens, derive_partition_lookup_key,
    lookup_value, open_memory_part, partition_id_lookup, partition_lookup_value,
};
#[cfg(feature = "testkit")]
use crate::seal::{open_mirror, seal_mirror, unwrap_data_key};
use crate::space::{EpochKeyMap, parse_rev_i64};

use super::codec::{
    CHANGE_SELECT, KEY_SELECT, MARKER_SELECT, MemoryMarkerPayload, OpenedKeyRow, PendingKeyMirror,
    RECORD_COL_COUNT, RECORD_SELECT_ALIASED, VERSION_SELECT_ALIASED, decode_memory_flags,
    epoch_to_i64, is_v1_epoch_envelope, lookup_epoch, mirror_requires_v1_envelope, open_marker_row,
    open_memory_change_row, open_memory_record_row, open_memory_version_row,
    open_pending_record_row, open_pending_version_row, open_version_payload_bytes,
    parse_version_i64, seal_pending_mirror, try_open_memory_key_row, unwrap_v1_blob_keyed,
    unwrap_v1_blob_pending, wrap_v1_blob_pending,
};
#[cfg(feature = "testkit")]
use super::codec::{
    MemoryVersionExtra, is_pending_mirror, merge_version_sealed, open_pending_mirror,
    seal_memory_record_row, seal_memory_version_row, tokenize_body_columns, wrap_v1_blob_keyed,
};
#[cfg(feature = "testkit")]
use super::write::insert_memory_terms_for_columns;
use super::write::upsert_partition;

/// Result of capturing memory state inside one `REPEATABLE READ READ ONLY` snapshot transaction.
pub(crate) struct CapturedMemoryArchive {
    pub(crate) items: Vec<ArchiveItem>,
    pub(crate) plaintext_hashes: HashMap<(String, u32), ContentHash>,
}

/// Capture all memory archive items (`Memory`, `MemoryKey`, `MemoryChange`, `MemoryErasure`,
/// `MemoryReceipt`) and plaintext content hashes for `content_digest` inside an open snapshot tx.
pub(crate) async fn capture_memory_snapshot(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<CapturedMemoryArchive, StoreError> {
    let key_rows = tx
        .query(&format!("SELECT {KEY_SELECT} FROM {s}.memory_keys"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    let rec_ver_rows = tx
        .query(
            &format!(
                "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                 FROM {s}.memory_records r \
                 JOIN {s}.memory_versions v \
                   ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let change_rows = tx
        .query(
            &format!("SELECT {CHANGE_SELECT} FROM {s}.memory_changes ORDER BY rev ASC"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let marker_rows = tx
        .query(
            &format!("SELECT {MARKER_SELECT} FROM {s}.memory_markers"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    // Map record_lookup -> (record_id, epoch, Option<DataKey>, wrapped_key).
    type KeyInfoEntry = (String, u64, Option<DataKey>, Vec<u8>);
    let mut key_info: HashMap<Vec<u8>, KeyInfoEntry> = HashMap::with_capacity(key_rows.len());
    let mut mem_key_items: Vec<(String, ArchiveItem)> = Vec::with_capacity(key_rows.len());

    for kr in &key_rows {
        let lookup: Vec<u8> = kr.get(0);
        match try_open_memory_key_row(kr, space_id, keys)? {
            OpenedKeyRow::Live {
                mirror,
                epoch,
                rk,
                wrapped_key,
            } => {
                let id = mirror.record_id.clone();
                mem_key_items.push((
                    id.clone(),
                    ArchiveItem::MemoryKey {
                        id: id.clone(),
                        key: ArchiveMemoryKey::Wrapped {
                            epoch,
                            wrapped: base64url_encode(&wrapped_key),
                        },
                    },
                ));
                key_info.insert(lookup, (id, epoch, Some(rk), wrapped_key));
            }
            OpenedKeyRow::Pending {
                mirror,
                wrapped_key,
                ..
            } => {
                let id = mirror.record_id.clone();
                let source_ep = mirror.source_epoch;
                mem_key_items.push((
                    id.clone(),
                    ArchiveItem::MemoryKey {
                        id: id.clone(),
                        key: ArchiveMemoryKey::Wrapped {
                            epoch: source_ep,
                            wrapped: base64url_encode(&wrapped_key),
                        },
                    },
                ));
                key_info.insert(lookup, (id, source_ep, None, wrapped_key));
            }
        }
    }
    let mut mem_items: Vec<ArchiveItem> =
        Vec::with_capacity(rec_ver_rows.len() + marker_rows.len());
    let mut plaintext_hashes: HashMap<(String, u32), ContentHash> = HashMap::new();
    let mut emitted_keyfile_ids: HashSet<String> = HashSet::new();

    for row in &rec_ver_rows {
        let rec_lookup: Vec<u8> = row.get(0);
        let rec_mirror_blob: Vec<u8> = row.get(21);
        let ver_mirror_blob: Vec<u8> = row.get(RECORD_COL_COUNT + 16);

        let (rec, ver, rk_opt) = if let Some((_, _, Some(rk), _)) = key_info.get(&rec_lookup) {
            let rec = open_memory_record_row(row, 0, space_id, keys, rk)?;
            let ver = open_memory_version_row(row, RECORD_COL_COUNT, space_id, keys, rk)?;
            (rec, ver, Some(rk))
        } else {
            let rec = open_pending_record_row(row, 0, space_id, keys)?;
            let ver = open_pending_version_row(row, RECORD_COL_COUNT, space_id, keys)?;
            (rec, ver, None)
        };

        let ver_num = parse_version_i64(ver.mirror.record_version)?;
        let flags_vec: Vec<&str> = decode_memory_flags(rec.mirror.flags)?
            .into_iter()
            .map(MemoryFlag::as_str)
            .collect();
        let agent_val = match &rec.extra.agent {
            Some(a) => serde_json::to_value(a)
                .map_err(|e| StoreError::Corrupt(format!("agent json: {e}")))?,
            None => Value::Null,
        };
        let env_val = serde_json::to_value(&ver.extra.envelope)
            .map_err(|e| StoreError::Corrupt(format!("envelope json: {e}")))?;
        let obs_val: Vec<Value> = rec
            .extra
            .observations
            .iter()
            .map(|o| json!({ "session": o.session, "at": o.at }))
            .collect();

        // Unwrap any padded AD v1 storage envelope so exported archives carry verbatim AD v1 bytes
        // and omit `sealed.version` when the original embedded version payload was empty.
        let rec_req_env = mirror_requires_v1_envelope(rec.mirror.meta.as_ref());
        let ver_req_env = mirror_requires_v1_envelope(ver.mirror.meta.as_ref()) || rec_req_env;
        let (exported_body_blob, exported_ver_blob) = if let Some(rk) = rk_opt {
            let body_raw = if rec.mirror.aad_version == AAD_VERSION_V1 {
                unwrap_v1_blob_keyed(
                    rk,
                    space_id,
                    "memory_records",
                    &rec.mirror.record_id,
                    0,
                    &rec.sealed_record,
                    rec_req_env,
                )?
            } else {
                rec.sealed_record.clone()
            };
            let ver_raw = if ver.mirror.aad_version == AAD_VERSION_V1 {
                unwrap_v1_blob_keyed(
                    rk,
                    space_id,
                    "memory_versions",
                    &ver.mirror.record_id,
                    u64::from(ver_num),
                    &ver.sealed_version,
                    ver_req_env,
                )?
            } else {
                ver.sealed_version.clone()
            };
            (body_raw, ver_raw)
        } else {
            let body_raw = if rec.mirror.aad_version == AAD_VERSION_V1
                && (rec_req_env || is_v1_epoch_envelope(&rec.sealed_record))
            {
                let (ek_rec, _) = lookup_epoch(keys, rec.epoch)?;
                unwrap_v1_blob_pending(
                    ek_rec,
                    space_id,
                    rec.epoch,
                    "memory_records",
                    &rec.mirror.record_id,
                    0,
                    &rec.sealed_record,
                    rec_req_env,
                )?
            } else {
                rec.sealed_record.clone()
            };
            let ver_raw = if ver.mirror.aad_version == AAD_VERSION_V1
                && (ver_req_env || is_v1_epoch_envelope(&ver.sealed_version))
            {
                let (ek_ver, _) = lookup_epoch(keys, ver.epoch)?;
                unwrap_v1_blob_pending(
                    ek_ver,
                    space_id,
                    ver.epoch,
                    "memory_versions",
                    &ver.mirror.record_id,
                    u64::from(ver_num),
                    &ver.sealed_version,
                    ver_req_env,
                )?
            } else {
                ver.sealed_version.clone()
            };
            (body_raw, ver_raw)
        };

        let mut sealed_map = BTreeMap::new();
        sealed_map.insert("body".to_owned(), base64url_encode(&exported_body_blob));
        if !exported_ver_blob.is_empty() {
            sealed_map.insert("version".to_owned(), base64url_encode(&exported_ver_blob));
        }
        if rk_opt.is_some() {
            if rec.mirror.aad_version == AAD_VERSION_V2 {
                sealed_map.insert(
                    "recordMirror".to_owned(),
                    base64url_encode(&rec_mirror_blob),
                );
            }
            if ver.mirror.aad_version == AAD_VERSION_V2 {
                sealed_map.insert(
                    "versionMirror".to_owned(),
                    base64url_encode(&ver_mirror_blob),
                );
            }
        } else {
            // Preserve archived v2 mirrors stored inside pending mirror metadata so re-exporting
            // a pending/unreadable record never strips its authentication data.
            if let Some(arch_rec_b64) = rec
                .mirror
                .meta
                .as_ref()
                .and_then(|v| v.get("_archivedRecordMirror"))
                .and_then(Value::as_str)
            {
                sealed_map.insert("recordMirror".to_owned(), arch_rec_b64.to_owned());
            }
            if let Some(arch_ver_b64) = ver
                .mirror
                .meta
                .as_ref()
                .and_then(|v| v.get("_archivedVersionMirror"))
                .and_then(Value::as_str)
            {
                sealed_map.insert("versionMirror".to_owned(), arch_ver_b64.to_owned());
            }
            // Preserve embedded `Keyfile { store_id }` descriptors for keyless pending records.
            if !key_info.contains_key(&rec_lookup)
                && let Some(store_id) = rec
                    .mirror
                    .meta
                    .as_ref()
                    .and_then(|v| v.get("_archivedKeyfileStoreId"))
                    .and_then(Value::as_str)
                && emitted_keyfile_ids.insert(rec.mirror.record_id.clone())
            {
                mem_key_items.push((
                    rec.mirror.record_id.clone(),
                    ArchiveItem::MemoryKey {
                        id: rec.mirror.record_id.clone(),
                        key: ArchiveMemoryKey::Keyfile {
                            store_id: store_id.to_owned(),
                        },
                    },
                ));
            }
        }

        if let Some(rk) = rk_opt {
            let body_plain = open_memory_part(
                rk,
                &MemoryAad {
                    aad_version: rec.mirror.aad_version,
                    space_id,
                    record_id: &rec.mirror.record_id,
                    owner: &rec.mirror.owner,
                    part: MemorySealPart::Body,
                    mirror_sha256: (rec.mirror.aad_version == AAD_VERSION_V2)
                        .then_some(&rec.mirror_sha256),
                },
                &exported_body_blob,
            )
            .map_err(|_| StoreError::SealInvalid {
                id: rec.mirror.record_id.clone(),
            })?;
            let body_val: Value =
                serde_json::from_slice(&body_plain).map_err(|_| StoreError::SealInvalid {
                    id: rec.mirror.record_id.clone(),
                })?;
            let ver_val: Value =
                match open_version_payload_bytes(space_id, &rec.mirror.owner, &ver, rk)? {
                    None => Value::Null,
                    Some(plain) => {
                        serde_json::from_slice(&plain).map_err(|_| StoreError::SealInvalid {
                            id: rec.mirror.record_id.clone(),
                        })?
                    }
                };
            let canonical = canonical_json(&json!({
                "body": body_val,
                "version": ver_val,
            }));
            plaintext_hashes.insert(
                (rec.mirror.record_id.clone(), ver_num),
                ContentHash::of(canonical.as_bytes()),
            );
        }

        let exported_stored_bytes = rec
            .mirror
            .meta
            .as_ref()
            .and_then(|v| v.get("_archivedStoredBytes"))
            .and_then(Value::as_i64)
            .unwrap_or(rec.mirror.stored_bytes);

        let metadata = json!({
            "class": rec.mirror.class,
            "owner": rec.mirror.owner,
            "project": rec.mirror.project,
            "agentId": rec.mirror.agent_id,
            "agent": agent_val,
            "session": rec.mirror.session,
            "captureKey": rec.mirror.capture_key,
            "flags": flags_vec,
            "flagged": rec.mirror.flagged,
            "expires": rec.mirror.expires_at,
            "createdRev": rec.mirror.created_rev,
            "storedBytes": exported_stored_bytes,
            "sensitivity": rec.mirror.sensitivity,
            "access": rec.mirror.access,
            "supersedes": rec.extra.supersedes,
            "validFrom": ver.mirror.valid_from,
            "validUntil": ver.mirror.valid_until,
            "recordedAt": ver.mirror.recorded_at,
            "recordedUntil": ver.mirror.recorded_until,
            "authority": ver.mirror.authority,
            "invAt": ver.mirror.inv_at,
            "invBy": ver.extra.inv_by,
            "invReason": ver.extra.inv_reason,
            "supersededBy": ver.extra.superseded_by,
            "envelope": env_val,
            "observations": obs_val,
        });

        mem_items.push(ArchiveItem::Memory {
            id: rec.mirror.record_id,
            version: ver_num,
            state: MemoryArchiveState::Live,
            metadata,
            sealed: sealed_map,
            aad: u32::try_from(rec.mirror.aad_version).unwrap_or(2),
            capture_erased: None,
        });
    }
    mem_key_items.sort_by(|a, b| a.0.cmp(&b.0));

    let mut erasure_items: Vec<ArchiveItem> = Vec::new();
    let mut receipt_items: Vec<ArchiveItem> = Vec::new();
    for mrow in &marker_rows {
        let (mirror, payload) = open_marker_row(mrow, space_id, keys)?;
        match payload {
            MemoryMarkerPayload::Tombstone { tombstone_kind } => {
                mem_items.push(ArchiveItem::Memory {
                    id: mirror.record_id,
                    version: 1,
                    state: MemoryArchiveState::Tombstone,
                    metadata: json!({
                        "erasedAt": mirror.created_at,
                        "traceId": mirror.trace_id,
                        "tombstoneKind": tombstone_kind,
                    }),
                    sealed: BTreeMap::new(),
                    aad: 1,
                    capture_erased: None,
                });
            }
            MemoryMarkerPayload::CaptureErasure { owner, key_prefix } => {
                erasure_items.push(ArchiveItem::MemoryErasure {
                    owner,
                    key_prefix,
                    erased_at: format_instant(mirror.created_at),
                    trace_id: mirror.trace_id,
                });
            }
            MemoryMarkerPayload::Idempotency {
                owner,
                authority,
                key,
                rev,
                receipt,
            } => {
                receipt_items.push(ArchiveItem::MemoryReceipt {
                    owner,
                    authority,
                    key,
                    rev,
                    at: format_instant(mirror.created_at),
                    receipt,
                });
            }
            MemoryMarkerPayload::EraseTarget { .. } => {}
        }
    }

    let mut mem_change_items: Vec<ArchiveItem> = Vec::with_capacity(change_rows.len());
    for crow in &change_rows {
        let (ch, mirror, payload) = open_memory_change_row(crow, space_id, keys)?;
        let access = (!mirror.access.is_empty()).then_some(mirror.access);
        let owner = (!mirror.owner.is_empty()).then_some(mirror.owner);
        let exported_bytes = payload.archived_bytes.unwrap_or(mirror.bytes);
        mem_change_items.push(ArchiveItem::MemoryChange {
            rev: ch.rev,
            change: mirror.kind,
            id: ch.id,
            record_version: ch.record_version,
            trace_id: ch.trace_id,
            at: format_instant(ch.at),
            access,
            owner,
            agent: payload.agent,
            bytes: Some(parse_rev_i64(exported_bytes)?),
            principal: ch.principal,
        });
    }

    mem_items.sort_by_key(ArchiveItem::sort_key);
    erasure_items.sort_by_key(ArchiveItem::sort_key);
    receipt_items.sort_by_key(ArchiveItem::sort_key);

    let mut items = Vec::with_capacity(
        mem_items.len()
            + mem_key_items.len()
            + mem_change_items.len()
            + erasure_items.len()
            + receipt_items.len(),
    );
    items.extend(mem_items);
    items.extend(mem_key_items.into_iter().map(|(_, i)| i));
    items.extend(mem_change_items);
    items.extend(erasure_items);
    items.extend(receipt_items);

    Ok(CapturedMemoryArchive {
        items,
        plaintext_hashes,
    })
}

/// Bind pending imported memory rows after keys have been carried into `ctx`'s keyring (e.g.
/// `pg_carry_keys` in conformance tests or `store-restore --keys`), preserving exact wrapped keys
/// and sealed body/version ciphertexts while sealing mirrors under each record's `DataKey` and
/// rebuilding `memory_terms`. Any pending row whose source epoch is still absent/destroyed is
/// re-sealed onto `(new_cur_ep, new_ek, new_lk)` so the target space stays consistent.
#[cfg(feature = "testkit")]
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

        // Bind all `memory_versions` rows for this record and insert `memory_terms`.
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
        let new_pk = derive_partition_lookup_key(lk_row, &canonical_access);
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

pub(crate) use super::archive_import::*;
pub(crate) use super::check::check_memory_in_tx;
