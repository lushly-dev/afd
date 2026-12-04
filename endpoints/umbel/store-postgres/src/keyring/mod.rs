//! Keyring management: `postgres` (wrapped by a [`KeyService`]) and `files` (single-machine),
//! cluster-separation check via `pg_control_system()` under the runtime role, 30-second
//! generation-checked zeroizing cache, period keys and root-key rotation (phase 6 specification,
//! section 4.7; D138, D149).

pub mod cache;
mod dump_sql;
pub mod files;
mod files_ops;
mod files_verify;
mod pg_long_lived;
mod pg_migrate;
mod pg_move_keys;
mod pg_state_authority;
mod pg_state_lookup;
pub mod postgres;
mod postgres_admin;
mod postgres_ops;
mod postgres_verify;
mod root_destroy;
mod types;
pub mod verify;

use std::collections::{BTreeMap, HashSet};
use std::fmt;
#[cfg(feature = "testkit")]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use umbel_store::StoreError;
use zeroize::Zeroizing;

pub use cache::{DEFAULT_GENERATION_CHECK_INTERVAL, KeyringCache};
pub use files::{FilesHostRotateError, FilesKeyring};
pub use pg_long_lived::{
    DEFAULT_STATE_LOOKUP_RETENTION_MS, PgKeyringIdentity, StateLookupRetireError,
    cleanup_certify_long_lived_keys, has_certify_long_lived_keys,
};
pub(crate) use pg_long_lived::{check_prev_state_lookup_retirable_pg, retire_prev_state_lookup_pg};
#[cfg(any(test, feature = "testkit"))]
pub(crate) use pg_long_lived::{
    check_prev_state_lookup_retirable_pg_unchecked, retire_prev_state_lookup_pg_unchecked,
};
pub use pg_migrate::{KEYRING_SCHEMA, KEYRING_SCHEMA_VERSION, KEYRING_TABLES, migrate_keyring};
pub(crate) use pg_move_keys::abort_host_key_move_admin_bound;
pub use pg_state_authority::{
    KeyringCleanupFence, StateAuthorityProof, StatePrimaryIdentity, StateRebindReport,
    VerifiedReceiptReleaseProof,
};
pub(crate) use pg_state_authority::{
    VerifiedTargetMoveState, advance_state_authority_fence_pg_bounded,
    apply_deadline_lock_timeout_tx, bind_state_database_admin_pg, canonical_endpoint_with_ip,
    checkout_pool_before, parse_fence_mismatch_seqs, verify_state_authority_fence_pg_bounded,
    verify_state_authority_fence_tx, with_keyring_deadline,
};
pub use postgres::PostgresKeyring;
pub use postgres_admin::{PgHostRotateError, RootRotatePartialError, RootRotateReport};
#[cfg(test)]
pub(crate) use types::MAX_EXTENDED_CHUNKS;
pub use types::{
    ATTEST_KEY, EpochEntryMeta, EpochState, ErasureHorizon, HOST_KEY_NAMES, KeyringKind,
    KeyringSeparationReport, MAX_EXTENDED_LONG_LIVED_BYTES, NAMING_KEY, PeriodAllocation,
    RootKeyInfo, STATE_LOOKUP_KEY, STATE_LOOKUP_PREV_KEY, StateBindingSnapshot,
    check_keyring_separation, host_key_name,
};
pub(crate) use types::{
    decode_extended_len_header, encode_extended_len_header, is_extended_chunk_name,
    verify_extended_digest,
};
pub use verify::{
    KeyringVerifyReport, LivePgVerifyContext, verify_files_keyring_copy, verify_pg_keyring_dump,
    verify_pg_keyring_pool,
};

use crate::seal::{EpochKey, KEY_BYTES, LookupKey, derive_space_lookup_key};

/// Base period id for forced (`PeriodAllocation::FreshNext`) allocations, strictly disjoint from
/// wall-clock scheduled period buckets (`0 .. FORCED_PERIOD_BASE`), well within PostgreSQL `bigint`
/// (`i64::MAX`). Separating the two ranges ensures a forced rotation today can never allocate
/// tomorrow's scheduled period bucket and later be reused by a scheduled rotation.
pub(crate) const FORCED_PERIOD_BASE: u64 = 1u64 << 60;

/// Error returned when [`KeyringBackend::resume_pending_destructions_detailed`] fails partway
/// through, preserving every `(backend_id, schema_name, epoch)` whose destruction completed
/// alongside the epoch that failed (if any).
#[derive(Debug)]
pub struct ResumeDestructionsError {
    /// Epochs whose pending destruction completed before the error occurred.
    pub completed_epochs: Vec<(String, String, u64)>,
    /// Epoch whose pending destruction failed with an uncertain outcome, if any.
    pub failed_epoch: Option<(String, String, u64)>,
    /// True iff a PostgreSQL period-finalization `COMMIT` acknowledgement failed and
    /// `pg_xact_status` could not resolve whether it committed or aborted.
    pub commit_unknown: bool,
    /// Underlying error that stopped recovery.
    pub error: StoreError,
}

/// Result of [`KeyringBackend::ensure_epoch_key_in_allocation_detailed`], reporting separately
/// whether the call created a brand-new epoch intent (`created`), whether it durably published
/// new epoch key bytes (`published`), and whether it durably promoted pre-existing metadata
/// (`metadata_recovered`, e.g. promoting a crashed `FilesKeyring::PendingCreate` entry to
/// `Created` when `epoch-<n>.key` was already on disk).
#[derive(Debug, Clone)]
pub struct EpochAllocOutcome {
    /// Unwrapped 32-byte epoch key.
    pub key: EpochKey,
    /// Period ID bound to this epoch key.
    pub period_id: u64,
    /// `true` iff this call freshly created a brand-new epoch key under the keyring lock (or
    /// upgraded a file-less `PendingCreate` entry directly onto a fresh forced period under
    /// `FreshNext`); `false` iff it recovered/reused pre-existing key material (including a
    /// `PendingCreate` record whose key file already existed on disk, so `FreshNext` advances past
    /// it).
    pub created: bool,
    /// `true` iff this call durably published new epoch key material during this invocation
    /// (true whenever `created` is `true`, and also when a `FilesKeyring::PendingCreate` recovery
    /// published `epoch-<n>.key` on disk).
    pub published: bool,
    /// `true` iff this call durably promoted pre-existing keyring metadata (such as promoting
    /// `FilesKeyring::PendingCreate` -> `Created` for an already-linked `epoch-<n>.key` file)
    /// without publishing new key material.
    pub metadata_recovered: bool,
}

