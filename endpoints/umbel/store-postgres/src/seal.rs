//! Cryptographic sealing, padding, HKDF-SHA256 subkey derivation, domain-separated HMAC-SHA256
//! lookup values, data-key wrapping and attestation MACs (phase 6 specification, sections 2.3,
//! 2.4, 4.6 and 4.9; D82, D137).
//!
//! Every content-bearing value and every text-bearing identifier is sealed with
//! XChaCha20-Poly1305 under a random 256-bit [`DataKey`] and a random 192-bit nonce from the
//! operating system before reaching PostgreSQL. All unwrapped key material is held in
//! [`Zeroizing`] wrappers and erased on drop.

use std::fmt;

use chacha20poly1305::aead::{Aead, Payload};
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde::Serialize;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use umbel_store::{StoreError, canonical_json};
use zeroize::Zeroizing;

/// Wire version byte of every XChaCha20-Poly1305 seal blob (matches `store-embedded` D82).
pub const SEAL_VERSION: u8 = 0x01;
/// Associated-data version 1: D82 memory seal binding (section 4.9).
pub const AAD_VERSION_V1: i16 = 1;
/// Associated-data version 2: extended binding with canonical row mirror (sections 4.6 and 4.9).
pub const AAD_VERSION_V2: i16 = 2;
/// Key size in bytes (256 bits).
pub const KEY_BYTES: usize = 32;
/// XChaCha20-Poly1305 nonce size in bytes (192 bits).
pub const NONCE_BYTES: usize = 24;
/// Poly1305 authentication tag size in bytes (128 bits).
pub const TAG_BYTES: usize = 16;
/// Length prefix inside padded plaintexts (`u32` big-endian).
const PAD_LEN_BYTES: usize = 4;

type HmacSha256 = Hmac<Sha256>;

/// Padding bucket sizes specified by section 4.6.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaddingBucket {
    /// Content values (document bytes, bodies, envelopes, labels, index files, memory text,
    /// mirrors): padded to the next multiple of 256 bytes.
    Content = 256,
    /// Identifiers and short values (ids, node ids, access tokens, owners, scope values, tags):
    /// padded to the next multiple of 64 bytes.
    Identifier = 64,
}

impl PaddingBucket {
    /// Bucket size in bytes.
    #[must_use]
    pub const fn size(self) -> usize {
        self as usize
    }
}

/// Random 256-bit key sealing one stored row version (or one memory record's versions, D82).
#[derive(Clone)]
pub struct DataKey(Zeroizing<[u8; KEY_BYTES]>);

impl fmt::Debug for DataKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DataKey([REDACTED])")
    }
}

impl DataKey {
    /// Generate a fresh random 256-bit data key from the operating system's CSPRNG.
    ///
    /// # Errors
    /// [`StoreError::Io`] if the operating system random source fails.
    pub fn generate() -> Result<Self, StoreError> {
        let mut bytes = Zeroizing::new([0u8; KEY_BYTES]);
        fill_random(&mut *bytes)?;
        Ok(Self(bytes))
    }

    /// Construct from owned 32-byte key material (zeroized on drop).
    #[must_use]
    pub fn from_bytes(bytes: [u8; KEY_BYTES]) -> Self {
        Self(Zeroizing::new(bytes))
    }

    /// Construct from a slice, failing with [`StoreError::Corrupt`] if not 32 bytes.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] if `bytes.len() != 32`.
    pub fn from_slice(bytes: &[u8]) -> Result<Self, StoreError> {
        let mut out = Zeroizing::new([0u8; KEY_BYTES]);
        if bytes.len() != KEY_BYTES {
            return Err(StoreError::Corrupt(format!(
                "data key has wrong length {} (expected {KEY_BYTES})",
                bytes.len()
            )));
        }
        out.copy_from_slice(bytes);
        Ok(Self(out))
    }

    /// Raw key bytes.
    #[must_use]
    pub fn as_bytes(&self) -> &[u8; KEY_BYTES] {
        &self.0
    }
}

/// Space-scoped 256-bit epoch key wrapping data keys and deriving lookup keys (section 4.7).
#[derive(Clone)]
pub struct EpochKey(Zeroizing<[u8; KEY_BYTES]>);

impl fmt::Debug for EpochKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EpochKey([REDACTED])")
    }
}

impl EpochKey {
    /// Generate a fresh random 256-bit epoch key from the operating system's CSPRNG.
    ///
    /// # Errors
    /// [`StoreError::Io`] if the operating system random source fails.
    pub fn generate() -> Result<Self, StoreError> {
        let mut bytes = Zeroizing::new([0u8; KEY_BYTES]);
        fill_random(&mut *bytes)?;
        Ok(Self(bytes))
    }

    /// Wrap zeroizing 32-byte epoch key material.
    #[must_use]
    pub fn from_zeroizing(bytes: Zeroizing<[u8; KEY_BYTES]>) -> Self {
        Self(bytes)
    }

