//! Space archive version 1 items, manifest shapes and digests (phase 6 specification, sections
//! 2.2 and 6.1; D143).
//!
//! Every field matches `schemas/space-archive.v1.json` and `schemas/archive-item.v1.json`.
//! Two SHA-256 digests are defined over canonical JSON in fixed byte order:
//! - [`archive_digest`]: over items as stored (including sealed memory fields and `memory-key`
//!   entries), checked without key material;
//! - [`content_digest`]: over logical content (memory sealed fields replaced by their plaintext
//!   content hash computed inside the store, `memory-key` entries omitted), equal across backends
//!   whatever their seals.

mod coverage;
mod order;
mod standing;
mod validate;

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::backend::BackendKind;
use crate::canonical::{ContentHash, canonical_json};
use crate::document::Rev;
use crate::envelope::{Assurance, ENVELOPE_VERSION, Envelope};
use crate::error::{Result, StoreError};

pub use coverage::{CoveredMemoryKeys, KeyDescriptor, KeySupply, MemoryKeyCoverage};
pub use order::{ArchiveOrder, ArchivedHead, ChangeLogCheck};
pub use standing::{
    ArchivedDecision, ArchivedDecisionSeqs, ArchivedEvidence, ArchivedKindDecls, ArchivedOwn,
    ArchivedStanding, ArchivedVector, IndexedStandingPlan, StandingImportPlan, parse_rfc3339_ms,
    unindexed_standing_json,
};
pub use validate::archived_memory_agent;

/// The space archive format version (`schemas/space-archive.v1.json`).
pub const ARCHIVE_VERSION: u32 = 1;

/// The seven JSON Lines files defined by space archive version 1, in canonical order.
pub const ARCHIVE_FILES: &[&str] = &[
    "documents.jsonl",
    "records.jsonl",
    "changes.jsonl",
    "graph.jsonl",
    "memory.jsonl",
    "memory-keys.jsonl",
    "memory-changes.jsonl",
];

/// The `source` block of `manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveSource {
    /// The backend kind that produced the archive.
    pub kind: BackendKind,
    /// The store traits version the source implements.
    pub store_traits: u32,
    /// The store's own id (`store_id`).
    pub store_id: String,
}

/// The head revisions of the documents and memory stores in a snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveHeads {
    /// Document/record/change head revision (0 when empty).
    pub documents: Rev,
    /// Memory head revision (0 when empty or unprovisioned).
    pub memory: Rev,
}

/// One file listed in `manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveFileEntry {
    /// File name (e.g. `"documents.jsonl"`).
    pub name: String,
    /// Number of JSON Lines items in the file.
    pub items: u64,
    /// Lowercase hex SHA-256 of the file's bytes.
    pub sha256: String,
}

/// Where the archive's memory keys live (never the keys themselves, D82).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ArchiveMemoryKeys {
    /// Wrapped under keyring epochs (PostgreSQL source).
    Epochs {
        /// Epoch numbers referenced by `memory-keys.jsonl`.
        epochs: Vec<u64>,
    },
    /// Stored in an embedded `memory.keys` file.
    #[serde(rename = "keyfile")]
    Keyfile {
        /// The store's own `store_id`.
        #[serde(rename = "storeId")]
        store_id: String,
    },
}

/// `manifest.json` of a space archive (`schemas/space-archive.v1.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchiveManifest {
    /// Always [`ARCHIVE_VERSION`] (1).
    pub version: u32,
    /// The space id.
    pub space: String,
    /// UTC timestamp to the millisecond.
    pub created_at: String,
    /// The source backend.
    pub source: ArchiveSource,
    /// Snapshot head revisions.
    pub heads: ArchiveHeads,
    /// The JSON Lines files present in the archive.
    pub files: Vec<ArchiveFileEntry>,
    /// Where the memory keys reside.
    pub memory_keys: ArchiveMemoryKeys,
    /// Section 6.1's archive digest (`sha256:<hex>`).
    pub digest: ContentHash,
    /// Always `"excluded"` in a backup.
    pub keys: String,
}

/// Lifecycle state of an archived memory item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryArchiveState {
    /// A live record version.
    Live,
    /// A forgotten/purged tombstone.
    Tombstone,
    /// A destroyed key marker.
    Destroyed,
}

/// Where one memory record's key lives (`memory-keys.jsonl`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ArchiveMemoryKey {
    /// Wrapped under an epoch key in the keyring.
    Wrapped {
        /// Epoch number.
        epoch: u64,
        /// Unpadded base64url of the wrapped record key.
        wrapped: String,
    },
    /// Stored in the embedded key file with this `store_id`.
    #[serde(rename = "keyfile")]
    Keyfile {
        /// The embedded key file's `store_id`.
        #[serde(rename = "storeId")]
        store_id: String,
    },
}

