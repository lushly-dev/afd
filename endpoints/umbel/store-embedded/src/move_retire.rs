//! Path-level embedded retirement, roll-forward, and checked thaw helpers (phase 6 specification,
//! section 6.3, D240).
//!
//! Every entry point acquires locks in the canonical order
//! `move.lock -> handle.lock -> ConnectionLimit -> SQLite` and authenticates every signed
//! `MoveRecord` via `move_gate` before any destructive step.

use std::path::Path;
use std::time::Duration;

use rusqlite::TransactionBehavior;
use umbel_store::{RetiredMark, StoreError};

use crate::admin::{
    finish_retire_steps, is_file_checked, refuse_links, retire_dir_resume,
    retire_dir_resume_with_lock, validate_retired_mark,
};
use crate::error::Fail;
use crate::memory::points;
use crate::move_gate::{
    GateContext, MoveState, MoveWriteMode, authenticate_retirement_move_file,
    authenticate_target_move_file, commit_move_file_transition, observe_unlocked,
};
use crate::move_state::{
    MOVE_FILE_VERSION, MoveFile, MoveFileState, delete_meta_frozen, ensure_move_file_durable,
    lock_space_exclusive, read_db_meta_unlocked, read_frozen_file, read_meta_frozen,
    read_move_file, read_store_id, remove_frozen_file,
};
use crate::move_target::has_table;
use crate::{
    ConnectionLimit, DATABASE_FILE, MEMORY_FILE, MoveRecordVerifier, STORE_DIR, StoreOptions,
};

fn has_meta_table(conn: &rusqlite::Connection) -> Result<bool, StoreError> {
    has_table(conn, "meta")
}

/// Roll an unfinished embedded `retiring` or `aborted` `move.json` forward without requiring an
/// open `EmbeddedSpace` (D240).
///
/// Authenticates any signed `MoveRecord` via `verifier` and establishes the post-rename observer
/// durability barrier before any destructive step, holding `move.lock -> handle.lock ->
/// ConnectionLimit` (D204).
///
/// Returns `true` if an unfinished retirement or abort was completed, `false` otherwise.
///
/// # Errors
/// [`StoreError::Unavailable`], [`StoreError::Busy`], [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn resume_embedded_retire(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    if !space_dir.exists() {
        return Ok(false);
    }
    retire_dir_resume(space_dir, space, options, limit, verifier)
}

