//! Sealing, opening, mirror verification, and write helpers for all schema v2 record-lane
//! tables (`doc_standing`, `record_lane`, `record_terms`, `record_keys`, `record_vectors`,
//! `record_evidence`, `record_decisions`, `record_charges`).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_postgres::{Row, Transaction};
use umbel_store::lane::{Decision, Evidence, Extracted, MAX_TEXT_POINTERS};
use umbel_store::{Assurance, ContentHash, MemoryFlag, Rev, StoreError};

use crate::documents_codec::{OpenedDocumentHead, doc_meta_from_head};
use crate::error::map_pg_error;
use crate::lane::mirrors::{
    DocStandingMirror, RecordChargeMirror, RecordDecisionMirror, RecordDecisionRowColumns,
    RecordEvidenceMirror, RecordLaneMirror, RecordLaneRowColumns, RecordVectorMirror,
};
use crate::mirrors::composite_row_pk;
use crate::schema::SchemaName;
use crate::seal::{
    AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, PaddingBucket, ValueAad,
    access_lookups, canonical_access_tokens, lookup_value, open_mirror, open_value, seal_mirror,
    seal_value, unwrap_data_key, wrap_data_key,
};
use crate::space::{
    EpochKeyMap, all_epoch_lookups, parse_epoch_i64, parse_rev_i64, parse_rfc3339_ms, rev_to_i64,
};

/// Exact archive v1 shape for `documents.sealed_meta.own` and `doc_standing.sealed_attest.own`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredDocOwn {
    pub(crate) doc_hash: String,
    #[serde(default)]
    pub(crate) speaker: Option<String>,
    pub(crate) rev: i64,
    pub(crate) by: String,
    pub(crate) at: String,
    pub(crate) assurance: Assurance,
    #[serde(default)]
    pub(crate) trace_id: Option<String>,
}

impl StoredDocOwn {
    /// Parse an optional `Value` stored in `StoredDocumentMeta.own`.
    pub(crate) fn from_opt_value(val: Option<&Value>) -> Result<Option<Self>, StoreError> {
        match val {
            None | Some(Value::Null) => Ok(None),
            Some(v) => serde_json::from_value(v.clone())
                .map(Some)
                .map_err(|e| StoreError::Corrupt(format!("stored doc_own json: {e}"))),
        }
    }

    /// Convert to archive v1 JSON `Value`.
    pub(crate) fn to_value(&self) -> Result<Value, StoreError> {
        serde_json::to_value(self).map_err(|e| StoreError::Corrupt(format!("doc_own json: {e}")))
    }
}

/// Plaintext payload sealed inside `<schema>.doc_standing.sealed_attest`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredDocStanding {
    pub(crate) doc_id: String,
    pub(crate) rev: Rev,
    pub(crate) collection: String,
    pub(crate) content_hash: String,
    pub(crate) held: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) own: Option<StoredDocOwn>,
}

/// Convert a slice of [`MemoryFlag`] to sorted, deduplicated wire strings.
pub(crate) fn flags_to_strings(flags: &[MemoryFlag]) -> Vec<String> {
    let mut names: Vec<String> = flags.iter().map(|f| f.as_str().to_owned()).collect();
    names.sort();
    names.dedup();
    names
}

/// Parse wire strings back into [`MemoryFlag`] values, failing closed on unknown spellings.
pub(crate) fn strings_to_flags(names: &[String]) -> Result<Vec<MemoryFlag>, StoreError> {
    names
        .iter()
        .map(|name| {
            MemoryFlag::parse(name).ok_or_else(|| {
                StoreError::Corrupt(format!("a lane row holds the unknown finding `{name}`"))
            })
        })
        .collect()
}

/// Plaintext payload sealed inside `<schema>.record_lane.sealed_lane`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredRecordLane {
    pub(crate) id: String,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
    pub(crate) texts: [Option<String>; MAX_TEXT_POINTERS],
    pub(crate) keys: Vec<(u8, String)>,
    pub(crate) flags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) match_digest: Option<[u8; 32]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) wording_hash: Option<String>,
    pub(crate) postings_count: i64,
}

impl StoredRecordLane {
    pub(crate) fn parsed_flags(&self) -> Result<Vec<MemoryFlag>, StoreError> {
        strings_to_flags(&self.flags)
    }
}

/// Plaintext payload sealed inside `<schema>.record_evidence.sealed_evidence`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredRecordEvidence {
    pub(crate) doc: String,
    pub(crate) doc_hash: String,
    pub(crate) units: Vec<u32>,
    pub(crate) rule: String,
    #[serde(default)]
    pub(crate) speaker: Option<String>,
    pub(crate) verbatim: bool,
}

impl StoredRecordEvidence {
    pub(crate) fn from_evidence(ev: &Evidence) -> Self {
        Self {
            doc: ev.doc.clone(),
            doc_hash: ev.doc_hash.as_str().to_owned(),
            units: ev.units.clone(),
            rule: ev.rule.clone(),
            speaker: ev.speaker.clone(),
            verbatim: ev.verbatim,
        }
    }
}

/// Plaintext payload sealed inside `<schema>.record_decisions.sealed_decision`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredRecordDecision {
    pub(crate) id: String,
    pub(crate) decision: String,
    pub(crate) wording_hash: String,
    pub(crate) by: String,
    pub(crate) at: String,
    pub(crate) assurance: Assurance,
    #[serde(default)]
    pub(crate) trace_id: Option<String>,
}

