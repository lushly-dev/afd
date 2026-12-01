//! Row sealing, opening, mirror verification, partition-keyed term/prefix encoding, and
//! domain conversions for the PostgreSQL memory store (phase 6 specification, sections 4.6 and
//! 4.9; D82, D140).

use std::collections::BTreeSet;

use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::Row;
use umbel_store::memory::{Invalidation, InvalidationReason, MemoryChangeKind, tokenizer::tokens};
use umbel_store::{
    Actor, Authority, ContentHash, Envelope, MemoryClass, MemoryFlag, Millis, Rev, Sensitivity,
    StoreError, canonical_json,
};
use zeroize::Zeroizing;

use crate::mirrors::{
    MemoryKeyMirror, MemoryPartitionMirror, MemoryRecordMirror, MemoryRecordRowColumns,
    MemoryVersionMirror, MemoryVersionRowColumns,
};
use crate::seal::{
    AAD_VERSION_V2, DataKey, EpochKey, KEY_BYTES, LookupDomain, LookupKey, MemoryAad,
    MemorySealPart, PaddingBucket, PartitionLookupKey, ValueAad, access_lookups,
    canonical_access_json, canonical_access_tokens, derive_partition_lookup_key, fill_random,
    lookup_value, open_memory_part, open_mirror, open_raw, open_value, pad, partition_id_lookup,
    partition_lookup_value, seal_memory_part, seal_mirror, seal_raw, seal_value, unpad,
    unwrap_data_key, wrap_data_key,
};
use crate::space::EpochKeyMap;

/// Maximum prefix length indexed in `memory_terms.prefixes` (section 4.9).
pub(crate) const MAX_INDEXED_PREFIX_CHARS: usize = 6;
/// Minimum padded array length for `memory_terms.{terms,prefixes}` (section 4.9).
pub(crate) const MIN_PADDED_TERM_ARRAY: usize = 16;

/// `memory_markers.kind` for a forgotten record tombstone.
pub(crate) const MARKER_TOMBSTONE_FORGET: &str = "tombstone:forget";
/// `memory_markers.kind` for a `memory-erase` tombstone.
pub(crate) const MARKER_TOMBSTONE_ERASE: &str = "tombstone:erase";
/// `memory_markers.kind` for a recovered forget tombstone.
pub(crate) const MARKER_TOMBSTONE_RECOVERED: &str = "tombstone:forget-recovered";
/// `memory_markers.kind` for an erased capture-key prefix.
pub(crate) const MARKER_CAPTURE_ERASURE: &str = "capture_erasure";
/// `memory_markers.kind` for a write idempotency receipt.
pub(crate) const MARKER_IDEMPOTENCY: &str = "idempotency";
/// `memory_markers.kind` for an epoch-sealed blind-erasure target index entry (zero record-key read).
pub(crate) const MARKER_ERASE_TARGET: &str = "erase_target";

/// Prefix tagging epoch-sealed pending mirrors (unavailable record-key epoch after archive import).
pub(crate) const PENDING_MIRROR_MAGIC: &[u8] = b"UMB_PEND\0";

/// Whether `blob` is an epoch-sealed pending mirror.
pub(crate) fn is_pending_mirror(blob: &[u8]) -> bool {
    blob.starts_with(PENDING_MIRROR_MAGIC)
}

/// Synthetic `instance_id` for positive-`seq` notice entries in `memory_erasure_outbox`.
pub(crate) const OUTBOX_LOG_INSTANCE: &str = "@log";
/// Prefix for dry-run rows stored in `memory_erase_requests` (real request ids start with `x-`).
pub(crate) const DRY_RUN_REQUEST_PREFIX: &str = "dry-";

/// Bitmask for `MemoryFlag::HiddenText`.
const FLAG_HIDDEN_TEXT: i32 = 1 << 0;
/// Bitmask for `MemoryFlag::InstructionLike`.
const FLAG_INSTRUCTION_LIKE: i32 = 1 << 1;

/// Columns selected for `memory_partitions`.
pub(crate) const PARTITION_SELECT: &str =
    "partition_id, epoch, access, wrapped_key, sealed_access, sealed_mirror";
/// Columns selected for `memory_keys`.
pub(crate) const KEY_SELECT: &str =
    "record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror";
/// Columns selected for `memory_records` (aliased `r`).
pub(crate) const RECORD_SELECT_ALIASED: &str = "r.record_lookup, r.partition_id, r.epoch, \
    r.class, r.owner_lookup, r.project_lookup, r.agent_id_lookup, r.agent_lookup, \
    r.session_lookup, r.capture_key_lookup, r.content_hash_lookup, r.tags, r.flags, r.flagged, \
    r.expires_at, r.created_rev, r.stored_bytes, r.sensitivity, r.aad_version, r.access, \
    r.sealed_record, r.sealed_mirror";
/// Column count in [`RECORD_SELECT_ALIASED`].
pub(crate) const RECORD_COL_COUNT: usize = 22;
/// Columns selected for `memory_versions` (aliased `v`).
pub(crate) const VERSION_SELECT_ALIASED: &str = "v.record_lookup, v.record_version, \
    v.partition_id, v.epoch, v.valid_from, v.valid_until, v.recorded_at, v.recorded_until, \
    v.authority, v.inv_at, v.subject_tokens, v.tags_tokens, v.text_tokens, v.aad_version, \
    v.access, v.sealed_version, v.sealed_mirror";
/// Columns selected for `memory_changes`.
pub(crate) const CHANGE_SELECT: &str = "rev, kind, epoch, record_lookup, record_version, \
    owner_lookup, trace_id, at, bytes, access, wrapped_key, sealed_change, sealed_mirror";
/// Columns selected for `memory_markers`.
pub(crate) const MARKER_SELECT: &str =
    "record_lookup, kind, epoch, created_at, trace_id, wrapped_key, sealed_marker, sealed_mirror";
/// Columns selected for `memory_erase_requests`.
pub(crate) const ERASE_REQ_SELECT: &str = "request_id, target_lookup, plan_hash, epoch, \
    created_at, expires_at, wrapped_key, sealed_eraser, sealed_mirror";
