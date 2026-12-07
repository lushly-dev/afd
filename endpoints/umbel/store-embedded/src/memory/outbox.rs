//! The erasure log (phase 5 specification, section 8.5; D120): the tables `erasure_log` and
//! `erasure_swept` in the memory database, created on first use as `erase_requests` is (no schema
//! version change: a database without them has erased nothing since they came), and not copied by
//! `store-backup`.
//!
//! **Written with the removal.** Every transaction that removes erased rows (a forget's or an
//! erase's step 3, a roll-forward's, a reindex's) appends their ids before it commits. A crash
//! after the key file's commit and before the rows go leaves the rows and their markers, and the
//! roll-forward that removes them appends the entry: [`umbel_store::MemoryStore::erasures_after`] runs that
//! roll-forward first, so a reader of the log never misses an erasure whose keys are destroyed.
//! The rebuild of a restored copy appends every tombstone, so the instances sweep again whatever
//! the copy's documents hold. A purge appends nothing.
//!
//! **Progress per instance.** `erasure_swept` keeps, for each instance, the last entry its sweep
//! committed. An instance with no row starts from the beginning. `seq` is `AUTOINCREMENT`, so it
//! only grows. Entries are ids and a time, never text, as the tombstones are; they are kept as long.

use rusqlite::{Connection, OptionalExtension, params};
use umbel_store::outbox::{ErasureNotice, MAX_NOTICE_IDS};
use umbel_store::{Millis, StoreError};

use super::SqliteMemoryStore;
use super::keys;
use crate::error::Fail;

/// The log, and each instance's progress through it.
const ERASURE_LOG: &str = "CREATE TABLE IF NOT EXISTS erasure_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    ids TEXT NOT NULL,
    at  INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS erasure_swept (
    instance TEXT PRIMARY KEY,
    seq      INTEGER NOT NULL
) STRICT, WITHOUT ROWID";

/// Whether the log exists: a reader never creates it.
fn has_log(conn: &Connection) -> Result<bool, Fail> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'erasure_log')",
        [],
        |r| r.get(0),
    )?)
}

/// In the transaction `tx` that removes them: append `ids` (sorted, without repeats, at most
/// [`MAX_NOTICE_IDS`] an entry), erased at `at`. Nothing for no ids. The first entry of a store
/// whose forgets predate the log is every tombstone, which this removal's include.
pub(super) fn write(tx: &Connection, ids: &[String], at: Millis) -> Result<(), Fail> {
    if ids.is_empty() {
        return Ok(());
    }
    if !has_log(tx)? {
        tx.execute_batch(ERASURE_LOG)?;
        return write_tombstones(tx, at);
    }
    append(tx, ids, at)
}

/// Append `ids` to the log, which exists.
fn append(tx: &Connection, ids: &[String], at: Millis) -> Result<(), Fail> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut sorted: Vec<&str> = ids.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    sorted.dedup();
    for chunk in sorted.chunks(MAX_NOTICE_IDS) {
        let text = serde_json::to_string(chunk)
            .map_err(|error| Fail::Store(StoreError::Corrupt(error.to_string())))?;
        tx.execute(
            "INSERT INTO erasure_log (ids, at) VALUES (?1, ?2)",
            params![text, at],
        )?;
    }
    Ok(())
}

/// In the rebuild of a restored copy: append every tombstone's id, at `at`, so every instance
/// sweeps the copy's erasures again (the copy's documents may predate a sweep). The log and the
/// progress are not in a copy.
pub(super) fn write_tombstones(tx: &Connection, at: Millis) -> Result<(), Fail> {
    let ids: Vec<String> = {
        let mut stmt = tx.prepare("SELECT id FROM tombstones ORDER BY id")?;
        let found = stmt.query_map([], |r| r.get(0))?;
        found.collect::<Result<_, _>>()?
    };
    tx.execute_batch(ERASURE_LOG)?;
    append(tx, &ids, at)
}

impl SqliteMemoryStore {
    /// Whether a marker in the key file is not settled while its record's row still stands: an
    /// erasure a crash left between the key file's commit and the removal of its rows.
    fn unremoved_markers(&self) -> Result<bool, StoreError> {
        // Under the read's `move.lock`, so no step deletes the key file while it is open.
        let marked: Vec<String> = self.pool.read(|_| {
            self.pool.keys(|kc| {
                Ok(keys::unsettled(kc)?
                    .into_iter()
                    .map(|(id, _, _)| id)
                    .collect())
            })
        })?;
        if marked.is_empty() {
            return Ok(false);
        }
        self.pool.read(|conn| {
            for id in &marked {
                let stands: bool = conn.query_row(
                    "SELECT EXISTS (SELECT 1 FROM records WHERE id = ?1)",
                    [id],
                    |r| r.get(0),
                )?;
                if stands {
                    return Ok(true);
                }
            }
            Ok(false)
        })
    }

