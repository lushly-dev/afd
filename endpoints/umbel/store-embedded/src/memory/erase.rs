//! Forget, purge, roll-forward, sweep, reindex, the rebuild of a restored copy and checkpoints
//! (phase 3 sections 5.4, 7.2 and 8.8).
//!
//! **Forget, in order.** (1) Resolve the ids and commit the erased prefixes. (2) Under a second
//! `BEGIN IMMEDIATE` on the memory database, held, destroy the keys in the key file and commit
//! it: the erasure point. (3) Remove the rows, write tombstones and changes, commit. (4) Outside
//! any transaction, rebuild the index in a transaction of its own and run
//! `wal_checkpoint(TRUNCATE)`. (5) Only after both succeeded, settle the markers. After the
//! erasure point a forget does not fail: a failure in steps 3 to 5 answers `wal: Pending`, and the
//! next writer's roll-forward finishes the rest. A purge is steps 2 to 5 with kind `purge`, no
//! erased prefix and no tombstone.
//!
//! **The erasure log** (phase 5 section 8.5): every transaction that removes rows a forget or an
//! erase marked (step 3, the roll-forward, the reindex) also appends their ids to
//! [`super::outbox`] before it commits, and the rebuild of a restored copy appends every
//! tombstone. A purge appends nothing, and leaves a record a forget already marked to the
//! roll-forward.

use std::collections::{BTreeSet, HashSet};

use rusqlite::{Connection, TransactionBehavior, params, params_from_iter};
use umbel_store::memory::{
    Forget, ForgetReceipt, IDEMPOTENCY_KEEP_MS, MAX_FORGET_IDS, MAX_SWEEP_LIMIT, MemoryChangeKind,
    ReindexReceipt, Retention, Sweep, SweepReceipt, WalState, capture_session_prefix, check_limit,
};
use umbel_store::{ForgetSelector, MemoryClass, Millis, StoreError};

use super::SqliteMemoryStore;
use super::keys::{self, KeyEntry, Keys, MarkerKind};
use super::outbox;
use super::points;
use super::rows::{ChangeRow, RecordRow, erase_rows, insert_change, record_row};
use super::schema::{CREATE_FTS, DERIVED_SCHEMA, FTS_SECURE_DELETE};
use crate::error::{Fail, map_sql, to_u64};
use crate::sql::Sql;

/// `records` with a current version `v` past its purge date at `now` (section 8.8): `expires`
/// older than `now − purge_after` for its class, or a current version carrying an invalidation
/// recorded before that.
pub(super) fn due(now: Millis, retention: Retention) -> Sql {
    let line = |class: MemoryClass| now.saturating_sub(retention.purge_after_ms(class));
    let case = |sql: &mut Sql| {
        sql.push("(CASE r.class WHEN 'episodic' THEN ")
            .bind(line(MemoryClass::Episodic))
            .push(" WHEN 'semantic' THEN ")
            .bind(line(MemoryClass::Semantic))
            .push(" ELSE ")
            .bind(line(MemoryClass::Procedural))
            .push(" END)");
    };
    let mut sql = Sql::new(
        "SELECT r.id, r.class, r.expires, CASE WHEN v.inv_reason IS NOT NULL THEN v.recorded_at END \
         FROM records r JOIN versions v ON v.id = r.id AND v.recorded_until IS NULL \
         WHERE ",
    );
    sql.push("(r.expires < ");
    case(&mut sql);
    sql.push(" OR (v.inv_reason IS NOT NULL AND v.recorded_at < ");
    case(&mut sql);
    sql.push("))");
    sql
}

/// Remove a record's rows and record the change, with the access it had.
fn erase(
    tx: &Connection,
    rec: &RecordRow,
    kind: MemoryChangeKind,
    at: Millis,
    trace: Option<&str>,
    actor: Option<&str>,
    index: bool,
) -> Result<(), Fail> {
    let version: u32 = tx.query_row(
        "SELECT COALESCE(MAX(record_version), 1) FROM versions WHERE id = ?1",
        [&rec.id],
        |r| r.get(0),
    )?;
    erase_rows(tx, rec, index)?;
    insert_change(
        tx,
        &ChangeRow {
            kind,
            id: &rec.id,
            record_version: version,
            trace_id: trace,
            actor,
            at,
            owner: &rec.owner,
            agent: rec.agent.as_ref().and_then(|a| a.id.as_deref()),
            bytes: 0,
            access: &rec.access,
        },
    )?;
    Ok(())
}

