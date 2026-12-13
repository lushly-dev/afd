//! Host-facing helpers for embedded space moves (phase 6 specification, section 6.3):
//!
//! - Read-only move-mark inspection (`inspect_embedded_move_state`) without creating files.
//! - Target preparation (`prepare_embedded_move_target`), including safe re-provisioning of a
//!   previously retired embedded directory (`moved.json` with `completed == true`) with zero
//!   window without either `moved.json` or `meta.move_record`.
//! - Signed `store-move.v1` record persistence (`transition_embedded_move_record_cas`).
//! - Path-level retirement, roll-forward, and thaw (`retire_embedded_space_dir`,
//!   `retire_embedded_space_dir_checked`, `resume_embedded_retire`,
//!   `thaw_embedded_space_dir_checked`) used when reconciling spaces whose configured backend is
//!   no longer embedded.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use umbel_store::{FreezeMark, RetiredMark, StoreError};

use crate::admin::{
    is_disposable_schemaless_db, is_file_checked, is_space_empty, refuse_links,
    symlink_exists_checked,
};
use crate::error::Fail;
use crate::memory::points;
use crate::move_gate::{MoveWriteMode, commit_move_file_transition};
use crate::move_state::{
    MOVE_FILE_VERSION, MoveFile, MoveFileState, ensure_move_file_durable,
    lock_existing_move_lock_shared, lock_space_exclusive, random_hex_128, read_db_meta_unlocked,
    read_frozen_file, read_meta_frozen, read_move_file, read_store_id, sync_dir,
};
use crate::{
    ConnectionLimit, DATABASE_FILE, KEYS_FILE, MEMORY_FILE, MoveRecordVerifier, STORE_DIR,
    StoreOptions,
};

/// Durable move-related marks observed on an embedded space directory (section 6.3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbeddedMoveState {
    /// Active freeze mark (`store.sqlite3` `meta.move_frozen` or `frozen.json`), if any.
    pub frozen: Option<FreezeMark>,
    /// Durable retirement mark (`store.sqlite3` / `memory.sqlite3` `meta.move_retired` or
    /// `moved.json`), if any.
    pub retired: Option<RetiredMark>,
    /// Whether the durable retirement mark on `moved.json` represents an aborted move target.
    pub retired_aborted: bool,
    /// Raw signed `store-move.v1` JSON persisted in `store.sqlite3` `meta.move_record`, if any.
    pub move_record_json: Option<String>,
    /// Whether `store/store.sqlite3` exists and holds its `meta` table.
    pub has_store_db: bool,
    /// Stable `store_id` from `store.sqlite3`, if present.
    pub store_id: Option<String>,
    /// Whether the space directory holds no live documents, records, changes, or memory data.
    pub empty: bool,
}

/// Inspect durable move marks on `space_dir` read-only without creating any directory or database.
///
/// Read-only by design: does NOT establish the D240 post-rename observer durability barrier on a
/// `retired` tombstone, so host callers must call [`crate::resume_embedded_retire`] (or
/// [`crate::retire_embedded_space_dir_with_record`]) before thawing a source.
///
/// # Errors
/// [`StoreError::Corrupt`] if `move.json` / `frozen.json` / `meta` is malformed or disagrees on
/// retirement identity; [`StoreError::Io`] or [`StoreError::Busy`] on I/O or lock errors.
pub fn inspect_embedded_move_state(
    space_dir: &Path,
    options: StoreOptions,
) -> Result<EmbeddedMoveState, StoreError> {
    inspect_embedded_move_state_with_limit(space_dir, options, None)
}

/// Like [`inspect_embedded_move_state`], additionally taking a [`ConnectionLimit`] turn under the
/// canonical lock order (`move.lock -> ConnectionLimit -> SQLite`).
///
/// # Errors
/// As [`inspect_embedded_move_state`].
pub fn inspect_embedded_move_state_with_limit(
    space_dir: &Path,
    options: StoreOptions,
    limit: Option<&ConnectionLimit>,
) -> Result<EmbeddedMoveState, StoreError> {
    umbel_store::blocking::check()?;
    match std::fs::metadata(space_dir) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(StoreError::Io(format!(
                "{}: expected space directory",
                space_dir.display()
            )));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(EmbeddedMoveState {
                frozen: None,
                retired: None,
                retired_aborted: false,
                move_record_json: None,
                has_store_db: false,
                store_id: None,
                empty: true,
            });
        }
        Err(e) => {
            return Err(StoreError::Io(format!("{}: {e}", space_dir.display())));
        }
    }

    // Hold a shared lock on an ALREADY-EXISTING `move.lock` without creating `move.lock` or
    // modifying directory permissions (so inspection stays strictly read-only). Canonical lock
    // order: existing `move.lock` shared -> ConnectionLimit -> SQLite.
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let mut attempt = 0_u8;
    loop {
        let had_lock_file = space_dir.join("move.lock").exists();
        let _move_lock = lock_existing_move_lock_shared(space_dir, timeout)?;
        let state = {
            let _turn = crate::limit::enter(limit, timeout)?;
            inspect_embedded_move_state_inner(space_dir, options)?
        };
        if _move_lock.is_none()
            && !had_lock_file
            && space_dir.join("move.lock").exists()
            && attempt == 0
        {
            attempt += 1;
            continue;
        }
        return Ok(state);
    }
}