/// Opened `doc_standing` row.
#[derive(Debug, Clone)]
pub(crate) struct OpenedDocStanding {
    pub(crate) attest: StoredDocStanding,
    pub(crate) id_lookup: Vec<u8>,
    pub(crate) epoch: u64,
}

/// Opened `record_lane` row.
#[derive(Debug, Clone)]
pub(crate) struct OpenedRecordLane {
    pub(crate) mirror: RecordLaneMirror,
    pub(crate) payload: StoredRecordLane,
    pub(crate) epoch: u64,
    pub(crate) dk: DataKey,
}

/// Opened `record_evidence` row.
#[derive(Debug, Clone)]
pub(crate) struct OpenedRecordEvidence {
    pub(crate) mirror: RecordEvidenceMirror,
    pub(crate) payload: StoredRecordEvidence,
    pub(crate) epoch: u64,
}

/// Opened `record_decisions` row.
#[derive(Debug, Clone)]
pub(crate) struct OpenedRecordDecision {
    pub(crate) mirror: RecordDecisionMirror,
    pub(crate) payload: StoredRecordDecision,
    pub(crate) epoch: u64,
}

/// Opened `record_vectors` row.
#[derive(Debug, Clone)]
pub(crate) struct OpenedRecordVector {
    pub(crate) mirror: RecordVectorMirror,
    pub(crate) vector_bytes: Vec<u8>,
    pub(crate) epoch: u64,
}

/// Opened `record_charges` row.
#[derive(Debug, Clone)]
pub(crate) struct OpenedRecordCharge {
    pub(crate) mirror: RecordChargeMirror,
    pub(crate) epoch: u64,
}

pub(crate) const DOC_STANDING_SELECT: &str =
    "id_lookup, epoch, wrapped_key, sealed_attest, sealed_mirror";

pub(crate) const RECORD_LANE_SELECT: &str = "lane, ns, kind, id_lookup, epoch, rev, created_rev, created_at, updated_at, \
     match_digest_lookup, n0, n1, n2, n3, affirmed_seq, access, wrapped_key, sealed_lane, sealed_mirror";

pub(crate) const RECORD_EVIDENCE_SELECT: &str =
    "lane, epoch, doc_lookup, verbatim, access, wrapped_key, sealed_evidence, sealed_mirror";

pub(crate) const RECORD_DECISION_SELECT: &str = "seq, ns, kind, id_lookup, epoch, decision, by_lookup, at, trace_id, access, \
     wrapped_key, sealed_decision, sealed_mirror";

pub(crate) const RECORD_VECTOR_SELECT: &str =
    "lane, model, epoch, dims, access, wrapped_key, sealed_vector, sealed_mirror";

pub(crate) const RECORD_CHARGE_SELECT: &str =
    "lane, ns, kind, principal_lookup, postings, epoch, wrapped_key, sealed_mirror";

pub(crate) fn epoch_to_i64(epoch: u64) -> Result<i64, StoreError> {
    i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))
}

fn len_to_i32(v: u32) -> Result<i32, StoreError> {
    i32::try_from(v).map_err(|_| StoreError::Corrupt("token length exceeds i32".to_owned()))
}