/// Remove a row whose key entry is a destroyed marker. Kind `forget` writes a tombstone
/// (`forget-recovered`) and an `Erased` change, and with `prefix` also the row's erased capture
/// prefix, which a restored copy lost (the rebuild and reindex of section 5.4); kind `purge`
/// writes a `Purged` change only. Answers whether the row was a forget's (or an erase's), whose id
/// the caller then appends to the erasure log in the same transaction.
fn drop_marked(
    tx: &Connection,
    rec: &RecordRow,
    kind: MarkerKind,
    at: Millis,
    prefix: bool,
    index: bool,
) -> Result<bool, Fail> {
    match kind {
        MarkerKind::Forget => {
            if prefix {
                let key: Option<String> = tx.query_row(
                    "SELECT capture_key FROM records WHERE rowid = ?1",
                    [rec.rowid],
                    |r| r.get(0),
                )?;
                if let Some(key) = key {
                    tx.execute(
                        "INSERT OR IGNORE INTO capture_erasures \
                         (owner, key_prefix, erased_at, trace_id) VALUES (?1, ?2, ?3, NULL)",
                        params![rec.owner, key, at],
                    )?;
                }
            }
            tx.execute(
                "INSERT OR IGNORE INTO tombstones (id, erased_at, trace_id, kind) \
                 VALUES (?1, ?2, NULL, 'forget-recovered')",
                params![rec.id, at],
            )?;
            erase(tx, rec, MemoryChangeKind::Erased, at, None, None, index)?;
            Ok(true)
        }
        MarkerKind::Purge => {
            erase(tx, rec, MemoryChangeKind::Purged, at, None, None, index)?;
            Ok(false)
        }
    }
}

/// The ids and the latest time of the forgets' rows a transaction removed, for the outbox.
#[derive(Default)]
struct Removed {
    ids: Vec<String>,
    at: Millis,
}

impl Removed {
    fn note(&mut self, forgotten: bool, id: &str, at: Millis) {
        if forgotten {
            self.ids.push(id.to_owned());
            self.at = self.at.max(at);
        }
    }

    fn write(&self, tx: &Connection) -> Result<(), Fail> {
        outbox::write(tx, &self.ids, self.at)
    }
}

const RECORD_SCAN_BATCH: i64 = 64;

/// Visit every `records` row in ascending `rowid` batches of 64 so neither `admin.check()` nor
/// FTS rebuilds buffer all sealed memory payloads in RAM at once (`#279`). Starts with no lower
/// bound on the first page so nonpositive SQLite rowids (`rowid <= 0`) are never skipped (`#294`).
/// Each batch's query statement finishes before `visit` runs, so `visit` may safely mutate/delete
/// rows in the batch.
pub(super) fn for_each_record_batch(
    tx: &Connection,
    mut visit: impl FnMut(&RecordRow) -> Result<(), Fail>,
) -> Result<(), Fail> {
    let first_sql = format!(
        "SELECT {} FROM records r ORDER BY r.rowid ASC LIMIT ?1",
        super::rows::RECORD_COLS
    );
    let next_sql = format!(
        "SELECT {} FROM records r WHERE r.rowid > ?1 ORDER BY r.rowid ASC LIMIT ?2",
        super::rows::RECORD_COLS
    );
    let mut after_rowid: Option<i64> = None;
    loop {
        let mut batch = Vec::with_capacity(RECORD_SCAN_BATCH as usize);
        {
            match after_rowid {
                None => {
                    let mut stmt = tx.prepare_cached(&first_sql)?;
                    let mut found = stmt.query(params![RECORD_SCAN_BATCH])?;
                    while let Some(row) = found.next()? {
                        batch.push(RecordRow::from_row(row, 0)?);
                    }
                }
                Some(cursor) => {
                    let mut stmt = tx.prepare_cached(&next_sql)?;
                    let mut found = stmt.query(params![cursor, RECORD_SCAN_BATCH])?;
                    while let Some(row) = found.next()? {
                        batch.push(RecordRow::from_row(row, 0)?);
                    }
                }
            }
        }
        if batch.is_empty() {
            return Ok(());
        }
        after_rowid = Some(batch[batch.len() - 1].rowid);
        for rec in &batch {
            visit(rec)?;
        }
        if (batch.len() as i64) < RECORD_SCAN_BATCH {
            return Ok(());
        }
    }
}