fn inspect_embedded_move_state_inner(
    space_dir: &Path,
    options: StoreOptions,
) -> Result<EmbeddedMoveState, StoreError> {
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let store_dir = space_dir.join(STORE_DIR);
    let store_db = store_dir.join(DATABASE_FILE);
    let mem_db = store_dir.join(MEMORY_FILE);

    let move_file = read_move_file(space_dir)?;
    let file_frozen = read_frozen_file(space_dir)?;

    let retired = move_file.as_ref().and_then(MoveFile::retired_mark);
    let retired_aborted = move_file
        .as_ref()
        .is_some_and(|mf| mf.state.is_retiring_or_retired() && mf.aborted);
    let move_record_json = move_file.as_ref().and_then(|mf| mf.move_record.clone());
    let mut store_id = move_file.as_ref().and_then(|mf| mf.store_id.clone());

    if let Some(ref mf) = move_file
        && mf.state == MoveFileState::Retired
    {
        if symlink_exists_checked(&store_db)?
            || symlink_exists_checked(&mem_db)?
            || symlink_exists_checked(&store_dir.join(KEYS_FILE))?
        {
            return Err(StoreError::Corrupt(
                "completed move.json retirement has surviving store files".to_owned(),
            ));
        }
        return Ok(EmbeddedMoveState {
            frozen: file_frozen,
            retired,
            retired_aborted,
            move_record_json,
            has_store_db: false,
            store_id,
            empty: true,
        });
    }

    let mut has_store_db = false;
    let mut db_frozen = None;
    let mut store_empty = true;
    let mut mem_empty = true;

    if let Some((sid, frz, is_empty)) =
        read_db_meta_unlocked(space_dir, DATABASE_FILE, timeout, |conn| {
            let sid = read_store_id(conn)?;
            let frz = read_meta_frozen(conn)?;
            let has_changes: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'changes')",
            [],
            |r| r.get(0),
        )?;
            let is_empty = if has_changes {
                crate::archive::is_store_tx_empty(conn)?
            } else {
                true
            };
            Ok((sid, frz, is_empty))
        })?
    {
        has_store_db = true;
        if let Some(ref mf) = move_file
            && !mf.state.is_retiring_or_retired()
            && let Some(ref expected_sid) = mf.store_id
            && sid.as_deref() != Some(expected_sid.as_str())
        {
            return Err(StoreError::Corrupt(format!(
                "store.sqlite3 meta.store_id `{sid:?}` disagrees with move.json storeId `{expected_sid}`"
            )));
        }
        if store_id.is_none() {
            store_id = sid;
        }
        db_frozen = frz;
        store_empty = is_empty;
    }

    if let Some((sid, frz, is_empty)) = read_db_meta_unlocked(
        space_dir,
        MEMORY_FILE,
        timeout,
        |conn| {
            let sid = read_store_id(conn)?;
            let frz = read_meta_frozen(conn)?;
            let mut empty_mem = true;
            for table in [
                "records",
                "versions",
                "changes",
                "tombstones",
                "capture_erasures",
                "idempotency",
            ] {
                let count: i64 =
                    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
                if count > 0 {
                    empty_mem = false;
                    break;
                }
            }
            if empty_mem {
                for table in [
                    "pending_wrapped_records",
                    "pending_wrapped_versions",
                    "erase_requests",
                    "erase_dry_runs",
                    "erasure_log",
                    "erasure_swept",
                ] {
                    let exists: bool = conn.query_row(
                    "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                    [table],
                    |r| r.get(0),
                )?;
                    if exists {
                        let count: i64 =
                            conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| {
                                r.get(0)
                            })?;
                        if count > 0 {
                            empty_mem = false;
                            break;
                        }
                    }
                }
            }
            Ok((sid, frz, empty_mem))
        },
    )? {
        if let Some(ref mf) = move_file
            && !mf.state.is_retiring_or_retired()
            && let Some(ref expected_mem_sid) = mf.memory_store_id
            && sid.as_deref() != Some(expected_mem_sid.as_str())
        {
            return Err(StoreError::Corrupt(format!(
                "memory.sqlite3 meta.store_id `{sid:?}` disagrees with move.json memoryStoreId `{expected_mem_sid}`"
            )));
        }
        if store_id.is_none() {
            store_id = sid;
        }
        if db_frozen.is_none() {
            db_frozen = frz;
        }
        mem_empty = is_empty;
    }

    let frozen = db_frozen.or(file_frozen);
    let empty = if retired.is_some() {
        false
    } else {
        store_empty
            && mem_empty
            && !symlink_exists_checked(&store_dir.join(KEYS_FILE))?
            && crate::TantivyIndex::is_empty_unlocked(space_dir, options)?
    };

    Ok(EmbeddedMoveState {
        frozen,
        retired,
        retired_aborted,
        move_record_json,
        has_store_db,
        store_id,
        empty,
    })
}

/// Lightweight read-only identity and move-marker snapshot for host caches and open-time fast
/// paths (D204 / D240): acquires any existing `move.lock` shared, then `ConnectionLimit`, then
/// reads only `move.json`, `frozen.json`, and `meta.store_id` / `meta.move_frozen` — never running
/// table emptiness scans or opening Tantivy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbeddedFastProbe {
    /// Actual `meta.store_id` from `store/store.sqlite3` (`None` if absent).
    pub doc_store_id: Option<String>,
    /// Actual `meta.store_id` from `store/memory.sqlite3` (`None` if `memory.sqlite3` is absent).
    pub mem_db_store_id: Option<String>,
    /// Actual `meta.store_id` from `store/memory.sqlite3`, falling back to `move.json.memoryStoreId`.
    pub memory_store_id: Option<String>,
    /// `storeId` recorded in `move.json`, if present.
    pub move_file_store_id: Option<String>,
    /// `memoryStoreId` recorded in `move.json`, if present.
    pub move_file_memory_store_id: Option<String>,
    /// Raw `moveRecord` JSON from `move.json`, if present.
    pub move_record_json: Option<String>,
    /// Whether `move.json` is in a transitioning state (`copying`, `verified`, `aborted`, `retiring`).
    pub move_file_transitioning: bool,
    /// Whether `move.json` is in `retiring` or `retired`.
    pub retired: bool,
    /// Whether `frozen.json` or either database's `meta.move_frozen` is present.
    pub frozen: bool,
}

