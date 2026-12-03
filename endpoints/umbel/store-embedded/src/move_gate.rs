//! Unified embedded move-state gate (`move_gate`, D240).
//!
//! Every embedded open (via [`crate::EmbeddedBackend`] and direct constructors
//! `SqliteStore::open`, `SqliteMemoryStore::open`, `TantivyIndex::open`), read, write, index,
//! snapshot, emptiness probe, archive import, and move-target operation crosses [`check_unlocked`]
//! (or [`recover_and_check_open`] at backend open time) while holding `move.lock` shared (or
//! exclusive for move-state mutations) across the entire SQLite transaction or Tantivy call.
//!
//! Under D240, `<space_dir>/move.json` is the single authoritative record for all embedded
//! move-target (`copying`, `verified`, `switched`, `aborted`) and retirement (`retiring`,
//! `retired`) states. SQLite retains only `meta.store_id`, `meta.import_in_progress`, and
//! active-source `meta.move_frozen` (mirrored in `frozen.json`).
//!
//! ## Canonical Lock Acquisition Order (D204)
//!
//! 1. `move.lock` (shared or exclusive; or existing-only shared on unprovisioned memory reads)
//! 2. `handle.lock` (exclusive only for retire / roll-forward / `prepare` Step 0; shared for
//!    long-lived snapshots / checked index writers)
//! 3. [`crate::ConnectionLimit`] turn (`limit::enter`, reentrant per thread)
//! 4. SQLite connection / transaction (`connect`, pooled borrow, `BEGIN IMMEDIATE`)

use std::path::Path;
use std::time::Duration;

use rusqlite::Connection;
use serde_json::Value;
use umbel_store::{RetiredMark, StoreError};

use crate::admin::{is_file_checked, retire_dir_resume_locked, symlink_exists_checked};
use crate::archive::checks::cleanup_interrupted_import_locked;
use crate::move_state::{
    MoveFile, MoveFileState, SpaceBinding, check_no_legacy_meta_keys, ensure_move_file_durable,
    frozen_path, lock_existing_move_lock_shared, lock_space_exclusive, read_db_meta_unlocked,
    read_meta_frozen, read_meta_import_in_progress, read_move_file, read_store_id,
};
use crate::{
    ConnectionLimit, DATABASE_FILE, KEYS_FILE, MEMORY_FILE, MoveRecordVerifier, STORE_DIR,
    StoreOptions,
};

/// Authenticated `state` field parsed from a `store-move.v1` JSON record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MoveRecordState {
    Copying,
    Verified,
    Switched,
    Retired,
    Aborted,
}

impl MoveRecordState {
    /// Parse a single `store-move.v1` state string.
    #[must_use]
    pub(crate) fn parse_str(raw: &str) -> Option<Self> {
        match raw {
            "copying" => Some(Self::Copying),
            "verified" => Some(Self::Verified),
            "switched" => Some(Self::Switched),
            "retired" => Some(Self::Retired),
            "aborted" => Some(Self::Aborted),
            _ => None,
        }
    }

    /// Parse a slice of state names supplied by a move caller into typed [`MoveRecordState`]s.
    pub(crate) fn parse_slice(states: &[&str]) -> Result<Vec<Self>, StoreError> {
        states
            .iter()
            .map(|s| {
                Self::parse_str(s)
                    .ok_or_else(|| StoreError::invalid(format!("unknown move record state `{s}`")))
            })
            .collect()
    }

    /// Whether this move state is pre-switch (ordinary readers and writers must not see it).
    #[must_use]
    pub(crate) const fn is_pre_switch(self) -> bool {
        matches!(self, Self::Copying | Self::Verified | Self::Aborted)
    }
}

/// Summary of a structurally validated and cryptographically authenticated `store-move.v1` record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct VerifiedMoveRecord {
    pub(crate) id: String,
    pub(crate) state: MoveRecordState,
}

/// Canonical durable move state observed on an embedded space directory (4 clean states, D240).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum MoveState {
    /// Active (or empty/unprovisioned) space: either `move.json` is absent or `move.json` is
    /// `switched` (a live served move target).
    Active {
        frozen: bool,
        move_id: Option<String>,
        store_db_id: Option<String>,
        memory_db_id: Option<String>,
        switched_record: Option<VerifiedMoveRecord>,
    },
    /// Multi-database archive import is active or crashed (`meta.import_in_progress` set).
    ImportInProgress {
        frozen: bool,
        move_id: Option<String>,
        store_db_id: Option<String>,
        memory_db_id: Option<String>,
        move_record: Option<VerifiedMoveRecord>,
    },
    /// Authenticated pre-switch move target (`copying`, `verified`, or `aborted`).
    TargetPreSwitch {
        store_id: String,
        memory_store_id: Option<String>,
        record: VerifiedMoveRecord,
    },
    /// Retired or retiring (`retiring` has `mark.completed == false`; `retired` has
    /// `mark.completed == true`).
    Retired {
        mark: RetiredMark,
        aborted: bool,
        store_id: Option<String>,
        memory_store_id: Option<String>,
        preserved_move_record: Option<String>,
    },
}

impl MoveState {
    /// Extract the open-time [`SpaceBinding`] (`move_id`, `store_db_id`, `memory_db_id`).
    #[must_use]
    pub(crate) fn space_binding(&self) -> SpaceBinding {
        match self {
            Self::Active {
                move_id,
                store_db_id,
                memory_db_id,
                ..
            }
            | Self::ImportInProgress {
                move_id,
                store_db_id,
                memory_db_id,
                ..
            } => SpaceBinding::Bound {
                move_id: move_id.clone(),
                store_db_id: store_db_id.clone(),
                memory_db_id: memory_db_id.clone(),
            },
            Self::TargetPreSwitch {
                store_id,
                memory_store_id,
                record,
            } => SpaceBinding::Bound {
                move_id: Some(record.id.clone()),
                store_db_id: Some(store_id.clone()),
                memory_db_id: memory_store_id.clone(),
            },
            Self::Retired { mark, .. } => SpaceBinding::Bound {
                move_id: Some(mark.move_id.clone()),
                store_db_id: None,
                memory_db_id: None,
            },
        }
    }

    /// Whether the observed state carries an active freeze mark.
    #[must_use]
    pub(crate) fn is_frozen(&self) -> bool {
        match self {
            Self::Active { frozen, .. } | Self::ImportInProgress { frozen, .. } => *frozen,
            Self::TargetPreSwitch { .. } | Self::Retired { .. } => false,
        }
    }
}

