//! Core keyring constants, value types, extended-key header encoding, and cluster-separation
//! verification (split out of `keyring/mod.rs`).

use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use umbel_store::StoreError;

use crate::connect::PgPool;
use crate::keyservice::KeyHandle;
use crate::seal::KEY_BYTES;

/// Standard long-lived keyring entry name for the schema naming key (section 4.3, 4.7).
pub const NAMING_KEY: &str = "naming";
/// Standard long-lived keyring entry name for the attestation MAC key (sections 2.3, 2.4, 4.7).
pub const ATTEST_KEY: &str = "attest";
/// Standard long-lived keyring entry name for the shared state lookup key (sections 4.7, 5.3).
pub const STATE_LOOKUP_KEY: &str = "state_lookup";
/// Previous shared state lookup key retained during root rotation until older rows expire (5.3).
pub const STATE_LOOKUP_PREV_KEY: &str = "state_lookup_prev";
/// Canonical list of Umbel host symmetric key names stored under `host:<name>` (section 5.5).
pub const HOST_KEY_NAMES: [&str; 6] = [
    "approval",
    "confirmation",
    "limits",
    "cursor",
    "person",
    "relay",
];

/// Maximum supported length in bytes of an extended long-lived host key (section 6.4).
pub const MAX_EXTENDED_LONG_LIVED_BYTES: usize = 65_536;
/// Maximum number of 32-byte continuation chunks (`:p1`..=`:p2047`) for an extended host key.
pub(crate) const MAX_EXTENDED_CHUNKS: usize =
    (MAX_EXTENDED_LONG_LIVED_BYTES - KEY_BYTES).div_ceil(KEY_BYTES);

/// Whether `candidate` is a canonical extended-key continuation chunk name `{base}:p<n>`
/// (`1 <= n <= MAX_EXTENDED_CHUNKS`, decimal digits with no leading zero). Independent sibling
/// keys such as `account:primary` return `false`.
pub(crate) fn is_extended_chunk_name(base: &str, candidate: &str) -> bool {
    let Some(rest) = candidate
        .strip_prefix(base)
        .and_then(|s| s.strip_prefix(":p"))
    else {
        return false;
    };
    if rest.is_empty() || rest.starts_with('0') || !rest.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    rest.parse::<usize>()
        .is_ok_and(|n| (1..=MAX_EXTENDED_CHUNKS).contains(&n))
}

/// Format a host-key name in the keyring (section 5.5).
#[must_use]
pub fn host_key_name(name: &str) -> String {
    format!("host:{name}")
}

/// Encode the 32-byte `LEN1` length + SHA-256 prefix header for an extended (> 32-byte) key.
pub(crate) fn encode_extended_len_header(bytes: &[u8]) -> [u8; KEY_BYTES] {
    let full_digest = Sha256::digest(bytes);
    let mut len_block = [0u8; KEY_BYTES];
    len_block[..4].copy_from_slice(b"LEN1");
    len_block[4..12].copy_from_slice(&(bytes.len() as u64).to_be_bytes());
    len_block[12..32].copy_from_slice(&full_digest[..20]);
    len_block
}

/// Parse and validate a 32-byte `LEN1` length header, returning `(total_len, sha256_prefix_20)`.
pub(crate) fn decode_extended_len_header(
    base: &str,
    len_block: &[u8; KEY_BYTES],
) -> Result<(usize, [u8; 20]), StoreError> {
    if &len_block[..4] != b"LEN1" {
        return Err(StoreError::Corrupt(format!(
            "malformed extended host key length header for `{base}`"
        )));
    }
    let mut len_bytes = [0u8; 8];
    len_bytes.copy_from_slice(&len_block[4..12]);
    let total_len = usize::try_from(u64::from_be_bytes(len_bytes)).map_err(|_| {
        StoreError::Corrupt(format!("overflow in extended host key length for `{base}`"))
    })?;
    if !(KEY_BYTES + 1..=MAX_EXTENDED_LONG_LIVED_BYTES).contains(&total_len) {
        return Err(StoreError::Corrupt(format!(
            "out-of-range extended host key length {total_len} for `{base}`"
        )));
    }
    let mut tag = [0u8; 20];
    tag.copy_from_slice(&len_block[12..32]);
    Ok((total_len, tag))
}

/// Verify the 20-byte SHA-256 prefix stored in a `LEN1` header against the assembled key bytes.
pub(crate) fn verify_extended_digest(
    base: &str,
    full: &[u8],
    expected_tag: &[u8; 20],
) -> Result<(), StoreError> {
    let actual_digest = Sha256::digest(full);
    if actual_digest[..20] != *expected_tag {
        return Err(StoreError::Corrupt(format!(
            "extended host key `{base}` failed length-header digest check"
        )));
    }
    Ok(())
}