/// Columns selected for `memory_erasure_outbox`.
pub(crate) const OUTBOX_SELECT: &str =
    "seq, instance_id, epoch, created_at, swept_at, wrapped_key, sealed_notice, sealed_mirror";

/// One stored observation entry inside [`MemoryRecordExtra`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredObservation {
    pub(crate) session: Option<String>,
    pub(crate) at: Millis,
}

/// Sealed non-indexed record metadata stored in `MemoryRecordMirror.meta`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryRecordExtra {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) agent: Option<Actor>,
    #[serde(default)]
    pub(crate) supersedes: Vec<String>,
    #[serde(default)]
    pub(crate) observations: Vec<StoredObservation>,
}

/// Sealed non-indexed version metadata stored in `MemoryVersionMirror.meta`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryVersionExtra {
    pub(crate) envelope: Envelope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) inv_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) inv_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) superseded_by: Option<String>,
}

/// Opened D82 body payload (`memory_records.sealed_record`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OpenedMemoryBody {
    pub(crate) subject: String,
    pub(crate) text: String,
    pub(crate) tags: Vec<String>,
    pub(crate) content_hash: ContentHash,
}

/// Full opened version of a memory record.
#[derive(Debug, Clone)]
pub(crate) struct FullMemoryVersion {
    pub(crate) number: u32,
    pub(crate) valid_from: Millis,
    pub(crate) valid_until: Option<Millis>,
    pub(crate) recorded_at: Millis,
    pub(crate) recorded_until: Option<Millis>,
    pub(crate) invalidation: Option<Invalidation>,
    pub(crate) superseded_by: Option<String>,
    pub(crate) envelope: Envelope,
}

impl FullMemoryVersion {
    pub(crate) fn authority(&self) -> Result<Authority, StoreError> {
        parse_authority(self.envelope.authority.as_deref().unwrap_or(""))
    }
}

/// Sealed payload for `memory_changes.sealed_change`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryChangePayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) principal: Option<String>,
    /// Original unbucketed `bytes` from a restored embedded archive, kept encrypted so PG's plain
    /// `memory_changes.bytes` column exposes only bucketed sizes (§4.12) while re-export stays faithful.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) archived_bytes: Option<i64>,
}

/// Sealed payload for `memory_markers.sealed_marker`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum MemoryMarkerPayload {
    Tombstone {
        #[serde(rename = "tombstoneKind")]
        tombstone_kind: String,
    },
    CaptureErasure {
        owner: String,
        #[serde(rename = "keyPrefix")]
        key_prefix: String,
    },
    Idempotency {
        owner: String,
        authority: String,
        key: String,
        rev: Rev,
        receipt: String,
    },
    EraseTarget {
        #[serde(rename = "recordId")]
        record_id: String,
        owner: String,
        #[serde(rename = "latestVersion")]
        latest_version: u32,
        #[serde(default)]
        access: Vec<String>,
        #[serde(
            default,
            rename = "captureKey",
            skip_serializing_if = "Option::is_none"
        )]
        capture_key: Option<String>,
        #[serde(default, rename = "agentId", skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
    },
}

/// Deterministic `memory_markers` key for a live record's blind-erasure target metadata.
pub(crate) fn erase_target_marker_id(record_id: &str) -> String {
    format!("et:{record_id}")
}

/// Mirror payload for an epoch-sealed pending `memory_keys` row whose original epoch key was
/// unavailable at archive import time (§6.2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingKeyMirror {
    pub(crate) record_id: String,
    pub(crate) access: Vec<String>,
    pub(crate) source_epoch: u64,
}

/// Outcome of opening and authenticating one `memory_keys` row.
pub(crate) enum OpenedKeyRow {
    /// Live row whose per-record `DataKey` unwrapped and verified cleanly.
    Live {
        mirror: MemoryKeyMirror,
        epoch: u64,
        rk: DataKey,
        wrapped_key: Vec<u8>,
    },
    /// Legitimately pending/unreadable row (valid epoch-sealed pending mirror, original record-key
    /// epoch unavailable).
    Pending {
        mirror: PendingKeyMirror,
        wrapped_key: Vec<u8>,
    },
}

/// Sealed payload for `memory_erase_requests.sealed_eraser`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum MemoryErasePayload {
    Request { first: String, plan: String },
    DryRun { eraser: String, plan: String },
}

/// Sealed payload for `memory_erasure_outbox.sealed_notice`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum MemoryOutboxPayload {
    Notice {
        ids: Vec<String>,
        at: Millis,
    },
    Progress {
        #[serde(rename = "sweptSeq")]
        swept_seq: i64,
    },
}

/// Verified partition descriptor loaded from `memory_partitions`.
#[derive(Debug, Clone)]
pub(crate) struct VerifiedPartition {
    pub(crate) partition_id: Vec<u8>,
    pub(crate) partition_key: PartitionLookupKey,
}

/// Verified raw `memory_records` row (still holding its `sealed_record` blob and `mirror_sha256`).
#[derive(Debug, Clone)]
pub(crate) struct OpenedRecordRow {
    pub(crate) epoch: u64,
    pub(crate) mirror: MemoryRecordMirror,
    pub(crate) mirror_sha256: [u8; 32],
    pub(crate) extra: MemoryRecordExtra,
    pub(crate) sealed_record: Vec<u8>,
}

/// Verified raw `memory_versions` row (still holding its `sealed_version` blob and `mirror_sha256`).
#[derive(Debug, Clone)]
pub(crate) struct OpenedVersionRow {
    pub(crate) epoch: u64,
    pub(crate) mirror: MemoryVersionMirror,
    pub(crate) mirror_sha256: [u8; 32],
    pub(crate) extra: MemoryVersionExtra,
    pub(crate) sealed_version: Vec<u8>,
}

// ---------------------------------------------------------------------------
// Basic wire/bitmask conversions
// ---------------------------------------------------------------------------

pub(crate) fn encode_memory_flags(flags: &[MemoryFlag]) -> i32 {
    let mut mask = 0i32;
    for flag in flags {
        match flag {
            MemoryFlag::HiddenText => mask |= FLAG_HIDDEN_TEXT,
            MemoryFlag::InstructionLike => mask |= FLAG_INSTRUCTION_LIKE,
        }
    }
    mask
}