/// Error returned by [`KeyringBackend::destroy_epoch_key_detailed`] so callers can distinguish
/// a definitively aborted or pre-commit failure from an unknown `COMMIT` outcome (`pg_xact_status`
/// could not resolve `'committed'` vs `'aborted'`) or a post-delete period-destruction failure.
#[derive(Debug)]
pub struct DestroyEpochError {
    /// True iff the keyring epoch-key deletion already committed before a downstream period-key
    /// destruction or finalization step failed.
    pub epoch_deleted: bool,
    /// True iff `COMMIT` was attempted and transaction status could not be resolved.
    pub commit_unknown: bool,
    /// Underlying database, key-service, or I/O error.
    pub error: StoreError,
}

/// Error returned by [`KeyringBackend::ensure_epoch_key_in_allocation_detailed`] so callers can
/// distinguish a definitive rollback/pre-commit failure from an unknown `COMMIT` outcome, a
/// failed HSM cleanup on a rolled-back/aborted transaction, or a partially persisted `files`
/// allocation where key material or promoted metadata was already written on disk.
#[derive(Debug)]
pub struct EpochAllocError {
    /// True iff `COMMIT` was attempted and PostgreSQL transaction status could not be resolved.
    pub commit_unknown: bool,
    /// True iff this call already published an immutable epoch key file on disk (or committed a
    /// new epoch key row) before a subsequent write failed.
    pub allocated: bool,
    /// True iff this call persisted a creation intent record (`FilesKeyring::PendingCreate` in
    /// `state.json` or a PostgreSQL `period_keys.state = 'creating'` reservation) before failing
    /// prior to publishing the epoch key.
    pub intent_recorded: bool,
    /// True iff this call durably promoted a pre-existing `FilesKeyring::PendingCreate` record to
    /// `Created` (when `epoch-<n>.key` was already on disk) before a subsequent sync failed.
    pub metadata_recovered: bool,
    /// True iff a rolled-back or definitively aborted PostgreSQL transaction failed to destroy a
    /// newly created HSM period key handle, leaving an orphaned key handle in the key service.
    pub cleanup_failed: bool,
    /// Orphaned HSM period key handle left active when `cleanup_failed` is `true`.
    pub orphaned_handle: Option<String>,
    /// Diagnostic detail describing the secondary HSM cleanup failure when `cleanup_failed` is `true`.
    pub cleanup_error: Option<String>,
    /// Underlying keyring or database error (preserved intact without overwriting its variant).
    pub error: StoreError,
}

/// Snapshot of the root handle, generation, and live key inventory proven by a backup verification
/// pass, checked inside the committing transaction before writing `last_verified_at`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedBackupSnapshot {
    /// Active root key handle verified in the backup copy (`Some` for `postgres`, `None` for `files`).
    pub expected_root_handle: Option<String>,
    /// Keyring generation verified in the backup copy (`Some` for both `postgres` and `files`).
    pub expected_generation: Option<u64>,
    /// Every `(backend_id, schema_name, epoch)` verified in the backup copy.
    pub verified_epochs: HashSet<(String, String, u64)>,
    /// SHA-256 fingerprints of every verified epoch key, rechecked on PostgreSQL before committing
    /// `last_verified_at` so an independently rotated copy with different key bytes cannot verify.
    pub verified_epoch_digests: BTreeMap<(String, String, u64), [u8; 32]>,
    /// Every long-lived key `(name -> version)` verified in the backup copy (`1` for `files`).
    pub verified_long_lived: BTreeMap<String, u64>,
    /// SHA-256 fingerprints of every verified long-lived key for `files` keyrings, rechecked
    /// under `keyring.lock` before committing `last_verified_at` so a partial host-key rotation
    /// whose generation write failed cannot inherit a stale verification timestamp.
    pub verified_long_lived_digests: BTreeMap<String, [u8; 32]>,
    /// Retired root handles present in the backup copy's `pending_key_destructions` table
    /// (`kind = 'root'`), rechecked inside `record_backup_verified_if_current` so every unfinished
    /// live root destruction is covered by the verified backup.
    pub verified_pending_roots: HashSet<String>,
    /// Retired/destroying period key rows `(backend_id, period_id, key_handle)` present in the
    /// backup copy's `period_keys` table (`state IN ('destroying', 'destroyed')`), rechecked
    /// inside `record_backup_verified_if_current` so every unfinished live `destroying` period
    /// destruction is covered by the verified backup.
    pub verified_pending_periods: HashSet<(String, u64, String)>,
    /// In-flight `creating` period reservations `(backend_id, period_id, key_handle)` present in
    /// the backup copy's `period_keys` table (`state = 'creating'`), kept distinct from retired
    /// (`destroying` / `destroyed`) periods because recovery deletes `creating` rows rather than
    /// marking them `destroyed`.
    pub verified_creating_periods: HashSet<(String, u64, String)>,
    /// Redacted move reservation verification status (`"<state>:<move_id>:<revision>"`, never holding `attempt_token`).
    pub expected_move_reservation: Option<String>,
    /// Verified `umbel_keyring.state_binding` row (`Some` when bound), rechecked under lock.
    pub verified_state_binding: Option<StateBindingSnapshot>,
}

/// Storage backend behind [`Keyring`] (`PostgresKeyring` or `FilesKeyring`).
pub trait KeyringBackend: Send + Sync {
    /// Keyring kind (`Postgres` or `Files`).
    fn kind(&self) -> KeyringKind;

    /// Key service deletion delay in days (`Some` for `Postgres`, `None` for `Files`).
    fn key_service_delay_days(&self) -> Option<u64>;

    /// Current monotonic generation counter.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn generation(&self) -> Result<u64, StoreError>;

    /// Root-key metadata and backup verification timestamp.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn root_key_info(&self) -> Result<RootKeyInfo, StoreError>;

