//! Opening the database, its pragmas, its schema and a small pool of connections.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use umbel_store::StoreError;

use crate::error::{Fail, map_sql};
use crate::idle::Idle;
use crate::schema::{
    CHANGE_PRINCIPAL_BACKFILL, CHANGE_PRINCIPAL_SCHEMA, CHARGES_BACKFILL, CHARGES_SCHEMA,
    HELD_SCHEMA, LANE_SCHEMA, POSTINGS_BACKFILL, POSTINGS_SCHEMA, SCHEMA, SCHEMA_VERSION,
};

/// How many idle connections the pool keeps.
const MAX_IDLE: usize = 8;

/// Backend settings from `[store]` in `umbel.toml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StoreOptions {
    /// How long a lock wait may last before the call answers `Busy`
    /// (`store.lock_timeout_ms`, default 5000).
    pub lock_timeout_ms: u64,
}

impl Default for StoreOptions {
    fn default() -> Self {
        Self {
            lock_timeout_ms: 5000,
        }
    }
}

/// The connections of one database file. Every connection has the same pragmas; reads use one
/// statement or one short transaction and never wait on a writer (WAL), writes use
/// `BEGIN IMMEDIATE` and wait at most the lock timeout.
pub(crate) struct Pool {
    space_dir: PathBuf,
    path: PathBuf,
    timeout: Duration,
    /// Idle connections; on Windows, under a lease a step that deletes files closes (#4520).
    idle: Idle<Connection>,
    /// Store identifier pinned when this pool opened so retained handles cannot write into a
    /// Space slug this pool serves (used for move-record authentication, `#265`).
    space: String,
    /// Open-time `move.json` `moveId` (`None` when `move.json` was absent at open, D240).
    bound_move_id: Option<String>,
    /// Open-time `store.sqlite3` `meta.store_id` (section 6.3).
    bound_store_id: Option<String>,
    /// Optional cryptographic move-record verifier (`#265`, `#266`).
    move_record_verifier: Option<crate::MoveRecordVerifier>,
    /// The host's cap on threads at work on its stores at once, when it sets one.
    limit: Option<crate::ConnectionLimit>,
}