    /// Construct from owned 32-byte key material.
    #[must_use]
    pub fn from_bytes(bytes: [u8; KEY_BYTES]) -> Self {
        Self(Zeroizing::new(bytes))
    }

    /// Raw key bytes.
    #[must_use]
    pub fn as_bytes(&self) -> &[u8; KEY_BYTES] {
        &self.0
    }
}

/// Epoch-scoped HKDF-derived 256-bit lookup key for knowledge, records, graph, index and access
/// lookup values (section 4.6).
#[derive(Clone)]
pub struct LookupKey(Zeroizing<[u8; KEY_BYTES]>);

impl fmt::Debug for LookupKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LookupKey([REDACTED])")
    }
}

impl LookupKey {
    /// Construct from raw key bytes (for long-lived keys such as `state_lookup`).
    #[must_use]
    pub fn from_zeroizing(bytes: Zeroizing<[u8; KEY_BYTES]>) -> Self {
        Self(bytes)
    }

    /// Raw key bytes.
    #[must_use]
    pub fn as_bytes(&self) -> &[u8; KEY_BYTES] {
        &self.0
    }
}

/// Partition- and epoch-scoped HKDF-derived 256-bit lookup key for memory lookups (section 4.9).
#[derive(Clone)]
pub struct PartitionLookupKey(Zeroizing<[u8; KEY_BYTES]>);

impl fmt::Debug for PartitionLookupKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PartitionLookupKey([REDACTED])")
    }
}

impl PartitionLookupKey {
    /// Raw key bytes.
    #[must_use]
    pub fn as_bytes(&self) -> &[u8; KEY_BYTES] {
        &self.0
    }
}

/// Domain separation tags for HMAC-SHA256 lookup values so identical plaintext strings in
/// different columns never produce equal lookup digests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LookupDomain {
    /// Space identifier (`umbel_meta.spaces.space_lookup`).
    Space,
    /// Document id (`documents.id_lookup`).
    DocId,
    /// Plugin record id (`records.id_lookup`).
    RecordId,
    /// Change target (`changes.target_lookup`).
    ChangeTarget,
    /// Graph node id (`graph_nodes.node_lookup`, `graph_edges.{from,to}_lookup`).
    GraphNode,
    /// Graph origin document id (`graph_{nodes,edges}.origin_lookup`).
    GraphOrigin,
    /// Access token (`access bytea[]`).
    AccessToken,
    /// Owner or principal (`owner_lookup`, `target_lookup`).
    Owner,
    /// Index segment or atomic file name (`index_{atomic,files,chunks}.name_lookup`).
    IndexFile,
    /// Memory record id (`memory_*.record_lookup`).
    MemoryRecord,
    /// Memory partition canonical access set (`memory_*.partition_id`).
    MemoryPartition,
    /// Memory scope `project`.
    MemoryScopeProject,
    /// Memory scope `agent_id`.
    MemoryScopeAgentId,
    /// Memory scope `agent`.
    MemoryScopeAgent,
    /// Memory scope `session`.
    MemoryScopeSession,
    /// Memory scope `capture_key`.
    MemoryScopeCaptureKey,
    /// Memory tag (`memory_records.tags`).
    MemoryTag,
    /// Memory content hash (`memory_records.content_hash_lookup`).
    MemoryContentHash,
    /// Memory full-text token (`memory_terms.terms`).
    MemoryTerm,
    /// Memory prefix (`memory_terms.prefixes`).
    MemoryPrefix,
    /// Shared host-state random key lookup (`state_lookup`, section 5.3).
    StateKey,
    /// Open (version-0, no-access-set) event marker token inside `events.access` (section 5.3).
    OpenEvent,
    /// Event cursor key lookup (`cursors.key_lookup`, section 5.3).
    CursorKey,
    /// Rate-limit counter key lookup (`limit_hits.key_lookup`, `limit_bytes.key_lookup`, section 5.3).
    LimitKey,
    /// Person decision id lookup (`person_decisions.id_lookup`, section 5.3).
    PersonDecisionId,
    /// Person login id lookup (`person_logins.id_lookup`, section 5.3).
    PersonLoginId,
    /// Person login browser cookie hash lookup (`person_logins.browser_lookup`, section 5.3).
    PersonBrowser,
    /// Person decision `(command, input_digest)` lookup (`person_decisions.call_lookup`, section 5.3).
    PersonCall,
    /// Person decision `(namespace, subject)` lookup (`person_decisions.subject_lookup`, section 5.3).
    PersonSubject,
    /// Person login kind lookup (`person_logins.kind_lookup`, epoch-keyed `"list"` vs `"decision"`).
    PersonLoginKind,
    /// Task id lookup (`tasks.id_lookup`, section 5.3).
    TaskId,
    /// Task owner digest lookup (`tasks.owner_lookup`, section 5.3).
    TaskOwner,
    /// Task status lookup (`tasks.status_lookup`, epoch-keyed status string, section 5.3).
    TaskStatus,
    /// Usage event id lookup (`usage_events.id_lookup`, section 5.3).
    UsageId,
    /// Usage task-creation lookup (`usage_events.task_lookup`, section 5.3).
    UsageTask,
    /// Record-lane extracted term (`record_terms.term_lookup`).
    LaneTerm,
    /// Record-lane extracted key value (`record_keys.value_lookup`).
    LaneKeyValue,
    /// Record-lane normalised match digest (`record_lane.match_digest_lookup`).
    LaneMatchDigest,
}

