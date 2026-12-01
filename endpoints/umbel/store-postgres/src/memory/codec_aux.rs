//! Auxiliary memory table codecs: `memory_changes`, `memory_markers`,
//! `memory_erase_requests`, `memory_erasure_outbox`, and batch `memory_keys` loaders.

use tokio_postgres::Row;
use umbel_store::memory::{EraseDryRun, EraseRequest, MemoryChange, MemoryChangeKind};
use umbel_store::outbox::ErasureNotice;
use umbel_store::{Millis, Rev, StoreError};

use crate::mirrors::{
    MemoryChangeMirror, MemoryEraseRequestMirror, MemoryErasureOutboxMirror, MemoryKeyMirror,
    MemoryMarkerMirror, MemoryRecordMirror, MemoryRecordRowColumns, MemoryVersionMirror,
    MemoryVersionRowColumns,
};
use crate::seal::{
    AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, PaddingBucket, ValueAad,
    access_lookups, canonical_access_tokens, encode_hex, fill_random, lookup_value, open_mirror,
    open_value, seal_mirror, seal_value, unwrap_data_key, wrap_data_key,
};
use crate::space::{EpochKeyMap, parse_rev_i64, rev_to_i64};

use super::codec::{
    DRY_RUN_REQUEST_PREFIX, KEY_SELECT, MARKER_ERASE_TARGET, MemoryChangePayload,
    MemoryErasePayload, MemoryMarkerPayload, MemoryOutboxPayload, MemoryRecordExtra,
    MemoryVersionExtra, OpenedKeyRow, OpenedRecordRow, OpenedVersionRow, all_epoch_lookups,
    change_kind_str, epoch_to_i64, lookup_epoch, open_pending_mirror, parse_change_kind,
    parse_epoch_i64, parse_version_i64, plan_hash_bytes, try_open_memory_key_row,
};

// memory_changes / memory_markers / memory_erase_requests / memory_erasure_outbox
// ---------------------------------------------------------------------------

pub(crate) struct SealedMemoryChangeRow {
    pub(crate) rev: i64,
    pub(crate) kind: String,
    pub(crate) epoch_i64: i64,
    pub(crate) record_lookup: Vec<u8>,
    pub(crate) record_version: i64,
    pub(crate) owner_lookup: Vec<u8>,
    pub(crate) trace_id: Option<String>,
    pub(crate) at: i64,
    pub(crate) bytes: i64,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_change: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_memory_change_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    rev: Rev,
    kind: MemoryChangeKind,
    record_id: &str,
    record_version: u32,
    owner: &str,
    trace_id: Option<String>,
    at: Millis,
    bytes: u64,
    access: &[String],
    payload: &MemoryChangePayload,
) -> Result<SealedMemoryChangeRow, StoreError> {
    let rev_i64 = rev_to_i64(rev)?;
    let bytes_i64 = i64::try_from(bytes)
        .map_err(|_| StoreError::TooLarge(format!("memory bytes {bytes} overflows i64")))?;
    let canonical = canonical_access_tokens(access);
    let record_lookup = lookup_value(lk, LookupDomain::MemoryRecord, record_id.as_bytes());
    let owner_lookup = lookup_value(lk, LookupDomain::Owner, owner.as_bytes());
    let access_l = access_lookups(lk, &canonical);
    let dk = DataKey::generate()?;
    let wrapped_key = wrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_changes",
        &rev_i64.to_be_bytes(),
        &dk,
    )?;
    let payload_bytes = serde_json::to_vec(payload)
        .map_err(|e| StoreError::Corrupt(format!("memory change payload json: {e}")))?;
    let sealed_change = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_changes",
            row_id: &rev_i64.to_string(),
            rev,
            column: "sealed_change",
        },
        &payload_bytes,
        PaddingBucket::Content,
    )?;
    let mirror = MemoryChangeMirror {
        rev: rev_i64,
        kind: change_kind_str(kind).to_owned(),
        record_id: record_id.to_owned(),
        record_version: i64::from(record_version),
        owner: owner.to_owned(),
        trace_id: trace_id.clone(),
        at,
        bytes: bytes_i64,
        access: canonical,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "memory_changes", AAD_VERSION_V2, &mirror)?;
    Ok(SealedMemoryChangeRow {
        rev: rev_i64,
        kind: mirror.kind,
        epoch_i64: epoch_to_i64(epoch)?,
        record_lookup,
        record_version: mirror.record_version,
        owner_lookup,
        trace_id,
        at,
        bytes: bytes_i64,
        access: access_l,
        wrapped_key,
        sealed_change,
        sealed_mirror,
    })
}

