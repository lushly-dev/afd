//! The collapse of an embedded space's stores to store traits version 5 (the phase 7
//! specification, section 1; D259; [#1931](https://github.com/lushly-dev/afd/issues/1931)): what
//! `umbel workspace migrate` does to `store/store.sqlite3` and `store/memory.sqlite3`.
//!
//! Every envelope a row holds moves to version 5 through [`umbel_store::collapse`]: a record's,
//! a document's (inside its record), and a memory version's clear envelope. A memory version's
//! sealed fields stay sealed as they are: their seal binds the space, the record, its owner, the
//! part and the record version, never the envelope's version, so nothing is re-sealed and
//! `memory.keys` is untouched. A record body a plugin owns moves only through the caller's hook
//! (the host's for the knowledge plugin's proposals); a body that changes gets its content hash
//! again, and so does an envelope that named the old one. Then both databases record store traits
//! version 5 in `meta`.
//!
//! [`plan`] reads and checks everything and writes nothing; [`apply`] writes the plan, each row
//! only if it still holds what the plan read, so a space that changed in between is refused and
//! the same command can run again. A space that needs nothing is an empty plan.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::config::DbConfig;
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::Value;
use umbel_store::collapse::{Collapsed, Refusal, stored_envelope};
use umbel_store::{ContentHash, STORE_TRAITS_VERSION, StoreError, canonical_json};

use crate::error::map_sql;

/// The hook a record body passes through: `(namespace, kind, body)` to `Some(new body)` when the
/// body is a shape that collapses, `None` when it stays as it is, or a refusal.
pub type BodyHook<'a> = &'a dyn Fn(&str, &str, &Value) -> Result<Option<Value>, Refusal>;

/// Why a space's stores cannot be collapsed.
#[derive(Debug)]
pub enum CollapseError {
    /// A row or file holds something the collapse does not know or cannot place; nothing written.
    Refused(Refusal),
    /// The stores could not be read or written.
    Store(StoreError),
}

impl From<StoreError> for CollapseError {
    fn from(error: StoreError) -> Self {
        Self::Store(error)
    }
}

impl From<rusqlite::Error> for CollapseError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Store(map_sql(&error))
    }
}

impl std::fmt::Display for CollapseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(refusal) => refusal.fmt(f),
            Self::Store(error) => error.fmt(f),
        }
    }
}

#[derive(Debug, Clone)]
enum Rewrite {
    Record {
        ns: String,
        kind: String,
        id: String,
        rev: i64,
        old_hash: String,
        old_body: String,
        old_envelope: String,
        body: Option<(String, String)>,
        envelope: String,
    },
    Document {
        doc: String,
        old_record: String,
        record: String,
    },
    MemoryVersion {
        id: String,
        record_version: i64,
        old_envelope: String,
        envelope: String,
    },
}

/// What collapsing one space's stores writes: see the module's description.
#[derive(Debug, Clone, Default)]
pub struct SpacePlan {
    rewrites: Vec<Rewrite>,
    /// The envelope versions the rows held, each that is not 5, with how many rows held it.
    pub envelope_versions: BTreeMap<u32, usize>,
    /// Record rows whose envelope or body changes.
    pub records: usize,
    /// Of those, the bodies the hook changed.
    pub bodies: usize,
    /// Document rows whose envelope changes.
    pub documents: usize,
    /// Memory versions whose clear envelope changes, by the envelope version each held.
    pub memory_versions: BTreeMap<u32, usize>,
    /// Each database file whose `meta.store_traits_version` is below 5, with that version.
    pub traits: Vec<(&'static str, u32)>,
}

impl SpacePlan {
    /// Whether the space needs nothing.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.rewrites.is_empty() && self.traits.is_empty()
    }
}

fn store_file(space_dir: &Path) -> PathBuf {
    space_dir.join(crate::STORE_DIR).join(crate::DATABASE_FILE)
}

fn memory_file(space_dir: &Path) -> PathBuf {
    space_dir
        .join(crate::STORE_DIR)
        .join(crate::memory::MEMORY_FILE)
}

fn open(path: &Path, write: bool, busy: Duration) -> Result<Connection, CollapseError> {
    let flags = if write {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX
    };
    let conn = Connection::open_with_flags(path, flags)?;
    crate::busy::set_busy_timeout(&conn, busy)?;
    Ok(conn)
}

fn refused(what: String) -> CollapseError {
    CollapseError::Refused(Refusal::Unreadable(what))
}