pub(crate) fn decode_memory_flags(mask: i32) -> Result<Vec<MemoryFlag>, StoreError> {
    if mask & !(FLAG_HIDDEN_TEXT | FLAG_INSTRUCTION_LIKE) != 0 {
        return Err(StoreError::Corrupt(format!(
            "unknown memory flags bitmask {mask}"
        )));
    }
    let mut out = Vec::new();
    if mask & FLAG_HIDDEN_TEXT != 0 {
        out.push(MemoryFlag::HiddenText);
    }
    if mask & FLAG_INSTRUCTION_LIKE != 0 {
        out.push(MemoryFlag::InstructionLike);
    }
    Ok(out)
}

pub(crate) fn parse_class(s: &str) -> Result<MemoryClass, StoreError> {
    MemoryClass::parse(s).ok_or_else(|| StoreError::Corrupt(format!("unknown memory class `{s}`")))
}

pub(crate) fn parse_authority(s: &str) -> Result<Authority, StoreError> {
    Authority::parse(s)
        .ok_or_else(|| StoreError::Corrupt(format!("unknown memory authority `{s}`")))
}

pub(crate) fn parse_sensitivity(s: &str) -> Result<Sensitivity, StoreError> {
    serde_json::from_value(Value::String(s.to_owned()))
        .map_err(|_| StoreError::Corrupt(format!("unknown memory sensitivity `{s}`")))
}

pub(crate) fn sensitivity_str(s: Sensitivity) -> Result<String, StoreError> {
    match serde_json::to_value(s) {
        Ok(Value::String(text)) => Ok(text),
        _ => Err(StoreError::Corrupt(
            "failed to serialize sensitivity".to_owned(),
        )),
    }
}

pub(crate) fn parse_reason(s: &str) -> Result<InvalidationReason, StoreError> {
    match s {
        "wrong" => Ok(InvalidationReason::Wrong),
        "outdated" => Ok(InvalidationReason::Outdated),
        "duplicate" => Ok(InvalidationReason::Duplicate),
        "other" => Ok(InvalidationReason::Other),
        other => Err(StoreError::Corrupt(format!(
            "unknown memory invalidation reason `{other}`"
        ))),
    }
}

pub(crate) fn change_kind_str(kind: MemoryChangeKind) -> &'static str {
    match kind {
        MemoryChangeKind::Created => "created",
        MemoryChangeKind::Observed => "observed",
        MemoryChangeKind::Invalidated => "invalidated",
        MemoryChangeKind::Confirmed => "confirmed",
        MemoryChangeKind::Erased => "erased",
        MemoryChangeKind::Purged => "purged",
    }
}

pub(crate) fn parse_change_kind(s: &str) -> Result<MemoryChangeKind, StoreError> {
    match s {
        "created" => Ok(MemoryChangeKind::Created),
        "observed" => Ok(MemoryChangeKind::Observed),
        "invalidated" => Ok(MemoryChangeKind::Invalidated),
        "confirmed" => Ok(MemoryChangeKind::Confirmed),
        "erased" => Ok(MemoryChangeKind::Erased),
        "purged" => Ok(MemoryChangeKind::Purged),
        other => Err(StoreError::Corrupt(format!(
            "unknown memory change kind `{other}`"
        ))),
    }
}

pub(crate) fn canonical_actor_string(actor: Option<&Actor>) -> Result<Option<String>, StoreError> {
    actor
        .map(|a| {
            serde_json::to_value(a)
                .map(|v| canonical_json(&v))
                .map_err(|e| StoreError::Corrupt(format!("actor json: {e}")))
        })
        .transpose()
}

pub(crate) fn parse_epoch_i64(v: i64) -> Result<u64, StoreError> {
    u64::try_from(v).map_err(|_| StoreError::Corrupt(format!("negative epoch {v}")))
}

pub(crate) fn epoch_to_i64(ep: u64) -> Result<i64, StoreError> {
    i64::try_from(ep).map_err(|_| StoreError::TooLarge(format!("epoch {ep} overflows i64")))
}

pub(crate) fn parse_version_i64(v: i64) -> Result<u32, StoreError> {
    u32::try_from(v).map_err(|_| StoreError::Corrupt(format!("invalid record version {v}")))
}

pub(crate) fn parse_rev_i64_or_zero(v: i64) -> u64 {
    u64::try_from(v).unwrap_or(0)
}

pub(crate) fn lookup_epoch(
    keys: &EpochKeyMap,
    epoch: u64,
) -> Result<(&EpochKey, &LookupKey), StoreError> {
    keys.get(&epoch)
        .map(|(ek, lk)| (ek, lk))
        .ok_or(StoreError::EpochMissing { epoch })
}

pub(crate) fn all_epoch_lookups(
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    domain: LookupDomain,
    value: &[u8],
) -> Result<Vec<Vec<u8>>, StoreError> {
    let mut out = Vec::with_capacity(live_epochs.len());
    for &ep in live_epochs {
        let (_, lk) = lookup_epoch(keys, ep)?;
        out.push(lookup_value(lk, domain, value));
    }
    Ok(out)
}

pub(crate) fn plan_hash_bytes(plan: &str) -> Vec<u8> {
    Sha256::digest(plan.as_bytes()).to_vec()
}

/// Synthetic `record_id` for a `capture_erasure` marker row in `memory_markers`.
pub(crate) fn capture_erasure_marker_id(owner: &str, key_prefix: &str) -> String {
    format!("cap:{owner}\0{key_prefix}")
}

/// Synthetic `record_id` for an `idempotency` marker row in `memory_markers`.
pub(crate) fn idempotency_marker_id(owner: &str, authority: &str, key: &str) -> String {
    format!("idem:{owner}\0{authority}\0{key}")
}

