//! Opening `memory.sqlite3` and its key file: the per-connection pragmas, provisioning on the first
//! write, the rebuild of a restored copy on open, the machine-backup exclusion applied by a
//! handle's first read and first write and again after a setting change or a reset, kept on WAL
//! and shared-memory files that outlive the last close (#4070), and a small pool of connections
//! (phase 3 sections 5.3 and 5.4). A read never creates a database or key file.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use umbel_store::StoreError;

use super::exclusion;
use super::keys::{self, KeyFile};
use super::schema::{
    CREATE_FTS, DERIVED_SCHEMA, FTS_SECURE_DELETE, MEMORY_MIGRATE_V1_TO_V2,
    MEMORY_MIGRATE_V2_TO_V3, MEMORY_SCHEMA, MEMORY_SCHEMA_VERSION,
};
use super::seal::random;
use crate::error::{Fail, map_sql};

/// How many idle connections the pool keeps.
#[cfg(not(windows))]
const MAX_IDLE: usize = 8;

/// `PRAGMA journal_size_limit` on every memory connection, in bytes (#4070): bounded and not
/// zero, so a commit after a WAL reset trims the log back to this size rather than to nothing,
/// and a clean last close still truncates the persisted WAL to zero.
const WAL_SIZE_LIMIT: i64 = 4 * 1024 * 1024;

/// The connections of one `memory.sqlite3`, and its key file.
pub(crate) struct MemoryPool {
    space_dir: PathBuf,
    path: PathBuf,
    space: String,
    timeout: Duration,
    idle: Mutex<Vec<Connection>>,
    /// The open's checks are done: provisioned, the version served, the index present.
    opened: AtomicBool,
    /// The store id, read at the open.
    store_id: Mutex<Option<String>>,
    /// Space incarnation binding (`store.sqlite3` and `memory.sqlite3` ids separately) pinned
    /// when this handle was constructed so even a lazy `MemoryPool` cannot write into a
    /// move-bound replacement target after a move switches this path, while an ordinary
    /// memory-only space can still lazily create `store.sqlite3` later in the same process.
    bound_space: Mutex<crate::move_state::SpaceBinding>,
    keys: KeyFile,
    /// `store.exclude_memory_from_machine_backup`.
    exclude: bool,
    /// Gated reads have applied `exclude` to every memory file. Set by the first gated open, a
    /// reader's or a writer's, before `opened` is published; checked on every gated read and
    /// write; cleared by a setting change and by [`Self::reset_cached_locked`]. Held across the
    /// attribute pass, so no caller sees it done before the marks are (#4070).
    read_marked: Mutex<bool>,
    /// The same for writes: a writer applies `exclude` once more after reads, so a file missing
    /// at the first read, such as a `memory.keys` put back by hand, is marked by the next write.
    write_marked: Mutex<bool>,
    /// The host's cap on threads at work on its stores at once, when it sets one.
    limit: Option<crate::ConnectionLimit>,
    /// Optional cryptographic move-record verifier (`#265`, `#266`).
    move_record_verifier: Option<crate::MoveRecordVerifier>,
}

