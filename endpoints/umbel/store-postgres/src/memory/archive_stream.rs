//! Streaming memory archive export and plaintext hashing for `umbel-store-postgres` (phase 6
//! specification, sections 4.9, 6.1 and 6.2; D82, D143, #3702).
//!
//! Replaces full-table `Vec<ArchiveItem>` + `HashMap<(String, u32), ContentHash>` buffering with
//! lightweight cursor-built sorted indexes and bounded chunk fetches (`<= 64` targets per round
//! trip), computing plaintext hashes on the fly only when `content_digest` is requested.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Value, json};
use tokio_postgres::GenericClient;
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_encode};
use umbel_store::memory::{MemoryFlag, format_instant};
use umbel_store::{ContentHash, StoreError, canonical_json};

use crate::archive_stream::cursor_for_each;
use crate::error::map_pg_error;
use crate::mirrors::MemoryRecordMirror;
use crate::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, MemoryAad, MemorySealPart, open_memory_part,
};
use crate::space::{EpochKeyMap, parse_epoch_i64, parse_rev_i64};

use super::codec::{
    CHANGE_SELECT, KEY_SELECT, MARKER_CAPTURE_ERASURE, MARKER_IDEMPOTENCY, MARKER_SELECT,
    MemoryMarkerPayload, OpenedKeyRow, RECORD_COL_COUNT, RECORD_SELECT_ALIASED,
    VERSION_SELECT_ALIASED, decode_memory_flags, is_v1_epoch_envelope, lookup_epoch,
    mirror_requires_v1_envelope, open_marker_row, open_memory_change_row, open_memory_record_row,
    open_memory_version_row, open_pending_mirror, open_pending_record_row,
    open_pending_version_row, open_version_payload_bytes, parse_version_i64,
    try_open_memory_key_row, unwrap_v1_blob_keyed, unwrap_v1_blob_pending,
};

/// Maximum memory targets or marker entries fetched in one chunk during streaming export/digests.
pub(crate) const MEMORY_STREAM_CHUNK: usize = 64;

/// Maximum `memory_changes` rows fetched per keyset page.
pub(crate) const MEMORY_CHANGE_PAGE_SIZE: i64 = 64;

#[derive(Debug, Clone)]
pub(crate) enum MemoryTargetKind {
    Live(Vec<u8>),
    Tombstone(Vec<u8>),
}

/// Lightweight sorted target entry for streaming `ArchiveItem::Memory` (zero body bytes buffered).
#[derive(Debug, Clone)]
pub(crate) struct MemoryTarget {
    pub(crate) record_id: String,
    pub(crate) kind: MemoryTargetKind,
}

/// Lightweight sorted entry for streaming `ArchiveItem::MemoryKey`.
#[derive(Debug, Clone)]
pub(crate) enum MemoryKeyEntry {
    WrappedLookup { id: String, record_lookup: Vec<u8> },
    Keyfile { id: String, store_id: String },
}

impl MemoryKeyEntry {
    fn id(&self) -> &str {
        match self {
            Self::WrappedLookup { id, .. } | Self::Keyfile { id, .. } => id.as_str(),
        }
    }
}

/// Lightweight sorted target entry for streaming `ArchiveItem::MemoryErasure`.
#[derive(Debug, Clone)]
pub(crate) struct ErasureTarget {
    pub(crate) owner: String,
    pub(crate) key_prefix: String,
    pub(crate) record_lookup: Vec<u8>,
}

/// Lightweight sorted target entry for streaming `ArchiveItem::MemoryReceipt`.
#[derive(Debug, Clone)]
pub(crate) struct ReceiptTarget {
    pub(crate) owner: String,
    pub(crate) authority: String,
    pub(crate) key: String,
    pub(crate) record_lookup: Vec<u8>,
}

