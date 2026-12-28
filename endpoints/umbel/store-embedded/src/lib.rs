//! Umbel's embedded reference store backend (phase 2 specification, section 3.2): SQLite in WAL
//! mode, bundled, for documents, plugin records, the change log and the structural graph. Several
//! processes may open one space's store at once; writers take turns under `BEGIN IMMEDIATE` and
//! wait at most `store.lock_timeout_ms`. From schema version 2 the same database holds the record
//! lane (the records host specification, section 5): a declared kind's terms, keys and lane rows. The lexical lane is [`TantivyIndex`], tantivy under
//! `index/v2/` with LZ4 and English stems; the readable graph's petgraph form is cached per
//! process. Memory (phase 3) is [`SqliteMemoryStore`], its own database beside the store's.
//!
//! [`state`] holds the host-state stores over the host's own files (phase 6 specification,
//! section 3.1). The feature `store` (default) builds a space's stores and the SQLite state
//! stores; `sqlite` alone builds the SQLite state stores without a space's; with no feature the
//! crate holds the key and cursor files only, which every host build uses.
//!
//! **Canonical lock order (D204):** every operation across this crate acquires locks in the strict
//! order `move.lock -> ConnectionLimit -> SQLite`, and every open/read/write crosses `move_gate`.

#[cfg(feature = "store")]
mod admin;
#[cfg(feature = "store")]
mod admin_check;
#[cfg(feature = "store")]
mod admin_hooks;
#[cfg(feature = "store")]
mod archive;
#[cfg(feature = "store")]
mod backend;
#[cfg(feature = "sqlite")]
mod busy;
#[cfg(feature = "store")]
pub mod collapse;
#[cfg(feature = "store")]
mod connection;
#[cfg(feature = "store")]
mod documents;
#[cfg(feature = "store")]
mod error;
mod files;
#[cfg(feature = "store")]
mod graph;
#[cfg(feature = "store")]
mod idle;
#[cfg(feature = "store")]
mod index;
#[cfg(feature = "store")]
mod inspect;
#[cfg(feature = "store")]
mod lane;
#[cfg(feature = "store")]
mod limit;
#[cfg(feature = "store")]
mod memory;
#[cfg(feature = "sqlite")]
mod migration_copy;
#[cfg(feature = "store")]
mod move_aux;
#[cfg(feature = "store")]
mod move_gate;
#[cfg(feature = "store")]
mod move_retire;
#[cfg(feature = "store")]
mod move_state;
#[cfg(feature = "store")]
mod move_target;
#[cfg(feature = "store")]
mod opened_file;
#[cfg(feature = "store")]
mod readable_graph;
#[cfg(feature = "store")]
mod schema;
#[cfg(feature = "store")]
mod sql;
pub mod state;
#[cfg(feature = "sqlite")]
mod time;

#[cfg(feature = "store")]
use std::path::{Path, PathBuf};

#[cfg(feature = "store")]
use umbel_store::StoreError;

#[cfg(feature = "store")]
pub use admin::EmbeddedSpaceAdmin;
#[cfg(all(feature = "store", feature = "testkit"))]
pub use admin_hooks::{CheckFault, FreezeHook};
#[cfg(feature = "store")]
pub use backend::{EmbeddedBackend, EmbeddedSpace, MoveRecordVerifier};
#[cfg(feature = "store")]
pub use connection::StoreOptions;
#[cfg(feature = "store")]
pub use index::{INDEX_SCHEMA_DIR, IndexBackupLock, IndexCheck, IndexInfo, TantivyIndex};
#[cfg(feature = "store")]
pub use inspect::{StoreCounts, read_change_traces_above_readonly, read_changes_head_readonly};
#[cfg(feature = "store")]
pub use lane::QueryDirectionPlan;
#[cfg(all(feature = "store", feature = "testkit"))]
pub use lane::{MatchTimings, QueryDirectionReads, RebuildTimings, take_query_direction_reads};
#[cfg(feature = "store")]
pub use limit::ConnectionLimit;
#[cfg(all(feature = "store", feature = "testkit"))]
pub use limit::Hold;
#[cfg(feature = "store")]
pub use memory::{
    DestroyedKeyKind, ExportedKeyEntry, KEYS_FILE, KeyfileExport, MEMORY_FILE,
    MEMORY_SCHEMA_VERSION, MemoryCheck, MemoryInfo, MemoryKeysInfo, MemoryMaintenance,
    RawRecordKey, SqliteMemoryStore, is_excluded_from_machine_backup, open_memory_v1,
    read_keyfile_entries, read_keyfile_entries_with_limit, seal_memory_v1,
};