/// Index one row into a fresh `records_fts` and `record_derived`: a row that opens under its key
/// gets `indexed = 1` (`Ok(true)`); one with an absent key or a blob that does not open gets
/// `indexed = 0` (`Ok(false)`) and is counted, never deleted.
fn index_one_row(tx: &Connection, space: &str, keys: &Keys, rec: &RecordRow) -> Result<bool, Fail> {
    let opened = match keys.entry(&rec.id) {
        Some(KeyEntry::Live(key)) => rec.body(space, key).map(Some),
        _ => Ok(None),
    };
    match opened {
        Ok(Some(body)) => {
            tx.execute(
                "INSERT INTO records_fts (rowid, subject, tags, text) VALUES (?1, ?2, ?3, ?4)",
                params![rec.rowid, body.subject, body.tags.join(" "), body.text],
            )?;
            tx.execute(
                "INSERT INTO record_derived (id, content_hash, tags) VALUES (?1, ?2, ?3)",
                params![
                    rec.id,
                    body.content_hash.as_str(),
                    serde_json::json!(body.tags).to_string()
                ],
            )?;
            tx.execute(
                "UPDATE records SET indexed = 1 WHERE rowid = ?1",
                [rec.rowid],
            )?;
            Ok(true)
        }
        Ok(None)
        | Err(Fail::Store(StoreError::SealInvalid { .. } | StoreError::KeyAbsent { .. })) => {
            tx.execute(
                "UPDATE records SET indexed = 0 WHERE rowid = ?1",
                [rec.rowid],
            )?;
            Ok(false)
        }
        Err(other) => Err(other),
    }
}

/// The rebuild on open of a restored copy (section 5.4), in one transaction: rows with a
/// destroyed marker go, with a tombstone, an `Erased` change and the erased prefix for a forget
/// and a `Purged` change for a purge, so a forget survives a restore; then `records_fts` (with
/// `secure-delete` set again) and `record_derived` are created and every remaining row that opens
/// is indexed in 64-row batches (`#279`). Writes nothing to the key file and removes no orphan
/// key. Another process that rebuilt first leaves nothing to do. Every tombstone, the rows it
/// removed included, goes to the erasure log in the same transaction, since the copy's documents
/// may predate a sweep.
pub(crate) fn rebuild(conn: &mut Connection, space: &str, kc: &mut Connection) -> Result<(), Fail> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if super::pool::has_index(&tx)? {
        return Ok(());
    }
    let keys = keys::all(kc)?;
    let mut latest: Millis = 0;
    for_each_record_batch(&tx, |rec| {
        if let Some((kind, at)) = keys.destroyed(&rec.id) {
            drop_marked(&tx, rec, kind, at, true, false)?;
            latest = latest.max(at);
        }
        Ok(())
    })?;
    outbox::write_tombstones(&tx, latest)?;
    tx.execute_batch(DERIVED_SCHEMA)?;
    tx.execute("DELETE FROM record_derived", [])?;
    tx.execute(CREATE_FTS, [])?;
    tx.execute(FTS_SECURE_DELETE, [])?;
    for_each_record_batch(&tx, |rec| {
        let _ = index_one_row(&tx, space, &keys, rec)?;
        Ok(())
    })?;
    points::crash("rebuild");
    tx.commit()?;
    Ok(())
}

/// `wal_checkpoint(TRUNCATE)` outside any transaction (section 5.4, step 4). Without `wait` it
/// takes no lock wait at all. Answers whether the WAL is now empty; a reader holding it, or a
/// lock that was not free, answers `false`.
pub(crate) fn truncate(
    conn: &Connection,
    wait: bool,
    timeout: std::time::Duration,
) -> Result<bool, Fail> {
    if !wait {
        crate::busy::set_busy_timeout(conn, std::time::Duration::ZERO)?;
    }
    let result = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
        r.get::<_, i64>(0)
    });
    if !wait {
        crate::busy::set_busy_timeout(conn, timeout)?;
    }
    match result {
        Ok(busy) => Ok(busy == 0),
        Err(error) if matches!(map_sql(&error), StoreError::Busy) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// Rebuild the index from its own content table in a transaction of its own, after an erasure
/// has committed (phase 3 "Amendments from step 3a", item 7): a leaf page's separator in
/// `records_fts_idx` can be a whole deleted token, which `secure-delete` keeps and `optimize`
/// does not clear on a one-segment index. With `secure_delete=ON` the freed pages are overwritten.
/// It reads the index's plaintext copy and needs no key. Without `wait` it takes no lock wait.
/// Answers whether it ran.
fn compact(conn: &mut Connection, wait: bool, timeout: std::time::Duration) -> Result<bool, Fail> {
    if !wait {
        crate::busy::set_busy_timeout(conn, std::time::Duration::ZERO)?;
    }
    let run = |conn: &mut Connection| -> Result<(), rusqlite::Error> {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO records_fts (records_fts) VALUES ('rebuild')",
            [],
        )?;
        tx.commit()
    };
    let result = run(conn);
    if !wait {
        crate::busy::set_busy_timeout(conn, timeout)?;
    }
    match result {
        Ok(()) => Ok(true),
        Err(error) if matches!(map_sql(&error), StoreError::Busy) => Ok(false),
        Err(error) => Err(error.into()),
    }
}

