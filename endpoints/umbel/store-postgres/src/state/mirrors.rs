//! Canonical JSON row mirrors for all 13 epoch-bearing `@state` tables (phase 6 specification,
//! sections 4.6 and 5.3).
//!
//! Every plain column (sequence numbers, trace ids, timestamps, status, lookup digests, access
//! token lookup arrays) is mirrored inside the row's authenticated `sealed_mirror` blob and
//! compared against the database columns on every read, so widening access, altering expiry or
//! status, moving rows between tables, or swapping data keys fails closed with `Corrupt`.

use serde::{Deserialize, Serialize};
use umbel_store::StoreError;

use crate::seal::encode_hex;

fn hex_opt(bytes: Option<&[u8]>) -> Option<String> {
    bytes.map(encode_hex)
}

fn hex_vec(items: &[Vec<u8>]) -> Vec<String> {
    items.iter().map(|b| encode_hex(b)).collect()
}

fn check_eq<T: PartialEq + std::fmt::Debug>(
    table: &str,
    col: &str,
    expected: &T,
    actual: &T,
) -> Result<(), StoreError> {
    if expected != actual {
        return Err(StoreError::Corrupt(format!(
            "state row mirror mismatch on {table}.{col}"
        )));
    }
    Ok(())
}

/// Mirror for `<state>.event_heads`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventHeadMirror {
    /// Plaintext space id.
    pub space: String,
    /// Hex-encoded `space_lookup`.
    pub space_lookup: String,
    /// Last event sequence number in this space.
    pub last_event_seq: u64,
    /// Last projected journal sequence number in this space.
    pub last_journal_seq: u64,
    /// Last update timestamp (epoch ms).
    pub updated_at: i64,
}

impl EventHeadMirror {
    /// Verify against plain columns.
    pub fn verify(
        &self,
        space_lookup: &[u8],
        last_event_seq: u64,
        last_journal_seq: u64,
        updated_at: i64,
    ) -> Result<(), StoreError> {
        check_eq(
            "event_heads",
            "space_lookup",
            &self.space_lookup,
            &encode_hex(space_lookup),
        )?;
        check_eq(
            "event_heads",
            "last_event_seq",
            &self.last_event_seq,
            &last_event_seq,
        )?;
        check_eq(
            "event_heads",
            "last_journal_seq",
            &self.last_journal_seq,
            &last_journal_seq,
        )?;
        check_eq("event_heads", "updated_at", &self.updated_at, &updated_at)
    }
}

/// Mirror for `<state>.journal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalMirror {
    /// Monotonic journal sequence number.
    pub seq: u64,
    /// Optional trace id.
    pub trace_id: Option<String>,
    /// Entry timestamp (epoch ms).
    pub at_ms: i64,
    /// Optional plaintext space id (kept exclusively inside the sealed mirror; section 5.3).
    pub space: Option<String>,
}

impl JournalMirror {
    /// Verify against plain columns.
    pub fn verify(&self, seq: u64, trace_id: Option<&str>, at_ms: i64) -> Result<(), StoreError> {
        check_eq("journal", "seq", &self.seq, &seq)?;
        check_eq("journal", "trace_id", &self.trace_id.as_deref(), &trace_id)?;
        check_eq("journal", "at_ms", &self.at_ms, &at_ms)
    }
}

/// Mirror for `<state>.events`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventMirror {
    /// Plaintext space id.
    pub space: String,
    /// Hex-encoded `space_lookup`.
    pub space_lookup: String,
    /// Event sequence number within `space`.
    pub seq: u64,
    /// Journal sequence number this event projects.
    pub journal_seq: u64,
    /// Optional trace id.
    pub trace_id: Option<String>,
    /// Event timestamp (epoch ms).
    pub at_ms: i64,
    /// Plaintext access tokens (`None` for version-0 open events).
    pub access_tokens: Option<Vec<String>>,
    /// Hex-encoded `access` lookup array stored in PostgreSQL.
    pub access_lookups: Vec<String>,
}