/// Execute section 6.3's four-step keys-first retirement on `space_dir` directly by path,
/// embedding the authenticated signed `MoveRecord` JSON string into `move.json` (sections 2.3 and
/// 6.3, D144, D240) so every `store-move` source or abort retirement preserves its signed proof
/// after the SQLite databases are deleted.
///
/// Idempotent when `space_dir` is already retiring/retired for the same `mark.move_id`.
///
/// # Errors
/// [`StoreError::Retired`] if `space_dir` is already retired for a different move;
/// [`StoreError::Busy`] if `expected_store_id` disagrees, an external handle pins `handle.lock`, or
/// a delayed abort arrives after a concurrent switch;
/// [`StoreError::Unavailable`], [`StoreError::Invalid`], [`StoreError::Corrupt`], or [`StoreError::Io`].
#[allow(clippy::too_many_arguments)]
pub fn retire_embedded_space_dir_with_record(
    space_dir: &Path,
    space: &str,
    mark: RetiredMark,
    expected_store_id: Option<&str>,
    aborted: bool,
    move_record_json: Option<&str>,
    options: StoreOptions,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    validate_retired_mark(&mark)?;
    // D144 / D240 / R7 #5: every path-level move retirement requires a verifier and a signed
    // `MoveRecord` matching the disposition (`aborted` for abort, `switched`/`retired` for source).
    let verifier = verifier.ok_or(StoreError::Unavailable { retryable: false })?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _move_lock = lock_space_exclusive(space_dir, timeout)?;
    refuse_links(space_dir)?;

    let existing_mf = read_move_file(space_dir)?;

    // Handle already-retiring / already-retired states idempotently before acquiring `handle.lock`
    // or touching SQLite.
    if let Some(ref mf) = existing_mf
        && mf.state.is_retiring_or_retired()
    {
        // D240 post-rename observer durability barrier BEFORE returning success on retry so a
        // caller about to thaw the source knows `move.json` is durable on disk (R7 #2).
        ensure_move_file_durable(space_dir)?;
        let _ = authenticate_retirement_move_file(space, mf, Some(verifier))?;
        if mf.move_id != mark.move_id {
            return Err(StoreError::Retired {
                to: Some(mf.target_backend.clone().unwrap_or_default()),
            });
        }
        if mf.state == MoveFileState::Retired {
            // Confirm no stray store files exist next to a completed tombstone.
            let ctx = GateContext::new(space_dir, space, timeout, limit, Some(verifier));
            let _ = observe_unlocked(&ctx)?;
            return Ok(());
        }
        let _ =
            retire_dir_resume_with_lock(space_dir, space, options, limit, Some(verifier), None)?;
        return Ok(());
    }

    // Validate the transition against any existing target `move.json` BEFORE taking destructive
    // action.
    let preserved_move_record: Option<String> = if aborted {
        // Delayed abort MUST only retire a pre-switch target (`Copying`, `Verified`, `Aborted`)
        // matching `mark.move_id`; NEVER retire a `Switched` target or an unrelated space (R6 #99),
        // and NEVER accept a `copying` or `verified` record as abort proof (R7 #5).
        let Some(ref mf) = existing_mf else {
            return Err(StoreError::Busy);
        };
        let _ = authenticate_target_move_file(space, mf, Some(verifier))?;
        if mf.move_id != mark.move_id || !mf.state.is_pre_switch() {
            return Err(StoreError::Busy);
        }
        let raw = match move_record_json {
            Some(raw) => raw.to_owned(),
            None if mf.state == MoveFileState::Aborted => {
                mf.move_record.clone().ok_or_else(|| {
                    StoreError::Corrupt("aborted move.json missing signed moveRecord".to_owned())
                })?
            }
            None => {
                return Err(StoreError::Corrupt(
                    "aborted retirement requires a signed aborted moveRecord".to_owned(),
                ));
            }
        };
        Some(raw)
    } else {
        // Source retirement: target must NOT be in a pre-switch state (`Copying`/`Verified`/
        // `Aborted`); if previously `Switched`, authenticate its existing target record first and
        // refuse retiring it under its own `move_id`.
        if let Some(ref mf) = existing_mf {
            let _ = authenticate_target_move_file(space, mf, Some(verifier))?;
            if mf.state.is_pre_switch() || mf.move_id == mark.move_id {
                return Err(StoreError::Busy);
            }
        }
        let raw = move_record_json.ok_or_else(|| {
            StoreError::Corrupt(
                "move-protocol source retirement requires a signed switched/retired moveRecord"
                    .to_owned(),
            )
        })?;
        Some(raw.to_owned())
    };

    // R8 #5: read live DB identities, validate `expected_store_id`, and MAC-authenticate the
    // incoming retirement record BEFORE closing same-process handles or acquiring `handle.lock`,
    // so a rejected retirement never aborts a live Tantivy writer's staged batch! Use a scoped
    // `ConnectionLimit` turn here so canonical lock order (`move.lock -> handle.lock ->
    // ConnectionLimit`) is preserved when `handle.lock` is taken below.
    let (live_store_id, live_mem_id) = {
        let _pre_turn = crate::limit::enter(limit, timeout)?;
        let sid =
            read_db_meta_unlocked(space_dir, DATABASE_FILE, timeout, read_store_id)?.flatten();
        let mid = read_db_meta_unlocked(space_dir, MEMORY_FILE, timeout, read_store_id)?.flatten();
        (sid, mid)
    };

    // Verify any existing target `move.json` agrees with live `store.sqlite3` `meta.store_id`.
    if let Some(ref mf) = existing_mf
        && let Some(ref expected_mf_sid) = mf.store_id
        && let Some(ref actual_sid) = live_store_id
        && actual_sid != expected_mf_sid
    {
        return Err(StoreError::Corrupt(format!(
            "store.sqlite3 meta.store_id disagrees with move.json storeId `{expected_mf_sid}`"
        )));
    }

    // Check caller's `expected_store_id` against `store.sqlite3` (or `memory.sqlite3` on a
    // memory-only space, or `move.json.storeId` on a `copying` target before Step B created the DB).
    if let Some(expected) = expected_store_id {
        let matched = live_store_id.as_deref() == Some(expected)
            || (live_store_id.is_none() && live_mem_id.as_deref() == Some(expected))
            || (aborted
                && live_store_id.is_none()
                && existing_mf.as_ref().and_then(|mf| mf.store_id.as_deref()) == Some(expected));
        if !matched {
            return Err(StoreError::Busy);
        }
    }

    let retiring_store_id = live_store_id.or_else(|| {
        if aborted {
            existing_mf.as_ref().and_then(|mf| mf.store_id.clone())
        } else {
            None
        }
    });
    let retiring_mem_id = live_mem_id.or_else(|| {
        existing_mf
            .as_ref()
            .and_then(|mf| mf.memory_store_id.clone())
    });

    let retiring_file = MoveFile {
        version: MOVE_FILE_VERSION,
        state: MoveFileState::Retiring,
        move_id: mark.move_id,
        store_id: retiring_store_id,
        memory_store_id: retiring_mem_id,
        target_backend: Some(mark.target_backend),
        retired_at: Some(mark.retired_at),
        aborted,
        move_record: preserved_move_record,
    };
    // Authenticate the incoming retirement record BEFORE closing handles or taking `handle.lock`!
    let _ = authenticate_retirement_move_file(space, &retiring_file, Some(verifier))?;

    // R8 #5: NEVER abort an active same-process Tantivy writer session (whose staged batch would
    // be lost if `handle.lock` fails or times out against another process's snapshot). If no
    // same-process handle pins `handle.lock`, acquire exclusive `handle.lock` FIRST before closing
    // idle readers; otherwise close read-only same-process snapshots and acquire `handle.lock`.
    if crate::move_state::has_live_writer_locks(space_dir) {
        return Err(StoreError::Busy);
    }
    let handle_lock = if crate::move_state::has_live_handle_locks(space_dir) {
        crate::move_state::close_space_handles(space_dir);
        crate::move_state::lock_handle_exclusive(space_dir, timeout)?
    } else {
        let lock = crate::move_state::lock_handle_exclusive(space_dir, timeout)?;
        crate::move_state::close_space_handles(space_dir);
        lock
    };

    // Canonical lock order: move.lock -> handle.lock -> ConnectionLimit -> SQLite.
    let _turn = crate::limit::enter(limit, timeout)?;

    // Step 1: validate transition table, authenticate MAC, and atomically publish `move.json`
    // with `state = "retiring"` through the single transition gate.
    commit_move_file_transition(
        space_dir,
        space,
        &retiring_file,
        MoveWriteMode::MoveProtocol,
        Some(verifier),
        timeout,
    )?;
    points::crash("retire-mark");

    // Steps 2–4: destroy keys, unlink store/index/frozen, publish `retired`.
    finish_retire_steps(
        space_dir,
        space,
        &retiring_file,
        options,
        handle_lock,
        Some(verifier),
    )
}