/// `meta.store_traits_version` of the database at `path`; `None` when it records none.
fn traits_of(conn: &Connection, file: &str) -> Result<Option<u32>, CollapseError> {
    let text: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'store_traits_version'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    text.map(|text| {
        text.parse::<u32>().map_err(|_| {
            CollapseError::Refused(Refusal::UnknownVersion(format!(
                "{file} records store traits version `{text}`, not a version this umbel knows"
            )))
        })
    })
    .transpose()
}

/// Note `file`'s traits version in `plan`: below 5 needs the bump, above 5 is refused.
fn note_traits(
    plan: &mut SpacePlan,
    conn: &Connection,
    file: &'static str,
) -> Result<(), CollapseError> {
    match traits_of(conn, file)? {
        Some(found) if found > STORE_TRAITS_VERSION => {
            Err(CollapseError::Refused(Refusal::UnknownVersion(format!(
                "{file} records store traits version {found}, newer than this umbel's ({STORE_TRAITS_VERSION})"
            ))))
        }
        Some(found) if found < STORE_TRAITS_VERSION => {
            plan.traits.push((file, found));
            Ok(())
        }
        _ => Ok(()),
    }
}

/// `text`, a stored envelope, as version 5 with the version it held, or `None` when it is current.
fn envelope_of(
    plan: &mut SpacePlan,
    text: &str,
    row: &dyn Fn() -> String,
) -> Result<Option<(u32, Value)>, CollapseError> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| refused(format!("{}: the envelope is not JSON: {error}", row())))?;
    match stored_envelope(&value) {
        Ok(Collapsed::Current) => Ok(None),
        Ok(Collapsed::Migrated { from, envelope }) => {
            *plan.envelope_versions.entry(from).or_default() += 1;
            Ok(Some((from, envelope)))
        }
        Err(Refusal::UnknownVersion(what)) => Err(CollapseError::Refused(Refusal::UnknownVersion(
            format!("{}: {what}", row()),
        ))),
        Err(Refusal::Unreadable(what)) => Err(refused(format!("{}: {what}", row()))),
    }
}

fn plan_store(
    plan: &mut SpacePlan,
    conn: &Connection,
    body: BodyHook<'_>,
) -> Result<(), CollapseError> {
    note_traits(plan, conn, crate::DATABASE_FILE)?;
    let mut records = conn.prepare(
        "SELECT ns, kind, id, rev, content_hash, body, envelope FROM records ORDER BY ns, kind, id",
    )?;
    let rows = records.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
        ))
    })?;
    for row in rows {
        let (ns, kind, id, rev, hash, old_body, old_envelope) = row?;
        let name = || format!("record {ns}/{kind}/{id}");
        let parsed: Value = serde_json::from_str(&old_body)
            .map_err(|error| refused(format!("{}: the body is not JSON: {error}", name())))?;
        let new_body = body(&ns, &kind, &parsed).map_err(|refusal| match refusal {
            Refusal::UnknownVersion(what) => {
                CollapseError::Refused(Refusal::UnknownVersion(format!("{}: {what}", name())))
            }
            Refusal::Unreadable(what) => refused(format!("{}: {what}", name())),
        })?;
        let mut envelope = envelope_of(plan, &old_envelope, &name)?.map(|(_, envelope)| envelope);
        let body = match new_body {
            None => None,
            Some(new_body) => {
                if ContentHash::of(canonical_json(&parsed).as_bytes()).as_str() != hash {
                    return Err(refused(format!(
                        "{}: its content hash is not its body's, so the body cannot be rewritten",
                        name()
                    )));
                }
                let new_hash = ContentHash::of(canonical_json(&new_body).as_bytes())
                    .as_str()
                    .to_owned();
                // An envelope that named the old body's hash names the new one.
                let mut current = match envelope.take() {
                    Some(envelope) => envelope,
                    None => serde_json::from_str(&old_envelope)
                        .map_err(|error| refused(format!("{}: {error}", name())))?,
                };
                if current.get("contentHash").and_then(Value::as_str) == Some(hash.as_str()) {
                    current["contentHash"] = Value::String(new_hash.clone());
                }
                envelope = Some(current);
                let text = serde_json::to_string(&new_body)
                    .map_err(|error| refused(format!("{}: {error}", name())))?;
                Some((text, new_hash))
            }
        };
        let Some(envelope) = envelope else {
            continue;
        };
        plan.records += 1;
        plan.bodies += usize::from(body.is_some());
        plan.rewrites.push(Rewrite::Record {
            ns,
            kind,
            id,
            rev,
            old_hash: hash,
            old_body,
            old_envelope,
            body,
            envelope: envelope.to_string(),
        });
    }
    let mut documents = conn.prepare("SELECT doc, record FROM documents ORDER BY doc")?;
    let rows = documents.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (doc, old_record) = row?;
        let name = || format!("document {doc}");
        let mut record: Value = serde_json::from_str(&old_record)
            .map_err(|error| refused(format!("{}: the record is not JSON: {error}", name())))?;
        let Some(old_envelope) = record.get("envelope").map(Value::to_string) else {
            return Err(refused(format!("{}: the record holds no envelope", name())));
        };
        let Some((_, envelope)) = envelope_of(plan, &old_envelope, &name)? else {
            continue;
        };
        record["envelope"] = envelope;
        plan.documents += 1;
        plan.rewrites.push(Rewrite::Document {
            doc,
            old_record,
            record: record.to_string(),
        });
    }
    Ok(())
}

