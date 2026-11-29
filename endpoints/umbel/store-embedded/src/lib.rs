//! Umbel's embedded reference store backend (phase 2 specification, section 3.2): SQLite in WAL
//! mode, bundled, for documents, plugin records, the change log and the structural graph. Several
//! processes may open one space's store at once; writers take turns under `BEGIN IMMEDIATE` and
//! wait at most `store.lock_timeout_ms`. From schema version 2 the same database holds the record
//! lane (the records host specification, section 5): a declared kind's terms, keys and lane rows. The lexical lane is [`TantivyIndex`], tantivy under
//! `index/v2/` with LZ4 and English stems; the readable graph's petgraph form is cached per
//! process. Memory (phase 3) is [`SqliteMemoryStore`], its own database beside the store's.

mod admin;
mod archive;
mod backend;
mod connection;
mod documents;
mod error;
mod graph;
mod index;
mod inspect;
mod lane;
mod limit;
mod memory;
mod migration_copy;
mod move_state;
mod readable_graph;
mod schema;
mod sql;
pub mod state;

use std::path::{Path, PathBuf};

use umbel_store::StoreError;

pub use admin::EmbeddedSpaceAdmin;
pub use backend::{EmbeddedBackend, EmbeddedSpace};
pub use connection::StoreOptions;
pub use index::{INDEX_SCHEMA_DIR, IndexCheck, IndexInfo, TantivyIndex};
pub use inspect::StoreCounts;
#[cfg(feature = "testkit")]
pub use lane::{MatchTimings, RebuildTimings};
pub use limit::ConnectionLimit;
#[cfg(feature = "testkit")]
pub use limit::Hold;
pub use memory::{
    KEYS_FILE, MEMORY_FILE, MEMORY_SCHEMA_VERSION, MemoryCheck, MemoryInfo, MemoryKeysInfo,
    MemoryMaintenance, SqliteMemoryStore, is_excluded_from_machine_backup,
};
pub use migration_copy::{
    PRE_MIGRATION_SUFFIX, copy_before_migration, copy_database, pre_migration_path,
};
pub use readable_graph::{EdgeData, GRAPH_CACHE_ENTRIES, ReadableGraph};
pub use schema::SCHEMA_VERSION;

/// The file and directory names under a space's state directory (section 3.2).
const STORE_DIR: &str = "store";
const DATABASE_FILE: &str = "store.sqlite3";

/// What `PRAGMA`s and files say about an open store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreInfo {
    /// `PRAGMA user_version`, the schema version.
    pub schema_version: u32,
    /// `PRAGMA journal_mode`; `wal` for this backend.
    pub journal_mode: String,
    /// Whether `synchronous` is `FULL` on a pooled connection.
    pub synchronous_full: bool,
    /// Whether foreign keys are enforced on a pooled connection.
    pub foreign_keys: bool,
    /// Whether `secure_delete` is on for a pooled connection (phase 4 section 9.1).
    pub secure_delete: bool,
    /// The connection's busy timeout, in milliseconds.
    pub busy_timeout_ms: u64,
    /// `PRAGMA wal_autocheckpoint`, in pages; SQLite's default is 1000.
    pub wal_autocheckpoint: u64,
    /// Whether `fullfsync` is on (macOS only; the drive's cache is flushed).
    pub full_fsync: bool,
    /// The database file's size in bytes.
    pub database_bytes: u64,
    /// The write-ahead log's size in bytes.
    pub wal_bytes: u64,
}

/// What [`SqliteStore::truncate_wal`] achieved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WalCheckpoint {
    /// Every frame is in the database file and the write-ahead log is empty.
    Clean,
    /// A reader holds the write-ahead log, or a lock was busy: its frames stay until a later
    /// write's checkpoint ([`umbel_store::DocumentStore::checkpoint`]) truncates it.
    Pending,
}

