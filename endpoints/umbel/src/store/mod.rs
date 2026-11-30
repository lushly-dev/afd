//! The host's stores: one SQLite store and one tantivy index per space, opened on first use and
//! shared by every call of this process (phase 2 specification, section 3.2). Several processes
//! may open one space's stores at once; nothing here is request state.

use std::sync::Arc;

#[cfg(feature = "store-embedded")]
use afd::CommandError;
use umbel_store::StoreError;

#[cfg(feature = "store-embedded")]
mod embedded;
#[cfg(feature = "store-embedded")]
pub(crate) use embedded::Stores;

/// Run synchronous store or host-state I/O on Tokio's blocking pool with
/// [`umbel_store::blocking::in_blocking`] set so `umbel_store::blocking::check()` admits it.
pub(crate) fn store_blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> tokio::task::JoinHandle<T> {
    tokio::task::spawn_blocking(move || umbel_store::blocking::in_blocking(work))
}

/// Run synchronous store or host-state setup off any active Tokio worker thread (spawning a
/// scoped OS thread with [`umbel_store::blocking::in_blocking`] when called from a Tokio task, or
/// running directly otherwise).
///
/// On a multi-thread runtime it runs `work` under `block_in_place`, so the worker hands its other
/// tasks to the rest of the pool instead of stalling them; on a current-thread runtime (a test,
/// a CLI command), where that is not allowed, it runs on a scoped thread and waits for it.
pub(crate) fn run_off_runtime<T: Send>(work: impl FnOnce() -> T + Send) -> T {
    let handle = tokio::runtime::Handle::try_current();
    if let Ok(handle) = &handle
        && !umbel_store::blocking::is_in_blocking()
        && handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread
    {
        return tokio::task::block_in_place(|| umbel_store::blocking::in_blocking(work));
    }
    if handle.is_ok() && !umbel_store::blocking::is_in_blocking() {
        std::thread::scope(|scope| {
            scope
                .spawn(|| umbel_store::blocking::in_blocking(work))
                .join()
                .unwrap_or_else(|panic| std::panic::resume_unwind(panic))
        })
    } else {
        umbel_store::blocking::in_blocking(work)
    }
}

/// One space's stores as the services use them: the trait handles, and under the embedded backend
/// its concrete types, which `store-backup`, `store-doctor` and WAL truncation need.
pub(crate) struct SpaceStores {
    pub(crate) documents: Arc<dyn umbel_store::DocumentStore>,
    pub(crate) graph: Arc<dyn umbel_store::GraphStore>,
    pub(crate) index: Arc<dyn umbel_store::SearchIndex>,
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    pub(crate) memory: Arc<dyn umbel_store::MemoryStore>,
    #[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
    pub(crate) admin: Arc<dyn umbel_store::StoreAdmin>,
    #[cfg(feature = "store-embedded")]
    pub(crate) sqlite: Arc<umbel_store_embedded::SqliteStore>,
    #[cfg(feature = "store-embedded")]
    pub(crate) tantivy: Arc<umbel_store_embedded::TantivyIndex>,
    /// The memory store (phase 3): opens nothing until the first write.
    #[cfg(feature = "store-embedded")]
    pub(crate) sqlite_memory: Arc<umbel_store_embedded::SqliteMemoryStore>,
}

/// A build without a backend has no stores: every open fails, and no grant reaches it.
#[cfg(not(feature = "store-embedded"))]
pub(crate) struct Stores;

#[cfg(not(feature = "store-embedded"))]
impl Stores {
    pub(crate) fn new(_workspace: Arc<crate::workspace::Workspace>) -> Self {
        Self
    }

    pub(crate) fn space(&self, _space: &str) -> Result<Arc<SpaceStores>, StoreError> {
        Err(StoreError::Io(
            "this build of umbel links no store backend (feature store-embedded)".to_owned(),
        ))
    }

    #[allow(dead_code)]
    pub(crate) fn memory(
        &self,
        _space: &str,
    ) -> Result<Arc<dyn umbel_store::MemoryStore>, StoreError> {
        Err(StoreError::Io(
            "this build of umbel links no store backend (feature store-embedded)".to_owned(),
        ))
    }
}

