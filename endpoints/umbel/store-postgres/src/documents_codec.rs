//! Sealing, opening, mirror verification and graph-access sync helpers for `documents`, `records`
//! and `changes` (phase 6 specification, sections 4.5, 4.6 and 4.7).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_postgres::{Row, Transaction};
use umbel_store::{
    Change, ChangeKind, ContentHash, DocMeta, Document, DocumentWrite, Envelope, Expect, Flag,
    Record, Rev, StoreError, canonical_json, record_target,
};

use crate::error::map_pg_error;
use crate::mirrors::{
    ChangeMirror, ChangeRowColumns, DocumentMirror, DocumentRowColumns, GraphEdgeMirror,
    GraphNodeMirror, RecordMirror, RecordRowColumns, composite_row_pk,
};
use crate::schema::SchemaName;
use crate::seal::{
    AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, PaddingBucket, ValueAad,
    access_lookups, canonical_access_tokens, lookup_value, open_mirror, open_value, seal_mirror,
    seal_value, unwrap_data_key, wrap_data_key,
};
use crate::space::{
    EpochKeyMap, all_epoch_lookups, parse_epoch_i64, parse_rev_i64, parse_rfc3339_ms, rev_to_i64,
};

/// Plaintext payload sealed inside `<schema>.documents.sealed_meta`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredDocumentMeta {
    /// Exact [`DocumentWrite::metadata_json`] representation (all fields except `bytes`).
    pub(crate) record_json: String,
    /// Content hash the host held to the document's file on disk (`doc_held`), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) held_hash: Option<String>,
    /// Optional `doc_own` mark preserved across archive import/export.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) own: Option<Value>,
}

/// Plaintext payload sealed inside `<schema>.records.sealed_meta`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredRecordMeta {
    pub(crate) content_hash: ContentHash,
    pub(crate) envelope: Envelope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) standing: Option<Value>,
}

/// Plaintext payload sealed inside `<schema>.changes.sealed_meta`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredChangeMeta {
    pub(crate) content_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) principal: Option<String>,
    pub(crate) at: String,
}

/// Opened document row (without necessarily decrypting `sealed_body`).
pub(crate) struct OpenedDocumentHead {
    pub(crate) mirror: DocumentMirror,
    pub(crate) meta: StoredDocumentMeta,
    pub(crate) id_lookup: Vec<u8>,
    pub(crate) epoch: u64,
    pub(crate) dk: DataKey,
}