pub(crate) fn open_memory_change_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(MemoryChange, MemoryChangeMirror, MemoryChangePayload), StoreError> {
    let rev_i64: i64 = row.get(0);
    let kind: String = row.get(1);
    let epoch = parse_epoch_i64(row.get(2))?;
    let record_lookup: Vec<u8> = row.get(3);
    let record_version: i64 = row.get(4);
    let owner_lookup: Vec<u8> = row.get(5);
    let trace_id: Option<String> = row.get(6);
    let at: i64 = row.get(7);
    let bytes: i64 = row.get(8);
    let access: Vec<Vec<u8>> = row.get(9);
    let wrapped_key: Vec<u8> = row.get(10);
    let sealed_change: Vec<u8> = row.get(11);
    let sealed_mirror: Vec<u8> = row.get(12);

    let (ek, lk) = lookup_epoch(keys, epoch)?;
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_changes",
        &rev_i64.to_be_bytes(),
        &wrapped_key,
    )?;
    let (mirror, _) = open_mirror::<MemoryChangeMirror>(
        &dk,
        space_id,
        "memory_changes",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(
        lk,
        rev_i64,
        &kind,
        &record_lookup,
        record_version,
        &owner_lookup,
        trace_id.as_deref(),
        at,
        bytes,
        &access,
    )?;
    let rev = parse_rev_i64(rev_i64)?;
    let plain = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_changes",
            row_id: &rev_i64.to_string(),
            rev,
            column: "sealed_change",
        },
        &sealed_change,
        PaddingBucket::Content,
    )?;
    let payload: MemoryChangePayload = serde_json::from_slice(&plain)
        .map_err(|e| StoreError::Corrupt(format!("memory_changes payload json: {e}")))?;
    let change = MemoryChange {
        rev,
        kind: parse_change_kind(&mirror.kind)?,
        id: mirror.record_id.clone(),
        record_version: parse_version_i64(mirror.record_version)?,
        trace_id: mirror.trace_id.clone(),
        at: mirror.at,
        principal: payload.principal.clone(),
    };
    Ok((change, mirror, payload))
}

pub(crate) struct SealedMarkerRow {
    pub(crate) record_lookup: Vec<u8>,
    pub(crate) kind: String,
    pub(crate) epoch_i64: i64,
    pub(crate) created_at: i64,
    pub(crate) trace_id: Option<String>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_marker: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_marker_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    record_id: &str,
    kind: &str,
    created_at: Millis,
    trace_id: Option<String>,
    payload: &MemoryMarkerPayload,
) -> Result<SealedMarkerRow, StoreError> {
    let record_lookup = lookup_value(lk, LookupDomain::MemoryRecord, record_id.as_bytes());
    let dk = DataKey::generate()?;
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "memory_markers", &record_lookup, &dk)?;
    let payload_bytes = serde_json::to_vec(payload)
        .map_err(|e| StoreError::Corrupt(format!("marker payload json: {e}")))?;
    let sealed_marker = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_markers",
            row_id: record_id,
            rev: 0,
            column: "sealed_marker",
        },
        &payload_bytes,
        PaddingBucket::Content,
    )?;
    let mirror = MemoryMarkerMirror {
        record_id: record_id.to_owned(),
        kind: kind.to_owned(),
        created_at,
        trace_id: trace_id.clone(),
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "memory_markers", AAD_VERSION_V2, &mirror)?;
    Ok(SealedMarkerRow {
        record_lookup,
        kind: mirror.kind,
        epoch_i64: epoch_to_i64(epoch)?,
        created_at,
        trace_id,
        wrapped_key,
        sealed_marker,
        sealed_mirror,
    })
}

pub(crate) fn open_marker_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(MemoryMarkerMirror, MemoryMarkerPayload), StoreError> {
    let record_lookup: Vec<u8> = row.get(0);
    let kind: String = row.get(1);
    let epoch = parse_epoch_i64(row.get(2))?;
    let created_at: i64 = row.get(3);
    let trace_id: Option<String> = row.get(4);
    let wrapped_key: Vec<u8> = row.get(5);
    let sealed_marker: Vec<u8> = row.get(6);
    let sealed_mirror: Vec<u8> = row.get(7);

    let (ek, lk) = lookup_epoch(keys, epoch)?;
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_markers",
        &record_lookup,
        &wrapped_key,
    )?;
    let (mirror, _) = open_mirror::<MemoryMarkerMirror>(
        &dk,
        space_id,
        "memory_markers",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(lk, &record_lookup, &kind, created_at, trace_id.as_deref())?;
    let plain = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_markers",
            row_id: &mirror.record_id,
            rev: 0,
            column: "sealed_marker",
        },
        &sealed_marker,
        PaddingBucket::Content,
    )?;
    let payload: MemoryMarkerPayload = serde_json::from_slice(&plain)
        .map_err(|e| StoreError::Corrupt(format!("memory_markers payload json: {e}")))?;
    Ok((mirror, payload))
}

pub(crate) struct SealedEraseRequestRow {
    pub(crate) request_id: String,
    pub(crate) target_lookup: Vec<u8>,
    pub(crate) plan_hash: Vec<u8>,
    pub(crate) epoch_i64: i64,
    pub(crate) created_at: i64,
    pub(crate) expires_at: i64,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_eraser: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_erase_request_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    request_id: &str,
    target: &str,
    plan: &str,
    created_at: Millis,
    expires_at: Millis,
    payload: &MemoryErasePayload,
) -> Result<SealedEraseRequestRow, StoreError> {
    let target_lookup = lookup_value(lk, LookupDomain::Owner, target.as_bytes());
    let plan_hash = plan_hash_bytes(plan);
    let dk = DataKey::generate()?;
    let wrapped_key = wrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_erase_requests",
        request_id.as_bytes(),
        &dk,
    )?;
    let payload_bytes = serde_json::to_vec(payload)
        .map_err(|e| StoreError::Corrupt(format!("erase request payload json: {e}")))?;
    let sealed_eraser = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_erase_requests",
            row_id: request_id,
            rev: 0,
            column: "sealed_eraser",
        },
        &payload_bytes,
        PaddingBucket::Content,
    )?;
    let mirror = MemoryEraseRequestMirror {
        request_id: request_id.to_owned(),
        target: target.to_owned(),
        plan_hash_hex: encode_hex(&plan_hash),
        created_at,
        expires_at,
    };
    let (sealed_mirror, _) = seal_mirror(
        &dk,
        space_id,
        "memory_erase_requests",
        AAD_VERSION_V2,
        &mirror,
    )?;
    Ok(SealedEraseRequestRow {
        request_id: mirror.request_id,
        target_lookup,
        plan_hash,
        epoch_i64: epoch_to_i64(epoch)?,
        created_at,
        expires_at,
        wrapped_key,
        sealed_eraser,
        sealed_mirror,
    })
}