/// Whether this build links a store backend. Without one every store grant is
/// `PLUGIN_GRANT_UNAVAILABLE` and the `store-*` commands are absent.
pub(crate) const AVAILABLE: bool = cfg!(feature = "store-embedded");

/// The grants that read or write the stores or files (phase 2 specification, section 3.3).
pub const STORE_GRANTS: &[&str] = &[
    "content",
    "content_write",
    "documents",
    "documents_write",
    "records",
    "records_write",
    "index",
    "index_write",
    "graph",
    "graph_write",
    "memory",
    "memory_write",
];

/// `STORE_*` codes of the store built-ins and of the host's refusals.
pub mod codes {
    /// A write outside the instance's `allow` entries, a derivation read without `store-write`,
    /// or `as_reader` where it is refused.
    pub const STORE_WRITE_NOT_ALLOWED: &str = "STORE_WRITE_NOT_ALLOWED";
    /// The store refused an envelope without an origin, an access set or a sensitivity.
    pub const STORE_PROVENANCE_REQUIRED: &str = "STORE_PROVENANCE_REQUIRED";
    /// A compare-and-set or revision check failed.
    pub const STORE_CONFLICT: &str = "STORE_CONFLICT";
    /// A lock wait, or the wait for a turn at the stores (`store.max_connections`, D204), ran past
    /// `store.lock_timeout_ms`.
    pub const STORE_BUSY: &str = "STORE_BUSY";
    /// The stored data is not what the store wrote.
    pub const STORE_CORRUPT: &str = "STORE_CORRUPT";
    /// The operating system or the database failed.
    pub const STORE_IO: &str = "STORE_IO";
    /// The store on disk is newer than this build serves.
    pub const STORE_VERSION_UNSUPPORTED: &str = "STORE_VERSION_UNSUPPORTED";
    /// This build links no store backend.
    pub const STORE_UNAVAILABLE: &str = "STORE_UNAVAILABLE";
    /// A destination that must not exist already does.
    pub const STORE_BACKUP_EXISTS: &str = "STORE_BACKUP_EXISTS";
    /// A backup's file is missing, unreadable, or not the size or digest its manifest gives, or
    /// the manifest names what the backup could not hold (D214).
    pub const STORE_BACKUP_DAMAGED: &str = "STORE_BACKUP_DAMAGED";
    /// A backup's manifest version is one this build does not restore.
    pub const STORE_BACKUP_UNSUPPORTED: &str = "STORE_BACKUP_UNSUPPORTED";
    /// A restore's target already holds a file it would write.
    pub const STORE_RESTORE_NOT_EMPTY: &str = "STORE_RESTORE_NOT_EMPTY";
    /// A store backup is of another space than the restore names.
    pub const STORE_RESTORE_SPACE_MISMATCH: &str = "STORE_RESTORE_SPACE_MISMATCH";
    /// A check of the restored stores did not pass (a warning).
    pub const STORE_RESTORE_CHECK: &str = "STORE_RESTORE_CHECK";
    /// A restored backup's index is of a retired schema and was left out (a warning).
    pub const STORE_RESTORE_INDEX_RETIRED: &str = "STORE_RESTORE_INDEX_RETIRED";
    /// A workspace restore ran under another `umbel.toml` than its backup was taken under (a
    /// warning).
    pub const WORKSPACE_RESTORE_CONFIG_CHANGED: &str = "WORKSPACE_RESTORE_CONFIG_CHANGED";
    /// A space directory with stores that `umbel.toml` no longer declares was left out of a
    /// workspace backup (a warning).
    pub const WORKSPACE_BACKUP_UNDECLARED: &str = "WORKSPACE_BACKUP_UNDECLARED";
    /// A memory write met its quota (phase 3 section 8.11).
    pub const MEMORY_QUOTA_EXCEEDED: &str = "MEMORY_QUOTA_EXCEEDED";
    /// The memory key file does not exist (phase 3 section 5.4).
    pub const MEMORY_KEYS_MISSING: &str = "MEMORY_KEYS_MISSING";
    /// The memory key file is another database's, or not a key file.
    pub const MEMORY_KEYS_MISMATCH: &str = "MEMORY_KEYS_MISMATCH";
    /// A readable record's key entry is absent.
    pub const MEMORY_KEY_ABSENT: &str = "MEMORY_KEY_ABSENT";
    /// A readable record's sealed blob does not open.
    pub const MEMORY_SEAL_INVALID: &str = "MEMORY_SEAL_INVALID";
    /// A memory query matches more readable records than recall ranks (phase 5 section 9.2).
    pub const MEMORY_QUERY_TOO_BROAD: &str = "MEMORY_QUERY_TOO_BROAD";
    /// The memory key file is never part of a `store-backup` copy (a warning).
    pub const MEMORY_KEYS_NOT_BACKED_UP: &str = "MEMORY_KEYS_NOT_BACKED_UP";
    /// A write, forget or erase during a move's freeze (phase 6 section 7.4).
    pub const SPACE_MOVING: &str = "SPACE_MOVING";
    /// A retired source space after a move (phase 6 section 7.4).
    pub const SPACE_MOVED: &str = "SPACE_MOVED";
    /// The backend's schema is newer than this build serves (phase 6 section 4.10).
    pub const STORE_SCHEMA_TOO_NEW: &str = "STORE_SCHEMA_TOO_NEW";
    /// The backend's schema is older than this build requires (phase 6 section 4.10).
    pub const STORE_SCHEMA_OUTDATED: &str = "STORE_SCHEMA_OUTDATED";
    /// A row's epoch key is destroyed or absent (phase 6 section 7.4).
    pub const KEYRING_EPOCH_MISSING: &str = "KEYRING_EPOCH_MISSING";
    /// An epoch destruction refused because rows still reference it (phase 6 section 7.4).
    pub const KEYRING_EPOCH_IN_USE: &str = "KEYRING_EPOCH_IN_USE";
}