/// Operation crossing the move-state gate.
#[derive(Debug, Clone, Copy)]
pub(crate) enum GatePurpose<'a> {
    /// Ordinary space open (`EmbeddedBackend::open_space_in`, direct constructors).
    Open,
    /// Administrative pre-switch open (`EmbeddedBackend::open_space_for_move_admin`,
    /// `EmbeddedBackend::ensure_space_not_retired`).
    AdminOpen,
    /// Ordinary read (`Pool::with`, `MemoryPool::read`, `TantivyIndex` reads, public snapshot,
    /// unguarded aux export / graph applied).
    Reader {
        binding: Option<&'a SpaceBinding>,
        /// Check only `store.sqlite3` binding (`true` for doc/index readers, `false` for memory).
        doc_only: bool,
    },
    /// Administrative read (`Pool::with_admin`, `MemoryPool::read_admin`,
    /// `TantivyIndex::{check_for_admin, applied_for_admin}`).
    AdminRead,
    /// Post-import snapshot verification (`EmbeddedSpaceSnapshot::open_pinned_for_verify`,
    /// `export_unlocked`) running under exclusive `move.lock` while `meta.import_in_progress` is
    /// still set.
    ImportVerify,
    /// Ordinary write (`Pool::write_tx`, `MemoryPool::write`, ordinary archive import).
    Writer {
        binding: Option<&'a SpaceBinding>,
        allow_import_in_progress: bool,
        /// Check only `store.sqlite3` binding (`true` for `Pool::write_tx` / doc imports,
        /// `false` for `MemoryPool::write`).
        doc_only: bool,
    },
    /// Ordinary lexical index writer (`TantivyIndex::writer`, ordinary `CheckedWriterSession`).
    IndexWriter { binding: &'a SpaceBinding },
    /// Move-bound archive import (`import_archive_for_move`).
    MoveImport {
        expected_move_id: &'a str,
        expected_store_id: &'a str,
        bound_store_id: Option<&'a str>,
        allow_import_in_progress: bool,
    },
    /// Move-target operation (`verify_embedded_copying_target`, `set_embedded_graph_applied_for_move`,
    /// `read_embedded_graph_applied(Some)`, `export_embedded_move_aux(Some)`,
    /// `import_embedded_move_aux_for_move`, `TantivyIndex::*_for_move`, `CheckedWriterSession`
    /// move guard, `EmbeddedSpaceAdmin::check_for_move`, `EmbeddedSpaceSnapshot::open_for_move_target`,
    /// `transition_embedded_move_record_cas_with`).
    MoveTarget {
        expected_move_id: &'a str,
        expected_store_id: &'a str,
        allowed_states: &'a [MoveRecordState],
        for_write: bool,
    },
}

/// Inputs required to observe and authenticate a space's durable move state.
pub(crate) struct GateContext<'a> {
    pub(crate) space_dir: &'a Path,
    pub(crate) space: &'a str,
    pub(crate) timeout: Duration,
    pub(crate) limit: Option<&'a ConnectionLimit>,
    pub(crate) verifier: Option<&'a MoveRecordVerifier>,
    pub(crate) store_conn: Option<&'a Connection>,
    pub(crate) mem_conn: Option<&'a Connection>,
    pub(crate) side_effect_free: bool,
}

impl<'a> GateContext<'a> {
    #[must_use]
    pub(crate) fn new(
        space_dir: &'a Path,
        space: &'a str,
        timeout: Duration,
        limit: Option<&'a ConnectionLimit>,
        verifier: Option<&'a MoveRecordVerifier>,
    ) -> Self {
        Self {
            space_dir,
            space,
            timeout,
            limit,
            verifier,
            store_conn: None,
            mem_conn: None,
            side_effect_free: false,
        }
    }

    #[must_use]
    pub(crate) fn with_store_conn(mut self, conn: &'a Connection) -> Self {
        self.store_conn = Some(conn);
        self
    }

    #[must_use]
    pub(crate) fn with_mem_conn(mut self, conn: &'a Connection) -> Self {
        self.mem_conn = Some(conn);
        self
    }

    #[must_use]
    pub(crate) fn side_effect_free(mut self, enabled: bool) -> Self {
        self.side_effect_free = enabled;
        self
    }
}

/// Authenticate a target-state `move.json` (`Copying`, `Verified`, `Switched`, `Aborted`) and its
/// required signed `store-move.v1` `moveRecord` (D144 / D238 / D240).
pub(crate) fn authenticate_target_move_file(
    space: &str,
    mf: &MoveFile,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<VerifiedMoveRecord, StoreError> {
    mf.validate()?;
    let store_id = mf
        .store_id
        .as_deref()
        .ok_or_else(|| StoreError::Corrupt("move.json target state missing storeId".to_owned()))?;
    let raw = mf.move_record.as_deref().ok_or_else(|| {
        StoreError::Corrupt("move.json target state missing signed moveRecord".to_owned())
    })?;
    let val: Value = serde_json::from_str(raw)
        .map_err(|e| StoreError::Corrupt(format!("move.json moveRecord malformed: {e}")))?;
    let obj = val
        .as_object()
        .ok_or_else(|| StoreError::Corrupt("move.json moveRecord must be an object".into()))?;
    if obj.get("space").and_then(Value::as_str) != Some(space) {
        return Err(StoreError::Corrupt(format!(
            "move.json moveRecord space disagrees with `{space}`"
        )));
    }
    let to_obj = obj
        .get("to")
        .and_then(Value::as_object)
        .ok_or_else(|| StoreError::Corrupt("move.json moveRecord missing `to`".into()))?;
    if to_obj.get("backend").and_then(Value::as_str) != Some("embedded") {
        return Err(StoreError::Corrupt(
            "move.json moveRecord to.backend must be `embedded`".into(),
        ));
    }
    if to_obj.get("storeId").and_then(Value::as_str) != Some(store_id) {
        return Err(StoreError::Corrupt(format!(
            "move.json moveRecord to.storeId disagrees with storeId `{store_id}`"
        )));
    }
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| StoreError::Corrupt("move.json moveRecord missing `id`".into()))?
        .to_owned();
    if id != mf.move_id {
        return Err(StoreError::Corrupt(format!(
            "move.json moveRecord id `{id}` disagrees with moveId `{}`",
            mf.move_id
        )));
    }
    if !store_id.starts_with(&format!("mv:{id}:")) {
        return Err(StoreError::Corrupt(format!(
            "move.json moveRecord id disagrees with move-bound storeId `{store_id}`"
        )));
    }
    let state = obj
        .get("state")
        .and_then(Value::as_str)
        .and_then(MoveRecordState::parse_str)
        .ok_or_else(|| StoreError::Corrupt("move.json moveRecord has invalid state".into()))?;
    let state_matches = match mf.state {
        MoveFileState::Copying => state == MoveRecordState::Copying,
        MoveFileState::Verified => state == MoveRecordState::Verified,
        MoveFileState::Switched => {
            matches!(state, MoveRecordState::Switched | MoveRecordState::Retired)
        }
        MoveFileState::Aborted => state == MoveRecordState::Aborted,
        MoveFileState::Retiring | MoveFileState::Retired => false,
    };
    if !state_matches {
        return Err(StoreError::Corrupt(format!(
            "move.json state {:?} disagrees with moveRecord state {:?}",
            mf.state, state
        )));
    }
    let verify = verifier.ok_or(StoreError::Unavailable { retryable: false })?;
    verify(space, store_id, raw)?;
    Ok(VerifiedMoveRecord { id, state })
}