impl LookupDomain {
    const fn tag(self) -> &'static str {
        match self {
            Self::Space => "umbel-lookup/1:space",
            Self::DocId => "umbel-lookup/1:doc_id",
            Self::RecordId => "umbel-lookup/1:record_id",
            Self::ChangeTarget => "umbel-lookup/1:change_target",
            Self::GraphNode => "umbel-lookup/1:graph_node",
            Self::GraphOrigin => "umbel-lookup/1:graph_origin",
            Self::AccessToken => "umbel-lookup/1:access_token",
            Self::Owner => "umbel-lookup/1:owner",
            Self::IndexFile => "umbel-lookup/1:index_file",
            Self::MemoryRecord => "umbel-lookup/1:memory_record",
            Self::MemoryPartition => "umbel-lookup/1:memory_partition",
            Self::MemoryScopeProject => "umbel-lookup/1:memory_scope_project",
            Self::MemoryScopeAgentId => "umbel-lookup/1:memory_scope_agent_id",
            Self::MemoryScopeAgent => "umbel-lookup/1:memory_scope_agent",
            Self::MemoryScopeSession => "umbel-lookup/1:memory_scope_session",
            Self::MemoryScopeCaptureKey => "umbel-lookup/1:memory_scope_capture_key",
            Self::MemoryTag => "umbel-lookup/1:memory_tag",
            Self::MemoryContentHash => "umbel-lookup/1:memory_content_hash",
            Self::MemoryTerm => "umbel-lookup/1:memory_term",
            Self::MemoryPrefix => "umbel-lookup/1:memory_prefix",
            Self::StateKey => "umbel-lookup/1:state_key",
            Self::OpenEvent => "umbel-lookup/1:open_event",
            Self::CursorKey => "umbel-lookup/1:cursor_key",
            Self::LimitKey => "umbel-lookup/1:limit_key",
            Self::PersonDecisionId => "umbel-lookup/1:person_decision_id",
            Self::PersonLoginId => "umbel-lookup/1:person_login_id",
            Self::PersonBrowser => "umbel-lookup/1:person_browser",
            Self::PersonCall => "umbel-lookup/1:person_call",
            Self::PersonSubject => "umbel-lookup/1:person_subject",
            Self::PersonLoginKind => "umbel-lookup/1:person_login_kind",
            Self::TaskId => "umbel-lookup/1:task_id",
            Self::TaskOwner => "umbel-lookup/1:task_owner",
            Self::TaskStatus => "umbel-lookup/1:task_status",
            Self::UsageId => "umbel-lookup/1:usage_id",
            Self::UsageTask => "umbel-lookup/1:usage_task",
            Self::LaneTerm => "umbel-lookup/1:lane_term",
            Self::LaneKeyValue => "umbel-lookup/1:lane_key_value",
            Self::LaneMatchDigest => "umbel-lookup/1:lane_match_digest",
        }
    }
}

/// Associated data binding one sealed value column to its space, table, plaintext row identity,
/// revision/version, and column name (section 4.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ValueAad<'a> {
    /// Space id (or `@state`).
    pub space_id: &'a str,
    /// Unqualified PostgreSQL table name (e.g. `"documents"`).
    pub table: &'a str,
    /// Plaintext row identity (verified from the row mirror).
    pub row_id: &'a str,
    /// Row revision or version (`0` for tables without a revision/version column).
    pub rev: u64,
    /// Column name (e.g. `"sealed_body"`, `"sealed_id"`, `"sealed_meta"`).
    pub column: &'a str,
}

impl ValueAad<'_> {
    /// Canonical JSON byte representation of this AAD.
    #[must_use]
    pub fn to_bytes(&self) -> Vec<u8> {
        canonical_json(&serde_json::json!([
            "umbel-pg-seal/2",
            self.space_id,
            self.table,
            self.row_id,
            self.rev,
            self.column,
        ]))
        .into_bytes()
    }
}

/// Fill `bytes` from the operating system's random source.
///
/// # Errors
/// [`StoreError::Io`] if the OS random source fails.
pub fn fill_random(bytes: &mut [u8]) -> Result<(), StoreError> {
    getrandom::fill(bytes).map_err(|err| StoreError::Io(format!("os random source failed: {err}")))
}