/// The record lane's codes and their messages (the records host specification, section 13). No
/// message holds a record's text or a key's value. Only a build with a store backend serves the
/// lane, so only that build uses them all.
#[cfg_attr(not(feature = "store-embedded"), allow(dead_code))]
pub(crate) mod records {
    /// A lane service on a kind the instance's manifest does not declare.
    pub(crate) const RECORD_KIND_NOT_DECLARED: &str = "RECORD_KIND_NOT_DECLARED";
    /// A put of a declared record with no effective principal.
    pub(crate) const RECORD_PRINCIPAL_REQUIRED: &str = "RECORD_PRINCIPAL_REQUIRED";
    /// A value at a text pointer or a key pointer that the declaration does not admit.
    pub(crate) const RECORD_FIELD_INVALID: &str = "RECORD_FIELD_INVALID";
    /// A put that would change the wording of a standing record.
    pub(crate) const RECORD_WORDING_FIXED: &str = "RECORD_WORDING_FIXED";
    /// The kind's lane is being rebuilt or must be rebuilt.
    pub(crate) const RECORD_LANE_STALE: &str = "RECORD_LANE_STALE";
    /// A find that breaks a rule of section 7.
    pub(crate) const RECORD_QUERY_INVALID: &str = "RECORD_QUERY_INVALID";
    /// A ranked find whose counts pass the most postings one call counts.
    pub(crate) const RECORD_QUERY_TOO_BROAD: &str = "RECORD_QUERY_TOO_BROAD";
    /// `record_get` or `record_list` on a standing kind: neither returns a label.
    pub(crate) const RECORD_KIND_STANDING: &str = "RECORD_KIND_STANDING";
    /// `record_put_cited` or `record_decide` on a kind without standing.
    pub(crate) const RECORD_KIND_NOT_STANDING: &str = "RECORD_KIND_NOT_STANDING";
    /// A put's evidence breaks a rule of its shape, or cites a document that is absent, not
    /// readable by the writer or stored with another content hash.
    pub(crate) const RECORD_EVIDENCE_INVALID: &str = "RECORD_EVIDENCE_INVALID";
    /// A declared put named an access-inheritance target that is malformed, undeclared, absent,
    /// or not readable by the writer (D169, #3417).
    pub(crate) const RECORD_ACCESS_TARGET_INVALID: &str = "RECORD_ACCESS_TARGET_INVALID";
    /// A decision on standing, or a mark, outside a call a person decided.
    pub(crate) const RECORD_DECISION_NOT_GATED: &str = "RECORD_DECISION_NOT_GATED";
    /// A decision on standing, or a mark, by a caller who is not the space's person.
    pub(crate) const RECORD_DECISION_NOT_THE_PERSON: &str = "RECORD_DECISION_NOT_THE_PERSON";
    /// A document put into a collection named as the person's own is not its file on disk.
    pub(crate) const STORE_OWN_SOURCE_MISMATCH: &str = "STORE_OWN_SOURCE_MISMATCH";
    /// A mark on a document that lies where commands write files, or is not its file on disk.
    pub(crate) const STORE_OWN_MARK_REFUSED: &str = "STORE_OWN_MARK_REFUSED";
    /// A probes file is missing, too large, invalid against `record-probes.v1.json`, or names
    /// another space, plugin or kind.
    pub(crate) const RECORD_PROBES_INVALID: &str = "RECORD_PROBES_INVALID";
    /// A declared put past its writer's records write quota (D212): nothing was written.
    pub(crate) const RECORD_QUOTA_EXCEEDED: &str = "RECORD_QUOTA_EXCEEDED";
    /// No model is configured for the space, or its model did not load.
    pub(crate) const RECORD_MODEL_UNAVAILABLE: &str = "RECORD_MODEL_UNAVAILABLE";