fn plan_memory(plan: &mut SpacePlan, conn: &Connection) -> Result<(), CollapseError> {
    note_traits(plan, conn, crate::memory::MEMORY_FILE)?;
    // A version imported from a PostgreSQL archive and still waiting for its key holds a sealed
    // mirror of its envelope this space cannot open: the import is finished first.
    // Memory schemas 1 and 2 have no pending tables, so nothing can wait in them.
    let mut pending: i64 = 0;
    for table in ["pending_wrapped_records", "pending_wrapped_versions"] {
        let exists: bool = conn.query_row(
            "SELECT count(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )?;
        if exists {
            pending += conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get::<_, i64>(0)
            })?;
        }
    }
    if pending > 0 {
        return Err(refused(format!(
            "{} holds {pending} memory row(s) imported from an archive whose keys are still wrapped; they cannot be re-sealed without the keys that wrapped them, so erase those records or restore the space where its keys are before migrating",
            crate::memory::MEMORY_FILE
        )));
    }
    let mut versions = conn
        .prepare("SELECT id, record_version, envelope FROM versions ORDER BY id, record_version")?;
    let rows = versions.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (id, record_version, old_envelope) = row?;
        let name = || format!("memory {id} version {record_version}");
        let Some((from, envelope)) = envelope_of(plan, &old_envelope, &name)? else {
            continue;
        };
        *plan.memory_versions.entry(from).or_default() += 1;
        plan.rewrites.push(Rewrite::MemoryVersion {
            id,
            record_version,
            old_envelope,
            envelope: envelope.to_string(),
        });
    }
    Ok(())
}

/// What collapsing the stores under `space_dir` (`state/spaces/<space>`) writes, reading only.
/// A space with no store files is an empty plan.
///
/// # Errors
///
/// [`CollapseError::Refused`] for a row or file the collapse does not know; `Store` when a file
/// cannot be read.
pub fn plan(
    space_dir: &Path,
    body: BodyHook<'_>,
    busy: Duration,
) -> Result<SpacePlan, CollapseError> {
    let mut plan = SpacePlan::default();
    let store = store_file(space_dir);
    if store.is_file() {
        plan_store(&mut plan, &open_to_read(&store, busy)?, body)?;
    }
    let memory = memory_file(space_dir);
    if memory.is_file() {
        plan_memory(&mut plan, &open_to_read(&memory, busy)?)?;
    }
    Ok(plan)
}

/// The database at `path`, opened for a plan, which writes nothing and must leave the database and
/// its `-wal` as it found them, a second run's and a refusal's alike. A read-only connection to a
/// database in WAL mode would leave the `-wal` and `-shm` files it created behind when it closes,
/// so it opens for writing: the last writer to close removes them. When a `-wal` was there first,
/// as after an unclean shutdown, closing must not checkpoint its frames into the database and
/// remove it, so the checkpoint on close is turned off and the file stays as it was; SQLite then
/// leaves the `-shm` it made, an index of the `-wal` that the next connection rebuilds and that
/// holds nothing of its own.
fn open_to_read(path: &Path, busy: Duration) -> Result<Connection, CollapseError> {
    let mut wal = path.as_os_str().to_owned();
    wal.push("-wal");
    let had_wal = Path::new(&wal).exists();
    let conn = open(path, true, busy)?;
    if had_wal {
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
    }
    Ok(conn)
}

/// A row changed between the plan and its write: nothing of that database was written.
fn changed() -> CollapseError {
    CollapseError::Store(StoreError::Conflict { current: None })
}