/// Authenticate a retirement-state `move.json` (`Retiring` or `Retired`) and its signed
/// `moveRecord` (when present) before answering `Retired`, rolling forward, or superseding
/// (D144 / D238 / D240).
pub(crate) fn authenticate_retirement_move_file(
    space: &str,
    mf: &MoveFile,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<Option<VerifiedMoveRecord>, StoreError> {
    mf.validate()?;
    let Some(raw) = mf.move_record.as_deref() else {
        return Ok(None);
    };
    let verify = verifier.ok_or(StoreError::Unavailable { retryable: false })?;
    let val: Value = serde_json::from_str(raw)
        .map_err(|e| StoreError::Corrupt(format!("move.json moveRecord malformed: {e}")))?;
    let obj = val
        .as_object()
        .ok_or_else(|| StoreError::Corrupt("move.json moveRecord must be an object".into()))?;
    if obj.get("space").and_then(Value::as_str) != Some(space) {
        return Err(StoreError::Corrupt(format!(
            "move.json moveRecord space disagrees with `{space}`"
        )));
    }
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| StoreError::Corrupt("move.json moveRecord missing `id`".into()))?
        .to_owned();
    if id != mf.move_id {
        return Err(StoreError::Corrupt(format!(
            "move.json moveRecord id `{id}` disagrees with retirement moveId `{}`",
            mf.move_id
        )));
    }
    let state = obj
        .get("state")
        .and_then(Value::as_str)
        .and_then(MoveRecordState::parse_str)
        .ok_or_else(|| StoreError::Corrupt("move.json moveRecord has invalid state".into()))?;
    let target_backend = mf.target_backend.as_deref().unwrap_or("");
    let side_store_id = if mf.aborted {
        if state != MoveRecordState::Aborted {
            return Err(StoreError::Corrupt(format!(
                "aborted move.json requires aborted moveRecord state, found {:?}",
                state
            )));
        }
        let to_obj = obj
            .get("to")
            .and_then(Value::as_object)
            .ok_or_else(|| StoreError::Corrupt("move.json moveRecord missing `to`".into()))?;
        if to_obj.get("backend").and_then(Value::as_str) != Some("embedded") {
            return Err(StoreError::Corrupt(
                "aborted move.json moveRecord to.backend must be `embedded`".into(),
            ));
        }
        let to_sid = to_obj
            .get("storeId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| StoreError::Corrupt("move.json moveRecord missing to.storeId".into()))?;
        if let Some(file_sid) = mf.store_id.as_deref()
            && file_sid != to_sid
        {
            return Err(StoreError::Corrupt(format!(
                "aborted move.json storeId `{file_sid}` disagrees with moveRecord to.storeId `{to_sid}`"
            )));
        }
        if let Some(from_backend) = obj
            .get("from")
            .and_then(|f| f.get("backend"))
            .and_then(Value::as_str)
            && !target_backend.is_empty()
            && from_backend != target_backend
        {
            return Err(StoreError::Corrupt(format!(
                "aborted move.json targetBackend `{target_backend}` disagrees with moveRecord from.backend `{from_backend}`"
            )));
        }
        to_sid.to_owned()
    } else {
        if !matches!(state, MoveRecordState::Switched | MoveRecordState::Retired) {
            return Err(StoreError::Corrupt(format!(
                "source retirement move.json carries non-switched moveRecord state {:?}",
                state
            )));
        }
        let from_obj = obj
            .get("from")
            .and_then(Value::as_object)
            .ok_or_else(|| StoreError::Corrupt("move.json moveRecord missing `from`".into()))?;
        if from_obj.get("backend").and_then(Value::as_str) != Some("embedded") {
            return Err(StoreError::Corrupt(
                "source retirement move.json moveRecord from.backend must be `embedded`".into(),
            ));
        }
        let to_backend = obj
            .get("to")
            .and_then(|t| t.get("backend"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if to_backend != target_backend {
            return Err(StoreError::Corrupt(format!(
                "source retirement move.json targetBackend `{target_backend}` disagrees with moveRecord to.backend `{to_backend}`"
            )));
        }
        let from_sid = from_obj
            .get("storeId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                StoreError::Corrupt(
                    "source retirement move.json moveRecord missing from.storeId".into(),
                )
            })?;
        // Bind signed `from.storeId` to the independently observed source identity:
        // `store.sqlite3` when present, or `memory.sqlite3` for a memory-only source (R8 #1).
        let observed_source_sid = mf.store_id.as_deref().or(mf.memory_store_id.as_deref());
        if let Some(expected_sid) = observed_source_sid
            && expected_sid != from_sid
        {
            return Err(StoreError::Corrupt(format!(
                "source retirement move.json storeId `{expected_sid}` disagrees with moveRecord from.storeId `{from_sid}`"
            )));
        }
        observed_source_sid.unwrap_or(from_sid).to_owned()
    };
    verify(space, &side_store_id, raw)?;
    Ok(Some(VerifiedMoveRecord { id, state }))
}

/// Write policy for [`commit_move_file_transition`] (D240).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MoveWriteMode {
    /// Any `store-move` protocol state transition (`prepare`, `import` stamp/clear, `move_aux`
    /// stamp, CAS, `retire_embedded_space_dir_with_record`, `aborted` roll-forward, Step 4 for a
    /// signed retirement): a signed `moveRecord` and [`MoveRecordVerifier`] are ALWAYS mandatory.
    MoveProtocol,
    /// Standalone non-move `StoreAdmin::retire` (e.g. conformance suite / manual administrative
    /// retirement): the ONLY D240 path allowed to omit `moveRecord`, and ONLY on
    /// `None | Switched -> Retiring` (`aborted = false`, and from `Switched` only for a distinct
    /// `move_id`) and `Retiring -> Retired` when `from.move_record.is_none()`.
    StandaloneAdminRetire,
}