/// All columns ready to `INSERT` or `UPDATE` in `<schema>.documents`.
pub(crate) struct SealedDocumentRow {
    pub(crate) id_lookup: Vec<u8>,
    pub(crate) rev_i64: i64,
    pub(crate) epoch_i64: i64,
    pub(crate) collection: String,
    pub(crate) doc_type: String,
    pub(crate) status: String,
    pub(crate) sensitivity: String,
    pub(crate) flags: i32,
    pub(crate) padded_size: i64,
    pub(crate) updated_at: i64,
    pub(crate) trace_id: Option<String>,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_id: Vec<u8>,
    pub(crate) sealed_body: Vec<u8>,
    pub(crate) sealed_meta: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

/// All columns ready to `INSERT` or `UPDATE` in `<schema>.records`.
pub(crate) struct SealedRecordRow {
    pub(crate) ns: String,
    pub(crate) kind: String,
    pub(crate) id_lookup: Vec<u8>,
    pub(crate) rev_i64: i64,
    pub(crate) epoch_i64: i64,
    pub(crate) updated_at: i64,
    pub(crate) trace_id: Option<String>,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_id: Vec<u8>,
    pub(crate) sealed_body: Vec<u8>,
    pub(crate) sealed_meta: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

/// All columns ready to `INSERT` into `<schema>.changes`.
pub(crate) struct SealedChangeRow {
    pub(crate) rev_i64: i64,
    pub(crate) kind: String,
    pub(crate) epoch_i64: i64,
    pub(crate) target_lookup: Vec<u8>,
    pub(crate) trace_id: Option<String>,
    pub(crate) at_ms: i64,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_target: Vec<u8>,
    pub(crate) sealed_meta: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

/// Map sorted [`Flag`] slice onto the plain `documents.flags` bitmask column.
#[must_use]
pub(crate) fn flags_to_bitmask(flags: &[Flag]) -> i32 {
    let mut mask = 0i32;
    for flag in flags {
        let bit = match flag {
            Flag::BrokenLinks => 1 << 0,
            Flag::FieldsLimited => 1 << 1,
            Flag::HiddenText => 1 << 2,
            Flag::InstructionLike => 1 << 3,
            Flag::SchemaInvalid => 1 << 4,
            Flag::TypeDefaulted => 1 << 5,
        };
        mask |= bit;
    }
    mask
}

/// Serialize a serde string enum (`Status`, `Sensitivity`, `ChangeKind`) to its wire text.
pub(crate) fn enum_text<T: Serialize>(value: &T) -> Result<String, StoreError> {
    match serde_json::to_value(value) {
        Ok(Value::String(text)) => Ok(text),
        _ => Err(StoreError::Corrupt(
            "an enum did not serialise to text".to_owned(),
        )),
    }
}

/// Parse a `ChangeKind` from its plain `changes.kind` text column.
pub(crate) fn parse_change_kind(kind: &str) -> Result<ChangeKind, StoreError> {
    match kind {
        "put" => Ok(ChangeKind::Put),
        "delete" => Ok(ChangeKind::Delete),
        "record" => Ok(ChangeKind::Record),
        "standing" => Ok(ChangeKind::Standing),
        other => Err(StoreError::Corrupt(format!(
            "unknown change kind `{other}`"
        ))),
    }
}

/// Validate compare-and-set [`Expect`] against the stored content hash and revision.
pub(crate) fn check_expect(
    expect: &Expect,
    current_hash: Option<&str>,
    current_rev: Option<Rev>,
) -> Result<(), StoreError> {
    match expect {
        Expect::Any => Ok(()),
        Expect::Absent if current_hash.is_none() => Ok(()),
        Expect::Absent => Err(StoreError::Conflict {
            current: current_hash.map(str::to_owned),
        }),
        Expect::Hash(hash) if current_hash == Some(hash.as_str()) => Ok(()),
        Expect::Hash(_) => Err(StoreError::Conflict {
            current: current_hash.map(str::to_owned),
        }),
        Expect::Rev(rev) if current_rev == Some(*rev) => Ok(()),
        Expect::Rev(_) => Err(StoreError::Conflict {
            current: current_rev.map(|r| r.to_string()),
        }),
    }
}

/// Seal a document row under `epoch` with a fresh random [`DataKey`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_document_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    doc: &DocumentWrite,
    rev: Rev,
    held_hash: Option<String>,
    own: Option<Value>,
) -> Result<SealedDocumentRow, StoreError> {
    let rev_i64 = rev_to_i64(rev)?;
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let status = enum_text(&doc.status)?;
    let sensitivity = enum_text(&doc.sensitivity)?;
    let flags_mask = flags_to_bitmask(&doc.flags);
    let access_plain = canonical_access_tokens(doc.access.tokens());
    let updated_at = parse_rfc3339_ms(&doc.envelope.observed_at).ok_or_else(|| {
        StoreError::invalid(format!(
            "invalid document observedAt timestamp `{}`",
            doc.envelope.observed_at
        ))
    })?;
    let record_json = doc.metadata_json()?;

    let dk = DataKey::generate()?;
    let id_lookup = lookup_value(lk, LookupDomain::DocId, doc.id.as_bytes());
    let access = access_lookups(lk, &access_plain);
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "documents", &id_lookup, &dk)?;

    let sealed_id = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &doc.id,
            rev,
            column: "sealed_id",
        },
        doc.id.as_bytes(),
        PaddingBucket::Identifier,
    )?;
    let sealed_body = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &doc.id,
            rev,
            column: "sealed_body",
        },
        &doc.bytes,
        PaddingBucket::Content,
    )?;
    let meta_payload = serde_json::to_vec(&StoredDocumentMeta {
        record_json,
        held_hash,
        own,
    })
    .map_err(|e| StoreError::Corrupt(format!("document meta json: {e}")))?;
    let sealed_meta = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &doc.id,
            rev,
            column: "sealed_meta",
        },
        &meta_payload,
        PaddingBucket::Content,
    )?;

    let padded_size = i64::try_from(sealed_body.len())
        .map_err(|_| StoreError::TooLarge("sealed body length exceeds i64".to_owned()))?;
    let mirror = DocumentMirror {
        id: doc.id.clone(),
        rev: rev_i64,
        collection: doc.collection.clone(),
        doc_type: doc.doc_type.clone(),
        status: status.clone(),
        sensitivity: sensitivity.clone(),
        flags: flags_mask,
        padded_size,
        updated_at,
        trace_id: doc.envelope.trace_id.clone(),
        access: access_plain,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "documents", AAD_VERSION_V2, &mirror)?;

    Ok(SealedDocumentRow {
        id_lookup,
        rev_i64,
        epoch_i64,
        collection: doc.collection.clone(),
        doc_type: doc.doc_type.clone(),
        status,
        sensitivity,
        flags: flags_mask,
        padded_size,
        updated_at,
        trace_id: doc.envelope.trace_id.clone(),
        access,
        wrapped_key,
        sealed_id,
        sealed_body,
        sealed_meta,
        sealed_mirror,
    })
}