/// Compute the exact padded plaintext length for `raw_len` in `bucket` (at least one bucket).
///
/// # Errors
/// [`StoreError::TooLarge`] if `raw_len` overflows `u32` or `usize`.
pub fn padded_len(raw_len: usize, bucket: PaddingBucket) -> Result<usize, StoreError> {
    u32::try_from(raw_len)
        .map_err(|_| StoreError::TooLarge(format!("value length {raw_len} exceeds u32::MAX")))?;
    let framed = raw_len
        .checked_add(PAD_LEN_BYTES)
        .ok_or_else(|| StoreError::TooLarge("padded value length overflow".to_owned()))?;
    let b = bucket.size();
    let rem = framed % b;
    let total = if rem == 0 {
        framed
    } else {
        framed
            .checked_add(b - rem)
            .ok_or_else(|| StoreError::TooLarge("padded value length overflow".to_owned()))?
    };
    Ok(total)
}

/// Frame and zero-pad `plain` to the next multiple of `bucket` (section 4.6).
///
/// Format: `[len: u32 BE][plain][0x00 * pad]`.
///
/// # Errors
/// [`StoreError::TooLarge`] if `plain.len()` overflows `u32`.
pub fn pad(plain: &[u8], bucket: PaddingBucket) -> Result<Vec<u8>, StoreError> {
    let total = padded_len(plain.len(), bucket)?;
    let len_u32 = u32::try_from(plain.len())
        .map_err(|_| StoreError::TooLarge("plaintext exceeds u32::MAX".to_owned()))?;
    let mut out = vec![0u8; total];
    out[..PAD_LEN_BYTES].copy_from_slice(&len_u32.to_be_bytes());
    out[PAD_LEN_BYTES..PAD_LEN_BYTES + plain.len()].copy_from_slice(plain);
    Ok(out)
}

/// Validate bucket alignment, length framing and zero padding, returning the original plaintext.
///
/// # Errors
/// [`StoreError::Corrupt`] if framing, bucket alignment or trailing padding bytes are invalid.
pub fn unpad(padded: &[u8], bucket: PaddingBucket) -> Result<Vec<u8>, StoreError> {
    let b = bucket.size();
    if padded.len() < b || !padded.len().is_multiple_of(b) {
        return Err(StoreError::Corrupt(format!(
            "padded plaintext length {} is not a positive multiple of {b}",
            padded.len()
        )));
    }
    let len = u32::from_be_bytes([padded[0], padded[1], padded[2], padded[3]]) as usize;
    let expected_total = padded_len(len, bucket)
        .map_err(|_| StoreError::Corrupt("padded length prefix overflow".to_owned()))?;
    if expected_total != padded.len() {
        return Err(StoreError::Corrupt(format!(
            "padded length prefix {len} expects {expected_total} bytes, got {}",
            padded.len()
        )));
    }
    let end = PAD_LEN_BYTES + len;
    if !padded[end..].iter().all(|&byte| byte == 0) {
        return Err(StoreError::Corrupt(
            "non-zero trailing padding bytes in sealed value".to_owned(),
        ));
    }
    Ok(padded[PAD_LEN_BYTES..end].to_vec())
}

/// Derive the epoch's data-key wrapping subkey via HKDF-SHA256.
#[must_use]
pub fn derive_wrap_key(
    epoch_key: &EpochKey,
    space_id: &str,
    epoch: u64,
) -> Zeroizing<[u8; KEY_BYTES]> {
    let mut salt = Vec::with_capacity(17 + space_id.len() + 8);
    salt.extend_from_slice(b"umbel-pg-wrap-v1\0");
    salt.extend_from_slice(space_id.as_bytes());
    salt.extend_from_slice(&epoch.to_be_bytes());
    hkdf_sha256(&salt, epoch_key.as_bytes(), b"data-key-wrap")
}

/// Derive the epoch's space-wide lookup key via HKDF-SHA256 (section 4.6).
#[must_use]
pub fn derive_space_lookup_key(epoch_key: &EpochKey, space_id: &str, epoch: u64) -> LookupKey {
    let mut salt = Vec::with_capacity(19 + space_id.len() + 8);
    salt.extend_from_slice(b"umbel-pg-lookup-v1\0");
    salt.extend_from_slice(space_id.as_bytes());
    salt.extend_from_slice(&epoch.to_be_bytes());
    LookupKey(hkdf_sha256(&salt, epoch_key.as_bytes(), b"space-lookup"))
}

/// Derive a memory access-partition lookup key from the epoch's lookup key and the partition's
/// canonical access set via HKDF-SHA256 (section 4.9).
#[must_use]
pub fn derive_partition_lookup_key(
    space_lookup_key: &LookupKey,
    canonical_access: &[String],
) -> PartitionLookupKey {
    let canonical = canonical_access_json(canonical_access);
    PartitionLookupKey(hkdf_sha256(
        canonical.as_bytes(),
        space_lookup_key.as_bytes(),
        b"umbel-pg-memory-partition-v1",
    ))
}

