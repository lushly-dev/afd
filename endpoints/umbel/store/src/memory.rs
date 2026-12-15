//! The memory store (phase 3 section 5.2, D70): the `MemoryStore` trait, its types, and the
//! checks every backend shares.
//!
//! Memory is its own lane: per space, its own revision sequence, its own lexical search and no
//! graph. A record is immutable text with one or more bitemporal **versions** (section 4.1); a
//! write never changes a version's content, it only closes `recordedUntil` while inserting the
//! next. Every read takes a [`ReaderFilter`] and applies it inside its own query, and refuses
//! [`ReaderFilter::derivation`] with `Invalid` in phase 3 (section 13, D81). The store keeps no
//! clock: every instant comes from the command context.

mod checks;
mod erase;
/// Engine-independent stored formats for memory bodies, versions, and idempotency receipts.
pub mod format;
mod instant;
mod query;
/// Memory recall BM25 ranking and tie-breaking order (phase 5 section 9.2, D125).
pub mod rank;
mod store_trait;
/// The memory tokenizer: FTS5's `porter unicode61 remove_diacritics 2`, ported (section 9.2).
pub mod tokenizer;

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::{Value, json};

use crate::access::AccessSet;
use crate::admin::KeyEpochStatus;
use crate::canonical::ContentHash;
use crate::document::Rev;
use crate::envelope::{Actor, Authority, Envelope, Origin, Sensitivity};
use crate::error::StoreError;

pub use checks::{
    capture_key_under, capture_session_prefix, check_label, check_limit, check_memory_id,
    check_principal, content_hash_prefix_matches, derive_memory_id, memory_content_hash,
    refuse_derivation,
};
pub use erase::{
    Erase, EraseDryRun, EraseOutcome, EraseRequest, EraseTarget, MAX_ERASE_OWNERS, check_erase_ids,
    check_erase_owners, erase_plan, is_erase_plan, is_erase_request_id,
};
pub use instant::{DAY_MS, HOUR_MS, Millis, format_instant, parse_instant};
pub use query::{
    MAX_MEMORY_QUERY_CHARS, MAX_MEMORY_QUERY_TERMS, MemoryQuery, Occur, QueryTerm, TermField,
};
pub use store_trait::MemoryStore;

/// `memory-record.v3.json`'s version (phase 7 step 1, D259): the one memory record version, with
/// envelope version 5. Versions 1 and 2 collapsed into it when `umbel workspace migrate`
/// rewrote their envelopes.
pub const MEMORY_RECORD_VERSION: u32 = 3;
/// The longest `subject`, in characters.
pub const MAX_MEMORY_SUBJECT_CHARS: usize = 256;
/// The largest `text` the store takes, in bytes (capture and import; remember's 16 KiB is the
/// plugin's cap).
pub const MAX_MEMORY_TEXT_BYTES: usize = 64 * 1024;
/// The most tags on a record.
pub const MAX_MEMORY_TAGS: usize = 32;
/// The longest tag, in characters.
pub const MAX_MEMORY_TAG_CHARS: usize = 64;
/// The most records one entry may supersede.
pub const MAX_SUPERSEDES: usize = 16;
/// The most entries in one write.
pub const MAX_MEMORY_BATCH: usize = 256;
/// The most ids one forget takes, and the most a receipt lists.
pub const MAX_FORGET_IDS: usize = 100;
/// The longest idempotency or capture key, in characters.
pub const MAX_MEMORY_KEY_CHARS: usize = 256;
/// The longest invalidation note, in characters.
pub const MAX_INVALIDATION_NOTE_CHARS: usize = 500;
/// The most records `list` returns in one page.
pub const MAX_MEMORY_LIST_LIMIT: u32 = 500;
/// The most hits `recall` returns.
pub const MAX_RECALL_LIMIT: u32 = 200;
/// The most readable matches `recall` ranks; past it the query is
/// [`StoreError::QueryTooBroad`] (`MEMORY_QUERY_TOO_BROAD`, phase 5 section 9.2), never a silent
/// truncation.
pub const MAX_RECALL_MATCHES: u64 = 50_000;
/// The most changes `changes` returns.
pub const MAX_MEMORY_CHANGES_LIMIT: u32 = 1000;
/// The most records one sweep purges.
pub const MAX_SWEEP_LIMIT: u32 = 10_000;
/// The most records a write purges before its own transaction (section 8.8).
pub const PURGE_BEFORE_WRITE: u32 = 16;
/// How long an idempotency receipt is kept: 90 days (section 7.2).
pub const IDEMPOTENCY_KEEP_MS: Millis = 90 * DAY_MS;

/// A record's class (D15), fixed for its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum MemoryClass {
    /// Runs and sessions.
    Episodic,
    /// Facts people or agents asserted.
    Semantic,
    /// How something is done.
    Procedural,
}

impl MemoryClass {
    /// Every class.
    pub const ALL: [Self; 3] = [Self::Episodic, Self::Semantic, Self::Procedural];

    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Episodic => "episodic",
            Self::Semantic => "semantic",
            Self::Procedural => "procedural",
        }
    }

    /// The class spelled `text`, or `None`.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|c| c.as_str() == text)
    }
}