/// Lightweight sorted indexes built via server-side cursors so payload rows (`sealed_record`,
/// `sealed_version`, `sealed_marker`) are fetched only in bounded chunks during export/digests.
#[derive(Debug, Clone, Default)]
pub(crate) struct MemoryExportIndex {
    pub(crate) targets: Vec<MemoryTarget>,
    pub(crate) keys: Vec<MemoryKeyEntry>,
    pub(crate) erasures: Vec<ErasureTarget>,
    pub(crate) receipts: Vec<ReceiptTarget>,
}

/// Scan lightweight headers/mirrors via PostgreSQL cursors to build sorted memory export indexes
/// without reading `memory_records.sealed_record` or `memory_versions.sealed_version`.
pub(crate) async fn build_memory_export_index<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<MemoryExportIndex, StoreError> {
    let mut lookup_to_id: HashMap<Vec<u8>, String> = HashMap::new();
    let mut key_entries: Vec<MemoryKeyEntry> = Vec::new();

    // 1. Scan `memory_keys` via cursor to learn `record_lookup -> record_id` and wrapped key list.
    let key_sql = format!("SELECT {KEY_SELECT} FROM {s}.memory_keys");
    cursor_for_each(client, "umbel_arc_mkeys", &key_sql, |rows| {
        for kr in &rows {
            let lookup: Vec<u8> = kr.get(0);
            let id = match try_open_memory_key_row(kr, space_id, keys)? {
                OpenedKeyRow::Live { mirror, .. } => mirror.record_id,
                OpenedKeyRow::Pending { mirror, .. } => mirror.record_id,
            };
            lookup_to_id.insert(lookup.clone(), id.clone());
            key_entries.push(MemoryKeyEntry::WrappedLookup {
                id,
                record_lookup: lookup,
            });
        }
        Ok(())
    })
    .await?;

    // 2. Scan `memory_records` headers ONLY (never `sealed_record`) for records with versions.
    let mut targets: Vec<MemoryTarget> = Vec::new();
    let mut emitted_keyfile_ids: HashSet<String> = HashSet::new();
    let rec_hdr_sql = format!(
        "SELECT r.record_lookup, r.epoch, r.aad_version, r.sealed_mirror \
         FROM {s}.memory_records r \
         WHERE EXISTS ( \
             SELECT 1 FROM {s}.memory_versions v \
             WHERE v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
         )"
    );
    cursor_for_each(client, "umbel_arc_mrecs", &rec_hdr_sql, |rows| {
        for row in &rows {
            let rec_lookup: Vec<u8> = row.get(0);
            if let Some(id) = lookup_to_id.get(&rec_lookup) {
                targets.push(MemoryTarget {
                    record_id: id.clone(),
                    kind: MemoryTargetKind::Live(rec_lookup),
                });
            } else {
                let epoch = parse_epoch_i64(row.get(1))?;
                let aad_version: i16 = row.get(2);
                let mirror_blob: Vec<u8> = row.get(3);
                let (ek, _) = lookup_epoch(keys, epoch)?;
                let (rec_mirror, _) = open_pending_mirror::<MemoryRecordMirror>(
                    ek,
                    space_id,
                    epoch,
                    "memory_records",
                    aad_version,
                    &mirror_blob,
                )?;
                let id = rec_mirror.record_id;
                if let Some(store_id) = rec_mirror
                    .meta
                    .as_ref()
                    .and_then(|v| v.get("_archivedKeyfileStoreId"))
                    .and_then(Value::as_str)
                    && emitted_keyfile_ids.insert(id.clone())
                {
                    key_entries.push(MemoryKeyEntry::Keyfile {
                        id: id.clone(),
                        store_id: store_id.to_owned(),
                    });
                }
                targets.push(MemoryTarget {
                    record_id: id,
                    kind: MemoryTargetKind::Live(rec_lookup),
                });
            }
        }
        Ok(())
    })
    .await?;

    // 3. Scan `memory_markers` via cursor for tombstones, capture erasures, and receipts.
    let mut erasures: Vec<ErasureTarget> = Vec::new();
    let mut receipts: Vec<ReceiptTarget> = Vec::new();
    let marker_sql = format!(
        "SELECT {MARKER_SELECT} FROM {s}.memory_markers \
         WHERE kind OPERATOR(pg_catalog.~~) 'tombstone:%' \
            OR kind OPERATOR(pg_catalog.=) '{MARKER_CAPTURE_ERASURE}' \
            OR kind OPERATOR(pg_catalog.=) '{MARKER_IDEMPOTENCY}'"
    );
    cursor_for_each(client, "umbel_arc_mmarks", &marker_sql, |rows| {
        for mrow in &rows {
            let lookup: Vec<u8> = mrow.get(0);
            let (mirror, payload) = open_marker_row(mrow, space_id, keys)?;
            match payload {
                MemoryMarkerPayload::Tombstone { .. } => {
                    targets.push(MemoryTarget {
                        record_id: mirror.record_id,
                        kind: MemoryTargetKind::Tombstone(lookup),
                    });
                }
                MemoryMarkerPayload::CaptureErasure { owner, key_prefix } => {
                    erasures.push(ErasureTarget {
                        owner,
                        key_prefix,
                        record_lookup: lookup,
                    });
                }
                MemoryMarkerPayload::Idempotency {
                    owner,
                    authority,
                    key,
                    ..
                } => {
                    receipts.push(ReceiptTarget {
                        owner,
                        authority,
                        key,
                        record_lookup: lookup,
                    });
                }
                MemoryMarkerPayload::EraseTarget { .. } => {}
            }
        }
        Ok(())
    })
    .await?;

    targets.sort_by(|a, b| {
        let a_kind = matches!(a.kind, MemoryTargetKind::Tombstone(_));
        let b_kind = matches!(b.kind, MemoryTargetKind::Tombstone(_));
        a.record_id.cmp(&b.record_id).then(a_kind.cmp(&b_kind))
    });
    key_entries.sort_by(|a, b| a.id().cmp(b.id()));
    erasures.sort_by(|a, b| {
        a.owner
            .cmp(&b.owner)
            .then_with(|| a.key_prefix.cmp(&b.key_prefix))
    });
    receipts.sort_by(|a, b| {
        a.owner
            .cmp(&b.owner)
            .then_with(|| a.authority.cmp(&b.authority))
            .then_with(|| a.key.cmp(&b.key))
    });

    Ok(MemoryExportIndex {
        targets,
        keys: key_entries,
        erasures,
        receipts,
    })
}