fn hkdf_sha256(salt: &[u8], ikm: &[u8; KEY_BYTES], info: &[u8]) -> Zeroizing<[u8; KEY_BYTES]> {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut okm = Zeroizing::new([0u8; KEY_BYTES]);
    // 32 bytes is always <= 255 * 32 (HKDF-SHA256's output limit).
    if hk.expand(info, &mut *okm).is_err() {
        unreachable!("HKDF-SHA256 expand of 32 bytes always succeeds");
    }
    okm
}

/// Compute a 32-byte domain-separated HMAC-SHA256 lookup value under `key` (section 4.6).
#[must_use]
pub fn lookup_value(key: &LookupKey, domain: LookupDomain, value: &[u8]) -> Vec<u8> {
    hmac_domain(key.as_bytes(), domain, value)
}

/// Compute a 32-byte domain-separated HMAC-SHA256 lookup value under a memory partition key
/// (section 4.9).
#[must_use]
pub fn partition_lookup_value(
    key: &PartitionLookupKey,
    domain: LookupDomain,
    value: &[u8],
) -> Vec<u8> {
    hmac_domain(key.as_bytes(), domain, value)
}

fn hmac_domain(key: &[u8; KEY_BYTES], domain: LookupDomain, value: &[u8]) -> Vec<u8> {
    let mut mac = match HmacSha256::new_from_slice(key) {
        Ok(m) => m,
        Err(_) => unreachable!("HMAC-SHA256 accepts 32-byte keys"),
    };
    let tag = domain.tag().as_bytes();
    let tag_len = u16::try_from(tag.len()).unwrap_or(u16::MAX);
    mac.update(&tag_len.to_be_bytes());
    mac.update(tag);
    mac.update(value);
    mac.finalize().into_bytes().to_vec()
}

/// Canonicalize an access token set: deduplicated and sorted by UTF-8 bytes (section 3.2).
#[must_use]
pub fn canonical_access_tokens(tokens: &[String]) -> Vec<String> {
    let mut out: Vec<String> = tokens.to_vec();
    out.sort();
    out.dedup();
    out
}

/// Canonical JSON representation of a sorted, deduplicated access set.
#[must_use]
pub fn canonical_access_json(tokens: &[String]) -> String {
    let sorted = canonical_access_tokens(tokens);
    canonical_json(&serde_json::json!(sorted))
}

/// Compute lookup values for every access token under `key`, in canonical order.
#[must_use]
pub fn access_lookups(key: &LookupKey, tokens: &[String]) -> Vec<Vec<u8>> {
    canonical_access_tokens(tokens)
        .iter()
        .map(|tok| lookup_value(key, LookupDomain::AccessToken, tok.as_bytes()))
        .collect()
}

/// Compute the partition id lookup digest for a canonical access set under `key`.
#[must_use]
pub fn partition_id_lookup(key: &LookupKey, tokens: &[String]) -> Vec<u8> {
    let canonical = canonical_access_json(tokens);
    lookup_value(key, LookupDomain::MemoryPartition, canonical.as_bytes())
}

/// Encode raw primary-key bytes as lowercase hex for inclusion in `wrapped_key` AAD.
#[must_use]
pub fn encode_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        let hi = char::from_digit(u32::from(b >> 4), 16).unwrap_or('0');
        let lo = char::from_digit(u32::from(b & 0x0f), 16).unwrap_or('0');
        out.push(hi);
        out.push(lo);
    }
    out
}

/// Build the associated data binding a wrapped data key to `(space_id, table, row_pk, epoch)`.
#[must_use]
pub fn data_key_wrap_aad(space_id: &str, table: &str, row_pk: &[u8], epoch: u64) -> Vec<u8> {
    canonical_json(&serde_json::json!([
        "umbel-pg-dk-wrap/1",
        space_id,
        table,
        encode_hex(row_pk),
        epoch,
    ]))
    .into_bytes()
}

/// Wrap `data_key` under `epoch_key` with associated data binding `(space_id, table, row_pk, epoch)`.
///
/// Output format: `[SEAL_VERSION][nonce: 24][ciphertext: 32 + tag: 16]` (73 bytes).
///
/// # Errors
/// [`StoreError::Io`] on RNG failure; [`StoreError::Corrupt`] on cipher error.
pub fn wrap_data_key(
    epoch_key: &EpochKey,
    space_id: &str,
    epoch: u64,
    table: &str,
    row_pk: &[u8],
    data_key: &DataKey,
) -> Result<Vec<u8>, StoreError> {
    let wrap_key = derive_wrap_key(epoch_key, space_id, epoch);
    let aad = data_key_wrap_aad(space_id, table, row_pk, epoch);
    seal_raw(&wrap_key, data_key.as_bytes(), &aad)
}