/// One line of a space archive's JSON Lines files (`schemas/archive-item.v1.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum ArchiveItem {
    /// A stored document at its current revision (`documents.jsonl`, plaintext).
    #[serde(rename_all = "camelCase")]
    Document {
        /// Document id (`<collection>/<path>`).
        id: String,
        /// Current revision.
        rev: Rev,
        /// Document bytes, unpadded base64url.
        bytes: String,
        /// Document metadata object (`collection`, `path`, `type`, `title`, etc.).
        metadata: Value,
        /// Provenance envelope as stored.
        envelope: Value,
        /// Sorted access tokens.
        access: Vec<String>,
        /// Sensitivity string.
        sensitivity: String,
        /// Sorted flags.
        flags: Vec<String>,
        /// The person's mark that they own the document's content (`doc_own`), if any.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        own: Option<Value>,
        /// The content hash the host held to the document's file on disk (`doc_held`), if any.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        held: Option<String>,
    },
    /// A plugin record (`records.jsonl`, plaintext).
    #[serde(rename_all = "camelCase")]
    Record {
        /// Namespace (plugin instance id).
        ns: String,
        /// Record kind.
        record_kind: String,
        /// Record id.
        id: String,
        /// Current revision.
        rev: Rev,
        /// Record body object.
        body: Value,
        /// Provenance envelope as stored.
        envelope: Value,
        /// The record lane's own state, when the record has a lane row: its declaration, first
        /// revision and time, scan flags, affirmation, evidence, vectors and decisions. Terms,
        /// keys and quota charges are derived again from the declaration and the body.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        standing: Option<Value>,
    },
    /// One change log entry (`changes.jsonl`, in revision order).
    #[serde(rename_all = "camelCase")]
    Change {
        /// Revision.
        rev: Rev,
        /// Change kind (`put`, `delete`, `record`, `standing`).
        change: String,
        /// Target id.
        target: String,
        /// Content hash, or `None` when forgotten or standing.
        #[serde(deserialize_with = "validate::deserialize_required_nullable")]
        content_hash: Option<String>,
        /// Writing call trace id.
        #[serde(deserialize_with = "validate::deserialize_required_nullable")]
        trace_id: Option<String>,
        /// UTC timestamp to the millisecond.
        at: String,
        /// Access tokens the target held when this change was recorded.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        access: Option<Vec<String>>,
        /// Effective principal of the write that recorded this change (#3406).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        principal: Option<String>,
    },
    /// One origin document's graph contribution (`graph.jsonl`).
    #[serde(rename_all = "camelCase")]
    Graph {
        /// Origin document id.
        origin: String,
        /// Applied graph revision.
        rev: Rev,
        /// Nodes and edges contributed by `origin`.
        contribution: Value,
    },
    /// One memory record version, tombstone, or destroyed marker (`memory.jsonl`).
    #[serde(rename_all = "camelCase")]
    Memory {
        /// Memory record id.
        id: String,
        /// Record version (1 for tombstones/destroyed markers).
        version: u32,
        /// Live, tombstone, or destroyed.
        state: MemoryArchiveState,
        /// Unsealed metadata object.
        metadata: Value,
        /// Sealed fields as stored (unpadded base64url); empty for destroyed markers.
        sealed: BTreeMap<String, String>,
        /// Associated-data version used to seal the fields (1 for D82, 2 for extended).
        aad: u32,
        /// Whether the capture prefix was erased.
        #[serde(skip_serializing_if = "Option::is_none")]
        capture_erased: Option<bool>,
    },
    /// Where one memory record's key is (`memory-keys.jsonl`, never the key).
    #[serde(rename_all = "camelCase")]
    MemoryKey {
        /// Memory record id.
        id: String,
        /// Key location descriptor.
        key: ArchiveMemoryKey,
    },
    /// One memory change log entry (`memory-changes.jsonl`, in revision order).
    #[serde(rename_all = "camelCase")]
    MemoryChange {
        /// Memory revision.
        rev: Rev,
        /// Change kind (`created`, `observed`, `invalidated`, `confirmed`, `erased`, `purged`).
        change: String,
        /// Memory record id.
        id: String,
        /// Record version after the change.
        record_version: u32,
        /// Writing call trace id.
        #[serde(deserialize_with = "validate::deserialize_required_nullable")]
        trace_id: Option<String>,
        /// UTC timestamp to the millisecond.
        at: String,
        /// Access tokens the memory record held when this change was recorded.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        access: Option<Vec<String>>,
        /// Owner charged for quota accounting.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        owner: Option<String>,
        /// Optional agent principal charged for quota accounting.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        agent: Option<String>,
        /// Bytes charged by this change for quota accounting.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bytes: Option<u64>,
        /// Principal that authored this change, for sealed trace redaction (#3406).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        principal: Option<String>,
    },
    /// A capture key prefix a forget erased for its owner (`memory.jsonl`), so a restored store
    /// refuses to capture it again as the source does.
    #[serde(rename_all = "camelCase")]
    MemoryErasure {
        /// The owner the prefix was erased for.
        owner: String,
        /// The erased capture key prefix.
        key_prefix: String,
        /// UTC timestamp to the millisecond.
        erased_at: String,
        /// The erasing call's trace id.
        #[serde(deserialize_with = "validate::deserialize_required_nullable")]
        trace_id: Option<String>,
    },
    /// One memory write's idempotency receipt (`memory.jsonl`), so a retried write after a
    /// restore answers what it answered before.
    #[serde(rename_all = "camelCase")]
    MemoryReceipt {
        /// The writing owner.
        owner: String,
        /// The write's authority.
        authority: String,
        /// The idempotency key.
        key: String,
        /// The memory revision the write took.
        rev: Rev,
        /// UTC timestamp to the millisecond.
        at: String,
        /// The receipt as stored, JSON text.
        receipt: String,
    },
}

impl ArchiveItem {
    /// The JSON Lines file name this item belongs to.
    #[must_use]
    pub fn file_name(&self) -> &'static str {
        match self {
            Self::Document { .. } => "documents.jsonl",
            Self::Record { .. } => "records.jsonl",
            Self::Change { .. } => "changes.jsonl",
            Self::Graph { .. } => "graph.jsonl",
            Self::Memory { .. } | Self::MemoryErasure { .. } | Self::MemoryReceipt { .. } => {
                "memory.jsonl"
            }
            Self::MemoryKey { .. } => "memory-keys.jsonl",
            Self::MemoryChange { .. } => "memory-changes.jsonl",
        }
    }

    /// Sort key matching section 6.1's canonical order across all item kinds.
    ///
    /// Order: documents by `id`, records by `(ns, record_kind, id)`, changes by `rev`,
    /// graph by `origin`, memory by `(id, version)`, memory keys by `id`, memory changes by `rev`,
    /// capture erasures by `(owner, key_prefix)`, receipts by `(owner, authority, key)`, every
    /// string compared by UTF-8 bytes.
    #[must_use]
    pub fn sort_key(&self) -> (u8, String, String, String, u64) {
        match self {
            Self::Document { id, .. } => (0, id.clone(), String::new(), String::new(), 0),
            Self::Record {
                ns,
                record_kind,
                id,
                ..
            } => (1, ns.clone(), record_kind.clone(), id.clone(), 0),
            Self::Change { rev, .. } => (2, String::new(), String::new(), String::new(), *rev),
            Self::Graph { origin, .. } => (3, origin.clone(), String::new(), String::new(), 0),
            Self::Memory { id, version, .. } => (
                4,
                id.clone(),
                String::new(),
                String::new(),
                u64::from(*version),
            ),
            Self::MemoryKey { id, .. } => (5, id.clone(), String::new(), String::new(), 0),
            Self::MemoryChange { rev, .. } => {
                (6, String::new(), String::new(), String::new(), *rev)
            }
            Self::MemoryErasure {
                owner, key_prefix, ..
            } => (7, owner.clone(), key_prefix.clone(), String::new(), 0),
            Self::MemoryReceipt {
                owner,
                authority,
                key,
                ..
            } => (8, owner.clone(), authority.clone(), key.clone(), 0),
        }
    }

    /// Serialize to canonical JSON (`umbel_store::canonical_json`).
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] if serialization fails.
    pub fn to_canonical_json(&self) -> Result<String> {
        let value = serde_json::to_value(self)
            .map_err(|e| StoreError::Corrupt(format!("archive item json: {e}")))?;
        Ok(canonical_json(&value))
    }
}

