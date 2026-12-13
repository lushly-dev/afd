//! The store's error model (phase 2 specification section 3.1, phase 3 section 5.2).

use std::fmt;

/// Why a store call failed. The host maps each variant to the SDK's `HostError` (section 3.3).
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum StoreError {
    /// A compare-and-set or a revision check failed and nothing was written. `current` is the
    /// current content hash, or the current revision for [`crate::Expect::Rev`] and `applied`,
    /// when there is one.
    Conflict {
        /// What the store holds now.
        current: Option<String>,
    },
    /// The target of a delete does not exist.
    NotFound,
    /// A lock wait ran past `store.lock_timeout_ms`. Retryable.
    Busy,
    /// The call is malformed or breaks a rule; the reason says which. Envelope refusals
    /// (`STORE_PROVENANCE_REQUIRED`) and query errors are this variant.
    Invalid(String),
    /// A size cap was exceeded (a document, a record, a batch).
    TooLarge(String),
    /// The stored data is not what this store wrote.
    Corrupt(String),
    /// The operating system or the database failed.
    Io(String),
    /// The store on disk is newer than this build serves (`STORE_VERSION_UNSUPPORTED`).
    VersionUnsupported {
        /// The schema version found on disk.
        found: u32,
        /// The newest schema version this build serves.
        supported: u32,
    },
    /// A memory write met a limit of its quota (`MEMORY_QUOTA_EXCEEDED`, phase 3 section 8.11)
    /// and wrote nothing. Retryable when the limit is a rate.
    QuotaExceeded {
        /// Which limit.
        limit: crate::memory::QuotaLimit,
        /// When a rate limit will admit the write again; `None` for the stored limits.
        retry_after_ms: Option<u64>,
    },
    /// The memory store has not been written yet; reads answer this and create nothing.
    NotProvisioned,
    /// The memory database is provisioned and its key file does not exist
    /// (`MEMORY_KEYS_MISSING`, section 5.4).
    KeysMissing,
    /// The key file belongs to another database, is not a key file, or exists without its
    /// database (`MEMORY_KEYS_MISMATCH`).
    KeysMismatch,
    /// A readable record's key entry is absent (`MEMORY_KEY_ABSENT`).
    KeyAbsent {
        /// The record.
        id: String,
    },
    /// A readable record's sealed blob does not open (`MEMORY_SEAL_INVALID`).
    SealInvalid {
        /// The record.
        id: String,
    },
    /// A memory query matches more readable records than recall ranks
    /// (`MEMORY_QUERY_TOO_BROAD`, phase 5 section 9.2); nothing was returned.
    QueryTooBroad {
        /// The most readable matches a recall ranks.
        limit: u64,
    },
    /// A declared kind's lane is not the declaration's (`RECORD_LANE_STALE`, records host
    /// specification sections 2 and 13): the declaration changed, records predate it, a record
    /// was written while the kind was undeclared, or a rebuild is under way. Nothing was read or
    /// written.
    LaneStale,
    /// A put would change the wording of a standing record (`RECORD_WORDING_FIXED`, section
    /// 4.3); nothing was written.
    WordingFixed,
    /// A match, or a ranked find, of a kind that holds more postings than a match reads
    /// (`RECORD_QUERY_TOO_BROAD`, section 8.2): the kind as a whole is past its matching size,
    /// whoever calls and whatever it asks. Nothing was returned.
    LaneTooBroad {
        /// The most postings a kind may hold for a match to read it.
        limit: u64,
    },
    /// A put's evidence is not acceptable (`RECORD_EVIDENCE_INVALID`, sections 4.2 and 13): its
    /// shape breaks a rule, or the document it cites is absent, not readable by the writer or
    /// stored with another content hash, without saying which of those three. The reason names
    /// the rule and never a value. Nothing was written.
    EvidenceInvalid(String),
    /// A declared put named an access-inheritance target (`LaneWrite::inherit_access_from`, D169,
    /// #3417) whose shape breaks a rule or which is absent or not readable by the writer, without
    /// saying which of those two (`RECORD_ACCESS_TARGET_INVALID`). Nothing was written.
    AccessTargetInvalid(String),
    /// A declared put would leave its principal past a limit of the records write quota and
    /// would add to its use of that limit (`RECORD_QUOTA_EXCEEDED`, records host specification
    /// section 4.2, D212). Nothing was written.
    RecordQuotaExceeded {
        /// Which limit.
        limit: crate::lane::RecordQuotaLimit,
    },
    /// The backend cannot be reached or lost its connection (`STORE_UNAVAILABLE`, phase 6
    /// section 3.1); the request fails closed.
    Unavailable {
        /// Whether the caller may retry.
        retryable: bool,
    },
    /// The space is frozen for a move (`SPACE_MOVING`, phase 6 sections 3.1 and 6.3); writes,
    /// forget and erase are refused while reads continue. Retryable.
    Frozen,
    /// The space has moved and this store is retired (`SPACE_MOVED`, phase 6 sections 3.1 and
    /// 6.3); every read and write is refused.
    Retired {
        /// Target backend instance id, when known (operator detail only).
        to: Option<String>,
    },
    /// The backend's schema version does not match what this build serves
    /// (`STORE_SCHEMA_OUTDATED` / `STORE_SCHEMA_TOO_NEW`, phase 6 sections 3.1 and 4.10).
    SchemaMismatch {
        /// The schema version found in the backend.
        found: u32,
        /// The schema version this build serves.
        supported: u32,
    },
    /// A row's epoch key is destroyed or absent (`KEYRING_EPOCH_MISSING`, phase 6 sections 3.1
    /// and 4.7).
    EpochMissing {
        /// The missing epoch number.
        epoch: u64,
    },
    /// An epoch destruction was refused because rows still reference it (`KEYRING_EPOCH_IN_USE`,
    /// phase 6 sections 3.1 and 4.7).
    EpochInUse {
        /// The epoch that cannot be destroyed yet.
        epoch: u64,
        /// How many rows still reference `epoch`.
        rows: u64,
    },
    /// This backend does not support the requested operation (e.g. epoch rotation on the
    /// embedded backend, phase 6 section 3.1).
    Unsupported(String),
    /// The store holds rows of a retired shape version (`WORKSPACE_MIGRATION_REQUIRED`, the
    /// phase 7 specification section 1.4; D259): `umbel workspace migrate` moves it to the one
    /// version this build reads. Nothing was read or written.
    MigrationRequired(String),
    /// The store holds what a newer build wrote (a line of a newer version): the operator
    /// upgrades. The message names the upgrade. Nothing was read or written.
    UpgradeRequired(String),
}