/// Planned logical rotation of one `host:*` key (either 32-byte or extended `> 32`-byte with
/// `:len` header and `:p1..:pK` continuation chunks).
pub(crate) struct LogicalHostKeyPlan {
    /// Logical key name in the keyring (e.g. `host:approval`).
    pub(crate) logical_name: String,
    /// Raw 32-byte slot updates (`base`, plus `base:len` and `base:p1..:pK` when extended).
    pub(crate) raw_updates: Vec<(String, zeroize::Zeroizing<[u8; KEY_BYTES]>)>,
}

/// Split a `host:*` raw entry name into `(logical_base, is_len_or_chunk)`.
fn split_host_entry_name(name: &str) -> Result<(&str, Option<HostPart>), StoreError> {
    if let Some(base) = name.strip_suffix(":len") {
        if base.is_empty() || base == "host:" {
            return Err(StoreError::Corrupt(format!(
                "malformed extended host key length entry `{name}`"
            )));
        }
        return Ok((base, Some(HostPart::Len)));
    }
    if let Some((base, suffix)) = name.rsplit_once(":p")
        && !base.is_empty()
        && base.starts_with("host:")
        && !suffix.is_empty()
        && suffix.bytes().all(|b| b.is_ascii_digit())
    {
        if is_extended_chunk_name(base, name) {
            let idx = suffix.parse::<usize>().map_err(|_| {
                StoreError::Corrupt(format!("invalid extended host key chunk index `{name}`"))
            })?;
            return Ok((base, Some(HostPart::Chunk(idx))));
        }
        return Err(StoreError::Corrupt(format!(
            "malformed extended host key chunk name `{name}`"
        )));
    }
    Ok((name, None))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostPart {
    Len,
    Chunk(usize),
}

/// Validate and assemble all logical `host:*` keys from raw 32-byte keyring entries, returning
/// `logical_name -> (logical_byte_len, "sha256:<hex>")` without exposing raw key material.
pub(crate) fn inspect_logical_host_keys_map(
    raw_entries: &std::collections::BTreeMap<String, zeroize::Zeroizing<[u8; KEY_BYTES]>>,
) -> Result<std::collections::BTreeMap<String, (usize, String)>, StoreError> {
    let grouped = validate_and_group_host_entries(raw_entries)?;
    let mut out = std::collections::BTreeMap::new();
    for (base, bytes) in grouped {
        let digest = Sha256::digest(&*bytes);
        out.insert(
            base,
            (
                bytes.len(),
                format!("sha256:{}", crate::seal::encode_hex(&digest)),
            ),
        );
    }
    Ok(out)
}

/// Validate every existing logical `host:*` key (including `:len` headers, chunk counts, absence
/// of orphans, and SHA-256 digests) and build atomic raw-slot replacement plans preserving each
/// logical key's exact length.
pub(crate) fn plan_logical_host_key_rotations(
    raw_entries: &std::collections::BTreeMap<String, zeroize::Zeroizing<[u8; KEY_BYTES]>>,
    replacements: Option<&std::collections::BTreeMap<String, zeroize::Zeroizing<Vec<u8>>>>,
) -> Result<Vec<LogicalHostKeyPlan>, StoreError> {
    plan_logical_host_key_rotations_with_recovery(raw_entries, replacements, false)
}

/// Variant of [`plan_logical_host_key_rotations`] used by `FilesKeyring` when recovering from an
/// interrupted rotation (`pending_host_rotation == true`): still strictly validates `:len` header
/// magic/length, exact chunk count, and rejects orphans, while tolerating a cross-chunk digest
/// mismatch caused by a crash mid-extended-key-replacement so recovery can cleanly overwrite all
/// slots with a fresh consistent generation.
pub(crate) fn plan_logical_host_key_rotations_with_recovery(
    raw_entries: &std::collections::BTreeMap<String, zeroize::Zeroizing<[u8; KEY_BYTES]>>,
    replacements: Option<&std::collections::BTreeMap<String, zeroize::Zeroizing<Vec<u8>>>>,
    allow_mixed_recovery: bool,
) -> Result<Vec<LogicalHostKeyPlan>, StoreError> {
    let grouped = validate_and_group_host_entries_inner(raw_entries, allow_mixed_recovery)?;
    if let Some(map) = replacements
        && (map.len() != grouped.len() || !grouped.keys().all(|k| map.contains_key(k)))
    {
        return Err(StoreError::Conflict {
            current: Some(
                "logical host:* key inventory changed concurrently during rotation; retry store-rekey hostKeys=true"
                    .to_owned(),
            ),
        });
    }
    let mut plans = Vec::with_capacity(grouped.len());
    for (base, existing_bytes) in grouped {
        let logical_len = existing_bytes.len();
        let fresh = match replacements {
            Some(map) => {
                let supplied = map.get(&base).ok_or_else(|| {
                    StoreError::Invalid(format!("missing replacement key material for `{base}`"))
                })?;
                if supplied.len() != logical_len {
                    return Err(StoreError::Invalid(format!(
                        "replacement key length mismatch for `{base}` (expected {logical_len} bytes, got {})",
                        supplied.len()
                    )));
                }
                supplied.clone()
            }
            None => {
                let mut buf = zeroize::Zeroizing::new(vec![0u8; logical_len]);
                crate::seal::fill_random(&mut buf)?;
                buf
            }
        };
        let mut raw_updates = Vec::new();
        let mut first = zeroize::Zeroizing::new([0u8; KEY_BYTES]);
        first.copy_from_slice(&fresh[..KEY_BYTES]);
        raw_updates.push((base.clone(), first));
        if logical_len > KEY_BYTES {
            let len_header = zeroize::Zeroizing::new(encode_extended_len_header(&fresh));
            raw_updates.push((format!("{base}:len"), len_header));
            let chunks = (logical_len - KEY_BYTES).div_ceil(KEY_BYTES);
            for idx in 1..=chunks {
                let start = idx * KEY_BYTES;
                let end = (start + KEY_BYTES).min(logical_len);
                let mut block = zeroize::Zeroizing::new([0u8; KEY_BYTES]);
                block[..(end - start)].copy_from_slice(&fresh[start..end]);
                raw_updates.push((format!("{base}:p{idx}"), block));
            }
        }
        plans.push(LogicalHostKeyPlan {
            logical_name: base,
            raw_updates,
        });
    }
    Ok(plans)
}

fn validate_and_group_host_entries(
    raw_entries: &std::collections::BTreeMap<String, zeroize::Zeroizing<[u8; KEY_BYTES]>>,
) -> Result<std::collections::BTreeMap<String, zeroize::Zeroizing<Vec<u8>>>, StoreError> {
    validate_and_group_host_entries_inner(raw_entries, false)
}

fn validate_and_group_host_entries_inner(
    raw_entries: &std::collections::BTreeMap<String, zeroize::Zeroizing<[u8; KEY_BYTES]>>,
    allow_mixed_recovery: bool,
) -> Result<std::collections::BTreeMap<String, zeroize::Zeroizing<Vec<u8>>>, StoreError> {
    let mut bases: std::collections::BTreeSet<&str> = std::collections::BTreeSet::new();
    let mut lens: std::collections::BTreeMap<&str, &[u8; KEY_BYTES]> =
        std::collections::BTreeMap::new();
    let mut chunks: std::collections::BTreeMap<
        &str,
        std::collections::BTreeMap<usize, &[u8; KEY_BYTES]>,
    > = std::collections::BTreeMap::new();

    for (name, bytes) in raw_entries {
        match split_host_entry_name(name)? {
            (base, None) => {
                bases.insert(base);
            }
            (base, Some(HostPart::Len)) => {
                lens.insert(base, &**bytes);
            }
            (base, Some(HostPart::Chunk(idx))) => {
                chunks.entry(base).or_default().insert(idx, &**bytes);
            }
        }
    }
    for base in lens.keys() {
        if !bases.contains(base) {
            return Err(StoreError::Corrupt(format!(
                "orphaned extended host key header `{base}:len` exists without base key `{base}`"
            )));
        }
    }
    for (base, part_map) in &chunks {
        if !bases.contains(base) {
            let first_idx = part_map.keys().next().copied().unwrap_or(1);
            return Err(StoreError::Corrupt(format!(
                "orphaned extended host key chunk `{base}:p{first_idx}` exists without base key `{base}`"
            )));
        }
    }

    let mut assembled = std::collections::BTreeMap::new();
    for base in bases {
        let first = &raw_entries[base];
        if let Some(len_block) = lens.get(base) {
            let (total_len, tag) = decode_extended_len_header(base, len_block)?;
            let expected_chunks = (total_len - KEY_BYTES).div_ceil(KEY_BYTES);
            let part_map = chunks.get(base).ok_or_else(|| {
                StoreError::Corrupt(format!("missing extended host key chunk `{base}:p1`"))
            })?;
            if part_map.len() != expected_chunks {
                return Err(StoreError::Corrupt(format!(
                    "extended host key `{base}` chunk count mismatch (expected {expected_chunks}, found {})",
                    part_map.len()
                )));
            }
            let mut full = zeroize::Zeroizing::new(Vec::with_capacity(total_len));
            full.extend_from_slice(&**first);
            for idx in 1..=expected_chunks {
                let chunk = part_map.get(&idx).ok_or_else(|| {
                    StoreError::Corrupt(format!("missing extended host key chunk `{base}:p{idx}`"))
                })?;
                let take = (total_len - full.len()).min(KEY_BYTES);
                full.extend_from_slice(&chunk[..take]);
            }
            if !allow_mixed_recovery {
                verify_extended_digest(base, &full, &tag)?;
            }
            assembled.insert(base.to_owned(), full);
        } else {
            if let Some(part_map) = chunks.get(base) {
                let first_idx = part_map.keys().next().copied().unwrap_or(1);
                return Err(StoreError::Corrupt(format!(
                    "extended host key `{base}` is missing `{base}:len` while continuation chunk `{base}:p{first_idx}` exists"
                )));
            }
            assembled.insert(base.to_owned(), zeroize::Zeroizing::new(first.to_vec()));
        }
    }
    Ok(assembled)
}

/// Kind of keyring storage (`postgres` or `files`, section 2.1 and 4.7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyringKind {
    /// Separate PostgreSQL cluster storing only keys wrapped by a [`crate::KeyService`].
    Postgres,
    /// Local files under `state/keys/keyring/` (`instances = "single"` only).
    Files,
}