    /// Ensure an epoch key exists for `(backend_id, schema_name, epoch)` wrapped under
    /// `period_id` (state `Created` if newly inserted), returning the unwrapped [`EpochKey`].
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Invalid`] / [`StoreError::Corrupt`] /
    /// [`StoreError::Io`].
    fn ensure_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        period_id: u64,
    ) -> Result<EpochKey, StoreError>;

    /// Load and unwrap an existing epoch key. Returns [`StoreError::EpochMissing`] if absent or
    /// if its period key has been destroyed in the key service.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Corrupt`].
    fn load_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<EpochKey, StoreError>;

    /// Mark an existing epoch entry `Current` (rotation step 2).
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn mark_epoch_current(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError>;

    /// Mark an existing epoch entry `Retired` (rotation step 4).
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn mark_epoch_retired(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<(), StoreError>;

    /// Mark an existing epoch entry `Retired` preserving the committed `retired_at_ms` timestamp
    /// from `umbel_meta.epochs` (so crash recovery never restarts the recovery window).
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn mark_epoch_retired_at(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        _retired_at_ms: i64,
    ) -> Result<(), StoreError> {
        self.mark_epoch_retired(backend_id, schema_name, epoch)
    }

    /// Permanently delete `(backend_id, schema_name, epoch)`, bump `generation`, and destroy its
    /// period key in the key service once no remaining epoch key references that period.
    ///
    /// Returns the new generation counter.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError>;

    /// Like [`Self::destroy_epoch_key`], returning [`DestroyEpochError`] so callers can tell
    /// whether a PostgreSQL `COMMIT` outcome was unknown (`pg_xact_status` unresolved).
    ///
    /// # Errors
    /// [`DestroyEpochError`].
    fn destroy_epoch_key_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, DestroyEpochError> {
        self.destroy_epoch_key(backend_id, schema_name, epoch)
            .map_err(|error| DestroyEpochError {
                epoch_deleted: false,
                commit_unknown: false,
                error,
            })
    }

    /// Finish any period-key or file-key destructions left in `destroying` state by a crashed
    /// process.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn resume_pending_destructions(&self) -> Result<usize, StoreError>;

    /// Like [`Self::resume_pending_destructions`], but also returns the `(backend_id, schema_name,
    /// epoch)` identities of any pending epoch-file destructions completed (and preserves both
    /// completed and failed epoch identities on partial failure). When `scope` is `Some((backend,
    /// schema))`, `files` backends recover ONLY pending epoch files belonging to that leased space
    /// so one space never silently drains another space's receipt.
    ///
    /// # Errors
    /// [`ResumeDestructionsError`].
    fn resume_pending_destructions_detailed(
        &self,
        _scope: Option<(&str, &str)>,
    ) -> Result<Vec<(String, String, u64)>, ResumeDestructionsError> {
        self.resume_pending_destructions()
            .map(|_| Vec::new())
            .map_err(|error| ResumeDestructionsError {
                completed_epochs: Vec::new(),
                failed_epoch: None,
                commit_unknown: false,
                error,
            })
    }

    /// If `(backend_id, schema_name, epoch)` is currently recorded in an in-flight `destroying`
    /// state in this backend (e.g. a crashed `FilesKeyring` destruction before unlink), finish
    /// wiping and unlinking it and return `Ok(true)`; otherwise return `Ok(false)`.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn finish_pending_epoch_destruction(
        &self,
        _backend_id: &str,
        _schema_name: &str,
        _epoch: u64,
    ) -> Result<bool, StoreError> {
        Ok(false)
    }

    /// Purge any crashed `PendingCreate` epoch key files and metadata for `(backend_id,
    /// schema_name)` during space retirement (no-op on PostgreSQL keyrings, which allocate
    /// atomically inside transactions).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn purge_pending_creates(
        &self,
        _backend_id: &str,
        _schema_name: &str,
    ) -> Result<usize, StoreError> {
        Ok(0)
    }

    /// Like [`Self::ensure_epoch_key_in_allocation`], returning [`EpochAllocOutcome`] (including
    /// whether the key was freshly created vs recovered under the backend lock) and preserving
    /// whether a lost `COMMIT` acknowledgement or post-publication I/O failure left state mutated.
    ///
    /// # Errors
    /// [`EpochAllocError`].
    fn ensure_epoch_key_in_allocation_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<EpochAllocOutcome, EpochAllocError>;

    /// List all non-destroyed epoch metadata entries for `(backend_id, schema_name)`, ordered by
    /// ascending `epoch`.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn list_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<Vec<EpochEntryMeta>, StoreError>;

    /// Return the set of all `(backend_id, schema_name, epoch)` currently kept in the keyring
    /// (used by [`KeyringCache`] to drop evicted keys on generation change).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn list_all_live_epoch_keys(&self) -> Result<HashSet<(String, String, u64)>, StoreError>;

    /// Highest period id allocated for `backend_id` (`0` if none).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn max_period_id(&self, backend_id: &str) -> Result<u64, StoreError>;

    /// Atomically select a period according to `allocation` under the backend's period lock and
    /// ensure the epoch key for `(backend_id, schema_name, epoch)` exists under that period,
    /// returning `(epoch_key, chosen_period_id)`.
    ///
    /// Never reuses a period that is `destroying` or `destroyed`, and cannot race with a
    /// concurrent space destroying the chosen period or allocating another fresh period.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Invalid`] / [`StoreError::Corrupt`] /
    /// [`StoreError::Io`].
    fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError>;

    /// Get or race-safely create a 32-byte long-lived key (`naming`, `attest`, `state_lookup`,
    /// `host:<name>`).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Invalid`] / [`StoreError::Corrupt`].
    fn get_or_create_long_lived(
        &self,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError>;

    /// Load an existing 32-byte long-lived key (`None` if absent).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Corrupt`].
    fn load_long_lived(&self, name: &str)
    -> Result<Option<Zeroizing<[u8; KEY_BYTES]>>, StoreError>;

    /// Import an existing 32-byte long-lived key (`host:<name>`, etc.) into the keyring if absent.
    /// Idempotent when identical bytes are already stored; returns [`StoreError::Conflict`] if
    /// different bytes exist under `name`.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Unavailable`] / [`StoreError::Corrupt`] /
    /// [`StoreError::Io`].
    fn import_long_lived(&self, name: &str, key: &[u8; KEY_BYTES]) -> Result<(), StoreError>;

    /// Atomically import a 32..=4096-byte long-lived key (`base`, plus `:len` and `:p1..:pk` when
    /// longer than 32 bytes) in a single serialized keyring transaction/lock. Idempotent when
    /// identical full bytes already exist; returns [`StoreError::Conflict`] if different bytes
    /// exist under `base`.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] / [`StoreError::Conflict`] / [`StoreError::Corrupt`] /
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn import_extended_long_lived(
        &self,
        base: &str,
        bytes: &[u8],
        required_move: Option<(&str, &str, Option<&StateAuthorityProof>)>,
    ) -> Result<(), StoreError>;

    /// Atomically load an existing extended long-lived key (assembling `:len` and `:p1..:pk` in
    /// the same transaction/lock) or create a fresh 32-byte key if absent.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Corrupt`] / [`StoreError::Io`].
    fn get_or_create_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<Zeroizing<Vec<u8>>, StoreError>;

    /// Atomically load an existing extended long-lived key (`None` if absent) from a single
    /// consistent snapshot.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Corrupt`] / [`StoreError::Io`].
    fn load_extended_long_lived(
        &self,
        base: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError>;

    /// Return the lexicographically first long-lived key name starting with `prefix` (if any).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn find_long_lived_with_prefix(&self, _prefix: &str) -> Result<Option<String>, StoreError> {
        Err(StoreError::Invalid(
            "this keyring backend does not support prefix long-lived lookup".to_owned(),
        ))
    }

    /// Reserve the keyring for a `store-move --state` identified by `move_id`, blocking normal
    /// `host:*` key creation until released.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] / database or I/O errors.
    fn reserve_host_key_move(
        &self,
        _move_id: &str,
        _attempt_token: &str,
        _expected_sealed_token: Option<&str>,
        _authority: Option<&StateAuthorityProof>,
    ) -> Result<bool, StoreError> {
        Err(StoreError::Invalid(
            "this keyring backend does not support state-move reservations".to_owned(),
        ))
    }

    /// Return the active `store-move --state` reservation identifier (`None` if absent;
    /// prefixed `sealed:` or `cleaning:` when sealed/cleaning, never exposing attempt tokens).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn active_host_key_move(&self) -> Result<Option<String>, StoreError> {
        Ok(None)
    }

    /// Atomically verify `authority` against `umbel_keyring.state_binding`, inspect active move
    /// reservation status (token-redacted), and report whether any `host:*` keys exist (Astra #2).
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Unavailable`] / database or I/O errors.
    fn inspect_move_status_bound(
        &self,
        _authority: &StateAuthorityProof,
    ) -> Result<(Option<String>, bool), StoreError> {
        let active = self.active_host_key_move()?;
        let has_host = self.find_long_lived_with_prefix("host:")?.is_some();
        Ok((active, has_host))
    }

    /// Seal an open `store-move --state` reservation after verifying every expected `host:*` key
    /// digest and confirming zero unlisted rows.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Corrupt`] / database errors.
    fn seal_host_key_move(
        &self,
        _move_id: &str,
        _attempt_token: &str,
        _expected_keys: &std::collections::BTreeMap<String, String>,
        _authority: Option<&StateAuthorityProof>,
    ) -> Result<(), StoreError> {
        Ok(())
    }

    /// Release an **open** `store-move --state` reservation (refuses `sealed:`/`cleaning:`).
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] / database or I/O errors.
    fn release_host_key_move(
        &self,
        _move_id: &str,
        _require_empty_host_keys: bool,
        _expected_open_token: &str,
        _alt_expected_open_token: Option<&str>,
        _authority: Option<&StateAuthorityProof>,
    ) -> Result<bool, StoreError> {
        Err(StoreError::Invalid(
            "this keyring backend does not support state-move reservations".to_owned(),
        ))
    }

    /// Release a `sealed:` / `cleaning:` keyring reservation using a receipt-verified proof.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] / database errors.
    fn release_sealed_host_key_move(
        &self,
        proof: &VerifiedReceiptReleaseProof,
    ) -> Result<(), StoreError> {
        let _ = self.release_host_key_move(
            &proof.move_id,
            false,
            &proof.receipt_token,
            None,
            Some(&proof.authority),
        )?;
        Ok(())
    }

    /// Verify cleanup authorization on the keyring against `proof` (`state_binding` + sealed row).
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] / database errors.
    fn verify_cleanup_authorization(
        &self,
        _proof: &VerifiedReceiptReleaseProof,
        _require_sealed: bool,
    ) -> Result<(), StoreError> {
        Ok(())
    }

    /// Acquire the shared keyring cleanup fence and transition `sealed:` -> `cleaning:`.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] / [`StoreError::Invalid`] / database errors.
    fn acquire_cleanup_fence(
        &self,
        _proof: &VerifiedReceiptReleaseProof,
        _require_sealed: bool,
    ) -> Result<KeyringCleanupFence, StoreError> {
        Ok(KeyringCleanupFence::noop())
    }

    /// Destroy every epoch key (including `PendingCreate` / `Destroying` entries and any
    /// unpublished temporary key files) for an ephemeral `store-certify` scratch schema
    /// `(backend_id, schema_name)`.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn cleanup_scratch_schema_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<u64, StoreError> {
        let entries = self.list_epochs(backend_id, schema_name)?;
        let mut removed = 0_u64;
        for entry in entries {
            let _ = self.destroy_epoch_key(backend_id, schema_name, entry.epoch)?;
            removed = removed.saturating_add(1);
        }
        let _ = self.resume_pending_destructions()?;
        Ok(removed)
    }

    /// Return every `backend_id` in this keyring that currently holds any epoch key (including
    /// `PendingCreate` / `Destroying` entries or unpublished temp files on `FilesKeyring`) for
    /// `schema_name` (used to recover legacy `certify_scratch` rows lacking `backend_id`).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn scratch_schema_backend_ids(&self, schema_name: &str) -> Result<Vec<String>, StoreError> {
        let mut backends: Vec<String> = self
            .list_all_live_epoch_keys()?
            .into_iter()
            .filter_map(|(b, s, _)| (s == schema_name).then_some(b))
            .collect();
        backends.sort();
        backends.dedup();
        Ok(backends)
    }

    /// Return whether this keyring holds any scratch `certify:<namespace>:*` long-lived keys
    /// (published or temporary on `FilesKeyring`).
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if the backend requires an admin connection (`PostgresKeyring`) or
    /// `namespace` is invalid, or [`StoreError::Io`] on filesystem error.
    fn has_certify_long_lived_keys(&self, _namespace: &str) -> Result<bool, StoreError> {
        Err(StoreError::invalid(
            "checking certify long-lived keys requires a keyring admin connection for postgres keyrings",
        ))
    }

    /// Remove scratch `certify:<namespace>:*` long-lived keys created during `store-certify`.
    ///
    /// Implemented directly for `FilesKeyring`; `PostgresKeyring` requires an admin connection via
    /// [`cleanup_certify_long_lived_keys`].
    ///
    /// # Errors
    /// [`StoreError::Invalid`] if the backend requires an admin connection or `namespace` is
    /// invalid, or [`StoreError::Io`] on filesystem error.
    fn cleanup_certify_long_lived_keys(&self, _namespace: &str) -> Result<u64, StoreError> {
        Err(StoreError::invalid(
            "certify long-lived key cleanup requires a keyring admin connection for postgres keyrings",
        ))
    }

    /// Return the PostgreSQL keyring's cluster/database and `naming` row identity, binding
    /// admin-connection operations (such as `state_lookup_prev` retirement) to the exact
    /// keyring database backing a `PgStateContext`; `None` for non-PostgreSQL keyrings.
    ///
    /// # Errors
    /// [`StoreError`] on database error.
    fn pg_naming_key_fingerprint(&self) -> Result<Option<PgKeyringIdentity>, StoreError> {
        Ok(None)
    }

    /// Return the underlying runtime [`crate::connect::PgPool`] when backed by PostgreSQL (`None`
    /// for file keyrings), enabling authority-locked lease commits.
    fn pg_pool(&self) -> Option<&crate::connect::PgPool> {
        None
    }

    /// Claim initial `@state` authority binding for `(primary, initial_nonce)` when absent.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] if already bound to a different primary or nonce.
    fn claim_state_binding(
        &self,
        _primary: &StatePrimaryIdentity,
        _initial_nonce: &str,
    ) -> Result<(), StoreError> {
        Ok(())
    }

    /// Advance `umbel_keyring.state_binding` fence from `(cur_seq, cur_nonce)` to `pending_nonce`.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] if authority was revoked or rebound.
    fn advance_state_authority_fence(
        &self,
        primary: &StatePrimaryIdentity,
        cur_seq: u64,
        _cur_nonce: &str,
        pending_nonce: &str,
    ) -> Result<StateAuthorityProof, StoreError> {
        Ok(StateAuthorityProof::new(
            primary.clone(),
            cur_seq.saturating_add(1),
            pending_nonce.to_owned(),
        ))
    }

    /// Verify read-only that `(primary, cur_seq, cur_nonce, pending_nonce)` matches
    /// `umbel_keyring.state_binding`.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] if authority was revoked or rebound.
    fn verify_state_authority_fence(
        &self,
        primary: &StatePrimaryIdentity,
        cur_seq: u64,
        cur_nonce: &str,
        _pending_nonce: Option<&str>,
    ) -> Result<StateAuthorityProof, StoreError> {
        Ok(StateAuthorityProof::new(
            primary.clone(),
            cur_seq,
            cur_nonce.to_owned(),
        ))
    }

    /// Create or load an epoch key while verifying `authority` against `state_binding`.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] if `authority` is stale, or backend errors.
    fn ensure_epoch_key_in_allocation_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
        authority: &StateAuthorityProof,
    ) -> Result<(EpochKey, u64), StoreError> {
        self.ensure_epoch_key_in_allocation_bound_detailed(
            backend_id,
            schema_name,
            epoch,
            allocation,
            authority,
        )
        .map(|o| (o.key, o.period_id))
        .map_err(|e| e.error)
    }

    /// Detailed variant of [`Self::ensure_epoch_key_in_allocation_bound`] preserving rollback
    /// cleanup / orphaned-handle metadata on allocation failure.
    ///
    /// # Errors
    /// [`EpochAllocError`] on authority conflict, database, or HSM failure.
    fn ensure_epoch_key_in_allocation_bound_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
        _authority: &StateAuthorityProof,
    ) -> Result<EpochAllocOutcome, EpochAllocError> {
        self.ensure_epoch_key_in_allocation_detailed(backend_id, schema_name, epoch, allocation)
    }

    /// Mark an epoch `'current'` while verifying `authority` against `state_binding`.
    fn mark_epoch_current_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        _authority: &StateAuthorityProof,
    ) -> Result<(), StoreError> {
        self.mark_epoch_current(backend_id, schema_name, epoch)
    }

    /// Mark an epoch `'retired'` while verifying `authority` against `state_binding`.
    fn mark_epoch_retired_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        _authority: &StateAuthorityProof,
    ) -> Result<(), StoreError> {
        self.mark_epoch_retired(backend_id, schema_name, epoch)
    }

    /// Destroy an epoch key while verifying `authority` against `state_binding`.
    fn destroy_epoch_key_bound(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        _authority: &StateAuthorityProof,
    ) -> Result<u64, StoreError> {
        self.destroy_epoch_key(backend_id, schema_name, epoch)
    }

    /// Resume scoped pending destructions while verifying `authority` against `state_binding`.
    fn resume_pending_destructions_bound_detailed(
        &self,
        scope: Option<(&str, &str)>,
        _authority: &StateAuthorityProof,
    ) -> Result<Vec<(String, String, u64)>, ResumeDestructionsError> {
        self.resume_pending_destructions_detailed(scope)
    }

    /// Record a verified keyring backup timestamp (`store-keyring-verify`, section 4.7).
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] / [`StoreError::Io`].
    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError>;

    /// Conditionally record a verified keyring backup timestamp only if the live keyring's root
    /// handle, generation, and live key inventory still match `snapshot`.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] if live keyring state drifted since verification;
    /// [`StoreError::Unavailable`] / [`StoreError::Io`] / [`StoreError::Corrupt`].
    fn record_backup_verified_if_current(
        &self,
        verified_at_ms: i64,
        _snapshot: &VerifiedBackupSnapshot,
    ) -> Result<(), StoreError> {
        self.record_backup_verified(verified_at_ms)
    }

    /// Copy `epochs` from `src_schema` into `dst_schema` under the same `backend_id` (preserving
    /// raw 32-byte [`EpochKey`] material re-bound to `dst_schema`'s AAD), bumping `generation`.
    ///
    /// Used by conformance `Hooks::carry_keys` (in both `store-certify` and `store-postgres`
    /// conformance tests) so an archive exported from one scratch schema unwraps identically in a
    /// sibling scratch schema.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] / [`StoreError::Unavailable`] / [`StoreError::Corrupt`] /
    /// [`StoreError::Io`].
    fn copy_epoch_keys(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError>;
}