/// Both space digests of section 6.1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceDigests {
    /// Archive digest: includes memory sealed blobs and `memory-keys.jsonl`.
    pub archive: ContentHash,
    /// Content digest: replaces memory sealed blobs with their plaintext content hashes and omits
    /// `memory-keys.jsonl`, equal across backends whatever their seals.
    pub content: ContentHash,
}

/// Sort key type matching section 6.1's canonical order across all item kinds.
pub type ArchiveSortKey = (u8, String, String, String, u64);

/// Streaming folder for section 6.1's keyless archive digest.
///
/// Items must be pushed in strictly ascending [`ArchiveItem::sort_key`] order (as
/// [`crate::SpaceSnapshot::export`] emits them). Any out-of-order or duplicate key is rejected so
/// streaming digests can never silently disagree with [`archive_digest`].
#[derive(Debug, Clone, Default)]
pub struct ArchiveDigestHasher {
    hasher: Sha256,
    last_key: Option<ArchiveSortKey>,
}

impl ArchiveDigestHasher {
    /// Start an empty archive digest computation.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Fold one archive item in strictly ascending canonical order.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if `item` is out of canonical order or duplicates the previous item;
    /// [`StoreError::Corrupt`] if canonical JSON serialization fails.
    pub fn push(&mut self, item: &ArchiveItem) -> Result<()> {
        let key = item.sort_key();
        if let Some(prev) = &self.last_key
            && key <= *prev
        {
            return Err(StoreError::invalid(
                "archive items must arrive in strictly ascending canonical order",
            ));
        }
        self.hasher.update(item.to_canonical_json()?.as_bytes());
        self.hasher.update(b"\n");
        self.last_key = Some(key);
        Ok(())
    }

    /// Finalize into section 6.1's `sha256:<hex>` archive digest.
    #[must_use]
    pub fn finish(self) -> ContentHash {
        hash_from_sha256(self.hasher)
    }
}

/// Streaming folder for section 6.1's content digest (equal across backends whatever their seals).
///
/// Items (other than [`ArchiveItem::MemoryKey`], which are skipped) must be pushed in strictly
/// ascending [`ArchiveItem::sort_key`] order.
#[derive(Debug, Clone, Default)]
pub struct ContentDigestHasher {
    hasher: Sha256,
    last_key: Option<ArchiveSortKey>,
}

impl ContentDigestHasher {
    /// Start an empty content digest computation.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Fold one archive item in strictly ascending canonical order, supplying the plaintext hash
    /// computed inside the store when `item` is a live or sealed [`ArchiveItem::Memory`].
    ///
    /// # Errors
    /// [`StoreError::Invalid`] on out-of-order/duplicate items; [`StoreError::Corrupt`] when a
    /// live/sealed memory item lacks its plaintext hash or serialization fails.
    pub fn push(
        &mut self,
        item: &ArchiveItem,
        memory_plaintext_hash: Option<ContentHash>,
    ) -> Result<()> {
        if matches!(item, ArchiveItem::MemoryKey { .. }) {
            return Ok(());
        }
        let key = item.sort_key();
        if let Some(prev) = &self.last_key
            && key <= *prev
        {
            return Err(StoreError::invalid(
                "archive items must arrive in strictly ascending canonical order",
            ));
        }
        let line = match item {
            ArchiveItem::Memory {
                id,
                version,
                state,
                metadata,
                sealed: raw_sealed,
                capture_erased,
                ..
            } => {
                let needs_hash = *state == MemoryArchiveState::Live || !raw_sealed.is_empty();
                let mut sealed = BTreeMap::new();
                match memory_plaintext_hash {
                    Some(hash) => {
                        sealed.insert("plaintextHash".to_owned(), hash.as_str().to_owned());
                    }
                    None if needs_hash => {
                        return Err(StoreError::Corrupt(format!(
                            "content digest requires a plaintext hash for sealed memory record `{id}` version {version}"
                        )));
                    }
                    None => {}
                }
                let normalized = ArchiveItem::Memory {
                    id: id.clone(),
                    version: *version,
                    state: *state,
                    metadata: metadata.clone(),
                    sealed,
                    aad: 1,
                    capture_erased: capture_erased.filter(|&erased| erased),
                };
                normalized.to_canonical_json()?
            }
            other => other.to_canonical_json()?,
        };
        self.hasher.update(line.as_bytes());
        self.hasher.update(b"\n");
        self.last_key = Some(key);
        Ok(())
    }

    /// Finalize into section 6.1's `sha256:<hex>` content digest.
    #[must_use]
    pub fn finish(self) -> ContentHash {
        hash_from_sha256(self.hasher)
    }
}

/// Compute section 6.1's archive digest over `items` (sorted into canonical order first).
///
/// # Errors
/// [`StoreError::Corrupt`] if an item cannot be serialized.
pub fn archive_digest(items: &[ArchiveItem]) -> Result<ContentHash> {
    let mut ordered: Vec<&ArchiveItem> = items.iter().collect();
    ordered.sort_by_key(|item| item.sort_key());
    let mut hasher = ArchiveDigestHasher::new();
    for item in ordered {
        hasher.push(item)?;
    }
    Ok(hasher.finish())
}