impl EventMirror {
    /// Verify against plain columns.
    pub fn verify(
        &self,
        space_lookup: &[u8],
        seq: u64,
        journal_seq: u64,
        trace_id: Option<&str>,
        at_ms: i64,
        access: &[Vec<u8>],
    ) -> Result<(), StoreError> {
        check_eq(
            "events",
            "space_lookup",
            &self.space_lookup,
            &encode_hex(space_lookup),
        )?;
        check_eq("events", "seq", &self.seq, &seq)?;
        check_eq("events", "journal_seq", &self.journal_seq, &journal_seq)?;
        check_eq("events", "trace_id", &self.trace_id.as_deref(), &trace_id)?;
        check_eq("events", "at_ms", &self.at_ms, &at_ms)?;
        check_eq("events", "access", &self.access_lookups, &hex_vec(access))
    }
}

/// Mirror for `<state>.cursors`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorMirror {
    /// Plaintext space id.
    pub space: String,
    /// Plaintext 64-hex cursor key.
    pub key: String,
    /// Hex-encoded `space_lookup`.
    pub space_lookup: String,
    /// Hex-encoded `key_lookup`.
    pub key_lookup: String,
    /// Last update timestamp (epoch ms).
    pub updated_at: i64,
}

impl CursorMirror {
    /// Verify against plain columns.
    pub fn verify(
        &self,
        space_lookup: &[u8],
        key_lookup: &[u8],
        updated_at: i64,
    ) -> Result<(), StoreError> {
        check_eq(
            "cursors",
            "space_lookup",
            &self.space_lookup,
            &encode_hex(space_lookup),
        )?;
        check_eq(
            "cursors",
            "key_lookup",
            &self.key_lookup,
            &encode_hex(key_lookup),
        )?;
        check_eq("cursors", "updated_at", &self.updated_at, &updated_at)
    }
}

/// Mirror for `<state>.nonces`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NonceMirror {
    /// Hex-encoded `key_lookup`.
    pub key_lookup: String,
    /// Spend timestamp (epoch ms).
    pub at_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
}

impl NonceMirror {
    /// Verify against plain columns.
    pub fn verify(&self, key_lookup: &[u8], at_ms: i64, expires_ms: i64) -> Result<(), StoreError> {
        check_eq(
            "nonces",
            "key_lookup",
            &self.key_lookup,
            &encode_hex(key_lookup),
        )?;
        check_eq("nonces", "at_ms", &self.at_ms, &at_ms)?;
        check_eq("nonces", "expires_ms", &self.expires_ms, &expires_ms)
    }
}

/// Mirror for `<state>.limit_hits`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitHitMirror {
    /// Row primary key (`limit_hits.id`), preventing cross-row sample substitution.
    pub id: i64,
    /// Hex-encoded `key_lookup`.
    pub key_lookup: String,
    /// Hit timestamp (epoch ms).
    pub at_ms: i64,
    /// Window expiry timestamp (epoch ms).
    pub expires_ms: i64,
}

impl LimitHitMirror {
    /// Verify against plain columns.
    pub fn verify(
        &self,
        id: i64,
        key_lookup: &[u8],
        at_ms: i64,
        expires_ms: i64,
    ) -> Result<(), StoreError> {
        check_eq("limit_hits", "id", &self.id, &id)?;
        check_eq(
            "limit_hits",
            "key_lookup",
            &self.key_lookup,
            &encode_hex(key_lookup),
        )?;
        check_eq("limit_hits", "at_ms", &self.at_ms, &at_ms)?;
        check_eq("limit_hits", "expires_ms", &self.expires_ms, &expires_ms)
    }
}

/// Mirror for `<state>.limit_bytes` (`amount` lives exclusively inside this sealed mirror, never
/// as a plaintext SQL column).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitByteMirror {
    /// Row primary key (`limit_bytes.id`), preventing cross-row sample substitution.
    pub id: i64,
    /// Hex-encoded `key_lookup`.
    pub key_lookup: String,
    /// Byte sample timestamp (epoch ms).
    pub at_ms: i64,
    /// Recorded byte count (sealed).
    pub amount: i64,
    /// Window expiry timestamp (epoch ms).
    pub expires_ms: i64,
}