/// High-level keyring handle pairing a [`KeyringBackend`] with a 30-second generation-checked,
/// zeroizing in-memory [`KeyringCache`] and an idle-expiry reaper (section 4.7).
pub struct Keyring {
    backend: Arc<dyn KeyringBackend>,
    cache: Arc<KeyringCache>,
    reaper_stop: Arc<(Mutex<bool>, Condvar)>,
    #[cfg(feature = "testkit")]
    reaper_idle_parks: Arc<AtomicUsize>,
    reaper: Option<JoinHandle<()>>,
}

impl Drop for Keyring {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.reaper_stop;
        let mut stopped = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *stopped = true;
        cvar.notify_all();
        drop(stopped);
        if let Some(handle) = self.reaper.take() {
            let _ = handle.join();
        }
    }
}

impl fmt::Debug for Keyring {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Keyring")
            .field("kind", &self.backend.kind())
            .finish_non_exhaustive()
    }
}

impl Keyring {
    /// Wrap `backend` with the default 30-second generation check interval.
    #[must_use]
    pub fn new(backend: Arc<dyn KeyringBackend>) -> Self {
        Self::with_reload_interval(backend, DEFAULT_GENERATION_CHECK_INTERVAL)
    }

    /// Wrap `backend` with an explicit generation check / idle-expiry interval (for tests
    /// verifying eviction and idle memory zeroization).
    ///
    /// The idle reaper schedules itself against the exact `last_checked + reload_interval`
    /// deadline so destroyed key material is evicted from memory within `reload_interval` even
    /// without incoming requests. If the background reaper thread cannot be started, caching is
    /// disabled so key material is never retained without an expiry bound.
    #[must_use]
    pub fn with_reload_interval(
        backend: Arc<dyn KeyringBackend>,
        reload_interval: Duration,
    ) -> Self {
        let interval = reload_interval.max(Duration::from_millis(1));
        let cache = Arc::new(KeyringCache::new(interval));
        let reaper_stop = Arc::new((Mutex::new(false), Condvar::new()));
        #[cfg(feature = "testkit")]
        let reaper_idle_parks = Arc::new(AtomicUsize::new(0));
        let cache_bg = Arc::clone(&cache);
        let stop_bg = Arc::clone(&reaper_stop);
        #[cfg(feature = "testkit")]
        let parks_bg = Arc::clone(&reaper_idle_parks);
        let reaper = match thread::Builder::new()
            .name("umbel-keyring-reaper".to_owned())
            .spawn(move || {
                let (lock, cvar) = &*stop_bg;
                let mut stopped = lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                while !*stopped {
                    match cache_bg.time_until_expiry() {
                        None => {
                            #[cfg(feature = "testkit")]
                            parks_bg.fetch_add(1, Ordering::Release);
                            stopped = cvar
                                .wait(stopped)
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                        }
                        Some(wait) if wait.is_zero() => {
                            drop(stopped);
                            cache_bg.expire_if_idle();
                            stopped = lock
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                        }
                        Some(wait) => {
                            let (guard, _) = cvar
                                .wait_timeout(stopped, wait)
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            stopped = guard;
                            if *stopped {
                                break;
                            }
                            drop(stopped);
                            cache_bg.expire_if_idle();
                            stopped = lock
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                        }
                    }
                }
            }) {
            Ok(handle) => Some(handle),
            Err(_) => {
                cache.disable_caching();
                None
            }
        };
        Self {
            backend,
            cache,
            reaper_stop,
            #[cfg(feature = "testkit")]
            reaper_idle_parks,
            reaper,
        }
    }