impl MemoryPool {
    /// A pool for the database at `path`, serving `space`. Crosses `move_gate` (`purpose`)
    /// without creating files (holding `move.lock -> ConnectionLimit -> SQLite` when not already
    /// locked) and pins the space incarnation binding directly from the observed [`MoveState`].
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        space_dir: PathBuf,
        path: PathBuf,
        space: &str,
        timeout: Duration,
        limit: Option<crate::ConnectionLimit>,
        verifier: Option<crate::MoveRecordVerifier>,
        purpose: crate::move_gate::GatePurpose<'_>,
        lock_already_held: bool,
    ) -> Result<Self, StoreError> {
        let keys_path = path.with_file_name(keys::KEYS_FILE);
        // When opened directly (outside `EmbeddedBackend::open_space_in_inner`), roll forward any
        // `aborted` or `retiring` `move.json` BEFORE constructing a handle (R7 #6), while keeping
        // unprovisioned active directories side-effect-free (no `move.lock` created if `move.json`
        // is absent).
        if !lock_already_held {
            crate::move_gate::recover_aborted_or_retiring_if_present(
                &space_dir,
                space,
                crate::StoreOptions {
                    lock_timeout_ms: u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX),
                },
                limit.as_ref(),
                verifier.as_ref(),
                purpose,
            )?;
        }
        let mut ctx = crate::move_gate::GateContext::new(
            &space_dir,
            space,
            timeout,
            limit.as_ref(),
            verifier.as_ref(),
        );
        if !lock_already_held {
            ctx = ctx.side_effect_free(true);
        }
        let state = crate::move_gate::check_unlocked(&ctx, purpose)?;
        let bound_space = state.space_binding();
        let mut keys = KeyFile::new(keys_path, timeout);
        if let Some(ref l) = limit {
            keys.set_limit(l.clone());
        }
        Ok(Self {
            space_dir,
            path,
            space: space.to_owned(),
            timeout,
            idle: Mutex::new(Vec::new()),
            opened: AtomicBool::new(false),
            store_id: Mutex::new(None),
            bound_space: Mutex::new(bound_space),
            keys,
            exclude: true,
            read_marked: Mutex::new(false),
            write_marked: Mutex::new(false),
            limit,
            move_record_verifier: verifier,
        })
    }

    /// Cross `move_gate` (`Writer`, side-effect-free) before mutating memory or key files.
    pub(crate) fn check_writable_side_effect_free(&self) -> Result<(), StoreError> {
        let binding = self
            .bound_space
            .lock()
            .map_err(|_| StoreError::Io("memory pool binding lock poisoned".to_owned()))?
            .clone();
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        )
        .side_effect_free(true);
        crate::move_gate::check_unlocked(
            &ctx,
            crate::move_gate::GatePurpose::Writer {
                binding: Some(&binding),
                allow_import_in_progress: false,
                doc_only: false,
            },
        )?;
        Ok(())
    }

    /// Check whether this space is frozen (failing with `Retired`/`Corrupt`/`Unavailable` if
    /// retired or tampered), side-effect-free via `move_gate`.
    pub(crate) fn is_frozen_side_effect_free(&self) -> Result<bool, StoreError> {
        let binding = self
            .bound_space
            .lock()
            .map_err(|_| StoreError::Io("memory pool binding lock poisoned".to_owned()))?
            .clone();
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        )
        .side_effect_free(true);
        let state = crate::move_gate::check_unlocked(
            &ctx,
            crate::move_gate::GatePurpose::Reader {
                binding: Some(&binding),
                doc_only: false,
            },
        )?;
        Ok(state.is_frozen())
    }

    pub(crate) fn set_move_record_verifier(&mut self, verifier: crate::MoveRecordVerifier) {
        self.move_record_verifier = Some(verifier);
    }

    /// Drop cached connections/keys and refresh the handle's space incarnation binding.
    ///
    /// Caller MUST already hold `move.lock` exclusively so the unlocked binding read cannot race
    /// another transition and never self-conflicts on a second `move.lock` descriptor.
    pub(crate) fn reset_cached_locked(&self) -> Result<(), StoreError> {
        self.opened.store(false, Ordering::Release);
        // An import or a move may have put new files in place: mark them at the next open.
        self.clear_marks();
        if let Ok(mut idle) = self.idle.lock() {
            idle.clear();
        }
        self.keys.close_idle();
        if let Ok(mut sid) = self.store_id.lock() {
            *sid = None;
        }
        let refreshed = crate::move_state::read_space_binding_unlocked(
            &self.space_dir,
            false,
            true,
            self.timeout,
        );
        let result = match &refreshed {
            crate::move_state::SpaceBinding::Bound { .. } => Ok(()),
            crate::move_state::SpaceBinding::Busy => Err(StoreError::Busy),
            crate::move_state::SpaceBinding::ReadFailed(msg) => Err(StoreError::Io(format!(
                "failed to refresh space incarnation identity: {msg}"
            ))),
        };
        let mut binding = self
            .bound_space
            .lock()
            .map_err(|_| StoreError::Io("memory pool binding lock poisoned".to_owned()))?;
        *binding = refreshed;
        result
    }

    /// Change the setting. The handle's next gated read and next write apply it to every memory
    /// file, whatever was marked before.
    pub(crate) fn set_exclude(&mut self, exclude: bool) {
        self.exclude = exclude;
        self.clear_marks();
    }

    pub(crate) fn exclude(&self) -> bool {
        self.exclude
    }

    /// Put the pool's work, and its key file's, under `limit`.
    pub(crate) fn set_limit(&mut self, limit: crate::ConnectionLimit) {
        self.keys.set_limit(limit.clone());
        self.limit = Some(limit);
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// The database's store id, known once a gated read or write has opened it.
    pub(crate) fn store_id(&self) -> Option<String> {
        self.store_id.lock().ok().and_then(|sid| sid.clone())
    }

    pub(crate) fn key_file(&self) -> &KeyFile {
        &self.keys
    }

    pub(crate) fn timeout(&self) -> Duration {
        self.timeout
    }

    /// Run `work` on a connection to the provisioned database, or answer `NotProvisioned`
    /// without creating any file (neither `move.lock` nor `store.sqlite3` WAL sidecars) when
    /// `memory.sqlite3` does not exist yet — including while an import that has not yet created
    /// `memory.sqlite3` is in flight. Once `memory.sqlite3` exists, holds the shared space lock
    /// across the `store.sqlite3` `import_in_progress` check, `existing()` (preventing premature
    /// FTS rebuilds during a crashed or active import), and `work(conn)`.
    pub(crate) fn read<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        // Preserve the side-effect-free absent-store path: when `memory.sqlite3` does not exist
        // yet, cross `move_gate` (`Reader`, `side_effect_free = true`) without creating
        // `move.lock` or any database file.
        if !self.path.is_file() {
            let binding = self
                .bound_space
                .lock()
                .map_err(|_| StoreError::Io("memory pool binding lock poisoned".to_owned()))?
                .clone();
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .side_effect_free(true);
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::Reader {
                    binding: Some(&binding),
                    doc_only: false,
                },
            )?;
            return Err(if self.keys.exists() {
                StoreError::KeysMismatch
            } else {
                StoreError::NotProvisioned
            });
        }
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.timeout)?;
        let _turn = crate::limit::enter(self.limit.as_ref(), self.timeout)?;
        let binding = self
            .bound_space
            .lock()
            .map_err(|_| StoreError::Io("memory pool binding lock poisoned".to_owned()))?
            .clone();
        let pre_ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        crate::move_gate::check_unlocked(
            &pre_ctx,
            crate::move_gate::GatePurpose::Reader {
                binding: Some(&binding),
                doc_only: false,
            },
        )?;
        let conn = self.existing()?;
        self.run(conn, |conn| {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .with_mem_conn(conn);
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::Reader {
                    binding: Some(&binding),
                    doc_only: false,
                },
            )?;
            work(conn)
        })
    }

    /// Administrative read path used by `EmbeddedSpaceAdmin::check()` during Phase B and
    /// pre-switch move verification: crosses `move_gate` (`AdminRead`).
    pub(crate) fn read_admin<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        if !self.path.is_file() {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .side_effect_free(true);
            crate::move_gate::check_unlocked(&ctx, crate::move_gate::GatePurpose::AdminRead)?;
            return Err(if self.keys.exists() {
                StoreError::KeysMismatch
            } else {
                StoreError::NotProvisioned
            });
        }
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.timeout)?;
        let _turn = crate::limit::enter(self.limit.as_ref(), self.timeout)?;
        let pre_ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        crate::move_gate::check_unlocked(&pre_ctx, crate::move_gate::GatePurpose::AdminRead)?;
        let conn = self.existing()?;
        self.run(conn, |conn| {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .with_mem_conn(conn);
            crate::move_gate::check_unlocked(&ctx, crate::move_gate::GatePurpose::AdminRead)?;
            work(conn)
        })
    }

    /// Provision the database and its key file if they are not yet, then run `work` on a
    /// connection to it. Holds the space's shared move lock across `move_gate` (`Writer`),
    /// provisioning, key writes, and SQLite transactions.
    pub(crate) fn write<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.timeout)?;
        self.write_gated(work)
    }

    /// [`Self::write`] for a caller that already holds `move.lock` exclusively (a freeze), so it
    /// never waits on a second `move.lock` descriptor of its own.
    pub(crate) fn write_move_locked<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        self.write_gated(work)
    }

    /// The body of a write once `move.lock` is held, shared or exclusive.
    fn write_gated<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        let _turn = crate::limit::enter(self.limit.as_ref(), self.timeout)?;
        let binding = self
            .bound_space
            .lock()
            .map_err(|_| StoreError::Io("memory pool binding lock poisoned".to_owned()))?
            .clone();
        let pre_ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        crate::move_gate::check_unlocked(
            &pre_ctx,
            crate::move_gate::GatePurpose::Writer {
                binding: Some(&binding),
                allow_import_in_progress: false,
                doc_only: false,
            },
        )?;
        self.provision()?;
        let conn = self.existing()?;
        let expected_sid = self.store_id.lock().ok().and_then(|sid| sid.clone());
        let post_binding = if let Some(ref sid) = expected_sid
            && let Ok(mut b) = self.bound_space.lock()
        {
            if let crate::move_state::SpaceBinding::Bound { memory_db_id, .. } = &mut *b
                && memory_db_id.is_none()
            {
                *memory_db_id = Some(sid.clone());
            }
            b.clone()
        } else {
            binding
        };
        self.mark_once(&self.write_marked);
        self.run(conn, |conn| {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .with_mem_conn(conn);
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::Writer {
                    binding: Some(&post_binding),
                    allow_import_in_progress: false,
                    doc_only: false,
                },
            )?;
            work(conn)
        })
    }

    /// Run `work` on a connection to the key file of this store.
    ///
    /// # Errors
    /// `KeysMissing`, `KeysMismatch`, or what `work` answers.
    pub(crate) fn keys<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, Fail> {
        let store_id = self
            .store_id
            .lock()
            .ok()
            .and_then(|sid| sid.clone())
            .ok_or(StoreError::NotProvisioned)?;
        self.keys.with(&store_id, work)
    }

    fn run<T>(
        &self,
        mut conn: Connection,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        let result = work(&mut conn);
        #[cfg(not(windows))]
        if result.is_ok()
            && let Ok(mut idle) = self.idle.lock()
            && idle.len() < MAX_IDLE
        {
            idle.push(conn);
        }
        result.map_err(StoreError::from)
    }

    /// A pooled connection, or a new one to the existing file. The first one checks that the
    /// store is provisioned at a served version, and rebuilds a restored copy's index.
    fn existing(&self) -> Result<Connection, StoreError> {
        let pooled = self.idle.lock().ok().and_then(|mut idle| idle.pop());
        if let Some(mut conn) = pooled {
            self.ensure_opened(&mut conn)?;
            return Ok(conn);
        }
        // The key file first and the database second (section 5.4): the database is always
        // created first, so a key file with no database is never a first write in progress.
        let keys_exist = self.keys.exists();
        let missing = || {
            if keys_exist {
                StoreError::KeysMismatch
            } else {
                StoreError::NotProvisioned
            }
        };
        if !self.path.exists() {
            return Err(missing());
        }
        let mut conn = match connect(&self.path, self.timeout) {
            Ok(conn) => conn,
            Err(_) if !self.path.exists() => return Err(missing()),
            Err(fail) => return Err(fail.into()),
        };
        self.ensure_opened(&mut conn)?;
        Ok(conn)
    }

    /// The first open's checks when they are not done yet, then the setting applied to every
    /// memory file when a setting change or a reset left it unapplied for reads. On every gated
    /// read and write, not only the first open.
    fn ensure_opened(&self, conn: &mut Connection) -> Result<(), StoreError> {
        if !self.opened.load(Ordering::Acquire) {
            self.open_checks(conn)?;
        }
        self.mark_once(&self.read_marked);
        Ok(())
    }

    /// The first open's checks: provisioned at a served version, the store id read, a restored
    /// copy's index rebuilt and every memory file marked (best effort, as [`Self::mark_once`]),
    /// all before `opened` is published.
    fn open_checks(&self, conn: &mut Connection) -> Result<(), StoreError> {
        let store_id = check_provisioned(conn, &self.space).map_err(StoreError::from)?;
        let version = user_version(conn).map_err(StoreError::from)?;
        if version < MEMORY_SCHEMA_VERSION {
            self.migrate(conn)?;
        }
        if let Ok(mut guard) = self.store_id.lock() {
            *guard = Some(store_id);
        }
        self.rebuild_if_restored(conn)?;
        // The queries above created the WAL and shared-memory files if they were missing, as
        // they are after an older release's clean shutdown, which deleted both (#4070): mark
        // them now, so a pool that only reads leaves no memory file unmarked, and before
        // `opened`, so a concurrent reader never finds the open done and the marks missing.
        self.mark_once(&self.read_marked);
        self.opened.store(true, Ordering::Release);
        Ok(())
    }

    /// Upgrade an existing memory database to [`MEMORY_SCHEMA_VERSION`] under `BEGIN IMMEDIATE`,
    /// taking D214's pre-migration copy first while holding the write lock.
    fn migrate(&self, conn: &mut Connection) -> Result<(), StoreError> {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let version = user_version(&tx).map_err(StoreError::from)?;
        if version >= MEMORY_SCHEMA_VERSION {
            return Ok(());
        }
        migrate_in_tx(&tx, &self.path, self.exclude, version)?;
        tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))?;
        Ok(())
    }

    /// The rebuild on open (section 5.4): a provisioned database with no `records_fts` is a
    /// restored `store-backup` copy. With its key file present and matching, rebuild it in one
    /// transaction, the only time a read path writes or waits on the write lock.
    fn rebuild_if_restored(&self, conn: &mut Connection) -> Result<(), StoreError> {
        if has_index(conn).map_err(StoreError::from)? {
            return Ok(());
        }
        self.keys(|kc| super::erase::rebuild(conn, &self.space, kc))
            .map_err(StoreError::from)?;
        let _ = super::erase::truncate(conn, false, self.timeout);
        Ok(())
    }

    /// Section 5.4's provisioning: create `memory.sqlite3` with mode `0600` if it is absent and
    /// switch it to WAL; then under `BEGIN IMMEDIATE` create the schema if it is absent and,
    /// unless another process finished first, adopt or create the key file and write the `meta`
    /// rows, the store id last. A database with no store id is not provisioned, and the next
    /// write starts again here.
    fn provision(&self) -> Result<(), StoreError> {
        if self.opened.load(Ordering::Acquire) {
            return Ok(());
        }
        if self.keys.exists() && !self.path.exists() {
            // A key file with no database: never adopted, and nothing is created.
            return Err(StoreError::KeysMismatch);
        }
        let io = |e: std::io::Error| StoreError::Io(format!("{}: {e}", self.path.display()));
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(io)?;
        }
        let created = !self.path.exists();
        create_private(&self.path).map_err(io)?;
        if created {
            // Step 1: marked before anything is written to it. Best effort; the doctor reports a
            // file left unmarked.
            let _ = exclusion::apply(&self.path, self.exclude);
        }
        let mut conn = connect(&self.path, self.timeout)?;
        initialise(&mut conn, self.timeout)?;
        create_schema(
            &mut conn,
            &self.space,
            &self.keys,
            self.exclude,
            self.timeout,
        )
        .map_err(StoreError::from)?;
        #[cfg(not(windows))]
        if let Ok(mut idle) = self.idle.lock()
            && idle.len() < MAX_IDLE
        {
            idle.push(conn);
        }
        Ok(())
    }

    /// A handle's first gated read and first write (section 5.4, D87, #4070): set the exclusion
    /// on the database, its WAL and shared-memory files and the key file where it is missing, or
    /// remove it when the setting is off. Once per `flag` until a setting change or a reset
    /// clears it; best effort. `flag` is held across the pass, so a concurrent caller waits for
    /// the marks rather than finding the flag set before them.
    fn mark_once(&self, flag: &Mutex<bool>) {
        let mut done = flag.lock().unwrap_or_else(PoisonError::into_inner);
        if *done {
            return;
        }
        for path in self.files() {
            let _ = exclusion::apply(&path, self.exclude);
        }
        *done = true;
    }

    /// Leave the setting unapplied for reads and writes, so each applies it again.
    fn clear_marks(&self) {
        for flag in [&self.read_marked, &self.write_marked] {
            *flag.lock().unwrap_or_else(PoisonError::into_inner) = false;
        }
    }

    /// `memory.sqlite3`, its WAL and shared-memory files, and `memory.keys`.
    pub(crate) fn files(&self) -> [PathBuf; 4] {
        let with = |suffix: &str| PathBuf::from(format!("{}{suffix}", self.path.display()));
        [
            self.path.clone(),
            with("-wal"),
            with("-shm"),
            self.keys.path().to_owned(),
        ]
    }

    /// A turn at the host's stores for work outside [`Self::read`] and [`Self::write`], such as
    /// a [`Self::fresh_connection`]'s; none when no limit is set.
    pub(crate) fn turn(&self) -> Result<Option<crate::limit::Turn>, StoreError> {
        crate::limit::enter(self.limit.as_ref(), self.timeout)
    }

    /// Provision `memory.sqlite3` and `memory.keys` directly for a move target bound to
    /// `store_id` (used when auxiliary erase requests/dry runs/outbox rows must be imported into
    /// an embedded target that has no archived memory records yet). Caller MUST hold `move.lock`
    /// and have verified the target is in `copying` state for `store_id`.
    pub(crate) fn provision_for_move_target(
        space_dir: &Path,
        space: &str,
        store_id: &str,
        timeout: Duration,
    ) -> Result<(), StoreError> {
        let store_dir = space_dir.join(crate::STORE_DIR);
        crate::files::ensure_dir_private(&store_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
        let mem_path = store_dir.join(crate::MEMORY_FILE);
        let keys_path = store_dir.join(keys::KEYS_FILE);
        if !mem_path.exists() {
            create_private(&mem_path)
                .map_err(|e| StoreError::Io(format!("{}: {e}", mem_path.display())))?;
        }
        let _ = exclusion::apply(&mem_path, true);
        // Runs after `conn` closes: the sidecars this open created take the database's mark
        // (#4070).
        let _sidecars = exclusion::SidecarsFollow::new(&mem_path);
        let mut conn = connect(&mem_path, timeout)?;
        initialise(&mut conn, timeout)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let has_meta: bool = tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if !has_meta {
            tx.execute_batch(MEMORY_SCHEMA)
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            tx.execute_batch(DERIVED_SCHEMA)
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            tx.execute(CREATE_FTS, [])
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            tx.execute(FTS_SECURE_DELETE, [])
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        }
        let provisioned: bool = tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM meta WHERE key = 'store_id')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if !provisioned {
            if !keys_path.exists() {
                keys::create(&keys_path, store_id, true).map_err(StoreError::from)?;
            }
            tx.execute(
                "INSERT INTO meta (key, value) VALUES ('space', ?1)",
                [space],
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES ('store_traits_version', ?1)",
                [umbel_store::STORE_TRAITS_VERSION.to_string()],
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            tx.pragma_update(None, "user_version", MEMORY_SCHEMA_VERSION)
                .map_err(|e| StoreError::from(Fail::Sql(e)))?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES ('store_id', ?1)",
                [store_id],
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        }
        tx.commit().map_err(|e| StoreError::from(Fail::Sql(e)))?;
        Ok(())
    }

    /// A connection made as every pooled one is, for reading its settings back.
    pub(crate) fn fresh_connection(&self) -> Result<Connection, StoreError> {
        if !self.path.exists() {
            return Err(StoreError::NotProvisioned);
        }
        connect(&self.path, self.timeout).map_err(StoreError::from)
    }
}