/// Column list for selecting only lightweight document key/mirror columns (4 columns, no TOAST
/// `sealed_body` or `sealed_meta`) during streaming snapshot pass 1.
pub(crate) const DOC_KEY_SELECT: &str = "id_lookup, epoch, wrapped_key, sealed_mirror";

/// Column list for verifying document identity and plain/lookup row mirrors without loading
/// `sealed_body` or `sealed_meta` (15 columns, indices 0..=14).
pub(crate) const DOC_ID_SELECT: &str = "id_lookup, rev, epoch, collection, doc_type, status, \
     sensitivity, flags, padded_size, updated_at, trace_id, access, wrapped_key, sealed_id, \
     sealed_mirror";

/// Column list for selecting document rows without `sealed_body` (16 columns, indices 0..=15).
pub(crate) const DOC_HEAD_SELECT: &str = "id_lookup, rev, epoch, collection, doc_type, status, \
     sensitivity, flags, padded_size, updated_at, trace_id, access, wrapped_key, sealed_id, \
     sealed_meta, sealed_mirror";

/// Column list for selecting full document rows including `sealed_body` (17 columns, index 16 is
/// `sealed_body`).
pub(crate) const DOC_FULL_SELECT: &str = "id_lookup, rev, epoch, collection, doc_type, status, \
     sensitivity, flags, padded_size, updated_at, trace_id, access, wrapped_key, sealed_id, \
     sealed_meta, sealed_mirror, sealed_body";

/// Shared identity and row-mirror verification for `documents` rows.
///
/// `mirror_idx` is column 14 in [`DOC_ID_SELECT`] and column 15 in [`DOC_HEAD_SELECT`] /
/// [`DOC_FULL_SELECT`]. Verifies `wrapped_key`, `sealed_mirror` against all plain/lookup columns
/// (including `id_lookup` and `access`), and `sealed_id` UTF-8 equality with `mirror.id`.
fn open_document_identity(
    row: &Row,
    mirror_idx: usize,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(DocumentMirror, Vec<u8>, u64, DataKey), StoreError> {
    let id_lookup: Vec<u8> = row.get(0);
    let rev_i64: i64 = row.get(1);
    let rev = parse_rev_i64(rev_i64)?;
    let epoch = parse_epoch_i64(row.get(2))?;
    let collection: String = row.get(3);
    let doc_type: String = row.get(4);
    let status: String = row.get(5);
    let sensitivity: String = row.get(6);
    let flags: i32 = row.get(7);
    let padded_size: i64 = row.get(8);
    let updated_at: i64 = row.get(9);
    let trace_id: Option<String> = row.get(10);
    let access: Vec<Vec<u8>> = row.get(11);
    let wrapped_key: Vec<u8> = row.get(12);
    let sealed_id: Vec<u8> = row.get(13);
    let sealed_mirror: Vec<u8> = row.get(mirror_idx);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let dk = unwrap_data_key(ek, space_id, epoch, "documents", &id_lookup, &wrapped_key)?;
    let (mirror, _): (DocumentMirror, _) =
        open_mirror(&dk, space_id, "documents", AAD_VERSION_V2, &sealed_mirror)?;
    mirror.verify(
        lk,
        &DocumentRowColumns {
            id_lookup: &id_lookup,
            rev: rev_i64,
            collection: &collection,
            doc_type: &doc_type,
            status: &status,
            sensitivity: &sensitivity,
            flags,
            padded_size,
            updated_at,
            trace_id: trace_id.as_deref(),
            access: &access,
        },
    )?;

    let plain_id_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &mirror.id,
            rev,
            column: "sealed_id",
        },
        &sealed_id,
        PaddingBucket::Identifier,
    )?;
    let plain_id = String::from_utf8(plain_id_bytes)
        .map_err(|_| StoreError::Corrupt("sealed document id is not UTF-8".to_owned()))?;
    if plain_id != mirror.id {
        return Err(StoreError::Corrupt(
            "document sealed_id disagrees with row mirror".to_owned(),
        ));
    }
    Ok((mirror, id_lookup, epoch, dk))
}