/// Compute section 6.1's content digest over `items`, replacing each [`ArchiveItem::Memory`]'s
/// `sealed` fields with the plaintext content hash supplied by `memory_plaintext_hash(id, version)`
/// and omitting [`ArchiveItem::MemoryKey`] items.
///
/// # Errors
/// Propagates any error from `memory_plaintext_hash` or serialization.
pub fn content_digest<F>(items: &[ArchiveItem], mut memory_plaintext_hash: F) -> Result<ContentHash>
where
    F: FnMut(&str, u32) -> Result<Option<ContentHash>>,
{
    let mut ordered: Vec<&ArchiveItem> = items
        .iter()
        .filter(|item| !matches!(item, ArchiveItem::MemoryKey { .. }))
        .collect();
    ordered.sort_by_key(|item| item.sort_key());
    let mut hasher = ContentDigestHasher::new();
    for item in ordered {
        let plain = match item {
            ArchiveItem::Memory { id, version, .. } => memory_plaintext_hash(id, *version)?,
            _ => None,
        };
        hasher.push(item, plain)?;
    }
    Ok(hasher.finish())
}

/// Lowercase 64-character hex SHA-256 of `bytes` (for `ArchiveFileEntry::sha256`).
#[must_use]
pub fn file_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(byte & 15), 16).unwrap_or('0'));
    }
    out
}

fn hash_from_sha256(hasher: Sha256) -> ContentHash {
    let digest = hasher.finalize();
    let mut text = String::with_capacity(7 + 64);
    text.push_str("sha256:");
    for byte in digest {
        text.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        text.push(char::from_digit(u32::from(byte & 15), 16).unwrap_or('0'));
    }
    ContentHash::parse(&text).unwrap_or_else(|_| ContentHash::of(&[]))
}

const URL_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Unpadded base64url encoding (RFC 4648 section 5), as `archive-item.v1.json` requires.
#[must_use]
pub fn base64url_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for shift in [18, 12, 6, 0].iter().take(chunk.len() + 1) {
            out.push(char::from(URL_ALPHABET[((n >> shift) & 63) as usize]));
        }
    }
    out
}

/// Decode unpadded base64url (RFC 4648 section 5).
///
/// # Errors
/// [`StoreError::Invalid`] on an invalid character or illegal trailing length (`len % 4 == 1`).
pub fn base64url_decode(text: &str) -> Result<Vec<u8>> {
    let bytes = text.as_bytes();
    if bytes.len() % 4 == 1 {
        return Err(StoreError::invalid("base64url text has an invalid length"));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3 + 2);
    for chunk in bytes.chunks(4) {
        let mut n = 0u32;
        for &c in chunk {
            let value = URL_ALPHABET.iter().position(|&a| a == c).ok_or_else(|| {
                StoreError::invalid("base64url text has a character outside the alphabet")
            })?;
            n = (n << 6) | value as u32;
        }
        let missing = 4 - chunk.len();
        if missing > 0 {
            let extra_bits = 2 * missing as u32;
            if (n & ((1u32 << extra_bits) - 1)) != 0 {
                return Err(StoreError::invalid(
                    "base64url text has non-zero trailing bits",
                ));
            }
        }
        n <<= 6 * missing as u32;
        let produced = 3 - missing;
        for shift in [16, 8, 0].iter().take(produced) {
            out.push(((n >> shift) & 255) as u8);
        }
    }
    Ok(out)
}

/// An archived decision's or `own` mark's assurance, checked as the lane checks one written
/// live, so an import restores no assurance the lane would refuse: a `declared` one without its
/// evidence, say (the auth profiles specification, 6.3). `what` names the member in the error.
pub fn archived_assurance(value: &Value, what: &str) -> Result<Assurance> {
    let assurance: Assurance = serde_json::from_value(value.clone())
        .map_err(|e| StoreError::invalid(format!("{what}: {e}")))?;
    if !assurance.is_valid() {
        return Err(StoreError::invalid(format!(
            "{what} is not one the lane records: the terminal's, the person page's (verified, or declared with its evidence), the local page's or the embedder's"
        )));
    }
    Ok(assurance)
}

/// An archived memory version's `createdRev`, refused when negative: no store writes one, so
/// both importers refuse it as a damaged archive rather than store it (#4700, D245).
pub fn archived_memory_created_rev(raw: i64, id: &str) -> Result<Rev> {
    Rev::try_from(raw).map_err(|_| {
        StoreError::invalid(format!(
            "archived memory `{id}` `createdRev` is negative ({raw})"
        ))
    })
}

/// A live archived memory item's sealed body, decoded: present and never empty, which both
/// importers require in the same words before either opens it (#4735, D245).
///
/// # Errors
/// `Invalid` when `sealed.body` is missing, not base64url or empty.
pub fn archived_memory_body(sealed: &BTreeMap<String, String>) -> Result<Vec<u8>> {
    let body = sealed
        .get("body")
        .ok_or_else(|| StoreError::invalid("live memory missing sealed.body"))?;
    let body = base64url_decode(body)?;
    if body.is_empty() {
        return Err(StoreError::invalid(
            "live memory sealed.body must not be empty",
        ));
    }
    Ok(body)
}

/// An archived memory version's envelope, parsed and checked by
/// [`check_archived_memory_envelope`].
pub fn archived_memory_envelope(value: &Value, id: &str) -> Result<Envelope> {
    let envelope: Envelope = serde_json::from_value(value.clone())
        .map_err(|e| StoreError::invalid(format!("archived memory `{id}` envelope: {e}")))?;
    check_archived_memory_envelope(&envelope, id)?;
    Ok(envelope)
}