    fn notify_reaper(&self) {
        let (lock, cvar) = &*self.reaper_stop;
        let _guard = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cvar.notify_all();
    }

    /// Underlying keyring backend.
    #[must_use]
    pub fn backend(&self) -> &Arc<dyn KeyringBackend> {
        &self.backend
    }

    /// Keyring kind (`Postgres` or `Files`).
    #[must_use]
    pub fn kind(&self) -> KeyringKind {
        self.backend.kind()
    }

    /// Build the honest [`ErasureHorizon`] description for a space on this keyring.
    #[must_use]
    pub fn erasure_horizon(&self, rotate_hours: u64, recovery_days: u64) -> ErasureHorizon {
        let kind = self.backend.kind();
        ErasureHorizon {
            keyring_kind: kind,
            rotate_hours,
            recovery_days,
            key_service_delay_days: self.backend.key_service_delay_days(),
            unbounded_file_copies: kind == KeyringKind::Files,
        }
    }

    /// Force an immediate generation check, dropping and zeroizing any evicted epoch keys.
    ///
    /// Called before every rotation step and after every epoch destruction (section 4.7).
    ///
    /// # Errors
    /// [`StoreError`] from the underlying backend.
    pub fn force_refresh(&self) -> Result<u64, StoreError> {
        let generation = self.cache.force_refresh(self.backend.as_ref())?;
        self.notify_reaper();
        Ok(generation)
    }