/// Deterministic negative `seq` for a per-instance progress cursor in `memory_erasure_outbox`.
pub(crate) fn outbox_cursor_seq(instance: &str) -> i64 {
    let digest = Sha256::digest(format!("umbel-pg-outbox-cursor/1\0{instance}").as_bytes());
    let mut bytes = [0u8; 8];
    bytes.copy_from_slice(&digest[..8]);
    let raw = u64::from_be_bytes(bytes) & 0x7fff_ffff_ffff_ffff;
    let positive = i64::try_from(raw).unwrap_or(1).max(1);
    -positive
}

// ---------------------------------------------------------------------------
// Pending-mirror sealing (for imported records whose key epoch is unavailable)
// ---------------------------------------------------------------------------

pub(super) fn derive_pending_mirror_key(
    epoch_key: &EpochKey,
    space_id: &str,
    epoch: u64,
) -> Zeroizing<[u8; KEY_BYTES]> {
    let mut salt = Vec::with_capacity(28 + space_id.len() + 8);
    salt.extend_from_slice(b"umbel-pg-pending-mirror-v1\0");
    salt.extend_from_slice(space_id.as_bytes());
    salt.extend_from_slice(&epoch.to_be_bytes());
    let hk = Hkdf::<Sha256>::new(Some(&salt), epoch_key.as_bytes());
    let mut okm = Zeroizing::new([0u8; KEY_BYTES]);
    if hk.expand(b"pending-mirror", &mut *okm).is_err() {
        unreachable!("HKDF-SHA256 expand of 32 bytes always succeeds");
    }
    okm
}

fn pending_mirror_aad(space_id: &str, table: &str, aad_version: i16) -> Vec<u8> {
    canonical_json(&json!([
        "umbel-pg-mirror-pending/1",
        space_id,
        table,
        aad_version,
    ]))
    .into_bytes()
}

pub(crate) fn seal_pending_mirror<T: Serialize>(
    epoch_key: &EpochKey,
    space_id: &str,
    epoch: u64,
    table: &str,
    aad_version: i16,
    mirror: &T,
) -> Result<(Vec<u8>, [u8; 32]), StoreError> {
    let value = serde_json::to_value(mirror)
        .map_err(|e| StoreError::invalid(format!("serialize pending mirror: {e}")))?;
    let canonical = canonical_json(&value);
    let digest: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();
    let padded = Zeroizing::new(pad(canonical.as_bytes(), PaddingBucket::Content)?);
    let key = derive_pending_mirror_key(epoch_key, space_id, epoch);
    let aad = pending_mirror_aad(space_id, table, aad_version);
    let ct = seal_raw(&key, &padded, &aad)?;
    let mut blob = Vec::with_capacity(PENDING_MIRROR_MAGIC.len() + ct.len());
    blob.extend_from_slice(PENDING_MIRROR_MAGIC);
    blob.extend_from_slice(&ct);
    Ok((blob, digest))
}

pub(crate) fn open_pending_mirror<T: serde::de::DeserializeOwned>(
    epoch_key: &EpochKey,
    space_id: &str,
    epoch: u64,
    table: &str,
    aad_version: i16,
    blob: &[u8],
) -> Result<(T, [u8; 32]), StoreError> {
    let ct = blob
        .strip_prefix(PENDING_MIRROR_MAGIC)
        .ok_or_else(|| StoreError::Corrupt("missing pending mirror prefix".to_owned()))?;
    let key = derive_pending_mirror_key(epoch_key, space_id, epoch);
    let aad = pending_mirror_aad(space_id, table, aad_version);
    let padded = Zeroizing::new(open_raw(&key, ct, &aad)?);
    let plain = unpad(&padded, PaddingBucket::Content)?;
    let digest: [u8; 32] = Sha256::digest(&plain).into();
    let mirror = serde_json::from_slice(&plain)
        .map_err(|e| StoreError::Corrupt(format!("corrupt pending mirror JSON: {e}")))?;
    Ok((mirror, digest))
}

// ---------------------------------------------------------------------------
// Partition-keyed terms & prefixes (section 4.9)
// ---------------------------------------------------------------------------

/// Encoded `(terms, prefixes)` lookup arrays for one memory text column.
pub(crate) type EncodedColumnTerms = (Vec<Vec<u8>>, Vec<Vec<u8>>);

/// Compute unique partition-keyed `terms` and `1..=6` char `prefixes` for one text column,
/// padded with OS-random 32-byte values to the next power of 2 >= 16 and sorted.
pub(crate) fn encode_column_terms(
    pk: &PartitionLookupKey,
    column_tokens: &[String],
) -> Result<EncodedColumnTerms, StoreError> {
    let mut term_set: BTreeSet<&str> = BTreeSet::new();
    let mut prefix_set: BTreeSet<String> = BTreeSet::new();
    for tok in column_tokens {
        if tok.is_empty() {
            continue;
        }
        term_set.insert(tok.as_str());
        let mut prefix = String::new();
        for (i, ch) in tok.chars().enumerate() {
            if i >= MAX_INDEXED_PREFIX_CHARS {
                break;
            }
            prefix.push(ch);
            prefix_set.insert(prefix.clone());
        }
    }
    let mut terms: Vec<Vec<u8>> = term_set
        .into_iter()
        .map(|t| partition_lookup_value(pk, LookupDomain::MemoryTerm, t.as_bytes()))
        .collect();
    let mut prefixes: Vec<Vec<u8>> = prefix_set
        .into_iter()
        .map(|p| partition_lookup_value(pk, LookupDomain::MemoryPrefix, p.as_bytes()))
        .collect();
    pad_lookup_array(&mut terms)?;
    pad_lookup_array(&mut prefixes)?;
    Ok((terms, prefixes))
}

fn pad_lookup_array(entries: &mut Vec<Vec<u8>>) -> Result<(), StoreError> {
    let target = entries.len().max(MIN_PADDED_TERM_ARRAY).next_power_of_two();
    while entries.len() < target {
        let mut pad_bytes = [0u8; 32];
        fill_random(&mut pad_bytes)?;
        entries.push(pad_bytes.to_vec());
    }
    entries.sort();
    Ok(())
}

/// Tokenize `(subject, tags, text)` exactly as FTS5's `porter unicode61 remove_diacritics 2` does.
pub(crate) fn tokenize_body_columns(
    subject: &str,
    tags: &[String],
    text: &str,
) -> [Vec<String>; 3] {
    [tokens(subject), tokens(&tags.join(" ")), tokens(text)]
}