/// One space's SQLite store: implements [`umbel_store::DocumentStore`] and
/// [`umbel_store::GraphStore`].
pub struct SqliteStore {
    space: String,
    pool: connection::Pool,
    graph_cache: readable_graph::GraphCache,
    lane_limits: umbel_store::lane::LaneLimits,
    #[cfg(feature = "testkit")]
    rebuild_hook: Option<RebuildHook>,
}

/// A point of a record lane's rebuild at which a test acts ([`SqliteStore::with_rebuild_hook`]).
/// Compiled in only with the `testkit` feature.
#[cfg(feature = "testkit")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RebuildPoint {
    /// Inside the transaction of the chunk with this index, before it reads a record: the
    /// store's write lock is held.
    InChunk(usize),
    /// After the commit of the chunk with this index, when another follows: no lock is held.
    AfterChunk(usize),
}

/// What a test runs at each [`RebuildPoint`], on the rebuild's own thread.
#[cfg(feature = "testkit")]
pub type RebuildHook = std::sync::Arc<dyn Fn(RebuildPoint) + Send + Sync>;

impl SqliteStore {
    /// Open (creating when new) the store of `space` under `space_dir`
    /// (`state/spaces/<space>`): `store/store.sqlite3` in WAL mode, the schema, the version check.
    ///
    /// # Errors
    /// `VersionUnsupported` when the file is a newer schema, `Invalid` when it belongs to another
    /// space, `Busy` when a lock wait ran past the timeout, `Corrupt` or `Io` otherwise.
    pub fn open(space_dir: &Path, space: &str, options: StoreOptions) -> Result<Self, StoreError> {
        Self::open_with(space_dir, space, options, None)
    }

    /// [`Self::open`] with its connections under `limit`, the cap shared by the stores of one host
    /// (`store.max_connections`), the first open's included: past it a call waits up to the lock
    /// timeout, then answers `Busy`.
    ///
    /// # Errors
    /// As [`Self::open`], and `Busy` when no turn comes within the lock timeout.
    pub fn open_with_limit(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: ConnectionLimit,
    ) -> Result<Self, StoreError> {
        Self::open_with(space_dir, space, options, Some(limit))
    }

    fn open_with(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<ConnectionLimit>,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        move_state::check_not_retired_dir(space_dir)?;
        let dir = space_dir.join(STORE_DIR);
        std::fs::create_dir_all(&dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", dir.display())))?;
        let pool = connection::Pool::open(
            space_dir.to_path_buf(),
            dir.join(DATABASE_FILE),
            space,
            options,
            limit,
        )?;
        Ok(Self {
            space: space.to_owned(),
            pool,
            graph_cache: readable_graph::GraphCache::default(),
            lane_limits: umbel_store::lane::LaneLimits::default(),
            #[cfg(feature = "testkit")]
            rebuild_hook: None,
        })
    }

    /// This store with `hook` run at each [`RebuildPoint`] of its rebuilds, so a test can act
    /// between two chunks, or while one holds the write lock, without a sleep in shipped code.
    /// Compiled in only with the `testkit` feature.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_rebuild_hook(mut self, hook: RebuildHook) -> Self {
        self.rebuild_hook = Some(hook);
        self
    }

    #[cfg(feature = "testkit")]
    pub(crate) fn at_rebuild_point(&self, point: RebuildPoint) {
        if let Some(hook) = &self.rebuild_hook {
            hook(point);
        }
    }

    /// This store with its record lane's bounds set to `limits` (records host specification,
    /// section 15.1). A served store keeps the default, which is that specification's
    /// constants; the conformance suite lowers them for the cases that must pass a bound with a
    /// handful of records.
    #[must_use]
    pub fn with_lane_limits(mut self, limits: umbel_store::lane::LaneLimits) -> Self {
        self.lane_limits = limits;
        self
    }

    pub(crate) fn lane_limits(&self) -> umbel_store::lane::LaneLimits {
        self.lane_limits
    }

    /// The space this store serves.
    #[must_use]
    pub fn space(&self) -> &str {
        &self.space
    }

    /// The space state directory (`state/spaces/<space>`).
    #[must_use]
    pub fn space_dir(&self) -> &Path {
        self.pool.space_dir()
    }