/// Open and verify a document id from a row selected with [`DOC_ID_SELECT`], checking
/// `wrapped_key`, `sealed_mirror` against all plain/lookup columns (including `id_lookup` and
/// `access`), and `sealed_id` against `mirror.id`, without reading `sealed_meta` or `sealed_body`.
pub(crate) fn open_document_id_verified(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<String, StoreError> {
    let (mirror, _, _, _) = open_document_identity(row, 14, space_id, keys)?;
    Ok(mirror.id)
}

/// Open only the document id and `id_lookup` from a row selected with [`DOC_KEY_SELECT`] so
/// streaming snapshots can sort document ids in UTF-8 order without reading `sealed_body`.
pub(crate) fn open_document_key_only(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(String, Vec<u8>), StoreError> {
    let id_lookup: Vec<u8> = row.get(0);
    let epoch = parse_epoch_i64(row.get(1))?;
    let wrapped_key: Vec<u8> = row.get(2);
    let sealed_mirror: Vec<u8> = row.get(3);

    let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let dk = unwrap_data_key(ek, space_id, epoch, "documents", &id_lookup, &wrapped_key)?;
    let (mirror, _): (DocumentMirror, _) =
        open_mirror(&dk, space_id, "documents", AAD_VERSION_V2, &sealed_mirror)?;
    Ok((mirror.id, id_lookup))
}

/// Open and verify a document row selected with [`DOC_HEAD_SELECT`] or [`DOC_FULL_SELECT`].
pub(crate) fn open_document_head(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedDocumentHead, StoreError> {
    let (mirror, id_lookup, epoch, dk) = open_document_identity(row, 15, space_id, keys)?;
    let rev = parse_rev_i64(mirror.rev)?;
    let sealed_meta: Vec<u8> = row.get(14);
    let meta_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &mirror.id,
            rev,
            column: "sealed_meta",
        },
        &sealed_meta,
        PaddingBucket::Content,
    )?;
    let meta: StoredDocumentMeta = serde_json::from_slice(&meta_bytes)
        .map_err(|e| StoreError::Corrupt(format!("stored document meta json: {e}")))?;

    Ok(OpenedDocumentHead {
        mirror,
        meta,
        id_lookup,
        epoch,
        dk,
    })
}

/// Open a full [`Document`] from a row selected with [`DOC_FULL_SELECT`], verifying mirror,
/// `sealed_id`, `sealed_meta`, `sealed_body`, and `padded_size`.
pub(crate) fn open_document_full(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(Document, OpenedDocumentHead), StoreError> {
    let head = open_document_head(row, space_id, keys)?;
    let sealed_body: Vec<u8> = row.get(16);
    let rev = parse_rev_i64(head.mirror.rev)?;
    if i64::try_from(sealed_body.len()).ok() != Some(head.mirror.padded_size) {
        return Err(StoreError::Corrupt(
            "document sealed_body length disagrees with padded_size mirror".to_owned(),
        ));
    }
    let body = open_value(
        &head.dk,
        &ValueAad {
            space_id,
            table: "documents",
            row_id: &head.mirror.id,
            rev,
            column: "sealed_body",
        },
        &sealed_body,
        PaddingBucket::Content,
    )?;
    let write = DocumentWrite::from_metadata_json(&head.meta.record_json, body)?;
    if write.id != head.mirror.id
        || canonical_access_tokens(write.access.tokens()) != head.mirror.access
        || flags_to_bitmask(&write.flags) != head.mirror.flags
    {
        return Err(StoreError::Corrupt(
            "document metadata disagrees with row mirror".to_owned(),
        ));
    }
    Ok((Document { rev, write }, head))
}

/// Build [`DocMeta`] from an opened document head without decrypting `sealed_body`.
pub(crate) fn doc_meta_from_head(head: &OpenedDocumentHead) -> Result<DocMeta, StoreError> {
    let rev = parse_rev_i64(head.mirror.rev)?;
    // Parse metadata without requiring body bytes by decoding the stored JSON object directly.
    let write = DocumentWrite::from_metadata_json(&head.meta.record_json, Vec::new())?;
    if write.id != head.mirror.id
        || canonical_access_tokens(write.access.tokens()) != head.mirror.access
        || flags_to_bitmask(&write.flags) != head.mirror.flags
    {
        return Err(StoreError::Corrupt(
            "document metadata disagrees with row mirror".to_owned(),
        ));
    }
    Ok(write.meta(rev))
}

/// Seal a plugin record row under `epoch` with a fresh random [`DataKey`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_record_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    ns: &str,
    kind: &str,
    id: &str,
    rev: Rev,
    content_hash: &ContentHash,
    body: &Value,
    envelope: &Envelope,
    standing: Option<Value>,
) -> Result<SealedRecordRow, StoreError> {
    let rev_i64 = rev_to_i64(rev)?;
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let access_plain = canonical_access_tokens(&envelope.access);
    let updated_at = parse_rfc3339_ms(&envelope.observed_at).ok_or_else(|| {
        StoreError::invalid(format!(
            "invalid record observedAt timestamp `{}`",
            envelope.observed_at
        ))
    })?;
    let target = record_target(ns, kind, id);

    let dk = DataKey::generate()?;
    let id_lookup = lookup_value(lk, LookupDomain::RecordId, id.as_bytes());
    let access = access_lookups(lk, &access_plain);
    let row_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &id_lookup]);
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "records", &row_pk, &dk)?;

    let sealed_id = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "records",
            row_id: &target,
            rev,
            column: "sealed_id",
        },
        id.as_bytes(),
        PaddingBucket::Identifier,
    )?;
    let body_text = canonical_json(body);
    let sealed_body = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "records",
            row_id: &target,
            rev,
            column: "sealed_body",
        },
        body_text.as_bytes(),
        PaddingBucket::Content,
    )?;
    let meta_bytes = serde_json::to_vec(&StoredRecordMeta {
        content_hash: content_hash.clone(),
        envelope: envelope.clone(),
        standing,
    })
    .map_err(|e| StoreError::Corrupt(format!("record meta json: {e}")))?;
    let sealed_meta = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "records",
            row_id: &target,
            rev,
            column: "sealed_meta",
        },
        &meta_bytes,
        PaddingBucket::Content,
    )?;

    let mirror = RecordMirror {
        ns: ns.to_owned(),
        kind: kind.to_owned(),
        id: id.to_owned(),
        rev: rev_i64,
        updated_at,
        trace_id: envelope.trace_id.clone(),
        access: access_plain,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "records", AAD_VERSION_V2, &mirror)?;

    Ok(SealedRecordRow {
        ns: ns.to_owned(),
        kind: kind.to_owned(),
        id_lookup,
        rev_i64,
        epoch_i64,
        updated_at,
        trace_id: envelope.trace_id.clone(),
        access,
        wrapped_key,
        sealed_id,
        sealed_body,
        sealed_meta,
        sealed_mirror,
    })
}