pub(crate) fn open_erase_request_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(MemoryEraseRequestMirror, MemoryErasePayload), StoreError> {
    let request_id: String = row.get(0);
    let target_lookup: Vec<u8> = row.get(1);
    let plan_hash: Vec<u8> = row.get(2);
    let epoch = parse_epoch_i64(row.get(3))?;
    let created_at: i64 = row.get(4);
    let expires_at: i64 = row.get(5);
    let wrapped_key: Vec<u8> = row.get(6);
    let sealed_eraser: Vec<u8> = row.get(7);
    let sealed_mirror: Vec<u8> = row.get(8);

    let (ek, lk) = lookup_epoch(keys, epoch)?;
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_erase_requests",
        request_id.as_bytes(),
        &wrapped_key,
    )?;
    let (mirror, _) = open_mirror::<MemoryEraseRequestMirror>(
        &dk,
        space_id,
        "memory_erase_requests",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(
        lk,
        &request_id,
        &target_lookup,
        &plan_hash,
        created_at,
        expires_at,
    )?;
    let plain = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_erase_requests",
            row_id: &mirror.request_id,
            rev: 0,
            column: "sealed_eraser",
        },
        &sealed_eraser,
        PaddingBucket::Content,
    )?;
    let payload: MemoryErasePayload = serde_json::from_slice(&plain)
        .map_err(|e| StoreError::Corrupt(format!("erase request payload json: {e}")))?;
    Ok((mirror, payload))
}

pub(crate) fn erase_request_from_opened(
    mirror: MemoryEraseRequestMirror,
    payload: MemoryErasePayload,
) -> Result<EraseRequest, StoreError> {
    let MemoryErasePayload::Request { first, plan } = payload else {
        return Err(StoreError::Corrupt(
            "expected erase request payload, found dry-run".to_owned(),
        ));
    };
    Ok(EraseRequest {
        id: mirror.request_id,
        target: mirror.target,
        plan,
        first,
        at: mirror.created_at,
        expires_at: mirror.expires_at,
    })
}

pub(crate) fn erase_dry_run_matches(
    mirror: &MemoryEraseRequestMirror,
    payload: &MemoryErasePayload,
    eraser: &str,
    target: &str,
    plan: &str,
) -> bool {
    matches!(
        payload,
        MemoryErasePayload::DryRun { eraser: e, plan: p }
            if e == eraser && p == plan && mirror.target == target
    )
}

pub(crate) fn random_dry_run_id() -> Result<String, StoreError> {
    let mut bytes = [0u8; 10];
    fill_random(&mut bytes)?;
    Ok(format!("{DRY_RUN_REQUEST_PREFIX}{}", encode_hex(&bytes)))
}

pub(crate) fn erase_dry_run_to_payload(run: &EraseDryRun) -> MemoryErasePayload {
    MemoryErasePayload::DryRun {
        eraser: run.eraser.clone(),
        plan: run.plan.clone(),
    }
}

pub(crate) struct SealedOutboxRow {
    pub(crate) seq: i64,
    pub(crate) instance_id: String,
    pub(crate) epoch_i64: i64,
    pub(crate) created_at: i64,
    pub(crate) swept_at: Option<i64>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_notice: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_outbox_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    seq: i64,
    instance_id: &str,
    created_at: Millis,
    swept_at: Option<i64>,
    payload: &MemoryOutboxPayload,
) -> Result<SealedOutboxRow, StoreError> {
    let dk = DataKey::generate()?;
    let wrapped_key = wrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_erasure_outbox",
        &seq.to_be_bytes(),
        &dk,
    )?;
    let payload_bytes = serde_json::to_vec(payload)
        .map_err(|e| StoreError::Corrupt(format!("outbox payload json: {e}")))?;
    let sealed_notice = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_erasure_outbox",
            row_id: &seq.to_string(),
            rev: 0,
            column: "sealed_notice",
        },
        &payload_bytes,
        PaddingBucket::Content,
    )?;
    let mirror = MemoryErasureOutboxMirror {
        seq,
        instance_id: instance_id.to_owned(),
        created_at,
        swept_at,
    };
    let (sealed_mirror, _) = seal_mirror(
        &dk,
        space_id,
        "memory_erasure_outbox",
        AAD_VERSION_V2,
        &mirror,
    )?;
    Ok(SealedOutboxRow {
        seq,
        instance_id: mirror.instance_id,
        epoch_i64: epoch_to_i64(epoch)?,
        created_at,
        swept_at,
        wrapped_key,
        sealed_notice,
        sealed_mirror,
    })
}