impl LimitByteMirror {
    /// Verify against plain columns and the non-negative amount invariant.
    pub fn verify(
        &self,
        id: i64,
        key_lookup: &[u8],
        at_ms: i64,
        expires_ms: i64,
    ) -> Result<(), StoreError> {
        check_eq("limit_bytes", "id", &self.id, &id)?;
        check_eq(
            "limit_bytes",
            "key_lookup",
            &self.key_lookup,
            &encode_hex(key_lookup),
        )?;
        check_eq("limit_bytes", "at_ms", &self.at_ms, &at_ms)?;
        check_eq("limit_bytes", "expires_ms", &self.expires_ms, &expires_ms)?;
        if self.amount < 0 {
            return Err(StoreError::Corrupt(format!(
                "limit_bytes negative sealed amount {}",
                self.amount
            )));
        }
        Ok(())
    }
}

/// Mirror for `<state>.person_decisions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonDecisionMirror {
    /// Plaintext decision id.
    pub id: String,
    /// Hex-encoded `id_lookup`.
    pub id_lookup: String,
    /// Hex-encoded `call_lookup`.
    pub call_lookup: String,
    /// Hex-encoded `subject_lookup`.
    pub subject_lookup: String,
    /// Decision status string.
    pub status: String,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
    /// Decision timestamp (epoch ms), when decided.
    pub decided_ms: Option<i64>,
    /// Plaintext `(command, input_digest)` for epoch re-keying of `call_lookup`.
    pub command: String,
    /// Plaintext `input_digest` for epoch re-keying of `call_lookup`.
    pub input_digest: String,
    /// Plaintext `namespace` for epoch re-keying of `subject_lookup`.
    pub namespace: String,
    /// Plaintext `subject` for epoch re-keying of `subject_lookup`.
    pub subject: String,
}

/// Plain columns of `<state>.person_decisions` verified against [`PersonDecisionMirror`].
#[derive(Debug, Clone, Copy)]
pub struct PersonDecisionCols<'a> {
    /// Lookup digest for `id`.
    pub id_lookup: &'a [u8],
    /// Epoch-keyed lookup digest for `(command, input_digest)`.
    pub call_lookup: &'a [u8],
    /// Epoch-keyed lookup digest for `(namespace, subject)`.
    pub subject_lookup: &'a [u8],
    /// Decision status string.
    pub status: &'a str,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
    /// Decision timestamp (epoch ms), when decided.
    pub decided_ms: Option<i64>,
}

impl PersonDecisionMirror {
    /// Verify against plain columns.
    pub fn verify(&self, cols: PersonDecisionCols<'_>) -> Result<(), StoreError> {
        check_eq(
            "person_decisions",
            "id_lookup",
            &self.id_lookup,
            &encode_hex(cols.id_lookup),
        )?;
        check_eq(
            "person_decisions",
            "call_lookup",
            &self.call_lookup,
            &encode_hex(cols.call_lookup),
        )?;
        check_eq(
            "person_decisions",
            "subject_lookup",
            &self.subject_lookup,
            &encode_hex(cols.subject_lookup),
        )?;
        check_eq(
            "person_decisions",
            "status",
            &self.status.as_str(),
            &cols.status,
        )?;
        check_eq(
            "person_decisions",
            "created_ms",
            &self.created_ms,
            &cols.created_ms,
        )?;
        check_eq(
            "person_decisions",
            "expires_ms",
            &self.expires_ms,
            &cols.expires_ms,
        )?;
        check_eq(
            "person_decisions",
            "decided_ms",
            &self.decided_ms,
            &cols.decided_ms,
        )
    }
}

/// Mirror for `<state>.person_logins`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonLoginMirror {
    /// Plaintext login id.
    pub id: String,
    /// Hex-encoded `id_lookup`.
    pub id_lookup: String,
    /// Hex-encoded `decision_lookup`.
    pub decision_lookup: String,
    /// Hex-encoded `browser_lookup`.
    pub browser_lookup: String,
    /// Whether this login is for the pending-decisions list (sealed; indexed via `kind_lookup`).
    pub is_list_login: bool,
    /// Hex-encoded epoch-keyed `kind_lookup` (`"list"` vs `"decision"`).
    pub kind_lookup: String,
    /// Login status string.
    pub status: String,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
}