    /// `RECORD_LANE_STALE`'s message for `kind`.
    #[must_use]
    pub(crate) fn stale_message(kind: &str) -> String {
        format!("the lane of {kind} is being rebuilt or must be rebuilt")
    }
}

/// The SDK's `HostError` for a store failure (specification section 3.3).
pub(crate) fn host_error(error: StoreError) -> umbel_sdk::HostError {
    use umbel_sdk::HostError;
    match error {
        StoreError::Conflict { current } => HostError::Conflict { current },
        StoreError::NotFound => HostError::NotFound("nothing is stored there".to_owned()),
        StoreError::Busy => {
            HostError::Busy(
                "a lock wait, or the wait for a store connection (store.max_connections), ran past store.lock_timeout_ms; retry"
                    .to_owned(),
            )
        }
        StoreError::Invalid(reason) => HostError::Invalid(reason),
        StoreError::TooLarge(reason) => HostError::TooLarge(reason),
        StoreError::Corrupt(reason) => HostError::Corrupt(reason),
        StoreError::Io(reason) => HostError::Io(reason),
        other @ StoreError::VersionUnsupported { .. } => {
            HostError::Io(format!("{} ({})", codes::STORE_VERSION_UNSUPPORTED, other))
        }
        StoreError::QuotaExceeded {
            limit,
            retry_after_ms,
        } => HostError::QuotaExceeded {
            limit,
            retry_after_ms,
        },
        StoreError::NotProvisioned => HostError::NotProvisioned,
        StoreError::KeysMissing => HostError::KeysMissing,
        StoreError::KeysMismatch => HostError::KeysMismatch,
        StoreError::KeyAbsent { id } => HostError::KeyAbsent { id },
        StoreError::SealInvalid { id } => HostError::SealInvalid { id },
        StoreError::QueryTooBroad { limit } => HostError::QueryTooBroad { limit },
        // The record lane's refusals (the records host specification, section 13): the message
        // begins with the code. A lane service names the kind of a stale lane itself.
        other @ StoreError::LaneStale => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_LANE_STALE))
        }
        other @ StoreError::WordingFixed => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_WORDING_FIXED))
        }
        other @ StoreError::LaneTooBroad { .. } => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_QUERY_TOO_BROAD))
        }
        other @ StoreError::EvidenceInvalid(_) => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_EVIDENCE_INVALID))
        }
        other @ StoreError::AccessTargetInvalid(_) => HostError::Invalid(format!(
            "{}: {other}",
            records::RECORD_ACCESS_TARGET_INVALID
        )),
        // Memory's `MEMORY_QUOTA_EXCEEDED` is its own variant; the record lane's refusals are
        // `Invalid`, code first, and this one names the limit (D212).
        other @ StoreError::RecordQuotaExceeded { .. } => {
            HostError::Invalid(format!("{}: {other}", records::RECORD_QUOTA_EXCEEDED))
        }
        StoreError::Frozen => HostError::Busy(format!(
            "{}: the space is frozen for a move",
            codes::SPACE_MOVING
        )),
        // Section 7.3/7.4: backend names and epochs are operator-only; never leak `to` or `epoch`
        // to plugins through `HostError`.
        StoreError::Retired { .. } => HostError::Io(format!(
            "{}: the space has moved and this store is retired",
            codes::SPACE_MOVED
        )),
        StoreError::Unavailable { retryable: true } => HostError::Busy(format!(
            "{}: the store backend is unavailable",
            codes::STORE_UNAVAILABLE
        )),
        StoreError::Unavailable { retryable: false } => HostError::Io(format!(
            "{}: the store backend is unavailable",
            codes::STORE_UNAVAILABLE
        )),
        other @ StoreError::SchemaMismatch { found, supported } => {
            let code = if found > supported {
                codes::STORE_SCHEMA_TOO_NEW
            } else {
                codes::STORE_SCHEMA_OUTDATED
            };
            HostError::Io(format!("{code} ({other})"))
        }
        StoreError::EpochMissing { .. } => HostError::Io(format!(
            "{}: a required epoch key is missing or destroyed",
            codes::KEYRING_EPOCH_MISSING
        )),
        StoreError::EpochInUse { .. } => HostError::Invalid(format!(
            "{}: the epoch is still in use",
            codes::KEYRING_EPOCH_IN_USE
        )),
        StoreError::Unsupported(_) => {
            HostError::Invalid("this store backend does not support this operation".to_owned())
        }
        other => HostError::Io(other.to_string()),
    }
}

