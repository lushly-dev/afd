//! Staging and validation for unresolved PostgreSQL epoch-wrapped memory descriptors and AD v2
//! mirrors in embedded `memory.sqlite3` schema v3 (#3701).
//!
//! When a PostgreSQL archive is restored into an embedded space while a wrapping epoch is missing,
//! the unresolved records stay unreadable in the embedded store until the space is later backed up
//! and restored back into PostgreSQL with the missing epoch present. Staging their original
//! `Wrapped` descriptor, `aad_version`, `recordMirror`, and `versionMirror` in companion tables
//! lets `export` re-emit them verbatim without corrupting AD v2 ciphertext as AD v1.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, params};
use umbel_store::StoreError;
use umbel_store::archive::base64url_decode;

use crate::error::{Fail, to_i64};
use crate::memory::keys::{self, ExportedKeyEntry, KeyfileExport};

/// Expected PostgreSQL wrapped `DataKey` framing (`store-postgres/src/archive_keys.rs`):
/// 1-byte version (`0x01`) + 24-byte XChaCha20 nonce + 32-byte key + 16-byte Poly1305 tag.
const PG_WRAPPED_KEY_VERSION: u8 = 0x01;
const PG_WRAPPED_KEY_LEN: usize = 1 + 24 + 32 + 16;

struct StagedRecordMeta {
    aad: u32,
    record_mirror: Option<Vec<u8>>,
}

/// Cross-item staging state accumulated during one embedded archive import and flushed into
/// `unresolved_pg_records` and `unresolved_pg_versions` inside the same `PendingMemTx`.
#[derive(Default)]
pub(super) struct UnresolvedPgStage {
    wrapped_keys: HashMap<String, (i64, Vec<u8>)>,
    keyfile_ids: HashSet<String>,
    records: HashMap<String, StagedRecordMeta>,
    version_mirrors: Vec<(String, u32, Vec<u8>)>,
}

impl UnresolvedPgStage {
    /// Validate `aad`, `sealed["recordMirror"]`, and `sealed["versionMirror"]` on one live
    /// archived memory version and buffer any AD v2 mirrors for staging.
    pub(super) fn note_memory_live(
        &mut self,
        id: &str,
        version: u32,
        aad: u32,
        sealed: &BTreeMap<String, String>,
    ) -> Result<(), Fail> {
        if aad != 1 && aad != 2 {
            return Err(StoreError::invalid(format!(
                "memory record `{id}` declares unsupported aad version {aad}"
            ))
            .into());
        }
        let record_mirror = sealed
            .get("recordMirror")
            .map(|b64| base64url_decode(b64))
            .transpose()?;
        let version_mirror = sealed
            .get("versionMirror")
            .map(|b64| base64url_decode(b64))
            .transpose()?;

        if aad == 2 {
            if record_mirror.as_ref().is_none_or(Vec::is_empty) {
                return Err(StoreError::invalid(format!(
                    "AD v2 memory record `{id}` is missing sealed.recordMirror"
                ))
                .into());
            }
            let Some(vm) = version_mirror.filter(|v| !v.is_empty()) else {
                return Err(StoreError::invalid(format!(
                    "AD v2 memory record `{id}` version {version} is missing sealed.versionMirror"
                ))
                .into());
            };
            self.version_mirrors.push((id.to_owned(), version, vm));
        } else if record_mirror.is_some() || version_mirror.is_some() {
            return Err(StoreError::invalid(format!(
                "AD v1 memory record `{id}` must not carry sealed.recordMirror or sealed.versionMirror"
            ))
            .into());
        }

        if let Some(prev) = self.records.get(id) {
            if prev.aad != aad {
                return Err(StoreError::invalid(format!(
                    "memory record `{id}` versions disagree on aad ({} vs {aad})",
                    prev.aad
                ))
                .into());
            }
            if prev.record_mirror != record_mirror {
                return Err(StoreError::invalid(format!(
                    "memory record `{id}` versions disagree on sealed.recordMirror"
                ))
                .into());
            }
        } else {
            self.records
                .insert(id.to_owned(), StagedRecordMeta { aad, record_mirror });
        }
        Ok(())
    }

    /// Record a `Keyfile` descriptor from `memory-keys.jsonl`.
    pub(super) fn note_keyfile_key(&mut self, id: &str) -> Result<(), Fail> {
        if self.wrapped_keys.contains_key(id) {
            return Err(StoreError::invalid(format!(
                "memory record `{id}` carries both keyfile and wrapped descriptors"
            ))
            .into());
        }
        self.keyfile_ids.insert(id.to_owned());
        Ok(())
    }