/// Upsert one `doc_standing` row under `epoch`, removing any stale lookup under older `live_epochs`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn upsert_doc_standing(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
    attest: &StoredDocStanding,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let epoch_i64 = epoch_to_i64(epoch)?;
    let new_lookup = lookup_value(lk, LookupDomain::DocId, attest.doc_id.as_bytes());

    let all_lookups = all_epoch_lookups(
        LookupDomain::DocId,
        attest.doc_id.as_bytes(),
        live_epochs,
        keys,
    )?;
    for old_lk in &all_lookups {
        if *old_lk != new_lookup {
            tx.execute(
                &format!("DELETE FROM {s}.doc_standing WHERE id_lookup OPERATOR(pg_catalog.=) $1"),
                &[old_lk],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
    }

    let dk = DataKey::generate()?;
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "doc_standing", &new_lookup, &dk)?;
    let attest_bytes = serde_json::to_vec(attest)
        .map_err(|e| StoreError::Corrupt(format!("doc_standing json: {e}")))?;
    let sealed_attest = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "doc_standing",
            row_id: &attest.doc_id,
            rev: 0,
            column: "sealed_attest",
        },
        &attest_bytes,
        PaddingBucket::Content,
    )?;
    let mirror = DocStandingMirror {
        id: attest.doc_id.clone(),
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "doc_standing", AAD_VERSION_V2, &mirror)?;

    tx.execute(
        &format!(
            "INSERT INTO {s}.doc_standing \
             (id_lookup, epoch, wrapped_key, sealed_attest, sealed_mirror) \
             VALUES ($1, $2, $3, $4, $5) \
             ON CONFLICT (id_lookup) DO UPDATE SET \
              epoch = EXCLUDED.epoch, wrapped_key = EXCLUDED.wrapped_key, \
              sealed_attest = EXCLUDED.sealed_attest, sealed_mirror = EXCLUDED.sealed_mirror"
        ),
        &[
            &new_lookup,
            &epoch_i64,
            &wrapped_key,
            &sealed_attest,
            &sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Build and upsert `doc_standing` directly from an already-opened `documents` row.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn sync_doc_standing_from_head(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
    opened: &OpenedDocumentHead,
) -> Result<(), StoreError> {
    let doc_meta = doc_meta_from_head(opened)?;
    let own = StoredDocOwn::from_opt_value(opened.meta.own.as_ref())?;
    let held = opened.meta.held_hash.as_deref() == Some(doc_meta.content_hash.as_str());
    let attest = StoredDocStanding {
        doc_id: opened.mirror.id.clone(),
        rev: parse_rev_i64(opened.mirror.rev)?,
        collection: opened.mirror.collection.clone(),
        content_hash: doc_meta.content_hash.as_str().to_owned(),
        held,
        own,
    };
    upsert_doc_standing(
        tx,
        schema,
        space_id,
        epoch,
        ek,
        lk,
        live_epochs,
        keys,
        &attest,
    )
    .await
}

/// Delete all `doc_standing` rows matching `doc_id` across all `live_epochs`.
pub(crate) async fn delete_doc_standing(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    doc_id: &str,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let lookups = all_epoch_lookups(LookupDomain::DocId, doc_id.as_bytes(), live_epochs, keys)?;
    tx.execute(
        &format!("DELETE FROM {s}.doc_standing WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"),
        &[&lookups],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Open and verify one `doc_standing` row.
pub(crate) fn open_doc_standing_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedDocStanding, StoreError> {
    let id_lookup: Vec<u8> = row.get(0);
    let epoch = parse_epoch_i64(row.get(1))?;
    let wrapped_key: Vec<u8> = row.get(2);
    let sealed_attest: Vec<u8> = row.get(3);
    let sealed_mirror: Vec<u8> = row.get(4);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "doc_standing",
        &id_lookup,
        &wrapped_key,
    )?;
    let (mirror, _): (DocStandingMirror, _) = open_mirror(
        &dk,
        space_id,
        "doc_standing",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(lk, &id_lookup)?;
    let plain = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "doc_standing",
            row_id: &mirror.id,
            rev: 0,
            column: "sealed_attest",
        },
        &sealed_attest,
        PaddingBucket::Content,
    )?;
    let attest: StoredDocStanding = serde_json::from_slice(&plain)
        .map_err(|e| StoreError::Corrupt(format!("doc_standing sealed_attest json: {e}")))?;
    if attest.doc_id != mirror.id {
        return Err(StoreError::Corrupt(
            "doc_standing sealed_attest doc_id disagrees with mirror".to_owned(),
        ));
    }
    Ok(OpenedDocStanding {
        attest,
        id_lookup,
        epoch,
    })
}

/// Inputs for sealing a `<schema>.record_lane` row.
pub(crate) struct RecordLaneInput<'a> {
    pub(crate) lane: i64,
    pub(crate) rec_uid: i64,
    pub(crate) ns: &'a str,
    pub(crate) kind: &'a str,
    pub(crate) id: &'a str,
    pub(crate) rev: Rev,
    pub(crate) created_rev: Rev,
    pub(crate) created_at: &'a str,
    pub(crate) updated_at: &'a str,
    pub(crate) extracted: &'a Extracted,
    pub(crate) flags: &'a [MemoryFlag],
    pub(crate) affirmed_seq: Option<i64>,
    pub(crate) access: &'a [String],
}

struct SealedRecordLaneRow {
    epoch_i64: i64,
    rev_i64: i64,
    created_rev_i64: i64,
    created_at_ms: i64,
    updated_at_ms: i64,
    id_lookup: Vec<u8>,
    match_digest_lookup: Option<Vec<u8>>,
    n0: i32,
    n1: i32,
    n2: i32,
    n3: i32,
    access_lks: Vec<Vec<u8>>,
    wrapped_key: Vec<u8>,
    sealed_lane: Vec<u8>,
    sealed_mirror: Vec<u8>,
}

fn seal_record_lane_input(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    input: &RecordLaneInput<'_>,
) -> Result<SealedRecordLaneRow, StoreError> {
    let epoch_i64 = epoch_to_i64(epoch)?;
    let rev_i64 = rev_to_i64(input.rev)?;
    let created_rev_i64 = rev_to_i64(input.created_rev)?;
    let created_at_ms = parse_rfc3339_ms(input.created_at).ok_or_else(|| {
        StoreError::invalid(format!("invalid record created_at `{}`", input.created_at))
    })?;
    let updated_at_ms = parse_rfc3339_ms(input.updated_at).ok_or_else(|| {
        StoreError::invalid(format!("invalid record updated_at `{}`", input.updated_at))
    })?;
    let access_plain = canonical_access_tokens(input.access);
    let access_lks = access_lookups(lk, &access_plain);
    let id_lookup = lookup_value(lk, LookupDomain::RecordId, input.id.as_bytes());
    let match_digest_lookup = input
        .extracted
        .match_digest
        .as_ref()
        .map(|d| lookup_value(lk, LookupDomain::LaneMatchDigest, d));

    let [n0, n1, n2, n3] = [
        len_to_i32(input.extracted.lengths[0])?,
        len_to_i32(input.extracted.lengths[1])?,
        len_to_i32(input.extracted.lengths[2])?,
        len_to_i32(input.extracted.lengths[3])?,
    ];
    let postings_count = i64::try_from(input.extracted.terms.len())
        .map_err(|_| StoreError::Corrupt("postings_count exceeds i64".to_owned()))?;

    let dk = DataKey::generate()?;
    let pk_bytes = input.lane.to_be_bytes();
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "record_lane", &pk_bytes, &dk)?;

    let payload = StoredRecordLane {
        id: input.id.to_owned(),
        created_at: input.created_at.to_owned(),
        updated_at: input.updated_at.to_owned(),
        texts: input.extracted.texts.clone(),
        keys: input.extracted.keys.clone(),
        flags: flags_to_strings(input.flags),
        match_digest: input.extracted.match_digest,
        wording_hash: input
            .extracted
            .wording_hash
            .as_ref()
            .map(|h| h.as_str().to_owned()),
        postings_count,
    };
    let payload_bytes = serde_json::to_vec(&payload)
        .map_err(|e| StoreError::Corrupt(format!("record_lane payload json: {e}")))?;
    let sealed_lane = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "record_lane",
            row_id: input.id,
            rev: input.rev,
            column: "sealed_lane",
        },
        &payload_bytes,
        PaddingBucket::Content,
    )?;
    let mirror = RecordLaneMirror {
        lane: input.lane,
        ns: input.ns.to_owned(),
        kind: input.kind.to_owned(),
        id: input.id.to_owned(),
        rev: rev_i64,
        created_rev: created_rev_i64,
        created_at: created_at_ms,
        updated_at: updated_at_ms,
        match_digest: input.extracted.match_digest,
        n0,
        n1,
        n2,
        n3,
        affirmed_seq: input.affirmed_seq,
        access: access_plain,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "record_lane", AAD_VERSION_V2, &mirror)?;
    Ok(SealedRecordLaneRow {
        epoch_i64,
        rev_i64,
        created_rev_i64,
        created_at_ms,
        updated_at_ms,
        id_lookup,
        match_digest_lookup,
        n0,
        n1,
        n2,
        n3,
        access_lks,
        wrapped_key,
        sealed_lane,
        sealed_mirror,
    })
}

