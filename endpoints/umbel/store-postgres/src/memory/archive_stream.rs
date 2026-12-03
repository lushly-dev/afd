//! Streaming SQL-cursor archive export and inline plaintext-hash helpers for `PgMemoryStore`
//! (phase 6 specification, sections 4.9, 6.1 and 6.2; D82, D143).
//!
//! Avoids buffering `Vec<ArchiveItem>` or `HashMap<(String, u32), ContentHash>` across the whole
//! space: pass 1 streams lightweight sorted keys via PostgreSQL `NO SCROLL` cursors without
//! reading TOAST body/version ciphertexts, and pass 2 fetches bounded batches in canonical
//! `ArchiveItem::sort_key` order, computing `content_digest` plaintext hashes inline only when
//! requested.

use std::collections::{BTreeMap, HashMap};

use serde_json::{Value, json};
use tokio_postgres::GenericClient;
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_encode};
use umbel_store::memory::{MemoryFlag, format_instant};
use umbel_store::{ContentHash, StoreError, canonical_json};

use crate::archive_stream::scan_cursor;
use crate::error::map_pg_error;
use crate::mirrors::MemoryRecordMirror;
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, MemoryAad, MemorySealPart, open_memory_part,
    open_mirror, unwrap_data_key,
};
use crate::space::{EpochKeyMap, parse_epoch_i64, parse_rev_i64};

use super::codec::{
    CHANGE_SELECT, KEY_SELECT, MARKER_SELECT, MemoryMarkerPayload, OpenedKeyRow, RECORD_COL_COUNT,
    RECORD_SELECT_ALIASED, VERSION_SELECT_ALIASED, decode_memory_flags, is_pending_mirror,
    is_v1_epoch_envelope, lookup_epoch, mirror_requires_v1_envelope, open_marker_row,
    open_memory_change_row, open_memory_record_row, open_memory_version_row, open_pending_mirror,
    open_pending_record_row, open_pending_version_row, open_version_payload_bytes,
    parse_version_i64, try_open_memory_key_row, unwrap_v1_blob_keyed, unwrap_v1_blob_pending,
};

/// SQL cursor fetch batch size for lightweight pass-1 scans and single-pass change streams.
pub(crate) const MEMORY_CURSOR_BATCH: usize = 64;

/// Bounded record batch size for pass-2 `memory.jsonl` payload fetches.
pub(crate) const MEMORY_RECORD_BATCH: usize = 32;

/// Bounded batch size for pass-2 `memory-keys.jsonl`, erasures, and receipts fetches.
pub(crate) const MEMORY_AUX_BATCH: usize = 64;

/// One lightweight entry in the canonical `memory.jsonl` plan (zero ciphertext bytes buffered).
#[derive(Debug, Clone)]
pub(crate) enum MemoryEntryPlan {
    Live { id: String, lookup: Vec<u8> },
    Tombstone { id: String, lookup: Vec<u8> },
}

impl MemoryEntryPlan {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::Live { id, .. } | Self::Tombstone { id, .. } => id,
        }
    }
}

/// One lightweight entry in the canonical `memory-keys.jsonl` plan.
#[derive(Debug, Clone)]
pub(crate) enum MemoryKeyPlan {
    PgLookup { id: String, lookup: Vec<u8> },
    Keyfile { id: String, store_id: String },
}

impl MemoryKeyPlan {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::PgLookup { id, .. } | Self::Keyfile { id, .. } => id,
        }
    }
}

/// One lightweight capture-erasure plan entry: `((owner, key_prefix), record_lookup)`.
pub(crate) type ErasurePlanEntry = ((String, String), Vec<u8>);

/// One lightweight idempotency-receipt plan entry: `((owner, authority, key), record_lookup)`.
pub(crate) type ReceiptPlanEntry = ((String, String, String), Vec<u8>);

/// Lightweight pass-1 sorted key index for all memory archive categories.
#[derive(Debug, Clone, Default)]
pub(crate) struct MemorySnapshotPlan {
    pub(crate) memory_entries: Vec<MemoryEntryPlan>,
    pub(crate) key_entries: Vec<MemoryKeyPlan>,
    pub(crate) erasures: Vec<ErasurePlanEntry>,
    pub(crate) receipts: Vec<ReceiptPlanEntry>,
}