#[cfg(feature = "store")]
pub use archive::checks::recover_import_only_for_backup;
#[cfg(feature = "store")]
pub use archive::{
    EmbeddedImportReport, is_space_empty_for_restore_with, is_space_empty_readonly,
    is_space_empty_readonly_with,
};
#[cfg(feature = "store")]
pub use move_aux::{export_embedded_move_aux, import_embedded_move_aux_for_move};
#[cfg(feature = "store")]
pub use move_retire::{
    resume_embedded_retire, retire_embedded_space_dir_with_record, thaw_embedded_space_dir_checked,
};
#[cfg(feature = "store")]
pub use move_state::{
    SpaceBackupGuard, SpacePhysicalRestoreGuard, lock_space_for_backup,
    lock_space_for_physical_restore,
};
#[cfg(feature = "store")]
pub use move_target::{
    EmbeddedFastProbe, EmbeddedMoveState, compute_embedded_move_content_digest,
    inspect_embedded_move_state, inspect_embedded_move_state_with_limit,
    prepare_embedded_move_target, prepare_embedded_move_target_with,
    read_embedded_fast_probe_with_limit, read_embedded_graph_applied,
    read_embedded_memory_store_id_fast, read_embedded_store_binding_fast,
    read_embedded_store_id_fast, set_embedded_graph_applied_for_move,
    transition_embedded_move_record_cas, transition_embedded_move_record_cas_with,
    verify_embedded_copying_target,
};

/// Generate a fresh 128-bit random hex `store_id` for a newly created embedded `memory.keys`
/// (e.g. when restoring a PostgreSQL archive into an embedded space).
///
/// # Errors
/// [`StoreError::Io`] if the operating system's random source fails.
#[cfg(feature = "store")]
pub fn new_keyfile_store_id() -> Result<String, StoreError> {
    move_state::random_hex_128()
}

/// Close this process's idle connections to the stores of the space at `space_dir`, so a caller
/// that removes or replaces its files under the space's locks finds none of them open (on
/// Windows an open connection keeps its file; #4520). Other processes' idle connections lapse
/// on their own, and a step that takes `handle.lock` exclusively waits for them.
#[cfg(feature = "store")]
pub fn close_idle_connections(space_dir: &std::path::Path) {
    idle::close_space(space_dir);
}
#[cfg(feature = "sqlite")]
pub use migration_copy::{
    PRE_MIGRATION_SUFFIX, copy_before_migration, copy_database, pre_migration_path,
};
#[cfg(feature = "store")]
pub use readable_graph::{EdgeData, GRAPH_CACHE_ENTRIES, ReadableGraph};
#[cfg(feature = "store")]
pub use schema::SCHEMA_VERSION;

/// The file and directory names under a space's state directory (section 3.2).
#[cfg(feature = "store")]
const STORE_DIR: &str = "store";
#[cfg(feature = "store")]
const DATABASE_FILE: &str = "store.sqlite3";

/// What `PRAGMA`s and files say about an open store.
#[cfg(feature = "store")]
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
#[cfg(feature = "store")]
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
#[cfg(feature = "store")]
pub struct SqliteStore {
    space: String,
    pool: connection::Pool,
    graph_cache: readable_graph::GraphCache,
    lane_limits: umbel_store::lane::LaneLimits,
    #[cfg(feature = "testkit")]
    rebuild_hook: Option<RebuildHook>,
    #[cfg(feature = "testkit")]
    query_direction: QueryDirectionPlan,
}

/// A point of a record lane's rebuild at which a test acts ([`SqliteStore::with_rebuild_hook`]).
/// Compiled in only with the `testkit` feature.
#[cfg(all(feature = "store", feature = "testkit"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RebuildPoint {
    /// Inside the transaction of the chunk with this index, before it reads a record: the
    /// store's write lock is held.
    InChunk(usize),
    /// After the commit of the chunk with this index, when another follows: no lock is held.
    AfterChunk(usize),
}

/// What a test runs at each [`RebuildPoint`], on the rebuild's own thread.
#[cfg(all(feature = "store", feature = "testkit"))]
pub type RebuildHook = std::sync::Arc<dyn Fn(RebuildPoint) + Send + Sync>;