/// Unwrap a `wrapped_key` blob under `epoch_key`, verifying `(space_id, table, row_pk, epoch)`.
///
/// # Errors
/// [`StoreError::Corrupt`] if the blob is malformed, tampered, or bound to a different space,
/// table, row PK or epoch.
pub fn unwrap_data_key(
    epoch_key: &EpochKey,
    space_id: &str,
    epoch: u64,
    table: &str,
    row_pk: &[u8],
    wrapped: &[u8],
) -> Result<DataKey, StoreError> {
    let wrap_key = derive_wrap_key(epoch_key, space_id, epoch);
    let aad = data_key_wrap_aad(space_id, table, row_pk, epoch);
    let plain = Zeroizing::new(open_raw(&wrap_key, wrapped, &aad)?);
    DataKey::from_slice(&plain)
}

/// Seal `plain` with bucket padding under `data_key` and `aad`.
///
/// # Errors
/// [`StoreError::TooLarge`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
pub fn seal_value(
    data_key: &DataKey,
    aad: &ValueAad<'_>,
    plain: &[u8],
    bucket: PaddingBucket,
) -> Result<Vec<u8>, StoreError> {
    let padded = Zeroizing::new(pad(plain, bucket)?);
    let aad_bytes = aad.to_bytes();
    seal_raw(data_key.as_bytes(), &padded, &aad_bytes)
}

/// Open a sealed value under `data_key` and `aad`, validating bucket padding.
///
/// # Errors
/// [`StoreError::Corrupt`] if decryption, authentication or padding fails.
pub fn open_value(
    data_key: &DataKey,
    aad: &ValueAad<'_>,
    blob: &[u8],
    bucket: PaddingBucket,
) -> Result<Vec<u8>, StoreError> {
    let aad_bytes = aad.to_bytes();
    let padded = Zeroizing::new(open_raw(data_key.as_bytes(), blob, &aad_bytes)?);
    unpad(&padded, bucket)
}

/// Build the associated data binding a row mirror to `(space_id, table, aad_version)`.
#[must_use]
pub fn mirror_aad(space_id: &str, table: &str, aad_version: i16) -> Vec<u8> {
    canonical_json(&serde_json::json!([
        "umbel-pg-mirror/1",
        space_id,
        table,
        aad_version,
    ]))
    .into_bytes()
}

/// Seal a row's canonical JSON mirror under `data_key` (padded to [`PaddingBucket::Content`]).
///
/// Returns `(sealed_blob, canonical_mirror_sha256)`.
///
/// # Errors
/// [`StoreError::Invalid`] if `mirror` fails JSON serialization; [`StoreError::Io`] /
/// [`StoreError::TooLarge`].
pub fn seal_mirror<T: Serialize>(
    data_key: &DataKey,
    space_id: &str,
    table: &str,
    aad_version: i16,
    mirror: &T,
) -> Result<(Vec<u8>, [u8; 32]), StoreError> {
    let value = serde_json::to_value(mirror)
        .map_err(|err| StoreError::invalid(format!("cannot serialize row mirror: {err}")))?;
    let canonical = canonical_json(&value);
    let digest: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();
    let padded = Zeroizing::new(pad(canonical.as_bytes(), PaddingBucket::Content)?);
    let aad = mirror_aad(space_id, table, aad_version);
    let blob = seal_raw(data_key.as_bytes(), &padded, &aad)?;
    Ok((blob, digest))
}

/// Open and deserialize a row's canonical JSON mirror under `data_key`.
///
/// Returns `(mirror, canonical_mirror_sha256)`.
///
/// # Errors
/// [`StoreError::Corrupt`] if decryption, padding or JSON deserialization fails.
pub fn open_mirror<T: DeserializeOwned>(
    data_key: &DataKey,
    space_id: &str,
    table: &str,
    aad_version: i16,
    blob: &[u8],
) -> Result<(T, [u8; 32]), StoreError> {
    let aad = mirror_aad(space_id, table, aad_version);
    let padded = Zeroizing::new(open_raw(data_key.as_bytes(), blob, &aad)?);
    let plain = unpad(&padded, PaddingBucket::Content)?;
    let digest: [u8; 32] = Sha256::digest(&plain).into();
    let mirror = serde_json::from_slice(&plain)
        .map_err(|err| StoreError::Corrupt(format!("corrupt row mirror JSON: {err}")))?;
    Ok((mirror, digest))
}

/// Memory record part for D82 / section 4.9 associated data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemorySealPart {
    /// Record body (`"body"`, version 0).
    Body,
    /// Record version (`"version"`, version `n`).
    Version(u32),
}

/// Memory seal associated-data parameters for D82 (`AAD_VERSION_V1`) or mirror-bound
/// (`AAD_VERSION_V2`) sealing (section 4.9).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryAad<'a> {
    /// Associated-data version (`AAD_VERSION_V1` or `AAD_VERSION_V2`).
    pub aad_version: i16,
    /// Space id.
    pub space_id: &'a str,
    /// Memory record id.
    pub record_id: &'a str,
    /// Record owner principal.
    pub owner: &'a str,
    /// Record part (`Body` or `Version(n)`).
    pub part: MemorySealPart,
    /// SHA-256 of the row's canonical JSON mirror (required for `AAD_VERSION_V2`).
    pub mirror_sha256: Option<&'a [u8; 32]>,
}