// ---------------------------------------------------------------------------
// D82 body & version plaintext builders / parsers
// ---------------------------------------------------------------------------

pub(crate) fn build_body_plain(
    subject: &str,
    text: &str,
    tags: &[String],
    hash: &ContentHash,
) -> Vec<u8> {
    json!({
        "subject": subject,
        "text": text,
        "tags": tags,
        "contentHash": hash.as_str(),
    })
    .to_string()
    .into_bytes()
}

pub(crate) fn parse_body_plain(id: &str, plain: &[u8]) -> Result<OpenedMemoryBody, StoreError> {
    let invalid = || StoreError::SealInvalid { id: id.to_owned() };
    let value: Value = serde_json::from_slice(plain).map_err(|_| invalid())?;
    let text_field = |k: &str| value[k].as_str().map(str::to_owned).ok_or_else(invalid);
    let tags = value["tags"]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|t| t.as_str().map(str::to_owned).ok_or_else(invalid))
        .collect::<Result<Vec<_>, _>>()?;
    let content_hash = ContentHash::parse(&text_field("contentHash")?).map_err(|_| invalid())?;
    Ok(OpenedMemoryBody {
        subject: text_field("subject")?,
        text: text_field("text")?,
        tags,
        content_hash,
    })
}

/// Split a full `Envelope` + optional `Invalidation.note` into `(clear_envelope, Option<sealed_json>)`
/// matching D82 / embedded `insert_version`.
pub(crate) fn split_version_envelope(
    envelope: &Envelope,
    note: Option<&str>,
) -> (Envelope, Option<Vec<u8>>) {
    let mut clear = envelope.clone();
    let sealed_fields = json!({
        "sources": clear.sources.take(),
        "derivedFrom": clear.derived_from.take(),
        "constraints": clear.constraints.take(),
        "generated": clear.generated.take(),
        "contentHash": clear.content_hash.take(),
        "note": note,
    });
    let all_null = sealed_fields
        .as_object()
        .is_some_and(|o| o.values().all(Value::is_null));
    let sealed = if all_null {
        None
    } else {
        Some(sealed_fields.to_string().into_bytes())
    };
    (clear, sealed)
}

fn sealed_field<T: serde::de::DeserializeOwned>(
    sealed: &Value,
    key: &str,
    id: &str,
) -> Result<T, StoreError> {
    serde_json::from_value(sealed.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })
}

pub(crate) fn merge_version_sealed(
    id: &str,
    extra: &MemoryVersionExtra,
    mirror: &MemoryVersionMirror,
    sealed_plain: Option<&[u8]>,
) -> Result<FullMemoryVersion, StoreError> {
    let mut envelope = extra.envelope.clone();
    let mut note: Option<String> = None;
    if let Some(plain) = sealed_plain {
        let sealed: Value = serde_json::from_slice(plain)
            .map_err(|_| StoreError::SealInvalid { id: id.to_owned() })?;
        envelope.sources = sealed_field(&sealed, "sources", id)?;
        envelope.derived_from = sealed_field(&sealed, "derivedFrom", id)?;
        envelope.constraints = sealed_field(&sealed, "constraints", id)?;
        envelope.generated = sealed_field(&sealed, "generated", id)?;
        envelope.content_hash = sealed_field(&sealed, "contentHash", id)?;
        note = sealed_field(&sealed, "note", id)?;
    }
    let invalidation = match (mirror.inv_at, &extra.inv_by, &extra.inv_reason) {
        (Some(at), Some(by), Some(reason)) => Some(Invalidation {
            at,
            by: by.clone(),
            reason: parse_reason(reason)?,
            note,
        }),
        _ => None,
    };
    Ok(FullMemoryVersion {
        number: parse_version_i64(mirror.record_version)?,
        valid_from: mirror.valid_from,
        valid_until: mirror.valid_until,
        recorded_at: mirror.recorded_at,
        recorded_until: mirror.recorded_until,
        invalidation,
        superseded_by: extra.superseded_by.clone(),
        envelope,
    })
}

// ---------------------------------------------------------------------------
// Sealing rows
// ---------------------------------------------------------------------------

pub(crate) struct SealedPartitionRow {
    pub(crate) partition_id: Vec<u8>,
    pub(crate) epoch_i64: i64,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_access: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

pub(crate) fn seal_partition_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    tokens: &[String],
) -> Result<SealedPartitionRow, StoreError> {
    let canonical = canonical_access_tokens(tokens);
    let pid = partition_id_lookup(lk, &canonical);
    let access_l = access_lookups(lk, &canonical);
    let dk = DataKey::generate()?;
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "memory_partitions", &pid, &dk)?;
    let canon_json = canonical_access_json(&canonical);
    let sealed_access = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_partitions",
            row_id: &canon_json,
            rev: 0,
            column: "sealed_access",
        },
        canon_json.as_bytes(),
        PaddingBucket::Identifier,
    )?;
    let mirror = MemoryPartitionMirror { access: canonical };
    let (sealed_mirror, _) =
        seal_mirror(&dk, space_id, "memory_partitions", AAD_VERSION_V2, &mirror)?;
    Ok(SealedPartitionRow {
        partition_id: pid,
        epoch_i64: epoch_to_i64(epoch)?,
        access: access_l,
        wrapped_key,
        sealed_access,
        sealed_mirror,
    })
}