/// Plain columns of `<state>.person_logins` verified against [`PersonLoginMirror`].
#[derive(Debug, Clone, Copy)]
pub struct PersonLoginCols<'a> {
    /// Lookup digest for `id`.
    pub id_lookup: &'a [u8],
    /// Lookup digest for `decision`.
    pub decision_lookup: &'a [u8],
    /// Lookup digest for `browser_hash`.
    pub browser_lookup: &'a [u8],
    /// Epoch-keyed lookup digest for login kind (`"list"` vs `"decision"`).
    pub kind_lookup: &'a [u8],
    /// Login status string.
    pub status: &'a str,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
}

impl PersonLoginMirror {
    /// Verify against plain columns.
    pub fn verify(&self, cols: PersonLoginCols<'_>) -> Result<(), StoreError> {
        check_eq(
            "person_logins",
            "id_lookup",
            &self.id_lookup,
            &encode_hex(cols.id_lookup),
        )?;
        check_eq(
            "person_logins",
            "decision_lookup",
            &self.decision_lookup,
            &encode_hex(cols.decision_lookup),
        )?;
        check_eq(
            "person_logins",
            "browser_lookup",
            &self.browser_lookup,
            &encode_hex(cols.browser_lookup),
        )?;
        check_eq(
            "person_logins",
            "kind_lookup",
            &self.kind_lookup,
            &encode_hex(cols.kind_lookup),
        )?;
        check_eq(
            "person_logins",
            "status",
            &self.status.as_str(),
            &cols.status,
        )?;
        check_eq(
            "person_logins",
            "created_ms",
            &self.created_ms,
            &cols.created_ms,
        )?;
        check_eq(
            "person_logins",
            "expires_ms",
            &self.expires_ms,
            &cols.expires_ms,
        )
    }
}

/// Mirror for `<state>.tasks`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskMirror {
    /// Plaintext task id.
    pub id: String,
    /// Hex-encoded `id_lookup`.
    pub id_lookup: String,
    /// Plaintext owner digest for epoch re-keying of `owner_lookup` (section 5.3).
    pub owner_digest: String,
    /// Hex-encoded epoch-keyed `owner_lookup`.
    pub owner_lookup: String,
    /// Task status string (sealed; indexed via epoch-keyed `status_lookup`).
    pub status: String,
    /// Hex-encoded epoch-keyed `status_lookup`.
    pub status_lookup: String,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Last update timestamp (epoch ms).
    pub updated_ms: i64,
    /// Retention expiry timestamp (epoch ms).
    pub expires_ms: i64,
    /// Active lease expiry timestamp (epoch ms), when working.
    pub lease_until_ms: Option<i64>,
    /// Recorded task space, authenticated in the mirror so `space_of` and `get` reader admission
    /// run BEFORE opening or deserializing `sealed_body` (Astra B2).
    #[serde(default)]
    pub space: String,
    /// Recorded keyed reader-filter digests, authenticated in the mirror alongside `space`
    /// so unauthorized callers receive `Ok(None)` without decoding `sealed_body` (Astra B2).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub readers: Vec<String>,
}

/// Plain columns of `<state>.tasks` verified against [`TaskMirror`].
#[derive(Debug, Clone, Copy)]
pub struct TaskCols<'a> {
    /// Lookup digest for `id`.
    pub id_lookup: &'a [u8],
    /// Lookup digest for `owner_digest`.
    pub owner_lookup: &'a [u8],
    /// Epoch-keyed lookup digest for `status`.
    pub status_lookup: &'a [u8],
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Last update timestamp (epoch ms).
    pub updated_ms: i64,
    /// Retention expiry timestamp (epoch ms).
    pub expires_ms: i64,
    /// Active lease expiry timestamp (epoch ms), when working.
    pub lease_until_ms: Option<i64>,
}