/// Lifecycle state of an epoch entry in the keyring (section 4.7).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EpochState {
    /// Step 1: epoch key written and wrapped; not yet active on `head`.
    Created,
    /// Step 2: active on `head.current_epoch`.
    Current,
    /// Step 4: zero rows remain; kept through `recovery_days` before destruction.
    Retired,
}

impl EpochState {
    /// Wire value stored in PostgreSQL and files metadata.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Current => "current",
            Self::Retired => "retired",
        }
    }

    /// Parse from wire value.
    ///
    /// # Errors
    /// [`StoreError::Corrupt`] on unrecognized state string.
    pub fn parse(s: &str) -> Result<Self, StoreError> {
        match s {
            "created" => Ok(Self::Created),
            "current" => Ok(Self::Current),
            "retired" => Ok(Self::Retired),
            other => Err(StoreError::Corrupt(format!(
                "unknown epoch state `{other}`"
            ))),
        }
    }
}

/// Metadata of one epoch stored in the keyring (never holds key bytes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpochEntryMeta {
    /// Epoch number (>= 1).
    pub epoch: u64,
    /// Period id whose period key wraps this epoch key (0 for `files` keyring).
    pub period_id: u64,
    /// Current lifecycle state.
    pub state: EpochState,
    /// Creation time in Unix epoch milliseconds.
    pub created_at: i64,
    /// Switch time in Unix epoch milliseconds, once `Current`.
    pub switched_at: Option<i64>,
    /// Retirement time in Unix epoch milliseconds, once `Retired`.
    pub retired_at: Option<i64>,
}