fn set_traits(conn: &Connection) -> Result<(), CollapseError> {
    conn.execute(
        "INSERT INTO meta (key, value) VALUES ('store_traits_version', ?1)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [STORE_TRAITS_VERSION.to_string()],
    )?;
    Ok(())
}

/// Write `plan` to the stores under `space_dir`: one transaction for each database, every row
/// only if it still holds what the plan read, then `meta.store_traits_version` 5.
///
/// # Errors
///
/// `Store` with `Conflict` (no current value) when a row changed since the plan, or the store's error; a database
/// whose transaction failed is left as it was.
pub fn apply(space_dir: &Path, plan: &SpacePlan, busy: Duration) -> Result<(), CollapseError> {
    let store = store_file(space_dir);
    if store.is_file() {
        let mut conn = open(&store, true, busy)?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        for rewrite in &plan.rewrites {
            let updated = match rewrite {
                Rewrite::Record {
                    ns,
                    kind,
                    id,
                    rev,
                    old_hash,
                    old_body,
                    old_envelope,
                    body: Some((body, hash)),
                    envelope,
                } => {
                    // The change that wrote this revision logged the body's hash (the doctor
                    // checks they agree), so it names the new body's.
                    tx.execute(
                        "UPDATE changes SET content_hash = ?1
                         WHERE rev = ?2 AND kind = 'record' AND target = ?3 AND content_hash = ?4",
                        params![hash, rev, format!("{ns}/{kind}/{id}"), old_hash],
                    )?;
                    tx.execute(
                        "UPDATE records SET body = ?1, content_hash = ?2, envelope = ?3
                         WHERE ns = ?4 AND kind = ?5 AND id = ?6 AND rev = ?7 AND body = ?8 AND envelope = ?9",
                        params![body, hash, envelope, ns, kind, id, rev, old_body, old_envelope],
                    )?
                }
                Rewrite::Record {
                    ns,
                    kind,
                    id,
                    old_body,
                    old_envelope,
                    body: None,
                    envelope,
                    ..
                } => tx.execute(
                    "UPDATE records SET envelope = ?1
                     WHERE ns = ?2 AND kind = ?3 AND id = ?4 AND body = ?5 AND envelope = ?6",
                    params![envelope, ns, kind, id, old_body, old_envelope],
                )?,
                Rewrite::Document {
                    doc,
                    old_record,
                    record,
                } => tx.execute(
                    "UPDATE documents SET record = ?1 WHERE doc = ?2 AND record = ?3",
                    params![record, doc, old_record],
                )?,
                Rewrite::MemoryVersion { .. } => continue,
            };
            if updated != 1 {
                return Err(changed());
            }
        }
        set_traits(&tx)?;
        tx.commit()?;
    }
    let memory = memory_file(space_dir);
    if memory.is_file() {
        let mut conn = open(&memory, true, busy)?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        for rewrite in &plan.rewrites {
            let Rewrite::MemoryVersion {
                id,
                record_version,
                old_envelope,
                envelope,
            } = rewrite
            else {
                continue;
            };
            let updated = tx.execute(
                "UPDATE versions SET envelope = ?1
                 WHERE id = ?2 AND record_version = ?3 AND envelope = ?4",
                params![envelope, id, record_version, old_envelope],
            )?;
            if updated != 1 {
                return Err(changed());
            }
        }
        set_traits(&tx)?;
        tx.commit()?;
    }
    Ok(())
}