/// Read an [`EmbeddedFastProbe`] for `space_dir` in canonical lock order
/// (`existing move.lock shared -> ConnectionLimit -> SQLite`) without creating files or running
/// table emptiness scans.
///
/// # Errors
/// [`StoreError::Busy`], [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn read_embedded_fast_probe_with_limit(
    space_dir: &Path,
    options: StoreOptions,
    limit: Option<&crate::ConnectionLimit>,
) -> Result<EmbeddedFastProbe, StoreError> {
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _existing_lock = lock_existing_move_lock_shared(space_dir, timeout)?;
    let _turn = crate::limit::enter(limit, timeout)?;
    let move_file = read_move_file(space_dir)?;
    let file_frozen = read_frozen_file(space_dir)?;
    let move_file_transitioning = move_file
        .as_ref()
        .is_some_and(|mf| mf.state.is_transitioning());
    let retired = move_file
        .as_ref()
        .is_some_and(|mf| mf.state.is_retiring_or_retired());
    let move_file_store_id = move_file.as_ref().and_then(|mf| mf.store_id.clone());
    let move_file_memory_store_id = move_file.as_ref().and_then(|mf| mf.memory_store_id.clone());
    let move_record_json = move_file.as_ref().and_then(|mf| mf.move_record.clone());
    let (doc_store_id, doc_frozen) =
        match read_db_meta_unlocked(space_dir, DATABASE_FILE, timeout, |conn| {
            Ok((read_store_id(conn)?, read_meta_frozen(conn)?))
        })? {
            Some((sid, frz)) => (sid, frz.is_some()),
            None => (None, false),
        };
    let (mem_db_store_id, mem_frozen) =
        match read_db_meta_unlocked(space_dir, MEMORY_FILE, timeout, |conn| {
            Ok((read_store_id(conn)?, read_meta_frozen(conn)?))
        })? {
            Some((sid, frz)) => (sid, frz.is_some()),
            None => (None, false),
        };
    let memory_store_id = mem_db_store_id
        .clone()
        .or_else(|| move_file_memory_store_id.clone());
    Ok(EmbeddedFastProbe {
        doc_store_id,
        mem_db_store_id,
        memory_store_id,
        move_file_store_id,
        move_file_memory_store_id,
        move_record_json,
        move_file_transitioning,
        retired,
        frozen: file_frozen.is_some() || doc_frozen || mem_frozen,
    })
}

/// Read `meta.store_id` from `store/memory.sqlite3` (falling back to `move.json.memoryStoreId`
/// when `memory.sqlite3` is absent) under any existing `move.lock` shared without creating files.
///
/// # Errors
/// [`StoreError::Busy`], [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn read_embedded_memory_store_id_fast(
    space_dir: &Path,
    options: StoreOptions,
) -> Result<Option<String>, StoreError> {
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _existing_lock = lock_existing_move_lock_shared(space_dir, timeout)?;
    if let Some(id) =
        read_db_meta_unlocked(space_dir, MEMORY_FILE, timeout, read_store_id)?.flatten()
    {
        return Ok(Some(id));
    }
    Ok(read_move_file(space_dir)?.and_then(|mf| mf.memory_store_id))
}

/// Read `(store_id, move_record)` for `space_dir` from `move.json` (and `store.sqlite3`
/// `meta.store_id` when `move.json` is absent) under any existing `move.lock` shared.
///
/// # Errors
/// [`StoreError::Busy`], [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn read_embedded_store_binding_fast(
    space_dir: &Path,
    options: StoreOptions,
) -> Result<(Option<String>, Option<String>), StoreError> {
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _existing_lock = lock_existing_move_lock_shared(space_dir, timeout)?;
    let move_file = read_move_file(space_dir)?;
    let move_record = move_file.as_ref().and_then(|mf| mf.move_record.clone());
    let store_id = if let Some(sid) = move_file.as_ref().and_then(|mf| mf.store_id.clone()) {
        Some(sid)
    } else {
        read_db_meta_unlocked(space_dir, DATABASE_FILE, timeout, read_store_id)?.flatten()
    };
    Ok((store_id, move_record))
}

/// Verify under `move.lock` that the embedded target at `space_dir` still carries
/// `meta.store_id == expected_store_id` and an authenticated `meta.move_record` with
/// `id == expected_move_id` and `state == "copying"` (`#277`).
///
/// # Errors
/// [`StoreError::Busy`] if the target was aborted, retired, or re-prepared for another move;
/// [`StoreError::Unavailable`] if `verifier` is absent; [`StoreError::Corrupt`] or [`StoreError::Io`].
#[allow(clippy::too_many_arguments)]
pub fn verify_embedded_copying_target(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    expected_move_id: &str,
    expected_store_id: &str,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _move_lock = lock_space_exclusive(space_dir, timeout)?;
    let _turn = crate::limit::enter(limit, timeout)?;
    verify_embedded_move_target_unlocked(
        space_dir,
        space,
        options,
        expected_move_id,
        expected_store_id,
        &["copying"],
        limit,
        verifier,
    )
}

/// Verify move-target identity and authenticated state (`allowed_states`) while the caller already
/// holds `move.lock` (shared or exclusive) (`#276`, `#277`), crossing `move_gate`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn verify_embedded_move_target_unlocked(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    expected_move_id: &str,
    expected_store_id: &str,
    allowed_states: &[&str],
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<(), StoreError> {
    let allowed = crate::move_gate::MoveRecordState::parse_slice(allowed_states)?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let ctx = crate::move_gate::GateContext::new(space_dir, space, timeout, limit, verifier);
    crate::move_gate::check_unlocked(
        &ctx,
        crate::move_gate::GatePurpose::MoveTarget {
            expected_move_id,
            expected_store_id,
            allowed_states: &allowed,
            for_write: false,
        },
    )?;
    Ok(())
}