/// Pass 1: build the lightweight canonical-order plan for all memory archive categories without
/// loading `sealed_record` or `sealed_version` ciphertexts.
pub(crate) async fn plan_memory_snapshot<C: GenericClient>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<MemorySnapshotPlan, StoreError> {
    let mut plan = MemorySnapshotPlan::default();

    // 1. Scan `memory_records LEFT JOIN memory_keys` (mirrors only, no `sealed_record`).
    let rec_query = format!(
        "SELECT r.record_lookup, r.epoch, r.aad_version, r.sealed_mirror, \
                k.epoch, k.wrapped_key, k.sealed_mirror \
         FROM {s}.memory_records r \
         LEFT JOIN {s}.memory_keys k \
           ON k.record_lookup OPERATOR(pg_catalog.=) r.record_lookup"
    );
    scan_cursor(
        client,
        "umbel_mem_rec_cur",
        &rec_query,
        MEMORY_CURSOR_BATCH,
        |row| {
            let rec_lookup: Vec<u8> = row.get(0);
            let rec_ep = parse_epoch_i64(row.get(1))?;
            let rec_aad: i16 = row.get(2);
            let rec_sm: Vec<u8> = row.get(3);
            let key_ep_opt: Option<i64> = row.get(4);
            let key_wk_opt: Option<Vec<u8>> = row.get(5);
            let key_sm_opt: Option<Vec<u8>> = row.get(6);

            let record_id = if is_pending_mirror(&rec_sm) {
                let (ek_r, _) = lookup_epoch(keys, rec_ep)?;
                let (mirror, _) = open_pending_mirror::<MemoryRecordMirror>(
                    ek_r,
                    space_id,
                    rec_ep,
                    "memory_records",
                    rec_aad,
                    &rec_sm,
                )?;
                if key_sm_opt.is_none()
                    && let Some(store_id) = mirror
                        .meta
                        .as_ref()
                        .and_then(|v| v.get("_archivedKeyfileStoreId"))
                        .and_then(Value::as_str)
                {
                    plan.key_entries.push(MemoryKeyPlan::Keyfile {
                        id: mirror.record_id.clone(),
                        store_id: store_id.to_owned(),
                    });
                }
                mirror.record_id
            } else {
                let key_ep = parse_epoch_i64(key_ep_opt.ok_or_else(|| {
                    StoreError::Corrupt(
                        "live memory_records row has no matching memory_keys row".to_owned(),
                    )
                })?)?;
                let key_wk = key_wk_opt.ok_or_else(|| {
                    StoreError::Corrupt("live memory_keys row missing wrapped_key".to_owned())
                })?;
                let key_sm = key_sm_opt.ok_or_else(|| {
                    StoreError::Corrupt("live memory_keys row missing sealed_mirror".to_owned())
                })?;
                if is_pending_mirror(&key_sm) {
                    return Err(StoreError::Corrupt(
                        "live memory_records row paired with pending memory_keys mirror".to_owned(),
                    ));
                }
                let (ek_k, _) = lookup_epoch(keys, key_ep)?;
                let rk =
                    unwrap_data_key(ek_k, space_id, key_ep, "memory_keys", &rec_lookup, &key_wk)?;
                let (mirror, _) = open_mirror::<MemoryRecordMirror>(
                    &rk,
                    space_id,
                    "memory_records",
                    rec_aad,
                    &rec_sm,
                )?;
                mirror.record_id
            };

            plan.memory_entries.push(MemoryEntryPlan::Live {
                id: record_id,
                lookup: rec_lookup,
            });
            Ok(())
        },
    )
    .await?;

    // 2. Scan `memory_keys` for wrapped key descriptors.
    let key_query = format!("SELECT {KEY_SELECT} FROM {s}.memory_keys");
    scan_cursor(
        client,
        "umbel_mem_key_cur",
        &key_query,
        MEMORY_CURSOR_BATCH,
        |row| {
            let lookup: Vec<u8> = row.get(0);
            let id = match try_open_memory_key_row(row, space_id, keys)? {
                OpenedKeyRow::Live { mirror, .. } => mirror.record_id,
                OpenedKeyRow::Pending { mirror, .. } => mirror.record_id,
            };
            plan.key_entries
                .push(MemoryKeyPlan::PgLookup { id, lookup });
            Ok(())
        },
    )
    .await?;

    // 3. Scan `memory_markers` (skipping `erase_target` markers, which are never archived).
    let marker_query = format!(
        "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
         WHERE kind OPERATOR(pg_catalog.!=) 'erase_target'"
    );
    scan_cursor(
        client,
        "umbel_mem_mrk_cur",
        &marker_query,
        MEMORY_CURSOR_BATCH,
        |row| {
            let lookup: Vec<u8> = row.get(0);
            let (mirror, payload) = open_marker_row(row, space_id, keys)?;
            match payload {
                MemoryMarkerPayload::Tombstone { .. } => {
                    plan.memory_entries.push(MemoryEntryPlan::Tombstone {
                        id: mirror.record_id,
                        lookup,
                    });
                }
                MemoryMarkerPayload::CaptureErasure { owner, key_prefix } => {
                    plan.erasures.push(((owner, key_prefix), lookup));
                }
                MemoryMarkerPayload::Idempotency {
                    owner,
                    authority,
                    key,
                    ..
                } => {
                    plan.receipts.push(((owner, authority, key), lookup));
                }
                MemoryMarkerPayload::EraseTarget { .. } => {}
            }
            Ok(())
        },
    )
    .await?;

    plan.memory_entries.sort_by(|a, b| a.id().cmp(b.id()));
    plan.key_entries.sort_by(|a, b| a.id().cmp(b.id()));
    plan.erasures.sort_by(|a, b| a.0.cmp(&b.0));
    plan.receipts.sort_by(|a, b| a.0.cmp(&b.0));

    Ok(plan)
}