pub(crate) fn open_partition_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<VerifiedPartition, StoreError> {
    let partition_id: Vec<u8> = row.get(0);
    let epoch = parse_epoch_i64(row.get(1))?;
    let access_col: Vec<Vec<u8>> = row.get(2);
    let wrapped_key: Vec<u8> = row.get(3);
    let sealed_access: Vec<u8> = row.get(4);
    let sealed_mirror: Vec<u8> = row.get(5);

    let (ek, lk) = lookup_epoch(keys, epoch)?;
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_partitions",
        &partition_id,
        &wrapped_key,
    )?;
    let (mirror, _) = open_mirror::<MemoryPartitionMirror>(
        &dk,
        space_id,
        "memory_partitions",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(lk, &partition_id, &access_col)?;

    let canon_json = canonical_access_json(&mirror.access);
    let plain_access = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "memory_partitions",
            row_id: &canon_json,
            rev: 0,
            column: "sealed_access",
        },
        &sealed_access,
        PaddingBucket::Identifier,
    )?;
    if plain_access != canon_json.as_bytes() {
        return Err(StoreError::Corrupt(
            "memory_partitions.sealed_access disagrees with mirror".to_owned(),
        ));
    }
    let pk = derive_partition_lookup_key(lk, &mirror.access);
    Ok(VerifiedPartition {
        partition_id,
        partition_key: pk,
    })
}

pub(crate) struct SealedKeyRow {
    pub(crate) record_lookup: Vec<u8>,
    pub(crate) partition_id: Vec<u8>,
    pub(crate) epoch_i64: i64,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

pub(crate) fn seal_memory_key_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    record_id: &str,
    access: &[String],
    record_key: &DataKey,
) -> Result<SealedKeyRow, StoreError> {
    let canonical = canonical_access_tokens(access);
    let record_lookup = lookup_value(lk, LookupDomain::MemoryRecord, record_id.as_bytes());
    let partition_id = partition_id_lookup(lk, &canonical);
    let access_l = access_lookups(lk, &canonical);
    let wrapped_key = wrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_keys",
        &record_lookup,
        record_key,
    )?;
    let mirror = MemoryKeyMirror {
        record_id: record_id.to_owned(),
        access: canonical,
    };
    let (sealed_mirror, _) =
        seal_mirror(record_key, space_id, "memory_keys", AAD_VERSION_V2, &mirror)?;
    Ok(SealedKeyRow {
        record_lookup,
        partition_id,
        epoch_i64: epoch_to_i64(epoch)?,
        access: access_l,
        wrapped_key,
        sealed_mirror,
    })
}

/// Open and verify a `memory_keys` row, distinguishing live rows, legitimately pending/unreadable
/// rows, and tampered rows (which fail closed with `SealInvalid` / `Corrupt`).
pub(crate) fn try_open_memory_key_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedKeyRow, StoreError> {
    let record_lookup: Vec<u8> = row.get(0);
    let partition_id: Vec<u8> = row.get(1);
    let epoch = parse_epoch_i64(row.get(2))?;
    let access_col: Vec<Vec<u8>> = row.get(3);
    let wrapped_key: Vec<u8> = row.get(4);
    let sealed_mirror: Vec<u8> = row.get(5);

    let (ek, lk) = lookup_epoch(keys, epoch)?;
    if is_pending_mirror(&sealed_mirror) {
        let (pending, _) = open_pending_mirror::<PendingKeyMirror>(
            ek,
            space_id,
            epoch,
            "memory_keys",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        let km = MemoryKeyMirror {
            record_id: pending.record_id.clone(),
            access: pending.access.clone(),
        };
        km.verify(lk, &record_lookup, &partition_id, &access_col)?;
        return Ok(OpenedKeyRow::Pending {
            mirror: pending,
            wrapped_key,
        });
    }
    let rk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "memory_keys",
        &record_lookup,
        &wrapped_key,
    )?;
    let (mirror, _) = open_mirror::<MemoryKeyMirror>(
        &rk,
        space_id,
        "memory_keys",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(lk, &record_lookup, &partition_id, &access_col)?;
    Ok(OpenedKeyRow::Live {
        mirror,
        epoch,
        rk,
        wrapped_key,
    })
}

/// Unwrap a live `memory_keys` row and verify its mirror.
pub(crate) fn open_memory_key_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(MemoryKeyMirror, u64, DataKey, Vec<u8>), StoreError> {
    match try_open_memory_key_row(row, space_id, keys)? {
        OpenedKeyRow::Live {
            mirror,
            epoch,
            rk,
            wrapped_key,
        } => Ok((mirror, epoch, rk, wrapped_key)),
        OpenedKeyRow::Pending { mirror, .. } => Err(StoreError::KeyAbsent {
            id: mirror.record_id,
        }),
    }
}

pub(crate) struct SealedMemoryRecordRow {
    pub(crate) record_lookup: Vec<u8>,
    pub(crate) partition_id: Vec<u8>,
    pub(crate) epoch_i64: i64,
    pub(crate) class: String,
    pub(crate) owner_lookup: Vec<u8>,
    pub(crate) project_lookup: Option<Vec<u8>>,
    pub(crate) agent_id_lookup: Option<Vec<u8>>,
    pub(crate) agent_lookup: Option<Vec<u8>>,
    pub(crate) session_lookup: Option<Vec<u8>>,
    pub(crate) capture_key_lookup: Option<Vec<u8>>,
    pub(crate) content_hash_lookup: Option<Vec<u8>>,
    pub(crate) tags: Vec<Vec<u8>>,
    pub(crate) flags: i32,
    pub(crate) flagged: bool,
    pub(crate) expires_at: i64,
    pub(crate) created_rev: i64,
    pub(crate) stored_bytes: i64,
    pub(crate) sensitivity: String,
    pub(crate) aad_version: i16,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) sealed_record: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

/// Build lookup columns and sealed mirror + sealed body for a `memory_records` row.
///
/// If `existing_sealed_body` is `Some(bytes)`, uses it verbatim (for AD v1 restores or metadata
/// updates that do not re-seal v1 ciphertexts); otherwise seals `body_plain` with `aad_version`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_memory_record_row(
    space_id: &str,
    epoch: u64,
    lk: &LookupKey,
    rk: &DataKey,
    mirror: &MemoryRecordMirror,
    body_plain: Option<&[u8]>,
    existing_sealed_body: Option<Vec<u8>>,
) -> Result<SealedMemoryRecordRow, StoreError> {
    let pk = mirror.partition_key(lk);
    let record_lookup = lookup_value(lk, LookupDomain::MemoryRecord, mirror.record_id.as_bytes());
    let partition_id = partition_id_lookup(lk, &mirror.access);
    let owner_lookup = lookup_value(lk, LookupDomain::Owner, mirror.owner.as_bytes());
    let project_lookup = mirror
        .project
        .as_deref()
        .map(|v| partition_lookup_value(&pk, LookupDomain::MemoryScopeProject, v.as_bytes()));
    let agent_id_lookup = mirror
        .agent_id
        .as_deref()
        .map(|v| partition_lookup_value(&pk, LookupDomain::MemoryScopeAgentId, v.as_bytes()));
    let agent_lookup = mirror
        .agent
        .as_deref()
        .map(|v| partition_lookup_value(&pk, LookupDomain::MemoryScopeAgent, v.as_bytes()));
    let session_lookup = mirror
        .session
        .as_deref()
        .map(|v| partition_lookup_value(&pk, LookupDomain::MemoryScopeSession, v.as_bytes()));
    let capture_key_lookup = mirror
        .capture_key
        .as_deref()
        .map(|v| partition_lookup_value(&pk, LookupDomain::MemoryScopeCaptureKey, v.as_bytes()));
    let content_hash_lookup = mirror
        .content_hash
        .as_deref()
        .map(|v| partition_lookup_value(&pk, LookupDomain::MemoryContentHash, v.as_bytes()));
    let tags_l: Vec<Vec<u8>> = canonical_access_tokens(&mirror.tags)
        .iter()
        .map(|t| partition_lookup_value(&pk, LookupDomain::MemoryTag, t.as_bytes()))
        .collect();
    let access_l = access_lookups(lk, &mirror.access);

    let (sealed_mirror, mirror_sha) =
        seal_mirror(rk, space_id, "memory_records", mirror.aad_version, mirror)?;
    let sealed_record = match (existing_sealed_body, body_plain) {
        (Some(blob), _) => blob,
        (None, Some(plain)) => seal_memory_part(
            rk,
            &MemoryAad {
                aad_version: mirror.aad_version,
                space_id,
                record_id: &mirror.record_id,
                owner: &mirror.owner,
                part: MemorySealPart::Body,
                mirror_sha256: (mirror.aad_version == AAD_VERSION_V2).then_some(&mirror_sha),
            },
            plain,
        )?,
        (None, None) => {
            return Err(StoreError::Corrupt(
                "seal_memory_record_row requires body plaintext or existing ciphertext".to_owned(),
            ));
        }
    };

    Ok(SealedMemoryRecordRow {
        record_lookup,
        partition_id,
        epoch_i64: epoch_to_i64(epoch)?,
        class: mirror.class.clone(),
        owner_lookup,
        project_lookup,
        agent_id_lookup,
        agent_lookup,
        session_lookup,
        capture_key_lookup,
        content_hash_lookup,
        tags: tags_l,
        flags: mirror.flags,
        flagged: mirror.flagged,
        expires_at: mirror.expires_at,
        created_rev: mirror.created_rev,
        stored_bytes: mirror.stored_bytes,
        sensitivity: mirror.sensitivity.clone(),
        aad_version: mirror.aad_version,
        access: access_l,
        sealed_record,
        sealed_mirror,
    })
}