/// Strip operator-only details (backend instance names, epoch numbers, backend diagnostics) from a
/// [`StoreError`] that crosses the plugin boundary directly (e.g. an [`umbel_store::IndexWriterSession`]
/// method after the session has already opened; phase 6 sections 7.3 and 7.4).
pub(crate) fn sanitize_store_error(error: StoreError) -> StoreError {
    match error {
        StoreError::Retired { .. } => StoreError::Retired { to: None },
        StoreError::EpochMissing { .. } => StoreError::Io(format!(
            "{}: a required epoch key is missing or destroyed",
            codes::KEYRING_EPOCH_MISSING
        )),
        StoreError::EpochInUse { .. } => StoreError::Invalid(format!(
            "{}: the epoch is still in use",
            codes::KEYRING_EPOCH_IN_USE
        )),
        StoreError::Unsupported(_) => {
            StoreError::Unsupported("this store backend does not support this operation".to_owned())
        }
        other => other,
    }
}

/// The AFD error a built-in command answers for a store failure.
#[cfg(feature = "store-embedded")]
pub(crate) fn command_error(error: &StoreError) -> CommandError {
    let (code, suggestion, retryable) = match error {
        StoreError::Conflict { .. } => (
            codes::STORE_CONFLICT,
            "Read the current state and retry.",
            false,
        ),
        StoreError::Busy => (
            codes::STORE_BUSY,
            "Another process holds the store's lock, or every store connection of this host (store.max_connections) is at work; retry in a moment.",
            true,
        ),
        StoreError::Corrupt(_) => (
            codes::STORE_CORRUPT,
            "Run store-check, then knowledge-index rebuild=true if the index is damaged.",
            false,
        ),
        StoreError::VersionUnsupported { .. } => (
            codes::STORE_VERSION_UNSUPPORTED,
            "Upgrade umbel to a version that serves this store.",
            false,
        ),
        StoreError::KeysMissing => (codes::MEMORY_KEYS_MISSING, KEYS_MISSING_SUGGESTION, false),
        StoreError::KeysMismatch => (codes::MEMORY_KEYS_MISMATCH, KEYS_MISMATCH_SUGGESTION, false),
        StoreError::KeyAbsent { .. } => (
            codes::MEMORY_KEY_ABSENT,
            "Restore the key file from your own backup, or forget the record.",
            false,
        ),
        StoreError::SealInvalid { .. } => (
            codes::MEMORY_SEAL_INVALID,
            "Restore the key file that belongs to this database, or forget the record.",
            false,
        ),
        StoreError::QueryTooBroad { .. } => (
            codes::MEMORY_QUERY_TOO_BROAD,
            "Narrow the query: add a required term with +, a field, or a filter.",
            false,
        ),
        StoreError::LaneStale => (
            records::RECORD_LANE_STALE,
            "Run umbel store records-reindex first.",
            false,
        ),
        StoreError::Frozen => (
            codes::SPACE_MOVING,
            "A move is in progress for this space; retry once it completes or is aborted.",
            true,
        ),
        StoreError::Retired { .. } => (
            codes::SPACE_MOVED,
            "This space has moved to another backend; update umbel.toml to point to the target.",
            false,
        ),
        StoreError::Unavailable { retryable } => (
            codes::STORE_UNAVAILABLE,
            "Check that the store backend is reachable and retry.",
            *retryable,
        ),
        StoreError::SchemaMismatch { found, supported } => {
            if found > supported {
                (
                    codes::STORE_SCHEMA_TOO_NEW,
                    "Upgrade umbel to a version that serves this backend schema.",
                    false,
                )
            } else {
                (
                    codes::STORE_SCHEMA_OUTDATED,
                    "Upgrade the backend schema to the version this build requires.",
                    false,
                )
            }
        }
        StoreError::EpochMissing { .. } => (
            codes::KEYRING_EPOCH_MISSING,
            "The epoch key was destroyed or is absent from the keyring.",
            false,
        ),
        StoreError::EpochInUse { .. } => (
            codes::KEYRING_EPOCH_IN_USE,
            "Complete key rotation before destroying this epoch.",
            false,
        ),
        StoreError::Invalid(_) | StoreError::TooLarge(_) | StoreError::NotFound => (
            afd::error_codes::VALIDATION_ERROR,
            "Fix the input and try again.",
            false,
        ),
        StoreError::Unsupported(_) => (
            afd::error_codes::VALIDATION_ERROR,
            "This operation is not supported by the active store backend.",
            false,
        ),
        _ => (
            codes::STORE_IO,
            "Run store-check; the state directory must be on a local filesystem.",
            true,
        ),
    };
    CommandError::new(code, error.to_string())
        .with_suggestion(suggestion)
        .with_retryable(retryable)
}