/// Partition `entries` into chunks of at least `max_batch` entries without splitting entries that
/// share the same `record_id` across chunk boundaries, so sorting within each chunk guarantees
/// globally strictly ascending `(id, version)` order.
pub(crate) fn chunk_memory_entries(
    entries: &[MemoryEntryPlan],
    max_batch: usize,
) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let step = max_batch.max(1);
    let mut start = 0;
    while start < entries.len() {
        let mut end = (start + step).min(entries.len());
        while end < entries.len() && entries[end].id() == entries[end - 1].id() {
            end += 1;
        }
        ranges.push((start, end));
        start = end;
    }
    ranges
}

/// Pass 2a: fetch and open one bounded batch of `memory.jsonl` items (live versions and/or
/// tombstones), computing plaintext hashes inline only when `compute_plaintext_hashes` is true.
pub(crate) async fn fetch_memory_entries_batch<C: GenericClient>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    batch: &[MemoryEntryPlan],
    compute_plaintext_hashes: bool,
) -> Result<Vec<(ArchiveItem, Option<ContentHash>)>, StoreError> {
    let mut live_lookups: Vec<Vec<u8>> = Vec::new();
    let mut tomb_lookups: Vec<Vec<u8>> = Vec::new();
    for entry in batch {
        match entry {
            MemoryEntryPlan::Live { lookup, .. } => live_lookups.push(lookup.clone()),
            MemoryEntryPlan::Tombstone { lookup, .. } => tomb_lookups.push(lookup.clone()),
        }
    }

    let mut out: Vec<(ArchiveItem, Option<ContentHash>)> = Vec::with_capacity(batch.len());

    if !live_lookups.is_empty() {
        let key_rows = client
            .query(
                &format!(
                    "SELECT {KEY_SELECT} FROM {s}.memory_keys \
                     WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&live_lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

        let mut live_rks: HashMap<Vec<u8>, DataKey> = HashMap::with_capacity(key_rows.len());
        for kr in &key_rows {
            let lookup: Vec<u8> = kr.get(0);
            if let OpenedKeyRow::Live { rk, .. } = try_open_memory_key_row(kr, space_id, keys)? {
                live_rks.insert(lookup, rk);
            }
        }

        let rec_ver_rows = client
            .query(
                &format!(
                    "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                     FROM {s}.memory_records r \
                     JOIN {s}.memory_versions v \
                       ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                     WHERE r.record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&live_lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

        for row in &rec_ver_rows {
            let item =
                build_live_memory_item(row, space_id, keys, &live_rks, compute_plaintext_hashes)?;
            out.push(item);
        }
    }

    if !tomb_lookups.is_empty() {
        let marker_rows = client
            .query(
                &format!(
                    "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                     WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&tomb_lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for mrow in &marker_rows {
            let (mirror, payload) = open_marker_row(mrow, space_id, keys)?;
            if let MemoryMarkerPayload::Tombstone { tombstone_kind } = payload {
                out.push((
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

    out.sort_by_key(|(item, _)| item.sort_key());
    Ok(out)
}

fn build_live_memory_item(
    row: &tokio_postgres::Row,
    space_id: &str,
    keys: &EpochKeyMap,
    live_rks: &HashMap<Vec<u8>, DataKey>,
    compute_plaintext_hashes: bool,
) -> Result<(ArchiveItem, Option<ContentHash>), StoreError> {
    let rec_lookup: Vec<u8> = row.get(0);
    let rec_mirror_blob: Vec<u8> = row.get(21);
    let ver_mirror_blob: Vec<u8> = row.get(RECORD_COL_COUNT + 16);

    let (rec, ver, rk_opt) = if let Some(rk) = live_rks.get(&rec_lookup) {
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
        Some(a) => {
            serde_json::to_value(a).map_err(|e| StoreError::Corrupt(format!("agent json: {e}")))?
        }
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

    let plaintext_hash = if compute_plaintext_hashes && let Some(rk) = rk_opt {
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
        Some(ContentHash::of(canonical.as_bytes()))
    } else {
        None
    };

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

    Ok((
        ArchiveItem::Memory {
            id: rec.mirror.record_id,
            version: ver_num,
            state: MemoryArchiveState::Live,
            metadata,
            sealed: sealed_map,
            aad: u32::try_from(rec.mirror.aad_version).unwrap_or(2),
            capture_erased: None,
        },
        plaintext_hash,
    ))
}

/// Pass 2b: fetch and emit one bounded batch of `memory-keys.jsonl` items in sorted order.
pub(crate) async fn fetch_memory_keys_batch<C: GenericClient>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    batch: &[MemoryKeyPlan],
) -> Result<Vec<ArchiveItem>, StoreError> {
    let lookups: Vec<Vec<u8>> = batch
        .iter()
        .filter_map(|entry| match entry {
            MemoryKeyPlan::PgLookup { lookup, .. } => Some(lookup.clone()),
            MemoryKeyPlan::Keyfile { .. } => None,
        })
        .collect();

    let mut by_lookup: HashMap<Vec<u8>, ArchiveItem> = HashMap::with_capacity(lookups.len());
    if !lookups.is_empty() {
        let rows = client
            .query(
                &format!(
                    "SELECT {KEY_SELECT} FROM {s}.memory_keys \
                     WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for kr in &rows {
            let lookup: Vec<u8> = kr.get(0);
            let item = match try_open_memory_key_row(kr, space_id, keys)? {
                OpenedKeyRow::Live {
                    mirror,
                    epoch,
                    wrapped_key,
                    ..
                } => ArchiveItem::MemoryKey {
                    id: mirror.record_id,
                    key: ArchiveMemoryKey::Wrapped {
                        epoch,
                        wrapped: base64url_encode(&wrapped_key),
                    },
                },
                OpenedKeyRow::Pending {
                    mirror,
                    wrapped_key,
                } => ArchiveItem::MemoryKey {
                    id: mirror.record_id,
                    key: ArchiveMemoryKey::Wrapped {
                        epoch: mirror.source_epoch,
                        wrapped: base64url_encode(&wrapped_key),
                    },
                },
            };
            by_lookup.insert(lookup, item);
        }
    }

    let mut out = Vec::with_capacity(batch.len());
    for entry in batch {
        match entry {
            MemoryKeyPlan::PgLookup { id, lookup } => {
                let item = by_lookup.remove(lookup).ok_or_else(|| {
                    StoreError::Corrupt(format!(
                        "planned memory key `{id}` missing during snapshot batch fetch"
                    ))
                })?;
                out.push(item);
            }
            MemoryKeyPlan::Keyfile { id, store_id } => {
                out.push(ArchiveItem::MemoryKey {
                    id: id.clone(),
                    key: ArchiveMemoryKey::Keyfile {
                        store_id: store_id.clone(),
                    },
                });
            }
        }
    }
    Ok(out)
}

/// Decode one `memory_changes` row into an [`ArchiveItem::MemoryChange`].
pub(crate) fn decode_memory_change_item(
    row: &tokio_postgres::Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<ArchiveItem, StoreError> {
    let (ch, mirror, payload) = open_memory_change_row(row, space_id, keys)?;
    let access = (!mirror.access.is_empty()).then_some(mirror.access);
    let owner = (!mirror.owner.is_empty()).then_some(mirror.owner);
    let exported_bytes = payload.archived_bytes.unwrap_or(mirror.bytes);
    Ok(ArchiveItem::MemoryChange {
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
    })
}

/// Pass 2d: fetch and open one bounded batch of `MemoryErasure` items in sorted order.
pub(crate) async fn fetch_memory_erasures_batch<C: GenericClient>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    batch: &[ErasurePlanEntry],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if batch.is_empty() {
        return Ok(Vec::new());
    }
    let lookups: Vec<Vec<u8>> = batch.iter().map(|(_, l)| l.clone()).collect();
    let rows = client
        .query(
            &format!(
                "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                 WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut by_lookup: HashMap<Vec<u8>, ArchiveItem> = HashMap::with_capacity(rows.len());
    for row in &rows {
        let lookup: Vec<u8> = row.get(0);
        let (mirror, payload) = open_marker_row(row, space_id, keys)?;
        if let MemoryMarkerPayload::CaptureErasure { owner, key_prefix } = payload {
            by_lookup.insert(
                lookup,
                ArchiveItem::MemoryErasure {
                    owner,
                    key_prefix,
                    erased_at: format_instant(mirror.created_at),
                    trace_id: mirror.trace_id,
                },
            );
        }
    }
    let mut out = Vec::with_capacity(batch.len());
    for ((owner, key_prefix), lookup) in batch {
        let item = by_lookup.remove(lookup).ok_or_else(|| {
            StoreError::Corrupt(format!(
                "planned memory erasure `({owner}, {key_prefix})` missing during snapshot batch fetch"
            ))
        })?;
        out.push(item);
    }
    Ok(out)
}

/// Pass 2e: fetch and open one bounded batch of `MemoryReceipt` items in sorted order.
pub(crate) async fn fetch_memory_receipts_batch<C: GenericClient>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    batch: &[ReceiptPlanEntry],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if batch.is_empty() {
        return Ok(Vec::new());
    }
    let lookups: Vec<Vec<u8>> = batch.iter().map(|(_, l)| l.clone()).collect();
    let rows = client
        .query(
            &format!(
                "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
                 WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut by_lookup: HashMap<Vec<u8>, ArchiveItem> = HashMap::with_capacity(rows.len());
    for row in &rows {
        let lookup: Vec<u8> = row.get(0);
        let (mirror, payload) = open_marker_row(row, space_id, keys)?;
        if let MemoryMarkerPayload::Idempotency {
            owner,
            authority,
            key,
            rev,
            receipt,
        } = payload
        {
            by_lookup.insert(
                lookup,
                ArchiveItem::MemoryReceipt {
                    owner,
                    authority,
                    key,
                    rev,
                    at: format_instant(mirror.created_at),
                    receipt,
                },
            );
        }
    }
    let mut out = Vec::with_capacity(batch.len());
    for ((owner, authority, key), lookup) in batch {
        let item = by_lookup.remove(lookup).ok_or_else(|| {
            StoreError::Corrupt(format!(
                "planned memory receipt `({owner}, {authority}, {key})` missing during snapshot batch fetch"
            ))
        })?;
        out.push(item);
    }
    Ok(out)
}

/// Stream all 5 memory archive categories (`Memory`, `MemoryKey`, `MemoryChange`, `MemoryErasure`,
/// `MemoryReceipt`) in exact canonical `ArchiveItem::sort_key` order inside an open transaction.
pub(crate) async fn stream_memory_snapshot<C, F>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    compute_plaintext_hashes: bool,
    on_item: &mut F,
) -> Result<(), StoreError>
where
    C: GenericClient,
    F: FnMut(ArchiveItem, Option<ContentHash>) -> Result<(), StoreError>,
{
    stream_memory_snapshot_to_channel(
        client,
        s,
        space_id,
        keys,
        compute_plaintext_hashes,
        &mut |item, ph| {
            on_item(item, ph)?;
            Ok(None)
        },
        None,
    )
    .await
}

/// Async-channel variant of [`stream_memory_snapshot`] that optionally sends each transformed item
/// over a bounded `tokio::sync::mpsc::Sender` using `tx.send(...).await` so backpressure yields
/// the PostgreSQL runtime worker instead of blocking it (`#204`).
pub(crate) async fn stream_memory_snapshot_to_channel<C, F>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    compute_plaintext_hashes: bool,
    on_item: &mut F,
    channel_tx: Option<&tokio::sync::mpsc::Sender<Result<Option<ArchiveItem>, StoreError>>>,
) -> Result<(), StoreError>
where
    C: GenericClient,
    F: FnMut(ArchiveItem, Option<ContentHash>) -> Result<Option<ArchiveItem>, StoreError>,
{
    async fn deliver<F>(
        item: ArchiveItem,
        plain_hash: Option<ContentHash>,
        on_item: &mut F,
        channel_tx: Option<&tokio::sync::mpsc::Sender<Result<Option<ArchiveItem>, StoreError>>>,
    ) -> Result<(), StoreError>
    where
        F: FnMut(ArchiveItem, Option<ContentHash>) -> Result<Option<ArchiveItem>, StoreError>,
    {
        if let Some(out) = on_item(item, plain_hash)?
            && let Some(tx) = channel_tx
        {
            tx.send(Ok(Some(out)))
                .await
                .map_err(|_| StoreError::Io("move copy consumer stopped early".to_owned()))?;
        }
        Ok(())
    }

    let plan = plan_memory_snapshot(client, s, space_id, keys).await?;

    // 1. memory.jsonl (live versions + tombstones in canonical `(id, version)` order).
    for (start, end) in chunk_memory_entries(&plan.memory_entries, MEMORY_RECORD_BATCH) {
        let items = fetch_memory_entries_batch(
            client,
            s,
            space_id,
            keys,
            &plan.memory_entries[start..end],
            compute_plaintext_hashes,
        )
        .await?;
        for (item, plain_hash) in items {
            deliver(item, plain_hash, on_item, channel_tx).await?;
        }
    }

    // 2. memory-keys.jsonl in canonical `id` order.
    for chunk in plan.key_entries.chunks(MEMORY_AUX_BATCH) {
        let items = fetch_memory_keys_batch(client, s, space_id, keys, chunk).await?;
        for item in items {
            deliver(item, None, on_item, channel_tx).await?;
        }
    }

    // 3. memory-changes.jsonl in canonical `rev` order (single-pass cursor).
    let ch_query = format!("SELECT {CHANGE_SELECT} FROM {s}.memory_changes ORDER BY rev ASC");
    client
        .execute(
            &format!("DECLARE umbel_mem_ch_cur NO SCROLL CURSOR FOR {ch_query}"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let fetch_sql = format!("FETCH {MEMORY_CURSOR_BATCH} FROM umbel_mem_ch_cur");
    let mut scan_res = Ok(());
    loop {
        let rows = match client.query(&fetch_sql, &[]).await {
            Ok(r) => r,
            Err(e) => {
                scan_res = Err(map_pg_error(&e));
                break;
            }
        };
        if rows.is_empty() {
            break;
        }
        for row in rows {
            match decode_memory_change_item(&row, space_id, keys) {
                Ok(item) => {
                    if let Err(err) = deliver(item, None, on_item, channel_tx).await {
                        scan_res = Err(err);
                        break;
                    }
                }
                Err(err) => {
                    scan_res = Err(err);
                    break;
                }
            }
        }
        if scan_res.is_err() {
            break;
        }
    }
    let close_res = client
        .execute("CLOSE umbel_mem_ch_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e));
    scan_res?;
    close_res?;

    // 4. memory.jsonl capture erasures in canonical `(owner, key_prefix)` order.
    for chunk in plan.erasures.chunks(MEMORY_AUX_BATCH) {
        let items = fetch_memory_erasures_batch(client, s, space_id, keys, chunk).await?;
        for item in items {
            deliver(item, None, on_item, channel_tx).await?;
        }
    }

    // 5. memory.jsonl idempotency receipts in canonical `(owner, authority, key)` order.
    for chunk in plan.receipts.chunks(MEMORY_AUX_BATCH) {
        let items = fetch_memory_receipts_batch(client, s, space_id, keys, chunk).await?;
        for item in items {
            deliver(item, None, on_item, channel_tx).await?;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_memory_entries_never_splits_matching_ids() {
        let entries = vec![
            MemoryEntryPlan::Live {
                id: "a".to_owned(),
                lookup: vec![1],
            },
            MemoryEntryPlan::Live {
                id: "b".to_owned(),
                lookup: vec![2],
            },
            MemoryEntryPlan::Tombstone {
                id: "b".to_owned(),
                lookup: vec![3],
            },
            MemoryEntryPlan::Live {
                id: "c".to_owned(),
                lookup: vec![4],
            },
        ];
        let ranges = chunk_memory_entries(&entries, 2);
        assert_eq!(ranges, vec![(0, 3), (3, 4)]);
    }
}