/// A scan finding on a record (section 8.2). A flagged record is stored, never pushed, and
/// returned with its label on a deliberate read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum MemoryFlag {
    /// Zero-width, bidirectional or tag characters.
    HiddenText,
    /// The injection scan matched.
    InstructionLike,
}

impl MemoryFlag {
    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::HiddenText => "hidden-text",
            Self::InstructionLike => "instruction-like",
        }
    }

    /// The finding spelled `text`, or `None`: how a record lane's row is read back.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        [Self::HiddenText, Self::InstructionLike]
            .into_iter()
            .find(|flag| flag.as_str() == text)
    }
}

/// Why a version was closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum InvalidationReason {
    /// It was never true.
    Wrong,
    /// It stopped being true.
    Outdated,
    /// Another record says the same.
    Duplicate,
    /// Anything else; a supersede uses it.
    Other,
}

impl InvalidationReason {
    /// Every invalidation reason.
    pub const ALL: [Self; 4] = [Self::Wrong, Self::Outdated, Self::Duplicate, Self::Other];

    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Wrong => "wrong",
            Self::Outdated => "outdated",
            Self::Duplicate => "duplicate",
            Self::Other => "other",
        }
    }

    /// The invalidation reason spelled `text`, or `None`.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|r| r.as_str() == text)
    }
}

/// A version's `invalidation`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invalidation {
    /// When it was recorded.
    pub at: Millis,
    /// The invalidating principal string.
    pub by: String,
    /// Why.
    pub reason: InvalidationReason,
    /// At most [`MAX_INVALIDATION_NOTE_CHARS`] characters; sealed at rest.
    pub note: Option<String>,
}

/// Where a record belongs (section 3.1). Only `space` and the access set are boundaries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryScope {
    /// The store's space.
    pub space: String,
    /// A label such as a repository name, or `None`.
    pub project: Option<String>,
    /// Whose record it is, filled by the host: `<kind>:<id>`.
    pub principal: String,
    /// The writing actor when an agent, service or script, filled by the host.
    pub agent: Option<Actor>,
    /// The harness session, or `None`.
    pub session: Option<String>,
}

impl MemoryScope {
    /// The agent's id, the label [`ScopeQuery::agent`] and the quota's pair match on.
    #[must_use]
    pub fn agent_id(&self) -> Option<&str> {
        self.agent.as_ref().and_then(|a| a.id.as_deref())
    }
}

/// `observations`: the seam for phase 4.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Observations {
    /// The first observation, the record's creation.
    pub first: Millis,
    /// The latest.
    pub last: Millis,
    /// How many, from 1.
    pub count: u64,
    /// Distinct non-null sessions among them.
    pub sessions: u64,
}

/// One record at one version, as `memory-show` returns it (`memory-record.v3.json`).
#[derive(Debug, Clone, PartialEq)]
pub struct MemoryRecord {
    /// `mem-` and 24 hex digits.
    pub id: String,
    /// This version's number, from 1.
    pub record_version: u32,
    /// The class.
    pub class: MemoryClass,
    /// The scope tuple.
    pub scope: MemoryScope,
    /// One line.
    pub subject: String,
    /// The body.
    pub text: String,
    /// Tags.
    pub tags: Vec<String>,
    /// Who may read it.
    pub access: AccessSet,
    /// Sensitivity.
    pub sensitivity: Sensitivity,
    /// Scan findings, sorted.
    pub flags: Vec<MemoryFlag>,
    /// Validity start.
    pub valid_from: Millis,
    /// Validity end, exclusive.
    pub valid_until: Option<Millis>,
    /// When this version became the store's belief.
    pub recorded_at: Millis,
    /// When it stopped, exclusive.
    pub recorded_until: Option<Millis>,
    /// Retention: out of default reads from here, purged later.
    pub expires_at: Millis,
    /// Observation counts.
    pub observations: Observations,
    /// The records this one superseded.
    pub supersedes: Vec<String>,
    /// The record that superseded this one.
    pub superseded_by: Option<String>,
    /// Why this version is closed, if it is.
    pub invalidation: Option<Invalidation>,
    /// `sha256:` of `subject`, a newline and `text`.
    pub content_hash: ContentHash,
    /// Envelope version 2 of the write that made this version; `authority` is never `None`.
    pub provenance: Envelope,
    /// Principal that wrote this version's `provenance.trace_id`, for sealed trace redaction (#3406).
    pub trace_principal: Option<String>,
}

impl MemoryRecord {
    /// The version's authority, from its envelope.
    #[must_use]
    pub fn authority(&self) -> Option<Authority> {
        self.provenance
            .authority
            .as_deref()
            .and_then(Authority::parse)
    }

