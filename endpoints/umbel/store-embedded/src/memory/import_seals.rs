//! An archive import's seal check (#4735): before either database commits, every staged live
//! memory record whose key the import holds opens under it, as PostgreSQL's importer requires as
//! it binds each key. A record whose body or a version does not open refuses the whole import with
//! `SealInvalid`.
//!
//! It runs once the items have streamed and before the archive-wide checks, the point where
//! PostgreSQL has authenticated every record it can bind, so one archive with several faults is
//! refused with the same kind of error on both. A record it skips is still refused later when it
//! must be: one with no descriptor by the coverage check, one with no key by the key-material
//! check (D251), and one staged with AD v2 mirror metadata by the wrapped-key check.
//!
//! It opens only the sealed parts, under the D82 seal, and reads their plaintext by the rules
//! shared with PostgreSQL in `umbel_store::memory::format` (D245). The clear columns are left to
//! the checks that already cover them, so this check refuses nothing PostgreSQL accepts for a
//! reason other than a seal. A record whose key is a destroyed marker is erased and has nothing
//! left to open, so it is skipped, as a read skips it.
//!
//! An archive repeats a record's body on each of its versions, and the importer stores the first.
//! A later copy with other bytes is staged by [`stage_body_copy`] and must open as well (#5424). It
//! is not refused for differing: a cross-backend restore or a move reseals each version on its own.

use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, params};
use umbel_store::memory::format::{decode_body_plain, merge_version_envelope};
use umbel_store::{Envelope, StoreError};

use super::keys::{self, ExportedKeyEntry, KeyEntry, KeyFile, KeyfileExport};
use super::seal::{Part, RecordKey, Seal};
use crate::error::Fail;

/// Where an import's record keys come from: the supplied bundle, or the target's `memory.keys`.
pub(crate) enum ImportKeys<'a> {
    /// A key file read in process (`store-restore --keys`, a cross-backend restore).
    Bundle(&'a KeyfileExport),
    /// The `memory.keys` file beside the target, already checked to be the archive's own.
    File {
        path: &'a Path,
        store_id: &'a str,
        timeout: Duration,
    },
    /// Neither, or a key file that is not the archive's: nothing is opened here, and the key
    /// checks that follow refuse any live record.
    Missing,
}

/// Create the staging table for differing body copies if this connection has none. It is a
/// temporary table, so it ends with the import's connection and never reaches the database file;
/// it holds only sealed bytes.
fn ensure_body_copies(conn: &Connection) -> Result<(), Fail> {
    conn.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS import_body_copies (
             id TEXT NOT NULL,
             record_version INTEGER NOT NULL,
             sealed BLOB NOT NULL,
             PRIMARY KEY (id, record_version)
         )",
    )?;
    Ok(())
}

/// Keep `body`, record `id`'s body as its later `version` repeats it, for
/// [`check_imported_seals`] to open, unless it is the stored copy byte for byte.
pub(crate) fn stage_body_copy(
    conn: &Connection,
    id: &str,
    version: u32,
    body: &[u8],
) -> Result<(), Fail> {
    let stored: bool = conn
        .prepare_cached("SELECT sealed = ?2 FROM records WHERE id = ?1")?
        .query_row(params![id, body], |r| r.get(0))?;
    if !stored {
        ensure_body_copies(conn)?;
        conn.execute(
            "INSERT INTO temp.import_body_copies (id, record_version, sealed) VALUES (?1, ?2, ?3)",
            params![id, version, body],
        )?;
    }
    Ok(())
}

/// Open each live record staged on `conn` (the import's open `memory.sqlite3` transaction) for
/// `space` that `described` accepts (its archive descriptor names a key file) and whose key `keys`
/// holds live.
///
/// # Errors
/// [`StoreError::SealInvalid`] for a record whose body, a later copy of it or a version does not
/// open, or opens to plaintext the shared rules refuse; and the key file's own errors.
pub(crate) fn check_imported_seals(
    conn: &Connection,
    space: &str,
    keys: &ImportKeys<'_>,
    described: &dyn Fn(&str) -> bool,
) -> Result<(), Fail> {
    let any: bool = conn.query_row("SELECT EXISTS (SELECT 1 FROM records)", [], |r| r.get(0))?;
    if !any {
        return Ok(());
    }
    let file_keys = match keys {
        ImportKeys::Missing => return Ok(()),
        ImportKeys::Bundle(_) => None,
        ImportKeys::File {
            path,
            store_id,
            timeout,
        } => Some(KeyFile::new(path.to_path_buf(), *timeout).with(store_id, |kc| keys::all(kc))?),
    };
    let mut records = conn.prepare(
        "SELECT r.id, r.owner, r.sealed FROM records r \
         WHERE NOT EXISTS (SELECT 1 FROM pending_wrapped_records w WHERE w.id = r.id) \
         ORDER BY r.rowid",
    )?;
    ensure_body_copies(conn)?;
    let mut copies = conn.prepare_cached(
        "SELECT sealed FROM temp.import_body_copies WHERE id = ?1 ORDER BY record_version",
    )?;
    let mut versions = conn.prepare_cached(
        "SELECT record_version, envelope, sealed FROM versions WHERE id = ?1 \
         ORDER BY record_version",
    )?;
    let mut rows = records.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if !described(&id) {
            continue;
        }
        let bundled;
        let key: &RecordKey = match (keys, &file_keys) {
            (ImportKeys::Bundle(bundle), _) => match bundle.entries.get(&id) {
                Some(ExportedKeyEntry::Live(raw)) => {
                    bundled = raw.to_record_key();
                    &bundled
                }
                _ => continue,
            },
            (_, Some(file)) => match file.entry(&id) {
                Some(KeyEntry::Live(key)) => key,
                _ => continue,
            },
            (_, None) => continue,
        };
        let owner: String = row.get(1)?;
        let body: Vec<u8> = row.get(2)?;
        open_record(&mut copies, &mut versions, space, &id, &owner, &body, key)?;
    }
    Ok(())
}

/// Open record `id`'s sealed body, each staged copy of it and each version's sealed part under
/// `key`, and read their plaintext as a read does.
fn open_record(
    copies: &mut rusqlite::CachedStatement<'_>,
    versions: &mut rusqlite::CachedStatement<'_>,
    space: &str,
    id: &str,
    owner: &str,
    body: &[u8],
    key: &RecordKey,
) -> Result<(), Fail> {
    let seal = |part| Seal {
        space,
        id,
        owner,
        part,
    };
    decode_body_plain(id, &seal(Part::Body).open(key, body)?)?;
    let mut rows = copies.query([id])?;
    while let Some(row) = rows.next()? {
        let copy: Vec<u8> = row.get(0)?;
        decode_body_plain(id, &seal(Part::Body).open(key, &copy)?)?;
    }
    let mut rows = versions.query([id])?;
    while let Some(row) = rows.next()? {
        let number: u32 = row.get(0)?;
        if let Some(blob) = row.get::<_, Option<Vec<u8>>>(2)? {
            let plain = seal(Part::Version(number)).open(key, &blob)?;
            // The importer stored the clear envelope only once the shared rules had read it.
            let clear: Envelope = serde_json::from_str(&row.get::<_, String>(1)?)
                .map_err(|_| StoreError::invalid(format!("archived memory `{id}` envelope")))?;
            merge_version_envelope(id, &clear, Some(&plain))?;
        }
    }
    Ok(())
}
