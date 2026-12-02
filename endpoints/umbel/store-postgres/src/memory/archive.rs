//! Space archive export/import, `content_digest` plaintext hashing, deferred key rebinding, and
//! `StoreAdmin::{show, check}` memory integrity helpers for `umbel-store-postgres` (phase 6
//! specification, sections 4.9, 6.1 and 6.2; D82, D143).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Value, json};
use tokio_postgres::{GenericClient, Transaction};
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_encode};
use umbel_store::memory::{MemoryFlag, format_instant};
use umbel_store::{ContentHash, StoreError, canonical_json};

use crate::archive_stream::{BatchSink, EXPORT_BATCH_SIZE, StreamedItem, cursor_scan};
use crate::error::map_pg_error;
use crate::mirrors::MemoryRecordMirror;
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, access_lookups, canonical_access_tokens, derive_partition_lookup_key,
    lookup_value, open_memory_part, partition_id_lookup, partition_lookup_value,
};
use crate::space::{EpochKeyMap, parse_epoch_i64, parse_rev_i64};

use super::codec::{
    CHANGE_SELECT, KEY_SELECT, MARKER_SELECT, MemoryMarkerPayload, OpenedKeyRow, OpenedRecordRow,
    PendingKeyMirror, RECORD_SELECT_ALIASED, VERSION_SELECT_ALIASED, decode_memory_flags,
    epoch_to_i64, is_v1_epoch_envelope, lookup_epoch, mirror_requires_v1_envelope, open_marker_row,
    open_memory_change_row, open_memory_record_row, open_memory_version_row, open_pending_mirror,
    open_pending_record_row, open_pending_version_row, open_version_payload_bytes,
    parse_version_i64, seal_pending_mirror, try_open_memory_key_row, unwrap_v1_blob_keyed,
    unwrap_v1_blob_pending, wrap_v1_blob_pending,
};
use super::write::upsert_partition;