    /// The record as `memory-record.v3.json`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        let instant = |ms: Option<Millis>| ms.map(format_instant);
        json!({
            "version": MEMORY_RECORD_VERSION,
            "id": self.id,
            "recordVersion": self.record_version,
            "class": self.class.as_str(),
            "scope": {
                "space": self.scope.space,
                "project": self.scope.project,
                "principal": self.scope.principal,
                "agent": self.scope.agent,
                "session": self.scope.session,
            },
            "subject": self.subject,
            "text": self.text,
            "tags": self.tags,
            "access": self.access,
            "sensitivity": self.sensitivity,
            "verification": "unverified",
            "flags": self.flags.iter().map(|f| f.as_str()).collect::<Vec<_>>(),
            "validFrom": format_instant(self.valid_from),
            "validUntil": instant(self.valid_until),
            "recordedAt": format_instant(self.recorded_at),
            "recordedUntil": instant(self.recorded_until),
            "expiresAt": format_instant(self.expires_at),
            "observations": {
                "first": format_instant(self.observations.first),
                "last": format_instant(self.observations.last),
                "count": self.observations.count,
                "sessions": self.observations.sessions,
            },
            "supersedes": self.supersedes,
            "supersededBy": self.superseded_by,
            "invalidation": self.invalidation.as_ref().map(|i| json!({
                "at": format_instant(i.at),
                "by": i.by,
                "reason": i.reason.as_str(),
                "note": i.note,
            })),
            "contentHash": self.content_hash,
            "trust": "content",
            "provenance": self.provenance,
        })
    }
}

/// Renewal of an observed record's expiry, for a `person` re-remember (section 8.2): the store
/// sets `expiresAt` to the later of its current value and `min(at + ttl_ms, first recordedAt +
/// max_ttl_ms)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Renew {
    /// The class's TTL, or the input's.
    pub ttl_ms: Millis,
    /// The class's maximum TTL.
    pub max_ttl_ms: Millis,
}

impl Renew {
    /// Compute the renewed expiry: the later of `current_expires` and
    /// `min(at + ttl_ms, first_recorded_at + max_ttl_ms)` (section 8.2).
    #[must_use]
    pub fn extended_expiry(
        self,
        current_expires: Millis,
        first_recorded_at: Millis,
        at: Millis,
    ) -> Millis {
        let until = at
            .saturating_add(self.ttl_ms)
            .min(first_recorded_at.saturating_add(self.max_ttl_ms));
        current_expires.max(until)
    }
}

/// One record to write.
#[derive(Debug, Clone, PartialEq)]
pub struct MemoryWrite {
    /// The new record's id, `mem-` and 24 hex digits ([`derive_memory_id`]). Unused when the
    /// entry is observed. An id the store already holds, or held, is refused: there is no
    /// update path.
    pub id: String,
    /// The class.
    pub class: MemoryClass,
    /// The scope; `space` must be the store's.
    pub scope: MemoryScope,
    /// One line of at most [`MAX_MEMORY_SUBJECT_CHARS`] characters, after hygiene.
    pub subject: String,
    /// At most [`MAX_MEMORY_TEXT_BYTES`] bytes, after hygiene.
    pub text: String,
    /// At most [`MAX_MEMORY_TAGS`] of at most [`MAX_MEMORY_TAG_CHARS`] characters.
    pub tags: Vec<String>,
    /// Who may read it.
    pub access: AccessSet,
    /// Sensitivity.
    pub sensitivity: Sensitivity,
    /// Scan findings.
    pub flags: Vec<MemoryFlag>,
    /// Validity start: the input's, or the batch's `at`.
    pub valid_from: Millis,
    /// Validity end, after `valid_from`.
    pub valid_until: Option<Millis>,
    /// When it expires.
    pub expires_at: Millis,
    /// Records the new record replaces (section 4.1).
    pub supersedes: Vec<String>,
    /// Renew the expiry when this entry is observed.
    pub renew: Option<Renew>,
    /// Envelope version 2, agreeing with the fields above.
    pub envelope: Envelope,
}

/// The rate and storage limits of section 8.11, already capped by the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Quota {
    /// Writes (created or observed records) per hour per `(principal, agent)`.
    pub writes_per_hour: u64,
    /// Bytes of created records per hour per `(principal, agent)`.
    pub bytes_per_hour: u64,
    /// Records stored per principal, every record not yet purged or forgotten.
    pub stored_records: u64,
    /// Bytes stored per principal: the backend's own count, sealed text plus its index copy.
    pub stored_bytes: u64,
}

impl Quota {
    /// No limit at all, for tests and tools.
    #[must_use]
    pub fn unlimited() -> Self {
        Self {
            writes_per_hour: u64::MAX,
            bytes_per_hour: u64::MAX,
            stored_records: u64::MAX,
            stored_bytes: u64::MAX,
        }
    }

    /// Check storage caps (`stored_records`, then `stored_bytes`) and hourly rate caps
    /// (`writes_per_hour`, then `bytes_per_hour`) against `usage` (section 8.11).
    ///
    /// `oldest_prior` is invoked only when a rate cap is exceeded, so a backend that queries the
    /// oldest prior write inside the 1-hour window avoids that query on normal writes.
    ///
    /// # Errors
    /// [`StoreError::QuotaExceeded`] (converted into `E`) with `retry_after_ms: None` for storage
    /// limits and `Some(ms)` (at least `1`) for rate limits, or any error returned by
    /// `oldest_prior`.
    pub fn check<E>(
        &self,
        usage: &MemoryUsage,
        at: Millis,
        oldest_prior: impl FnOnce() -> Result<Option<Millis>, E>,
    ) -> Result<(), E>
    where
        E: From<StoreError>,
    {
        if usage.stored_records > self.stored_records {
            return Err(StoreError::QuotaExceeded {
                limit: QuotaLimit::StoredRecords,
                retry_after_ms: None,
            }
            .into());
        }
        if usage.stored_bytes > self.stored_bytes {
            return Err(StoreError::QuotaExceeded {
                limit: QuotaLimit::StoredBytes,
                retry_after_ms: None,
            }
            .into());
        }
        if usage.writes <= self.writes_per_hour && usage.bytes <= self.bytes_per_hour {
            return Ok(());
        }
        let oldest = oldest_prior()?;
        let retry = oldest.map_or(1, |o| o.saturating_add(HOUR_MS).saturating_sub(at).max(1));
        let retry = Some(u64::try_from(retry).unwrap_or(1));
        if usage.writes > self.writes_per_hour {
            Err(StoreError::QuotaExceeded {
                limit: QuotaLimit::WritesPerHour,
                retry_after_ms: retry,
            }
            .into())
        } else {
            Err(StoreError::QuotaExceeded {
                limit: QuotaLimit::BytesPerHour,
                retry_after_ms: retry,
            }
            .into())
        }
    }
}