/// Step 4 after an erasure has committed: compact the index, then truncate the WAL, each outside
/// the erasure's transaction. Never fails, since the rows are already gone: a busy or failed step
/// answers `false`, and the markers stay unsettled for the next writer.
fn settle_wal(conn: &mut Connection, wait: bool, timeout: std::time::Duration) -> bool {
    matches!(compact(conn, wait, timeout), Ok(true))
        && matches!(truncate(conn, wait, timeout), Ok(true))
}

/// Unsettled markers whose rows are gone.
fn unsettled_gone(conn: &Connection, kc: &Connection) -> Result<Vec<String>, Fail> {
    let mut out = Vec::new();
    for (id, _, _) in keys::unsettled(kc)? {
        let exists: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM records WHERE id = ?1)",
            [&id],
            |r| r.get(0),
        )?;
        if !exists {
            out.push(id);
        }
    }
    Ok(out)
}

impl SqliteMemoryStore {
    /// Finish any forget or purge a crash interrupted, as the next writer would, without
    /// provisioning a store that has none. A freeze runs it under its exclusive `move.lock`, so a
    /// frozen space holds no record whose key is gone but whose rows remain, and its digest can
    /// be taken. The caller MUST hold `move.lock` exclusively.
    pub(crate) fn finish_interrupted_move_locked(&self) -> Result<(), StoreError> {
        if !self.pool.path().exists() {
            return Ok(());
        }
        self.roll_forward_with(true)
    }

    /// Roll forward every unsettled marker (section 5.4), at the start of each writer: remove the
    /// rows that remain (a tombstone `forget-recovered` and an `Erased` change for a forget, a
    /// `Purged` change for a purge, nothing when the row is gone), commit, then with no wait
    /// compact the index and truncate the WAL, and settle the markers only when both succeeded.
    /// A `Busy` anywhere is left for the next writer.
    pub(super) fn roll_forward(&self) -> Result<(), StoreError> {
        self.roll_forward_with(false)
    }

    /// [`Self::roll_forward`], with `move_locked` when the caller already holds `move.lock`
    /// exclusively.
    fn roll_forward_with(&self, move_locked: bool) -> Result<(), StoreError> {
        // The side-effect-free probe takes `move.lock` shared, so under the exclusive lock the
        // write's own gate answers for a frozen space instead (`Frozen`, returned).
        if !move_locked && self.pool.is_frozen_side_effect_free()? {
            return Ok(());
        }
        let timeout = self.pool.timeout();
        let roll = |conn: &mut rusqlite::Connection| {
            self.pool.keys(|kc| {
                let markers = keys::unsettled(kc)?;
                if markers.is_empty() {
                    return Ok(());
                }
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let mut removed = Removed::default();
                for (id, kind, at) in &markers {
                    if let Some(rec) = record_row(&tx, id)? {
                        let forgotten = drop_marked(&tx, &rec, *kind, *at, false, true)?;
                        removed.note(forgotten, id, *at);
                    }
                }
                removed.write(&tx)?;
                tx.commit()?;
                if settle_wal(conn, false, timeout) {
                    let ids: Vec<&str> = markers.iter().map(|(id, _, _)| id.as_str()).collect();
                    keys::settle(kc, &ids)?;
                }
                Ok(())
            })
        };
        if move_locked {
            // A freeze must not mark a space whose erasures it could not finish (#3935): every
            // error, `Busy` and `Frozen` included, stops it. The rows are gone once the removal
            // commits; a marker left unsettled by a WAL that would not settle holds no row.
            return self.pool.write_move_locked(roll);
        }
        match self.pool.write(roll) {
            Ok(()) | Err(StoreError::Busy) => Ok(()),
            Err(other) => Err(other),
        }
    }