/// Single authoritative writer for `<space_dir>/move.json` (D240).
///
/// Caller MUST hold `move.lock` exclusively. Reads any existing `move.json`, enforces the exact
/// D240 `(from_state, to_state)` transition table, authenticates any outgoing signed `moveRecord`
/// and the incoming `next` record unconditionally (requiring a [`MoveRecordVerifier`] for every
/// move-protocol write), and only then publishes `next` atomically via
/// [`crate::move_state::write_move_file_unchecked_from_gate`].
pub(crate) fn commit_move_file_transition(
    space_dir: &Path,
    space: &str,
    next: &MoveFile,
    mode: MoveWriteMode,
    verifier: Option<&MoveRecordVerifier>,
    timeout: Duration,
) -> Result<(), StoreError> {
    next.validate()?;
    let current = read_move_file(space_dir)?;
    if let Some(ref cur) = current {
        cur.validate()?;
    }

    match (current.as_ref(), next.state) {
        // -----------------------------------------------------------------
        // 1. From `None` (absent move.json)
        // -----------------------------------------------------------------
        (None, MoveFileState::Copying) => {
            if mode != MoveWriteMode::MoveProtocol {
                return Err(StoreError::invalid(
                    "fresh copying move.json requires MoveProtocol mode",
                ));
            }
            let _ = authenticate_target_move_file(space, next, verifier)?;
        }
        (None, MoveFileState::Retiring) => {
            if next.aborted {
                return Err(StoreError::Busy);
            }
            if mode == MoveWriteMode::MoveProtocol {
                if verifier.is_none() {
                    return Err(StoreError::Unavailable { retryable: false });
                }
                if next.move_record.is_none() {
                    return Err(StoreError::Corrupt(
                        "move-protocol source retirement missing signed moveRecord".to_owned(),
                    ));
                }
            }
            let _ = authenticate_retirement_move_file(space, next, verifier)?;
        }
        (
            None,
            MoveFileState::Verified
            | MoveFileState::Switched
            | MoveFileState::Aborted
            | MoveFileState::Retired,
        ) => {
            return Err(StoreError::invalid(format!(
                "illegal move.json state transition: None -> {:?}",
                next.state
            )));
        }

        // -----------------------------------------------------------------
        // 2. From `Copying`
        // -----------------------------------------------------------------
        (Some(cur), MoveFileState::Copying) if cur.state == MoveFileState::Copying => {
            if mode != MoveWriteMode::MoveProtocol {
                return Err(StoreError::invalid(
                    "copying memoryStoreId update requires MoveProtocol mode",
                ));
            }
            let _ = authenticate_target_move_file(space, cur, verifier)?;
            if next.move_id != cur.move_id
                || next.store_id != cur.store_id
                || next.move_record != cur.move_record
                || next.aborted
            {
                return Err(StoreError::Busy);
            }
            let _ = authenticate_target_move_file(space, next, verifier)?;
        }
        (Some(cur), MoveFileState::Verified | MoveFileState::Aborted)
            if cur.state == MoveFileState::Copying =>
        {
            if mode != MoveWriteMode::MoveProtocol {
                return Err(StoreError::invalid(
                    "target CAS transition requires MoveProtocol mode",
                ));
            }
            let _ = authenticate_target_move_file(space, cur, verifier)?;
            if next.move_id != cur.move_id || next.store_id != cur.store_id || next.aborted {
                return Err(StoreError::Busy);
            }
            let _ = authenticate_target_move_file(space, next, verifier)?;
        }
        (Some(cur), MoveFileState::Retiring)
            if matches!(
                cur.state,
                MoveFileState::Copying | MoveFileState::Verified | MoveFileState::Aborted
            ) =>
        {
            if mode != MoveWriteMode::MoveProtocol {
                return Err(StoreError::Busy);
            }
            let _ = authenticate_target_move_file(space, cur, verifier)?;
            if next.move_id != cur.move_id || !next.aborted || next.store_id != cur.store_id {
                return Err(StoreError::Busy);
            }
            if verifier.is_none() {
                return Err(StoreError::Unavailable { retryable: false });
            }
            if next.move_record.is_none() {
                return Err(StoreError::Corrupt(
                    "aborted retirement missing signed moveRecord".to_owned(),
                ));
            }
            let _ = authenticate_retirement_move_file(space, next, verifier)?;
        }

        // -----------------------------------------------------------------
        // 3. From `Verified`
        // -----------------------------------------------------------------
        (Some(cur), MoveFileState::Switched) if cur.state == MoveFileState::Verified => {
            if mode != MoveWriteMode::MoveProtocol {
                return Err(StoreError::invalid(
                    "verified -> switched transition requires MoveProtocol mode",
                ));
            }
            let _ = authenticate_target_move_file(space, cur, verifier)?;
            if next.move_id != cur.move_id || next.store_id != cur.store_id || next.aborted {
                return Err(StoreError::Busy);
            }
            let verified_next = authenticate_target_move_file(space, next, verifier)?;
            if verified_next.state != MoveRecordState::Switched {
                return Err(StoreError::invalid(format!(
                    "verified -> switched requires moveRecord state switched, got {:?}",
                    verified_next.state
                )));
            }
        }
        (Some(cur), MoveFileState::Aborted) if cur.state == MoveFileState::Verified => {
            if mode != MoveWriteMode::MoveProtocol {
                return Err(StoreError::invalid(
                    "verified -> aborted transition requires MoveProtocol mode",
                ));
            }
            let _ = authenticate_target_move_file(space, cur, verifier)?;
            if next.move_id != cur.move_id || next.store_id != cur.store_id || next.aborted {
                return Err(StoreError::Busy);
            }
            let _ = authenticate_target_move_file(space, next, verifier)?;
        }

        // -----------------------------------------------------------------
        // 4. From `Switched`
        // -----------------------------------------------------------------
        (Some(cur), MoveFileState::Switched) if cur.state == MoveFileState::Switched => {
            // Only legal in-place `Switched -> Switched` update is recording the source's
            // completion (`moveRecord.state`: `Switched -> Retired`).
            if mode != MoveWriteMode::MoveProtocol {
                return Err(StoreError::invalid(
                    "switched -> switched update requires MoveProtocol mode",
                ));
            }
            let verified_cur = authenticate_target_move_file(space, cur, verifier)?;
            if next.move_id != cur.move_id || next.store_id != cur.store_id || next.aborted {
                return Err(StoreError::Busy);
            }
            let verified_next = authenticate_target_move_file(space, next, verifier)?;
            if verified_cur.state != MoveRecordState::Switched
                || verified_next.state != MoveRecordState::Retired
            {
                return Err(StoreError::invalid(format!(
                    "illegal switched moveRecord transition: {:?} -> {:?}",
                    verified_cur.state, verified_next.state
                )));
            }
        }
        (Some(cur), MoveFileState::Retiring) if cur.state == MoveFileState::Switched => {
            // A switched live space may only be retired as the source of a DISTINCT newer move
            // (or standalone admin retirement with a distinct move_id), NEVER as an abort or under
            // its own move_id.
            let _ = authenticate_target_move_file(space, cur, verifier)?;
            if next.aborted || next.move_id == cur.move_id {
                return Err(StoreError::Busy);
            }
            if mode == MoveWriteMode::MoveProtocol {
                if verifier.is_none() {
                    return Err(StoreError::Unavailable { retryable: false });
                }
                if next.move_record.is_none() {
                    return Err(StoreError::Corrupt(
                        "move-protocol source retirement missing signed moveRecord".to_owned(),
                    ));
                }
            }
            let _ = authenticate_retirement_move_file(space, next, verifier)?;
        }

        // -----------------------------------------------------------------
        // 5. From `Retiring`
        // -----------------------------------------------------------------
        (Some(cur), MoveFileState::Retired) if cur.state == MoveFileState::Retiring => {
            let _ = authenticate_retirement_move_file(space, cur, verifier)?;
            if next.move_id != cur.move_id
                || next.store_id != cur.store_id
                || next.memory_store_id != cur.memory_store_id
                || next.target_backend != cur.target_backend
                || next.retired_at != cur.retired_at
                || next.aborted != cur.aborted
                || next.move_record != cur.move_record
            {
                return Err(StoreError::Corrupt(
                    "retired move.json disagrees with retiring move.json".to_owned(),
                ));
            }
            if mode == MoveWriteMode::MoveProtocol {
                if verifier.is_none() {
                    return Err(StoreError::Unavailable { retryable: false });
                }
                if next.move_record.is_none() {
                    return Err(StoreError::Corrupt(
                        "move-protocol retirement completion missing signed moveRecord".to_owned(),
                    ));
                }
            }
            let _ = authenticate_retirement_move_file(space, next, verifier)?;
        }

        // -----------------------------------------------------------------
        // 6. From `Retired`
        // -----------------------------------------------------------------
        (Some(cur), MoveFileState::Copying) if cur.state == MoveFileState::Retired => {
            if mode != MoveWriteMode::MoveProtocol {
                return Err(StoreError::invalid(
                    "superseding retired tombstone requires MoveProtocol mode",
                ));
            }
            ensure_move_file_durable(space_dir)?;
            let _ = authenticate_retirement_move_file(space, cur, verifier)?;
            if next.move_id == cur.move_id {
                return Err(StoreError::Retired {
                    to: cur.target_backend.clone(),
                });
            }
            let _ = authenticate_target_move_file(space, next, verifier)?;
        }
        (Some(cur), _) if cur.state == MoveFileState::Retired => {
            let _ = authenticate_retirement_move_file(space, cur, verifier)?;
            return Err(StoreError::Retired {
                to: cur.target_backend.clone(),
            });
        }

        // -----------------------------------------------------------------
        // 7. Every other `(from_state, to_state)` pair is FORBIDDEN.
        // -----------------------------------------------------------------
        (Some(cur), _) => {
            return Err(StoreError::invalid(format!(
                "illegal move.json state transition: {:?} -> {:?}",
                cur.state, next.state
            )));
        }
    }

    crate::move_state::write_move_file_unchecked_from_gate(space_dir, next, timeout)
}

