//! What `store-show`, `store-check` and `store-backup` ask of the stores (specification section
//! 3.5): readable counts, integrity and access-table consistency, and a consistent copy.

use std::path::Path;

use umbel_store::{ReaderFilter, StoreError};

use crate::SqliteStore;
use crate::error::Fail;
use crate::sql::Sql;

/// Row counts in a reader's view: of what the reader can read, or of everything under a
/// derivation read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct StoreCounts {
    /// Stored documents.
    pub documents: u64,
    /// Plugin records.
    pub records: u64,
    /// Changes in the log.
    pub changes: u64,
    /// Graph nodes (shared nodes counted once per id).
    pub nodes: u64,
    /// Graph edge rows (one per origin document).
    pub edges: u64,
}

impl SqliteStore {
    /// Counts of what `reader` can read; the totals for a derivation read.
    ///
    /// # Errors
    /// `Busy`, `Corrupt` or `Io`.
    pub fn counts(&self, reader: &ReaderFilter) -> Result<StoreCounts, StoreError> {
        self.pool().with(|conn| {
            let count = |mut sql: Sql| -> Result<u64, Fail> {
                let value: i64 = conn.query_row(
                    &sql.text,
                    rusqlite::params_from_iter(std::mem::take(&mut sql.params)),
                    |row| row.get(0),
                )?;
                Ok(u64::try_from(value).unwrap_or(0))
            };
            let mut documents = Sql::new("SELECT COUNT(*) FROM documents d WHERE 1 = 1");
            documents.and_doc_readable("d.doc", reader);
            let mut records = Sql::new("SELECT COUNT(*) FROM records r WHERE 1 = 1");
            records.and_readable(
                "record_access",
                &[("ns", "r.ns"), ("kind", "r.kind"), ("id", "r.id")],
                reader,
            );
            let mut changes = Sql::new("SELECT COUNT(*) FROM changes c WHERE 1 = 1");
            changes.and_readable("change_access", &[("rev", "c.rev")], reader);
            let mut nodes = Sql::new("SELECT COUNT(DISTINCT n.id) FROM nodes n WHERE 1 = 1");
            nodes.and_doc_readable("n.origin", reader);
            let mut edges = Sql::new("SELECT COUNT(*) FROM edges e WHERE 1 = 1");
            edges.and_doc_readable("e.origin", reader);
            Ok(StoreCounts {
                documents: count(documents)?,
                records: count(records)?,
                changes: count(changes)?,
                nodes: count(nodes)?,
                edges: count(edges)?,
            })
        })
    }

    /// `PRAGMA integrity_check`: what SQLite reports other than `ok`, one entry per line.
    ///
    /// # Errors
    /// `Busy` or `Io`; a damaged file may also be `Corrupt`.
    pub fn integrity_check(&self) -> Result<Vec<String>, StoreError> {
        self.pool().with(Self::integrity_check_conn)
    }

    /// Administrative / move-verification `PRAGMA integrity_check` that permits inspecting an
    /// unswitched `copying`/`verified` move target before switch.
    pub(crate) fn integrity_check_for_admin(&self) -> Result<Vec<String>, StoreError> {
        self.pool().with_admin(Self::integrity_check_conn)
    }

    fn integrity_check_conn(conn: &mut rusqlite::Connection) -> Result<Vec<String>, Fail> {
        let mut statement = conn.prepare("PRAGMA integrity_check")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        let mut findings = Vec::new();
        for row in rows {
            let line = row?;
            if line != "ok" {
                findings.push(line);
            }
        }
        Ok(findings)
    }

    /// Rows that must carry at least one access token but carry none, or whose access join table
    /// disagrees with the stored document metadata / record envelope. Each entry names the kind
    /// and the key.
    ///
    /// # Errors
    /// `Busy`, `Corrupt` or `Io`.
    pub fn access_problems(&self) -> Result<Vec<String>, StoreError> {
        self.pool().with(Self::access_problems_conn)
    }