/// Check an archived memory version's envelope as the memory store would have written it, so an
/// import restores no confirmation `memory-confirm` would refuse (#3855): version 5, and a
/// confirmation's assurance, when it has one, valid and never `local`, which memory does not
/// record (the Ideas host-review specification, H3); a `declared` one carries its evidence (the
/// auth profiles specification, 6.3; D237). A confirmation without an assurance was written by
/// envelope version 2, before assurance was recorded, and is restored as written (D259).
pub fn check_archived_memory_envelope(envelope: &Envelope, id: &str) -> Result<()> {
    let refuse = |rule: &str| {
        Err(StoreError::invalid(format!(
            "archived memory `{id}`: envelope version {}: {rule}",
            envelope.version
        )))
    };
    if envelope.version != ENVELOPE_VERSION {
        return refuse("the version is not one the store reads");
    }
    if let Some(assurance) = envelope
        .confirmation
        .as_ref()
        .and_then(|confirmation| confirmation.assurance.as_ref())
        && (assurance.level == "local" || !assurance.is_valid())
    {
        return refuse(
            "a confirmation's assurance is not one memory records: terminal, verified, embedder, or declared with its evidence",
        );
    }
    Ok(())
}

/// Standalone record-kind declaration carried across a space move so declared kinds with zero
/// records preserve their declaration and stale flag across backend switches.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveRecordKind {
    /// Plugin / namespace owning the kind.
    pub ns: String,
    /// Record kind name.
    pub kind: String,
    /// SHA-256 hash of canonical `decl_json`.
    pub decl_hash: String,
    /// Canonical JSON representation of [`crate::lane::RecordDecl`].
    pub decl_json: String,
    /// Whether the kind is marked stale.
    pub stale: bool,
}

/// Per-instance erasure-outbox acknowledgement position carried across a space move so caught-up
/// instances do not re-sweep previously acknowledged erasures and lagging instances receive only
/// pending notices with their original sequence numbers and timestamps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveErasureAck {
    /// Instance identifier recorded in `erasure_swept` / `memory_erasure_outbox`.
    pub instance: String,
    /// Last erasure-outbox sequence acknowledged by `instance`.
    pub seq: i64,
}

/// Auxiliary live-space state outside `space-archive.v1` items that must survive a backend move
/// (`store-move`): standalone empty `record_kinds` declarations, unexpired two-person
/// memory-erasure requests / dry runs, and erasure-outbox notices + per-instance acknowledgements.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MoveAuxState {
    /// Declared record kinds (sorted by `(ns, kind)`).
    pub record_kinds: Vec<MoveRecordKind>,
    /// Unexpired two-person memory erasure requests (sorted by `id`).
    pub erase_requests: Vec<crate::memory::EraseRequest>,
    /// Unexpired memory erasure dry runs (sorted by `(eraser, target, plan)`).
    pub erase_dry_runs: Vec<crate::memory::EraseDryRun>,
    /// Erasure outbox notices preserving original `seq`, `ids` batches, and `at` timestamps
    /// (sorted by `seq`).
    pub erasure_notices: Vec<crate::outbox::ErasureNotice>,
    /// Per-instance erasure outbox acknowledgement cursors (sorted by `instance`).
    pub erasure_acks: Vec<MoveErasureAck>,
}

impl MoveAuxState {
    /// Sort all collections into canonical deterministic byte order.
    pub fn normalize(&mut self) {
        self.record_kinds
            .sort_by(|a, b| a.ns.cmp(&b.ns).then_with(|| a.kind.cmp(&b.kind)));
        self.erase_requests.sort_by(|a, b| a.id.cmp(&b.id));
        self.erase_dry_runs.sort_by(|a, b| {
            a.eraser
                .cmp(&b.eraser)
                .then_with(|| a.target.cmp(&b.target))
                .then_with(|| a.plan.cmp(&b.plan))
        });
        self.erasure_notices.sort_by_key(|n| n.seq);
        self.erasure_acks
            .sort_by(|a, b| a.instance.cmp(&b.instance));
    }

    /// Whether there is no auxiliary state to transfer.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.record_kinds.is_empty()
            && self.erase_requests.is_empty()
            && self.erase_dry_runs.is_empty()
            && self.erasure_notices.is_empty()
            && self.erasure_acks.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_live_items_sealed_body_is_present_and_never_empty() {
        let sealed = |body: Option<&str>| -> BTreeMap<String, String> {
            body.map(|b| ("body".to_owned(), b.to_owned()))
                .into_iter()
                .collect()
        };
        assert_eq!(
            archived_memory_body(&sealed(Some(&base64url_encode(b"sealed")))),
            Ok(b"sealed".to_vec())
        );
        assert_eq!(
            archived_memory_body(&sealed(None)),
            Err(StoreError::invalid("live memory missing sealed.body"))
        );
        assert_eq!(
            archived_memory_body(&sealed(Some(""))),
            Err(StoreError::invalid(
                "live memory sealed.body must not be empty"
            ))
        );
    }