/// Column list for selecting lightweight record key/mirror columns (7 columns, no TOAST
/// `sealed_body` or `sealed_meta`) during streaming snapshot pass 1.
pub(crate) const RECORD_KEY_SELECT: &str =
    "rec_uid, ns, kind, id_lookup, epoch, wrapped_key, sealed_mirror";

/// Column list for inspecting legacy v1 `records.sealed_meta.standing.decl` without reading
/// `sealed_body` (8 columns, only queried for kinds absent from `record_kinds`).
pub(crate) const RECORD_META_ONLY_SELECT: &str =
    "ns, kind, id_lookup, rev, epoch, wrapped_key, sealed_meta, sealed_mirror";

/// Column list for selecting full record rows (13 columns, indices 0..=12).
pub(crate) const RECORD_FULL_SELECT: &str = "ns, kind, id_lookup, rev, epoch, updated_at, \
     trace_id, access, wrapped_key, sealed_id, sealed_body, sealed_meta, sealed_mirror";

/// Open only `((ns, kind, id), rec_uid)` from a row selected with [`RECORD_KEY_SELECT`] without
/// reading `sealed_body` or `sealed_meta`.
pub(crate) fn open_record_key_only(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<((String, String, String), i64), StoreError> {
    let rec_uid: i64 = row.get(0);
    let ns: String = row.get(1);
    let kind: String = row.get(2);
    let id_lookup: Vec<u8> = row.get(3);
    let epoch = parse_epoch_i64(row.get(4))?;
    let wrapped_key: Vec<u8> = row.get(5);
    let sealed_mirror: Vec<u8> = row.get(6);

    let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let row_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &id_lookup]);
    let dk = unwrap_data_key(ek, space_id, epoch, "records", &row_pk, &wrapped_key)?;
    let (mirror, _): (RecordMirror, _) =
        open_mirror(&dk, space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;
    Ok(((mirror.ns, mirror.kind, mirror.id), rec_uid))
}

/// Open only the legacy v1 `standing.decl` from a row selected with [`RECORD_META_ONLY_SELECT`]
/// without decrypting `sealed_body`.
pub(crate) fn open_record_standing_decl_only(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<Option<Value>, StoreError> {
    let ns: String = row.get(0);
    let kind: String = row.get(1);
    let id_lookup: Vec<u8> = row.get(2);
    let rev = parse_rev_i64(row.get(3))?;
    let epoch = parse_epoch_i64(row.get(4))?;
    let wrapped_key: Vec<u8> = row.get(5);
    let sealed_meta: Vec<u8> = row.get(6);
    let sealed_mirror: Vec<u8> = row.get(7);

    let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let row_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &id_lookup]);
    let dk = unwrap_data_key(ek, space_id, epoch, "records", &row_pk, &wrapped_key)?;
    let (mirror, _): (RecordMirror, _) =
        open_mirror(&dk, space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;
    let target = record_target(&mirror.ns, &mirror.kind, &mirror.id);
    let meta_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "records",
            row_id: &target,
            rev,
            column: "sealed_meta",
        },
        &sealed_meta,
        PaddingBucket::Content,
    )?;
    let meta: StoredRecordMeta = serde_json::from_slice(&meta_bytes)
        .map_err(|e| StoreError::Corrupt(format!("stored record meta json: {e}")))?;
    Ok(meta.standing.and_then(|s| s.get("decl").cloned()))
}