    /// A purge: in one memory transaction, select at most `limit` records past their purge date,
    /// destroy their keys (kind `purge`, the erasure point), remove their rows with a `Purged`
    /// change each, and, for a sweep, drop old idempotency receipts and count what remains;
    /// commit; then compact and truncate, waiting or not, and settle. Returns
    /// `(purged, remaining)`; `remaining` is 0 unless `sweep`.
    fn purge(
        &self,
        now: Millis,
        retention: Retention,
        limit: u32,
        sweep: bool,
    ) -> Result<(u64, u64), StoreError> {
        let timeout = self.pool.timeout();
        self.pool.write(|conn| {
            self.pool.keys(|kc| {
                let tx = super::write::begin_write(conn)?;
                let mut sql = due(now, retention);
                sql.push(" ORDER BY r.id LIMIT ").bind(i64::from(limit));
                // A record a forget already marked, whose removal a crash interrupted, is left to
                // the roll-forward, which logs it for the erasure sweep (phase 5 section 8.5).
                let marked: HashSet<String> = keys::unsettled(kc)?
                    .into_iter()
                    .map(|(id, _, _)| id)
                    .collect();
                let ids: Vec<String> = {
                    let mut stmt = tx.prepare(&sql.text)?;
                    let mut found = stmt.query(params_from_iter(sql.params.iter()))?;
                    let mut ids = Vec::new();
                    while let Some(row) = found.next()? {
                        let id: String = row.get(0)?;
                        if marked.contains(&id) {
                            continue;
                        }
                        // Check the bounded SQL candidates before destroying any keys.
                        let class = super::rows::parse_class(&row.get::<_, String>(1)?)?;
                        if !retention.past_purge(class, row.get(2)?, row.get(3)?, now) {
                            return Err(StoreError::Corrupt(
                                "memory purge selection disagrees with retention".into(),
                            )
                            .into());
                        }
                        ids.push(id);
                    }
                    ids
                };
                let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
                if !refs.is_empty() {
                    keys::destroy(kc, &refs, now, MarkerKind::Purge)?;
                    points::crash("purge-2");
                    for id in &ids {
                        if let Some(rec) = record_row(&tx, id)? {
                            erase(&tx, &rec, MemoryChangeKind::Purged, now, None, None, true)?;
                        }
                    }
                }
                let mut remaining = 0;
                if sweep {
                    tx.execute(
                        "DELETE FROM idempotency WHERE at < ?1",
                        [now.saturating_sub(IDEMPOTENCY_KEEP_MS)],
                    )?;
                    let due = due(now, retention);
                    let left: i64 = tx.query_row(
                        &format!("SELECT COUNT(*) FROM ({})", due.text),
                        params_from_iter(due.params.iter()),
                        |r| r.get(0),
                    )?;
                    remaining = to_u64(left)?;
                }
                tx.commit()?;
                if refs.is_empty() {
                    if sweep {
                        truncate(conn, false, timeout)?;
                    }
                    return Ok((0, remaining));
                }
                points::crash("purge-3");
                if settle_wal(conn, sweep, timeout) {
                    points::crash("purge-4");
                    keys::settle(kc, &refs)?;
                }
                Ok((ids.len() as u64, remaining))
            })
        })
    }

    /// A negative probe leaves cleanup to the next writer. Roll-forward may have
    /// met a busy first provision, so let the write itself report availability.
    pub(super) fn cleanup_due(
        &self,
        check: impl FnOnce(&mut Connection) -> Result<bool, Fail>,
    ) -> Result<bool, StoreError> {
        match self.pool.read(check) {
            Err(StoreError::NotProvisioned | StoreError::Busy) => Ok(false),
            result => result,
        }
    }

    /// The purge before a write: at most `limit` records, with no wait after the commit.
    pub(super) fn purge_committed(
        &self,
        now: Millis,
        retention: Retention,
        limit: u32,
    ) -> Result<u64, StoreError> {
        if !self.cleanup_due(|conn| {
            let sql = due(now, retention);
            Ok(conn
                .prepare(&sql.text)?
                .exists(params_from_iter(sql.params.iter()))?)
        })? {
            return Ok(0);
        }
        // Select again under the write lock. Another writer may have purged first.
        self.purge(now, retention, limit, false).map(|(n, _)| n)
    }