/// What to do about `MEMORY_KEYS_MISSING` (phase 3 section 5.4).
#[cfg(feature = "store-embedded")]
pub(crate) const KEYS_MISSING_SUGGESTION: &str = "Restore memory.keys from your own backup; or, to start empty, stop every process using the space and remove memory.sqlite3 with its -wal and -shm, which loses all memory.";
/// What to do about `MEMORY_KEYS_MISMATCH` (phase 3 section 5.4).
#[cfg(feature = "store-embedded")]
pub(crate) const KEYS_MISMATCH_SUGGESTION: &str = "Put back the memory.keys that belongs to this memory.sqlite3; or restore memory.sqlite3. Never remove either file while you want its memory.";

/// What the services and commands share: the stores of a workspace's spaces.
pub(crate) type Hub = Arc<Stores>;

#[cfg(test)]
mod tests {
    use super::*;
    use umbel_sdk::HostError;

    #[test]
    fn the_record_lanes_refusals_begin_with_their_codes() {
        // The records host specification, section 13: each is `Invalid`, code first.
        let invalid = |error: StoreError| match host_error(error) {
            HostError::Invalid(message) => message,
            other => panic!("{other:?}"),
        };
        assert_eq!(
            invalid(StoreError::LaneStale),
            "RECORD_LANE_STALE: the lane is being rebuilt or must be rebuilt"
        );
        assert_eq!(
            invalid(StoreError::WordingFixed),
            "RECORD_WORDING_FIXED: the wording of a standing record never changes; write a new record"
        );
        assert_eq!(
            invalid(StoreError::LaneTooBroad { limit: 4_000_000 }),
            "RECORD_QUERY_TOO_BROAD: the kind holds more than 4000000 postings, past what a match reads"
        );
        assert_eq!(
            invalid(StoreError::EvidenceInvalid(
                "units must hold 1 to 256 unit numbers".to_owned()
            )),
            "RECORD_EVIDENCE_INVALID: the evidence is not acceptable: units must hold 1 to 256 unit numbers"
        );
        assert_eq!(
            invalid(StoreError::RecordQuotaExceeded {
                limit: umbel_store::lane::RecordQuotaLimit::Postings
            }),
            "RECORD_QUOTA_EXCEEDED: the writer's records quota's kind_postings is reached for this kind; nothing was written"
        );
        assert_eq!(
            records::stale_message("note"),
            "the lane of note is being rebuilt or must be rebuilt"
        );
    }