/// Open and verify a record row selected with [`RECORD_FULL_SELECT`].
pub(crate) fn open_record_full(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(Record, RecordMirror, StoredRecordMeta, Vec<u8>, u64), StoreError> {
    let ns: String = row.get(0);
    let kind: String = row.get(1);
    let id_lookup: Vec<u8> = row.get(2);
    let rev_i64: i64 = row.get(3);
    let rev = parse_rev_i64(rev_i64)?;
    let epoch = parse_epoch_i64(row.get(4))?;
    let updated_at: i64 = row.get(5);
    let trace_id: Option<String> = row.get(6);
    let access: Vec<Vec<u8>> = row.get(7);
    let wrapped_key: Vec<u8> = row.get(8);
    let sealed_id: Vec<u8> = row.get(9);
    let sealed_body: Vec<u8> = row.get(10);
    let sealed_meta: Vec<u8> = row.get(11);
    let sealed_mirror: Vec<u8> = row.get(12);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let row_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &id_lookup]);
    let dk = unwrap_data_key(ek, space_id, epoch, "records", &row_pk, &wrapped_key)?;
    let (mirror, _): (RecordMirror, _) =
        open_mirror(&dk, space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;
    mirror.verify(
        lk,
        &RecordRowColumns {
            ns: &ns,
            kind: &kind,
            id_lookup: &id_lookup,
            rev: rev_i64,
            updated_at,
            trace_id: trace_id.as_deref(),
            access: &access,
        },
    )?;

    let target = record_target(&mirror.ns, &mirror.kind, &mirror.id);
    let plain_id_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "records",
            row_id: &target,
            rev,
            column: "sealed_id",
        },
        &sealed_id,
        PaddingBucket::Identifier,
    )?;
    let plain_id = String::from_utf8(plain_id_bytes)
        .map_err(|_| StoreError::Corrupt("sealed record id is not UTF-8".to_owned()))?;
    if plain_id != mirror.id {
        return Err(StoreError::Corrupt(
            "record sealed_id disagrees with row mirror".to_owned(),
        ));
    }

    let body_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "records",
            row_id: &target,
            rev,
            column: "sealed_body",
        },
        &sealed_body,
        PaddingBucket::Content,
    )?;
    let body: Value = serde_json::from_slice(&body_bytes)
        .map_err(|e| StoreError::Corrupt(format!("stored record body json: {e}")))?;

    let meta_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "records",
            row_id: &target,
            rev,
            column: "sealed_meta",
        },
        &sealed_meta,
        PaddingBucket::Content,
    )?;
    let meta: StoredRecordMeta = serde_json::from_slice(&meta_bytes)
        .map_err(|e| StoreError::Corrupt(format!("stored record meta json: {e}")))?;

    if canonical_access_tokens(&meta.envelope.access) != mirror.access {
        return Err(StoreError::Corrupt(
            "record envelope access disagrees with row mirror".to_owned(),
        ));
    }

    let record = Record {
        ns: mirror.ns.clone(),
        kind: mirror.kind.clone(),
        id: mirror.id.clone(),
        rev,
        content_hash: meta.content_hash.clone(),
        body,
        envelope: meta.envelope.clone(),
    };
    Ok((record, mirror, meta, id_lookup, epoch))
}

/// Seal a change-log row under `epoch` with a fresh random [`DataKey`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_change_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    rev: Rev,
    kind: &str,
    target: &str,
    content_hash: Option<String>,
    trace_id: Option<String>,
    principal: Option<String>,
    at: &str,
    access_tokens: &[String],
) -> Result<SealedChangeRow, StoreError> {
    let rev_i64 = rev_to_i64(rev)?;
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let at_ms = parse_rfc3339_ms(at)
        .ok_or_else(|| StoreError::invalid(format!("invalid change timestamp `{at}`")))?;
    // Normalize once on write to canonical UTC-millisecond RFC 3339 so `changes()`, `export()`,
    // and restored spaces always present the exact same timestamp representation.
    let canonical_at = umbel_store::memory::format_instant(at_ms);
    let access_plain = canonical_access_tokens(access_tokens);

    let dk = DataKey::generate()?;
    let pk = rev_i64.to_be_bytes();
    let target_lookup = lookup_value(lk, LookupDomain::ChangeTarget, target.as_bytes());
    let access = access_lookups(lk, &access_plain);
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "changes", &pk, &dk)?;

    let sealed_target = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "changes",
            row_id: target,
            rev,
            column: "sealed_target",
        },
        target.as_bytes(),
        PaddingBucket::Identifier,
    )?;
    let meta_bytes = serde_json::to_vec(&StoredChangeMeta {
        content_hash,
        principal,
        at: canonical_at,
    })
    .map_err(|e| StoreError::Corrupt(format!("change meta json: {e}")))?;
    let sealed_meta = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "changes",
            row_id: target,
            rev,
            column: "sealed_meta",
        },
        &meta_bytes,
        PaddingBucket::Content,
    )?;

    let mirror = ChangeMirror {
        rev: rev_i64,
        kind: kind.to_owned(),
        target: target.to_owned(),
        trace_id: trace_id.clone(),
        at: at_ms,
        access: access_plain,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "changes", AAD_VERSION_V2, &mirror)?;

    Ok(SealedChangeRow {
        rev_i64,
        kind: kind.to_owned(),
        epoch_i64,
        target_lookup,
        trace_id,
        at_ms,
        access,
        wrapped_key,
        sealed_target,
        sealed_meta,
        sealed_mirror,
    })
}