    #[test]
    fn an_archived_memory_confirmation_is_checked_as_memory_writes_one() {
        let declared = |evidence: bool| {
            let mut value = serde_json::to_value(crate::Assurance::declared(
                "work",
                "2026-12-02T08:00:00Z",
                "c1",
                crate::Evidence {
                    rule: "entra-passkey".to_owned(),
                    acr_claim: "acrs".to_owned(),
                    amr: vec!["fido".to_owned()],
                },
            ))
            .unwrap();
            if !evidence {
                value.as_object_mut().unwrap().remove("evidence");
            }
            value
        };
        let envelope = |version: u32, assurance: Option<Value>| {
            let mut confirmation = json!({ "by": "human:ada", "at": "2026-12-02T08:00:00Z", "priorAuthority": "agent" });
            if let Some(assurance) = assurance {
                confirmation["assurance"] = assurance;
            }
            json!({
                "version": version,
                "origin": "agent-inferred", "observedAt": "2026-12-02T08:00:00Z", "access": ["space"],
                "space": "main",
                "confirmation": confirmation,
            })
        };
        let terminal = serde_json::to_value(crate::Assurance::terminal()).unwrap();
        let local = serde_json::to_value(crate::Assurance::local()).unwrap();
        // Every confirmation `memory-confirm` writes in version 5: terminal, verified, embedder
        // and declared with its evidence, and one migrated from version 2 without an assurance.
        let verified = serde_json::to_value(crate::Assurance::verified(
            "work",
            "2026-12-02T08:00:00Z",
            "c1",
        ))
        .unwrap();
        let embedder = serde_json::to_value(crate::Assurance::embedder()).unwrap();
        for assurance in [
            Some(terminal.clone()),
            Some(verified),
            Some(embedder),
            Some(declared(true)),
            None,
        ] {
            let value = envelope(5, assurance.clone());
            archived_memory_envelope(&value, "m-1")
                .unwrap_or_else(|e| panic!("{assurance:?}: {e}"));
        }
        // Never `local`, a declared one only with its evidence, and only version 5: an archive
        // written before the collapse (D259) is brought forward by restoring and migrating it.
        for (version, assurance) in [
            (5, Some(declared(false))),
            (5, Some(local)),
            (4, Some(declared(true))),
            (3, Some(terminal.clone())),
            (2, None),
            (0, Some(terminal.clone())),
            (99, Some(declared(true))),
        ] {
            let err = archived_memory_envelope(&envelope(version, assurance.clone()), "m-1")
                .expect_err(&format!("version {version}, {assurance:?}"));
            assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
            assert!(err.to_string().contains("archived memory `m-1`"), "{err}");
        }
        // An unconfirmed memory version.
        archived_memory_envelope(
            &json!({ "version": 5, "origin": "agent-inferred", "observedAt": "2026-12-02T08:00:00Z", "access": ["space"], "space": "main" }),
            "m-1",
        )
        .unwrap();
    }

    fn declared() -> crate::Assurance {
        crate::Assurance::declared(
            "work",
            "2026-12-02T08:00:00Z",
            "c1",
            crate::Evidence {
                rule: "entra-passkey".to_owned(),
                acr_claim: "acrs".to_owned(),
                amr: vec!["fido".to_owned()],
            },
        )
    }

    #[test]
    fn an_archived_assurance_is_checked_as_the_lane_checks_one() {
        let what = "archived decision `assurance`";
        for good in [
            crate::Assurance::terminal(),
            crate::Assurance::local(),
            declared(),
        ] {
            let value = serde_json::to_value(&good).unwrap();
            assert_eq!(archived_assurance(&value, what).unwrap(), good);
        }
        let mut bare = serde_json::to_value(declared()).unwrap();
        bare.as_object_mut().unwrap().remove("evidence");
        let err = archived_assurance(&bare, what).unwrap_err();
        assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
        assert!(err.to_string().contains(what), "{err}");
        assert!(archived_assurance(&json!({ "level": "declared" }), what).is_err());
    }

    #[test]
    fn base64url_round_trips() {
        for len in 0..40usize {
            let data: Vec<u8> = (0..len).map(|i| (i * 53 + 7) as u8).collect();
            let encoded = base64url_encode(&data);
            assert!(!encoded.contains('='), "unpadded: {encoded}");
            assert!(!encoded.contains('+'));
            assert!(!encoded.contains('/'));
            assert_eq!(base64url_decode(&encoded).unwrap(), data);
        }
        assert!(base64url_decode("a").is_err());
        assert!(base64url_decode("ab+c").is_err());
        assert!(base64url_decode("AB").is_err()); // non-zero trailing 4 bits
        assert!(base64url_decode("AAA").is_ok()); // zero trailing 2 bits
        assert!(base64url_decode("AAB").is_err()); // non-zero trailing 2 bits
    }

    #[test]
    fn archive_items_and_manifest_match_schema_field_names() {
        let items = [
            ArchiveItem::Document {
                id: "notes/a.md".into(),
                rev: 1,
                bytes: base64url_encode(b"hi"),
                metadata: json!({"collection": "notes", "path": "a.md"}),
                envelope: json!({"version": 3}),
                access: vec!["space".into()],
                sensitivity: "internal".into(),
                flags: vec![],
                own: None,
                held: None,
            },
            ArchiveItem::Record {
                ns: "p1".into(),
                record_kind: "task".into(),
                id: "r1".into(),
                rev: 2,
                body: json!({"ok": true}),
                envelope: json!({"version": 3}),
                standing: None,
            },
            ArchiveItem::Change {
                rev: 1,
                change: "put".into(),
                target: "notes/a.md".into(),
                content_hash: Some(ContentHash::of(b"hi").as_str().into()),
                trace_id: None,
                at: "2026-11-29T12:00:00.000Z".into(),
                access: Some(vec!["space".into()]),
                principal: None,
            },
            ArchiveItem::Graph {
                origin: "notes/a.md".into(),
                rev: 1,
                contribution: json!({"nodes": [], "edges": []}),
            },
            ArchiveItem::Memory {
                id: "mem-000000000000000000000001".into(),
                version: 1,
                state: MemoryArchiveState::Live,
                metadata: json!({}),
                sealed: BTreeMap::from([("text".into(), base64url_encode(b"ct"))]),
                aad: 1,
                capture_erased: Some(false),
            },
            ArchiveItem::MemoryKey {
                id: "mem-000000000000000000000001".into(),
                key: ArchiveMemoryKey::Keyfile {
                    store_id: "store-1".into(),
                },
            },
            ArchiveItem::MemoryChange {
                rev: 1,
                change: "created".into(),
                id: "mem-000000000000000000000001".into(),
                record_version: 1,
                trace_id: None,
                at: "2026-11-29T12:00:00.000Z".into(),
                access: Some(vec!["space".into()]),
                owner: Some("human:ada".into()),
                agent: None,
                bytes: Some(12),
                principal: Some("human:ada".into()),
            },
        ];
        let kinds: Vec<&str> = items
            .iter()
            .map(|i| {
                let v = serde_json::to_value(i).unwrap();
                let round: ArchiveItem = serde_json::from_value(v.clone()).unwrap();
                assert_eq!(&round, i);
                match i {
                    ArchiveItem::Record { .. } => assert!(v.get("recordKind").is_some()),
                    ArchiveItem::Change { .. } => {
                        assert!(v.get("contentHash").is_some());
                        assert!(v.get("traceId").is_some());
                    }
                    ArchiveItem::Memory { .. } => assert!(v.get("captureErased").is_some()),
                    ArchiveItem::MemoryKey { .. } => {
                        assert_eq!(v["key"]["kind"], "keyfile");
                        assert_eq!(v["key"]["storeId"], "store-1");
                    }
                    ArchiveItem::MemoryChange { .. } => assert!(v.get("recordVersion").is_some()),
                    _ => {}
                }
                i.file_name()
            })
            .collect();
        assert_eq!(kinds.len(), 7);
    }