/// Build memory associated data for D82 (`AAD_VERSION_V1`) or extended mirror-bound sealing
/// (`AAD_VERSION_V2`, section 4.9).
///
/// # Errors
/// [`StoreError::Corrupt`] if `aad_version` is unknown or `AAD_VERSION_V2` lacks `mirror_sha256`.
pub fn memory_aad(params: &MemoryAad<'_>) -> Result<Vec<u8>, StoreError> {
    let (part_str, version) = match params.part {
        MemorySealPart::Body => ("body", 0u32),
        MemorySealPart::Version(n) => ("version", n),
    };
    match params.aad_version {
        AAD_VERSION_V1 => Ok(serde_json::json!([
            "umbel-memory-seal/1",
            params.space_id,
            params.record_id,
            params.owner,
            part_str,
            version,
        ])
        .to_string()
        .into_bytes()),
        AAD_VERSION_V2 => {
            let digest = params.mirror_sha256.ok_or_else(|| {
                StoreError::Corrupt("memory AAD v2 requires mirror digest".to_owned())
            })?;
            Ok(canonical_json(&serde_json::json!([
                "umbel-memory-seal/2",
                params.space_id,
                params.record_id,
                params.owner,
                part_str,
                version,
                encode_hex(digest),
            ]))
            .into_bytes())
        }
        other => Err(StoreError::Corrupt(format!(
            "unsupported memory aad_version {other}"
        ))),
    }
}

/// Seal a memory payload under `record_key` using `params.aad_version` (v1 unpadded D82
/// compatibility for restored embedded records; v2 padded to 256 bytes and bound to
/// `mirror_sha256`).
///
/// # Errors
/// [`StoreError::Corrupt`] / [`StoreError::TooLarge`] / [`StoreError::Io`].
pub fn seal_memory_part(
    record_key: &DataKey,
    params: &MemoryAad<'_>,
    plain: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let aad = memory_aad(params)?;
    if params.aad_version == AAD_VERSION_V1 {
        seal_raw(record_key.as_bytes(), plain, &aad)
    } else {
        let padded = Zeroizing::new(pad(plain, PaddingBucket::Content)?);
        seal_raw(record_key.as_bytes(), &padded, &aad)
    }
}

/// Open a sealed memory payload under `record_key` using the row's recorded `params.aad_version`.
///
/// # Errors
/// [`StoreError::Corrupt`] if decryption, AAD, version or padding fails.
pub fn open_memory_part(
    record_key: &DataKey,
    params: &MemoryAad<'_>,
    blob: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let aad = memory_aad(params)?;
    if params.aad_version == AAD_VERSION_V1 {
        open_raw(record_key.as_bytes(), blob, &aad)
    } else {
        let padded = Zeroizing::new(open_raw(record_key.as_bytes(), blob, &aad)?);
        unpad(&padded, PaddingBucket::Content)
    }
}

/// Compute an HMAC-SHA256 attestation MAC over `canonical_bytes` under the keyring's `attest` key
/// (sections 2.3, 2.4, 4.11).
#[must_use]
pub fn attest_mac(attest_key: &[u8; KEY_BYTES], canonical_bytes: &[u8]) -> Vec<u8> {
    let mut mac = match HmacSha256::new_from_slice(attest_key) {
        Ok(m) => m,
        Err(_) => unreachable!("HMAC-SHA256 accepts 32-byte keys"),
    };
    mac.update(canonical_bytes);
    mac.finalize().into_bytes().to_vec()
}

/// Constant-time verification of an HMAC-SHA256 attestation MAC (sections 2.3, 2.4, 4.11).
///
/// # Errors
/// [`StoreError::Corrupt`] if the MAC does not verify.
pub fn verify_attest_mac(
    attest_key: &[u8; KEY_BYTES],
    canonical_bytes: &[u8],
    expected_mac: &[u8],
) -> Result<(), StoreError> {
    let mut mac = match HmacSha256::new_from_slice(attest_key) {
        Ok(m) => m,
        Err(_) => unreachable!("HMAC-SHA256 accepts 32-byte keys"),
    };
    mac.update(canonical_bytes);
    mac.verify_slice(expected_mac)
        .map_err(|_| StoreError::Corrupt("attestation MAC verification failed".to_owned()))
}