    pub(super) fn do_forget(&self, req: Forget) -> Result<ForgetReceipt, StoreError> {
        umbel_store::blocking::check()?;
        self.pool.check_writable_side_effect_free()?;
        req.check()?;
        self.pool.read(|_| Ok(()))?;
        self.roll_forward()?;
        let timeout = self.pool.timeout();
        self.pool.write(|conn| {
            self.pool.keys(|kc| {
                // Step 1: resolve, and commit the erased prefixes (section 7.2) before any key is
                // destroyed: the record's capture window, and for a forget by session the whole
                // session.
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let (targets, not_found) = resolve(&tx, &req)?;
                let session = matches!(req.selector, ForgetSelector::Session(_));
                erase_prefixes(&tx, &targets, session, req.at, req.trace_id.as_deref())?;
                tx.commit()?;
                points::crash("forget-1");
                // The conformance suite's name for the point before any key is destroyed.
                points::crash("erasure-before-keys");
                let erasure = Erasure {
                    at: req.at,
                    trace_id: req.trace_id.as_deref(),
                    actor: Some(&req.owner),
                    tombstone: "forget",
                };
                erasure.run(conn, kc, &targets, not_found, timeout)
            })
        })
    }

    pub(super) fn do_sweep(&self, req: Sweep) -> Result<SweepReceipt, StoreError> {
        umbel_store::blocking::check()?;
        self.pool.check_writable_side_effect_free()?;
        check_limit("sweep", req.limit, MAX_SWEEP_LIMIT)?;
        self.pool.read(|_| Ok(()))?;
        self.roll_forward()?;
        self.purge_erase_state(req.now)?;
        let (purged, remaining) = self.purge(req.now, req.retention, req.limit, true)?;
        Ok(SweepReceipt { purged, remaining })
    }

    /// `memory-reindex` (section 5.4): roll forward; then in one transaction remove rows with a
    /// marker as the rebuild does, drop and create `records_fts` with `secure-delete` set again,
    /// empty `record_derived`, and index every row that opens (`indexed = 0` for one that does
    /// not, reported and never deleted), counting orphan keys. Only with `remove_orphans` (D89),
    /// in a second step under the memory write lock and then the key file's, are orphans removed.
    /// Then truncate the WAL and settle the markers whose rows are gone. Recreating the table is
    /// what clears the token prefixes FTS5's `secure-delete` leaves.
    pub(super) fn do_reindex(&self, remove_orphans: bool) -> Result<ReindexReceipt, StoreError> {
        umbel_store::blocking::check()?;
        self.pool.check_writable_side_effect_free()?;
        self.pool.read(|_| Ok(()))?;
        self.roll_forward()?;
        let timeout = self.pool.timeout();
        self.pool.write(|conn| {
            self.pool.keys(|kc| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let keys = keys::all(kc)?;
                let mut removed = Removed::default();
                for_each_record_batch(&tx, |rec| {
                    if let Some((kind, at)) = keys.destroyed(&rec.id) {
                        let forgotten = drop_marked(&tx, rec, kind, at, true, true)?;
                        removed.note(forgotten, &rec.id, at);
                    }
                    Ok(())
                })?;
                removed.write(&tx)?;
                tx.execute("DROP TABLE records_fts", [])?;
                tx.execute(CREATE_FTS, [])?;
                tx.execute(FTS_SECURE_DELETE, [])?;
                tx.execute_batch(DERIVED_SCHEMA)?;
                tx.execute("DELETE FROM record_derived", [])?;
                let (mut reindexed, mut unreadable) = (0u64, 0u64);
                let mut rows = HashSet::new();
                for_each_record_batch(&tx, |rec| {
                    rows.insert(rec.id.clone());
                    if index_one_row(&tx, &self.space, &keys, rec)? {
                        reindexed += 1;
                    } else {
                        unreadable += 1;
                    }
                    Ok(())
                })?;
                let orphans = keys::orphans(&keys, &rows).len() as u64;
                tx.commit()?;
                let mut orphans_removed = 0;
                if remove_orphans && orphans > 0 {
                    // Under the memory write lock, so no writer is between its key commit and its
                    // memory commit: what has no row now is an orphan of this database.
                    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    let rows: HashSet<String> = {
                        let mut stmt = tx.prepare("SELECT id FROM records")?;
                        let found = stmt.query_map([], |r| r.get(0))?;
                        found.collect::<Result<_, _>>()?
                    };
                    let keys = keys::all(kc)?;
                    let list = keys::orphans(&keys, &rows);
                    orphans_removed = keys::remove_live(kc, &list)?;
                    drop(tx);
                }
                if truncate(conn, true, timeout)? {
                    let gone = unsettled_gone(conn, kc)?;
                    let ids: Vec<&str> = gone.iter().map(String::as_str).collect();
                    keys::settle(kc, &ids)?;
                }
                Ok(ReindexReceipt {
                    reindexed,
                    unreadable,
                    orphans,
                    orphans_removed,
                })
            })
        })
    }

    /// A `TRUNCATE` checkpoint, as `store-check` runs it. Unsettled markers whose rows are gone
    /// are settled after an index compaction and a checkpoint that both succeed, so a settled
    /// marker always means the rebuild and the truncate ran after its rows went.
    pub(super) fn do_checkpoint(&self) -> Result<(), StoreError> {
        let timeout = self.pool.timeout();
        let result = self.pool.read(|conn| {
            let gone = self
                .pool
                .keys(|kc| unsettled_gone(conn, kc))
                .unwrap_or_default();
            if gone.is_empty() {
                truncate(conn, true, timeout)?;
                return Ok(());
            }
            if settle_wal(conn, true, timeout) {
                let ids: Vec<&str> = gone.iter().map(String::as_str).collect();
                self.pool.keys(|kc| keys::settle(kc, &ids))?;
            }
            Ok(())
        });
        match result {
            Ok(())
            | Err(
                StoreError::NotProvisioned
                | StoreError::Busy
                | StoreError::KeysMissing
                | StoreError::KeysMismatch,
            ) => Ok(()),
            Err(other) => Err(other),
        }
    }
}