/// Strictly insert one new `<schema>.record_lane` row under `epoch` with a fresh `DataKey`.
/// Never overwrites an existing lane id so a corrupt `next_lane` counter cannot clobber another
/// record's lane.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_record_lane(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    input: &RecordLaneInput<'_>,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let sealed = seal_record_lane_input(space_id, epoch, ek, lk, input)?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.record_lane \
             (lane, rec_uid, ns, kind, id_lookup, epoch, rev, created_rev, created_at, updated_at, \
              match_digest_lookup, n0, n1, n2, n3, affirmed_seq, access, wrapped_key, \
              sealed_lane, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)"
        ),
        &[
            &input.lane,
            &input.rec_uid,
            &input.ns,
            &input.kind,
            &sealed.id_lookup,
            &sealed.epoch_i64,
            &sealed.rev_i64,
            &sealed.created_rev_i64,
            &sealed.created_at_ms,
            &sealed.updated_at_ms,
            &sealed.match_digest_lookup,
            &sealed.n0,
            &sealed.n1,
            &sealed.n2,
            &sealed.n3,
            &input.affirmed_seq,
            &sealed.access_lks,
            &sealed.wrapped_key,
            &sealed.sealed_lane,
            &sealed.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Update one existing `<schema>.record_lane` row in place under `epoch` with a fresh `DataKey`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn update_record_lane(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    input: &RecordLaneInput<'_>,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let sealed = seal_record_lane_input(space_id, epoch, ek, lk, input)?;
    let affected = tx
        .execute(
            &format!(
                "UPDATE {s}.record_lane \
                 SET id_lookup = $1, epoch = $2, rev = $3, created_rev = $4, \
                     created_at = $5, updated_at = $6, match_digest_lookup = $7, \
                     n0 = $8, n1 = $9, n2 = $10, n3 = $11, affirmed_seq = $12, \
                     access = $13, wrapped_key = $14, sealed_lane = $15, \
                     sealed_mirror = $16 \
                 WHERE lane OPERATOR(pg_catalog.=) $17 \
                   AND rec_uid OPERATOR(pg_catalog.=) $18"
            ),
            &[
                &sealed.id_lookup,
                &sealed.epoch_i64,
                &sealed.rev_i64,
                &sealed.created_rev_i64,
                &sealed.created_at_ms,
                &sealed.updated_at_ms,
                &sealed.match_digest_lookup,
                &sealed.n0,
                &sealed.n1,
                &sealed.n2,
                &sealed.n3,
                &input.affirmed_seq,
                &sealed.access_lks,
                &sealed.wrapped_key,
                &sealed.sealed_lane,
                &sealed.sealed_mirror,
                &input.lane,
                &input.rec_uid,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if affected != 1 {
        return Err(StoreError::Corrupt(format!(
            "record_lane {} did not match expected rec_uid {}",
            input.lane, input.rec_uid
        )));
    }
    Ok(())
}

/// Update `record_lane.affirmed_seq` and re-seal its mirror under its existing `DataKey`.
pub(crate) async fn update_record_lane_affirmed_seq(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    opened: &OpenedRecordLane,
    affirmed_seq: Option<i64>,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let mut mirror = opened.mirror.clone();
    mirror.affirmed_seq = affirmed_seq;
    let (sealed_mirror, _) =
        seal_mirror(&opened.dk, space_id, "record_lane", AAD_VERSION_V2, &mirror)?;
    tx.execute(
        &format!(
            "UPDATE {s}.record_lane \
             SET affirmed_seq = $1, sealed_mirror = $2 \
             WHERE lane OPERATOR(pg_catalog.=) $3"
        ),
        &[&affirmed_seq, &sealed_mirror, &opened.mirror.lane],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Open and verify one `<schema>.record_lane` row.
pub(crate) fn open_record_lane_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedRecordLane, StoreError> {
    let lane: i64 = row.get(0);
    let ns: String = row.get(1);
    let kind: String = row.get(2);
    let id_lookup: Vec<u8> = row.get(3);
    let epoch = parse_epoch_i64(row.get(4))?;
    let rev_i64: i64 = row.get(5);
    let created_rev: i64 = row.get(6);
    let created_at: i64 = row.get(7);
    let updated_at: i64 = row.get(8);
    let match_digest_lookup: Option<Vec<u8>> = row.get(9);
    let n0: i32 = row.get(10);
    let n1: i32 = row.get(11);
    let n2: i32 = row.get(12);
    let n3: i32 = row.get(13);
    let affirmed_seq: Option<i64> = row.get(14);
    let access: Vec<Vec<u8>> = row.get(15);
    let wrapped_key: Vec<u8> = row.get(16);
    let sealed_lane: Vec<u8> = row.get(17);
    let sealed_mirror: Vec<u8> = row.get(18);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let pk_bytes = lane.to_be_bytes();
    let dk = unwrap_data_key(ek, space_id, epoch, "record_lane", &pk_bytes, &wrapped_key)?;
    let (mirror, _): (RecordLaneMirror, _) =
        open_mirror(&dk, space_id, "record_lane", AAD_VERSION_V2, &sealed_mirror)?;
    mirror.verify(
        lk,
        &RecordLaneRowColumns {
            lane,
            ns: &ns,
            kind: &kind,
            id_lookup: &id_lookup,
            rev: rev_i64,
            created_rev,
            created_at,
            updated_at,
            match_digest_lookup: match_digest_lookup.as_deref(),
            n0,
            n1,
            n2,
            n3,
            affirmed_seq,
            access: &access,
        },
    )?;

    let rev = parse_rev_i64(rev_i64)?;
    let plain = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "record_lane",
            row_id: &mirror.id,
            rev,
            column: "sealed_lane",
        },
        &sealed_lane,
        PaddingBucket::Content,
    )?;
    let payload: StoredRecordLane = serde_json::from_slice(&plain)
        .map_err(|e| StoreError::Corrupt(format!("record_lane sealed_lane json: {e}")))?;
    if payload.id != mirror.id || payload.match_digest != mirror.match_digest {
        return Err(StoreError::Corrupt(
            "record_lane sealed_lane disagrees with mirror".to_owned(),
        ));
    }
    Ok(OpenedRecordLane {
        mirror,
        payload,
        epoch,
        dk,
    })
}

/// Replace all `record_terms` rows for `lane` under `epoch` and update `record_kinds.postings`.
/// Returns the new posting count written for `lane`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_lane_terms(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    ns: &str,
    kind: &str,
    lane: i64,
    epoch: u64,
    lk: &LookupKey,
    access: &[String],
    terms: &[(u8, String, u32)],
    update_kind_postings: bool,
) -> Result<i64, StoreError> {
    let s = schema.as_str();
    let epoch_i64 = epoch_to_i64(epoch)?;
    let access_plain = canonical_access_tokens(access);
    let access_lks = access_lookups(lk, &access_plain);

    let removed = tx
        .execute(
            &format!("DELETE FROM {s}.record_terms WHERE lane OPERATOR(pg_catalog.=) $1"),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let removed_i64 = i64::try_from(removed)
        .map_err(|_| StoreError::Corrupt("removed postings overflow".to_owned()))?;

    let insert_sql = format!(
        "INSERT INTO {s}.record_terms \
         (ns, kind, field, term_lookup, lane, tf, epoch, access) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
    );
    let mut added_i64 = 0i64;
    for (field, term, tf) in terms {
        let field_i16 = i16::from(*field);
        let term_lookup = lookup_value(lk, LookupDomain::LaneTerm, term.as_bytes());
        let tf_i32 = len_to_i32(*tf)?;
        tx.execute(
            &insert_sql,
            &[
                &ns,
                &kind,
                &field_i16,
                &term_lookup,
                &lane,
                &tf_i32,
                &epoch_i64,
                &access_lks,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        added_i64 += 1;
    }

    let delta = added_i64 - removed_i64;
    if update_kind_postings && delta != 0 {
        tx.execute(
            &format!(
                "UPDATE {s}.record_kinds \
                 SET postings = GREATEST(0::bigint, postings OPERATOR(pg_catalog.+) $1) \
                 WHERE ns OPERATOR(pg_catalog.=) $2 AND kind OPERATOR(pg_catalog.=) $3"
            ),
            &[&delta, &ns, &kind],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }
    Ok(added_i64)
}

/// Replace all `record_keys` rows for `lane` under `epoch`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_lane_keys(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    ns: &str,
    kind: &str,
    lane: i64,
    epoch: u64,
    lk: &LookupKey,
    access: &[String],
    keys: &[(u8, String)],
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let epoch_i64 = epoch_to_i64(epoch)?;
    let access_plain = canonical_access_tokens(access);
    let access_lks = access_lookups(lk, &access_plain);

    tx.execute(
        &format!("DELETE FROM {s}.record_keys WHERE lane OPERATOR(pg_catalog.=) $1"),
        &[&lane],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let insert_sql = format!(
        "INSERT INTO {s}.record_keys \
         (ns, kind, key_pos, value_lookup, lane, epoch, access) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)"
    );
    for (key_pos, val) in keys {
        let pos_i16 = i16::from(*key_pos);
        let value_lookup = lookup_value(lk, LookupDomain::LaneKeyValue, val.as_bytes());
        tx.execute(
            &insert_sql,
            &[
                &ns,
                &kind,
                &pos_i16,
                &value_lookup,
                &lane,
                &epoch_i64,
                &access_lks,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }
    Ok(())
}

/// Upsert (or delete when `principal` is `None`) the `record_charges` row for `lane`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_lane_charge(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    lane: i64,
    ns: &str,
    kind: &str,
    principal: Option<&str>,
    postings: i64,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let Some(principal) = principal else {
        tx.execute(
            &format!("DELETE FROM {s}.record_charges WHERE lane OPERATOR(pg_catalog.=) $1"),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        return Ok(());
    };
    let epoch_i64 = epoch_to_i64(epoch)?;
    let principal_lookup = lookup_value(lk, LookupDomain::Owner, principal.as_bytes());
    let dk = DataKey::generate()?;
    let pk_bytes = lane.to_be_bytes();
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "record_charges", &pk_bytes, &dk)?;
    let mirror = RecordChargeMirror {
        lane,
        ns: ns.to_owned(),
        kind: kind.to_owned(),
        principal: principal.to_owned(),
        postings,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "record_charges", AAD_VERSION_V2, &mirror)?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.record_charges \
             (lane, ns, kind, principal_lookup, postings, epoch, wrapped_key, sealed_mirror) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             ON CONFLICT (lane) DO UPDATE SET \
              ns = EXCLUDED.ns, kind = EXCLUDED.kind, \
              principal_lookup = EXCLUDED.principal_lookup, postings = EXCLUDED.postings, \
              epoch = EXCLUDED.epoch, wrapped_key = EXCLUDED.wrapped_key, \
              sealed_mirror = EXCLUDED.sealed_mirror"
        ),
        &[
            &lane,
            &ns,
            &kind,
            &principal_lookup,
            &postings,
            &epoch_i64,
            &wrapped_key,
            &sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Open and verify one `record_charges` row.
pub(crate) fn open_record_charge_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedRecordCharge, StoreError> {
    let lane: i64 = row.get(0);
    let ns: String = row.get(1);
    let kind: String = row.get(2);
    let principal_lookup: Vec<u8> = row.get(3);
    let postings: i64 = row.get(4);
    let epoch = parse_epoch_i64(row.get(5))?;
    let wrapped_key: Vec<u8> = row.get(6);
    let sealed_mirror: Vec<u8> = row.get(7);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let pk_bytes = lane.to_be_bytes();
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "record_charges",
        &pk_bytes,
        &wrapped_key,
    )?;
    let (mirror, _): (RecordChargeMirror, _) = open_mirror(
        &dk,
        space_id,
        "record_charges",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(lk, lane, &ns, &kind, &principal_lookup, postings)?;
    Ok(OpenedRecordCharge { mirror, epoch })
}

/// Upsert one `<schema>.record_evidence` row under `epoch`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_lane_evidence(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    lane: i64,
    access: &[String],
    ev: &StoredRecordEvidence,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let epoch_i64 = epoch_to_i64(epoch)?;
    let doc_lookup = lookup_value(lk, LookupDomain::DocId, ev.doc.as_bytes());
    let access_plain = canonical_access_tokens(access);
    let access_lks = access_lookups(lk, &access_plain);
    let dk = DataKey::generate()?;
    let pk_bytes = lane.to_be_bytes();
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "record_evidence", &pk_bytes, &dk)?;
    let payload_bytes = serde_json::to_vec(ev)
        .map_err(|e| StoreError::Corrupt(format!("record_evidence json: {e}")))?;
    let row_id_str = lane.to_string();
    let sealed_evidence = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "record_evidence",
            row_id: &row_id_str,
            rev: 0,
            column: "sealed_evidence",
        },
        &payload_bytes,
        PaddingBucket::Content,
    )?;
    let mirror = RecordEvidenceMirror {
        lane,
        doc: ev.doc.clone(),
        verbatim: ev.verbatim,
        access: access_plain,
    };
    let (sealed_mirror, _) =
        seal_mirror(&dk, space_id, "record_evidence", AAD_VERSION_V2, &mirror)?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.record_evidence \
             (lane, epoch, doc_lookup, verbatim, access, wrapped_key, sealed_evidence, sealed_mirror) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             ON CONFLICT (lane) DO UPDATE SET \
              epoch = EXCLUDED.epoch, doc_lookup = EXCLUDED.doc_lookup, \
              verbatim = EXCLUDED.verbatim, access = EXCLUDED.access, \
              wrapped_key = EXCLUDED.wrapped_key, sealed_evidence = EXCLUDED.sealed_evidence, \
              sealed_mirror = EXCLUDED.sealed_mirror"
        ),
        &[
            &lane,
            &epoch_i64,
            &doc_lookup,
            &ev.verbatim,
            &access_lks,
            &wrapped_key,
            &sealed_evidence,
            &sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Open and verify one `record_evidence` row.
pub(crate) fn open_record_evidence_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedRecordEvidence, StoreError> {
    let lane: i64 = row.get(0);
    let epoch = parse_epoch_i64(row.get(1))?;
    let doc_lookup: Vec<u8> = row.get(2);
    let verbatim: bool = row.get(3);
    let access: Vec<Vec<u8>> = row.get(4);
    let wrapped_key: Vec<u8> = row.get(5);
    let sealed_evidence: Vec<u8> = row.get(6);
    let sealed_mirror: Vec<u8> = row.get(7);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let pk_bytes = lane.to_be_bytes();
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "record_evidence",
        &pk_bytes,
        &wrapped_key,
    )?;
    let (mirror, _): (RecordEvidenceMirror, _) = open_mirror(
        &dk,
        space_id,
        "record_evidence",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(lk, lane, &doc_lookup, verbatim, &access)?;
    let row_id_str = lane.to_string();
    let plain = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "record_evidence",
            row_id: &row_id_str,
            rev: 0,
            column: "sealed_evidence",
        },
        &sealed_evidence,
        PaddingBucket::Content,
    )?;
    let payload: StoredRecordEvidence = serde_json::from_slice(&plain)
        .map_err(|e| StoreError::Corrupt(format!("record_evidence sealed_evidence json: {e}")))?;
    if payload.doc != mirror.doc || payload.verbatim != mirror.verbatim {
        return Err(StoreError::Corrupt(
            "record_evidence sealed_evidence disagrees with mirror".to_owned(),
        ));
    }
    Ok(OpenedRecordEvidence {
        mirror,
        payload,
        epoch,
    })
}

/// Upsert one `<schema>.record_vectors` row under `epoch`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn write_lane_vector(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    lane: i64,
    model: &str,
    vector_bytes: &[u8],
    access: &[String],
) -> Result<(), StoreError> {
    if vector_bytes.is_empty() || !vector_bytes.len().is_multiple_of(4) {
        return Err(StoreError::invalid(
            "record vector bytes must be non-empty f32s",
        ));
    }
    let dims = i32::try_from(vector_bytes.len() / 4)
        .map_err(|_| StoreError::invalid("record vector dimensions exceed i32"))?;
    let s = schema.as_str();
    let epoch_i64 = epoch_to_i64(epoch)?;
    let access_plain = canonical_access_tokens(access);
    let access_lks = access_lookups(lk, &access_plain);

    let dk = DataKey::generate()?;
    let pk_bytes = composite_row_pk(&[&lane.to_be_bytes(), model.as_bytes()]);
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "record_vectors", &pk_bytes, &dk)?;
    let row_id_str = format!("{lane}:{model}");
    let sealed_vector = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "record_vectors",
            row_id: &row_id_str,
            rev: 0,
            column: "sealed_vector",
        },
        vector_bytes,
        PaddingBucket::Content,
    )?;
    let mirror = RecordVectorMirror {
        lane,
        model: model.to_owned(),
        dims,
        access: access_plain,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "record_vectors", AAD_VERSION_V2, &mirror)?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.record_vectors \
             (lane, model, epoch, dims, access, wrapped_key, sealed_vector, sealed_mirror) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             ON CONFLICT (lane, model) DO UPDATE SET \
              epoch = EXCLUDED.epoch, dims = EXCLUDED.dims, access = EXCLUDED.access, \
              wrapped_key = EXCLUDED.wrapped_key, sealed_vector = EXCLUDED.sealed_vector, \
              sealed_mirror = EXCLUDED.sealed_mirror"
        ),
        &[
            &lane,
            &model,
            &epoch_i64,
            &dims,
            &access_lks,
            &wrapped_key,
            &sealed_vector,
            &sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Open and verify one `record_vectors` row.
pub(crate) fn open_record_vector_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedRecordVector, StoreError> {
    let lane: i64 = row.get(0);
    let model: String = row.get(1);
    let epoch = parse_epoch_i64(row.get(2))?;
    let dims: i32 = row.get(3);
    let access: Vec<Vec<u8>> = row.get(4);
    let wrapped_key: Vec<u8> = row.get(5);
    let sealed_vector: Vec<u8> = row.get(6);
    let sealed_mirror: Vec<u8> = row.get(7);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let pk_bytes = composite_row_pk(&[&lane.to_be_bytes(), model.as_bytes()]);
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "record_vectors",
        &pk_bytes,
        &wrapped_key,
    )?;
    let (mirror, _): (RecordVectorMirror, _) = open_mirror(
        &dk,
        space_id,
        "record_vectors",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(lk, lane, &model, dims, &access)?;
    let row_id_str = format!("{lane}:{model}");
    let vector_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "record_vectors",
            row_id: &row_id_str,
            rev: 0,
            column: "sealed_vector",
        },
        &sealed_vector,
        PaddingBucket::Content,
    )?;
    if vector_bytes.len() != usize::try_from(dims).unwrap_or(0) * 4 {
        return Err(StoreError::Corrupt(
            "record_vectors sealed_vector length disagrees with dims".to_owned(),
        ));
    }
    Ok(OpenedRecordVector {
        mirror,
        vector_bytes,
        epoch,
    })
}