/// Verify move-target identity and authenticated state on an already-open SQLite connection or
/// `BEGIN IMMEDIATE` tx (`#276`, `#277`), crossing `move_gate`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn verify_embedded_move_target_in_conn(
    conn: &Connection,
    space_dir: &Path,
    space: &str,
    timeout: Duration,
    expected_move_id: &str,
    expected_store_id: &str,
    allowed_states: &[&str],
    for_write: bool,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<(), StoreError> {
    let allowed = crate::move_gate::MoveRecordState::parse_slice(allowed_states)?;
    let ctx = crate::move_gate::GateContext::new(space_dir, space, timeout, limit, verifier)
        .with_store_conn(conn);
    crate::move_gate::check_unlocked(
        &ctx,
        crate::move_gate::GatePurpose::MoveTarget {
            expected_move_id,
            expected_store_id,
            allowed_states: &allowed,
            for_write,
        },
    )?;
    Ok(())
}

/// Atomically set `graph_applied.rev` on an embedded move target inside a single `BEGIN IMMEDIATE`
/// transaction under `move.lock -> ConnectionLimit -> SQLite`, crossing `move_gate`
/// (`MoveTarget { Copying, for_write: true }`) inside the same transaction before writing (`#277`).
///
/// # Errors
/// [`StoreError::Busy`] if the target left `copying`, has an import in progress, or lock wait timed out;
/// [`StoreError::Unavailable`] if `verifier` is absent; [`StoreError::Corrupt`] on bad MAC;
/// [`StoreError::Retired`] or [`StoreError::Frozen`]; [`StoreError::Invalid`] if `applied` exceeds
/// the stored document head; or SQLite/IO errors.
#[allow(clippy::too_many_arguments)]
pub fn set_embedded_graph_applied_for_move(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    expected_move_id: &str,
    expected_store_id: &str,
    applied: u64,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let applied_i64 =
        i64::try_from(applied).map_err(|_| StoreError::invalid("graph applied rev overflow"))?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _move_lock = crate::move_state::lock_space_shared(space_dir, timeout)?;
    let _turn = crate::limit::enter(limit, timeout)?;
    let store_db = space_dir.join(STORE_DIR).join(DATABASE_FILE);
    if !is_file_checked(&store_db)? {
        let ctx = crate::move_gate::GateContext::new(space_dir, space, timeout, limit, verifier);
        let allowed = [crate::move_gate::MoveRecordState::Copying];
        crate::move_gate::check_unlocked(
            &ctx,
            crate::move_gate::GatePurpose::MoveTarget {
                expected_move_id,
                expected_store_id,
                allowed_states: &allowed,
                for_write: true,
            },
        )?;
        return Err(StoreError::Busy);
    }
    let mut conn = crate::connection::connect(&store_db, timeout).map_err(StoreError::from)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    verify_embedded_move_target_in_conn(
        &tx,
        space_dir,
        space,
        timeout,
        expected_move_id,
        expected_store_id,
        &["copying"],
        true,
        limit,
        verifier,
    )?;
    let head: i64 = tx
        .query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |r| {
            r.get(0)
        })
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if applied_i64 > head {
        return Err(StoreError::invalid(format!(
            "graph applied revision {applied} is past document head {head}"
        )));
    }
    tx.execute(
        "UPDATE graph_applied SET rev = ?1 WHERE id = 1",
        [applied_i64],
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))?;
    Ok(())
}

/// Read `graph_applied.rev` from `store/store.sqlite3` under `move.lock -> ConnectionLimit -> SQLite`
/// inside a `BEGIN DEFERRED` snapshot without creating any file or directory when absent, crossing
/// `move_gate` (`MoveTarget` or `Reader`) (`#289`).
///
/// # Errors
/// [`StoreError::Unavailable`], [`StoreError::Retired`], [`StoreError::Busy`],
/// [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn read_embedded_graph_applied(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    move_guard: Option<(&str, &str, &[&str])>,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
) -> Result<u64, StoreError> {
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let store_db = space_dir.join(STORE_DIR).join(DATABASE_FILE);
    // Keep absent/unprovisioned unguarded directories side-effect-free (without creating
    // `move.lock`). When `move_guard` is set or `store.sqlite3` exists, acquire `move.lock` shared
    // FIRST and re-sample `store.sqlite3` existence INSIDE the lock so retirement unlinking
    // `store.sqlite3` cannot race between existence check and open.
    if move_guard.is_none() && !is_file_checked(&store_db)? {
        let ctx = crate::move_gate::GateContext::new(space_dir, space, timeout, limit, verifier)
            .side_effect_free(true);
        crate::move_gate::check_unlocked(
            &ctx,
            crate::move_gate::GatePurpose::Reader {
                binding: None,
                doc_only: true,
            },
        )?;
        return Ok(0);
    }
    let _move_lock = crate::move_state::lock_space_shared(space_dir, timeout)?;
    let _turn = crate::limit::enter(limit, timeout)?;
    if !is_file_checked(&store_db)? {
        let ctx = crate::move_gate::GateContext::new(space_dir, space, timeout, limit, verifier);
        match move_guard {
            Some((exp_move_id, exp_store_id, allowed_states)) => {
                let allowed = crate::move_gate::MoveRecordState::parse_slice(allowed_states)?;
                crate::move_gate::check_unlocked(
                    &ctx,
                    crate::move_gate::GatePurpose::MoveTarget {
                        expected_move_id: exp_move_id,
                        expected_store_id: exp_store_id,
                        allowed_states: &allowed,
                        for_write: false,
                    },
                )?;
                return Err(StoreError::Busy);
            }
            None => {
                crate::move_gate::check_unlocked(
                    &ctx,
                    crate::move_gate::GatePurpose::Reader {
                        binding: None,
                        doc_only: true,
                    },
                )?;
                return Ok(0);
            }
        }
    }
    let mut conn = open_readonly(&store_db, options)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Deferred)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    match move_guard {
        Some((exp_move_id, exp_store_id, allowed_states)) => {
            verify_embedded_move_target_in_conn(
                &tx,
                space_dir,
                space,
                timeout,
                exp_move_id,
                exp_store_id,
                allowed_states,
                false,
                limit,
                verifier,
            )?;
        }
        None => {
            let ctx =
                crate::move_gate::GateContext::new(space_dir, space, timeout, limit, verifier)
                    .with_store_conn(&tx);
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::Reader {
                    binding: None,
                    doc_only: true,
                },
            )?;
        }
    }
    if !has_table(&tx, "graph_applied")? {
        return Ok(0);
    }
    use rusqlite::OptionalExtension as _;
    let rev: Option<i64> = tx
        .query_row("SELECT rev FROM graph_applied WHERE id = 1", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let rev = rev.unwrap_or(0);
    u64::try_from(rev).map_err(|_| StoreError::Corrupt(format!("negative graph_applied rev {rev}")))
}