    #[cfg(feature = "store-embedded")]
    #[test]
    fn a_stale_lane_is_a_command_error_that_names_the_rebuild() {
        let error = command_error(&StoreError::LaneStale);
        assert_eq!(error.code, "RECORD_LANE_STALE");
        assert_eq!(error.retryable, Some(false));
        assert!(
            error
                .suggestion
                .as_deref()
                .is_some_and(|suggestion| suggestion.contains("umbel store records-reindex"))
        );
    }

    #[cfg(feature = "store-embedded")]
    #[test]
    fn phase_6_store_errors_map_to_expected_codes_and_retryability() {
        let frozen = command_error(&StoreError::Frozen);
        assert_eq!(frozen.code, codes::SPACE_MOVING);
        assert_eq!(frozen.retryable, Some(true));

        let retired = command_error(&StoreError::Retired {
            to: Some("pg-main".into()),
        });
        assert_eq!(retired.code, codes::SPACE_MOVED);
        assert_eq!(retired.retryable, Some(false));

        let too_new = command_error(&StoreError::SchemaMismatch {
            found: 9,
            supported: 5,
        });
        assert_eq!(too_new.code, codes::STORE_SCHEMA_TOO_NEW);

        let outdated = command_error(&StoreError::SchemaMismatch {
            found: 4,
            supported: 5,
        });
        assert_eq!(outdated.code, codes::STORE_SCHEMA_OUTDATED);

        let missing = command_error(&StoreError::EpochMissing { epoch: 2 });
        assert_eq!(missing.code, codes::KEYRING_EPOCH_MISSING);

        let in_use = command_error(&StoreError::EpochInUse { epoch: 2, rows: 14 });
        assert_eq!(in_use.code, codes::KEYRING_EPOCH_IN_USE);

        let unavail = command_error(&StoreError::Unavailable { retryable: true });
        assert_eq!(unavail.code, codes::STORE_UNAVAILABLE);
        assert_eq!(unavail.retryable, Some(true));

        // Plugin-facing `host_error` must not leak operator-only backend names or epoch numbers.
        match host_error(StoreError::Retired {
            to: Some("pg-secret-prod".into()),
        }) {
            HostError::Io(msg) => {
                assert!(msg.starts_with(codes::SPACE_MOVED));
                assert!(!msg.contains("pg-secret-prod"));
            }
            other => panic!("{other:?}"),
        }
        match host_error(StoreError::EpochMissing { epoch: 42 }) {
            HostError::Io(msg) => {
                assert!(msg.starts_with(codes::KEYRING_EPOCH_MISSING));
                assert!(!msg.contains("42"));
            }
            other => panic!("{other:?}"),
        }
        match host_error(StoreError::Unsupported(
            "pg-secret-prod lacks epochs".into(),
        )) {
            HostError::Invalid(msg) => {
                assert!(!msg.contains("pg-secret-prod"));
            }
            other => panic!("{other:?}"),
        }
        let sanitized = sanitize_store_error(StoreError::Retired {
            to: Some("pg-secret-prod".into()),
        });
        assert!(!sanitized.to_string().contains("pg-secret-prod"));
        let sanitized_epoch = sanitize_store_error(StoreError::EpochMissing { epoch: 42 });
        assert!(!sanitized_epoch.to_string().contains("42"));
        let sanitized_unsupported =
            sanitize_store_error(StoreError::Unsupported("pg-secret-prod".into()));
        assert!(!sanitized_unsupported.to_string().contains("pg-secret-prod"));
    }
}