    /// Administrative / move-verification access-table check that permits inspecting an unswitched
    /// `copying`/`verified` move target before switch.
    pub(crate) fn access_problems_for_admin(&self) -> Result<Vec<String>, StoreError> {
        self.pool().with_admin(Self::access_problems_conn)
    }

    fn access_problems_conn(conn: &mut rusqlite::Connection) -> Result<Vec<String>, Fail> {
        let mut found = Vec::new();
        let mut collect = |sql: &str, what: &str| -> Result<(), Fail> {
            let mut statement = conn.prepare(sql)?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            for row in rows.take(100) {
                found.push(format!("{what} {}", row?));
            }
            Ok(())
        };
        collect(
            "SELECT d.doc FROM documents d WHERE NOT EXISTS (SELECT 1 FROM doc_access a WHERE a.doc = d.doc)",
            "document",
        )?;
        collect(
            "SELECT r.ns || '/' || r.kind || '/' || r.id FROM records r WHERE NOT EXISTS (SELECT 1 FROM record_access a WHERE a.ns = r.ns AND a.kind = r.kind AND a.id = r.id)",
            "record",
        )?;
        collect(
            "SELECT CAST(c.rev AS TEXT) FROM changes c WHERE NOT EXISTS (SELECT 1 FROM change_access a WHERE a.rev = c.rev)",
            "change",
        )?;
        // Verify doc_access mirrors documents.record's access set.
        {
            let mut doc_stmt = conn.prepare("SELECT doc, record FROM documents ORDER BY doc")?;
            let mut tok_stmt =
                conn.prepare("SELECT token FROM doc_access WHERE doc = ?1 ORDER BY token")?;
            let mut rows = doc_stmt.query([])?;
            while let Some(row) = rows.next()? {
                if found.len() >= 100 {
                    break;
                }
                let doc_id: String = row.get(0)?;
                let record_json: String = row.get(1)?;
                let actual: Vec<String> = tok_stmt
                    .query_map([&doc_id], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                if actual.is_empty() {
                    continue;
                }
                let expected: Option<Vec<String>> =
                    serde_json::from_str::<serde_json::Value>(&record_json)
                        .ok()
                        .and_then(|v| v.get("access")?.as_array().cloned())
                        .and_then(|arr| {
                            arr.into_iter()
                                .map(|t| t.as_str().map(str::to_owned))
                                .collect::<Option<Vec<_>>>()
                        })
                        .map(|mut v| {
                            v.sort();
                            v.dedup();
                            v
                        });
                if expected.as_deref() != Some(actual.as_slice()) {
                    found.push(format!("document {doc_id} (access mirror mismatch)"));
                }
            }
        }
        // Verify record_access mirrors records.envelope's access set.
        {
            let mut rec_stmt =
                conn.prepare("SELECT ns, kind, id, envelope FROM records ORDER BY ns, kind, id")?;
            let mut tok_stmt = conn.prepare(
                    "SELECT token FROM record_access WHERE ns = ?1 AND kind = ?2 AND id = ?3 ORDER BY token",
                )?;
            let mut rows = rec_stmt.query([])?;
            while let Some(row) = rows.next()? {
                if found.len() >= 100 {
                    break;
                }
                let ns: String = row.get(0)?;
                let kind: String = row.get(1)?;
                let id: String = row.get(2)?;
                let env_json: String = row.get(3)?;
                let actual: Vec<String> = tok_stmt
                    .query_map(rusqlite::params![&ns, &kind, &id], |r| r.get(0))?
                    .collect::<Result<_, _>>()?;
                if actual.is_empty() {
                    continue;
                }
                let expected: Option<Vec<String>> =
                    serde_json::from_str::<serde_json::Value>(&env_json)
                        .ok()
                        .and_then(|v| v.get("access")?.as_array().cloned())
                        .and_then(|arr| {
                            arr.into_iter()
                                .map(|t| t.as_str().map(str::to_owned))
                                .collect::<Option<Vec<_>>>()
                        })
                        .map(|mut v| {
                            v.sort();
                            v.dedup();
                            v
                        });
                if expected.as_deref() != Some(actual.as_slice()) {
                    found.push(format!("record {ns}/{kind}/{id} (access mirror mismatch)"));
                }
            }
        }
        Ok(found)
    }

    /// A consistent copy of the database in `path`, which must not exist (`VACUUM INTO`).
    ///
    /// # Errors
    /// `Invalid` when `path` exists; `Busy`, `Corrupt` or `Io` otherwise.
    pub fn backup_to(&self, path: &Path) -> Result<(), StoreError> {
        if path.exists() {
            return Err(StoreError::invalid(format!(
                "{} already exists; a backup is written to a new file",
                path.display()
            )));
        }
        let target = path.to_string_lossy().into_owned();
        self.pool().with(|conn| {
            conn.execute("VACUUM INTO ?1", [&target])?;
            Ok(())
        })
    }
}

/// Read the maximum `changes.rev` from an embedded `store.sqlite3` or `memory.sqlite3` database
/// using a read-only connection (`query_only = ON`) that does not write to the database (SQLite
/// may still create `-wal`/`-shm` sidecar files beside a WAL database) (D270, #4251).
///
/// Returns `Ok(0)` when `db_path` does not exist yet or has no `changes` table yet.
///
/// # Errors
/// `Busy`, `Corrupt`, or `Io` if the database cannot be opened or queried.
pub fn read_changes_head_readonly(db_path: &Path, lock_timeout_ms: u64) -> Result<u64, StoreError> {
    use rusqlite::{Connection, OpenFlags};
    match std::fs::symlink_metadata(db_path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(err) => return Err(StoreError::Io(format!("{}: {err}", db_path.display()))),
        Ok(_) => {}
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(db_path, flags) {
        Ok(conn) => conn,
        Err(err) => {
            if matches!(
                std::fs::symlink_metadata(db_path),
                Err(io_err) if io_err.kind() == std::io::ErrorKind::NotFound
            ) {
                return Ok(0);
            }
            return Err(StoreError::from(Fail::Sql(err)));
        }
    };
    crate::busy::set_busy_timeout(&conn, std::time::Duration::from_millis(lock_timeout_ms))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    conn.execute_batch("PRAGMA query_only = ON;")
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    match conn.query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |row| {
        row.get::<_, i64>(0)
    }) {
        Ok(head) => Ok(u64::try_from(head).unwrap_or(0)),
        Err(rusqlite::Error::SqliteFailure(_, Some(ref msg)))
            if msg.contains("no such table: changes") =>
        {
            Ok(0)
        }
        Err(err) => Err(StoreError::from(Fail::Sql(err))),
    }
}

/// Read the `trace_id` of every row in `changes` with `rev > after_rev` from a copied embedded
/// `store.sqlite3` or `memory.sqlite3` database using a read-only open (D270, #4251).
///
/// Returns an empty list when `db_path` does not exist.
///
/// # Errors
/// `Busy`, `Corrupt`, or `Io` if the database cannot be opened or queried.
pub fn read_change_traces_above_readonly(
    db_path: &Path,
    after_rev: u64,
    lock_timeout_ms: u64,
) -> Result<Vec<Option<String>>, StoreError> {
    use rusqlite::{Connection, OpenFlags};
    match std::fs::symlink_metadata(db_path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(StoreError::Io(format!("{}: {err}", db_path.display()))),
        Ok(_) => {}
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn =
        Connection::open_with_flags(db_path, flags).map_err(|e| StoreError::from(Fail::Sql(e)))?;
    crate::busy::set_busy_timeout(&conn, std::time::Duration::from_millis(lock_timeout_ms))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    conn.execute_batch("PRAGMA query_only = ON;")
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let mut stmt = conn
        .prepare("SELECT trace_id FROM changes WHERE rev > ?1 ORDER BY rev")
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let after = i64::try_from(after_rev).unwrap_or(i64::MAX);
    let rows = stmt
        .query_map([after], |row| row.get::<_, Option<String>>(0))
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| StoreError::from(Fail::Sql(e)))?);
    }
    Ok(out)
}