/// Create `path` empty with mode `0600` if it does not exist, never truncating. SQLite gives its
/// WAL, shared-memory and journal files the database's mode.
pub(crate) fn create_private(path: &Path) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map(drop)
}

/// One connection with the memory store's pragmas, set on every connection because
/// `secure_delete` and `synchronous` reset per connection (section 5.3): `synchronous=FULL`,
/// `secure_delete=ON`, the lock timeout and, on macOS, full fsync. Never creates the file.
///
/// The WAL and shared-memory files persist (`SQLITE_FCNTL_PERSIST_WAL`, #4070). The machine-backup
/// exclusion is an attribute of each file; when the last connection closed, SQLite deleted both,
/// and a later reader recreated them unmarked, which the doctor reported. Kept, they keep their
/// mark. Every read-write open of `memory.sqlite3` goes through here, the documents store's
/// freeze-mark sync and the move paths included.
///
/// With [`WAL_SIZE_LIMIT`] set, a clean last close also truncates the kept WAL to nothing, best
/// effort only: it needs a read-write connection to close last and its checkpoint to succeed,
/// and a read-only connection closing last or a crash skips it. Erasure does not rest on it: its
/// guarantee that no WAL frame keeps erased text is the checked `wal_checkpoint(TRUNCATE)` in
/// `memory/erase.rs` (`truncate`).
pub(crate) fn connect(path: &Path, timeout: Duration) -> Result<Connection, Fail> {
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags)?;
    crate::busy::set_busy_timeout(&conn, timeout)?;
    conn.file_control(
        Some(rusqlite::MAIN_DB),
        rusqlite::FileControl::PersistWal(&mut 1),
    )?;
    conn.query_row(
        &format!("PRAGMA journal_size_limit = {WAL_SIZE_LIMIT}"),
        [],
        |r| r.get::<_, i64>(0),
    )?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    conn.query_row("PRAGMA secure_delete = ON", [], |r| r.get::<_, i64>(0))?;
    if cfg!(target_os = "macos") {
        conn.pragma_update(None, "fullfsync", "ON")?;
        conn.pragma_update(None, "checkpoint_fullfsync", "ON")?;
    }
    Ok(conn)
}