#[cfg(feature = "store")]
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
    /// Open (creating when new) the store of `space` under `space_dir`, crossing `move_gate`
    /// (`GatePurpose::Open`) under `move.lock -> ConnectionLimit -> SQLite`.
    ///
    /// # Errors
    /// `Busy`, `Retired`, `Unavailable`, `Corrupt`, `VersionUnsupported`, or `Io`.
    pub fn open_with_limit(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: ConnectionLimit,
    ) -> Result<Self, StoreError> {
        Self::open_internal(
            space_dir,
            space,
            options,
            Some(limit),
            None,
            move_gate::GatePurpose::Open,
            false,
        )
    }

    /// Explicit administrative open that authenticates pre-switch move targets (`copying`,
    /// `verified`, `aborted`) through `move_gate` (`GatePurpose::AdminOpen`).
    ///
    /// # Errors
    /// `Busy`, `Retired`, `Unavailable`, `Corrupt`, `VersionUnsupported`, or `Io`.
    pub fn open_for_move_admin(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<ConnectionLimit>,
        verifier: Option<MoveRecordVerifier>,
    ) -> Result<Self, StoreError> {
        Self::open_internal(
            space_dir,
            space,
            options,
            limit,
            verifier,
            move_gate::GatePurpose::AdminOpen,
            false,
        )
    }

    /// Open while the caller already holds `move.lock` shared and any `ConnectionLimit` turn.
    pub(crate) fn open_locked(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<ConnectionLimit>,
        verifier: Option<MoveRecordVerifier>,
        purpose: move_gate::GatePurpose<'_>,
    ) -> Result<Self, StoreError> {
        Self::open_internal(space_dir, space, options, limit, verifier, purpose, true)
    }

    /// Attach a cryptographic move-record verifier enforced on ordinary reads, writes, and public
    /// imports (`#265`, `#266`).
    #[must_use]
    pub fn with_move_record_verifier(mut self, verifier: MoveRecordVerifier) -> Self {
        self.pool.set_move_record_verifier(verifier);
        self
    }

    fn open_with(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<ConnectionLimit>,
    ) -> Result<Self, StoreError> {
        Self::open_internal(
            space_dir,
            space,
            options,
            limit,
            None,
            move_gate::GatePurpose::Open,
            false,
        )
    }

    fn open_internal(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<ConnectionLimit>,
        verifier: Option<MoveRecordVerifier>,
        purpose: move_gate::GatePurpose<'_>,
        lock_already_held: bool,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        let dir = space_dir.join(STORE_DIR);
        let pool = connection::Pool::open(
            space_dir.to_path_buf(),
            dir.join(DATABASE_FILE),
            space,
            options,
            limit,
            verifier,
            purpose,
            lock_already_held,
        )?;
        Ok(Self {
            space: space.to_owned(),
            pool,
            graph_cache: readable_graph::GraphCache::default(),
            lane_limits: umbel_store::lane::LaneLimits::default(),
            #[cfg(feature = "testkit")]
            rebuild_hook: None,
            #[cfg(feature = "testkit")]
            query_direction: QueryDirectionPlan::Chosen,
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

    /// This store with step 4 of every match and ranked find read by `plan` rather than by the
    /// plan the store chooses (records host specification, section 8.2; #4022), so a test can
    /// hold the two plans to the same answers. Compiled in only with the `testkit` feature.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_query_direction(mut self, plan: QueryDirectionPlan) -> Self {
        self.query_direction = plan;
        self
    }

    /// How step 4 reads its candidates: chosen a call, unless a test forced a plan.
    pub(crate) fn query_direction(&self) -> QueryDirectionPlan {
        #[cfg(feature = "testkit")]
        {
            self.query_direction
        }
        #[cfg(not(feature = "testkit"))]
        {
            QueryDirectionPlan::Chosen
        }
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

    /// The `store_id` captured when this store handle opened (without querying SQLite or fencing
    /// unswitched move targets).
    #[must_use]
    pub fn bound_store_id(&self) -> Option<&str> {
        self.pool.bound_store_id()
    }

    /// Authenticate this store's durable move record and readability while the caller holds
    /// `move.lock` shared (enforced by ordinary [`EmbeddedBackend::open_space`], D144 / D238).
    pub(crate) fn check_open_readable_locked(&self) -> Result<(), StoreError> {
        self.pool.with_locked(|_| Ok(()))
    }

    /// Authenticate any bound `meta.move_record` MAC for pre-switch administrative opens while
    /// permitting valid pre-switch states (`copying`, `verified`, `aborted`), with `move.lock`
    /// already held shared.
    pub(crate) fn check_open_admin_authenticated_locked(&self) -> Result<(), StoreError> {
        self.pool.check_admin_move_record_authenticated_locked()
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
#[cfg(all(feature = "store", feature = "testkit"))]
pub struct ReaderHold {
    _conn: rusqlite::Connection,
}