impl StoreError {
    /// An [`StoreError::Invalid`] from anything printable.
    pub fn invalid(reason: impl fmt::Display) -> Self {
        Self::Invalid(reason.to_string())
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict { current: Some(c) } => write!(f, "conflict: the store holds {c}"),
            Self::Conflict { current: None } => write!(f, "conflict: nothing is stored there"),
            Self::NotFound => write!(f, "not found"),
            Self::Busy => write!(f, "busy: a lock wait ran past the lock timeout"),
            Self::Invalid(reason) => write!(f, "invalid: {reason}"),
            Self::TooLarge(reason) => write!(f, "too large: {reason}"),
            Self::Corrupt(reason) => write!(f, "corrupt: {reason}"),
            Self::Io(reason) => write!(f, "i/o: {reason}"),
            Self::VersionUnsupported { found, supported } => write!(
                f,
                "the store is version {found}; this build serves up to version {supported}"
            ),
            Self::QuotaExceeded {
                limit,
                retry_after_ms,
            } => {
                write!(f, "the memory quota's {} is reached", limit.as_str())?;
                match retry_after_ms {
                    Some(ms) => write!(f, "; retry after {ms} ms"),
                    None => Ok(()),
                }
            }
            Self::NotProvisioned => write!(f, "the memory store has not been written yet"),
            Self::KeysMissing => write!(f, "the memory key file is missing"),
            Self::KeysMismatch => write!(f, "the memory key file does not belong to this store"),
            Self::KeyAbsent { id } => write!(f, "the key of memory record {id} is absent"),
            Self::SealInvalid { id } => write!(f, "memory record {id} does not open"),
            Self::QueryTooBroad { limit } => write!(
                f,
                "the query matches more than {limit} readable records; narrow it"
            ),
            Self::LaneStale => write!(f, "the lane is being rebuilt or must be rebuilt"),
            Self::WordingFixed => write!(
                f,
                "the wording of a standing record never changes; write a new record"
            ),
            Self::LaneTooBroad { limit } => {
                write!(
                    f,
                    "the kind holds more than {limit} postings, past what a match reads"
                )
            }
            Self::EvidenceInvalid(rule) => write!(f, "the evidence is not acceptable: {rule}"),
            Self::AccessTargetInvalid(rule) => {
                write!(f, "the access target is not acceptable: {rule}")
            }
            Self::RecordQuotaExceeded { limit } => write!(
                f,
                "the writer's records quota's {} is reached for this kind; nothing was written",
                limit.as_str()
            ),
            Self::Unavailable { .. } => write!(f, "the store backend is unavailable"),
            Self::Frozen => write!(f, "the space is frozen for a move; retry after the move"),
            Self::Retired { to: Some(target) } => {
                write!(
                    f,
                    "the space has moved to `{target}` and this store is retired"
                )
            }
            Self::Retired { to: None } => {
                write!(f, "the space has moved and this store is retired")
            }
            Self::SchemaMismatch { found, supported } => write!(
                f,
                "the backend schema is version {found}; this build requires version {supported}"
            ),
            Self::EpochMissing { epoch } => {
                write!(f, "epoch {epoch}'s key is missing or destroyed")
            }
            Self::EpochInUse { epoch, rows } => write!(
                f,
                "epoch {epoch} cannot be destroyed while {rows} row(s) still reference it"
            ),
            Self::Unsupported(reason) => write!(f, "unsupported: {reason}"),
            Self::MigrationRequired(what) => write!(
                f,
                "{what}, which this umbel no longer reads; run `umbel workspace migrate backup=<dir>`"
            ),
            Self::UpgradeRequired(what) => f.write_str(what),
        }
    }
}

impl std::error::Error for StoreError {}

/// A store call's result.
pub type Result<T, E = StoreError> = std::result::Result<T, E>;