/// Which limit a write met.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum QuotaLimit {
    /// [`Quota::writes_per_hour`].
    WritesPerHour,
    /// [`Quota::bytes_per_hour`].
    BytesPerHour,
    /// [`Quota::stored_records`].
    StoredRecords,
    /// [`Quota::stored_bytes`].
    StoredBytes,
}

impl QuotaLimit {
    /// The pack key's spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WritesPerHour => "writes_per_hour",
            Self::BytesPerHour => "bytes_per_hour",
            Self::StoredRecords => "stored_records",
            Self::StoredBytes => "stored_bytes",
        }
    }
}

/// `purge_after_days` per class (pack `policy`, section 8.11): what a sweep and a write's purge
/// measure against.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Retention {
    /// Episodic records.
    pub episodic_days: u32,
    /// Semantic records.
    pub semantic_days: u32,
    /// Procedural records.
    pub procedural_days: u32,
}

impl Default for Retention {
    /// The pack's defaults: 30, 90 and 90 days.
    fn default() -> Self {
        Self {
            episodic_days: 30,
            semantic_days: 90,
            procedural_days: 90,
        }
    }
}

impl Retention {
    /// `purge_after_days` of `class`, in milliseconds.
    #[must_use]
    pub fn purge_after_ms(&self, class: MemoryClass) -> Millis {
        let days = match class {
            MemoryClass::Episodic => self.episodic_days,
            MemoryClass::Semantic => self.semantic_days,
            MemoryClass::Procedural => self.procedural_days,
        };
        Millis::from(days) * DAY_MS
    }

    /// Whether a record is past its purge date at `now` (section 8.8): `expires_at` older than
    /// `now − purge_after`, or a current version carrying an invalidation whose `recorded_at` is
    /// older than that.
    #[must_use]
    pub fn past_purge(
        &self,
        class: MemoryClass,
        expires_at: Millis,
        current_invalidated_at: Option<Millis>,
        now: Millis,
    ) -> bool {
        let line = now.saturating_sub(self.purge_after_ms(class));
        expires_at < line || current_invalidated_at.is_some_and(|at| at < line)
    }
}

/// One `write`.
#[derive(Debug, Clone, PartialEq)]
pub struct MemoryBatch {
    /// Scoped to the entries' `(owner, authority)`: a used key replays its first receipt.
    pub idempotency: Option<String>,
    /// The capture window, `<harness>:<session>:w<n>`, kept on each created record; refused
    /// under one of the owner's erased prefixes.
    pub capture_key: Option<String>,
    /// The command context's clock.
    pub at: Millis,
    /// The limits checked inside the transaction.
    pub quota: Quota,
    /// What the purge before the write measures against (section 8.8).
    pub retention: Retention,
    /// 1 to [`MAX_MEMORY_BATCH`] entries, all with one principal and one authority.
    pub entries: Vec<MemoryWrite>,
}

/// What happened to one entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EntryState {
    /// A new record.
    Created,
    /// A live record with the same key took an observation.
    Observed,
}

/// One entry's outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntryReceipt {
    /// The created or observed record.
    pub id: String,
    /// Its current version.
    pub record_version: u32,
    /// Created or observed.
    pub state: EntryState,
    /// Its expiry after the write (renewed or not).
    pub expires_at: Millis,
}

/// Why a write wrote nothing without failing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WriteRefusal {
    /// The capture key is under one of the owner's erased prefixes (section 7.2).
    Erased,
}

/// A write's receipt. It holds ids and counts, never text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryReceipt {
    /// One per entry, in order; empty when refused.
    pub entries: Vec<EntryReceipt>,
    /// The records superseded.
    pub superseded: Vec<String>,
    /// The first revision taken, if any.
    pub from_rev: Option<Rev>,
    /// The last revision taken, if any.
    pub to_rev: Option<Rev>,
    /// This is the first receipt of a used idempotency key; nothing was written.
    pub replayed: bool,
    /// Set when the write was refused without an error.
    pub refused: Option<WriteRefusal>,
}