pub(crate) fn open_outbox_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(MemoryErasureOutboxMirror, MemoryOutboxPayload), StoreError> {
    let seq: i64 = row.get(0);
    let instance_id: String = row.get(1);
    let epoch = parse_epoch_i64(row.get(2))?;
    let created_at: i64 = row.get(3);
    let swept_at: Option<i64> = row.get(4);
    let wrapped_key: Vec<u8> = row.get(5);
    let sealed_notice: Vec<u8> = row.get(6);
    let sealed_mirror: Vec<u8> = row.get(7);

    let (ek, _) = lookup_epoch(keys, epoch)?;
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_erasure_outbox",
        &seq.to_be_bytes(),
        &wrapped_key,
    )?;
    let (mirror, _) = open_mirror::<MemoryErasureOutboxMirror>(
        &dk,
        space_id,
        "memory_erasure_outbox",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(seq, &instance_id, created_at, swept_at)?;
    let plain = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_erasure_outbox",
            row_id: &seq.to_string(),
            rev: 0,
            column: "sealed_notice",
        },
        &sealed_notice,
        PaddingBucket::Content,
    )?;
    let payload: MemoryOutboxPayload = serde_json::from_slice(&plain)
        .map_err(|e| StoreError::Corrupt(format!("outbox payload json: {e}")))?;
    Ok((mirror, payload))
}

pub(crate) fn notice_from_outbox(
    mirror: MemoryErasureOutboxMirror,
    payload: MemoryOutboxPayload,
) -> Result<ErasureNotice, StoreError> {
    let MemoryOutboxPayload::Notice { ids, at } = payload else {
        return Err(StoreError::Corrupt(
            "expected outbox notice payload, found progress cursor".to_owned(),
        ));
    };
    Ok(ErasureNotice {
        seq: mirror.seq,
        ids,
        at,
    })
}

/// Read all live-epoch keys for `record_lookups` in a single `SELECT` on `memory_keys`, returning
/// a map keyed by `record_lookup` bytes -> `(MemoryKeyMirror, epoch, DataKey)`.
///
/// Legitimately pending/unreadable rows (valid epoch-sealed pending mirror) are omitted from the
/// returned map; any tampered key row (including a non-live `epoch` column, since callers load
/// `keys ⊇ head.live_epochs` and pending key rows sit at a live epoch) fails closed.
pub(crate) async fn load_keys_by_lookup(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    record_lookups: &[Vec<u8>],
) -> Result<std::collections::HashMap<Vec<u8>, (MemoryKeyMirror, u64, DataKey)>, StoreError> {
    load_keys_by_lookup_inner(tx, schema, space_id, keys, record_lookups, None).await
}

/// Reader-scoped variant of [`load_keys_by_lookup`] that explicitly binds
/// `access OPERATOR(pg_catalog.&&) $2` in SQL independent of RLS (§4.5).
pub(crate) async fn load_keys_by_lookup_for_reader(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    record_lookups: &[Vec<u8>],
    reader_tokens: &[Vec<u8>],
) -> Result<std::collections::HashMap<Vec<u8>, (MemoryKeyMirror, u64, DataKey)>, StoreError> {
    if reader_tokens.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    load_keys_by_lookup_inner(
        tx,
        schema,
        space_id,
        keys,
        record_lookups,
        Some(reader_tokens),
    )
    .await
}