impl Pool {
    /// Open (creating when new) the database at `path` for `space`: WAL, the schema, the version
    /// check. Several processes may do this at once.
    ///
    /// Canonical lock order: acquires `move.lock` shared (unless `lock_already_held`), then
    /// `ConnectionLimit`, then crosses `move_gate::check_unlocked` before creating directories or
    /// opening SQLite, then initializes and re-checks the gate on the opened connection.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn open(
        space_dir: PathBuf,
        path: PathBuf,
        space: &str,
        options: StoreOptions,
        limit: Option<crate::ConnectionLimit>,
        verifier: Option<crate::MoveRecordVerifier>,
        purpose: crate::move_gate::GatePurpose<'_>,
        lock_already_held: bool,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if !lock_already_held {
            let _ = crate::move_gate::recover_and_check_open(
                &space_dir,
                space,
                options,
                limit.as_ref(),
                verifier.as_ref(),
                purpose,
            )?;
        }
        let timeout = Duration::from_millis(options.lock_timeout_ms);
        let _move_lock = if lock_already_held {
            None
        } else {
            Some(crate::move_state::lock_space_shared(&space_dir, timeout)?)
        };
        let turn = crate::limit::enter(limit.as_ref(), timeout)?;
        let pre_ctx = crate::move_gate::GateContext::new(
            &space_dir,
            space,
            timeout,
            limit.as_ref(),
            verifier.as_ref(),
        );
        let pre_state = crate::move_gate::check_unlocked(&pre_ctx, purpose)?;
        // Never allow an administrative open between Step A (`move.json` `copying`) and Step B
        // (`store.sqlite3` init with `mv:` store_id) to create an ordinary random `store_id` DB
        // that would strand the target (`R7 #1`).
        if matches!(
            pre_state,
            crate::move_gate::MoveState::TargetPreSwitch { .. }
        ) && crate::move_state::read_db_meta_unlocked(
            &space_dir,
            crate::DATABASE_FILE,
            timeout,
            crate::move_state::read_store_id,
        )?
        .flatten()
        .is_none()
        {
            return Err(StoreError::Busy);
        }
        if let Some(parent) = path.parent() {
            crate::files::ensure_dir_private(parent)
                .map_err(|e| StoreError::Io(format!("{}: {e}", parent.display())))?;
        }
        // On Windows, create/narrow the file's protected owner-only DACL before SQLite opens it.
        // On Unix, avoid opening and closing a separate descriptor for an existing `store.sqlite3`,
        // because closing any FD for that inode releases process-wide POSIX `fcntl` locks held by
        // another pool in the same process (`opened_file.rs`).
        #[cfg(windows)]
        crate::files::ensure_file_private(&path)
            .map_err(|e| StoreError::Io(format!("{}: {e}", path.display())))?;
        // Its identity is the file this first connection opened (`crate::idle`).
        let idle = Idle::for_file(&space_dir, crate::DATABASE_FILE, MAX_IDLE, timeout);
        let mut conn = idle
            .connect(|| connect(&path, timeout))
            .map_err(StoreError::from)?;
        initialise(&mut conn, &space_dir, &path, space, timeout).map_err(StoreError::from)?;
        let post_ctx = crate::move_gate::GateContext::new(
            &space_dir,
            space,
            timeout,
            limit.as_ref(),
            verifier.as_ref(),
        )
        .with_store_file(&conn, idle.file());
        let post_state = crate::move_gate::check_unlocked(&post_ctx, purpose)?;
        let bound_move_id = match post_state.space_binding() {
            crate::move_state::SpaceBinding::Bound { move_id, .. } => move_id,
            _ => None,
        };
        let bound_store_id = crate::move_state::read_store_id(&conn).map_err(StoreError::from)?;
        drop(turn);
        // Kept under `move.lock`, which a lease needs (`crate::idle`).
        idle.put(conn);
        drop(_move_lock);
        Ok(Self {
            space_dir,
            path,
            timeout,
            idle,
            space: space.to_owned(),
            bound_move_id,
            bound_store_id,
            move_record_verifier: verifier,
            limit,
        })
    }

    /// Attach a move-record verifier used by ordinary reads, writes, and public imports (`#265`).
    pub(crate) fn set_move_record_verifier(&mut self, verifier: crate::MoveRecordVerifier) {
        self.move_record_verifier = Some(verifier);
    }

    /// Return the configured move-record verifier, if any.
    pub(crate) fn move_record_verifier(&self) -> Option<&crate::MoveRecordVerifier> {
        self.move_record_verifier.as_ref()
    }

    /// Return the configured connection limit, if any.
    pub(crate) fn limit(&self) -> Option<&crate::ConnectionLimit> {
        self.limit.as_ref()
    }

    fn doc_binding(&self) -> crate::move_state::SpaceBinding {
        crate::move_state::SpaceBinding::Bound {
            move_id: self.bound_move_id.clone(),
            store_db_id: self.bound_store_id.clone(),
            memory_db_id: None,
        }
    }

    /// The `move.json` `move_id` captured when this pool opened (`None` if absent).
    pub(crate) fn bound_move_id(&self) -> Option<&str> {
        self.bound_move_id.as_deref()
    }

    /// Drop any cached idle connections (used before unlinking database files on retirement).
    pub(crate) fn close_idle(&self) {
        self.idle.clear();
    }

    /// If `store.sqlite3` has been unlinked (for example after retirement deleted `store/`),
    /// cross `move_gate` before `with_raw` tries to open the missing file so `Retired` / `Corrupt`
    /// / `Unavailable` / `Busy` is returned instead of an `Io` error.
    fn check_gate_if_db_missing(
        &self,
        purpose: crate::move_gate::GatePurpose<'_>,
    ) -> Result<(), StoreError> {
        if !crate::admin::is_file_checked(&self.path)? {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            );
            crate::move_gate::check_unlocked(&ctx, purpose)?;
            return Err(StoreError::Busy);
        }
        Ok(())
    }

    /// Run `work` on a pooled connection after crossing `move_gate` (`Reader`) under the shared
    /// space lock so neither active imports nor unswitched/tampered move targets are visible.
    pub(crate) fn with<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.timeout)?;
        let binding = self.doc_binding();
        let purpose = crate::move_gate::GatePurpose::Reader {
            binding: Some(&binding),
            doc_only: true,
        };
        self.check_gate_if_db_missing(purpose)?;
        self.with_raw(|conn| {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .with_store_file(conn, self.idle.file());
            crate::move_gate::check_unlocked(&ctx, purpose)?;
            work(conn)
        })
    }

    /// Like [`Self::with`], assuming the caller already holds `move.lock` shared (used by
    /// `EmbeddedBackend::open_space_in_inner` so one shared lock keeps the incarnation stable
    /// across constructing documents, index, and memory handles).
    pub(crate) fn with_locked<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        let binding = self.doc_binding();
        let purpose = crate::move_gate::GatePurpose::Reader {
            binding: Some(&binding),
            doc_only: true,
        };
        self.check_gate_if_db_missing(purpose)?;
        self.with_raw(|conn| {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .with_store_file(conn, self.idle.file());
            crate::move_gate::check_unlocked(&ctx, purpose)?;
            work(conn)
        })
    }

    /// Authenticate any bound `meta.move_record` (structural checks + MAC) for pre-switch
    /// administrative opens through `move_gate` (`AdminOpen`), assuming the caller already holds
    /// `move.lock` shared.
    pub(crate) fn check_admin_move_record_authenticated_locked(&self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        self.check_gate_if_db_missing(crate::move_gate::GatePurpose::AdminOpen)?;
        self.with_raw(|conn| {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .with_store_file(conn, self.idle.file());
            crate::move_gate::check_unlocked(&ctx, crate::move_gate::GatePurpose::AdminOpen)?;
            Ok(())
        })
    }

    /// Like [`Self::with`], crossing `move_gate` (`AdminRead`) so administrative verification
    /// (`EmbeddedSpaceAdmin::check`) can inspect an authenticated unswitched move target.
    pub(crate) fn with_admin<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.timeout)?;
        self.check_gate_if_db_missing(crate::move_gate::GatePurpose::AdminRead)?;
        self.with_raw(|conn| {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .with_store_file(conn, self.idle.file());
            crate::move_gate::check_unlocked(&ctx, crate::move_gate::GatePurpose::AdminRead)?;
            work(conn)
        })
    }

    /// The `store_id` captured when this pool opened.
    pub(crate) fn bound_store_id(&self) -> Option<&str> {
        self.bound_store_id.as_deref()
    }

    /// Run a write closure inside a `BEGIN IMMEDIATE` transaction, holding the shared space move
    /// lock across `move_gate` (`Writer`) and the SQLite connection lifetime so retirement cannot
    /// delete `store.sqlite3` and let a delayed writer recreate it.
    pub(crate) fn write_tx<T>(
        &self,
        work: impl FnOnce(rusqlite::Transaction<'_>) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.timeout)?;
        let binding = self.doc_binding();
        let purpose = crate::move_gate::GatePurpose::Writer {
            binding: Some(&binding),
            allow_import_in_progress: false,
            doc_only: true,
        };
        self.check_gate_if_db_missing(purpose)?;
        self.with_raw(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            )
            .with_store_file(&tx, self.idle.file());
            crate::move_gate::check_unlocked(&ctx, purpose)?;
            work(tx)
        })
    }

    /// Run `work` on a pooled connection without checking move state (for `StoreAdmin` freeze,
    /// thaw, retire, and import which inspect move state inside their own transactions).
    pub(crate) fn with_raw<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, Fail>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        let _turn = crate::limit::enter(self.limit.as_ref(), self.timeout)?;
        let mut conn = match self.idle.take() {
            Some(conn) => conn,
            None => self
                .idle
                .connect(|| connect(&self.path, self.timeout))
                .map_err(StoreError::from)?,
        };
        let result = work(&mut conn);
        if result.is_ok() {
            self.idle.put(conn);
        }
        result.map_err(StoreError::from)
    }

    /// The space directory (`state/spaces/<space>`).
    pub(crate) fn space_dir(&self) -> &Path {
        &self.space_dir
    }

    /// The database file.
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// `store.lock_timeout_ms`.
    pub(crate) fn timeout(&self) -> Duration {
        self.timeout
    }
}