/// Summary of the keyring's root key and backup verification state (section 4.7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootKeyInfo {
    /// Active root key handle in the key service (`None` for `files` keyring).
    pub handle: Option<KeyHandle>,
    /// When the current root key was created (for the 400-day `keyring.root_age` warning).
    pub created_at_ms: i64,
    /// Monotonic keyring generation counter.
    pub generation: u64,
    /// Last verified backup timestamp (`store-keyring-verify` / `keyring.backup`).
    pub last_verified_at_ms: Option<i64>,
    /// True when a `files` host-key rotation was interrupted before completion.
    pub pending_host_rotation: bool,
}

/// Honest erasure-horizon statement for a space (section 4.7, D138, D149).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErasureHorizon {
    /// Keyring kind (`postgres` or `files`).
    pub keyring_kind: KeyringKind,
    /// Epoch rotation interval in hours (`1..=168`).
    pub rotate_hours: u64,
    /// Recovery window in days (`1..=90`, default 30).
    pub recovery_days: u64,
    /// Key-service deletion delay in days (`Some` for `postgres`, `None` for `files`).
    pub key_service_delay_days: Option<u64>,
    /// True for `files` keyrings, whose file-level copies Umbel cannot bound.
    pub unbounded_file_copies: bool,
}

impl fmt::Display for ErasureHorizon {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (self.keyring_kind, self.key_service_delay_days) {
            (KeyringKind::Postgres, Some(delay)) => write!(
                f,
                "up to {}h (one epoch) + {}d recovery window + {}d key-service deletion delay \
                 (excluding plaintext archives, the local index cache, and external copies)",
                self.rotate_hours, self.recovery_days, delay
            ),
            _ => write!(
                f,
                "up to {}h (one epoch) + {}d recovery window + life of any file-level copy of \
                 state/keys/ (unbounded by Umbel; excluding plaintext archives, the local index \
                 cache, and external copies)",
                self.rotate_hours, self.recovery_days
            ),
        }
    }
}