    /// Validate and stage an unresolved `Wrapped` descriptor from `memory-keys.jsonl`.
    pub(super) fn note_wrapped_key(
        &mut self,
        id: &str,
        epoch: u64,
        wrapped_b64: &str,
    ) -> Result<(), Fail> {
        if self.keyfile_ids.contains(id) {
            return Err(StoreError::invalid(format!(
                "memory record `{id}` carries both keyfile and wrapped descriptors"
            ))
            .into());
        }
        let epoch_i = to_i64(epoch)?;
        let wrapped = base64url_decode(wrapped_b64)?;
        if wrapped.len() != PG_WRAPPED_KEY_LEN || wrapped[0] != PG_WRAPPED_KEY_VERSION {
            return Err(StoreError::invalid(format!(
                "wrapped memory key for `{id}` has invalid framing (expected {PG_WRAPPED_KEY_LEN} bytes starting with version {PG_WRAPPED_KEY_VERSION:#04x})"
            ))
            .into());
        }
        if self
            .wrapped_keys
            .insert(id.to_owned(), (epoch_i, wrapped))
            .is_some()
        {
            return Err(StoreError::invalid(format!(
                "memory record `{id}` repeats a wrapped key descriptor"
            ))
            .into());
        }
        Ok(())
    }

    /// Verify cross-item invariants when no `memory.sqlite3` transaction was opened (e.g., an
    /// archive containing an orphan `MemoryKey::Wrapped` with zero `Memory` items).
    pub(super) fn check_empty(&self) -> Result<(), Fail> {
        if let Some(id) = self.wrapped_keys.keys().next() {
            return Err(StoreError::invalid(format!(
                "wrapped memory key `{id}` has no matching live memory record"
            ))
            .into());
        }
        Ok(())
    }

    /// Cross-check staged `Wrapped` descriptors against live memory records and any supplied or
    /// adopted `memory.keys`, then write rows into `unresolved_pg_records` and
    /// `unresolved_pg_versions` inside `conn`'s active transaction.
    pub(super) fn finish_and_stage(
        &self,
        conn: &Connection,
        live_memory: &HashSet<String>,
        provided_keys: Option<&KeyfileExport>,
        keys_path: &Path,
        archive_store_id: Option<&str>,
        timeout: Duration,
    ) -> Result<(), Fail> {
        for id in self.wrapped_keys.keys() {
            if !live_memory.contains(id) {
                return Err(StoreError::invalid(format!(
                    "wrapped memory key `{id}` has no matching live memory record"
                ))
                .into());
            }
        }
        for (id, meta) in &self.records {
            if meta.aad == 2 && !self.wrapped_keys.contains_key(id) {
                return Err(StoreError::invalid(format!(
                    "AD v2 memory record `{id}` requires a wrapped key descriptor in embedded storage"
                ))
                .into());
            }
        }
        if self.wrapped_keys.is_empty() {
            return Ok(());
        }
        // Refuse any live embedded keyfile entry colliding with a staged PostgreSQL `Wrapped`
        // record (a genuine `PG -> Embedded` restore only writes live keys for unwrapped records;
        // D83 `Destroyed` markers are permitted so `erase::rebuild` honors post-backup forgets).
        if let Some(bundle) = provided_keys {
            for id in self.wrapped_keys.keys() {
                if matches!(bundle.entries.get(id), Some(ExportedKeyEntry::Live(_))) {
                    return Err(StoreError::invalid(format!(
                        "supplied memory.keys holds a live key for epoch-wrapped memory record `{id}`"
                    ))
                    .into());
                }
            }
        } else if keys_path.is_file() {
            let adopted = keys::read_keyfile_entries(keys_path, archive_store_id, timeout)?;
            for id in self.wrapped_keys.keys() {
                if matches!(adopted.entries.get(id), Some(ExportedKeyEntry::Live(_))) {
                    return Err(StoreError::invalid(format!(
                        "existing memory.keys holds a live key for epoch-wrapped memory record `{id}`"
                    ))
                    .into());
                }
            }
        }
        for (id, (epoch, wrapped_key)) in &self.wrapped_keys {
            let meta = self.records.get(id).ok_or_else(|| {
                StoreError::invalid(format!(
                    "wrapped memory key `{id}` has no matching live memory record"
                ))
            })?;
            conn.execute(
                "INSERT INTO unresolved_pg_records
                     (id, epoch, wrapped_key, aad_version, record_mirror)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, epoch, wrapped_key, meta.aad, meta.record_mirror],
            )?;
        }
        for (id, version, version_mirror) in &self.version_mirrors {
            conn.execute(
                "INSERT INTO unresolved_pg_versions (id, record_version, version_mirror)
                 VALUES (?1, ?2, ?3)",
                params![id, version, version_mirror],
            )?;
        }
        Ok(())
    }
}