/// Thaw an embedded space directory by path ONLY when its durable freeze mark matches
/// `expected_move_id` (and `meta.store_id` matches `expected_store_id` when supplied), checked
/// under `move.lock -> ConnectionLimit -> SQLite` and `store.sqlite3`'s `BEGIN IMMEDIATE`
/// transaction.
///
/// Returns `Ok(true)` if the matching freeze was removed, or `Ok(false)` if the space was already
/// thawed or is currently frozen for a different move (leaving the newer freeze intact).
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Unavailable`], [`StoreError::Busy`],
/// [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn thaw_embedded_space_dir_checked(
    space_dir: &Path,
    space: &str,
    expected_move_id: &str,
    expected_store_id: Option<&str>,
    options: StoreOptions,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<bool, StoreError> {
    umbel_store::blocking::check()?;
    if !space_dir.exists() {
        return Ok(false);
    }
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _move_lock = lock_space_exclusive(space_dir, timeout)?;
    // Canonical lock order: move.lock -> ConnectionLimit -> SQLite.
    let _turn = crate::limit::enter(limit, timeout)?;
    let gate_ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
    if let MoveState::Retired { mark, .. } = observe_unlocked(&gate_ctx)? {
        return Err(StoreError::Retired {
            to: Some(mark.target_backend),
        });
    }
    let file_frozen = read_frozen_file(space_dir)?;
    if let Some(fm) = file_frozen.as_ref()
        && fm.move_id != expected_move_id
    {
        return Ok(false);
    }
    let store_db = space_dir.join(STORE_DIR).join(DATABASE_FILE);
    let mem_db = space_dir.join(STORE_DIR).join(MEMORY_FILE);
    let mut matched = file_frozen
        .as_ref()
        .is_some_and(|fm| fm.move_id == expected_move_id);

    if is_file_checked(&store_db)? {
        let mut conn = crate::connection::connect(&store_db, timeout).map_err(StoreError::from)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if has_meta_table(&tx)? {
            if let Some(expected) = expected_store_id
                && read_store_id(&tx).map_err(StoreError::from)?.as_deref() != Some(expected)
            {
                return Ok(false);
            }
            if let Some(fm) = read_meta_frozen(&tx).map_err(StoreError::from)? {
                if fm.move_id != expected_move_id {
                    return Ok(false);
                }
                matched = true;
                delete_meta_frozen(&tx).map_err(StoreError::from)?;
            }
        }
        tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))?;
    }
    if is_file_checked(&mem_db)? {
        // Runs after `conn` closes: the sidecars this open created take the database's mark
        // (#4070).
        let _sidecars = crate::memory::exclusion::SidecarsFollow::new(&mem_db);
        let mut conn = crate::memory::pool::connect(&mem_db, timeout).map_err(StoreError::from)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if has_meta_table(&tx)? {
            if !is_file_checked(&store_db)?
                && let Some(expected) = expected_store_id
                && read_store_id(&tx).map_err(StoreError::from)?.as_deref() != Some(expected)
            {
                return Ok(false);
            }
            if let Some(fm) = read_meta_frozen(&tx).map_err(StoreError::from)? {
                if fm.move_id == expected_move_id {
                    matched = true;
                    delete_meta_frozen(&tx).map_err(StoreError::from)?;
                } else if !matched {
                    return Ok(false);
                } else {
                    delete_meta_frozen(&tx).map_err(StoreError::from)?;
                }
            }
        }
        tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))?;
    }
    if !matched {
        return Ok(false);
    }
    remove_frozen_file(space_dir)?;
    Ok(true)
}