/// `invalidate`'s request (section 4.1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invalidate {
    /// The record.
    pub id: String,
    /// The command context's clock.
    pub at: Millis,
    /// `T`: after the current `valid_from`, not after `at`.
    pub valid_until: Millis,
    /// The invalidating principal.
    pub by: String,
    /// Why.
    pub reason: InvalidationReason,
    /// A note, at most [`MAX_INVALIDATION_NOTE_CHARS`] characters, after hygiene.
    pub note: Option<String>,
    /// The current version the caller saw; a mismatch is `Conflict`.
    pub expect_version: Option<u32>,
    /// The call's trace id.
    pub trace_id: Option<String>,
}

/// `confirm`'s request (section 8.7).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Confirm {
    /// The record.
    pub id: String,
    /// The command context's clock.
    pub at: Millis,
    /// The confirming person's principal string; it must be the record's principal (D88), or
    /// one of [`Self::equivalents`].
    pub by: String,
    /// The legacy principals `by` stands for (phase 5 section 4.6, `[principal.equivalents]`, one
    /// way), filled only by the host: a record one of them owns is the confirmer's own.
    pub equivalents: Vec<String>,
    /// What `memory-show` printed: `sha256:` and at least 16 hex digits, or the hex alone.
    pub content_hash: String,
    /// The call's trace id.
    pub trace_id: Option<String>,
    /// How the confirming person was proven (phase 5 sections 2.4 and 7.1), filled only by the
    /// host; the confirmation's version 3 envelope requires it.
    pub assurance: Option<crate::envelope::Assurance>,
}

/// `invalidate`'s and `confirm`'s answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryVersionMeta {
    /// The record.
    pub id: String,
    /// The new version.
    pub record_version: u32,
    /// The new version's validity end.
    pub valid_until: Option<Millis>,
    /// The new version's `recorded_at`.
    pub recorded_at: Millis,
    /// The revision taken.
    pub rev: Rev,
}

/// A read's two instants (section 4.1); both default to now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AsOf {
    /// `V`: the valid instant.
    pub valid: Millis,
    /// `R`: the recorded instant.
    pub recorded: Millis,
}

impl AsOf {
    /// Both instants at `at`.
    #[must_use]
    pub fn at(at: Millis) -> Self {
        Self {
            valid: at,
            recorded: at,
        }
    }

    /// Whether a version with these intervals matches: `recordedAt ≤ R < recordedUntil` and
    /// `validFrom ≤ V < validUntil`, an absent end being open.
    #[must_use]
    pub fn matches(
        &self,
        recorded: (Millis, Option<Millis>),
        valid: (Millis, Option<Millis>),
    ) -> bool {
        recorded.0 <= self.recorded
            && recorded.1.is_none_or(|end| end > self.recorded)
            && valid.0 <= self.valid
            && valid.1.is_none_or(|end| end > self.valid)
    }
}

/// What a read lets through besides the intervals.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadFlags {
    /// Return flagged records (recall and list set it; `context` never does).
    pub include_flagged: bool,
    /// Return expired records.
    pub include_expired: bool,
    /// The clock expiry is measured against, even for an `asOf` read.
    pub now: Millis,
}

impl ReadFlags {
    /// Neither flagged nor expired records, at `now`.
    #[must_use]
    pub fn at(now: Millis) -> Self {
        Self {
            include_flagged: false,
            include_expired: false,
            now,
        }
    }
}

/// How a read matches `project`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ProjectMatch {
    /// Any project, or none.
    #[default]
    Any,
    /// Exactly this project.
    Exact(String),
    /// This project, or records with no project.
    ExactOrUnset(String),
}

impl ProjectMatch {
    /// Whether a record's project matches.
    #[must_use]
    pub fn admits(&self, project: Option<&str>) -> bool {
        match self {
            Self::Any => true,
            Self::Exact(p) => project == Some(p.as_str()),
            Self::ExactOrUnset(p) => project.is_none_or(|q| q == p),
        }
    }
}

/// The labels a read narrows by. They are not permission (section 3.1).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ScopeQuery {
    /// The project rule.
    pub project: ProjectMatch,
    /// Only this principal's records.
    pub principal: Option<String>,
    /// With `principal`, also the records of these: the legacy principals it stands for (phase 5
    /// section 4.6). Ignored without `principal`.
    pub equivalents: Vec<String>,
    /// Only records whose agent has this id.
    pub agent: Option<String>,
    /// Only this session's records.
    pub session: Option<String>,
}

impl ScopeQuery {
    /// Whether a record's scope matches.
    #[must_use]
    pub fn admits(&self, scope: &MemoryScope) -> bool {
        self.project.admits(scope.project.as_deref())
            && self.principal.as_ref().is_none_or(|p| {
                *p == scope.principal || self.equivalents.contains(&scope.principal)
            })
            && self
                .agent
                .as_deref()
                .is_none_or(|a| scope.agent_id() == Some(a))
            && self
                .session
                .as_ref()
                .is_none_or(|s| scope.session.as_ref() == Some(s))
    }
}

/// Section 9.3's push rule, which a backend compiles into the same statement as the read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushFilter {
    /// The bundle's caller: its effective principal string.
    pub caller: String,
    /// Authorities admitted for the caller's own records (`push_authorities`).
    pub own: Vec<Authority>,
    /// Authorities admitted for another principal's readable records
    /// (`push_foreign_authorities`).
    pub foreign: Vec<Authority>,
    /// Authorities admitted for a record with no project when the read names a project.
    pub unset_project: Vec<Authority>,
}