/// Encrypt raw bytes with XChaCha20-Poly1305: `[SEAL_VERSION][nonce: 24][ciphertext + tag: 16]`.
pub(crate) fn seal_raw(
    key: &[u8; KEY_BYTES],
    plain: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let mut nonce = [0u8; NONCE_BYTES];
    fill_random(&mut nonce)?;
    let cipher = XChaCha20Poly1305::new_from_slice(key)
        .map_err(|_| StoreError::Corrupt("invalid cipher key length".to_owned()))?;
    let ciphertext = cipher
        .encrypt(&XNonce::from(nonce), Payload { msg: plain, aad })
        .map_err(|_| StoreError::TooLarge("value is too large to seal".to_owned()))?;
    let mut blob = Vec::with_capacity(1 + NONCE_BYTES + ciphertext.len());
    blob.push(SEAL_VERSION);
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&ciphertext);
    Ok(blob)
}

/// Decrypt an XChaCha20-Poly1305 blob produced by [`seal_raw`].
pub(crate) fn open_raw(
    key: &[u8; KEY_BYTES],
    blob: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, StoreError> {
    let Some((&version, rest)) = blob.split_first() else {
        return Err(StoreError::Corrupt("empty sealed blob".to_owned()));
    };
    if version != SEAL_VERSION || rest.len() < NONCE_BYTES + TAG_BYTES {
        return Err(StoreError::Corrupt(format!(
            "invalid sealed blob header (version {version:#x}, len {})",
            blob.len()
        )));
    }
    let (nonce_bytes, ciphertext) = rest.split_at(NONCE_BYTES);
    let nonce = <&XNonce>::try_from(nonce_bytes)
        .map_err(|_| StoreError::Corrupt("invalid seal nonce length".to_owned()))?;
    let cipher = XChaCha20Poly1305::new_from_slice(key)
        .map_err(|_| StoreError::Corrupt("invalid cipher key length".to_owned()))?;
    cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| StoreError::Corrupt("sealed blob authentication failed".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn padding_buckets_enforce_64_and_256_byte_alignment() {
        for (len, bucket, expected) in [
            (0, PaddingBucket::Identifier, 64),
            (60, PaddingBucket::Identifier, 64),
            (61, PaddingBucket::Identifier, 128),
            (0, PaddingBucket::Content, 256),
            (252, PaddingBucket::Content, 256),
            (253, PaddingBucket::Content, 512),
        ] {
            let input = vec![0xab; len];
            let padded = pad(&input, bucket).expect("pad");
            assert_eq!(padded.len(), expected);
            assert_eq!(unpad(&padded, bucket).expect("unpad"), input);
        }
    }

    #[test]
    fn unpad_rejects_bad_alignment_and_non_zero_padding() {
        let mut padded = pad(b"hello", PaddingBucket::Identifier).expect("pad");
        padded[63] = 1;
        assert!(matches!(
            unpad(&padded, PaddingBucket::Identifier),
            Err(StoreError::Corrupt(_))
        ));
        assert!(matches!(
            unpad(&[0u8; 63], PaddingBucket::Identifier),
            Err(StoreError::Corrupt(_))
        ));
        assert!(matches!(
            unpad(&[], PaddingBucket::Content),
            Err(StoreError::Corrupt(_))
        ));
    }

    #[test]
    fn lookup_values_are_domain_epoch_space_and_partition_separated() {
        let e1 = EpochKey::from_bytes([0x11; 32]);
        let e2 = EpochKey::from_bytes([0x22; 32]);
        let lk_a_1 = derive_space_lookup_key(&e1, "alpha", 1);
        let lk_a_2 = derive_space_lookup_key(&e2, "alpha", 2);
        let lk_b_1 = derive_space_lookup_key(&e1, "beta", 1);

        let d1 = lookup_value(&lk_a_1, LookupDomain::DocId, b"shared");
        let t1 = lookup_value(&lk_a_1, LookupDomain::AccessToken, b"shared");
        let d2 = lookup_value(&lk_a_2, LookupDomain::DocId, b"shared");
        let db = lookup_value(&lk_b_1, LookupDomain::DocId, b"shared");

        assert_eq!(d1.len(), 32);
        assert_ne!(d1, t1, "domain separation");
        assert_ne!(d1, d2, "epoch separation");
        assert_ne!(d1, db, "space separation");

        let p1 = derive_partition_lookup_key(&lk_a_1, &["principal:human:ada".to_owned()]);
        let p2 = derive_partition_lookup_key(&lk_a_1, &["principal:human:bo".to_owned()]);
        assert_ne!(
            partition_lookup_value(&p1, LookupDomain::MemoryTerm, b"secret"),
            partition_lookup_value(&p2, LookupDomain::MemoryTerm, b"secret"),
            "partition separation"
        );
    }

    #[test]
    fn attest_mac_roundtrips_and_rejects_tamper() {
        let key = [0x55; 32];
        let payload = br#"{"outcome":"passed","version":1}"#;
        let mac = attest_mac(&key, payload);
        assert!(verify_attest_mac(&key, payload, &mac).is_ok());
        let mut bad = mac.clone();
        bad[0] ^= 0x01;
        assert!(matches!(
            verify_attest_mac(&key, payload, &bad),
            Err(StoreError::Corrupt(_))
        ));
    }
}