impl TaskMirror {
    /// Verify against plain columns.
    pub fn verify(&self, cols: TaskCols<'_>) -> Result<(), StoreError> {
        check_eq(
            "tasks",
            "id_lookup",
            &self.id_lookup,
            &encode_hex(cols.id_lookup),
        )?;
        check_eq(
            "tasks",
            "owner_lookup",
            &self.owner_lookup,
            &encode_hex(cols.owner_lookup),
        )?;
        check_eq(
            "tasks",
            "status_lookup",
            &self.status_lookup,
            &encode_hex(cols.status_lookup),
        )?;
        check_eq("tasks", "created_ms", &self.created_ms, &cols.created_ms)?;
        check_eq("tasks", "updated_ms", &self.updated_ms, &cols.updated_ms)?;
        check_eq("tasks", "expires_ms", &self.expires_ms, &cols.expires_ms)?;
        check_eq(
            "tasks",
            "lease_until_ms",
            &self.lease_until_ms,
            &cols.lease_until_ms,
        )
    }
}

/// Mirror for `<state>.usage_events`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEventMirror {
    /// Assigned monotonic `seq` position (authenticated so reordering or cursor tampering fails
    /// closed).
    pub seq: i64,
    /// Plaintext usage record id.
    pub id: String,
    /// Hex-encoded `id_lookup`.
    pub id_lookup: String,
    /// Optional plaintext principal for epoch re-keying of `owner_lookup`.
    pub principal: Option<String>,
    /// Optional hex-encoded `owner_lookup`.
    pub owner_lookup: Option<String>,
    /// Optional hex-encoded `task_lookup`.
    pub task_lookup: Option<String>,
    /// Optional hex-encoded task creation key for state-lookup reindexing across `state_lookup`
    /// key rotations (retained usage rows can outlive the 31-day `state_lookup_prev` window).
    #[serde(default)]
    pub task_key_hex: Option<String>,
    /// Usage event timestamp (epoch ms).
    pub at_ms: i64,
}

impl UsageEventMirror {
    /// Verify against plain columns.
    pub fn verify(
        &self,
        seq: i64,
        id_lookup: &[u8],
        owner_lookup: Option<&[u8]>,
        task_lookup: Option<&[u8]>,
        at_ms: i64,
    ) -> Result<(), StoreError> {
        check_eq("usage_events", "seq", &self.seq, &seq)?;
        check_eq(
            "usage_events",
            "id_lookup",
            &self.id_lookup,
            &encode_hex(id_lookup),
        )?;
        check_eq(
            "usage_events",
            "owner_lookup",
            &self.owner_lookup,
            &hex_opt(owner_lookup),
        )?;
        check_eq(
            "usage_events",
            "task_lookup",
            &self.task_lookup,
            &hex_opt(task_lookup),
        )?;
        check_eq("usage_events", "at_ms", &self.at_ms, &at_ms)
    }
}

/// Mirror for `<state>.usage_drops` (`count` lives exclusively inside this sealed mirror, never as
/// a plaintext SQL column).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDropMirror {
    /// Minute bucket start timestamp (epoch ms).
    pub minute_ms: i64,
    /// Dropped usage record count in this minute bucket.
    pub count: i64,
}

impl UsageDropMirror {
    /// Verify against the plain primary key (`minute_ms`) and non-negative count invariant.
    pub fn verify(&self, minute_ms: i64) -> Result<(), StoreError> {
        check_eq("usage_drops", "minute_ms", &self.minute_ms, &minute_ms)?;
        if self.count < 0 {
            return Err(StoreError::Corrupt(format!(
                "usage_drops negative sealed count {}",
                self.count
            )));
        }
        Ok(())
    }
}