/// Synchronize `move.json.memoryStoreId` with the live `memory.sqlite3` `meta.store_id`
/// (`Some(id)` if provisioned, `None` if absent or schema-less placeholder) through
/// [`commit_move_file_transition`] whenever `move.json` is `copying` (D240 / R7 #9 / R8 #4).
/// Caller MUST hold `move.lock` exclusively.
pub(crate) fn sync_copying_memory_store_id(
    space_dir: &Path,
    space: &str,
    verifier: Option<&MoveRecordVerifier>,
    timeout: Duration,
) -> Result<(), StoreError> {
    let Some(mf) = read_move_file(space_dir)? else {
        return Ok(());
    };
    if mf.state != MoveFileState::Copying {
        return Ok(());
    }
    let live_mem_sid = read_db_meta_unlocked(space_dir, MEMORY_FILE, read_store_id)?.flatten();
    if mf.memory_store_id == live_mem_sid {
        return Ok(());
    }
    let updated = MoveFile {
        memory_store_id: live_mem_sid,
        ..mf
    };
    commit_move_file_transition(
        space_dir,
        space,
        &updated,
        MoveWriteMode::MoveProtocol,
        verifier,
        timeout,
    )
}

struct DbMetaSnapshot {
    store_id: Option<String>,
    frozen: bool,
    import_in_progress: bool,
}

fn read_conn_meta_snapshot(conn: &Connection) -> Result<Option<DbMetaSnapshot>, StoreError> {
    let has_meta: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| StoreError::from(crate::error::Fail::Sql(e)))?;
    if !has_meta {
        return Ok(None);
    }
    check_no_legacy_meta_keys(conn).map_err(StoreError::from)?;
    let store_id = read_store_id(conn).map_err(StoreError::from)?;
    let frozen = read_meta_frozen(conn).map_err(StoreError::from)?.is_some();
    let import_in_progress = read_meta_import_in_progress(conn)
        .map_err(StoreError::from)?
        .is_some();
    Ok(Some(DbMetaSnapshot {
        store_id,
        frozen,
        import_in_progress,
    }))
}

fn read_path_store_meta_snapshot(space_dir: &Path) -> Result<Option<DbMetaSnapshot>, StoreError> {
    read_db_meta_unlocked(space_dir, DATABASE_FILE, |conn| {
        let store_id = read_store_id(conn)?;
        let frozen = read_meta_frozen(conn)?.is_some();
        let import_in_progress = read_meta_import_in_progress(conn)?.is_some();
        Ok(DbMetaSnapshot {
            store_id,
            frozen,
            import_in_progress,
        })
    })
}

fn read_path_mem_meta_snapshot(space_dir: &Path) -> Result<Option<DbMetaSnapshot>, StoreError> {
    read_db_meta_unlocked(space_dir, MEMORY_FILE, |conn| {
        let store_id = read_store_id(conn)?;
        let frozen = read_meta_frozen(conn)?.is_some();
        Ok(DbMetaSnapshot {
            store_id,
            frozen,
            import_in_progress: false,
        })
    })
}

/// Observe and cryptographically authenticate a space's complete durable move state.
///
/// Caller must hold `move.lock` (shared or exclusive), OR set `ctx.side_effect_free = true` (used
/// by unprovisioned `MemoryPool::read` when `memory.sqlite3` does not exist yet: acquires any
/// existing `move.lock` shared without creating files, retries once if `move.lock` appeared
/// concurrently, reads `move.json`, and touches no SQLite DB).
pub(crate) fn observe_unlocked(ctx: &GateContext<'_>) -> Result<MoveState, StoreError> {
    if ctx.side_effect_free {
        return observe_side_effect_free(ctx);
    }
    observe_inner(ctx, false)
}

fn observe_side_effect_free(ctx: &GateContext<'_>) -> Result<MoveState, StoreError> {
    let mut attempt = 0_u8;
    loop {
        let had_lock_file = ctx
            .space_dir
            .join(crate::move_state::MOVE_LOCK_FILE)
            .exists();
        let _existing_lock = lock_existing_move_lock_shared(ctx.space_dir, ctx.timeout)?;
        // Canonical lock order (D204): existing `move.lock` shared -> `ConnectionLimit`.
        let _turn = crate::limit::enter(ctx.limit, ctx.timeout)?;
        let state = observe_inner(ctx, true)?;
        if _existing_lock.is_none()
            && !had_lock_file
            && ctx
                .space_dir
                .join(crate::move_state::MOVE_LOCK_FILE)
                .exists()
            && attempt == 0
        {
            attempt += 1;
            continue;
        }
        return Ok(state);
    }
}