/// Partition `targets` into bounded chunks of approximately `MEMORY_STREAM_CHUNK` entries without
/// splitting identical `record_id` runs across chunk boundaries (preserving strict global sort
/// order when each chunk is sorted by [`ArchiveItem::sort_key`]).
pub(crate) fn target_chunk_bounds(targets: &[MemoryTarget]) -> Vec<(usize, usize)> {
    let mut bounds = Vec::new();
    let mut start = 0usize;
    while start < targets.len() {
        let mut end = (start + MEMORY_STREAM_CHUNK).min(targets.len());
        while end < targets.len() && targets[end].record_id == targets[end - 1].record_id {
            end += 1;
        }
        bounds.push((start, end));
        start = end;
    }
    bounds
}

/// Fetch and decode one bounded chunk of [`ArchiveItem::Memory`] items (plus optional plaintext
/// content hashes ONLY when `compute_plaintext_hashes` is `true`).
pub(crate) async fn fetch_memory_chunk<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    targets: &[MemoryTarget],
    compute_plaintext_hashes: bool,
) -> Result<Vec<(ArchiveItem, Option<ContentHash>)>, StoreError> {
    if targets.is_empty() {
        return Ok(Vec::new());
    }

    let mut live_lookups: Vec<Vec<u8>> = Vec::new();
    let mut tomb_lookups: Vec<Vec<u8>> = Vec::new();
    for target in targets {
        match &target.kind {
            MemoryTargetKind::Live(lk) => live_lookups.push(lk.clone()),
            MemoryTargetKind::Tombstone(lk) => tomb_lookups.push(lk.clone()),
        }
    }

    let mut out: Vec<(ArchiveItem, Option<ContentHash>)> = Vec::with_capacity(targets.len());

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
        let mut chunk_keys: HashMap<Vec<u8>, Option<DataKey>> =
            HashMap::with_capacity(key_rows.len());
        for kr in &key_rows {
            let lookup: Vec<u8> = kr.get(0);
            match try_open_memory_key_row(kr, space_id, keys)? {
                OpenedKeyRow::Live { rk, .. } => {
                    chunk_keys.insert(lookup, Some(rk));
                }
                OpenedKeyRow::Pending { .. } => {
                    chunk_keys.insert(lookup, None);
                }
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
            let rec_lookup: Vec<u8> = row.get(0);
            let rec_mirror_blob: Vec<u8> = row.get(21);
            let ver_mirror_blob: Vec<u8> = row.get(RECORD_COL_COUNT + 16);

            let (rec, ver, rk_opt) = if let Some(Some(rk)) = chunk_keys.get(&rec_lookup) {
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

            // Unwrap any padded AD v1 storage envelope so exported archives carry verbatim AD v1
            // bytes and omit `sealed.version` when the original embedded version payload was empty.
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

            out.push((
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
            ));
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

/// Fetch and decode one bounded chunk of [`ArchiveItem::MemoryKey`] items in canonical `id` order.
pub(crate) async fn fetch_memory_key_chunk<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    entries: &[MemoryKeyEntry],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    let mut lookups: Vec<Vec<u8>> = Vec::new();
    let mut out: Vec<ArchiveItem> = Vec::with_capacity(entries.len());
    for entry in entries {
        match entry {
            MemoryKeyEntry::WrappedLookup { record_lookup, .. } => {
                lookups.push(record_lookup.clone());
            }
            MemoryKeyEntry::Keyfile { id, store_id } => {
                out.push(ArchiveItem::MemoryKey {
                    id: id.clone(),
                    key: ArchiveMemoryKey::Keyfile {
                        store_id: store_id.clone(),
                    },
                });
            }
        }
    }
    if !lookups.is_empty() {
        let key_rows = client
            .query(
                &format!(
                    "SELECT {KEY_SELECT} FROM {s}.memory_keys \
                     WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        for kr in &key_rows {
            match try_open_memory_key_row(kr, space_id, keys)? {
                OpenedKeyRow::Live {
                    mirror,
                    epoch,
                    wrapped_key,
                    ..
                } => {
                    out.push(ArchiveItem::MemoryKey {
                        id: mirror.record_id,
                        key: ArchiveMemoryKey::Wrapped {
                            epoch,
                            wrapped: base64url_encode(&wrapped_key),
                        },
                    });
                }
                OpenedKeyRow::Pending {
                    mirror,
                    wrapped_key,
                    ..
                } => {
                    out.push(ArchiveItem::MemoryKey {
                        id: mirror.record_id,
                        key: ArchiveMemoryKey::Wrapped {
                            epoch: mirror.source_epoch,
                            wrapped: base64url_encode(&wrapped_key),
                        },
                    });
                }
            }
        }
    }
    out.sort_by_key(ArchiveItem::sort_key);
    Ok(out)
}

/// Fetch one keyset-paginated page of [`ArchiveItem::MemoryChange`] rows in ascending `rev` order.
pub(crate) async fn fetch_memory_changes_page<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    after_rev: i64,
    limit: i64,
) -> Result<(Vec<ArchiveItem>, Option<i64>), StoreError> {
    let rows = client
        .query(
            &format!(
                "SELECT {CHANGE_SELECT} FROM {s}.memory_changes \
                 WHERE rev OPERATOR(pg_catalog.>) $1 \
                 ORDER BY rev ASC \
                 LIMIT $2"
            ),
            &[&after_rev, &limit],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut out = Vec::with_capacity(rows.len());
    let mut last_rev: Option<i64> = None;
    for crow in &rows {
        let rev_i64: i64 = crow.get(0);
        last_rev = Some(rev_i64);
        let (ch, mirror, payload) = open_memory_change_row(crow, space_id, keys)?;
        let access = (!mirror.access.is_empty()).then_some(mirror.access);
        let owner = (!mirror.owner.is_empty()).then_some(mirror.owner);
        let exported_bytes = payload.archived_bytes.unwrap_or(mirror.bytes);
        out.push(ArchiveItem::MemoryChange {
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
    Ok((out, last_rev))
}

/// Fetch and decode one bounded chunk of [`ArchiveItem::MemoryErasure`] items.
pub(crate) async fn fetch_memory_erasures_chunk<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    targets: &[ErasureTarget],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let lookups: Vec<Vec<u8>> = targets.iter().map(|t| t.record_lookup.clone()).collect();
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
    let mut out = Vec::with_capacity(rows.len());
    for mrow in &rows {
        let (mirror, payload) = open_marker_row(mrow, space_id, keys)?;
        if let MemoryMarkerPayload::CaptureErasure { owner, key_prefix } = payload {
            out.push(ArchiveItem::MemoryErasure {
                owner,
                key_prefix,
                erased_at: format_instant(mirror.created_at),
                trace_id: mirror.trace_id,
            });
        }
    }
    out.sort_by_key(ArchiveItem::sort_key);
    Ok(out)
}

/// Fetch and decode one bounded chunk of [`ArchiveItem::MemoryReceipt`] items.
pub(crate) async fn fetch_memory_receipts_chunk<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    targets: &[ReceiptTarget],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let lookups: Vec<Vec<u8>> = targets.iter().map(|t| t.record_lookup.clone()).collect();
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
    let mut out = Vec::with_capacity(rows.len());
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
            out.push(ArchiveItem::MemoryReceipt {
                owner,
                authority,
                key,
                rev,
                at: format_instant(mirror.created_at),
                receipt,
            });
        }
    }
    out.sort_by_key(ArchiveItem::sort_key);
    Ok(out)
}

/// Stream all memory archive items (`Memory`, `MemoryKey`, `MemoryChange`, `MemoryErasure`,
/// `MemoryReceipt`) in canonical order directly to `on_item`, buffering only one bounded chunk at
/// a time.
pub(crate) async fn stream_memory_items_on_client<C, F>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    include_keys: bool,
    compute_plaintext_hashes: bool,
    mut on_item: F,
) -> Result<(), StoreError>
where
    C: GenericClient + Sync,
    F: FnMut(ArchiveItem, Option<ContentHash>) -> Result<(), StoreError>,
{
    let index = build_memory_export_index(client, s, space_id, keys).await?;

    for (start, end) in target_chunk_bounds(&index.targets) {
        let chunk = fetch_memory_chunk(
            client,
            s,
            space_id,
            keys,
            &index.targets[start..end],
            compute_plaintext_hashes,
        )
        .await?;
        for (item, plain_hash) in chunk {
            on_item(item, plain_hash)?;
        }
    }

    if include_keys {
        for chunk in index.keys.chunks(MEMORY_STREAM_CHUNK) {
            let items = fetch_memory_key_chunk(client, s, space_id, keys, chunk).await?;
            for item in items {
                on_item(item, None)?;
            }
        }
    }

    let mut after_rev = 0i64;
    loop {
        let (items, last_rev) = fetch_memory_changes_page(
            client,
            s,
            space_id,
            keys,
            after_rev,
            MEMORY_CHANGE_PAGE_SIZE,
        )
        .await?;
        if items.is_empty() {
            break;
        }
        for item in items {
            on_item(item, None)?;
        }
        let Some(next) = last_rev else {
            break;
        };
        after_rev = next;
    }

    for chunk in index.erasures.chunks(MEMORY_STREAM_CHUNK) {
        let items = fetch_memory_erasures_chunk(client, s, space_id, keys, chunk).await?;
        for item in items {
            on_item(item, None)?;
        }
    }

    for chunk in index.receipts.chunks(MEMORY_STREAM_CHUNK) {
        let items = fetch_memory_receipts_chunk(client, s, space_id, keys, chunk).await?;
        for item in items {
            on_item(item, None)?;
        }
    }

    Ok(())
}