    /// The stable opaque instance identifier persisted in `meta.store_id`.
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Corrupt`, or `Io`.
    pub fn store_id(&self) -> Result<String, StoreError> {
        self.pool.with(|conn| move_state::ensure_store_id(conn))
    }

    /// The database file.
    #[must_use]
    pub fn database_path(&self) -> PathBuf {
        self.pool.path().to_owned()
    }

    /// The database's settings and sizes, as `store-show` and `store-check` report them.
    ///
    /// # Errors
    /// `Busy` or `Io` if the database cannot be queried.
    pub fn info(&self) -> Result<StoreInfo, StoreError> {
        let path = self.database_path();
        let size = |p: &Path| std::fs::metadata(p).map_or(0, |m| m.len());
        let wal = PathBuf::from(format!("{}-wal", path.display()));
        self.pool.with(|conn| {
            let int = |pragma: &str| -> Result<i64, crate::error::Fail> {
                Ok(conn.query_row(&format!("PRAGMA {pragma}"), [], |r| r.get::<_, i64>(0))?)
            };
            Ok(StoreInfo {
                schema_version: u32::try_from(int("user_version")?).unwrap_or(0),
                journal_mode: conn
                    .query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))?,
                synchronous_full: int("synchronous")? == 2,
                foreign_keys: int("foreign_keys")? == 1,
                secure_delete: int("secure_delete")? == 1,
                busy_timeout_ms: u64::try_from(int("busy_timeout")?).unwrap_or(0),
                wal_autocheckpoint: u64::try_from(int("wal_autocheckpoint")?).unwrap_or(0),
                full_fsync: int("fullfsync")? == 1,
                database_bytes: size(&path),
                wal_bytes: size(&wal),
            })
        })
    }

    /// `wal_checkpoint(TRUNCATE)` without any lock wait (phase 4 section 9.1): after a write
    /// that replaced or removed content, with `secure_delete` on, the old bytes are gone from the
    /// database file and the write-ahead log once this answers [`WalCheckpoint::Clean`]. A reader
    /// holding the log answers [`WalCheckpoint::Pending`], as the memory store's erasure does
    /// (phase 3 section 5.4), and a later write's checkpoint retries it.
    ///
    /// # Errors
    /// `Io` or `Corrupt` when the checkpoint fails for a reason other than being busy.
    pub fn truncate_wal(&self) -> Result<WalCheckpoint, StoreError> {
        let timeout = self.pool.timeout();
        self.pool.with(|conn| {
            Ok(if connection::truncate_wal(conn, false, timeout)? {
                WalCheckpoint::Clean
            } else {
                WalCheckpoint::Pending
            })
        })
    }

    pub(crate) fn pool(&self) -> &connection::Pool {
        &self.pool
    }

    /// A reader holding a snapshot of the write-ahead log until the hold is dropped, for tests of
    /// [`SqliteStore::truncate_wal`]'s `Pending` answer from crates that do not link SQLite
    /// themselves (phase 4 section 9.1). Compiled in only with the `testkit` feature.
    ///
    /// # Errors
    /// `Busy`, `Corrupt` or `Io` if the database cannot be opened or read.
    #[cfg(feature = "testkit")]
    pub fn hold_reader(&self) -> Result<ReaderHold, StoreError> {
        let conn = rusqlite::Connection::open(self.database_path())
            .map_err(|e| StoreError::Io(format!("a reader for the hold: {e}")))?;
        conn.execute_batch("BEGIN; SELECT count(*) FROM records;")
            .map_err(|e| StoreError::Io(format!("a read snapshot for the hold: {e}")))?;
        Ok(ReaderHold { _conn: conn })
    }
}

/// An open read transaction on `store.sqlite3` ([`SqliteStore::hold_reader`]); dropping it ends
/// the transaction and closes the connection.
#[cfg(feature = "testkit")]
pub struct ReaderHold {
    _conn: rusqlite::Connection,
}