fn user_version(conn: &Connection) -> Result<u32, Fail> {
    Ok(conn.query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))?)
}

/// Whether `records_fts` exists.
pub(crate) fn has_index(conn: &Connection) -> Result<bool, Fail> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE name = 'records_fts')",
        [],
        |r| r.get(0),
    )?)
}

/// Refuse a newer schema, answer `NotProvisioned` for a database with no `store_id`, and refuse
/// one that belongs to another space. Returns the store id.
fn check_provisioned(conn: &Connection, space: &str) -> Result<String, Fail> {
    let version = user_version(conn)?;
    if version > MEMORY_SCHEMA_VERSION {
        return Err(StoreError::VersionUnsupported {
            found: version,
            supported: MEMORY_SCHEMA_VERSION,
        }
        .into());
    }
    let has_meta: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
        [],
        |r| r.get(0),
    )?;
    if !has_meta {
        return Err(StoreError::NotProvisioned.into());
    }
    let meta = |key: &str| -> Result<Option<String>, Fail> {
        Ok(conn
            .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
            .optional()?)
    };
    let Some(store_id) = meta("store_id")? else {
        return Err(StoreError::NotProvisioned.into());
    };
    match meta("space")? {
        Some(stored) if stored == space => Ok(store_id),
        Some(stored) => Err(StoreError::invalid(format!(
            "this memory store belongs to space `{stored}`, not `{space}`"
        ))
        .into()),
        None => {
            Err(StoreError::Corrupt("the memory store has no space recorded".to_owned()).into())
        }
    }
}