/// Stream all memory archive items (`Memory`, `MemoryKey`, `MemoryChange`, `MemoryErasure`,
/// `MemoryReceipt`) in exact canonical order without buffering a full `Vec<ArchiveItem>`,
/// computing plaintext content hashes only when `need_plaintext_hashes` is true (#3702).
pub(crate) async fn stream_memory_in_tx<C, S>(
    conn: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    need_plaintext_hashes: bool,
    sink: &mut S,
) -> Result<(), StoreError>
where
    C: GenericClient,
    S: BatchSink,
{
    // 1. Cursor-scan `memory_keys` to map record_lookup -> (id, epoch, Option<DataKey>, wrapped).
    type KeyInfoEntry = (String, u64, Option<DataKey>, Vec<u8>);
    let mut key_info: HashMap<Vec<u8>, KeyInfoEntry> = HashMap::new();
    let mut key_descs: Vec<(String, ArchiveMemoryKey)> = Vec::new();
    cursor_scan(
        conn,
        "umbel_mem_keys_cur",
        &format!("SELECT {KEY_SELECT} FROM {s}.memory_keys"),
        |kr| {
            let lookup: Vec<u8> = kr.get(0);
            match try_open_memory_key_row(&kr, space_id, keys)? {
                OpenedKeyRow::Live {
                    mirror,
                    epoch,
                    rk,
                    wrapped_key,
                } => {
                    let id = mirror.record_id;
                    key_descs.push((
                        id.clone(),
                        ArchiveMemoryKey::Wrapped {
                            epoch,
                            wrapped: base64url_encode(&wrapped_key),
                        },
                    ));
                    key_info.insert(lookup, (id, epoch, Some(rk), wrapped_key));
                }
                OpenedKeyRow::Pending {
                    mirror,
                    wrapped_key,
                    ..
                } => {
                    let id = mirror.record_id;
                    let source_ep = mirror.source_epoch;
                    key_descs.push((
                        id.clone(),
                        ArchiveMemoryKey::Wrapped {
                            epoch: source_ep,
                            wrapped: base64url_encode(&wrapped_key),
                        },
                    ));
                    key_info.insert(lookup, (id, source_ep, None, wrapped_key));
                }
            }
            Ok(())
        },
    )
    .await?;

    // 2. Cursor-scan lightweight `memory_records` columns (no `sealed_record` blob) to map
    //    `record_lookup -> record_id` and discover pending `Keyfile` descriptors.
    let mut rec_id_by_lookup: HashMap<Vec<u8>, String> = HashMap::new();
    cursor_scan(
        conn,
        "umbel_mem_rec_idx_cur",
        &format!("SELECT record_lookup, epoch, aad_version, sealed_mirror FROM {s}.memory_records"),
        |row| {
            let rec_lookup: Vec<u8> = row.get(0);
            if let Some((id, _, _, _)) = key_info.get(&rec_lookup) {
                rec_id_by_lookup.insert(rec_lookup, id.clone());
            } else {
                let epoch = parse_epoch_i64(row.get(1))?;
                let aad_v: i16 = row.get(2);
                let mirror_blob: Vec<u8> = row.get(3);
                let (ek, _) = lookup_epoch(keys, epoch)?;
                let (mirror, _) = open_pending_mirror::<MemoryRecordMirror>(
                    ek,
                    space_id,
                    epoch,
                    "memory_records",
                    aad_v,
                    &mirror_blob,
                )?;
                let id = mirror.record_id;
                if let Some(store_id) = mirror
                    .meta
                    .as_ref()
                    .and_then(|v| v.get("_archivedKeyfileStoreId"))
                    .and_then(Value::as_str)
                {
                    key_descs.push((
                        id.clone(),
                        ArchiveMemoryKey::Keyfile {
                            store_id: store_id.to_owned(),
                        },
                    ));
                }
                rec_id_by_lookup.insert(rec_lookup, id);
            }
            Ok(())
        },
    )
    .await?;
    key_descs.sort_by(|a, b| a.0.cmp(&b.0));

    // 3. Build compact `(sort_key, locator)` indexes for live `(record, version)` rows and for
    //    every `memory_markers` row (authenticating EVERY marker via `open_marker_row` before
    //    categorizing so a tampered plaintext `kind` can never hide a tombstone or erasure, and
    //    never buffering full marker/receipt payloads in memory).
    enum MemoryEntryLocator {
        Live {
            record_lookup: Vec<u8>,
            record_version: i64,
        },
        Tombstone {
            marker_lookup: Vec<u8>,
        },
    }

    let mut memory_entries: Vec<((String, u32), MemoryEntryLocator)> = Vec::new();
    cursor_scan(
        conn,
        "umbel_mem_ver_idx_cur",
        &format!("SELECT record_lookup, record_version FROM {s}.memory_versions"),
        |row| {
            let rec_lookup: Vec<u8> = row.get(0);
            let ver_i64: i64 = row.get(1);
            let ver_u32 = parse_version_i64(ver_i64)?;
            let Some(id) = rec_id_by_lookup.get(&rec_lookup) else {
                return Err(StoreError::Corrupt(
                    "memory_versions row references missing memory_records row".to_owned(),
                ));
            };
            memory_entries.push((
                (id.clone(), ver_u32),
                MemoryEntryLocator::Live {
                    record_lookup: rec_lookup,
                    record_version: ver_i64,
                },
            ));
            Ok(())
        },
    )
    .await?;
    drop(rec_id_by_lookup);

    let mut erasure_locators: Vec<((String, String), Vec<u8>)> = Vec::new();
    let mut receipt_locators: Vec<((String, String, String), Vec<u8>)> = Vec::new();
    cursor_scan(
        conn,
        "umbel_mem_markers_idx_cur",
        &format!("SELECT {MARKER_SELECT} FROM {s}.memory_markers"),
        |mrow| {
            let marker_lookup: Vec<u8> = mrow.get(0);
            let (mirror, payload) = open_marker_row(&mrow, space_id, keys)?;
            match payload {
                MemoryMarkerPayload::Tombstone { .. } => {
                    memory_entries.push((
                        (mirror.record_id, 1),
                        MemoryEntryLocator::Tombstone { marker_lookup },
                    ));
                }
                MemoryMarkerPayload::CaptureErasure { owner, key_prefix } => {
                    erasure_locators.push(((owner, key_prefix), marker_lookup));
                }
                MemoryMarkerPayload::Idempotency {
                    owner,
                    authority,
                    key,
                    ..
                } => {
                    receipt_locators.push(((owner, authority, key), marker_lookup));
                }
                MemoryMarkerPayload::EraseTarget { .. } => {}
            }
            Ok(())
        },
    )
    .await?;
    memory_entries.sort_by(|a, b| a.0.cmp(&b.0));
    erasure_locators.sort_by(|a, b| a.0.cmp(&b.0));
    receipt_locators.sort_by(|a, b| a.0.cmp(&b.0));

    // 4. Stream `memory.jsonl` in strictly bounded chunks of `EXPORT_BATCH_SIZE` version/tombstone
    //    rows: each distinct `memory_records` body is fetched and authenticated once per chunk,
    //    every available-key body and version ciphertext is AEAD-verified even when
    //    `need_plaintext_hashes` is false, and only `ContentHash` calculation is conditional.
    struct OpenedChunkRecord {
        rec: OpenedRecordRow,
        rec_mirror_blob: Vec<u8>,
        exported_body_blob: Vec<u8>,
        body_val: Option<Value>,
        flags_vec: Vec<&'static str>,
        agent_val: Value,
        obs_val: Vec<Value>,
        rec_req_env: bool,
        exported_stored_bytes: i64,
    }

    for chunk in memory_entries.chunks(EXPORT_BATCH_SIZE) {
        let mut live_rec_lookups: Vec<Vec<u8>> = Vec::new();
        let mut seen_rec_lookups: HashSet<Vec<u8>> = HashSet::new();
        let mut ver_lookups: Vec<Vec<u8>> = Vec::new();
        let mut ver_nums: Vec<i64> = Vec::new();
        let mut tomb_lookups: Vec<Vec<u8>> = Vec::new();

        for (_, loc) in chunk {
            match loc {
                MemoryEntryLocator::Live {
                    record_lookup,
                    record_version,
                } => {
                    if seen_rec_lookups.insert(record_lookup.clone()) {
                        live_rec_lookups.push(record_lookup.clone());
                    }
                    ver_lookups.push(record_lookup.clone());
                    ver_nums.push(*record_version);
                }
                MemoryEntryLocator::Tombstone { marker_lookup } => {
                    tomb_lookups.push(marker_lookup.clone());
                }
            }
        }

        let mut records_by_lookup: HashMap<Vec<u8>, OpenedChunkRecord> =
            HashMap::with_capacity(live_rec_lookups.len());
        if !live_rec_lookups.is_empty() {
            let rec_rows = conn
                .query(
                    &format!(
                        "SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r \
                         WHERE r.record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[&live_rec_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in &rec_rows {
                let rec_lookup: Vec<u8> = row.get(0);
                let rec_mirror_blob: Vec<u8> = row.get(21);
                let (rec, rk_opt) = if let Some((_, _, Some(rk), _)) = key_info.get(&rec_lookup) {
                    (
                        open_memory_record_row(row, 0, space_id, keys, rk)?,
                        Some(rk),
                    )
                } else {
                    (open_pending_record_row(row, 0, space_id, keys)?, None)
                };
                let rec_req_env = mirror_requires_v1_envelope(rec.mirror.meta.as_ref());
                let exported_body_blob = if let Some(rk) = rk_opt {
                    if rec.mirror.aad_version == AAD_VERSION_V1 {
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
                    }
                } else if rec.mirror.aad_version == AAD_VERSION_V1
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

                // Always authenticate keyed record bodies before export so tampered ciphertext is
                // rejected at backup time; parse JSON only when computing `content_digest`.
                let body_val = if let Some(rk) = rk_opt {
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
                    if need_plaintext_hashes {
                        Some(serde_json::from_slice(&body_plain).map_err(|_| {
                            StoreError::SealInvalid {
                                id: rec.mirror.record_id.clone(),
                            }
                        })?)
                    } else {
                        None
                    }
                } else {
                    None
                };

                let flags_vec: Vec<&'static str> = decode_memory_flags(rec.mirror.flags)?
                    .into_iter()
                    .map(MemoryFlag::as_str)
                    .collect();
                let agent_val = match &rec.extra.agent {
                    Some(a) => serde_json::to_value(a)
                        .map_err(|e| StoreError::Corrupt(format!("agent json: {e}")))?,
                    None => Value::Null,
                };
                let obs_val: Vec<Value> = rec
                    .extra
                    .observations
                    .iter()
                    .map(|o| json!({ "session": o.session, "at": o.at }))
                    .collect();
                let exported_stored_bytes = rec
                    .mirror
                    .meta
                    .as_ref()
                    .and_then(|v| v.get("_archivedStoredBytes"))
                    .and_then(Value::as_i64)
                    .unwrap_or(rec.mirror.stored_bytes);

                records_by_lookup.insert(
                    rec_lookup,
                    OpenedChunkRecord {
                        rec,
                        rec_mirror_blob,
                        exported_body_blob,
                        body_val,
                        flags_vec,
                        agent_val,
                        obs_val,
                        rec_req_env,
                        exported_stored_bytes,
                    },
                );
            }
        }

        let mut chunk_items: Vec<StreamedItem> = Vec::with_capacity(chunk.len());

        if !ver_lookups.is_empty() {
            let ver_rows = conn
                .query(
                    &format!(
                        "SELECT {VERSION_SELECT_ALIASED} \
                         FROM {s}.memory_versions v \
                         JOIN ROWS FROM (\
                           pg_catalog.unnest($1::pg_catalog.bytea[]), \
                           pg_catalog.unnest($2::pg_catalog.int8[])\
                         ) AS q(rl, rv) \
                           ON v.record_lookup OPERATOR(pg_catalog.=) q.rl \
                          AND v.record_version OPERATOR(pg_catalog.=) q.rv"
                    ),
                    &[&ver_lookups, &ver_nums],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            for vrow in &ver_rows {
                let rec_lookup: Vec<u8> = vrow.get(0);
                let ver_mirror_blob: Vec<u8> = vrow.get(16);
                let opened_rec = records_by_lookup.get(&rec_lookup).ok_or_else(|| {
                    StoreError::Corrupt("memory_versions missing parent record".to_owned())
                })?;
                let rec = &opened_rec.rec;
                let (ver, rk_opt) = if let Some((_, _, Some(rk), _)) = key_info.get(&rec_lookup) {
                    (
                        open_memory_version_row(vrow, 0, space_id, keys, rk)?,
                        Some(rk),
                    )
                } else {
                    (open_pending_version_row(vrow, 0, space_id, keys)?, None)
                };

                let ver_num = parse_version_i64(ver.mirror.record_version)?;
                let env_val = serde_json::to_value(&ver.extra.envelope)
                    .map_err(|e| StoreError::Corrupt(format!("envelope json: {e}")))?;

                let ver_req_env =
                    mirror_requires_v1_envelope(ver.mirror.meta.as_ref()) || opened_rec.rec_req_env;
                let exported_ver_blob = if let Some(rk) = rk_opt {
                    if ver.mirror.aad_version == AAD_VERSION_V1 {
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
                    }
                } else if ver.mirror.aad_version == AAD_VERSION_V1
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

                // Always authenticate keyed version ciphertexts before export; hash only when
                // `need_plaintext_hashes` is true.
                let plaintext_hash = if let Some(rk) = rk_opt {
                    let ver_plain_opt =
                        open_version_payload_bytes(space_id, &rec.mirror.owner, &ver, rk)?;
                    if need_plaintext_hashes {
                        let ver_val: Value = match ver_plain_opt {
                            None => Value::Null,
                            Some(plain) => serde_json::from_slice(&plain).map_err(|_| {
                                StoreError::SealInvalid {
                                    id: rec.mirror.record_id.clone(),
                                }
                            })?,
                        };
                        let body_val = opened_rec.body_val.as_ref().ok_or_else(|| {
                            StoreError::Corrupt("missing parsed body for content_digest".to_owned())
                        })?;
                        let canonical = canonical_json(&json!({
                            "body": body_val,
                            "version": ver_val,
                        }));
                        Some(ContentHash::of(canonical.as_bytes()))
                    } else {
                        None
                    }
                } else {
                    None
                };

                let mut sealed_map = BTreeMap::new();
                sealed_map.insert(
                    "body".to_owned(),
                    base64url_encode(&opened_rec.exported_body_blob),
                );
                if !exported_ver_blob.is_empty() {
                    sealed_map.insert("version".to_owned(), base64url_encode(&exported_ver_blob));
                }
                if rk_opt.is_some() {
                    if rec.mirror.aad_version == AAD_VERSION_V2 {
                        sealed_map.insert(
                            "recordMirror".to_owned(),
                            base64url_encode(&opened_rec.rec_mirror_blob),
                        );
                    }
                    if ver.mirror.aad_version == AAD_VERSION_V2 {
                        sealed_map.insert(
                            "versionMirror".to_owned(),
                            base64url_encode(&ver_mirror_blob),
                        );
                    }
                } else {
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
                }

                let metadata = json!({
                    "class": rec.mirror.class,
                    "owner": rec.mirror.owner,
                    "project": rec.mirror.project,
                    "agentId": rec.mirror.agent_id,
                    "agent": opened_rec.agent_val,
                    "session": rec.mirror.session,
                    "captureKey": rec.mirror.capture_key,
                    "flags": opened_rec.flags_vec,
                    "flagged": rec.mirror.flagged,
                    "expires": rec.mirror.expires_at,
                    "createdRev": rec.mirror.created_rev,
                    "storedBytes": opened_rec.exported_stored_bytes,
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
                    "observations": opened_rec.obs_val,
                });

                chunk_items.push((
                    ArchiveItem::Memory {
                        id: rec.mirror.record_id.clone(),
                        version: ver_num,
                        state: MemoryArchiveState::Live,
                        metadata,
                        sealed: sealed_map,
                        aad: u32::try_from(rec.mirror.aad_version).unwrap_or(2),
                        capture_erased: None,
                    },
                    plaintext_hash,
                ));
            }
        }

        if !tomb_lookups.is_empty() {
            let tomb_rows = conn
                .query(
                    &format!(
                        "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                         WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[&tomb_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for mrow in &tomb_rows {
                let (mirror, payload) = open_marker_row(mrow, space_id, keys)?;
                if let MemoryMarkerPayload::Tombstone { tombstone_kind } = payload {
                    chunk_items.push((
                        ArchiveItem::Memory {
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
                        },
                        None,
                    ));
                }
            }
        }

        chunk_items.sort_by_key(|a| a.0.sort_key());
        if !chunk_items.is_empty() {
            sink.push_batch(chunk_items).await?;
        }
    }
    drop(key_info);

    // 5. Stream `memory-keys.jsonl` in sorted `id` order.
    let mut key_iter = key_descs.into_iter();
    loop {
        let mut batch = Vec::with_capacity(EXPORT_BATCH_SIZE);
        for (id, key) in key_iter.by_ref().take(EXPORT_BATCH_SIZE) {
            batch.push((ArchiveItem::MemoryKey { id, key }, None));
        }
        if batch.is_empty() {
            break;
        }
        sink.push_batch(batch).await?;
    }

    // 6. Stream `memory-changes.jsonl` in one cursor pass ordered by `rev ASC`.
    conn.execute(
        &format!(
            "DECLARE umbel_mem_ch_cur NO SCROLL CURSOR FOR \
             SELECT {CHANGE_SELECT} FROM {s}.memory_changes ORDER BY rev ASC"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    let fetch_sql = format!("FETCH {EXPORT_BATCH_SIZE} FROM umbel_mem_ch_cur");
    let ch_res: Result<(), StoreError> = async {
        loop {
            let rows = conn
                .query(&fetch_sql, &[])
                .await
                .map_err(|e| map_pg_error(&e))?;
            if rows.is_empty() {
                break;
            }
            let mut batch: Vec<StreamedItem> = Vec::with_capacity(rows.len());
            for crow in &rows {
                let (ch, mirror, payload) = open_memory_change_row(crow, space_id, keys)?;
                let access = (!mirror.access.is_empty()).then_some(mirror.access);
                let owner = (!mirror.owner.is_empty()).then_some(mirror.owner);
                let exported_bytes = payload.archived_bytes.unwrap_or(mirror.bytes);
                batch.push((
                    ArchiveItem::MemoryChange {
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
                    },
                    None,
                ));
            }
            sink.push_batch(batch).await?;
        }
        Ok(())
    }
    .await;
    let close_res = conn
        .execute("CLOSE umbel_mem_ch_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e));
    ch_res?;
    close_res?;

    // 7. Stream `memory-erasures` and `memory-receipts` in bounded batches of `EXPORT_BATCH_SIZE`
    //    from the already-authenticated compact locator indexes built in step 3.
    for chunk in erasure_locators.chunks(EXPORT_BATCH_SIZE) {
        let lookups: Vec<Vec<u8>> = chunk.iter().map(|(_, l)| l.clone()).collect();
        let rows = conn
            .query(
                &format!(
                    "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                     WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut batch: Vec<StreamedItem> = Vec::with_capacity(rows.len());
        for mrow in &rows {
            let (mirror, payload) = open_marker_row(mrow, space_id, keys)?;
            if let MemoryMarkerPayload::CaptureErasure { owner, key_prefix } = payload {
                batch.push((
                    ArchiveItem::MemoryErasure {
                        owner,
                        key_prefix,
                        erased_at: format_instant(mirror.created_at),
                        trace_id: mirror.trace_id,
                    },
                    None,
                ));
            }
        }
        batch.sort_by_key(|a| a.0.sort_key());
        if !batch.is_empty() {
            sink.push_batch(batch).await?;
        }
    }

    for chunk in receipt_locators.chunks(EXPORT_BATCH_SIZE) {
        let lookups: Vec<Vec<u8>> = chunk.iter().map(|(_, l)| l.clone()).collect();
        let rows = conn
            .query(
                &format!(
                    "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                     WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut batch: Vec<StreamedItem> = Vec::with_capacity(rows.len());
        for mrow in &rows {
            let (mirror, payload) = open_marker_row(mrow, space_id, keys)?;
            if let MemoryMarkerPayload::Idempotency {
                owner,
                authority,
                key,
                rev,
                receipt,
            } = payload
            {
                batch.push((
                    ArchiveItem::MemoryReceipt {
                        owner,
                        authority,
                        key,
                        rev,
                        at: format_instant(mirror.created_at),
                        receipt,
                    },
                    None,
                ));
            }
        }
        batch.sort_by_key(|a| a.0.sort_key());
        if !batch.is_empty() {
            sink.push_batch(batch).await?;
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