fn observe_inner(ctx: &GateContext<'_>, no_db_probes: bool) -> Result<MoveState, StoreError> {
    let move_file = read_move_file(ctx.space_dir)?;

    // 1. Retiring or Retired: single authoritative file decides immediately (zero SQLite opens!).
    if let Some(mf) = move_file.as_ref()
        && mf.state.is_retiring_or_retired()
    {
        let _ = authenticate_retirement_move_file(ctx.space, mf, ctx.verifier)?;
        let mark = mf.retired_mark().ok_or_else(|| {
            StoreError::Corrupt("move.json retiring/retired missing retired mark".to_owned())
        })?;
        // In `retired` (completed), no live database or keyfile may survive on disk (D240).
        if mf.state == MoveFileState::Retired {
            let store_dir = ctx.space_dir.join(STORE_DIR);
            if symlink_exists_checked(&store_dir.join(DATABASE_FILE))?
                || symlink_exists_checked(&store_dir.join(MEMORY_FILE))?
                || symlink_exists_checked(&store_dir.join(KEYS_FILE))?
            {
                return Err(StoreError::Corrupt(
                    "completed move.json retirement has surviving store files".to_owned(),
                ));
            }
        }
        return Ok(MoveState::Retired {
            mark,
            aborted: mf.aborted,
            store_id: mf.store_id.clone(),
            memory_store_id: mf.memory_store_id.clone(),
            preserved_move_record: mf.move_record.clone(),
        });
    }

    // 2. Read open SQLite connections (or probe store.sqlite3 when not side-effect-free and needed).
    let store_snap = if let Some(conn) = ctx.store_conn {
        read_conn_meta_snapshot(conn)?
    } else if !no_db_probes {
        let _turn = crate::limit::enter(ctx.limit, ctx.timeout)?;
        read_path_store_meta_snapshot(ctx.space_dir)?
    } else {
        None
    };

    let mem_snap = if let Some(conn) = ctx.mem_conn {
        read_conn_meta_snapshot(conn)?
    } else {
        None
    };

    let file_frozen = symlink_exists_checked(&frozen_path(ctx.space_dir))?;
    let frozen = file_frozen
        || store_snap.as_ref().is_some_and(|s| s.frozen)
        || mem_snap.as_ref().is_some_and(|s| s.frozen);
    let import_in_progress = store_snap.as_ref().is_some_and(|s| s.import_in_progress);
    let store_db_id = store_snap.as_ref().and_then(|s| s.store_id.clone());
    let mem_db_id = mem_snap.as_ref().and_then(|s| s.store_id.clone());

    match move_file {
        // 3. No `move.json`: ordinary active or empty space.
        None => {
            // Deleting `move.json` must NEVER unlock a move-bound `mv:` database (D240).
            if let Some(sid) = store_db_id.as_deref()
                && sid.starts_with("mv:")
            {
                return Err(StoreError::Corrupt(format!(
                    "move-bound embedded store `{sid}` is missing move.json"
                )));
            }
            if import_in_progress {
                Ok(MoveState::ImportInProgress {
                    frozen,
                    move_id: None,
                    store_db_id,
                    memory_db_id: mem_db_id,
                    move_record: None,
                })
            } else {
                Ok(MoveState::Active {
                    frozen,
                    move_id: None,
                    store_db_id,
                    memory_db_id: mem_db_id,
                    switched_record: None,
                })
            }
        }
        // 4. Target states (`Copying`, `Verified`, `Switched`, `Aborted`).
        Some(mf) => {
            let verified = authenticate_target_move_file(ctx.space, &mf, ctx.verifier)?;
            let expected_sid = mf.store_id.as_deref().ok_or_else(|| {
                StoreError::Corrupt("move.json target state missing storeId".to_owned())
            })?;
            // Whenever `store.sqlite3` exists with a `meta` table, its `meta.store_id` MUST equal
            // `move.json.storeId` (D240).
            if let Some(snap) = store_snap.as_ref()
                && snap.store_id.as_deref() != Some(expected_sid)
            {
                return Err(StoreError::Corrupt(format!(
                    "store.sqlite3 meta.store_id disagrees with move.json storeId `{expected_sid}`"
                )));
            }
            // Whenever `memoryStoreId` is stamped in `move.json` and `memory.sqlite3` is inspected,
            // its `meta.store_id` MUST match `memoryStoreId`.
            if let Some(expected_msid) = mf.memory_store_id.as_deref()
                && let Some(msnap) = mem_snap.as_ref()
                && msnap.store_id.as_deref() != Some(expected_msid)
            {
                return Err(StoreError::Corrupt(format!(
                    "memory.sqlite3 meta.store_id disagrees with move.json memoryStoreId `{expected_msid}`"
                )));
            }
            let effective_mem_id = mem_db_id.or_else(|| mf.memory_store_id.clone());
            if import_in_progress {
                return Ok(MoveState::ImportInProgress {
                    frozen,
                    move_id: Some(mf.move_id),
                    store_db_id: Some(expected_sid.to_owned()),
                    memory_db_id: effective_mem_id,
                    move_record: Some(verified),
                });
            }
            if mf.state == MoveFileState::Switched {
                // R8 #2: establish the D240 post-rename observer durability barrier once per
                // `(space_dir, move_id, store_id)` per process before ANY open or retained handle
                // serves an observed `switched` publication under `move.lock`.
                crate::move_state::ensure_switched_move_durable_cached(
                    ctx.space_dir,
                    &mf.move_id,
                    expected_sid,
                )?;
                Ok(MoveState::Active {
                    frozen,
                    move_id: Some(mf.move_id),
                    store_db_id: Some(expected_sid.to_owned()),
                    memory_db_id: effective_mem_id,
                    switched_record: Some(verified),
                })
            } else {
                Ok(MoveState::TargetPreSwitch {
                    store_id: expected_sid.to_owned(),
                    memory_store_id: mf.memory_store_id,
                    record: verified,
                })
            }
        }
    }
}