/// Column list for selecting full change rows (11 columns, indices 0..=10).
pub(crate) const CHANGE_FULL_SELECT: &str = "rev, kind, epoch, target_lookup, trace_id, at, \
     access, wrapped_key, sealed_target, sealed_meta, sealed_mirror";

/// Open and verify a change row selected with [`CHANGE_FULL_SELECT`].
pub(crate) fn open_change_full(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(Change, ChangeMirror), StoreError> {
    let rev_i64: i64 = row.get(0);
    let rev = parse_rev_i64(rev_i64)?;
    let kind_str: String = row.get(1);
    let epoch = parse_epoch_i64(row.get(2))?;
    let target_lookup: Vec<u8> = row.get(3);
    let trace_id: Option<String> = row.get(4);
    let at_ms: i64 = row.get(5);
    let access: Vec<Vec<u8>> = row.get(6);
    let wrapped_key: Vec<u8> = row.get(7);
    let sealed_target: Vec<u8> = row.get(8);
    let sealed_meta: Vec<u8> = row.get(9);
    let sealed_mirror: Vec<u8> = row.get(10);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let pk = rev_i64.to_be_bytes();
    let dk = unwrap_data_key(ek, space_id, epoch, "changes", &pk, &wrapped_key)?;
    let (mirror, _): (ChangeMirror, _) =
        open_mirror(&dk, space_id, "changes", AAD_VERSION_V2, &sealed_mirror)?;
    mirror.verify(
        lk,
        &ChangeRowColumns {
            rev: rev_i64,
            kind: &kind_str,
            target_lookup: &target_lookup,
            trace_id: trace_id.as_deref(),
            at: at_ms,
            access: &access,
        },
    )?;

    let plain_target_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "changes",
            row_id: &mirror.target,
            rev,
            column: "sealed_target",
        },
        &sealed_target,
        PaddingBucket::Identifier,
    )?;
    let plain_target = String::from_utf8(plain_target_bytes)
        .map_err(|_| StoreError::Corrupt("sealed change target is not UTF-8".to_owned()))?;
    if plain_target != mirror.target {
        return Err(StoreError::Corrupt(
            "change sealed_target disagrees with row mirror".to_owned(),
        ));
    }

    let meta_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "changes",
            row_id: &mirror.target,
            rev,
            column: "sealed_meta",
        },
        &sealed_meta,
        PaddingBucket::Content,
    )?;
    let meta: StoredChangeMeta = serde_json::from_slice(&meta_bytes)
        .map_err(|e| StoreError::Corrupt(format!("stored change meta json: {e}")))?;

    let change = Change {
        rev,
        kind: parse_change_kind(&mirror.kind)?,
        target: mirror.target.clone(),
        content_hash: meta.content_hash,
        trace_id: mirror.trace_id.clone(),
        principal: meta.principal,
        at: meta.at,
    };
    Ok((change, mirror))
}