/// Whether the stores under `space_dir` were collapsed: `Err(MigrationRequired)` naming the first
/// database whose `meta.store_traits_version` is below 5, and `Err(VersionUnsupported)` for one
/// above 5. A missing file, or one that records no
/// traits version, needs nothing. A host opens a space's stores for its commands only after this.
///
/// # Errors
///
/// `MigrationRequired`, `VersionUnsupported`, or the store's error when a file cannot be read.
pub fn check_collapsed(space_dir: &Path, busy: Duration) -> Result<(), StoreError> {
    for (path, file) in [
        (store_file(space_dir), crate::DATABASE_FILE),
        (memory_file(space_dir), crate::memory::MEMORY_FILE),
    ] {
        if !path.is_file() {
            continue;
        }
        let conn = open(&path, false, busy).map_err(|error| match error {
            CollapseError::Store(error) => error,
            CollapseError::Refused(refusal) => StoreError::Corrupt(refusal.to_string()),
        })?;
        let found = match traits_of(&conn, file) {
            Ok(found) => found,
            Err(CollapseError::Store(error)) => return Err(error),
            Err(CollapseError::Refused(refusal)) => {
                return Err(StoreError::Corrupt(refusal.to_string()));
            }
        };
        match found {
            Some(found) if found < STORE_TRAITS_VERSION => {
                return Err(StoreError::MigrationRequired(format!(
                    "{file} holds store traits version {found} (provenance envelopes before version {})",
                    umbel_store::ENVELOPE_VERSION
                )));
            }
            // A newer umbel wrote it: opened here, its rows would be read by older rules.
            Some(found) if found > STORE_TRAITS_VERSION => {
                return Err(StoreError::VersionUnsupported {
                    found,
                    supported: STORE_TRAITS_VERSION,
                });
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const BUSY: Duration = Duration::from_secs(5);

    fn noop(_: &str, _: &str, _: &Value) -> Result<Option<Value>, Refusal> {
        Ok(None)
    }

    /// A store database at `traits` in WAL mode, as a host left it.
    fn store(dir: &Path, traits: u32) -> Connection {
        std::fs::create_dir_all(dir.join(crate::STORE_DIR)).unwrap();
        let conn = Connection::open(store_file(dir)).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
             CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('store_traits_version', ?1)",
            [traits.to_string()],
        )
        .unwrap();
        conn
    }

    fn files(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut found: Vec<_> = std::fs::read_dir(dir.join(crate::STORE_DIR))
            .unwrap()
            .map(|entry| {
                let entry = entry.unwrap();
                (
                    entry.file_name().to_string_lossy().into_owned(),
                    std::fs::read(entry.path()).unwrap(),
                )
            })
            .collect();
        found.sort();
        found
    }

    #[test]
    fn a_plan_leaves_a_wal_an_unclean_shutdown_left_as_it_was() {
        let crashed = tempfile::tempdir().unwrap();
        let live = tempfile::tempdir().unwrap();
        // The writer is still open, so its committed frames are in the WAL alone: a copy of the
        // files now is what an unclean shutdown leaves.
        let _writer = store(live.path(), STORE_TRAITS_VERSION + 1);
        let wal = format!("{}-wal", crate::DATABASE_FILE);
        std::fs::create_dir_all(crashed.path().join(crate::STORE_DIR)).unwrap();
        for name in [crate::DATABASE_FILE, wal.as_str()] {
            std::fs::copy(
                live.path().join(crate::STORE_DIR).join(name),
                crashed.path().join(crate::STORE_DIR).join(name),
            )
            .unwrap();
        }
        let before = files(crashed.path());
        let refused = plan(crashed.path(), &noop, BUSY);
        assert!(
            matches!(
                refused,
                Err(CollapseError::Refused(Refusal::UnknownVersion(_)))
            ),
            "{refused:?}"
        );
        // The `-shm` is SQLite's index of the `-wal`, which the plan's connection may leave (see
        // `open_to_read`); the database and the `-wal` are what must not change.
        let after: Vec<_> = files(crashed.path())
            .into_iter()
            .filter(|(name, _)| !name.ends_with("-shm"))
            .collect();
        let before: Vec<_> = before
            .into_iter()
            .filter(|(name, _)| !name.ends_with("-shm"))
            .collect();
        assert_eq!(after, before, "the database and its WAL are as they were");
    }

    #[test]
    fn the_host_gate_refuses_newer_traits_as_unsupported() {
        let dir = tempfile::tempdir().unwrap();
        drop(store(dir.path(), STORE_TRAITS_VERSION + 1));
        assert!(matches!(
            check_collapsed(dir.path(), BUSY),
            Err(StoreError::VersionUnsupported { found, supported })
                if found == STORE_TRAITS_VERSION + 1 && supported == STORE_TRAITS_VERSION
        ));
        let current = tempfile::tempdir().unwrap();
        drop(store(current.path(), STORE_TRAITS_VERSION));
        assert!(check_collapsed(current.path(), BUSY).is_ok());
    }

    #[test]
    fn a_memory_schema_without_pending_tables_is_planned() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(crate::STORE_DIR)).unwrap();
        let conn = Connection::open(memory_file(dir.path())).unwrap();
        conn.execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO meta (key, value) VALUES ('store_traits_version', '4');
             CREATE TABLE versions (id TEXT, record_version INTEGER, envelope TEXT);",
        )
        .unwrap();
        drop(conn);
        let planned = plan(dir.path(), &noop, BUSY).expect("no pending tables, nothing pending");
        assert!(!planned.is_empty(), "the traits version moves");
    }
}
