//! The embedded memory store (phase 3 section 5.3): `state/spaces/<space>/store/memory.sqlite3`,
//! beside `store.sqlite3` and a separate database, so memory writes do not move the document head,
//! do not share a write lock with indexing, and can be erased and checkpointed on their own.
//!
//! WAL, `synchronous=FULL`, `secure_delete=ON`, the lock timeout and, on macOS, full fsync, set
//! on every connection; the file is created with mode `0600`; the lexical lane is an ordinary
//! FTS5 table with `secure-delete` set. Only a write creates the file: every read of a store not
//! yet provisioned answers `NotProvisioned` and creates nothing.
//!
//! **Sealing (section 5.4, D82, D83).** A record's subject, text, tags, content hash and the
//! envelope's text-bearing fields are sealed in [`seal`] with XChaCha20-Poly1305 under the
//! record's own key, which lives in the key file `memory.keys` beside the database ([`keys`]).
//! A forget destroys the key first and durably, leaving a marker, then removes the rows; an
//! unsettled marker is rolled forward by the next writer, never by a read. `backup` writes a
//! stripped copy through `ATTACH` with no key file and no index, and opening a restored copy
//! rebuilds its index, dropping rows whose key was destroyed. On macOS the files are kept out of
//! Time Machine unless the deployer turns it off (D87).

mod backup;
mod blind;
mod change;
pub(crate) mod erase;
pub(crate) mod exclusion;
mod filters;
pub(crate) mod import_seals;
mod inspect;
pub(crate) mod keys;
mod outbox;
pub(crate) mod points;
pub(crate) mod pool;
mod read;
mod rows;
pub(crate) mod schema;
pub(crate) mod seal;
mod write;

use std::path::{Path, PathBuf};
use std::time::Duration;

use umbel_store::memory::{
    BackupReceipt, Confirm, ForgetReceipt, Invalidate, KeyStatus, LeftOut, MemoryChange,
    MemoryCounts, MemoryList, MemoryPage, MemoryReceipt, MemoryUsage, MemoryVersionMeta,
    RecallPage, RecallQuery, ReindexReceipt, Sweep, SweepReceipt,
};
use umbel_store::{
    AsOf, MemoryBatch, MemoryClass, MemoryRecord, MemoryStore, Millis, PushFilter, ReadFlags,
    ReaderFilter, Rev, ScopeQuery, StoreError,
};

use crate::StoreOptions;

pub use exclusion::is_excluded as is_excluded_from_machine_backup;
pub use inspect::{MemoryCheck, MemoryMaintenance};
pub use keys::{
    DestroyedKeyKind, ExportedKeyEntry, KEYS_FILE, KeyfileExport, MemoryKeysInfo,
    read_keyfile_entries, read_keyfile_entries_with_limit,
};
pub use schema::MEMORY_SCHEMA_VERSION;
pub use seal::{RawRecordKey, open_memory_v1, seal_memory_v1};

/// The memory database's file name under a space's `store/` directory.
pub const MEMORY_FILE: &str = "memory.sqlite3";

/// What `PRAGMA`s and files say about the memory database, read on a new connection made as
/// every connection of the store is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryInfo {
    /// `PRAGMA user_version`, the memory schema version.
    pub schema_version: u32,
    /// `PRAGMA journal_mode`; `wal`.
    pub journal_mode: String,
    /// Whether `synchronous` is `FULL`.
    pub synchronous_full: bool,
    /// Whether `secure_delete` is on.
    pub secure_delete: bool,
    /// Whether `fullfsync` is on (macOS only).
    pub full_fsync: bool,
    /// The connection's busy timeout, in milliseconds.
    pub busy_timeout_ms: u64,
    /// Whether FTS5's `secure-delete` is set on `records_fts`.
    pub fts_secure_delete: bool,
    /// The store's id, 128 random bits in hex.
    pub store_id: String,
    /// The database file's size in bytes.
    pub database_bytes: u64,
    /// The write-ahead log's size in bytes.
    pub wal_bytes: u64,
}

/// One space's memory store: implements [`MemoryStore`].
pub struct SqliteMemoryStore {
    space: String,
    pool: pool::MemoryPool,
    /// The most readable matches a recall ranks: [`MAX_RECALL_MATCHES`], lowered only by the
    /// `testkit` seam [`SqliteMemoryStore::with_recall_ceiling`].
    recall_ceiling: u64,
}