/// Open and verify a `memory_records` row selected via [`RECORD_SELECT_ALIASED`] starting at `off`.
pub(crate) fn open_memory_record_row(
    row: &Row,
    off: usize,
    space_id: &str,
    keys: &EpochKeyMap,
    rk: &DataKey,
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

    let (_, lk) = lookup_epoch(keys, epoch)?;
    let (mirror, mirror_sha256) = open_mirror::<MemoryRecordMirror>(
        rk,
        space_id,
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
    let extra: MemoryRecordExtra = match &mirror.meta {
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|e| StoreError::Corrupt(format!("memory record extra meta: {e}")))?,
        None => MemoryRecordExtra::default(),
    };
    Ok(OpenedRecordRow {
        epoch,
        mirror,
        mirror_sha256,
        extra,
        sealed_record,
    })
}

/// Decrypt `rec.sealed_record` under `rk`, branching on `aad_version` (`1` vs `2`).
pub(crate) fn open_record_body(
    space_id: &str,
    rec: &OpenedRecordRow,
    rk: &DataKey,
) -> Result<OpenedMemoryBody, StoreError> {
    let raw_v1;
    let cipher_slice: &[u8] = if rec.mirror.aad_version == crate::seal::AAD_VERSION_V1 {
        let req_env = mirror_requires_v1_envelope(rec.mirror.meta.as_ref());
        raw_v1 = unwrap_v1_blob_keyed(
            rk,
            space_id,
            "memory_records",
            &rec.mirror.record_id,
            0,
            &rec.sealed_record,
            req_env,
        )?;
        &raw_v1
    } else {
        &rec.sealed_record
    };
    let plain = open_memory_part(
        rk,
        &MemoryAad {
            aad_version: rec.mirror.aad_version,
            space_id,
            record_id: &rec.mirror.record_id,
            owner: &rec.mirror.owner,
            part: MemorySealPart::Body,
            mirror_sha256: (rec.mirror.aad_version == AAD_VERSION_V2).then_some(&rec.mirror_sha256),
        },
        cipher_slice,
    )
    .map_err(|_| StoreError::SealInvalid {
        id: rec.mirror.record_id.clone(),
    })?;
    parse_body_plain(&rec.mirror.record_id, &plain)
}