/// Step 1's erased prefixes (section 7.2), in its transaction: each target's capture window,
/// and for a forget by session the whole session, under the record's owner.
pub(super) fn erase_prefixes(
    tx: &Connection,
    targets: &[RecordRow],
    session: bool,
    at: Millis,
    trace_id: Option<&str>,
) -> Result<(), Fail> {
    for rec in targets {
        let key: Option<String> = tx.query_row(
            "SELECT capture_key FROM records WHERE rowid = ?1",
            [rec.rowid],
            |r| r.get(0),
        )?;
        if let Some(key) = key {
            let mut prefixes = vec![key.clone()];
            if session && let Some(prefix) = capture_session_prefix(&key) {
                prefixes.push(prefix);
            }
            for prefix in prefixes {
                tx.execute(
                    "INSERT OR IGNORE INTO capture_erasures \
                     (owner, key_prefix, erased_at, trace_id) VALUES (?1, ?2, ?3, ?4)",
                    params![rec.owner, prefix, at, trace_id],
                )?;
            }
        }
    }
    Ok(())
}

/// Steps 2 to 5 of a forget or an erase, once step 1 has committed: what they write.
pub(super) struct Erasure<'a> {
    pub(super) at: Millis,
    pub(super) trace_id: Option<&'a str>,
    pub(super) actor: Option<&'a str>,
    /// The tombstones' kind: `forget` or `erase`.
    pub(super) tombstone: &'static str,
}