/// Read `meta.store_id` from `move.json` or `store/store.sqlite3` without creating any file or
/// directory. Returns `Ok(None)` if neither holds a `store_id`.
///
/// # Errors
/// [`StoreError::Busy`], [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn read_embedded_store_id_fast(
    space_dir: &Path,
    options: StoreOptions,
) -> Result<Option<String>, StoreError> {
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _existing_lock = lock_existing_move_lock_shared(space_dir, timeout)?;
    if let Some(sid) = read_move_file(space_dir)?.and_then(|mf| mf.store_id) {
        return Ok(Some(sid));
    }
    Ok(read_db_meta_unlocked(space_dir, DATABASE_FILE, timeout, read_store_id)?.flatten())
}

/// Initialize `store/store.sqlite3` for a move target whose `move.json` is already durably
/// `copying` with `store_id` (Step B of D240 `prepare`).
fn init_move_target_store_db(
    space_dir: &Path,
    space: &str,
    store_id: &str,
    timeout: Duration,
) -> Result<(), StoreError> {
    let store_dir = space_dir.join(STORE_DIR);
    crate::files::ensure_dir_private(&store_dir)
        .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
    let db_path = store_dir.join(DATABASE_FILE);
    #[cfg(windows)]
    crate::files::ensure_file_private(&db_path)
        .map_err(|e| StoreError::Io(format!("{}: {e}", db_path.display())))?;
    let mut conn = crate::connection::connect(&db_path, timeout).map_err(StoreError::from)?;
    // Write the move-bound `mv:` `meta.store_id` INSIDE the schema-creation transaction so no
    // crash window can ever commit an ordinary random `store_id` on a move target (R7 #1).
    crate::connection::initialise_for_move_target(
        &mut conn, space_dir, &db_path, space, store_id, timeout,
    )
    .map_err(StoreError::from)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if read_meta_frozen(&tx).map_err(StoreError::from)?.is_some() {
        return Err(StoreError::Frozen);
    }
    if !crate::archive::is_store_tx_empty(&tx).map_err(StoreError::from)? {
        return Err(StoreError::invalid(
            "target embedded space is not empty; store-move requires an empty target",
        ));
    }
    if read_store_id(&tx).map_err(StoreError::from)?.as_deref() != Some(store_id) {
        return Err(StoreError::Corrupt(format!(
            "store.sqlite3 meta.store_id disagrees with copying move.json storeId `{store_id}`"
        )));
    }
    tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))?;
    Ok(())
}

/// Remove SQLite database `path` and its `-wal`, `-shm`, and `-journal` siblings if present.
fn remove_sqlite_files(path: &Path) -> Result<(), StoreError> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let mut os = path.as_os_str().to_os_string();
        os.push(suffix);
        match std::fs::remove_file(Path::new(&os)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(StoreError::Io(format!("{}: {e}", Path::new(&os).display()))),
        }
    }
    Ok(())
}

/// Prepare an embedded space directory to serve as the target of a `store-move` (section 6.3,
/// D240).
///
/// Holds exclusive `move.lock` (+ exclusive `handle.lock` if Step 0 removes pre-existing empty
/// files) across Steps 0, A, and B:
/// - Rolls forward any `retiring` / `aborted` `move.json` first.
/// - Refuses same-`move_id` supersession (`Retired`), authenticates any outgoing `retired`
///   `moveRecord` before superseding for a distinct `move_id`, and supports idempotent `copying`
///   retry (with unconditional `moveRecord` authentication).
/// - Step 0 (only when `move.json` is absent): removes only zero-data `store.sqlite3`, disposable
///   schema-less `memory.sqlite3` placeholders (`user_version == 0`, zero user objects), and empty
///   `index/`; never touches a directory containing `store/memory.keys`.
/// - Step A: atomically writes `move.json` (`state: "copying"`, `storeId: "mv:<move_id>:<rand>"`,
///   signed `moveRecord`).
/// - Step B: creates `store/store.sqlite3` with `meta.store_id = storeId`.
///
/// # Errors
/// [`StoreError::Retired`], [`StoreError::Invalid`], [`StoreError::Unavailable`],
/// [`StoreError::Frozen`], [`StoreError::Busy`], [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn prepare_embedded_move_target(
    space_dir: &Path,
    space: &str,
    move_id: &str,
    options: StoreOptions,
    verifier: &MoveRecordVerifier,
    build_record: impl FnOnce(&str) -> Result<String, StoreError>,
) -> Result<String, StoreError> {
    prepare_embedded_move_target_with(
        space_dir,
        space,
        move_id,
        options,
        None,
        Some(verifier),
        build_record,
    )
}