pub(crate) struct SealedMemoryVersionRow {
    pub(crate) record_lookup: Vec<u8>,
    pub(crate) record_version: i64,
    pub(crate) partition_id: Vec<u8>,
    pub(crate) epoch_i64: i64,
    pub(crate) valid_from: i64,
    pub(crate) valid_until: Option<i64>,
    pub(crate) recorded_at: i64,
    pub(crate) recorded_until: Option<i64>,
    pub(crate) authority: String,
    pub(crate) inv_at: Option<i64>,
    pub(crate) subject_tokens: i32,
    pub(crate) tags_tokens: i32,
    pub(crate) text_tokens: i32,
    pub(crate) aad_version: i16,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) sealed_version: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_memory_version_row(
    space_id: &str,
    epoch: u64,
    lk: &LookupKey,
    rk: &DataKey,
    owner: &str,
    mirror: &MemoryVersionMirror,
    version_sealed_plain: Option<&[u8]>,
    existing_sealed_version: Option<Vec<u8>>,
) -> Result<SealedMemoryVersionRow, StoreError> {
    let record_lookup = lookup_value(lk, LookupDomain::MemoryRecord, mirror.record_id.as_bytes());
    let partition_id = partition_id_lookup(lk, &mirror.access);
    let access_l = access_lookups(lk, &mirror.access);
    let version_u32 = parse_version_i64(mirror.record_version)?;
    let (sealed_mirror, mirror_sha) =
        seal_mirror(rk, space_id, "memory_versions", mirror.aad_version, mirror)?;

    let sealed_version = match (existing_sealed_version, version_sealed_plain) {
        (Some(blob), _) => blob,
        (None, Some(plain)) => {
            let ct = seal_memory_part(
                rk,
                &MemoryAad {
                    aad_version: mirror.aad_version,
                    space_id,
                    record_id: &mirror.record_id,
                    owner,
                    part: MemorySealPart::Version(version_u32),
                    mirror_sha256: (mirror.aad_version == AAD_VERSION_V2).then_some(&mirror_sha),
                },
                plain,
            )?;
            if mirror.aad_version == crate::seal::AAD_VERSION_V1 {
                wrap_v1_blob_keyed(
                    rk,
                    space_id,
                    "memory_versions",
                    &mirror.record_id,
                    u64::from(version_u32),
                    &ct,
                )?
            } else {
                ct
            }
        }
        (None, None) if mirror.aad_version >= AAD_VERSION_V2 => seal_memory_part(
            rk,
            &MemoryAad {
                aad_version: mirror.aad_version,
                space_id,
                record_id: &mirror.record_id,
                owner,
                part: MemorySealPart::Version(version_u32),
                mirror_sha256: Some(&mirror_sha),
            },
            b"null",
        )?,
        (None, None) => wrap_v1_blob_keyed(
            rk,
            space_id,
            "memory_versions",
            &mirror.record_id,
            u64::from(version_u32),
            &[],
        )?,
    };

    Ok(SealedMemoryVersionRow {
        record_lookup,
        record_version: mirror.record_version,
        partition_id,
        epoch_i64: epoch_to_i64(epoch)?,
        valid_from: mirror.valid_from,
        valid_until: mirror.valid_until,
        recorded_at: mirror.recorded_at,
        recorded_until: mirror.recorded_until,
        authority: mirror.authority.clone(),
        inv_at: mirror.inv_at,
        subject_tokens: mirror.subject_tokens,
        tags_tokens: mirror.tags_tokens,
        text_tokens: mirror.text_tokens,
        aad_version: mirror.aad_version,
        access: access_l,
        sealed_version,
        sealed_mirror,
    })
}

/// Open and verify a `memory_versions` row selected via [`VERSION_SELECT_ALIASED`] starting at `off`.
pub(crate) fn open_memory_version_row(
    row: &Row,
    off: usize,
    space_id: &str,
    keys: &EpochKeyMap,
    rk: &DataKey,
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

    let (_, lk) = lookup_epoch(keys, epoch)?;
    let (mirror, mirror_sha256) = open_mirror::<MemoryVersionMirror>(
        rk,
        space_id,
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
        .ok_or_else(|| StoreError::Corrupt("memory_versions mirror missing meta".to_owned()))
        .and_then(|v| {
            serde_json::from_value(v.clone())
                .map_err(|e| StoreError::Corrupt(format!("memory version extra meta: {e}")))
        })?;
    Ok(OpenedVersionRow {
        epoch,
        mirror,
        mirror_sha256,
        extra,
        sealed_version,
    })
}

/// Authenticate and decrypt `ver.sealed_version` under `rk`, enforcing that native AD v2 rows
/// always carry an authenticated non-empty version payload (`b"null"` when no extra fields are
/// present) and unwrapping any padded AD v1 storage envelope.
pub(crate) fn open_version_payload_bytes(
    space_id: &str,
    owner: &str,
    ver: &OpenedVersionRow,
    rk: &DataKey,
) -> Result<Option<Vec<u8>>, StoreError> {
    let num = parse_version_i64(ver.mirror.record_version)?;
    let raw_v1;
    let cipher_slice: &[u8] = if ver.mirror.aad_version == crate::seal::AAD_VERSION_V1 {
        let req_env = mirror_requires_v1_envelope(ver.mirror.meta.as_ref());
        raw_v1 = unwrap_v1_blob_keyed(
            rk,
            space_id,
            "memory_versions",
            &ver.mirror.record_id,
            u64::from(num),
            &ver.sealed_version,
            req_env,
        )?;
        &raw_v1
    } else {
        &ver.sealed_version
    };
    if cipher_slice.is_empty() {
        if ver.mirror.aad_version >= AAD_VERSION_V2 {
            return Err(StoreError::SealInvalid {
                id: ver.mirror.record_id.clone(),
            });
        }
        return Ok(None);
    }
    let bytes = open_memory_part(
        rk,
        &MemoryAad {
            aad_version: ver.mirror.aad_version,
            space_id,
            record_id: &ver.mirror.record_id,
            owner,
            part: MemorySealPart::Version(num),
            mirror_sha256: (ver.mirror.aad_version == AAD_VERSION_V2).then_some(&ver.mirror_sha256),
        },
        cipher_slice,
    )
    .map_err(|_| StoreError::SealInvalid {
        id: ver.mirror.record_id.clone(),
    })?;
    Ok(Some(bytes))
}

/// Decrypt `ver.sealed_version` (if non-empty) under `rk` and reconstruct [`FullMemoryVersion`].
pub(crate) fn open_full_version(
    space_id: &str,
    owner: &str,
    ver: &OpenedVersionRow,
    rk: &DataKey,
) -> Result<FullMemoryVersion, StoreError> {
    let plain = open_version_payload_bytes(space_id, owner, ver, rk)?;
    merge_version_sealed(
        &ver.mirror.record_id,
        &ver.extra,
        &ver.mirror,
        plain.as_deref(),
    )
}

// ---------------------------------------------------------------------------

pub(crate) use super::codec_aux::*;
