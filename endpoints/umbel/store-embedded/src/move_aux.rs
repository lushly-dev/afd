//! Embedded move auxiliary state export & import (`record_kinds`, `erase_requests`,
//! `erase_dry_runs`, `erasure_log`, `erasure_swept`), authenticated inside the active SQLite
//! transaction under `move.lock` (`#289`, `#290`).

use std::path::Path;
use std::time::Duration;

use rusqlite::TransactionBehavior;
use umbel_store::StoreError;

use crate::admin::is_file_checked;
use crate::error::Fail;
use crate::move_gate::{
    GateContext, GatePurpose, MoveRecordState, check_unlocked, sync_copying_memory_store_id,
};
use crate::move_state::{ensure_move_file_durable, lock_space_exclusive, lock_space_shared};
use crate::move_target::{has_table, open_readonly, verify_embedded_move_target_in_conn};
use crate::{DATABASE_FILE, KEYS_FILE, MEMORY_FILE, STORE_DIR, StoreOptions};

/// Export standalone auxiliary live-space state (`record_kinds`, unexpired `erase_requests` /
/// `erase_dry_runs`, and `erasure_log` / `erasure_swept`) from an embedded space directory under
/// `move.lock` shared, authenticating the space's `meta.move_record` inside the pinned read
/// transaction (`#289`).
///
/// - When `move_guard` is `Some((expected_move_id, expected_store_id, allowed_states))`,
///   authenticates the target move record against those bounds via `verifier` (failing closed
///   with `Unavailable` if `verifier` is absent).
/// - When `move_guard` is `None`, enforces ordinary `check_readable` (including HMAC auth when
///   `meta.move_record` is present).
///
/// # Errors
/// [`StoreError::Unavailable`], [`StoreError::Retired`], [`StoreError::Busy`],
/// [`StoreError::Corrupt`], or [`StoreError::Io`].
pub fn export_embedded_move_aux(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    now_ms: i64,
    move_guard: Option<(&str, &str, &[&str])>,
    limit: Option<&crate::ConnectionLimit>,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<umbel_store::archive::MoveAuxState, StoreError> {
    umbel_store::blocking::check()?;
    let mut aux = umbel_store::archive::MoveAuxState::default();
    let store_db = space_dir.join(STORE_DIR).join(DATABASE_FILE);
    let mem_db = space_dir.join(STORE_DIR).join(MEMORY_FILE);
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    // For ordinary unguarded exports on a genuinely absent/unprovisioned space directory, stay
    // side-effect-free (avoiding creating `move.lock`). Whenever `move_guard` is set OR either DB
    // exists, acquire `move.lock` shared -> `ConnectionLimit` FIRST and re-sample both `has_store`
    // and `has_mem` under the lock so a concurrent copy that creates `memory.sqlite3` before
    // transitioning to `verified` is never skipped.
    if move_guard.is_none() && !is_file_checked(&store_db)? && !is_file_checked(&mem_db)? {
        let ctx =
            GateContext::new(space_dir, space, timeout, limit, verifier).side_effect_free(true);
        check_unlocked(
            &ctx,
            GatePurpose::Reader {
                binding: None,
                doc_only: false,
            },
        )?;
        return Ok(aux);
    }

    let _move_lock = lock_space_shared(space_dir, timeout)?;
    let _turn = crate::limit::enter(limit, timeout)?;
    let has_store = is_file_checked(&store_db)?;
    let has_mem = is_file_checked(&mem_db)?;
    if !has_store && !has_mem {
        let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
        match move_guard {
            Some((exp_move_id, exp_store_id, allowed_states)) => {
                let allowed = MoveRecordState::parse_slice(allowed_states)?;
                check_unlocked(
                    &ctx,
                    GatePurpose::MoveTarget {
                        expected_move_id: exp_move_id,
                        expected_store_id: exp_store_id,
                        allowed_states: &allowed,
                        for_write: false,
                    },
                )?;
                return Err(StoreError::Busy);
            }
            None => {
                check_unlocked(
                    &ctx,
                    GatePurpose::Reader {
                        binding: None,
                        doc_only: false,
                    },
                )?;
                return Ok(aux);
            }
        }
    }

    if has_store {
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
                let ctx = GateContext::new(space_dir, space, timeout, limit, verifier)
                    .with_store_conn(&tx);
                check_unlocked(
                    &ctx,
                    GatePurpose::Reader {
                        binding: None,
                        doc_only: true,
                    },
                )?;
            }
        }
        if has_table(&tx, "record_kinds")? {
            let mut stmt = tx
                .prepare(
                    "SELECT ns, kind, decl_hash, decl, stale \
                     FROM record_kinds ORDER BY ns ASC, kind ASC",
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            let rows = stmt
                .query_map([], |row| {
                    let stale_i: i64 = row.get(4)?;
                    Ok(umbel_store::archive::MoveRecordKind {
                        ns: row.get(0)?,
                        kind: row.get(1)?,
                        decl_hash: row.get(2)?,
                        decl_json: row.get(3)?,
                        stale: stale_i != 0,
                    })
                })
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            for r in rows {
                let rk = r.map_err(|e| StoreError::from(Fail::Sql(e)))?;
                if rk.decl_json.is_empty() {
                    continue;
                }
                aux.record_kinds.push(rk);
            }
        }
    } else if let Some((exp_move_id, exp_store_id, allowed_states)) = move_guard {
        let allowed = MoveRecordState::parse_slice(allowed_states)?;
        let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
        check_unlocked(
            &ctx,
            GatePurpose::MoveTarget {
                expected_move_id: exp_move_id,
                expected_store_id: exp_store_id,
                allowed_states: &allowed,
                for_write: false,
            },
        )?;
        return Err(StoreError::Busy);
    }

    if has_mem {
        let mut conn = open_readonly(&mem_db, options)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        // A crash right after creating `memory.sqlite3` and before committing its schema leaves
        // an unprovisioned placeholder with no `meta` table; ALWAYS cross `move_gate` on the
        // locked directory before taking the no-schema early return so a surviving `moved.json`
        // (e.g. retirement interrupted before unlinking placeholder) still reports `Retired`.
        if has_table(&tx, "meta")? {
            let ctx =
                GateContext::new(space_dir, space, timeout, limit, verifier).with_mem_conn(&tx);
            if let Some((exp_move_id, exp_store_id, allowed_states)) = move_guard {
                let allowed = MoveRecordState::parse_slice(allowed_states)?;
                check_unlocked(
                    &ctx,
                    GatePurpose::MoveTarget {
                        expected_move_id: exp_move_id,
                        expected_store_id: exp_store_id,
                        allowed_states: &allowed,
                        for_write: false,
                    },
                )?;
            } else {
                check_unlocked(
                    &ctx,
                    GatePurpose::Reader {
                        binding: None,
                        doc_only: false,
                    },
                )?;
            }
        } else {
            let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
            if let Some((exp_move_id, exp_store_id, allowed_states)) = move_guard {
                let allowed = MoveRecordState::parse_slice(allowed_states)?;
                check_unlocked(
                    &ctx,
                    GatePurpose::MoveTarget {
                        expected_move_id: exp_move_id,
                        expected_store_id: exp_store_id,
                        allowed_states: &allowed,
                        for_write: false,
                    },
                )?;
            } else {
                check_unlocked(
                    &ctx,
                    GatePurpose::Reader {
                        binding: None,
                        doc_only: false,
                    },
                )?;
            }
            aux.normalize();
            return Ok(aux);
        }
        if has_table(&tx, "erase_requests")? {
            let mut stmt = tx
                .prepare(
                    "SELECT id, target, plan, first, at, expires_at \
                     FROM erase_requests WHERE expires_at > ?1 ORDER BY id ASC",
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            let rows = stmt
                .query_map([now_ms], |row| {
                    Ok(umbel_store::memory::EraseRequest {
                        id: row.get(0)?,
                        target: row.get(1)?,
                        plan: row.get(2)?,
                        first: row.get(3)?,
                        at: row.get(4)?,
                        expires_at: row.get(5)?,
                    })
                })
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            for r in rows {
                aux.erase_requests
                    .push(r.map_err(|e| StoreError::from(Fail::Sql(e)))?);
            }
        }
        if has_table(&tx, "erase_dry_runs")? {
            let mut stmt = tx
                .prepare(
                    "SELECT eraser, target, plan, at, expires_at \
                     FROM erase_dry_runs WHERE expires_at > ?1 \
                     ORDER BY eraser ASC, target ASC, plan ASC",
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            let rows = stmt
                .query_map([now_ms], |row| {
                    Ok(umbel_store::memory::EraseDryRun {
                        eraser: row.get(0)?,
                        target: row.get(1)?,
                        plan: row.get(2)?,
                        at: row.get(3)?,
                        expires_at: row.get(4)?,
                    })
                })
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            for r in rows {
                aux.erase_dry_runs
                    .push(r.map_err(|e| StoreError::from(Fail::Sql(e)))?);
            }
        }
        if has_table(&tx, "erasure_log")? {
            let mut stmt = tx
                .prepare("SELECT seq, ids, at FROM erasure_log ORDER BY seq ASC")
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            for r in rows {
                let (seq, ids_json, at) = r.map_err(|e| StoreError::from(Fail::Sql(e)))?;
                let ids: Vec<String> = serde_json::from_str(&ids_json).map_err(|e| {
                    StoreError::Corrupt(format!("invalid erasure_log ids JSON at seq {seq}: {e}"))
                })?;
                aux.erasure_notices
                    .push(umbel_store::outbox::ErasureNotice { seq, ids, at });
            }
        } else if has_table(&tx, "tombstones")? {
            let mut stmt = tx
                .prepare("SELECT id FROM tombstones ORDER BY id ASC")
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            let ids: Vec<String> = stmt
                .query_map([], |row| row.get(0))
                .map_err(|e| StoreError::from(Fail::Sql(e)))?
                .collect::<Result<_, _>>()
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            if !ids.is_empty() {
                let at: i64 = tx
                    .query_row(
                        "SELECT COALESCE(MAX(erased_at), 0) FROM tombstones",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                let mut sorted = ids;
                sorted.sort();
                sorted.dedup();
                for (idx, chunk) in sorted
                    .chunks(umbel_store::outbox::MAX_NOTICE_IDS)
                    .enumerate()
                {
                    let seq = i64::try_from(idx + 1).map_err(|_| {
                        StoreError::Corrupt("erasure notice sequence overflow".to_owned())
                    })?;
                    aux.erasure_notices
                        .push(umbel_store::outbox::ErasureNotice {
                            seq,
                            ids: chunk.to_vec(),
                            at,
                        });
                }
            }
        }
        if has_table(&tx, "erasure_swept")? {
            let mut stmt = tx
                .prepare("SELECT instance, seq FROM erasure_swept ORDER BY instance ASC")
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(umbel_store::archive::MoveErasureAck {
                        instance: row.get(0)?,
                        seq: row.get(1)?,
                    })
                })
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            for r in rows {
                aux.erasure_acks
                    .push(r.map_err(|e| StoreError::from(Fail::Sql(e)))?);
            }
        }
    }
    aux.normalize();
    Ok(aux)
}

/// Import standalone `record_kinds` declarations, unexpired `erase_requests` / `erase_dry_runs`,
/// and exact `erasure_log` / `erasure_swept` outbox state into a prepared embedded move target.
///
/// Holds an authenticated `BEGIN IMMEDIATE` write transaction on `store.sqlite3` under `move.lock`
/// shared across BOTH `record_kinds` AND `memory.sqlite3` provisioning/writes (`#290`), so no
/// concurrent SQLite writer can alter `store.sqlite3`'s `meta.move_record` between authentication
/// and payload commit. Note that `memory.sqlite3` commits immediately before `store.sqlite3` (the
/// two SQLite databases are not committed atomically); all writes are idempotent and the target
/// remains in `copying` so callers retry or abort cleanly after a crash between the two commits.
///
/// # Errors
/// [`StoreError::Busy`] if the target left `copying` or lock timed out; [`StoreError::Unavailable`]
/// if `verifier` is absent; [`StoreError::Invalid`], [`StoreError::Corrupt`], or [`StoreError::Io`].
#[allow(clippy::too_many_arguments)]
pub fn import_embedded_move_aux_for_move(
    space_dir: &Path,
    space: &str,
    options: StoreOptions,
    expected_move_id: &str,
    expected_store_id: &str,
    aux: &umbel_store::archive::MoveAuxState,
    limit: Option<&crate::ConnectionLimit>,
    verifier: Option<&crate::MoveRecordVerifier>,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    // R7 #8: hold `move.lock` exclusively so provisioning `memory.sqlite3` and stamping
    // `move.json.memoryStoreId` are serialized with every reader/retire/CAS operation.
    let _move_lock = lock_space_exclusive(space_dir, timeout)?;
    ensure_move_file_durable(space_dir)?;
    let _turn = crate::limit::enter(limit, timeout)?;
    let store_db = space_dir.join(STORE_DIR).join(DATABASE_FILE);
    if !is_file_checked(&store_db)? {
        let ctx = GateContext::new(space_dir, space, timeout, limit, verifier);
        let allowed = [MoveRecordState::Copying];
        check_unlocked(
            &ctx,
            GatePurpose::MoveTarget {
                expected_move_id,
                expected_store_id,
                allowed_states: &allowed,
                for_write: true,
            },
        )?;
        return Err(StoreError::Busy);
    }
    let mut store_conn =
        crate::connection::connect(&store_db, timeout).map_err(StoreError::from)?;
    let store_tx = store_conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    // Authenticate `meta.move_record` INSIDE `store_tx` (`BEGIN IMMEDIATE`) through `move_gate`
    // and keep `store_tx` held across all document AND memory auxiliary writes (`#290`).
    verify_embedded_move_target_in_conn(
        &store_tx,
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

    for rk in &aux.record_kinds {
        let stale_i: i64 = i64::from(rk.stale);
        store_tx
            .execute(
                "INSERT INTO record_kinds (ns, kind, decl_hash, decl, stale, generation) \
                 VALUES (?1, ?2, ?3, ?4, ?5, 1) \
                 ON CONFLICT (ns, kind) DO UPDATE SET \
                  decl_hash = excluded.decl_hash, \
                  decl = excluded.decl, \
                  stale = CASE WHEN record_kinds.stale != 0 OR excluded.stale != 0 THEN 1 ELSE 0 END",
                rusqlite::params![&rk.ns, &rk.kind, &rk.decl_hash, &rk.decl_json, stale_i],
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    }

    let mem_db = space_dir.join(STORE_DIR).join(MEMORY_FILE);
    let needs_mem_aux = !aux.erase_requests.is_empty()
        || !aux.erase_dry_runs.is_empty()
        || !aux.erasure_notices.is_empty()
        || !aux.erasure_acks.is_empty();
    if needs_mem_aux || mem_db.is_file() {
        // Check provisioning inside SQLite (not merely `mem_db.is_file()`): a crash after creating
        // `memory.sqlite3` and before committing its schema leaves an unprovisioned file whose
        // missing `meta.store_id` would otherwise make ordinary memory reads return
        // `NotProvisioned` after aux import succeeds.
        let mem_needs_provision = if !mem_db.is_file() {
            true
        } else {
            let probe = open_readonly(&mem_db, options)?;
            if !has_table(&probe, "meta")? {
                true
            } else {
                crate::move_state::read_store_id(&probe)
                    .map_err(StoreError::from)?
                    .is_none()
            }
        };
        if mem_needs_provision {
            crate::memory::pool::MemoryPool::provision_for_move_target(
                space_dir,
                space,
                expected_store_id,
                timeout,
            )?;
        }
        // Runs after `mem_conn` closes: the sidecars this open created take the database's mark
        // (#4070).
        let _sidecars = crate::memory::exclusion::SidecarsFollow::new(&mem_db);
        let mut mem_conn =
            crate::memory::pool::connect(&mem_db, timeout).map_err(StoreError::from)?;
        let mem_tx = mem_conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if !has_table(&mem_tx, "meta")? {
            return Err(StoreError::Busy);
        }
        let mem_gate_ctx = GateContext::new(space_dir, space, timeout, limit, verifier)
            .with_store_conn(&store_tx)
            .with_mem_conn(&mem_tx);
        let copying_only = [MoveRecordState::Copying];
        check_unlocked(
            &mem_gate_ctx,
            GatePurpose::MoveTarget {
                expected_move_id,
                expected_store_id,
                allowed_states: &copying_only,
                for_write: true,
            },
        )?;
        let mem_space: Option<String> = rusqlite::OptionalExtension::optional(mem_tx.query_row(
            "SELECT value FROM meta WHERE key = 'space'",
            [],
            |r| r.get(0),
        ))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if mem_space.as_deref() != Some(space) {
            return Err(StoreError::Busy);
        }
        // `import_archive_for_move` legitimately persists a distinct random `memory_store_id`
        // (matching `memory.keys`) when copying from PostgreSQL into an embedded target, whereas
        // `provision_for_move_target` binds `expected_store_id`. Accept any non-empty
        // `memory.sqlite3` `store_id` whose sibling `memory.keys` (when present) agrees with it,
        // since `_move_lock` and the authenticated `store_tx` already prove target identity.
        let Some(live_mem_sid) = crate::move_state::read_store_id(&mem_tx)
            .map_err(StoreError::from)?
            .filter(|s| !s.is_empty())
        else {
            return Err(StoreError::Busy);
        };
        let keys_path = space_dir.join(STORE_DIR).join(KEYS_FILE);
        if is_file_checked(&keys_path)?
            && crate::memory::keys::identity_of(&keys_path, timeout)? != live_mem_sid
        {
            return Err(StoreError::KeysMismatch);
        }
        if !aux.erase_requests.is_empty() || !aux.erase_dry_runs.is_empty() {
            mem_tx
                .execute_batch(
                    "CREATE TABLE IF NOT EXISTS erase_requests (
                        id         TEXT PRIMARY KEY,
                        target     TEXT NOT NULL,
                        plan       TEXT NOT NULL,
                        first      TEXT NOT NULL,
                        at         INTEGER NOT NULL,
                        expires_at INTEGER NOT NULL
                    ) STRICT, WITHOUT ROWID;
                    CREATE TABLE IF NOT EXISTS erase_dry_runs (
                        eraser     TEXT NOT NULL,
                        target     TEXT NOT NULL,
                        plan       TEXT NOT NULL,
                        at         INTEGER NOT NULL,
                        expires_at INTEGER NOT NULL,
                        PRIMARY KEY (eraser, target, plan)
                    ) STRICT, WITHOUT ROWID;",
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            for req in &aux.erase_requests {
                req.check()?;
                mem_tx
                    .execute(
                        "INSERT OR REPLACE INTO erase_requests (id, target, plan, first, at, expires_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        rusqlite::params![
                            &req.id,
                            &req.target,
                            &req.plan,
                            &req.first,
                            req.at,
                            req.expires_at
                        ],
                    )
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            }
            for dr in &aux.erase_dry_runs {
                dr.check()?;
                mem_tx
                    .execute(
                        "INSERT OR REPLACE INTO erase_dry_runs (eraser, target, plan, at, expires_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![&dr.eraser, &dr.target, &dr.plan, dr.at, dr.expires_at],
                    )
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            }
        }
        if !aux.erasure_notices.is_empty() || !aux.erasure_acks.is_empty() {
            mem_tx
                .execute_batch(
                    "CREATE TABLE IF NOT EXISTS erasure_log (
                        seq INTEGER PRIMARY KEY AUTOINCREMENT,
                        ids TEXT NOT NULL,
                        at  INTEGER NOT NULL
                    ) STRICT;
                    CREATE TABLE IF NOT EXISTS erasure_swept (
                        instance TEXT PRIMARY KEY,
                        seq      INTEGER NOT NULL
                    ) STRICT, WITHOUT ROWID;",
                )
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            mem_tx
                .execute("DELETE FROM erasure_log", [])
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            mem_tx
                .execute("DELETE FROM erasure_swept", [])
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            let mut max_seq: i64 = 0;
            for notice in &aux.erasure_notices {
                let ids_json = serde_json::to_string(&notice.ids)
                    .map_err(|e| StoreError::Corrupt(format!("serialize erasure ids: {e}")))?;
                mem_tx
                    .execute(
                        "INSERT INTO erasure_log (seq, ids, at) VALUES (?1, ?2, ?3)",
                        rusqlite::params![notice.seq, ids_json, notice.at],
                    )
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                max_seq = max_seq.max(notice.seq);
            }
            for ack in &aux.erasure_acks {
                mem_tx
                    .execute(
                        "INSERT INTO erasure_swept (instance, seq) VALUES (?1, ?2)",
                        rusqlite::params![&ack.instance, ack.seq],
                    )
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                if ack.seq < i64::MAX {
                    max_seq = max_seq.max(ack.seq);
                }
            }
            if has_table(&mem_tx, "sqlite_sequence")? {
                let updated = mem_tx
                    .execute(
                        "UPDATE sqlite_sequence SET seq = ?1 WHERE name = 'erasure_log'",
                        [max_seq],
                    )
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                if updated == 0 && max_seq > 0 {
                    mem_tx
                        .execute(
                            "INSERT INTO sqlite_sequence (name, seq) VALUES ('erasure_log', ?1)",
                            [max_seq],
                        )
                        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
                }
            }
        } else {
            if has_table(&mem_tx, "erasure_log")? {
                mem_tx
                    .execute("DELETE FROM erasure_log", [])
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            }
            if has_table(&mem_tx, "erasure_swept")? {
                mem_tx
                    .execute("DELETE FROM erasure_swept", [])
                    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            }
        }
        mem_tx
            .commit()
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        crate::memory::points::crash("move-aux-after-provision-before-stamp");
        // R7 #8: durably stamp `move.json.memoryStoreId` under exclusive `move.lock` before
        // reporting success (including on retry if an earlier call crashed right after provision).
        sync_copying_memory_store_id(space_dir, space, verifier, timeout)?;
    }
    store_tx
        .commit()
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    Ok(())
}