/// Like [`prepare_embedded_move_target`], additionally threading `limit` (D204) and `verifier`
/// (D144/D238) so every surviving or newly built `moveRecord` is authenticated and all SQLite
/// operations stay under the host's connection cap.
///
/// # Errors
/// [`StoreError::Retired`] if `move_id` was already retired/aborted (same-ID supersession is
/// always refused); [`StoreError::Invalid`], [`StoreError::Unavailable`], [`StoreError::Frozen`],
/// [`StoreError::Busy`], [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn prepare_embedded_move_target_with(
    space_dir: &Path,
    space: &str,
    move_id: &str,
    options: StoreOptions,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
    build_record: impl FnOnce(&str) -> Result<String, StoreError>,
) -> Result<String, StoreError> {
    umbel_store::blocking::check()?;
    if !umbel_store::is_slug(space) {
        return Err(StoreError::invalid(
            "a space id must match ^[a-z][a-z0-9-]{0,62}$",
        ));
    }
    // D144 / D238 / D240 / R7 #4: every move target prepare MUST carry a verifier BEFORE Step 0
    // cleanup or publication so an unsigned `moveRecord` can never be written.
    let verifier = verifier.ok_or(StoreError::Unavailable { retryable: false })?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _move_lock = lock_space_exclusive(space_dir, timeout)?;
    refuse_links(space_dir)?;

    // Roll forward any `retiring` or `aborted` `move.json` to `retired` first.
    crate::admin::retire_dir_resume_locked(space_dir, space, options, limit, Some(verifier))?;

    // Canonical lock order: move.lock -> handle.lock (acquired lazily in Step 0) -> ConnectionLimit.
    let existing_mf = read_move_file(space_dir)?;
    let store_dir = space_dir.join(STORE_DIR);
    let store_db = store_dir.join(DATABASE_FILE);
    let mem_db = store_dir.join(MEMORY_FILE);

    let mut needs_step0_cleanup = false;
    match existing_mf {
        Some(mf) if mf.state == MoveFileState::Retired => {
            // D240 post-rename observer durability barrier + mandatory MAC authentication before
            // superseding an outgoing `retired` tombstone (R6 #101).
            ensure_move_file_durable(space_dir)?;
            let _ =
                crate::move_gate::authenticate_retirement_move_file(space, &mf, Some(verifier))?;
            if mf.move_id == move_id {
                return Err(StoreError::Retired {
                    to: mf.target_backend,
                });
            }
            if symlink_exists_checked(&store_db)?
                || symlink_exists_checked(&mem_db)?
                || symlink_exists_checked(&store_dir.join(KEYS_FILE))?
            {
                return Err(StoreError::Corrupt(
                    "completed move.json retirement has surviving store files".to_owned(),
                ));
            }
        }
        Some(mf) if mf.state == MoveFileState::Copying && mf.move_id == move_id => {
            // D240 post-rename observer durability barrier BEFORE acting on Step A or returning
            // the target storeId on retry (R7 #2), plus unconditional MAC authentication (R6 #102).
            ensure_move_file_durable(space_dir)?;
            let _ = crate::move_gate::authenticate_target_move_file(space, &mf, Some(verifier))?;
            if read_frozen_file(space_dir)?.is_some() {
                return Err(StoreError::Frozen);
            }
            let _turn = crate::limit::enter(limit, timeout)?;
            let expected_sid = mf.store_id.ok_or_else(|| {
                StoreError::Corrupt("copying move.json missing storeId".to_owned())
            })?;
            if !is_space_empty(space_dir)? {
                return Err(StoreError::invalid(
                    "target embedded space is not empty; store-move requires an empty target",
                ));
            }
            let needs_init = match read_db_meta_unlocked(
                space_dir,
                DATABASE_FILE,
                timeout,
                |conn| {
                    if read_meta_frozen(conn)?.is_some() {
                        return Err(StoreError::Frozen.into());
                    }
                    read_store_id(conn)
                },
            )? {
                Some(Some(live_sid)) => {
                    if live_sid != expected_sid {
                        return Err(StoreError::Corrupt(format!(
                            "store.sqlite3 meta.store_id disagrees with copying move.json storeId `{expected_sid}`"
                        )));
                    }
                    false
                }
                Some(None) | None => true,
            };
            if needs_init {
                init_move_target_store_db(space_dir, space, &expected_sid, timeout)?;
            }
            return Ok(expected_sid);
        }
        Some(_) => {
            return Err(StoreError::invalid(
                "target embedded space already carries a move record",
            ));
        }
        None => {
            if read_frozen_file(space_dir)?.is_some() {
                return Err(StoreError::Frozen);
            }
            // R7 #7: check eligibility (not frozen, empty space, no initialized memory.sqlite3)
            // BEFORE closing or invalidating any live handle so a refused prepare never aborts
            // another caller's live Tantivy writer session!
            {
                let _check_turn = crate::limit::enter(limit, timeout)?;
                if let Some(Some(_)) =
                    read_db_meta_unlocked(space_dir, DATABASE_FILE, timeout, read_meta_frozen)?
                {
                    return Err(StoreError::Frozen);
                }
                if !is_space_empty(space_dir)? {
                    return Err(StoreError::invalid(
                        "target embedded space is not empty; store-move requires an empty target",
                    ));
                }
                // Step 0 removes ONLY zero-data `store.sqlite3`, disposable schema-less
                // `memory.sqlite3` placeholders (`user_version == 0`, zero user objects), and
                // empty `index/`. An initialized empty `memory.sqlite3` without `memory.keys`
                // stays refused as `Invalid` instead of being silently unlinked.
                if is_file_checked(&mem_db)? && !is_disposable_schemaless_db(&mem_db)? {
                    return Err(StoreError::invalid(
                        "target embedded space has an initialized memory.sqlite3; store-move requires an empty target",
                    ));
                }
            }
            needs_step0_cleanup = is_file_checked(&store_db)?
                || is_file_checked(&mem_db)?
                || space_dir.join("index").exists();
            if needs_step0_cleanup && crate::move_state::has_live_handle_locks(space_dir) {
                return Err(StoreError::Busy);
            }
        }
    }

    // R8 #6: build and MAC-authenticate the incoming `copying` `move.json` BEFORE Step 0 closes
    // handles or unlinks any empty ordinary store, so a bad/unsigned record leaves the original
    // store identity intact!
    let rand_suffix = random_hex_128()?;
    let store_id = format!("mv:{move_id}:{rand_suffix}");
    let record_json = build_record(&store_id)?;
    let copying_file = MoveFile {
        version: MOVE_FILE_VERSION,
        state: MoveFileState::Copying,
        move_id: move_id.to_owned(),
        store_id: Some(store_id.clone()),
        memory_store_id: None,
        target_backend: None,
        retired_at: None,
        aborted: false,
        move_record: Some(record_json),
    };
    copying_file.validate()?;
    let _ = crate::move_gate::authenticate_target_move_file(space, &copying_file, Some(verifier))?;

    let mut _step0_handle_lock = None;
    if needs_step0_cleanup {
        // Step 0: acquire exclusive `handle.lock` under the SAME uninterrupted exclusive
        // `move.lock` hold as Steps A & B BEFORE closing idle handles and unlinking zero-data
        // files.
        _step0_handle_lock = Some(crate::move_state::lock_handle_exclusive(
            space_dir, timeout,
        )?);
        crate::move_state::close_space_handles(space_dir);
        let _turn = crate::limit::enter(limit, timeout)?;
        if is_file_checked(&store_db)? {
            remove_sqlite_files(&store_db)?;
        }
        if is_file_checked(&mem_db)? {
            remove_sqlite_files(&mem_db)?;
        }
        let index_dir = space_dir.join("index");
        if index_dir.exists() {
            std::fs::remove_dir_all(&index_dir)
                .map_err(|e| StoreError::Io(format!("{}: {e}", index_dir.display())))?;
        }
        if store_dir.is_dir() {
            let _ = sync_dir(&store_dir);
        }
        let _ = sync_dir(space_dir);
        points::crash("prepare-after-step0");
    }

    // Step A (single atomic commit point): durably publish `move.json` (`copying`) through the
    // single transition gate.
    commit_move_file_transition(
        space_dir,
        space,
        &copying_file,
        MoveWriteMode::MoveProtocol,
        Some(verifier),
        timeout,
    )?;
    points::crash("prepare-after-move-file");

    // Step B: create `store/store.sqlite3` with `meta.store_id = store_id` in one transaction.
    let _turn = crate::limit::enter(limit, timeout)?;
    init_move_target_store_db(space_dir, space, &store_id, timeout)?;
    let gate_ctx =
        crate::move_gate::GateContext::new(space_dir, space, timeout, limit, Some(verifier));
    crate::move_gate::check_unlocked(&gate_ctx, crate::move_gate::GatePurpose::AdminOpen)?;
    Ok(store_id)
}