/// Validate an open handle's [`SpaceBinding`] against the observed state (D240).
///
/// - `move_id` is NEVER a wildcard: any change (`None -> Some`, `mv-1 -> mv-2`, `Some -> None`)
///   answers `StoreError::Retired { to: None }`.
/// - `store_db_id` / `memory_db_id` allow `None -> Some(id)` first-provision adoption ONLY while
///   `move_id` is unchanged; `Some(a) -> Some(b)` or `Some(a) -> None` (checked against the on-disk
///   path) answers `StoreError::Retired { to: None }`.
pub(crate) fn verify_handle_binding(
    ctx: &GateContext<'_>,
    binding: &SpaceBinding,
    observed_move_id: Option<&str>,
    observed_store_id: Option<&str>,
    observed_mem_id: Option<&str>,
    doc_only: bool,
) -> Result<(), StoreError> {
    let (bound_move_id, bound_store_id, bound_mem_id) = match binding {
        SpaceBinding::Bound {
            move_id,
            store_db_id,
            memory_db_id,
        } => (
            move_id.as_deref(),
            store_db_id.as_deref(),
            memory_db_id.as_deref(),
        ),
        SpaceBinding::Busy => return Err(StoreError::Busy),
        SpaceBinding::ReadFailed(msg) => {
            return Err(StoreError::Io(format!(
                "space incarnation identity could not be read at open: {msg}"
            )));
        }
    };

    // Rule 1: `move_id` is NEVER a wildcard.
    if bound_move_id != observed_move_id {
        return Err(StoreError::Retired { to: None });
    }

    // Rule 2: established `store_db_id` must match the on-disk `store.sqlite3` (never disappear
    // or swap).
    if let Some(expected_store) = bound_store_id {
        if !ctx.side_effect_free {
            let on_disk_store = if ctx.store_conn.is_none() {
                observed_store_id.map(str::to_owned)
            } else {
                // Re-check on-disk path when caller passed its own open connection so a handle
                // holding an unlinked Unix inode after Step 0 / replacement cannot pass.
                let _turn = crate::limit::enter(ctx.limit, ctx.timeout)?;
                read_path_store_meta_snapshot(ctx.space_dir)?.and_then(|s| s.store_id)
            };
            if on_disk_store.as_deref() != Some(expected_store) {
                return Err(StoreError::Retired { to: None });
            }
        } else if !is_file_checked(&ctx.space_dir.join(STORE_DIR).join(DATABASE_FILE))? {
            return Err(StoreError::Retired { to: None });
        } else if let Some(actual) = observed_store_id
            && actual != expected_store
        {
            return Err(StoreError::Retired { to: None });
        }
    }

    // Rule 3: for memory handles (`!doc_only`), established `memory_db_id` must match the on-disk
    // `memory.sqlite3` (never disappear or swap). `None -> Some` while `move_id` matches is valid
    // first-provision adoption.
    if !doc_only && let Some(expected_mem) = bound_mem_id {
        if !ctx.side_effect_free {
            let _turn = crate::limit::enter(ctx.limit, ctx.timeout)?;
            let on_disk_mem = read_path_mem_meta_snapshot(ctx.space_dir)?.and_then(|s| s.store_id);
            if on_disk_mem.as_deref() != Some(expected_mem) {
                return Err(StoreError::Retired { to: None });
            }
        } else if !is_file_checked(&ctx.space_dir.join(STORE_DIR).join(MEMORY_FILE))? {
            return Err(StoreError::Retired { to: None });
        } else if let Some(actual) = observed_mem_id
            && actual != expected_mem
        {
            return Err(StoreError::Retired { to: None });
        }
    }

    Ok(())
}

/// Pure policy decision mapping `(MoveState, GatePurpose)` -> `Ok(())` or the exact [`StoreError`].
pub(crate) fn evaluate_policy(
    ctx: &GateContext<'_>,
    state: &MoveState,
    purpose: GatePurpose<'_>,
) -> Result<(), StoreError> {
    match state {
        MoveState::Retired { mark, .. } => Err(StoreError::Retired {
            to: Some(mark.target_backend.clone()),
        }),

        MoveState::TargetPreSwitch {
            store_id, record, ..
        } => match purpose {
            GatePurpose::AdminOpen | GatePurpose::AdminRead | GatePurpose::ImportVerify => {
                if record.state == MoveRecordState::Aborted {
                    return Err(StoreError::Retired { to: None });
                }
                Ok(())
            }
            GatePurpose::Open
            | GatePurpose::Reader { .. }
            | GatePurpose::Writer { .. }
            | GatePurpose::IndexWriter { .. } => Err(StoreError::Busy),
            GatePurpose::MoveImport {
                expected_move_id,
                expected_store_id,
                bound_store_id,
                ..
            } => {
                if let Some(bound) = bound_store_id
                    && bound != expected_store_id
                {
                    return Err(StoreError::Busy);
                }
                if record.id != expected_move_id
                    || store_id != expected_store_id
                    || record.state != MoveRecordState::Copying
                {
                    return Err(StoreError::Busy);
                }
                Ok(())
            }
            GatePurpose::MoveTarget {
                expected_move_id,
                expected_store_id,
                allowed_states,
                ..
            } => {
                if record.id != expected_move_id
                    || store_id != expected_store_id
                    || !allowed_states.contains(&record.state)
                {
                    return Err(StoreError::Busy);
                }
                Ok(())
            }
        },

        MoveState::ImportInProgress {
            frozen,
            move_id,
            store_db_id,
            memory_db_id,
            move_record,
        } => match purpose {
            GatePurpose::ImportVerify => Ok(()),
            GatePurpose::Open
            | GatePurpose::AdminOpen
            | GatePurpose::Reader { .. }
            | GatePurpose::AdminRead
            | GatePurpose::IndexWriter { .. } => Err(StoreError::Busy),
            GatePurpose::Writer {
                binding,
                allow_import_in_progress,
                doc_only,
                ..
            } => {
                if *frozen {
                    return Err(StoreError::Frozen);
                }
                if !allow_import_in_progress {
                    return Err(StoreError::Busy);
                }
                if let Some(rec) = move_record
                    && rec.state.is_pre_switch()
                {
                    return Err(StoreError::Busy);
                }
                if let Some(b) = binding {
                    verify_handle_binding(
                        ctx,
                        b,
                        move_id.as_deref(),
                        store_db_id.as_deref(),
                        memory_db_id.as_deref(),
                        doc_only,
                    )?;
                }
                Ok(())
            }
            GatePurpose::MoveImport {
                expected_move_id,
                expected_store_id,
                bound_store_id,
                allow_import_in_progress,
            } => {
                if *frozen {
                    return Err(StoreError::Frozen);
                }
                if !allow_import_in_progress {
                    return Err(StoreError::Busy);
                }
                if let Some(bound) = bound_store_id
                    && bound != expected_store_id
                {
                    return Err(StoreError::Busy);
                }
                let Some(rec) = move_record else {
                    return Err(StoreError::Busy);
                };
                if rec.id != expected_move_id
                    || store_db_id.as_deref() != Some(expected_store_id)
                    || rec.state != MoveRecordState::Copying
                {
                    return Err(StoreError::Busy);
                }
                Ok(())
            }
            GatePurpose::MoveTarget { .. } => Err(StoreError::Busy),
        },

        MoveState::Active {
            frozen,
            move_id,
            store_db_id,
            memory_db_id,
            switched_record,
        } => match purpose {
            GatePurpose::Open
            | GatePurpose::AdminOpen
            | GatePurpose::AdminRead
            | GatePurpose::ImportVerify => Ok(()),
            GatePurpose::Reader { binding, doc_only } => {
                if let Some(b) = binding {
                    verify_handle_binding(
                        ctx,
                        b,
                        move_id.as_deref(),
                        store_db_id.as_deref(),
                        memory_db_id.as_deref(),
                        doc_only,
                    )?;
                }
                Ok(())
            }
            GatePurpose::Writer {
                binding, doc_only, ..
            } => {
                if *frozen {
                    return Err(StoreError::Frozen);
                }
                if let Some(b) = binding {
                    verify_handle_binding(
                        ctx,
                        b,
                        move_id.as_deref(),
                        store_db_id.as_deref(),
                        memory_db_id.as_deref(),
                        doc_only,
                    )?;
                }
                Ok(())
            }
            GatePurpose::IndexWriter { binding } => {
                if *frozen {
                    return Err(StoreError::Frozen);
                }
                verify_handle_binding(
                    ctx,
                    binding,
                    move_id.as_deref(),
                    store_db_id.as_deref(),
                    memory_db_id.as_deref(),
                    true,
                )
            }
            GatePurpose::MoveImport { .. } => Err(StoreError::Busy),
            GatePurpose::MoveTarget {
                expected_move_id,
                expected_store_id,
                allowed_states,
                for_write,
            } => {
                if for_write && *frozen {
                    return Err(StoreError::Frozen);
                }
                let Some(rec) = switched_record else {
                    return Err(StoreError::Busy);
                };
                if rec.id != expected_move_id
                    || store_db_id.as_deref() != Some(expected_store_id)
                    || !allowed_states.contains(&rec.state)
                {
                    return Err(StoreError::Busy);
                }
                Ok(())
            }
        },
    }
}