impl PushFilter {
    /// Whether the push admits a record: never when flagged; its authority listed in `own` or
    /// `foreign` by whose it is; and, when it has no project and `project` names one, also listed
    /// in `unset_project`.
    #[must_use]
    pub fn admits(
        &self,
        record_principal: &str,
        authority: Authority,
        record_project: Option<&str>,
        project: &ProjectMatch,
        flagged: bool,
    ) -> bool {
        let listed = if record_principal == self.caller {
            &self.own
        } else {
            &self.foreign
        };
        let named = !matches!(project, ProjectMatch::Any);
        !flagged
            && listed.contains(&authority)
            && (record_project.is_some() || !named || self.unset_project.contains(&authority))
    }
}

/// `list`'s only order: newest recorded first, then id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MemoryOrder {
    /// By the matching version's `recorded_at` descending, then id ascending.
    #[default]
    Recorded,
}

/// Where a list page ends: the last item's `recorded_at` and id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryCursor {
    /// The matching version's `recorded_at`.
    pub recorded_at: Millis,
    /// The record's id.
    pub id: String,
}

impl MemoryCursor {
    /// Whether an item at `(recorded_at, id)` comes after this cursor in [`MemoryOrder::Recorded`].
    #[must_use]
    pub fn precedes(&self, recorded_at: Millis, id: &str) -> bool {
        recorded_at < self.recorded_at || (recorded_at == self.recorded_at && id > self.id.as_str())
    }
}

/// `list`'s query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryList {
    /// The labels.
    pub scope: ScopeQuery,
    /// Only these classes; empty is every class.
    pub classes: Vec<MemoryClass>,
    /// Only records with all of these tags.
    pub tags: Vec<String>,
    /// Only these authorities; empty is every authority.
    pub authorities: Vec<Authority>,
    /// Section 9.3's rule, for a bundle.
    pub push: Option<PushFilter>,
    /// The instants.
    pub as_of: AsOf,
    /// Flagged, expired, now.
    pub flags: ReadFlags,
    /// The order.
    pub order: MemoryOrder,
    /// Continue after this item.
    pub after: Option<MemoryCursor>,
    /// 1 to [`MAX_MEMORY_LIST_LIMIT`].
    pub limit: u32,
}

/// A listed record: `subject` and no `text`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryMeta {
    /// The record.
    pub id: String,
    /// The matching version.
    pub record_version: u32,
    /// The class.
    pub class: MemoryClass,
    /// The scope.
    pub scope: MemoryScope,
    /// The subject.
    pub subject: String,
    /// Tags.
    pub tags: Vec<String>,
    /// Who may read it.
    pub access: AccessSet,
    /// Sensitivity.
    pub sensitivity: Sensitivity,
    /// Scan findings.
    pub flags: Vec<MemoryFlag>,
    /// The matching version's authority.
    pub authority: Authority,
    /// The writer's claim.
    pub origin: Origin,
    /// Validity start.
    pub valid_from: Millis,
    /// Validity end.
    pub valid_until: Option<Millis>,
    /// The matching version's `recorded_at`.
    pub recorded_at: Millis,
    /// Expiry.
    pub expires_at: Millis,
}

/// A list page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryPage {
    /// The items, in order.
    pub items: Vec<MemoryMeta>,
    /// Where to continue, when the page is full and more follow.
    pub next: Option<MemoryCursor>,
    /// Readable records in the query's scope left out because their body does not open.
    pub unreadable: u64,
}

/// `recall`'s query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecallQuery {
    /// The parsed query.
    pub query: MemoryQuery,
    /// The labels.
    pub scope: ScopeQuery,
    /// Only these classes; empty is every class.
    pub classes: Vec<MemoryClass>,
    /// Only records with all of these tags.
    pub tags: Vec<String>,
    /// Only these authorities; empty is every authority.
    pub authorities: Vec<Authority>,
    /// Section 9.3's rule, for a bundle.
    pub push: Option<PushFilter>,
    /// The instants.
    pub as_of: AsOf,
    /// Flagged, expired, now.
    pub flags: ReadFlags,
    /// 1 to [`MAX_RECALL_LIMIT`].
    pub limit: u32,
}

/// One recall hit. It carries a rank and **no score** (D70).
#[derive(Debug, Clone, PartialEq)]
pub struct RecallHit {
    /// From 1.
    pub rank: u32,
    /// The record at its matching version.
    pub record: MemoryRecord,
    /// Matches in `text`, marked `**`.
    pub snippet: String,
}

/// `recall`'s answer.
#[derive(Debug, Clone, PartialEq)]
pub struct RecallPage {
    /// Rank order (phase 5 section 9.2): BM25 over what the reader may read, at four places,
    /// descending; then the authority's tier ([`Authority::tier`]); then `recorded_at`
    /// descending; then id ascending.
    pub hits: Vec<RecallHit>,
    /// Matches whose body did not open, plus readable records in scope that are not indexed.
    pub unreadable: u64,
}

/// What a bundle leaves out of one class (section 9.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct LeftOutCounts {
    /// Readable, current, not flagged, and not admitted by the push rule.
    pub authority: u64,
    /// Readable, current and flagged.
    pub flagged: u64,
}