/// `wal_checkpoint(TRUNCATE)` on `conn`, outside any transaction. With `wait` it waits for
/// readers and writers as long as the lock timeout allows; without it, not at all. Answers
/// whether the write-ahead log is now empty: `false` when a reader holds it or a lock was busy.
pub(crate) fn truncate_wal(conn: &Connection, wait: bool, timeout: Duration) -> Result<bool, Fail> {
    if !wait {
        crate::busy::set_busy_timeout(conn, Duration::ZERO)?;
    }
    let result = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        row.get::<_, i64>(0)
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

/// One connection with the backend's pragmas (section 3.2): `synchronous=FULL` (decision traces
/// must survive power loss), `foreign_keys=ON`, `secure_delete=ON` (phase 4 section 9.1: a
/// replaced or deleted row's bytes are overwritten, as the memory store's and the key file's
/// are, so a redacted proposal leaves no copy in a freed page), a bounded busy timeout and, on
/// macOS, full fsync, because `synchronous=FULL` alone does not flush the drive's cache there.
pub(crate) fn connect(path: &Path, timeout: Duration) -> Result<Connection, Fail> {
    let conn = Connection::open(path)?;
    crate::busy::set_busy_timeout(&conn, timeout)?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    // `PRAGMA secure_delete = ON` answers the new value as a row, which `pragma_update` refuses.
    conn.query_row("PRAGMA secure_delete = ON", [], |row| row.get::<_, i64>(0))?;
    conn.pragma_update(None, "synchronous", "FULL")?;
    if cfg!(target_os = "macos") {
        conn.pragma_update(None, "fullfsync", "ON")?;
        conn.pragma_update(None, "checkpoint_fullfsync", "ON")?;
    }
    Ok(conn)
}

/// Switch to WAL, then create, migrate or check the schema under a write transaction, so two
/// processes opening a fresh store, or one at an earlier version, at once do not both write it.
/// A store at an earlier version is copied beside itself under that lock before it is migrated
/// (D214); when the copy fails, nothing is migrated and the open fails.
pub(crate) fn initialise(
    conn: &mut Connection,
    space_dir: &Path,
    path: &Path,
    space: &str,
    timeout: Duration,
) -> Result<(), Fail> {
    initialise_inner(conn, space_dir, path, space, timeout, false, None)
}

pub(crate) fn initialise_for_move_target(
    conn: &mut Connection,
    space_dir: &Path,
    path: &Path,
    space: &str,
    initial_store_id: &str,
    timeout: Duration,
) -> Result<(), Fail> {
    initialise_inner(
        conn,
        space_dir,
        path,
        space,
        timeout,
        true,
        Some(initial_store_id),
    )
}

fn initialise_inner(
    conn: &mut Connection,
    space_dir: &Path,
    path: &Path,
    space: &str,
    timeout: Duration,
    allow_moved_file: bool,
    initial_store_id: Option<&str>,
) -> Result<(), Fail> {
    let deadline = Instant::now() + timeout;
    loop {
        // `journal_mode` is persistent; switching needs a brief exclusive lock, which another
        // process opening at the same moment can hold past the busy handler.
        match conn.query_row("PRAGMA journal_mode=WAL", [], |row| row.get::<_, String>(0)) {
            Ok(_) => break,
            Err(error)
                if matches!(map_sql(&error), StoreError::Busy) && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(2));
            }
            Err(error) => return Err(error.into()),
        }
    }
    let version = user_version(conn)?;
    if version > SCHEMA_VERSION {
        return Err(StoreError::VersionUnsupported {
            found: version,
            supported: SCHEMA_VERSION,
        }
        .into());
    }
    if version < SCHEMA_VERSION {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version = user_version(&tx)?;
        if version > SCHEMA_VERSION {
            return Err(StoreError::VersionUnsupported {
                found: version,
                supported: SCHEMA_VERSION,
            }
            .into());
        }
        if version > 0 && version < SCHEMA_VERSION {
            crate::migration_copy::copy_before_migration(path, version)?;
        }
        if version == 0 {
            tx.execute_batch(SCHEMA)?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES ('space', ?1)",
                [space],
            )?;
            // Write `meta.store_id` INSIDE the schema-creation transaction so a move target
            // (`mv:<moveId>:<rand>`) never exists on disk with an ordinary random `store_id`
            // across a crash window (R7 #1).
            let store_id = match initial_store_id {
                Some(forced) => forced.to_owned(),
                None => crate::move_state::random_hex_128()?,
            };
            crate::move_state::write_store_id(&tx, &store_id)?;
        }
        if version < 2 {
            // Schema version 2 (records host specification, section 5.1): the record lane's
            // tables, in the opening transaction of a new store and of a store at version 1,
            // whose own tables and rows are left as they are. The traits version is set, not
            // inserted: a version 1 store already records the one it was created under.
            tx.execute_batch(LANE_SCHEMA)?;
            for (key, value) in [
                (
                    "store_traits_version",
                    umbel_store::STORE_TRAITS_VERSION.to_string(),
                ),
                (
                    "lane_normalisation",
                    umbel_store::lane::NORMALISATION_VERSION.to_string(),
                ),
            ] {
                tx.execute(
                    "INSERT INTO meta (key, value) VALUES (?1, ?2)
                     ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                    [key, value.as_str()],
                )?;
            }
        }
        if version < 3 {
            // Schema version 3: which documents the host held to their files. A store at
            // version 1 or 2 gains the table empty: none of its documents was held, so none
            // is the person's own by collection until the host holds it
            // (`store-documents-hold`, or the next put of an own collection's document).
            tx.execute_batch(HELD_SCHEMA)?;
        }
        if version < 4 {
            // Schema version 4: each declared kind's count of postings, which a match compares
            // with its bound (records host specification, section 8.2). A store at version 2 or
            // 3 has it counted here, once, from its lane; a new store has no kind to count.
            tx.execute_batch(POSTINGS_SCHEMA)?;
            tx.execute_batch(POSTINGS_BACKFILL)?;
        }
        if version < 5 {
            // Schema version 5 (D212): the principal each declared record is charged to. A store
            // at version 2 to 4 has its records charged here, once, from their envelopes.
            tx.execute_batch(CHARGES_SCHEMA)?;
            tx.execute_batch(CHARGES_BACKFILL)?;
        }
        if version < 6 {
            // Schema version 6 (#3406): the effective principal that wrote each change row, so a
            // sealed caller sees only its own writes' trace ids.
            tx.execute_batch(CHANGE_PRINCIPAL_SCHEMA)?;
            tx.execute_batch(CHANGE_PRINCIPAL_BACKFILL)?;
        }
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        if initial_store_id.is_some() {
            crate::memory::points::crash("init-move-target-before-commit");
        }
        tx.commit()?;
    }
    let stored: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key = 'space'", [], |row| {
            row.get(0)
        })
        .optional()?;
    match stored {
        Some(stored) if stored == space => {}
        Some(stored) => {
            return Err(StoreError::invalid(format!(
                "this store belongs to space `{stored}`, not `{space}`"
            ))
            .into());
        }
        None => {
            return Err(StoreError::Corrupt("the store has no space recorded".to_owned()).into());
        }
    }
    if let Some(expected) = initial_store_id {
        let actual = crate::move_state::read_store_id(conn)?;
        if actual.as_deref() != Some(expected) {
            return Err(StoreError::Corrupt(format!(
                "move target store.sqlite3 meta.store_id disagrees with `{expected}`"
            ))
            .into());
        }
    } else {
        crate::move_state::ensure_store_id(conn)?;
    }
    if !allow_moved_file {
        crate::move_state::sync_freeze_marker(conn, space_dir)?;
    }
    Ok(())
}

fn user_version(conn: &Connection) -> Result<u32, Fail> {
    Ok(conn.query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))?)
}