impl SqliteMemoryStore {
    /// The memory store of `space` under `space_dir` (`state/spaces/<space>`), at
    /// `store/memory.sqlite3`. Opens nothing and creates nothing: the first write provisions.
    /// Crosses `move_gate` (`GatePurpose::Open`) side-effect-free.
    ///
    /// # Errors
    /// `Invalid`, `Retired`, `Busy`, `Unavailable`, `Corrupt`, or `Io`.
    pub fn open(space_dir: &Path, space: &str, options: StoreOptions) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        crate::archive::cleanup_interrupted_import(space_dir, space, options, None, None)?;
        let path = space_dir.join(crate::STORE_DIR).join(MEMORY_FILE);
        Ok(Self {
            space: space.to_owned(),
            pool: pool::MemoryPool::new(
                space_dir.to_path_buf(),
                path,
                space,
                Duration::from_millis(options.lock_timeout_ms),
                None,
                None,
                crate::move_gate::GatePurpose::Open,
                false,
            )?,
            recall_ceiling: umbel_store::memory::MAX_RECALL_MATCHES,
        })
    }

    /// Explicit administrative open that authenticates pre-switch move targets (`copying`,
    /// `verified`, `aborted`) through `move_gate` (`GatePurpose::AdminOpen`).
    ///
    /// # Errors
    /// As [`Self::open`].
    pub fn open_for_move_admin(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<crate::ConnectionLimit>,
        verifier: Option<crate::MoveRecordVerifier>,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        let path = space_dir.join(crate::STORE_DIR).join(MEMORY_FILE);
        Ok(Self {
            space: space.to_owned(),
            pool: pool::MemoryPool::new(
                space_dir.to_path_buf(),
                path,
                space,
                Duration::from_millis(options.lock_timeout_ms),
                limit,
                verifier,
                crate::move_gate::GatePurpose::AdminOpen,
                false,
            )?,
            recall_ceiling: umbel_store::memory::MAX_RECALL_MATCHES,
        })
    }

    /// Open while the caller already holds `move.lock` shared and any `ConnectionLimit` turn.
    pub(crate) fn open_locked(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<crate::ConnectionLimit>,
        verifier: Option<crate::MoveRecordVerifier>,
        purpose: crate::move_gate::GatePurpose<'_>,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        let path = space_dir.join(crate::STORE_DIR).join(MEMORY_FILE);
        Ok(Self {
            space: space.to_owned(),
            pool: pool::MemoryPool::new(
                space_dir.to_path_buf(),
                path,
                space,
                Duration::from_millis(options.lock_timeout_ms),
                limit,
                verifier,
                purpose,
                true,
            )?,
            recall_ceiling: umbel_store::memory::MAX_RECALL_MATCHES,
        })
    }

    /// Clear cached pooled connections and open flags after an out-of-band `StoreAdmin::import`.
    pub(crate) fn reset_cached_locked(&self) -> Result<(), StoreError> {
        self.pool.reset_cached_locked()
    }

    /// Lower the recall ceiling, for tests that show `MEMORY_QUERY_TOO_BROAD` without writing
    /// fifty thousand records. A build without the `testkit` feature has no such seam.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_recall_ceiling(mut self, ceiling: u64) -> Self {
        self.recall_ceiling = ceiling.min(umbel_store::memory::MAX_RECALL_MATCHES);
        self
    }

    /// Keep memory's files out of machine backups (Time Machine) or not:
    /// `store.exclude_memory_from_machine_backup`, `true` by default. With `true` the handle's
    /// first read and first write each set the exclusion on `memory.sqlite3`, its WAL and
    /// shared-memory files and `memory.keys` where it is missing; with `false` they remove it.
    /// Calling this again, on a handle that has read or written already, makes its next read and
    /// next write apply the new value. Only macOS has the mark; elsewhere this changes nothing.
    #[must_use]
    pub fn with_machine_backup_exclusion(mut self, exclude: bool) -> Self {
        self.pool.set_exclude(exclude);
        self
    }

    pub(crate) fn exclude_machine_backup(&self) -> bool {
        self.pool.exclude()
    }

    /// This store, its key file included, with its connections under `limit`, the cap shared by
    /// the stores of one host (`store.max_connections`): past it a call waits up to the lock
    /// timeout, then answers `Busy`.
    #[must_use]
    pub fn with_connection_limit(mut self, limit: crate::ConnectionLimit) -> Self {
        self.pool.set_limit(limit);
        self
    }

    /// Attach a cryptographic move-record verifier enforced on ordinary memory reads and writes
    /// (`#265`, `#266`).
    #[must_use]
    pub fn with_move_record_verifier(mut self, verifier: crate::MoveRecordVerifier) -> Self {
        self.pool.set_move_record_verifier(verifier);
        self
    }

    /// The key file, which exists once the store is provisioned.
    #[must_use]
    pub fn keys_path(&self) -> PathBuf {
        self.pool.key_file().path().to_owned()
    }

    /// The files a writer's open marks for the machine-backup exclusion: the database, its WAL
    /// and shared-memory files, and the key file.
    #[must_use]
    pub fn files(&self) -> Vec<PathBuf> {
        self.pool.files().to_vec()
    }

    /// The key file's settings, read back on a **new** connection.
    ///
    /// It crosses the same incarnation check as every memory read (`#3936`): under the space's
    /// shared `move.lock`, `move_gate` checks the database against this handle's bound
    /// incarnation, and the key file must belong to that database.
    ///
    /// # Errors
    /// `KeysMissing` when neither the key file nor the database exists; `KeysMismatch` when it is
    /// not a key file, belongs to another store, or has no database; whatever a memory read's
    /// gate answers (`Retired`, `Corrupt`, `Busy`, …).
    pub fn keys_info(&self) -> Result<MemoryKeysInfo, StoreError> {
        umbel_store::blocking::check()?;
        let read = self.pool.read(|_| {
            let info = self.pool.key_file().info()?;
            let store_id = self.pool.store_id().ok_or(StoreError::NotProvisioned)?;
            if info.store_id != store_id {
                return Err(StoreError::KeysMismatch.into());
            }
            Ok(info)
        });
        match read {
            Err(StoreError::NotProvisioned) if !self.pool.key_file().exists() => {
                Err(StoreError::KeysMissing)
            }
            other => other,
        }
    }

    /// The space this store serves.
    #[must_use]
    pub fn space(&self) -> &str {
        &self.space
    }

    /// The database file, which exists once the store is provisioned.
    #[must_use]
    pub fn database_path(&self) -> PathBuf {
        self.pool.path().to_owned()
    }

    /// The database's settings, read back on a **new** connection (the pragmas reset per
    /// connection, so each is set on every one), and its sizes.
    ///
    /// # Errors
    /// `NotProvisioned` before the first write; `Busy` or `Io` if it cannot be queried.
    pub fn info(&self) -> Result<MemoryInfo, StoreError> {
        umbel_store::blocking::check()?;
        // Canonical lock order: run the gated read first (`move.lock -> ConnectionLimit -> SQLite`)
        // so an unprovisioned store answers as every read does, then hold `ConnectionLimit` while
        // inspecting a fresh connection's pragmas.
        self.pool.read(|_| Ok(()))?;
        let _turn = self.pool.turn()?;
        let conn = self.pool.fresh_connection()?;
        let path = self.database_path();
        let size = |p: &Path| std::fs::metadata(p).map_or(0, |m| m.len());
        let wal = PathBuf::from(format!("{}-wal", path.display()));
        let read = || -> Result<MemoryInfo, crate::error::Fail> {
            let int = |pragma: &str| -> Result<i64, crate::error::Fail> {
                Ok(conn.query_row(&format!("PRAGMA {pragma}"), [], |r| r.get::<_, i64>(0))?)
            };
            let fts: Option<i64> = rusqlite::OptionalExtension::optional(conn.query_row(
                "SELECT v FROM records_fts_config WHERE k = 'secure-delete'",
                [],
                |r| r.get(0),
            ))?;
            Ok(MemoryInfo {
                schema_version: u32::try_from(int("user_version")?).unwrap_or(0),
                journal_mode: conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?,
                synchronous_full: int("synchronous")? == 2,
                secure_delete: int("secure_delete")? == 1,
                full_fsync: int("fullfsync")? == 1,
                busy_timeout_ms: u64::try_from(int("busy_timeout")?).unwrap_or(0),
                fts_secure_delete: fts == Some(1),
                store_id: conn.query_row(
                    "SELECT value FROM meta WHERE key = 'store_id'",
                    [],
                    |r| r.get(0),
                )?,
                database_bytes: size(&path),
                wal_bytes: size(&wal),
            })
        };
        read().map_err(StoreError::from)
    }
}