/// Observe and enforce [`GatePurpose`] while the caller holds `move.lock` (or `side_effect_free`).
pub(crate) fn check_unlocked(
    ctx: &GateContext<'_>,
    purpose: GatePurpose<'_>,
) -> Result<MoveState, StoreError> {
    let state = observe_unlocked(ctx)?;
    evaluate_policy(ctx, &state, purpose)?;
    Ok(state)
}

/// Full open-time gate and crash recovery (`EmbeddedBackend::open_space_in`,
/// `open_space_for_move_admin`, `ensure_space_not_retired`):
///
/// 1. Rolls forward any `retiring` or `aborted` `move.json` under exclusive `move.lock` +
///    `handle.lock` (after the D240 durability barrier and MAC authentication), then answers
///    `StoreError::Retired { to }`.
/// 2. Cleans up any crashed `meta.import_in_progress` under exclusive `move.lock` +
///    `ConnectionLimit`.
/// 3. Establishes the D240 post-rename observer durability barrier (`ensure_move_file_durable`)
///    when `move.json` is `switched` before serving.
/// 4. Enforces `purpose` (`Open` or `AdminOpen`).
pub(crate) fn recover_and_check_open(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
    purpose: GatePurpose<'_>,
) -> Result<MoveState, StoreError> {
    let timeout = Duration::from_millis(options.lock_timeout_ms);

    // Phase 1: check under exclusive `move.lock` ONLY when recovery is needed (`retiring`,
    // `aborted`, or `meta.import_in_progress`). Take shared lock first on the common path.
    let needs_recovery = {
        let _move_lock = crate::move_state::lock_space_shared(space_dir, timeout)?;
        let mf = read_move_file(space_dir)?;
        match mf.as_ref().map(|m| m.state) {
            Some(MoveFileState::Retiring | MoveFileState::Aborted) => true,
            Some(MoveFileState::Retired) => {
                ensure_move_file_durable(space_dir)?;
                let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
                return check_unlocked(&ctx, purpose);
            }
            Some(MoveFileState::Switched) => {
                // D240 observer durability barrier before serving a switched target.
                ensure_move_file_durable(space_dir)?;
                let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
                let state = observe_unlocked(&ctx)?;
                if matches!(state, MoveState::ImportInProgress { .. }) {
                    true
                } else {
                    evaluate_policy(&ctx, &state, purpose)?;
                    return Ok(state);
                }
            }
            Some(MoveFileState::Copying | MoveFileState::Verified) => {
                ensure_move_file_durable(space_dir)?;
                let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
                let state = observe_unlocked(&ctx)?;
                if matches!(state, MoveState::ImportInProgress { .. }) {
                    true
                } else {
                    evaluate_policy(&ctx, &state, purpose)?;
                    return Ok(state);
                }
            }
            None => {
                let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
                let state = observe_unlocked(&ctx)?;
                if matches!(state, MoveState::ImportInProgress { .. }) {
                    true
                } else {
                    evaluate_policy(&ctx, &state, purpose)?;
                    return Ok(state);
                }
            }
        }
    };

    if needs_recovery {
        let _move_lock = lock_space_exclusive(space_dir, timeout)?;
        // Roll forward any `retiring` or `aborted` `move.json` to `retired`.
        let _ = retire_dir_resume_locked(space_dir, space, options, limit, verifier)?;
        // Re-observe after retirement roll-forward.
        let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
        let state = observe_unlocked(&ctx)?;
        if matches!(state, MoveState::Retired { .. }) {
            evaluate_policy(&ctx, &state, purpose)?;
            return Ok(state);
        }
        if matches!(state, MoveState::ImportInProgress { .. }) {
            let _turn = crate::limit::enter(limit, timeout)?;
            cleanup_interrupted_import_locked(space_dir, space, options, None, None, verifier)?;
        }
        if let Some(mf) = read_move_file(space_dir)?
            && mf.state == MoveFileState::Switched
        {
            ensure_move_file_durable(space_dir)?;
        }
        let final_state = check_unlocked(&ctx, purpose)?;
        return Ok(final_state);
    }

    let _move_lock = crate::move_state::lock_space_shared(space_dir, timeout)?;
    let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
    check_unlocked(&ctx, purpose)
}

/// Side-effect-free entry for lazy direct memory opens (`MemoryPool::new`): if `move.json` is
/// absent (unprovisioned directory), touches nothing; if `move.json` is `aborted` or `retiring`,
/// delegates to [`recover_and_check_open`] so the target rolls forward to `retired` before any
/// handle is returned (R7 #6).
pub(crate) fn recover_aborted_or_retiring_if_present(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
    purpose: GatePurpose<'_>,
) -> Result<(), StoreError> {
    if let Some(mf) = read_move_file(space_dir)?
        && matches!(mf.state, MoveFileState::Aborted | MoveFileState::Retiring)
    {
        let _ = recover_and_check_open(space_dir, space, options, limit, verifier, purpose)?;
    }
    Ok(())
}

/// Refuse with [`StoreError::Busy`] when `move.json` is in a transitioning state (`copying`,
/// `verified`, `aborted`, `retiring`). Caller must hold `move.lock` (shared or exclusive) (D240).
pub(crate) fn refuse_if_transitioning_move_file(space_dir: &Path) -> Result<(), StoreError> {
    if let Some(mf) = read_move_file(space_dir)?
        && mf.state.is_transitioning()
    {
        return Err(StoreError::Busy);
    }
    Ok(())
}

#[cfg(test)]
#[path = "move_gate_tests.rs"]
mod tests;