    /// Return the unwrapped [`EpochKey`] for `(backend_id, schema_name, epoch)`, checking the
    /// keyring generation at most every `reload_interval` (30s default) and loading on cache miss.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] if the epoch was destroyed or does not exist;
    /// [`StoreError::Unavailable`] / [`StoreError::Corrupt`].
    pub fn epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<EpochKey, StoreError> {
        let key =
            self.cache
                .get_or_load_epoch(self.backend.as_ref(), backend_id, schema_name, epoch)?;
        self.notify_reaper();
        Ok(key)
    }

    /// Derive the space [`LookupKey`] for `(backend_id, schema_name, space_id, epoch)`.
    ///
    /// # Errors
    /// Same as [`Self::epoch_key`].
    pub fn lookup_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        space_id: &str,
        epoch: u64,
    ) -> Result<LookupKey, StoreError> {
        let ek = self.epoch_key(backend_id, schema_name, epoch)?;
        Ok(derive_space_lookup_key(&ek, space_id, epoch))
    }

    /// Ensure an epoch key exists and populate the cache.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn ensure_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        period_id: u64,
    ) -> Result<EpochKey, StoreError> {
        let gen_before = self.cache.maybe_refresh(self.backend.as_ref())?;
        let key = self
            .backend
            .ensure_epoch_key(backend_id, schema_name, epoch, period_id)?;
        self.cache
            .insert_epoch(backend_id, schema_name, epoch, key.clone(), gen_before);
        self.notify_reaper();
        Ok(key)
    }

    /// Atomically select a period according to `allocation` under the backend period lock, ensure
    /// the epoch key exists, and populate the cache.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn ensure_epoch_key_in_allocation(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<(EpochKey, u64), StoreError> {
        self.ensure_epoch_key_in_allocation_detailed(backend_id, schema_name, epoch, allocation)
            .map(|o| (o.key, o.period_id))
            .map_err(|e| e.error)
    }

    /// Like [`Self::ensure_epoch_key_in_allocation`], returning [`EpochAllocOutcome`] and
    /// preserving `commit_unknown` when a lost `COMMIT` acknowledgement cannot be resolved via
    /// `pg_xact_status`.
    ///
    /// # Errors
    /// [`EpochAllocError`].
    pub fn ensure_epoch_key_in_allocation_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        allocation: PeriodAllocation,
    ) -> Result<EpochAllocOutcome, EpochAllocError> {
        let gen_before = self
            .cache
            .maybe_refresh(self.backend.as_ref())
            .map_err(|error| EpochAllocError {
                commit_unknown: false,
                allocated: false,
                intent_recorded: false,
                metadata_recovered: false,
                cleanup_failed: false,
                orphaned_handle: None,
                cleanup_error: None,
                error,
            })?;
        let outcome = self.backend.ensure_epoch_key_in_allocation_detailed(
            backend_id,
            schema_name,
            epoch,
            allocation,
        )?;
        self.cache.insert_epoch(
            backend_id,
            schema_name,
            epoch,
            outcome.key.clone(),
            gen_before,
        );
        self.notify_reaper();
        Ok(outcome)
    }

    /// Destroy an epoch key and immediately evict and zeroize it from the local cache, then
    /// reconcile the cache against the keyring's live set so concurrent destructions on other
    /// instances are never masked.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn destroy_epoch_key(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, StoreError> {
        self.destroy_epoch_key_detailed(backend_id, schema_name, epoch)
            .map_err(|e| e.error)
    }

    /// Like [`Self::destroy_epoch_key`], preserving [`DestroyEpochError::commit_unknown`] on
    /// uncertain PostgreSQL `COMMIT` outcomes and evicting the local cache entry on unknown commit.
    ///
    /// # Errors
    /// [`DestroyEpochError`].
    pub fn destroy_epoch_key_detailed(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<u64, DestroyEpochError> {
        match self
            .backend
            .destroy_epoch_key_detailed(backend_id, schema_name, epoch)
        {
            Ok(new_gen) => {
                self.cache.evict_epoch(backend_id, schema_name, epoch);
                let _ = self.cache.force_refresh(self.backend.as_ref());
                self.notify_reaper();
                Ok(new_gen)
            }
            Err(err) => {
                if err.commit_unknown || err.epoch_deleted {
                    self.cache.evict_epoch(backend_id, schema_name, epoch);
                }
                Err(err)
            }
        }
    }

    /// Get or create a long-lived key (`naming`, `attest`, `state_lookup`, `host:<name>`).
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn long_lived_key(&self, name: &str) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        let key = self
            .cache
            .get_or_load_long_lived(self.backend.as_ref(), name)?;
        self.notify_reaper();
        Ok(key)
    }

    /// Load an existing long-lived key without creating one if absent (read-only path for
    /// `workspace-doctor`, verification, and space opens).
    ///
    /// # Errors
    /// [`StoreError::NotFound`] if the key is not provisioned, or [`StoreError`] from the backend.
    pub fn load_long_lived_key(
        &self,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        let key = self.cache.load_long_lived(self.backend.as_ref(), name)?;
        self.notify_reaper();
        Ok(key)
    }

    /// Load an optional long-lived key (`Ok(None)` when absent), checking generation first so
    /// rotated keys such as `state_lookup_prev` are picked up or cleared cleanly.
    ///
    /// # Errors
    /// [`StoreError`] from the backend (never [`StoreError::NotFound`]).
    pub fn load_long_lived_optional(
        &self,
        name: &str,
    ) -> Result<Option<Zeroizing<[u8; KEY_BYTES]>>, StoreError> {
        match self.load_long_lived_key(name) {
            Ok(key) => Ok(Some(key)),
            Err(StoreError::NotFound) => Ok(None),
            Err(err) => Err(err),
        }
    }

    /// Import an existing 32-byte long-lived key (e.g. `store-move --state` carrying host keys
    /// from `state/keys/` into the keyring under the root key) and refresh the cache.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] if different bytes already exist under `name`, or [`StoreError`]
    /// from the backend.
    pub fn import_long_lived_key(
        &self,
        name: &str,
        key: &[u8; KEY_BYTES],
    ) -> Result<(), StoreError> {
        self.backend.import_long_lived(name, key)?;
        self.cache.clear_long_lived();
        let _ = self.cache.force_refresh(self.backend.as_ref());
        self.notify_reaper();
        Ok(())
    }

    /// Atomically import a `32..=MAX_EXTENDED_LONG_LIVED_BYTES` (65,536-byte) extended long-lived
    /// key (such as a `host:<name>` key) and refresh the cache.
    ///
    /// # Errors
    /// [`StoreError::Conflict`] if different bytes already exist under `base`, or [`StoreError`]
    /// from the backend.
    pub fn import_extended_long_lived_key(
        &self,
        base: &str,
        bytes: &[u8],
    ) -> Result<(), StoreError> {
        self.backend.import_extended_long_lived(base, bytes, None)?;
        self.cache.clear_long_lived();
        let _ = self.cache.force_refresh(self.backend.as_ref());
        self.notify_reaper();
        Ok(())
    }

    /// Atomically import a `32..=MAX_EXTENDED_LONG_LIVED_BYTES` extended `host:<name>` key bound
    /// to an open `store-move --state` reservation `(move_id, attempt_token)` and verified
    /// [`StateAuthorityProof`].
    pub(crate) fn import_extended_long_lived_for_move_bound(
        &self,
        base: &str,
        bytes: &[u8],
        move_id: &str,
        attempt_token: &str,
        authority: Option<&StateAuthorityProof>,
    ) -> Result<(), StoreError> {
        self.backend.import_extended_long_lived(
            base,
            bytes,
            Some((move_id, attempt_token, authority)),
        )?;
        self.cache.clear_long_lived();
        let _ = self.cache.force_refresh(self.backend.as_ref());
        self.notify_reaper();
        Ok(())
    }

    /// Return the lexicographically first long-lived key name starting with `prefix` (if any).
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn find_long_lived_with_prefix(&self, prefix: &str) -> Result<Option<String>, StoreError> {
        self.backend.find_long_lived_with_prefix(prefix)
    }

    /// Atomically get or create a `32..=MAX_EXTENDED_LONG_LIVED_BYTES` (65,536-byte) extended
    /// long-lived key.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn extended_long_lived_key(&self, base: &str) -> Result<Zeroizing<Vec<u8>>, StoreError> {
        let key = self.backend.get_or_create_extended_long_lived(base)?;
        self.notify_reaper();
        Ok(key)
    }

    /// Atomically load an existing `32..=MAX_EXTENDED_LONG_LIVED_BYTES` (65,536-byte) extended
    /// long-lived key (`Ok(None)` if absent).
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn load_extended_long_lived_key(
        &self,
        base: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
        let key = self.backend.load_extended_long_lived(base)?;
        self.notify_reaper();
        Ok(key)
    }

    /// Destroy every epoch key (including `PendingCreate` / `Destroying` lifecycle entries and
    /// unpublished temporary key files on `FilesKeyring`) for an ephemeral `store-certify` scratch
    /// schema `(backend_id, schema_name)`, evicting cached entries and refreshing generation.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn cleanup_scratch_schema_epochs(
        &self,
        backend_id: &str,
        schema_name: &str,
    ) -> Result<u64, StoreError> {
        let removed = self
            .backend
            .cleanup_scratch_schema_epochs(backend_id, schema_name)?;
        if removed > 0 {
            let _ = self.cache.force_refresh(self.backend.as_ref());
            self.notify_reaper();
        }
        Ok(removed)
    }

    /// Return every `backend_id` in this keyring holding any epoch key or unpublished temp key
    /// file for `schema_name`.
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn scratch_schema_backend_ids(&self, schema_name: &str) -> Result<Vec<String>, StoreError> {
        self.backend.scratch_schema_backend_ids(schema_name)
    }

    /// Return whether this keyring holds any scratch `certify:<namespace>:*` long-lived keys
    /// (published or temporary on `FilesKeyring`).
    ///
    /// # Errors
    /// [`StoreError`] from the backend.
    pub fn has_certify_long_lived_keys(&self, namespace: &str) -> Result<bool, StoreError> {
        self.backend.has_certify_long_lived_keys(namespace)
    }

    /// Remove scratch `certify:<namespace>:*` long-lived keys on backends that support direct
    /// cleanup (such as `FilesKeyring`), and refresh the local cache.
    ///
    /// # Errors
    /// [`StoreError`] if cleanup fails or requires a PostgreSQL keyring admin connection.
    pub fn cleanup_certify_long_lived_keys(&self, namespace: &str) -> Result<u64, StoreError> {
        let removed = self.backend.cleanup_certify_long_lived_keys(namespace)?;
        if removed > 0 {
            self.cache.clear_long_lived();
            let _ = self.cache.force_refresh(self.backend.as_ref());
        }
        Ok(removed)
    }

    /// Load `(state_lookup, state_lookup_prev)` from a single consistent keyring generation after
    /// forcing a generation check against the backend (used under serialization locks for
    /// rotation-safe single-use operations like `NonceStore::consume`).
    ///
    /// # Errors
    /// [`StoreError::Busy`] if the keyring generation kept advancing across retries, or
    /// [`StoreError`] from the backend.
    #[allow(clippy::type_complexity)]
    pub(crate) fn load_state_lookup_pair_fresh(
        &self,
    ) -> Result<
        (
            Zeroizing<[u8; KEY_BYTES]>,
            Option<Zeroizing<[u8; KEY_BYTES]>>,
        ),
        StoreError,
    > {
        for _ in 0..3 {
            let gen_before = self.cache.force_refresh(self.backend.as_ref())?;
            let cur = match self
                .cache
                .load_long_lived(self.backend.as_ref(), STATE_LOOKUP_KEY)
            {
                Ok(k) => k,
                Err(StoreError::NotFound) => {
                    return Err(StoreError::Corrupt(
                        "missing `state_lookup` key in keyring; the keyring database may be incomplete or rolled back"
                            .to_owned(),
                    ));
                }
                Err(err) => return Err(err),
            };
            let prev = match self
                .cache
                .load_long_lived(self.backend.as_ref(), STATE_LOOKUP_PREV_KEY)
            {
                Ok(k) => Some(k),
                Err(StoreError::NotFound) => None,
                Err(err) => return Err(err),
            };
            let gen_after = self.cache.force_refresh(self.backend.as_ref())?;
            if gen_before == gen_after {
                self.notify_reaper();
                return Ok((cur, prev));
            }
        }
        Err(StoreError::Busy)
    }

    /// Inspect whether long-lived key `name` is currently negative-cached as absent.
    #[must_use]
    pub fn has_cached_absent_long_lived(&self, name: &str) -> bool {
        self.cache.has_cached_absent_long_lived(name)
    }

    /// Copy `epochs` from `src_schema` to `dst_schema` in the underlying keyring backend and
    /// refresh this cache's generation.
    ///
    /// # Errors
    /// [`StoreError`] from the underlying backend.
    pub fn copy_epoch_keys(
        &self,
        backend_id: &str,
        src_schema: &str,
        dst_schema: &str,
        epochs: &[u64],
    ) -> Result<(), StoreError> {
        self.backend
            .copy_epoch_keys(backend_id, src_schema, dst_schema, epochs)?;
        // Evict every overwritten epoch from the in-memory cache so the next open reloads the
        // copied key material rather than reusing a pre-copy cached entry for the same epoch.
        for &epoch in epochs {
            self.cache.evict_epoch(backend_id, dst_schema, epoch);
        }
        let _ = self.cache.force_refresh(self.backend.as_ref());
        self.notify_reaper();
        Ok(())
    }

    /// Evict a set of `(backend_id, schema_name, epoch)` entries from this instance's in-memory
    /// cache. Used after another [`Keyring`] instance overwrites epoch key material in place.
    pub(crate) fn evict_epochs(&self, backend_id: &str, schema_name: &str, epochs: &[u64]) {
        for &epoch in epochs {
            self.cache.evict_epoch(backend_id, schema_name, epoch);
        }
    }

    /// Inspect whether `(backend_id, schema_name, epoch)` is currently cached in memory.
    #[must_use]
    pub fn has_cached_epoch(&self, backend_id: &str, schema_name: &str, epoch: u64) -> bool {
        self.cache.has_cached_epoch(backend_id, schema_name, epoch)
    }

    /// Last generation observed by the in-memory cache.
    #[must_use]
    pub fn cached_generation(&self) -> u64 {
        self.cache.cached_generation()
    }

    /// Number of times the idle reaper has observed an empty cache and entered its parked wait
    /// (test-only helper for deterministic empty-to-first-key wakeup verification).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn reaper_idle_park_count(&self) -> usize {
        self.reaper_idle_parks.load(Ordering::Acquire)
    }
}