impl MemoryStore for SqliteMemoryStore {
    fn write(&self, batch: MemoryBatch) -> Result<MemoryReceipt, StoreError> {
        self.do_write(batch)
    }

    fn invalidate(
        &self,
        req: Invalidate,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        self.do_invalidate(req, reader)
    }

    fn confirm(
        &self,
        req: Confirm,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        self.do_confirm(req, reader)
    }

    fn get(
        &self,
        id: &str,
        as_of: AsOf,
        flags: ReadFlags,
        reader: &ReaderFilter,
    ) -> Result<Option<MemoryRecord>, StoreError> {
        self.read_get(id, as_of, flags, reader)
    }

    fn history(&self, id: &str, reader: &ReaderFilter) -> Result<Vec<MemoryRecord>, StoreError> {
        self.read_history(id, reader)
    }

    fn list(&self, query: &MemoryList, reader: &ReaderFilter) -> Result<MemoryPage, StoreError> {
        self.read_list(query, reader)
    }

    fn recall(&self, query: &RecallQuery, reader: &ReaderFilter) -> Result<RecallPage, StoreError> {
        self.read_recall(query, reader)
    }

    fn left_out(
        &self,
        scope: &ScopeQuery,
        classes: &[MemoryClass],
        push: &PushFilter,
        as_of: AsOf,
        now: Millis,
        reader: &ReaderFilter,
    ) -> Result<LeftOut, StoreError> {
        self.read_left_out(scope, classes, push, as_of, now, reader)
    }