/// `left_out`'s answer, per class asked for.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LeftOut {
    /// The counts.
    pub by_class: BTreeMap<MemoryClass, LeftOutCounts>,
}

/// What a forget erases: the owner's records by id, or by one selector.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ForgetSelector {
    /// 1 to [`MAX_FORGET_IDS`] ids; others' records and absent ids are `not_found`.
    Ids(Vec<String>),
    /// Every record of this session.
    Session(String),
    /// Every record of this project.
    Project(String),
    /// Every record whose first version was recorded before this instant.
    Before(Millis),
}

/// `forget`'s request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Forget {
    /// The caller's effective principal: only its records are erased.
    pub owner: String,
    /// The legacy principals `owner` stands for (phase 5 section 4.6, one way), filled only by
    /// the host: their records are the owner's own.
    pub equivalents: Vec<String>,
    /// What to erase.
    pub selector: ForgetSelector,
    /// The command context's clock.
    pub at: Millis,
    /// The call's trace id.
    pub trace_id: Option<String>,
}

/// Whether a forget's WAL is clean.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WalState {
    /// Every step finished.
    Clean,
    /// Keys are destroyed and the rest waits for roll-forward (`MEMORY_ERASURE_PENDING`).
    Pending,
}

/// `forget`'s receipt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForgetReceipt {
    /// How many records were erased.
    pub erased: u64,
    /// At most [`MAX_FORGET_IDS`] of them.
    pub ids: Vec<String>,
    /// Requested ids that were not the owner's live records.
    pub not_found: Vec<String>,
    /// The WAL.
    pub wal: WalState,
}

/// `sweep`'s request (section 8.8).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sweep {
    /// The command context's clock.
    pub now: Millis,
    /// 1 to [`MAX_SWEEP_LIMIT`] records.
    pub limit: u32,
    /// `purge_after_days` per class.
    pub retention: Retention,
}

/// `sweep`'s receipt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SweepReceipt {
    /// Purged now.
    pub purged: u64,
    /// Still past their purge date.
    pub remaining: u64,
}

/// `reindex`'s receipt (section 5.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReindexReceipt {
    /// Records indexed again.
    pub reindexed: u64,
    /// Rows that did not open, left with `indexed = 0`.
    pub unreadable: u64,
    /// Orphan keys counted.
    pub orphans: u64,
    /// Orphan keys removed: 0 unless asked.
    pub orphans_removed: u64,
}

/// `backup`'s receipt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupReceipt {
    /// `<dest>/memory.sqlite3`, or the backend's own file.
    pub file: PathBuf,
    /// Its size.
    pub bytes: u64,
}

/// The key file's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum KeyFileState {
    /// It belongs to this database.
    Present,
    /// It does not exist (`MEMORY_KEYS_MISSING`).
    Missing,
    /// It belongs to another database or is not a key file (`MEMORY_KEYS_MISMATCH`).
    Mismatch,
}

/// `key_status`'s answer (phase 3 section 5.4, phase 6 section 3.1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyStatus {
    /// The file (for key-file backends; `Present` for epoch backends while their keyring opens).
    pub file: KeyFileState,
    /// Destroyed markers whose roll-forward has not finished.
    pub unsettled: u64,
    /// Destroyed markers.
    pub destroyed: u64,
    /// Keys with no row.
    pub orphans: u64,
    /// Rows with no key entry.
    pub absent: u64,
    /// Epoch key state for backends that encrypt under rotating epochs (phase 6 section 3.1).
    pub epochs: Option<KeyEpochStatus>,
}

/// A change's kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MemoryChangeKind {
    /// A record was created.
    Created,
    /// A record took an observation.
    Observed,
    /// A version was closed by an invalidation or a supersede.
    Invalidated,
    /// A person confirmed a record.
    Confirmed,
    /// A forget erased a record.
    Erased,
    /// A sweep or a write purged a record.
    Purged,
}

impl MemoryChangeKind {
    /// Every change kind.
    pub const ALL: [Self; 6] = [
        Self::Created,
        Self::Observed,
        Self::Invalidated,
        Self::Confirmed,
        Self::Erased,
        Self::Purged,
    ];

    /// The wire spelling.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Observed => "observed",
            Self::Invalidated => "invalidated",
            Self::Confirmed => "confirmed",
            Self::Erased => "erased",
            Self::Purged => "purged",
        }
    }

    /// The change kind spelled `text`, or `None`.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| k.as_str() == text)
    }
}

/// One memory revision. No text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryChange {
    /// The revision, from 1, its own sequence.
    pub rev: Rev,
    /// What happened.
    pub kind: MemoryChangeKind,
    /// The record.
    pub id: String,
    /// The record's version after the change (its last, for an erase or purge).
    pub record_version: u32,
    /// The writing call's trace id.
    pub trace_id: Option<String>,
    /// Principal that wrote this change (for sealed trace redaction, #3406).
    pub principal: Option<String>,
    /// When.
    pub at: Millis,
}

/// `usage`'s answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MemoryUsage {
    /// The owner's stored records.
    pub stored_records: u64,
    /// The owner's stored bytes.
    pub stored_bytes: u64,
    /// Writes by the pair since the instant.
    pub writes: u64,
    /// Bytes written by the pair since the instant.
    pub bytes: u64,
}