/// Insert one `<schema>.record_decisions` row under `epoch`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_record_decision(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    seq: i64,
    ns: &str,
    kind: &str,
    access: &[String],
    payload: &StoredRecordDecision,
) -> Result<(), StoreError> {
    if payload.decision != Decision::Affirm.as_str()
        && payload.decision != Decision::Withdraw.as_str()
    {
        return Err(StoreError::invalid("decision must be affirm or withdraw"));
    }
    let s = schema.as_str();
    let epoch_i64 = epoch_to_i64(epoch)?;
    let at_ms = parse_rfc3339_ms(&payload.at).ok_or_else(|| {
        StoreError::invalid(format!("invalid decision timestamp `{}`", payload.at))
    })?;
    let id_lookup = lookup_value(lk, LookupDomain::RecordId, payload.id.as_bytes());
    let by_lookup = lookup_value(lk, LookupDomain::Owner, payload.by.as_bytes());
    let access_plain = canonical_access_tokens(access);
    let access_lks = access_lookups(lk, &access_plain);

    let dk = DataKey::generate()?;
    let pk_bytes = seq.to_be_bytes();
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "record_decisions", &pk_bytes, &dk)?;
    let payload_bytes = serde_json::to_vec(payload)
        .map_err(|e| StoreError::Corrupt(format!("record_decisions json: {e}")))?;
    let seq_u64 = parse_rev_i64(seq)?;
    let sealed_decision = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "record_decisions",
            row_id: &payload.id,
            rev: seq_u64,
            column: "sealed_decision",
        },
        &payload_bytes,
        PaddingBucket::Content,
    )?;
    let mirror = RecordDecisionMirror {
        seq,
        ns: ns.to_owned(),
        kind: kind.to_owned(),
        id: payload.id.clone(),
        decision: payload.decision.clone(),
        by: payload.by.clone(),
        at: at_ms,
        trace_id: payload.trace_id.clone(),
        access: access_plain,
    };
    let (sealed_mirror, _) =
        seal_mirror(&dk, space_id, "record_decisions", AAD_VERSION_V2, &mirror)?;
    tx.execute(
        &format!(
            "INSERT INTO {s}.record_decisions \
             (seq, ns, kind, id_lookup, epoch, decision, by_lookup, at, trace_id, access, \
              wrapped_key, sealed_decision, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)"
        ),
        &[
            &seq,
            &ns,
            &kind,
            &id_lookup,
            &epoch_i64,
            &payload.decision,
            &by_lookup,
            &at_ms,
            &payload.trace_id,
            &access_lks,
            &wrapped_key,
            &sealed_decision,
            &sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Open and verify one `record_decisions` row.
pub(crate) fn open_record_decision_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedRecordDecision, StoreError> {
    let seq: i64 = row.get(0);
    let ns: String = row.get(1);
    let kind: String = row.get(2);
    let id_lookup: Vec<u8> = row.get(3);
    let epoch = parse_epoch_i64(row.get(4))?;
    let decision: String = row.get(5);
    let by_lookup: Vec<u8> = row.get(6);
    let at: i64 = row.get(7);
    let trace_id: Option<String> = row.get(8);
    let access: Vec<Vec<u8>> = row.get(9);
    let wrapped_key: Vec<u8> = row.get(10);
    let sealed_decision: Vec<u8> = row.get(11);
    let sealed_mirror: Vec<u8> = row.get(12);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let pk_bytes = seq.to_be_bytes();
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "record_decisions",
        &pk_bytes,
        &wrapped_key,
    )?;
    let (mirror, _): (RecordDecisionMirror, _) = open_mirror(
        &dk,
        space_id,
        "record_decisions",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(
        lk,
        &RecordDecisionRowColumns {
            seq,
            ns: &ns,
            kind: &kind,
            id_lookup: &id_lookup,
            decision: &decision,
            by_lookup: &by_lookup,
            at,
            trace_id: trace_id.as_deref(),
            access: &access,
        },
    )?;
    let seq_u64 = parse_rev_i64(seq)?;
    let plain = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "record_decisions",
            row_id: &mirror.id,
            rev: seq_u64,
            column: "sealed_decision",
        },
        &sealed_decision,
        PaddingBucket::Content,
    )?;
    let payload: StoredRecordDecision = serde_json::from_slice(&plain)
        .map_err(|e| StoreError::Corrupt(format!("record_decisions sealed_decision json: {e}")))?;
    if payload.id != mirror.id
        || payload.decision != mirror.decision
        || payload.by != mirror.by
        || payload.trace_id != mirror.trace_id
    {
        return Err(StoreError::Corrupt(
            "record_decisions sealed_decision disagrees with mirror".to_owned(),
        ));
    }
    Ok(OpenedRecordDecision {
        mirror,
        payload,
        epoch,
    })
}

/// Parse a `ContentHash` from a stored string, mapping errors to `StoreError::Corrupt`.
pub(crate) fn parse_content_hash(raw: &str) -> Result<ContentHash, StoreError> {
    ContentHash::parse(raw)
        .map_err(|e| StoreError::Corrupt(format!("stored content hash `{raw}`: {e}")))
}