impl Erasure<'_> {
    /// Destroy the targets' keys (the erasure point), remove their rows, compact and truncate,
    /// settle. A failure before the key file's commit destroyed nothing and fails the call; after
    /// it nothing fails, and `Pending` leaves the rest to the next writer's roll-forward.
    pub(super) fn run(
        &self,
        conn: &mut Connection,
        kc: &mut Connection,
        targets: &[RecordRow],
        not_found: Vec<String>,
        timeout: std::time::Duration,
    ) -> Result<ForgetReceipt, Fail> {
        if targets.is_empty() {
            return Ok(Self::receipt(targets, not_found, WalState::Clean));
        }
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !self.destroy_and_remove(tx, kc, targets)? {
            return Ok(Self::receipt(targets, not_found, WalState::Pending));
        }
        Ok(self.settle(conn, kc, targets, not_found, timeout))
    }

    /// Build the receipt without reopening any erased content.
    pub(super) fn receipt(
        targets: &[RecordRow],
        not_found: Vec<String>,
        wal: WalState,
    ) -> ForgetReceipt {
        ForgetReceipt {
            erased: targets.len() as u64,
            ids: targets
                .iter()
                .take(MAX_FORGET_IDS)
                .map(|r| r.id.clone())
                .collect(),
            not_found,
            wal,
        }
    }

    /// Steps 2 and 3 under a write lock the caller already holds. An erase rechecks its plan
    /// under this same lock before calling: no writer can change it before key destruction.
    pub(super) fn destroy_and_remove(
        &self,
        tx: rusqlite::Transaction<'_>,
        kc: &mut Connection,
        targets: &[RecordRow],
    ) -> Result<bool, Fail> {
        if targets.is_empty() {
            tx.commit()?;
            return Ok(true);
        }
        let ids: Vec<&str> = targets.iter().map(|r| r.id.as_str()).collect();
        keys::destroy(kc, &ids, self.at, MarkerKind::Forget)?;
        points::crash("forget-2");
        // The conformance suite's name for the same point (`CRASH_FORGET_KEYS`).
        points::crash("forget-keys");
        // After the erasure point a removal failure is pending recovery, never a failed erase.
        if self.remove(tx, targets).is_err() {
            return Ok(false);
        }
        points::crash("forget-3");
        Ok(true)
    }

    /// Steps 4 and 5 after row removal. They cannot fail the call past the erasure point.
    pub(super) fn settle(
        &self,
        conn: &mut Connection,
        kc: &mut Connection,
        targets: &[RecordRow],
        not_found: Vec<String>,
        timeout: std::time::Duration,
    ) -> ForgetReceipt {
        if targets.is_empty() {
            return Self::receipt(targets, not_found, WalState::Clean);
        }
        if !settle_wal(conn, true, timeout) {
            return Self::receipt(targets, not_found, WalState::Pending);
        }
        points::crash("forget-4");
        let ids: Vec<&str> = targets.iter().map(|r| r.id.as_str()).collect();
        if keys::settle(kc, &ids).is_err() {
            return Self::receipt(targets, not_found, WalState::Pending);
        }
        points::crash("forget-5");
        Self::receipt(targets, not_found, WalState::Clean)
    }

    /// Step 3, in step 2's transaction: for each id whose row still exists, remove its rows and
    /// write a tombstone and an `Erased` change, and append the ids removed to the erasure log;
    /// commit.
    fn remove(&self, tx: rusqlite::Transaction<'_>, targets: &[RecordRow]) -> Result<(), Fail> {
        points::fail("forget-3")?;
        let mut removed = Vec::new();
        for target in targets {
            let Some(rec) = record_row(&tx, &target.id)? else {
                continue;
            };
            removed.push(rec.id.clone());
            tx.execute(
                "INSERT OR IGNORE INTO tombstones (id, erased_at, trace_id, kind) \
                 VALUES (?1, ?2, ?3, ?4)",
                params![rec.id, self.at, self.trace_id, self.tombstone],
            )?;
            erase(
                &tx,
                &rec,
                MemoryChangeKind::Erased,
                self.at,
                self.trace_id,
                self.actor,
                true,
            )?;
        }
        outbox::write(&tx, &removed, self.at)?;
        tx.commit()?;
        Ok(())
    }
}

/// The owner's records a forget erases, and the requested ids that were not the owner's.
fn resolve(tx: &Connection, req: &Forget) -> Result<(Vec<RecordRow>, Vec<String>), Fail> {
    let mut targets = Vec::new();
    let mut not_found = Vec::new();
    // The owner's records, and those of the legacy principals it stands for (phase 5 section 4.6).
    let owns = |owner: &str| owner == req.owner || req.equivalents.iter().any(|e| e == owner);
    match &req.selector {
        ForgetSelector::Ids(ids) => {
            let mut seen = BTreeSet::new();
            for id in ids {
                match record_row(tx, id)? {
                    Some(rec) if owns(&rec.owner) && seen.insert(id.clone()) => {
                        targets.push(rec);
                    }
                    Some(rec) if owns(&rec.owner) => {}
                    _ => not_found.push(id.clone()),
                }
            }
        }
        selector => {
            let mut sql = Sql::new("SELECT r.id FROM records r WHERE r.owner IN ");
            sql.bind_list(
                std::iter::once(req.owner.as_str())
                    .chain(req.equivalents.iter().map(String::as_str)),
            );
            match selector {
                ForgetSelector::Session(s) => {
                    sql.push(" AND r.session = ").bind(s);
                }
                ForgetSelector::Project(p) => {
                    sql.push(" AND r.project = ").bind(p);
                }
                ForgetSelector::Before(t) => {
                    sql.push(
                        " AND (SELECT f.recorded_at FROM versions f \
                         WHERE f.id = r.id AND f.record_version = 1) < ",
                    )
                    .bind(*t);
                }
                ForgetSelector::Ids(_) => {}
            }
            sql.push(" ORDER BY r.id");
            let ids: Vec<String> = {
                let mut stmt = tx.prepare(&sql.text)?;
                let found = stmt.query_map(params_from_iter(sql.params.iter()), |r| r.get(0))?;
                found.collect::<Result<_, _>>()?
            };
            for id in ids {
                if let Some(rec) = record_row(tx, &id)? {
                    targets.push(rec);
                }
            }
        }
    }
    Ok((targets, not_found))
}