    #[test]
    fn digests_are_order_independent_and_content_digest_ignores_seals() {
        let doc = ArchiveItem::Document {
            id: "notes/a.md".into(),
            rev: 1,
            bytes: base64url_encode(b"hello"),
            metadata: json!({"collection": "notes", "path": "a.md"}),
            envelope: json!({"version": 3}),
            access: vec!["space".into()],
            sensitivity: "internal".into(),
            flags: vec![],
            own: None,
            held: None,
        };
        let mem1 = ArchiveItem::Memory {
            id: "mem-000000000000000000000001".into(),
            version: 1,
            state: MemoryArchiveState::Live,
            metadata: json!({"class": "semantic"}),
            sealed: BTreeMap::from([("text".into(), base64url_encode(b"cipher-A"))]),
            aad: 1,
            capture_erased: None,
        };
        let mem2 = ArchiveItem::Memory {
            id: "mem-000000000000000000000001".into(),
            version: 1,
            state: MemoryArchiveState::Live,
            metadata: json!({"class": "semantic"}),
            sealed: BTreeMap::from([("text".into(), base64url_encode(b"cipher-B"))]),
            aad: 2,
            capture_erased: None,
        };
        let key1 = ArchiveItem::MemoryKey {
            id: "mem-000000000000000000000001".into(),
            key: ArchiveMemoryKey::Keyfile {
                store_id: "store-a".into(),
            },
        };
        let key2 = ArchiveItem::MemoryKey {
            id: "mem-000000000000000000000001".into(),
            key: ArchiveMemoryKey::Wrapped {
                epoch: 7,
                wrapped: base64url_encode(b"wrapped-key"),
            },
        };

        let a1 = archive_digest(&[doc.clone(), mem1.clone(), key1.clone()]).unwrap();
        let a1_reordered = archive_digest(&[key1.clone(), doc.clone(), mem1.clone()]).unwrap();
        assert_eq!(a1, a1_reordered);

        let a2 = archive_digest(&[doc.clone(), mem2.clone(), key2.clone()]).unwrap();
        assert_ne!(
            a1, a2,
            "different seals and keys give different archive digests"
        );

        let plain = ContentHash::of(b"plaintext");
        let c1 = content_digest(&[doc.clone(), mem1.clone(), key1], |_, _| {
            Ok(Some(plain.clone()))
        })
        .unwrap();
        let c2 =
            content_digest(&[doc.clone(), mem2, key2], |_, _| Ok(Some(plain.clone()))).unwrap();
        assert_eq!(
            c1, c2,
            "identical logical content gives identical content digests across backends"
        );

        // `capture_erased: Some(false)` and `None` represent identical logical state.
        let mut mem_false = mem1.clone();
        if let ArchiveItem::Memory { capture_erased, .. } = &mut mem_false {
            *capture_erased = Some(false);
        }
        let c_false =
            content_digest(&[doc.clone(), mem_false], |_, _| Ok(Some(plain.clone()))).unwrap();
        assert_eq!(c1, c_false);

        // A live/sealed memory item with no plaintext hash must fail closed, never hash empty.
        let missing = content_digest(&[doc, mem1], |_, _| Ok(None));
        assert!(matches!(missing, Err(StoreError::Corrupt(_))));
    }