    /// The log, as it stands for a store whose forgets predate it: created with every tombstone
    /// as its first entry, once.
    fn seed_log(&self) -> Result<(), StoreError> {
        let needed = self.pool.read(|conn| {
            Ok(!has_log(conn)?
                && conn.query_row("SELECT EXISTS (SELECT 1 FROM tombstones)", [], |r| {
                    r.get::<_, bool>(0)
                })?)
        })?;
        if !needed {
            return Ok(());
        }
        self.pool.write(|conn| {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if !has_log(&tx)? {
                let at: Millis = tx.query_row(
                    "SELECT COALESCE(MAX(erased_at), 0) FROM tombstones",
                    [],
                    |r| r.get(0),
                )?;
                write_tombstones(&tx, at)?;
            }
            tx.commit()?;
            Ok(())
        })
    }
}

impl SqliteMemoryStore {
    pub(super) fn do_erasures_after(
        &self,
        instance: &str,
        limit: u32,
    ) -> Result<Vec<ErasureNotice>, StoreError> {
        umbel_store::blocking::check()?;
        // `self.pool.read` acquires the `ConnectionLimit` turn FIRST, then enforces `moved.json`,
        // `store.sqlite3` / `memory.sqlite3` retirement, and `meta.move_record` MAC guards before
        // answering `NotProvisioned` -> empty when `memory.sqlite3` does not exist.
        match self.pool.read(|_| Ok(())) {
            Err(StoreError::NotProvisioned) => return Ok(Vec::new()),
            other => other?,
        }
        let frozen = self.pool.is_frozen_side_effect_free()?;
        if frozen {
            return self.do_erasures_after_readonly(instance, limit);
        }
        // A removal a crash interrupted is finished first, and the log is not read without it: a
        // roll-forward the lock kept from running answers `Busy`, which fails the drain closed.
        if self.unremoved_markers()? {
            self.roll_forward()?;
            if self.unremoved_markers()? {
                return Err(StoreError::Busy);
            }
        }
        self.seed_log()?;
        self.pool.read(|conn| {
            if !has_log(conn)? {
                return Ok(Vec::new());
            }
            let after: i64 = conn
                .query_row(
                    "SELECT seq FROM erasure_swept WHERE instance = ?1",
                    [instance],
                    |r| r.get(0),
                )
                .optional()?
                .unwrap_or(0);
            let mut stmt = conn.prepare(
                "SELECT seq, ids, at FROM erasure_log WHERE seq > ?1 ORDER BY seq LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![after, limit], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Millis>(2)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let (seq, ids, at) = row?;
                let ids: Vec<String> = serde_json::from_str(&ids)
                    .map_err(|error| Fail::Store(StoreError::Corrupt(error.to_string())))?;
                out.push(ErasureNotice { seq, ids, at });
            }
            Ok(out)
        })
    }

    /// `erasures_after` while the space is frozen: the log's own rows after this instance's
    /// sweep, read without a write. Nothing is synthesized and no interrupted forget is rolled
    /// forward (that is a write); a freeze finishes those first, and `erasure_swept` is refused
    /// until the thaw, so the next drain after it sees whatever the log gains then.
    fn do_erasures_after_readonly(
        &self,
        instance: &str,
        limit: u32,
    ) -> Result<Vec<ErasureNotice>, StoreError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        self.pool.read(|conn| {
            if !has_log(conn)? {
                return Ok(Vec::new());
            }
            let after: i64 = conn
                .query_row(
                    "SELECT seq FROM erasure_swept WHERE instance = ?1",
                    [instance],
                    |r| r.get(0),
                )
                .optional()?
                .unwrap_or(0);
            let mut stmt = conn.prepare(
                "SELECT seq, ids, at FROM erasure_log WHERE seq > ?1 ORDER BY seq LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![after, limit], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Millis>(2)?,
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let (seq, ids, at) = row?;
                let ids: Vec<String> = serde_json::from_str(&ids)
                    .map_err(|error| Fail::Store(StoreError::Corrupt(error.to_string())))?;
                out.push(ErasureNotice { seq, ids, at });
            }
            Ok(out)
        })
    }

    pub(super) fn do_erasure_swept(&self, instance: &str, seq: i64) -> Result<(), StoreError> {
        self.pool.write(|conn| {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            tx.execute_batch(ERASURE_LOG)?;
            tx.execute(
                "INSERT INTO erasure_swept (instance, seq) VALUES (?1, ?2) \
                 ON CONFLICT (instance) DO UPDATE SET seq = MAX(seq, excluded.seq)",
                params![instance, seq],
            )?;
            tx.commit()?;
            Ok(())
        })
    }
}