/// Synchronise the denormalized `access` column and `sealed_mirror` of every `graph_nodes` and
/// `graph_edges` row originated by `origin_doc` inside a write transaction that already holds
/// `<schema>.head FOR UPDATE`.
///
/// Pass an empty slice on `delete_document` so non-derivation readers immediately lose visibility
/// while derivation reads continue to see the graph rows until `GraphStore::apply(None)` removes
/// them (matching SQLite's `doc_access` join semantics).
///
/// Lock order: `graph_nodes` in `(origin_lookup, node_lookup)` order, then `graph_edges` in
/// `(origin_lookup, from_lookup, to_lookup, kind)` order — identical to `rotation_rows.rs`.
pub(crate) async fn sync_graph_origin_access(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    origin_doc: &str,
    new_access_plain: &[String],
    live_epochs: &[u64],
    keys: &EpochKeyMap,
) -> Result<(), StoreError> {
    let origin_lookups = all_epoch_lookups(
        LookupDomain::GraphOrigin,
        origin_doc.as_bytes(),
        live_epochs,
        keys,
    )?;
    if origin_lookups.is_empty() {
        return Ok(());
    }
    let s = schema.as_str();
    let canonical_new = canonical_access_tokens(new_access_plain);

    // 1. graph_nodes in PK order.
    let node_rows = tx
        .query(
            &format!(
                "SELECT origin_lookup, node_lookup, kind, epoch, access, wrapped_key, sealed_mirror \
                 FROM {s}.graph_nodes \
                 WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1) \
                 ORDER BY origin_lookup ASC, node_lookup ASC FOR UPDATE"
            ),
            &[&origin_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let update_node_sql = format!(
        "UPDATE {s}.graph_nodes SET access = $1, sealed_mirror = $2 \
         WHERE origin_lookup OPERATOR(pg_catalog.=) $3 \
           AND node_lookup OPERATOR(pg_catalog.=) $4"
    );
    for row in node_rows {
        let origin_l: Vec<u8> = row.get(0);
        let node_l: Vec<u8> = row.get(1);
        let kind: String = row.get(2);
        let epoch = parse_epoch_i64(row.get(3))?;
        let access: Vec<Vec<u8>> = row.get(4);
        let wrapped_key: Vec<u8> = row.get(5);
        let sealed_mirror: Vec<u8> = row.get(6);

        let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
        let pk = composite_row_pk(&[&origin_l, &node_l]);
        let dk = unwrap_data_key(ek, space_id, epoch, "graph_nodes", &pk, &wrapped_key)?;
        let (mut mirror, _): (GraphNodeMirror, _) =
            open_mirror(&dk, space_id, "graph_nodes", AAD_VERSION_V2, &sealed_mirror)?;
        mirror.verify(lk, &origin_l, &node_l, &kind, &access)?;
        if mirror.origin != origin_doc || mirror.access == canonical_new {
            continue;
        }
        mirror.access = canonical_new.clone();
        let new_access_l = access_lookups(lk, &mirror.access);
        let (new_mirror, _) = seal_mirror(&dk, space_id, "graph_nodes", AAD_VERSION_V2, &mirror)?;
        tx.execute(
            &update_node_sql,
            &[&new_access_l, &new_mirror, &origin_l, &node_l],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    // 2. graph_edges in PK order.
    let edge_rows = tx
        .query(
            &format!(
                "SELECT origin_lookup, from_lookup, to_lookup, kind, weight, epoch, access, \
                        wrapped_key, sealed_mirror \
                 FROM {s}.graph_edges \
                 WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1) \
                 ORDER BY origin_lookup ASC, from_lookup ASC, to_lookup ASC, kind ASC FOR UPDATE"
            ),
            &[&origin_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let update_edge_sql = format!(
        "UPDATE {s}.graph_edges SET access = $1, sealed_mirror = $2 \
         WHERE origin_lookup OPERATOR(pg_catalog.=) $3 \
           AND from_lookup OPERATOR(pg_catalog.=) $4 \
           AND to_lookup OPERATOR(pg_catalog.=) $5 \
           AND kind OPERATOR(pg_catalog.=) $6"
    );
    for row in edge_rows {
        let origin_l: Vec<u8> = row.get(0);
        let from_l: Vec<u8> = row.get(1);
        let to_l: Vec<u8> = row.get(2);
        let kind: String = row.get(3);
        let weight: i64 = row.get(4);
        let epoch = parse_epoch_i64(row.get(5))?;
        let access: Vec<Vec<u8>> = row.get(6);
        let wrapped_key: Vec<u8> = row.get(7);
        let sealed_mirror: Vec<u8> = row.get(8);

        let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
        let pk = composite_row_pk(&[&origin_l, &from_l, &to_l, kind.as_bytes()]);
        let dk = unwrap_data_key(ek, space_id, epoch, "graph_edges", &pk, &wrapped_key)?;
        let (mut mirror, _): (GraphEdgeMirror, _) =
            open_mirror(&dk, space_id, "graph_edges", AAD_VERSION_V2, &sealed_mirror)?;
        mirror.verify(lk, &origin_l, &from_l, &to_l, &kind, weight, &access)?;
        if mirror.origin != origin_doc || mirror.access == canonical_new {
            continue;
        }
        mirror.access = canonical_new.clone();
        let new_access_l = access_lookups(lk, &mirror.access);
        let (new_mirror, _) = seal_mirror(&dk, space_id, "graph_edges", AAD_VERSION_V2, &mirror)?;
        tx.execute(
            &update_edge_sql,
            &[&new_access_l, &new_mirror, &origin_l, &from_l, &to_l, &kind],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    Ok(())
}