/// Switch to WAL. `journal_mode` is persistent; switching needs a brief exclusive lock, which
/// another process provisioning at the same moment can hold past the busy handler.
fn initialise(conn: &mut Connection, timeout: Duration) -> Result<(), StoreError> {
    let deadline = Instant::now() + timeout;
    loop {
        match conn.query_row("PRAGMA journal_mode=WAL", [], |row| row.get::<_, String>(0)) {
            Ok(_) => return Ok(()),
            Err(error)
                if matches!(map_sql(&error), StoreError::Busy) && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(error) => return Err(map_sql(&error)),
        }
    }
}

/// Steps 2 to 5 of provisioning, under one `BEGIN IMMEDIATE`, so two processes provisioning at
/// once end with one store id and one key file.
fn create_schema(
    conn: &mut Connection,
    space: &str,
    key_file: &KeyFile,
    exclude: bool,
    timeout: Duration,
) -> Result<(), Fail> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version = user_version(&tx)?;
    if version > MEMORY_SCHEMA_VERSION {
        return Err(StoreError::VersionUnsupported {
            found: version,
            supported: MEMORY_SCHEMA_VERSION,
        }
        .into());
    }
    let has_meta: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
        [],
        |r| r.get(0),
    )?;
    if !has_meta {
        tx.execute_batch(MEMORY_SCHEMA)?;
        tx.execute_batch(DERIVED_SCHEMA)?;
        tx.execute(CREATE_FTS, [])?;
        tx.execute(FTS_SECURE_DELETE, [])?;
    }
    let provisioned: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM meta WHERE key = 'store_id')",
        [],
        |r| r.get(0),
    )?;
    if provisioned {
        // Another process finished provisioning first, or this database was provisioned before.
        return Ok(());
    }
    // Step 3: adopt the key file a process left before its step 5, or create one for a new
    // store id, 128 bits from the operating system.
    let store_id = if key_file.exists() {
        keys::identity_of(key_file.path(), timeout)?
    } else {
        let mut bits = [0_u8; 16];
        random(&mut bits)?;
        let store_id: String = bits.iter().map(|b| format!("{b:02x}")).collect();
        keys::create(key_file.path(), &store_id, exclude)?;
        store_id
    };
    // Step 4, then the commit of step 5, last: a database without a store id is not
    // provisioned.
    tx.execute(
        "INSERT INTO meta (key, value) VALUES ('space', ?1)",
        [space],
    )?;
    tx.execute(
        "INSERT INTO meta (key, value) VALUES ('store_traits_version', ?1)",
        [umbel_store::STORE_TRAITS_VERSION.to_string()],
    )?;
    tx.pragma_update(None, "user_version", MEMORY_SCHEMA_VERSION)?;
    tx.execute(
        "INSERT INTO meta (key, value) VALUES ('store_id', ?1)",
        [store_id],
    )?;
    tx.commit()?;
    Ok(())
}

/// Upgrade an existing memory database inside an active `BEGIN IMMEDIATE` transaction from
/// `version` to [`MEMORY_SCHEMA_VERSION`], taking D214's pre-migration copy first and applying
/// D87's machine-backup exclusion to the copy.
pub(crate) fn migrate_in_tx(
    conn: &Connection,
    path: &Path,
    exclude: bool,
    version: u32,
) -> Result<(), StoreError> {
    if version >= MEMORY_SCHEMA_VERSION {
        return Ok(());
    }
    let copy = crate::migration_copy::copy_before_migration(path, version)?;
    // D87: apply machine-backup exclusion to the pre-migration copy (which holds plaintext
    // `records_fts`) just like the live database.
    let _ = exclusion::apply(&copy, exclude);
    if version < 2 {
        conn.execute_batch(MEMORY_MIGRATE_V1_TO_V2)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    }
    if version < 3 {
        conn.execute_batch(MEMORY_MIGRATE_V2_TO_V3)
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    }
    conn.pragma_update(None, "user_version", MEMORY_SCHEMA_VERSION)
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    Ok(())
}