/// Compute the deterministic `content_digest` of an embedded move target authenticated against
/// `(expected_move_id, expected_store_id, allowed_states)` via `verifier` (`#232`, `#289`).
///
/// # Errors
/// [`StoreError::Unavailable`] if `verifier` is absent; [`StoreError::Busy`] if `meta.store_id`,
/// `move_id`, or state disagrees; [`StoreError::Retired`] if retired; [`StoreError::Corrupt`] or
/// [`StoreError::Io`] on damage.
#[allow(clippy::too_many_arguments)]
pub fn compute_embedded_move_content_digest(
    space_dir: &Path,
    space: &str,
    expected_move_id: &str,
    expected_store_id: &str,
    allowed_states: &[&str],
    options: StoreOptions,
    limit: Option<ConnectionLimit>,
    verifier: Option<MoveRecordVerifier>,
) -> Result<umbel_store::ContentHash, StoreError> {
    use umbel_store::SpaceSnapshot as _;
    let snap = crate::archive::EmbeddedSpaceSnapshot::open_for_move_target(
        space_dir,
        space,
        expected_move_id,
        expected_store_id,
        allowed_states,
        options,
        limit,
        verifier,
    )?;
    snap.content_digest()
}

/// Atomically transition `meta.move_record` inside `store/store.sqlite3` under
/// `move.lock -> ConnectionLimit -> SQLite` and a single `BEGIN IMMEDIATE` transaction, crossing
/// `move_gate` so retirement marks across `moved.json`/`store.sqlite3`/`memory.sqlite3`, freeze
/// marks, MAC authentication, and `import_in_progress` fencing are enforced uniformly.
///
/// # Errors
/// [`StoreError::Retired`] if retired, [`StoreError::Busy`] on CAS mismatch or active import on a
/// forward transition, [`StoreError::Frozen`] if frozen, [`StoreError::Unavailable`] if verifier is
/// absent, [`StoreError::Corrupt`] if `meta.move_record` is missing/malformed or fails verification,
/// or [`StoreError::Io`].
#[allow(clippy::too_many_arguments)]
pub fn transition_embedded_move_record_cas<F>(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    expected_move_id: &str,
    expected_store_id: &str,
    expected_states: &[&str],
    record_json: &str,
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
    verify_current: F,
) -> Result<(), StoreError>
where
    F: FnOnce(&str) -> Result<(String, String), StoreError>,
{
    transition_embedded_move_record_cas_with(
        space_dir,
        space,
        options,
        expected_move_id,
        expected_store_id,
        expected_states,
        limit,
        verifier,
        |current_raw| {
            let (cur_id, cur_state) = verify_current(current_raw)?;
            Ok((cur_id, cur_state, record_json.to_owned()))
        },
    )
}