/// Counts of one class by state (section 4.2), each record in one state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ClassCounts {
    /// Valid now, not expired, not flagged.
    pub live: u64,
    /// Valid now, not expired, flagged.
    pub flagged: u64,
    /// `valid_from` after now.
    pub not_yet_valid: u64,
    /// `valid_until` at or before now.
    pub invalidated: u64,
    /// `expires_at` at or before now.
    pub expired: u64,
    /// Live or flagged, and expiring within the window.
    pub expiring_soon: u64,
}

/// `counts`' answer over what the reader can read.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct MemoryCounts {
    /// Per class.
    pub by_class: BTreeMap<MemoryClass, ClassCounts>,
    /// Readable records whose body does not open, or that are not indexed.
    pub unreadable: u64,
}

impl MemoryCounts {
    /// Every counted record.
    #[must_use]
    pub fn total(&self) -> u64 {
        self.by_class
            .values()
            .map(|c| c.live + c.flagged + c.not_yet_valid + c.invalidated + c.expired)
            .sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_wire_enums_round_trip_and_reject_unknown() {
        for r in InvalidationReason::ALL {
            assert_eq!(InvalidationReason::parse(r.as_str()), Some(r));
        }
        assert_eq!(InvalidationReason::parse("unknown"), None);

        for k in MemoryChangeKind::ALL {
            assert_eq!(MemoryChangeKind::parse(k.as_str()), Some(k));
        }
        assert_eq!(MemoryChangeKind::parse("unknown"), None);

        for s in Sensitivity::ALL {
            assert_eq!(Sensitivity::parse(s.as_str()), Some(s));
            assert_eq!(
                serde_json::to_value(s).unwrap(),
                serde_json::Value::String(s.as_str().to_owned())
            );
        }
        assert_eq!(Sensitivity::parse("unknown"), None);
    }

    #[test]
    fn renew_caps_at_max_ttl_and_never_shortens_expiry() {
        let renew = Renew {
            ttl_ms: 30 * DAY_MS,
            max_ttl_ms: 20 * DAY_MS,
        };
        // Capped by first_recorded_at + max_ttl_ms.
        assert_eq!(
            renew.extended_expiry(10 * DAY_MS, 0, 5 * DAY_MS),
            20 * DAY_MS
        );
        // Never shortens an expiry already past the cap.
        assert_eq!(
            renew.extended_expiry(25 * DAY_MS, 0, 5 * DAY_MS),
            25 * DAY_MS
        );
    }

    #[test]
    fn quota_checks_storage_then_rate_and_retry_floor() {
        let quota = Quota {
            writes_per_hour: 2,
            bytes_per_hour: 100,
            stored_records: 5,
            stored_bytes: 500,
        };
        let ok = MemoryUsage {
            stored_records: 5,
            stored_bytes: 500,
            writes: 2,
            bytes: 100,
        };
        // Under limits: oldest_prior closure must not be called.
        assert_eq!(
            quota.check::<StoreError>(&ok, 10_000, || panic!("should not query oldest")),
            Ok(())
        );

        // Storage checked in order: stored_records before stored_bytes, without querying oldest.
        let over_both_storage = MemoryUsage {
            stored_records: 6,
            stored_bytes: 600,
            ..ok
        };
        assert_eq!(
            quota.check::<StoreError>(&over_both_storage, 10_000, || {
                panic!("should not query oldest")
            }),
            Err(StoreError::QuotaExceeded {
                limit: QuotaLimit::StoredRecords,
                retry_after_ms: None,
            })
        );
        let over_bytes = MemoryUsage {
            stored_bytes: 501,
            ..ok
        };
        assert_eq!(
            quota.check::<StoreError>(&over_bytes, 10_000, || panic!("should not query oldest")),
            Err(StoreError::QuotaExceeded {
                limit: QuotaLimit::StoredBytes,
                retry_after_ms: None,
            })
        );

        // Rate checked in order: writes_per_hour before bytes_per_hour, retry floored at 1 ms.
        let over_writes = MemoryUsage { writes: 3, ..ok };
        assert_eq!(
            quota.check::<StoreError>(&over_writes, 20_000, || Ok(Some(10_000))),
            Err(StoreError::QuotaExceeded {
                limit: QuotaLimit::WritesPerHour,
                retry_after_ms: Some(u64::try_from(HOUR_MS - 10_000).unwrap()),
            })
        );
        // Missing or expired oldest_prior floors retry_after_ms at 1.
        let over_rate_bytes = MemoryUsage { bytes: 101, ..ok };
        assert_eq!(
            quota.check::<StoreError>(&over_rate_bytes, 20_000, || Ok(None)),
            Err(StoreError::QuotaExceeded {
                limit: QuotaLimit::BytesPerHour,
                retry_after_ms: Some(1),
            })
        );
        assert_eq!(
            quota.check::<StoreError>(&over_rate_bytes, 20_000 + HOUR_MS, || Ok(Some(10_000))),
            Err(StoreError::QuotaExceeded {
                limit: QuotaLimit::BytesPerHour,
                retry_after_ms: Some(1),
            })
        );
    }
}