/// Result of verifying that a content PostgreSQL cluster and a keyring PostgreSQL cluster have
/// distinct `pg_control_system()` system identifiers (section 4.7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyringSeparationReport {
    /// `system_identifier` of the content database cluster.
    pub content_system_id: String,
    /// `system_identifier` of the keyring database cluster.
    pub keyring_system_id: String,
}

/// Verify under the **runtime role** that the content cluster and keyring cluster have distinct
/// `pg_control_system().system_identifier` values (section 4.7, I7).
///
/// Fails closed if either cluster cannot read `pg_control_system()` (naming the `GRANT EXECUTE`
/// needed to restore it) or if the two clusters report equal identifiers.
///
/// # Errors
/// [`StoreError::Invalid`] if identifiers match or `pg_control_system()` is unreadable;
/// [`StoreError::Unavailable`] / [`StoreError::Busy`] on connection error.
pub fn check_keyring_separation(
    content_pool: &PgPool,
    keyring_pool: &PgPool,
) -> Result<KeyringSeparationReport, StoreError> {
    let content_info = content_pool
        .probe_server_info()
        .map_err(|err| annotate_control_system_err("content", content_pool.config().user(), err))?;
    let keyring_info = keyring_pool
        .probe_server_info()
        .map_err(|err| annotate_control_system_err("keyring", keyring_pool.config().user(), err))?;
    if content_info.system_identifier.trim().is_empty()
        || keyring_info.system_identifier.trim().is_empty()
    {
        return Err(StoreError::invalid(
            "pg_control_system() returned an empty system_identifier; \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO <runtime_role>`",
        ));
    }
    if content_info.system_identifier == keyring_info.system_identifier {
        return Err(StoreError::invalid(format!(
            "keyring cluster and content cluster share system_identifier `{}`: \
             the keyring must live on a separate PostgreSQL cluster (section 4.7)",
            content_info.system_identifier
        )));
    }
    Ok(KeyringSeparationReport {
        content_system_id: content_info.system_identifier,
        keyring_system_id: keyring_info.system_identifier,
    })
}

fn annotate_control_system_err(which: &str, role: &str, err: StoreError) -> StoreError {
    match err {
        StoreError::Invalid(msg) => StoreError::Invalid(format!(
            "{which} cluster cannot read pg_control_system() under runtime role `{role}` ({msg}); \
             restore `GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO \"{role}\"`"
        )),
        other => other,
    }
}

/// Period selection policy executed atomically under the backend's period lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PeriodAllocation {
    /// Use this exact period id (must be absent or `active`).
    Exact(u64),
    /// Use `scheduled` (in `0 .. FORCED_PERIOD_BASE`) when absent or currently `active` with
    /// `created_at >= window_start_ms`. Otherwise (already destroying/destroyed, or a pre-upgrade
    /// legacy forced period created before `window_start_ms`) fall back to a fresh forced period
    /// (`>= FORCED_PERIOD_BASE`) so an earlier key's lifetime is never extended.
    ActiveOrNext {
        /// Scheduled period bucket computed from wall clock and `rotate_hours`.
        scheduled: u64,
        /// Start timestamp (Unix epoch ms) of the `scheduled` bucket (`scheduled * interval_ms`).
        window_start_ms: i64,
    },
    /// Allocate a brand-new period strictly above every existing period (`max_period_id + 1`)
    /// under the backend's period lock (`store-rekey --now`).
    FreshNext,
}

/// Snapshot of the single `umbel_keyring.state_binding` row (schema v2) carried across keyring
/// backup verification and conditional `last_verified_at` commits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StateBindingSnapshot {
    /// Bound `@state` PostgreSQL cluster `system_identifier`.
    pub state_system_identifier: String,
    /// Bound `@state` database name.
    pub state_database: String,
    /// Canonical `@state` endpoint identity.
    pub state_endpoint: String,
    /// Bound `@state` timeline ID (`>= 1`).
    pub state_timeline_id: i32,
    /// Monotonic writer fence sequence (`>= 1`).
    pub fence_seq: i64,
    /// Opaque writer fence nonce (never printed in logs/errors).
    pub fence_nonce: String,
    /// Binding timestamp in Unix epoch milliseconds.
    pub bound_at: i64,
}