/// Mirror for `<state>.deployment_instances`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentInstanceMirror {
    /// Instance identifier.
    pub instance_id: String,
    /// Semver binary version string.
    pub binary_version: String,
    /// Canonical deployment configuration SHA-256 digest.
    pub config_digest: String,
    /// Instance start timestamp (epoch ms).
    pub started_at: i64,
    /// Last heartbeat timestamp (epoch ms).
    pub heartbeat_at: i64,
    /// Authenticated receipt-bound migrated host-key SHA-256 fingerprints (`name -> sha256:<hex>`)
    /// recorded on `move-receipt:<move_id>` rows so every shared peer verifies the keyring holds
    /// migrated keys before bootstrapping any replacement key (Astra B1).
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub migrated_keys: std::collections::BTreeMap<String, String>,
    /// Attempt token that sealed the keyring for `move-receipt:<move_id>` rows (required when
    /// releasing the sealed keyring reservation; Astra B2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub move_attempt_token: Option<String>,
    /// Pending 128-bit hex fencing token durably written to `move:<move_id>` in Phase 1 of a
    /// resumed reservation BEFORE Phase 2 rotates `umbel_keyring.move_reservations`, so a primary
    /// failover at either commit boundary remains recoverable without stranding the move.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_move_attempt_token: Option<String>,
    /// Preserved sealed keyring token on a resumed `move:<move_id>` row after a pre-receipt crash
    /// so forward recovery completes without ever unsealing or mutating the keyring (Astra B1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_keyring_token: Option<String>,
    /// Monotonic authority fence sequence for `authority:fence` rows (fencing physical restores
    /// with identical `system_identifier` and database name; Astra B1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fence_seq: Option<u64>,
    /// Active 128-bit hex authority fence nonce matching `umbel_keyring.state_binding.fence_nonce`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fence_nonce: Option<String>,
    /// Pending 128-bit hex authority fence nonce prepared in Phase 1 before advancing the keyring
    /// in Phase 2 (ensures 3-phase crash recovery without allowing stale clones to replay).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_fence_nonce: Option<String>,
    /// Next-generation host-key SHA-256 digests (`short_name -> sha256:<hex>`) staged on
    /// `host-keys:sealed` before committing a PostgreSQL keyring `host:*` rotation so a crash
    /// between keyring commit and anchor finalization recovers cleanly on next startup or rekey.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub pending_rotated_keys: std::collections::BTreeMap<String, String>,
    /// Historical `move-receipt:<move_id>` instance IDs superseded by an authenticated `store-rekey
    /// hostKeys=true` rotation (their AEAD mirrors are still verified on every startup).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub superseded_receipts: Vec<String>,
    /// `move-receipt:<move_id>` instance IDs staged to join `superseded_receipts` once
    /// `pending_rotated_keys` is finalized.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_superseded_receipts: Vec<String>,
}

impl std::fmt::Debug for DeploymentInstanceMirror {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeploymentInstanceMirror")
            .field("instance_id", &self.instance_id)
            .field("binary_version", &self.binary_version)
            .field("config_digest", &self.config_digest)
            .field("started_at", &self.started_at)
            .field("heartbeat_at", &self.heartbeat_at)
            .field("migrated_keys", &self.migrated_keys)
            .field(
                "move_attempt_token",
                &self.move_attempt_token.as_ref().map(|_| "<redacted>"),
            )
            .field(
                "pending_move_attempt_token",
                &self
                    .pending_move_attempt_token
                    .as_ref()
                    .map(|_| "<redacted>"),
            )
            .field(
                "sealed_keyring_token",
                &self.sealed_keyring_token.as_ref().map(|_| "<redacted>"),
            )
            .field("fence_seq", &self.fence_seq)
            .field(
                "fence_nonce",
                &self.fence_nonce.as_ref().map(|_| "<redacted>"),
            )
            .field(
                "pending_fence_nonce",
                &self.pending_fence_nonce.as_ref().map(|_| "<redacted>"),
            )
            .field("pending_rotated_keys", &self.pending_rotated_keys)
            .field("superseded_receipts", &self.superseded_receipts)
            .field(
                "pending_superseded_receipts",
                &self.pending_superseded_receipts,
            )
            .finish()
    }
}

impl DeploymentInstanceMirror {
    /// Verify against plain columns.
    pub fn verify(
        &self,
        instance_id: &str,
        binary_version: &str,
        config_digest: &str,
        started_at: i64,
        heartbeat_at: i64,
    ) -> Result<(), StoreError> {
        check_eq(
            "deployment_instances",
            "instance_id",
            &self.instance_id.as_str(),
            &instance_id,
        )?;
        check_eq(
            "deployment_instances",
            "binary_version",
            &self.binary_version.as_str(),
            &binary_version,
        )?;
        check_eq(
            "deployment_instances",
            "config_digest",
            &self.config_digest.as_str(),
            &config_digest,
        )?;
        check_eq(
            "deployment_instances",
            "started_at",
            &self.started_at,
            &started_at,
        )?;
        check_eq(
            "deployment_instances",
            "heartbeat_at",
            &self.heartbeat_at,
            &heartbeat_at,
        )
    }
}