/// Like [`transition_embedded_move_record_cas`], invoking `verify_and_build` AFTER acquiring
/// `move.lock -> ConnectionLimit -> BEGIN IMMEDIATE` and crossing `move_gate` so the caller can
/// both authenticate `current_raw` and check live deadlines (e.g. `max_freeze_minutes`, `#234`)
/// right before building and committing the replacement `meta.move_record`.
#[allow(clippy::too_many_arguments)]
pub fn transition_embedded_move_record_cas_with<F, E>(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    expected_move_id: &str,
    expected_store_id: &str,
    expected_states: &[&str],
    limit: Option<&ConnectionLimit>,
    verifier: Option<&MoveRecordVerifier>,
    verify_and_build: F,
) -> Result<(), E>
where
    F: FnOnce(&str) -> Result<(String, String, String), E>,
    E: From<StoreError>,
{
    umbel_store::blocking::check().map_err(E::from)?;
    let verifier = verifier.ok_or_else(|| E::from(StoreError::Unavailable { retryable: false }))?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    let _move_lock = lock_space_exclusive(space_dir, timeout).map_err(E::from)?;
    // D240 post-rename observer durability barrier before acting on an observed target state.
    ensure_move_file_durable(space_dir).map_err(E::from)?;
    // Canonical lock order: move.lock -> ConnectionLimit -> SQLite.
    let _turn = crate::limit::enter(limit, timeout).map_err(E::from)?;

    let gate_ctx =
        crate::move_gate::GateContext::new(space_dir, space, timeout, limit, Some(verifier));
    let observed = crate::move_gate::observe_unlocked(&gate_ctx).map_err(E::from)?;
    let mut import_in_progress = false;
    match observed {
        crate::move_gate::MoveState::Retired { mark, .. } => {
            return Err(E::from(StoreError::Retired {
                to: Some(mark.target_backend),
            }));
        }
        crate::move_gate::MoveState::ImportInProgress {
            frozen,
            store_db_id,
            ..
        } => {
            if frozen {
                return Err(E::from(StoreError::Frozen));
            }
            if store_db_id.as_deref() != Some(expected_store_id) {
                return Err(E::from(StoreError::Busy));
            }
            import_in_progress = true;
        }
        crate::move_gate::MoveState::TargetPreSwitch { store_id, .. } => {
            if store_id != expected_store_id {
                return Err(E::from(StoreError::Busy));
            }
        }
        crate::move_gate::MoveState::Active {
            frozen,
            store_db_id,
            switched_record,
            ..
        } => {
            // A frozen switched target returns `Frozen`; the host workspace lock serializes
            // completing move N (`switched -> retired`) before freezing for move N+1.
            if frozen {
                return Err(E::from(StoreError::Frozen));
            }
            if switched_record.is_none() || store_db_id.as_deref() != Some(expected_store_id) {
                return Err(E::from(StoreError::Busy));
            }
        }
    }

    let current_mf = read_move_file(space_dir).map_err(E::from)?.ok_or_else(|| {
        E::from(StoreError::Corrupt(
            "embedded target move.json is missing during state transition".to_owned(),
        ))
    })?;
    let current_raw = current_mf.move_record.as_deref().ok_or_else(|| {
        E::from(StoreError::Corrupt(
            "embedded target move.json is missing moveRecord during state transition".to_owned(),
        ))
    })?;
    let (cur_id, cur_state, next_json) = verify_and_build(current_raw)?;
    if cur_id != expected_move_id || !expected_states.contains(&cur_state.as_str()) {
        return Err(E::from(StoreError::Busy));
    }
    let next_record_state = serde_json::from_str::<serde_json::Value>(&next_json)
        .ok()
        .and_then(|v| {
            v.get("state")
                .and_then(serde_json::Value::as_str)
                .and_then(crate::move_gate::MoveRecordState::parse_str)
        })
        .ok_or_else(|| {
            E::from(StoreError::Corrupt(
                "replacement moveRecord has missing or invalid state".to_owned(),
            ))
        })?;
    // Which state may follow which is one rule both backends call (D248).
    umbel_store::check_move_record_step(&cur_state, next_record_state.as_str()).map_err(E::from)?;
    let next_is_abort = next_record_state == crate::move_gate::MoveRecordState::Aborted;
    if import_in_progress && !next_is_abort {
        return Err(E::from(StoreError::Busy));
    }
    // R8 #3: forward transitions (`copying -> verified`, `verified -> switched`, `switched ->
    // retired`) require a provisioned live `store.sqlite3` with the matching `meta.store_id`; a
    // Step A-only target (crashed before Step B created the DB) may only retry `prepare` or abort.
    if !next_is_abort {
        let live_store_id = read_db_meta_unlocked(space_dir, DATABASE_FILE, timeout, read_store_id)
            .map_err(E::from)?
            .flatten();
        if live_store_id.as_deref() != Some(expected_store_id) {
            return Err(E::from(StoreError::Busy));
        }
    }
    let next_file_state = match next_record_state {
        crate::move_gate::MoveRecordState::Copying => MoveFileState::Copying,
        crate::move_gate::MoveRecordState::Verified => MoveFileState::Verified,
        crate::move_gate::MoveRecordState::Switched
        | crate::move_gate::MoveRecordState::Retired => MoveFileState::Switched,
        crate::move_gate::MoveRecordState::Aborted => MoveFileState::Aborted,
    };
    let next_file = MoveFile {
        state: next_file_state,
        move_record: Some(next_json),
        ..current_mf
    };
    commit_move_file_transition(
        space_dir,
        space,
        &next_file,
        MoveWriteMode::MoveProtocol,
        Some(verifier),
        timeout,
    )
    .map_err(E::from)?;
    Ok(())
}

pub(crate) fn open_readonly(path: &Path, options: StoreOptions) -> Result<Connection, StoreError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn =
        Connection::open_with_flags(path, flags).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    crate::busy::set_busy_timeout(
        &conn,
        Duration::from_millis(options.lock_timeout_ms.min(500)),
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    Ok(conn)
}

pub(crate) fn has_table(conn: &Connection, name: &str) -> Result<bool, StoreError> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [name],
        |row| row.get(0),
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))
}