    fn forget(&self, req: umbel_store::memory::Forget) -> Result<ForgetReceipt, StoreError> {
        self.do_forget(req)
    }

    fn sweep(&self, req: Sweep) -> Result<SweepReceipt, StoreError> {
        self.do_sweep(req)
    }

    fn reindex(&self, remove_orphans: bool) -> Result<ReindexReceipt, StoreError> {
        self.do_reindex(remove_orphans)
    }

    /// The stripped copy of section 5.4 in `<dest>/memory.sqlite3`: sealed blobs, no index, no
    /// `record_derived` and never the key file. `dest/memory.sqlite3` must not exist yet.
    fn backup(&self, dest: &Path) -> Result<BackupReceipt, StoreError> {
        self.do_backup(dest)
    }

    fn key_status(&self) -> Result<KeyStatus, StoreError> {
        self.do_key_status()
    }

    fn changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        trace: Option<&str>,
    ) -> Result<Vec<MemoryChange>, StoreError> {
        self.read_changes(after, limit, reader, trace)
    }

    fn head(&self) -> Result<Rev, StoreError> {
        self.read_head()
    }

    fn usage(
        &self,
        owner: &str,
        agent: Option<&str>,
        since: Millis,
    ) -> Result<MemoryUsage, StoreError> {
        self.read_usage(owner, agent, since)
    }

    fn counts(
        &self,
        now: Millis,
        expiring_within_ms: Millis,
        reader: &ReaderFilter,
    ) -> Result<MemoryCounts, StoreError> {
        self.read_counts(now, expiring_within_ms, reader)
    }

    fn checkpoint(&self) -> Result<(), StoreError> {
        self.do_checkpoint()
    }

    fn erase_targets(
        &self,
        owners: &[String],
        ids: Option<&[String]>,
    ) -> Result<Vec<umbel_store::memory::EraseTarget>, StoreError> {
        self.do_erase_targets(owners, ids)
    }

    fn erase(
        &self,
        req: umbel_store::memory::Erase,
    ) -> Result<umbel_store::memory::EraseOutcome, StoreError> {
        self.do_erase(req)
    }

    fn erase_request_create(
        &self,
        req: umbel_store::memory::EraseRequest,
        now: Millis,
    ) -> Result<(), StoreError> {
        self.do_erase_request_create(req, now)
    }

    fn erase_request(
        &self,
        id: &str,
        now: Millis,
    ) -> Result<Option<umbel_store::memory::EraseRequest>, StoreError> {
        self.do_erase_request(id, now)
    }

    fn erase_request_void(&self, id: &str) -> Result<bool, StoreError> {
        self.do_erase_request_void(id)
    }

    fn erase_dry_run_record(
        &self,
        run: umbel_store::memory::EraseDryRun,
    ) -> Result<(), StoreError> {
        self.do_erase_dry_run_record(run)
    }

    fn erase_dry_run(
        &self,
        eraser: &str,
        target: &str,
        plan: &str,
        now: Millis,
        take: bool,
    ) -> Result<bool, StoreError> {
        self.do_erase_dry_run(eraser, target, plan, now, take)
    }

    fn erasures_after(
        &self,
        instance: &str,
        limit: u32,
    ) -> Result<Vec<umbel_store::ErasureNotice>, StoreError> {
        self.do_erasures_after(instance, limit)
    }

    fn erasure_swept(&self, instance: &str, seq: i64) -> Result<(), StoreError> {
        self.do_erasure_swept(instance, seq)
    }
}