async fn load_keys_by_lookup_inner(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    record_lookups: &[Vec<u8>],
    reader_tokens: Option<&[Vec<u8>]>,
) -> Result<std::collections::HashMap<Vec<u8>, (MemoryKeyMirror, u64, DataKey)>, StoreError> {
    let mut out = std::collections::HashMap::with_capacity(record_lookups.len());
    if record_lookups.is_empty() {
        return Ok(out);
    }
    let rows = if let Some(rdr) = reader_tokens {
        tx.query(
            &format!(
                "SELECT {KEY_SELECT} FROM {schema}.memory_keys \
                 WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1) \
                   AND access OPERATOR(pg_catalog.&&) $2"
            ),
            &[&record_lookups, &rdr],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?
    } else {
        tx.query(
            &format!(
                "SELECT {KEY_SELECT} FROM {schema}.memory_keys \
                 WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&record_lookups],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?
    };
    for row in rows {
        let lookup: Vec<u8> = row.get(0);
        match try_open_memory_key_row(&row, space_id, keys) {
            Ok(OpenedKeyRow::Live {
                mirror, epoch, rk, ..
            }) => {
                out.insert(lookup, (mirror, epoch, rk));
            }
            Ok(OpenedKeyRow::Pending { .. }) => {}
            Err(StoreError::EpochMissing { epoch }) => {
                return Err(StoreError::Corrupt(format!(
                    "memory_keys row references non-live epoch {epoch}"
                )));
            }
            Err(err) => return Err(err),
        }
    }
    Ok(out)
}

/// Find a single record's live key row across all live epochs, returning `None` if absent or
/// legitimately pending/unreadable, and failing closed on tampered key rows (including a non-live
/// `epoch` column).
pub(crate) async fn find_key_for_record(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    record_id: &str,
) -> Result<Option<(Vec<u8>, MemoryKeyMirror, u64, DataKey)>, StoreError> {
    let lookups = all_epoch_lookups(
        keys,
        live_epochs,
        LookupDomain::MemoryRecord,
        record_id.as_bytes(),
    )?;
    let rows = tx
        .query(
            &format!(
                "SELECT {KEY_SELECT} FROM {schema}.memory_keys \
                 WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;
    for row in rows {
        let lookup: Vec<u8> = row.get(0);
        match try_open_memory_key_row(&row, space_id, keys) {
            Ok(OpenedKeyRow::Live {
                mirror, epoch, rk, ..
            }) => {
                if mirror.record_id == record_id {
                    return Ok(Some((lookup, mirror, epoch, rk)));
                }
            }
            Ok(OpenedKeyRow::Pending { .. }) => {}
            Err(StoreError::EpochMissing { .. }) => {
                return Err(StoreError::SealInvalid {
                    id: record_id.to_owned(),
                });
            }
            Err(err) => return Err(err),
        }
    }
    Ok(None)
}

/// Upsert a `memory_markers` row on `current_epoch`, first deleting any stale row for the same
/// logical `(record_id, kind)` across all `live_epochs` so epoch rotation never hits a primary-key
/// collision on duplicate logical markers.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn upsert_marker_across_epochs(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    current_epoch: u64,
    record_id: &str,
    kind: &str,
    created_at: Millis,
    trace_id: Option<String>,
    payload: &MemoryMarkerPayload,
) -> Result<(), StoreError> {
    let old_lookups = all_epoch_lookups(
        keys,
        live_epochs,
        LookupDomain::MemoryRecord,
        record_id.as_bytes(),
    )?;
    tx.execute(
        &format!(
            "DELETE FROM {schema}.memory_markers \
             WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1) \
               AND kind OPERATOR(pg_catalog.=) $2"
        ),
        &[&old_lookups, &kind],
    )
    .await
    .map_err(|e| crate::error::map_pg_error(&e))?;

    let (ek_cur, lk_cur) = lookup_epoch(keys, current_epoch)?;
    let sealed = seal_marker_row(
        space_id,
        current_epoch,
        ek_cur,
        lk_cur,
        record_id,
        kind,
        created_at,
        trace_id,
        payload,
    )?;
    tx.execute(
        &format!(
            "INSERT INTO {schema}.memory_markers \
             (record_lookup, kind, epoch, created_at, trace_id, wrapped_key, sealed_marker, \
              sealed_mirror) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
        ),
        &[
            &sealed.record_lookup,
            &sealed.kind,
            &sealed.epoch_i64,
            &sealed.created_at,
            &sealed.trace_id,
            &sealed.wrapped_key,
            &sealed.sealed_marker,
            &sealed.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| crate::error::map_pg_error(&e))?;
    Ok(())
}

/// Upsert the epoch-sealed blind-erasure target marker carrying all authenticated metadata needed
/// for keyless blind planning and commit (`record_id`, `owner`, `latest_version`, `access`,
/// `capture_key`, `agent_id`).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn upsert_erase_target_marker(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    current_epoch: u64,
    record_id: &str,
    owner: &str,
    latest_version: u32,
    access: &[String],
    capture_key: Option<&str>,
    agent_id: Option<&str>,
    at: Millis,
) -> Result<(), StoreError> {
    let marker_id = super::codec::erase_target_marker_id(record_id);
    upsert_marker_across_epochs(
        tx,
        schema,
        space_id,
        keys,
        live_epochs,
        current_epoch,
        &marker_id,
        MARKER_ERASE_TARGET,
        at,
        None,
        &MemoryMarkerPayload::EraseTarget {
            record_id: record_id.to_owned(),
            owner: owner.to_owned(),
            latest_version,
            access: access.to_vec(),
            capture_key: capture_key.map(str::to_owned),
            agent_id: agent_id.map(str::to_owned),
        },
    )
    .await
}

/// Delete a record's blind-erasure target marker across all `live_epochs`.
pub(crate) async fn delete_erase_target_marker(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    record_id: &str,
) -> Result<(), StoreError> {
    let marker_id = super::codec::erase_target_marker_id(record_id);
    let lookups = all_epoch_lookups(
        keys,
        live_epochs,
        LookupDomain::MemoryRecord,
        marker_id.as_bytes(),
    )?;
    tx.execute(
        &format!(
            "DELETE FROM {schema}.memory_markers \
             WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1) \
               AND kind OPERATOR(pg_catalog.=) $2"
        ),
        &[&lookups, &MARKER_ERASE_TARGET],
    )
    .await
    .map_err(|e| crate::error::map_pg_error(&e))?;
    Ok(())
}

/// Open and verify an epoch-sealed pending `memory_records` row (no per-record key needed).
pub(crate) fn open_pending_record_row(
    row: &Row,
    off: usize,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedRecordRow, StoreError> {
    let record_lookup: Vec<u8> = row.get(off);
    let partition_id: Vec<u8> = row.get(off + 1);
    let epoch = parse_epoch_i64(row.get(off + 2))?;
    let class: String = row.get(off + 3);
    let owner_lookup: Vec<u8> = row.get(off + 4);
    let project_lookup: Option<Vec<u8>> = row.get(off + 5);
    let agent_id_lookup: Option<Vec<u8>> = row.get(off + 6);
    let agent_lookup: Option<Vec<u8>> = row.get(off + 7);
    let session_lookup: Option<Vec<u8>> = row.get(off + 8);
    let capture_key_lookup: Option<Vec<u8>> = row.get(off + 9);
    let content_hash_lookup: Option<Vec<u8>> = row.get(off + 10);
    let tags: Vec<Vec<u8>> = row.get(off + 11);
    let flags: i32 = row.get(off + 12);
    let flagged: bool = row.get(off + 13);
    let expires_at: i64 = row.get(off + 14);
    let created_rev: i64 = row.get(off + 15);
    let stored_bytes: i64 = row.get(off + 16);
    let sensitivity: String = row.get(off + 17);
    let aad_version: i16 = row.get(off + 18);
    let access: Vec<Vec<u8>> = row.get(off + 19);
    let sealed_record: Vec<u8> = row.get(off + 20);
    let sealed_mirror: Vec<u8> = row.get(off + 21);

    let (ek, lk) = lookup_epoch(keys, epoch)?;
    let (mirror, mirror_sha256) = open_pending_mirror::<MemoryRecordMirror>(
        ek,
        space_id,
        epoch,
        "memory_records",
        aad_version,
        &sealed_mirror,
    )?;
    let cols = MemoryRecordRowColumns {
        record_lookup: &record_lookup,
        partition_id: &partition_id,
        class: &class,
        owner_lookup: &owner_lookup,
        project_lookup: project_lookup.as_deref(),
        agent_id_lookup: agent_id_lookup.as_deref(),
        agent_lookup: agent_lookup.as_deref(),
        session_lookup: session_lookup.as_deref(),
        capture_key_lookup: capture_key_lookup.as_deref(),
        content_hash_lookup: content_hash_lookup.as_deref(),
        tags: &tags,
        flags,
        flagged,
        expires_at,
        created_rev,
        stored_bytes,
        sensitivity: &sensitivity,
        aad_version,
        access: &access,
    };
    mirror.verify(lk, &cols)?;
    if sealed_record.is_empty() {
        return Err(StoreError::SealInvalid {
            id: mirror.record_id,
        });
    }
    let extra: MemoryRecordExtra = mirror
        .meta
        .as_ref()
        .map(|v| serde_json::from_value(v.clone()).unwrap_or_default())
        .unwrap_or_default();
    Ok(OpenedRecordRow {
        epoch,
        mirror,
        mirror_sha256,
        extra,
        sealed_record,
    })
}

/// Open and verify an epoch-sealed pending `memory_versions` row (no per-record key needed).
pub(crate) fn open_pending_version_row(
    row: &Row,
    off: usize,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedVersionRow, StoreError> {
    let record_lookup: Vec<u8> = row.get(off);
    let record_version: i64 = row.get(off + 1);
    let partition_id: Vec<u8> = row.get(off + 2);
    let epoch = parse_epoch_i64(row.get(off + 3))?;
    let valid_from: i64 = row.get(off + 4);
    let valid_until: Option<i64> = row.get(off + 5);
    let recorded_at: i64 = row.get(off + 6);
    let recorded_until: Option<i64> = row.get(off + 7);
    let authority: String = row.get(off + 8);
    let inv_at: Option<i64> = row.get(off + 9);
    let subject_tokens: i32 = row.get(off + 10);
    let tags_tokens: i32 = row.get(off + 11);
    let text_tokens: i32 = row.get(off + 12);
    let aad_version: i16 = row.get(off + 13);
    let access: Vec<Vec<u8>> = row.get(off + 14);
    let sealed_version: Vec<u8> = row.get(off + 15);
    let sealed_mirror: Vec<u8> = row.get(off + 16);

    let (ek, lk) = lookup_epoch(keys, epoch)?;
    let (mirror, mirror_sha256) = open_pending_mirror::<MemoryVersionMirror>(
        ek,
        space_id,
        epoch,
        "memory_versions",
        aad_version,
        &sealed_mirror,
    )?;
    let cols = MemoryVersionRowColumns {
        record_lookup: &record_lookup,
        record_version,
        partition_id: &partition_id,
        valid_from,
        valid_until,
        recorded_at,
        recorded_until,
        authority: &authority,
        inv_at,
        subject_tokens,
        tags_tokens,
        text_tokens,
        aad_version,
        access: &access,
    };
    mirror.verify(lk, &cols)?;
    if mirror.aad_version >= AAD_VERSION_V2 && sealed_version.is_empty() {
        return Err(StoreError::SealInvalid {
            id: mirror.record_id,
        });
    }
    let extra: MemoryVersionExtra = mirror
        .meta
        .as_ref()
        .ok_or_else(|| {
            StoreError::Corrupt("pending memory_versions mirror missing meta".to_owned())
        })
        .and_then(|v| {
            serde_json::from_value(v.clone())
                .map_err(|e| StoreError::Corrupt(format!("pending memory version extra meta: {e}")))
        })?;
    Ok(OpenedVersionRow {
        epoch,
        mirror,
        mirror_sha256,
        extra,
        sealed_version,
    })
}

/// Magic prefix tagging a record-key-sealed, 256-byte-padded AD v1 ciphertext envelope (§4.12).
pub(crate) const V1_KEY_ENVELOPE_MAGIC: &[u8; 4] = b"UV1K";
/// Magic prefix tagging an epoch-key-sealed, 256-byte-padded pending AD v1 ciphertext envelope.
pub(crate) const V1_EPOCH_ENVELOPE_MAGIC: &[u8; 4] = b"UV1E";

/// Whether `blob` is an epoch-key-sealed pending AD v1 storage envelope.
pub(crate) fn is_v1_epoch_envelope(blob: &[u8]) -> bool {
    blob.starts_with(V1_EPOCH_ENVELOPE_MAGIC)
}

/// Whether authenticated mirror metadata indicates this AD v1 row was stored inside a padded
/// `UV1K`/`UV1E` storage envelope and must fail closed if the magic prefix is missing or damaged.
pub(crate) fn mirror_requires_v1_envelope(meta: Option<&serde_json::Value>) -> bool {
    meta.and_then(|v| {
        v.get("_archivedStoredBytes")
            .or_else(|| v.get("_v1Envelope"))
    })
    .is_some()
}

/// Round a positive byte count up to the native PostgreSQL `PaddingBucket::Content` ciphertext
/// grid (`256*k + 41`, `k >= 1`), matching `seal_memory_part` (`1 + 24 + 256*k + 16`).
///
/// The mapping is monotone and idempotent on native AD v2 charges (`256*k + 41`) and `0`, so
/// plain PostgreSQL byte counters never disclose exact embedded/unpadded lengths (§4.12) while
/// native AD v2 charges pass through unchanged.
pub(crate) fn bucketed_content_size(raw_bytes: i64) -> i64 {
    if raw_bytes <= 0 {
        return 0;
    }
    let payload = raw_bytes.saturating_sub(41).max(1);
    let buckets = payload.saturating_add(255) / 256;
    buckets.saturating_mul(256).saturating_add(41)
}

/// Wrap raw AD v1 ciphertext bytes inside a record-key-sealed, 256-byte-padded envelope so
/// PostgreSQL's `octet_length(sealed_record)` / `octet_length(sealed_version)` never leaks exact
/// embedded plaintext sizes while preserving the verbatim AD v1 bytes for re-export (§4.12).
pub(crate) fn wrap_v1_blob_keyed(
    rk: &DataKey,
    space_id: &str,
    table: &str,
    record_id: &str,
    rev: u64,
    raw_v1: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let ct = seal_value(
        rk,
        &ValueAad {
            space_id,
            table,
            row_id: record_id,
            rev,
            column: "v1_envelope",
        },
        raw_v1,
        PaddingBucket::Content,
    )?;
    let mut out = Vec::with_capacity(V1_KEY_ENVELOPE_MAGIC.len() + ct.len());
    out.extend_from_slice(V1_KEY_ENVELOPE_MAGIC);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Unwrap a record-key-sealed AD v1 storage envelope (returning verbatim raw AD v1 bytes).
/// When `require_envelope` is `true` (established from the row's authenticated mirror metadata),
/// missing or damaged magic prefixes fail closed with `SealInvalid` instead of downgrading to raw
/// legacy ciphertext.
#[allow(clippy::too_many_arguments)]
pub(crate) fn unwrap_v1_blob_keyed(
    rk: &DataKey,
    space_id: &str,
    table: &str,
    record_id: &str,
    rev: u64,
    stored: &[u8],
    require_envelope: bool,
) -> Result<Vec<u8>, StoreError> {
    let Some(ct) = stored.strip_prefix(V1_KEY_ENVELOPE_MAGIC) else {
        if require_envelope {
            return Err(StoreError::SealInvalid {
                id: record_id.to_owned(),
            });
        }
        return Ok(stored.to_vec());
    };
    open_value(
        rk,
        &ValueAad {
            space_id,
            table,
            row_id: record_id,
            rev,
            column: "v1_envelope",
        },
        ct,
        PaddingBucket::Content,
    )
    .map_err(|_| StoreError::SealInvalid {
        id: record_id.to_owned(),
    })
}

fn v1_pending_envelope_aad(space_id: &str, table: &str, record_id: &str, rev: u64) -> Vec<u8> {
    umbel_store::canonical_json(&serde_json::json!([
        "umbel-pg-v1-pending/1",
        space_id,
        table,
        record_id,
        rev,
    ]))
    .into_bytes()
}

/// Wrap raw AD v1 ciphertext bytes inside an epoch-key-sealed, 256-byte-padded envelope for
/// pending (keyless) imported records (§4.12).
pub(crate) fn wrap_v1_blob_pending(
    epoch_key: &EpochKey,
    space_id: &str,
    epoch: u64,
    table: &str,
    record_id: &str,
    rev: u64,
    raw_v1: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let padded = zeroize::Zeroizing::new(crate::seal::pad(raw_v1, PaddingBucket::Content)?);
    let key = super::codec::derive_pending_mirror_key(epoch_key, space_id, epoch);
    let aad = v1_pending_envelope_aad(space_id, table, record_id, rev);
    let ct = crate::seal::seal_raw(&key, &padded, &aad)?;
    let mut out = Vec::with_capacity(V1_EPOCH_ENVELOPE_MAGIC.len() + ct.len());
    out.extend_from_slice(V1_EPOCH_ENVELOPE_MAGIC);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Unwrap an epoch-key-sealed pending AD v1 storage envelope (returning verbatim raw AD v1 bytes).
/// When `require_envelope` is `true` (established from the row's authenticated mirror metadata),
/// missing or damaged magic prefixes fail closed with `SealInvalid`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn unwrap_v1_blob_pending(
    epoch_key: &EpochKey,
    space_id: &str,
    epoch: u64,
    table: &str,
    record_id: &str,
    rev: u64,
    stored: &[u8],
    require_envelope: bool,
) -> Result<Vec<u8>, StoreError> {
    let Some(ct) = stored.strip_prefix(V1_EPOCH_ENVELOPE_MAGIC) else {
        if require_envelope {
            return Err(StoreError::SealInvalid {
                id: record_id.to_owned(),
            });
        }
        return Ok(stored.to_vec());
    };
    let key = super::codec::derive_pending_mirror_key(epoch_key, space_id, epoch);
    let aad = v1_pending_envelope_aad(space_id, table, record_id, rev);
    let padded = zeroize::Zeroizing::new(crate::seal::open_raw(&key, ct, &aad).map_err(|_| {
        StoreError::SealInvalid {
            id: record_id.to_owned(),
        }
    })?);
    crate::seal::unpad(&padded, PaddingBucket::Content).map_err(|_| StoreError::SealInvalid {
        id: record_id.to_owned(),
    })
}

/// Reconstruct [`umbel_store::memory::Observations`] summary from stored observations list.
pub(crate) fn summarize_observations(
    obs: &[super::codec::StoredObservation],
) -> umbel_store::memory::Observations {
    if obs.is_empty() {
        return umbel_store::memory::Observations {
            first: 0,
            last: 0,
            count: 0,
            sessions: 0,
        };
    }
    let mut first = i64::MAX;
    let mut last = i64::MIN;
    let mut sessions: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for item in obs {
        first = first.min(item.at);
        last = last.max(item.at);
        if let Some(s) = item.session.as_deref() {
            sessions.insert(s);
        }
    }
    umbel_store::memory::Observations {
        first,
        last,
        count: obs.len() as u64,
        sessions: sessions.len() as u64,
    }
}

/// Reconstruct a full [`umbel_store::MemoryRecord`] from opened record, version, body, and actor.
pub(crate) fn assemble_memory_record(
    space_id: &str,
    rec: &OpenedRecordRow,
    ver: super::codec::FullMemoryVersion,
    body: super::codec::OpenedMemoryBody,
    trace_principal: Option<String>,
) -> Result<umbel_store::MemoryRecord, StoreError> {
    Ok(umbel_store::MemoryRecord {
        id: rec.mirror.record_id.clone(),
        record_version: ver.number,
        class: super::codec::parse_class(&rec.mirror.class)?,
        scope: umbel_store::memory::MemoryScope {
            space: space_id.to_owned(),
            project: rec.mirror.project.clone(),
            principal: rec.mirror.owner.clone(),
            agent: rec.extra.agent.clone(),
            session: rec.mirror.session.clone(),
        },
        subject: body.subject,
        text: body.text,
        tags: body.tags,
        access: umbel_store::AccessSet::new(rec.mirror.access.clone())?,
        sensitivity: super::codec::parse_sensitivity(&rec.mirror.sensitivity)?,
        flags: super::codec::decode_memory_flags(rec.mirror.flags)?,
        valid_from: ver.valid_from,
        valid_until: ver.valid_until,
        recorded_at: ver.recorded_at,
        recorded_until: ver.recorded_until,
        expires_at: rec.mirror.expires_at,
        observations: summarize_observations(&rec.extra.observations),
        supersedes: rec.extra.supersedes.clone(),
        superseded_by: ver.superseded_by,
        invalidation: ver.invalidation,
        content_hash: body.content_hash,
        provenance: ver.envelope,
        trace_principal,
    })
}

/// Reconstruct a listed [`umbel_store::memory::MemoryMeta`] from opened record, version, and body.
pub(crate) fn assemble_memory_meta(
    space_id: &str,
    rec: &OpenedRecordRow,
    ver: &OpenedVersionRow,
    body: super::codec::OpenedMemoryBody,
) -> Result<umbel_store::memory::MemoryMeta, StoreError> {
    Ok(umbel_store::memory::MemoryMeta {
        id: rec.mirror.record_id.clone(),
        record_version: super::codec::parse_version_i64(ver.mirror.record_version)?,
        class: super::codec::parse_class(&rec.mirror.class)?,
        scope: umbel_store::memory::MemoryScope {
            space: space_id.to_owned(),
            project: rec.mirror.project.clone(),
            principal: rec.mirror.owner.clone(),
            agent: rec.extra.agent.clone(),
            session: rec.mirror.session.clone(),
        },
        subject: body.subject,
        tags: body.tags,
        access: umbel_store::AccessSet::new(rec.mirror.access.clone())?,
        sensitivity: super::codec::parse_sensitivity(&rec.mirror.sensitivity)?,
        flags: super::codec::decode_memory_flags(rec.mirror.flags)?,
        authority: super::codec::parse_authority(&ver.mirror.authority)?,
        origin: ver.extra.envelope.origin,
        valid_from: ver.mirror.valid_from,
        valid_until: ver.mirror.valid_until,
        recorded_at: ver.mirror.recorded_at,
        expires_at: rec.mirror.expires_at,
    })
}