    #[test]
    fn archive_decoding_rejects_v1_schema_violations() {
        let valid_hash = ContentHash::of(b"ok").as_str().to_owned();
        let hex64 = "a".repeat(64);
        let manifest_ok = json!({
            "version": 1,
            "space": "alpha",
            "createdAt": "2026-11-29T12:00:00.000Z",
            "source": { "kind": "embedded", "storeTraits": 4, "storeId": "emb-1" },
            "heads": { "documents": 2, "memory": 1 },
            "files": [{ "name": "documents.jsonl", "items": 1, "sha256": hex64 }],
            "memoryKeys": { "kind": "keyfile", "storeId": "emb-1" },
            "digest": valid_hash,
            "keys": "excluded"
        });
        assert!(ArchiveManifest::from_value(manifest_ok.clone()).is_ok());

        let mut bad_manifests = Vec::new();
        let tweak = |mut v: Value, f: &dyn Fn(&mut Value)| {
            f(&mut v);
            v
        };
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| v["version"] = json!(2)));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| {
            v["keys"] = json!("included")
        }));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| {
            v["files"][0]["name"] = json!("index.jsonl")
        }));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| {
            v["files"] = json!([
                { "name": "documents.jsonl", "items": 1, "sha256": hex64 },
                { "name": "documents.jsonl", "items": 1, "sha256": hex64 }
            ])
        }));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| v["files"] = json!([])));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| {
            v["files"][0]["sha256"] = json!("sha256:00")
        }));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| {
            v["source"]["storeTraits"] = json!(2)
        }));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| {
            v["createdAt"] = json!("2026-11-29")
        }));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| v["space"] = json!("Alpha")));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| {
            v["memoryKeys"] = json!({ "kind": "epochs", "epochs": [1] })
        }));
        bad_manifests.push(tweak(manifest_ok.clone(), &|v| v["extra"] = json!(true)));
        for bad in bad_manifests {
            assert!(
                ArchiveManifest::from_value(bad.clone()).is_err(),
                "manifest should have been rejected: {bad}"
            );
        }

        let doc_ok = json!({
            "kind": "document",
            "id": "notes/a.md",
            "rev": 1,
            "bytes": base64url_encode(b"hi"),
            "metadata": { "collection": "notes" },
            "envelope": { "version": 2 },
            "access": ["space"],
            "sensitivity": "internal",
            "flags": []
        });
        assert!(ArchiveItem::from_value(doc_ok.clone()).is_ok());

        let change_ok = json!({
            "kind": "change",
            "rev": 1,
            "change": "put",
            "target": "notes/a.md",
            "contentHash": null,
            "traceId": null,
            "at": "2026-11-29T12:00:00.000Z"
        });
        assert!(ArchiveItem::from_value(change_ok.clone()).is_ok());

        let mem_ok = json!({
            "kind": "memory",
            "id": "mem-000000000000000000000001",
            "version": 1,
            "state": "live",
            "metadata": {},
            "sealed": { "text": base64url_encode(b"ct") },
            "aad": 1
        });
        assert!(ArchiveItem::from_value(mem_ok.clone()).is_ok());

        let bad_items = vec![
            // Unknown field rejected on every variant.
            tweak(doc_ok.clone(), &|v| v["recordKind"] = json!("proposal")),
            tweak(change_ok.clone(), &|v| v["bytes"] = json!("AAAA")),
            // Revision 0 refused.
            tweak(doc_ok.clone(), &|v| v["rev"] = json!(0)),
            tweak(change_ok.clone(), &|v| v["rev"] = json!(0)),
            // Invalid document fields.
            tweak(doc_ok.clone(), &|v| v["bytes"] = json!("not base64url!")),
            tweak(doc_ok.clone(), &|v| v["sensitivity"] = json!("secret")),
            tweak(doc_ok.clone(), &|v| v["access"] = json!(["everyone"])),
            tweak(doc_ok.clone(), &|v| v["flags"] = json!(["shiny"])),
            // Missing required nullable fields on change and memory-change.
            tweak(change_ok.clone(), &|v| {
                v.as_object_mut().unwrap().remove("traceId");
            }),
            tweak(change_ok.clone(), &|v| {
                v.as_object_mut().unwrap().remove("contentHash");
            }),
            tweak(change_ok.clone(), &|v| v["change"] = json!("rename")),
            tweak(change_ok, &|v| v["contentHash"] = json!("md5:00")),
            // Memory constraints.
            tweak(mem_ok.clone(), &|v| v["aad"] = json!(0)),
            tweak(mem_ok.clone(), &|v| v["version"] = json!(0)),
            tweak(mem_ok, &|v| v["sealed"] = json!({ "text": "plain text!" })),
            json!({
                "kind": "memory-change",
                "rev": 1,
                "change": "put",
                "id": "mem-01",
                "recordVersion": 1,
                "traceId": null,
                "at": "2026-11-29T12:00:00.000Z"
            }),
            json!({
                "kind": "memory-change",
                "rev": 1,
                "change": "created",
                "id": "mem-01",
                "recordVersion": 1,
                "at": "2026-11-29T12:00:00.000Z"
            }),
        ];
        for bad in bad_items {
            assert!(
                ArchiveItem::from_value(bad.clone()).is_err(),
                "archive item should have been rejected: {bad}"
            );
        }

        // Empty principal strings are rejected on change and memory-change.
        let empty_ch = json!({
            "kind": "change",
            "rev": 1,
            "change": "put",
            "target": "notes/a.md",
            "contentHash": null,
            "traceId": null,
            "at": "2026-11-29T12:00:00.000Z",
            "principal": ""
        });
        assert!(ArchiveItem::from_value(empty_ch).is_err());
        let empty_mch = json!({
            "kind": "memory-change",
            "rev": 1,
            "change": "created",
            "id": "mem-01",
            "recordVersion": 1,
            "traceId": null,
            "at": "2026-11-29T12:00:00.000Z",
            "principal": ""
        });
        assert!(ArchiveItem::from_value(empty_mch).is_err());
    }

    #[test]
    fn streaming_hashers_match_slice_digests_and_reject_out_of_order() {
        let doc = ArchiveItem::Document {
            id: "notes/a.md".into(),
            rev: 1,
            bytes: base64url_encode(b"hello"),
            metadata: json!({"collection": "notes", "path": "a.md"}),
            envelope: json!({"version": 3}),
            access: vec!["space".into()],
            sensitivity: "internal".into(),
            flags: vec![],
            own: None,
            held: None,
        };
        let mem = ArchiveItem::Memory {
            id: "mem-000000000000000000000001".into(),
            version: 1,
            state: MemoryArchiveState::Live,
            metadata: json!({"class": "semantic"}),
            sealed: BTreeMap::from([("body".into(), base64url_encode(b"cipher"))]),
            aad: 1,
            capture_erased: None,
        };
        let key = ArchiveItem::MemoryKey {
            id: "mem-000000000000000000000001".into(),
            key: ArchiveMemoryKey::Keyfile {
                store_id: "store-1".into(),
            },
        };
        let plain = ContentHash::of(b"plaintext");

        let mut ah = ArchiveDigestHasher::new();
        ah.push(&doc).unwrap();
        ah.push(&mem).unwrap();
        ah.push(&key).unwrap();
        assert_eq!(
            ah.finish(),
            archive_digest(&[doc.clone(), mem.clone(), key.clone()]).unwrap()
        );

        let mut ch = ContentDigestHasher::new();
        ch.push(&doc, None).unwrap();
        ch.push(&mem, Some(plain.clone())).unwrap();
        ch.push(&key, None).unwrap();
        assert_eq!(
            ch.finish(),
            content_digest(&[doc.clone(), mem.clone(), key.clone()], |_, _| {
                Ok(Some(plain.clone()))
            })
            .unwrap()
        );

        // Out-of-order push is rejected on both streaming hashers.
        let mut bad_ah = ArchiveDigestHasher::new();
        bad_ah.push(&mem).unwrap();
        assert!(matches!(bad_ah.push(&doc), Err(StoreError::Invalid(_))));
        let mut bad_ch = ContentDigestHasher::new();
        bad_ch.push(&mem, Some(plain)).unwrap();
        assert!(matches!(
            bad_ch.push(&doc, None),
            Err(StoreError::Invalid(_))
        ));
    }
}
