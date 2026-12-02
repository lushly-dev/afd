//! [`EmbeddedSpaceAdmin`]: per-space [`umbel_store::StoreAdmin`] implementation for
//! `umbel-store-embedded` (phase 6 specification, sections 3.1, 6.1–6.3).

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use umbel_store::archive::{ArchiveItem, SpaceDigests};
use umbel_store::{
    BackendKind, CheckFinding, CheckReport, CheckSeverity, DocumentStore, FreezeMark, GraphStore,
    IndexShow, KeyAdmin, MemoryChangeTrace, MemoryShow, MemoryStore, ReaderFilter, RetiredMark,
    STORE_TRAITS_VERSION, SearchIndex, SpaceCounts, SpaceShow, SpaceSnapshot, StoreAdmin,
    StoreError,
};

use crate::archive::{
    EmbeddedSpaceSnapshot, import_items, import_items_with_keys, is_memory_empty,
    is_store_tx_empty, space_store_path,
};
use crate::error::Fail;
use crate::memory::keys::{self, KeyfileExport};
use crate::memory::points;
use crate::move_state::{
    check_not_retired, check_not_retired_space, delete_meta_frozen, lock_space_exclusive,
    read_frozen_file, read_meta_frozen, read_meta_retired, read_moved_file, remove_frozen_file,
    sync_dir, write_frozen_file, write_meta_frozen, write_meta_retired, write_moved_file,
};
use crate::{
    DATABASE_FILE, KEYS_FILE, MEMORY_FILE, STORE_DIR, SqliteMemoryStore, SqliteStore, StoreOptions,
    TantivyIndex,
};

/// Embedded per-space administration handle implementing [`StoreAdmin`].
pub struct EmbeddedSpaceAdmin {
    space_dir: PathBuf,
    space: String,
    options: StoreOptions,
    sqlite: Arc<SqliteStore>,
    tantivy: Arc<TantivyIndex>,
    memory: Arc<SqliteMemoryStore>,
}

impl EmbeddedSpaceAdmin {
    /// Create a space admin handle over one opened space's embedded stores.
    #[must_use]
    pub fn new(
        space_dir: PathBuf,
        space: String,
        options: StoreOptions,
        sqlite: Arc<SqliteStore>,
        tantivy: Arc<TantivyIndex>,
        memory: Arc<SqliteMemoryStore>,
    ) -> Self {
        Self {
            space_dir,
            space,
            options,
            sqlite,
            tantivy,
            memory,
        }
    }

    /// Import archive items into an empty embedded space while atomically creating `memory.keys`
    /// from `provided_keys` (used by `store-restore` for cross-backend restores and external
    /// `--keys` files).
    ///
    /// # Errors
    /// Same as [`StoreAdmin::import`], plus [`StoreError::Conflict`] if `memory.keys` already
    /// exists beside the target space.
    pub fn import_with_memory_keys(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
        provided_keys: Option<&KeyfileExport>,
    ) -> Result<(), StoreError> {
        import_items_with_keys(
            &self.space_dir,
            &self.space,
            self.options,
            &self.sqlite,
            &self.memory,
            items,
            provided_keys,
        )
    }

    /// Import archive items, verify any expected post-import digests over a WAL snapshot pinned
    /// BEFORE `meta.import_in_progress` is cleared (rolling back cleanly on mismatch), and return
    /// the post-import heads and computed digests.
    ///
    /// # Errors
    /// Same as [`Self::import_with_memory_keys`], plus [`StoreError::Invalid`] if an expected
    /// digest does not match (after rolling back the target space to empty).
    #[allow(clippy::too_many_arguments)]
    pub fn import_archive_verified(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
        provided_keys: Option<&KeyfileExport>,
        expected_memory_store_id: Option<&str>,
        expected_archive_digest: Option<&umbel_store::ContentHash>,
        expected_content_digest: Option<&umbel_store::ContentHash>,
        compute_archive_digest: bool,
        compute_content_digest: bool,
    ) -> Result<crate::archive::EmbeddedImportReport, StoreError> {
        crate::archive::import_archive_verified(
            &self.space_dir,
            &self.space,
            self.options,
            &self.sqlite,
            &self.memory,
            items,
            provided_keys,
            expected_memory_store_id,
            expected_archive_digest,
            expected_content_digest,
            compute_archive_digest,
            compute_content_digest,
        )
    }

    fn space_counts(&self, reader: &ReaderFilter) -> Result<SpaceCounts, StoreError> {
        let rows = self.sqlite.counts(reader)?;
        let chunks = self.tantivy.count_readable(reader)?;
        Ok(SpaceCounts {
            documents: rows.documents,
            records: rows.records,
            changes: rows.changes,
            chunks,
            nodes: rows.nodes,
            edges: rows.edges,
        })
    }

    fn memory_show(&self) -> Result<MemoryShow, StoreError> {
        let file_len = |p: &Path| std::fs::metadata(p).map_or(0, |m| m.len());
        let db = self.memory.database_path();
        let wal = PathBuf::from(format!("{}-wal", db.display()));
        let keys_path = self.memory.keys_path();
        match self.memory.info() {
            Ok(info) => Ok(MemoryShow {
                provisioned: true,
                head: self.memory.head()?,
                schema_version: Some(info.schema_version),
                database_bytes: info.database_bytes,
                wal_bytes: info.wal_bytes,
                keys_bytes: file_len(&keys_path),
                key_status: self.memory.key_status().ok(),
            }),
            Err(StoreError::NotProvisioned) => Ok(MemoryShow {
                provisioned: false,
                head: 0,
                schema_version: None,
                database_bytes: 0,
                wal_bytes: 0,
                keys_bytes: 0,
                key_status: None,
            }),
            Err(StoreError::KeysMissing | StoreError::KeysMismatch) => Ok(MemoryShow {
                provisioned: true,
                head: self.memory.head()?,
                schema_version: None,
                database_bytes: file_len(&db),
                wal_bytes: file_len(&wal),
                keys_bytes: file_len(&keys_path),
                key_status: self.memory.key_status().ok(),
            }),
            Err(other) => Err(other),
        }
    }
}

impl StoreAdmin for EmbeddedSpaceAdmin {
    fn show(&self, reader: &ReaderFilter, include_totals: bool) -> Result<SpaceShow, StoreError> {
        umbel_store::blocking::check()?;
        check_not_retired_space(&self.space_dir)?;
        let info = self.sqlite.info()?;
        let store_id = self.sqlite.store_id()?;
        let head = self.sqlite.head()?;
        let graph_applied = self.sqlite.applied()?;
        let index_info = self.tantivy.info()?;
        let index_applied = self.tantivy.applied()?;
        let counts = self.space_counts(reader)?;
        let totals = if include_totals {
            Some(self.space_counts(&ReaderFilter::derivation())?)
        } else {
            None
        };
        let memory = self.memory_show()?;
        let frozen = read_frozen_file(&self.space_dir)?;
        Ok(SpaceShow {
            space: self.space.clone(),
            backend: BackendKind::Embedded,
            store_id,
            store_version: STORE_TRAITS_VERSION,
            schema_version: info.schema_version,
            head,
            graph_applied,
            index: IndexShow {
                applied: index_applied,
                schema: index_info.schema_version,
                segments: index_info.segments,
                chunks: index_info.chunks,
                bytes: index_info.bytes,
            },
            database_bytes: info.database_bytes,
            wal_bytes: info.wal_bytes,
            counts,
            totals,
            memory,
            epochs: None,
            frozen,
            retired: None,
            id_cache_size: None,
        })
    }

    fn check(&self) -> Result<CheckReport, StoreError> {
        umbel_store::blocking::check()?;
        check_not_retired_space(&self.space_dir)?;
        let mut findings = Vec::new();

        // 1. SQLite integrity + dense revisions + change log agreement.
        match self.sqlite.integrity_check() {
            Ok(issues) if issues.is_empty() => match check_change_log_consistency(&self.sqlite) {
                Ok(None) => findings.push(finding_pass(
                    "store.sqlite",
                    "SQLite's integrity check passed",
                )),
                Ok(Some(problem)) => findings.push(finding_fail(
                    "store.sqlite",
                    problem,
                    "Restore the store from a store-backup.",
                )),
                Err(error) => findings.push(finding_fail(
                    "store.sqlite",
                    format!("SQLite's change log check failed: {error}"),
                    "Restore the store from a store-backup.",
                )),
            },
            Ok(issues) => findings.push(finding_fail(
                "store.sqlite",
                format!("SQLite reports: {}", issues.join("; ")),
                "Restore the store from a store-backup.",
            )),
            Err(error) => findings.push(finding_fail(
                "store.sqlite",
                format!("SQLite's integrity check could not run: {error}"),
                "Restore the store from a store-backup.",
            )),
        }

        // 2. Tantivy index checksums.
        match self.tantivy.check() {
            Ok(check) if check.damaged.is_empty() => findings.push(finding_pass(
                "store.index",
                "every index segment's checksum is valid",
            )),
            Ok(check) => findings.push(finding_fail(
                "store.index",
                format!(
                    "the index files {} fail their checksum",
                    check.damaged.join(", ")
                ),
                "The index is derived data: run knowledge-index rebuild=true.",
            )),
            Err(error) => findings.push(finding_fail(
                "store.index",
                format!("the index cannot be checked: {error}"),
                "The index is derived data: run knowledge-index rebuild=true.",
            )),
        }

        // 3. Access tables.
        match self.sqlite.access_problems() {
            Ok(problems) if problems.is_empty() => findings.push(finding_pass(
                "store.access",
                "every document, record and change has an access token",
            )),
            Ok(problems) => findings.push(finding_fail(
                "store.access",
                format!("rows without an access token: {}", problems.join(", ")),
                "Restore the store from a store-backup.",
            )),
            Err(error) => findings.push(finding_fail(
                "store.access",
                format!("the access tables cannot be read: {error}"),
                "Restore the store from a store-backup.",
            )),
        }

        // 4. Applied revisions vs head.
        match (
            self.sqlite.head(),
            self.tantivy.applied(),
            self.sqlite.applied(),
        ) {
            (Ok(head), Ok(index), Ok(graph)) if index > head || graph > head => {
                findings.push(finding_fail(
                    "store.revisions",
                    format!(
                        "the index ({index}) or the graph ({graph}) is ahead of the head ({head})"
                    ),
                    "Run knowledge-index rebuild=true; if it persists, restore from a store-backup.",
                ));
            }
            (Ok(head), Ok(index), Ok(graph)) if index < head || graph < head => {
                findings.push(finding_warn(
                    "store.revisions",
                    format!(
                        "the index ({index}) or the graph ({graph}) is behind the head ({head})"
                    ),
                    "Run knowledge-index (or knowledge-refresh) to catch up.",
                ));
            }
            (Ok(head), Ok(_), Ok(_)) => findings.push(finding_pass(
                "store.revisions",
                format!("the index and the graph reflect the head ({head})"),
            )),
            _ => findings.push(finding_fail(
                "store.revisions",
                "the head or an applied revision cannot be read",
                "Run knowledge-index rebuild=true.",
            )),
        }

        // 5. Best-effort WAL checkpoint on document store.
        if let Err(error) = self.sqlite.checkpoint() {
            findings.push(finding_warn(
                "store.checkpoint",
                format!("the checkpoint failed: {error}"),
                "Retry store-check later.",
            ));
        }

        // 6. Memory store checks.
        findings.extend(check_memory(&self.memory));

        Ok(CheckReport { findings })
    }

    fn digest(&self) -> Result<SpaceDigests, StoreError> {
        self.snapshot()?.digests()
    }

    fn snapshot(&self) -> Result<Box<dyn SpaceSnapshot>, StoreError> {
        Ok(Box::new(EmbeddedSpaceSnapshot::open(
            &self.space_dir,
            &self.space,
            self.options,
        )?))
    }

    fn freeze(&self, mark: FreezeMark) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        validate_freeze_mark(&mark)?;
        // Before the lock: the roll-forward is a memory write, which takes it shared.
        self.memory.finish_interrupted()?;
        let _move_lock = lock_space_exclusive(
            &self.space_dir,
            Duration::from_millis(self.options.lock_timeout_ms),
        )?;
        let space_dir = self.space_dir.clone();
        let mem_path = space_dir.join(STORE_DIR).join(MEMORY_FILE);
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        self.sqlite.pool().with_raw(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            check_not_retired(&tx, &space_dir)?;
            if read_meta_frozen(&tx)?.is_some() {
                return Err(StoreError::Frozen.into());
            }
            write_meta_frozen(&tx, &mark)?;
            let mut memory_marked = false;
            if mem_path.is_file() {
                set_memory_frozen(&mem_path, timeout, Some(&mark))?;
                memory_marked = true;
            }
            let finish = write_frozen_file(&space_dir, &mark)
                .map_err(Fail::Store)
                .and_then(|()| tx.commit().map_err(Fail::from));
            if let Err(error) = finish {
                let _ = remove_frozen_file(&space_dir);
                if memory_marked {
                    let _ = set_memory_frozen(&mem_path, timeout, None);
                }
                return Err(error);
            }
            Ok(())
        })
    }

    fn thaw(&self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = lock_space_exclusive(
            &self.space_dir,
            Duration::from_millis(self.options.lock_timeout_ms),
        )?;
        let space_dir = self.space_dir.clone();
        let mem_path = space_dir.join(STORE_DIR).join(MEMORY_FILE);
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);
        self.sqlite.pool().with_raw(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            check_not_retired(&tx, &space_dir)?;
            delete_meta_frozen(&tx)?;
            tx.commit()?;
            Ok(())
        })?;
        // Durable decision in store.sqlite3 is now committed; clear sibling marks (any failure or
        // crash here is healed by `sync_freeze_marker` on next open).
        if mem_path.is_file() {
            set_memory_frozen(&mem_path, timeout, None).map_err(StoreError::from)?;
        }
        remove_frozen_file(&space_dir)?;
        Ok(())
    }

    fn export(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        self.snapshot()?.export(sink)
    }

    fn import(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    ) -> Result<(), StoreError> {
        import_items(
            &self.space_dir,
            &self.space,
            self.options,
            &self.sqlite,
            &self.memory,
            items,
        )
    }

    fn retire(&self, mark: RetiredMark) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        validate_retired_mark(&mark)?;
        let _move_lock = lock_space_exclusive(
            &self.space_dir,
            Duration::from_millis(self.options.lock_timeout_ms),
        )?;
        let space_dir = self.space_dir.clone();
        if let Some(existing) = read_moved_file(&space_dir)?
            && existing.completed
        {
            return Err(StoreError::Retired {
                to: Some(existing.target_backend),
            });
        }
        refuse_links(&space_dir)?;
        let pending = RetiredMark {
            completed: false,
            ..mark
        };
        let mem_path = space_dir.join(STORE_DIR).join(MEMORY_FILE);
        let timeout = Duration::from_millis(self.options.lock_timeout_ms);

        // When this process holds no pinning handle (`EmbeddedSpaceSnapshot` or uncommitted
        // `CheckedWriterSession`), acquire `handle.lock` exclusively BEFORE step 1 so another
        // process pinning `store.sqlite3` or `index/` causes a clean `Busy` without writing
        // `moved.json` or destroying keys.
        let pre_handle_lock = if crate::move_state::has_live_handle_locks(&space_dir) {
            None
        } else {
            Some(crate::move_state::lock_handle_exclusive(
                &space_dir, timeout,
            )?)
        };

        // Step 1: write durable retired mark (completed: false) to store.sqlite3, memory.sqlite3
        // (if provisioned), AND moved.json BEFORE destroying keys or deleting any file.
        if space_store_path(&space_dir).is_file() {
            self.sqlite.pool().with_raw(|conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                write_meta_retired(&tx, &pending)?;
                tx.commit()?;
                Ok(())
            })?;
        }
        if mem_path.is_file() {
            set_memory_retired(&mem_path, timeout, &pending).map_err(StoreError::from)?;
        }
        write_moved_file(&space_dir, &pending)?;
        points::crash("retire-mark");

        // Drop cached handles on this admin's stores before step 3 removes files.
        self.sqlite.pool().close_idle();
        self.memory.reset_cached();
        self.tantivy.close();

        // Steps 2–4: destroy keys, remove data files, mark completed.
        finish_retire_steps(&space_dir, &pending, self.options, pre_handle_lock)
    }

    fn retire_resume(&self) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        retire_dir_resume(&self.space_dir, self.options)
    }

    fn keys(&self) -> Result<Box<dyn KeyAdmin>, StoreError> {
        umbel_store::blocking::check()?;
        Err(StoreError::Unsupported(
            "the embedded backend uses per-record key files, not rotating epochs".to_owned(),
        ))
    }

    fn memory_change_traces(
        &self,
        after: umbel_store::Rev,
        limit: u32,
    ) -> Result<Vec<MemoryChangeTrace>, StoreError> {
        umbel_store::blocking::check()?;
        check_not_retired_space(&self.space_dir)?;
        Ok(self
            .memory
            .change_traces(after, limit)?
            .into_iter()
            .map(|(rev, trace_id, at)| MemoryChangeTrace { rev, trace_id, at })
            .collect())
    }
}

/// Roll an unfinished retire forward for `space_dir` (steps 2–4). Returns `true` if an unfinished
/// retire existed and was completed, `false` otherwise.
///
/// The decision to retire is the mark retire writes first, read from the first database that has
/// its schema: `store.sqlite3`'s `meta`, or `memory.sqlite3`'s once step 3 has deleted that file
/// (a database without its schema, a provision cut short, records nothing). Nothing is destroyed
/// on `moved.json` alone: a pending `moved.json` beside a store that recorded no retirement, or
/// another move's, is refused as `Corrupt` and the store is left as it is.
pub(crate) fn retire_dir_resume(
    space_dir: &Path,
    options: StoreOptions,
) -> Result<bool, StoreError> {
    let _move_lock =
        lock_space_exclusive(space_dir, Duration::from_millis(options.lock_timeout_ms))?;
    let file_mark = read_moved_file(space_dir)?;
    if file_mark.as_ref().is_some_and(|mark| mark.completed) {
        return Ok(false);
    }
    let store_db = space_store_path(space_dir);
    let mem_path = space_dir.join(STORE_DIR).join(MEMORY_FILE);
    // The first database that has its schema decides; one without (a provision cut short
    // before its schema committed) holds nothing and records nothing.
    let mut recorded = None;
    for db in [&store_db, &mem_path] {
        if db.is_file()
            && let Some(decision) = read_retired_mark(db)?
        {
            recorded = Some(decision);
            break;
        }
    }
    let recorded_somewhere = recorded.is_some();
    let decision = recorded.flatten();
    let mark = match (file_mark, decision) {
        (None, None) => return Ok(false),
        (Some(file), Some(decided)) if file.move_id != decided.move_id => {
            return Err(StoreError::Corrupt(
                "moved.json names another move than the store's recorded retirement".to_owned(),
            ));
        }
        (_, Some(decided)) => decided,
        (Some(_), None) if recorded_somewhere => {
            return Err(StoreError::Corrupt(
                "moved.json names a retirement this store never recorded".to_owned(),
            ));
        }
        // Neither database records anything: both are gone, or what is left has no schema.
        // Step 3 had begun (or nothing was ever stored), so the rest is finished from the file.
        (Some(file), None) => file,
    };
    let pending = RetiredMark {
        completed: false,
        ..mark
    };
    write_moved_file(space_dir, &pending)?;
    finish_retire_steps(space_dir, &pending, options, None)?;
    Ok(true)
}

/// `meta.move_retired` of the SQLite database at `path`, read-only: `None` when it has no `meta`
/// table (no schema), `Some(None)` when its `meta` records no retirement.
fn read_retired_mark(path: &Path) -> Result<Option<Option<RetiredMark>>, StoreError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    let has_meta: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
    if !has_meta {
        return Ok(None);
    }
    read_meta_retired(&conn).map(Some).map_err(StoreError::from)
}

/// Refuse to destroy or mark through a symbolic link: the store directory, the index directory,
/// the key file and both databases must be the space's own, so retire never deletes or rewrites outside it.
fn refuse_links(space_dir: &Path) -> Result<(), StoreError> {
    let store_dir = space_dir.join(STORE_DIR);
    for path in [
        store_dir.clone(),
        space_dir.join("index"),
        store_dir.join(KEYS_FILE),
        store_dir.join(DATABASE_FILE),
        store_dir.join(MEMORY_FILE),
    ] {
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(StoreError::Corrupt(format!(
                    "{} is a symbolic link; retire destroys only the space's own files",
                    path.display()
                )));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(StoreError::Io(format!("{}: {e}", path.display()))),
        }
    }
    Ok(())
}

/// Steps 2–4 of section 6.3 retirement:
/// 2. Destroy all live keys in `memory.keys` under `synchronous=EXTRA`, `secure_delete=ON`.
/// 3. Delete all store-owned files under `store/` (including SQLite databases, WAL/SHM, keyfile,
///    and pre-migration copies), `index/`, and `frozen.json`, syncing directories durably.
/// 4. Atomically rewrite `moved.json` with `completed: true`.
fn finish_retire_steps(
    space_dir: &Path,
    mark: &RetiredMark,
    options: StoreOptions,
    pre_handle_lock: Option<crate::move_state::SpaceHandleLock>,
) -> Result<(), StoreError> {
    let store_dir = space_dir.join(STORE_DIR);
    let keys_path = store_dir.join(KEYS_FILE);
    let timeout = Duration::from_millis(options.lock_timeout_ms);
    refuse_links(space_dir)?;

    // Release any open same-process Tantivy, index-writer, or snapshot handles under this space
    // BEFORE waiting on `handle.lock` and before step 2 destroys keys, so same-process handles
    // release their locks cleanly and any other process's live snapshot/writer fails with `Busy`
    // before key destruction or Windows sharing violations (os error 32).
    crate::move_state::close_space_handles(space_dir);
    let _handle_lock = match pre_handle_lock {
        Some(lock) => lock,
        None => crate::move_state::lock_handle_exclusive(space_dir, timeout)?,
    };

    // Step 2: destroy every live key in memory.keys (if present).
    if keys_path.is_file() {
        keys::destroy_all_live(&keys_path, timeout).map_err(StoreError::from)?;
    }
    points::crash("retire-keys");

    // Step 3: remove every store-owned file in `store/` (including pre-migration copies and
    // WAL/SHM/journal siblings) and `index/`, leaving `moved.json` intact. The two databases'
    // main files go first: step 1's marks may live in their `-wal`, so while a main file exists
    // its log does too, and a crash part-way leaves a database that still records the decision.
    remove_if_exists(&store_dir.join(DATABASE_FILE))?;
    remove_if_exists(&store_dir.join(MEMORY_FILE))?;
    if store_dir.is_dir() {
        sync_dir(&store_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
    }
    if store_dir.is_dir() {
        let entries = std::fs::read_dir(&store_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
        for entry in entries {
            let entry =
                entry.map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
            let path = entry.path();
            // `file_type` does not follow links: a link inside `store/` is removed, never its
            // target, and `remove_dir_all` does not follow the links inside a directory.
            let is_dir = entry
                .file_type()
                .map_err(|e| StoreError::Io(format!("{}: {e}", path.display())))?
                .is_dir();
            if is_dir {
                std::fs::remove_dir_all(&path)
                    .map_err(|e| StoreError::Io(format!("{}: {e}", path.display())))?;
            } else {
                remove_if_exists(&path)?;
            }
        }
    }
    let index_dir = space_dir.join("index");
    if index_dir.exists() {
        std::fs::remove_dir_all(&index_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", index_dir.display())))?;
    }
    remove_frozen_file(space_dir)?;
    if store_dir.is_dir() {
        sync_dir(&store_dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", store_dir.display())))?;
    }
    sync_dir(space_dir).map_err(|e| StoreError::Io(format!("{}: {e}", space_dir.display())))?;

    // Step 4: rewrite moved.json with completed = true.
    let done = RetiredMark {
        completed: true,
        ..mark.clone()
    };
    write_moved_file(space_dir, &done)?;
    Ok(())
}

/// Whether `space_dir` has no stored data (no docs/records/changes/graph and no memory rows).
pub(crate) fn is_space_empty(space_dir: &Path) -> Result<bool, StoreError> {
    let store_dir = space_dir.join(STORE_DIR);
    let mem_path = store_dir.join(MEMORY_FILE);
    if mem_path.is_file() && !is_memory_empty(&mem_path, StoreOptions::default())? {
        return Ok(false);
    }
    let db = store_dir.join(DATABASE_FILE);
    if db.is_file() {
        let conn = Connection::open_with_flags(
            &db,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        let has_meta: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
                [],
                |r| r.get(0),
            )
            .map_err(|e| StoreError::from(Fail::Sql(e)))?;
        if has_meta {
            if read_meta_retired(&conn)
                .map_err(StoreError::from)?
                .is_some()
            {
                return Ok(false);
            }
            if !is_store_tx_empty(&conn).map_err(StoreError::from)? {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn check_change_log_consistency(sqlite: &SqliteStore) -> Result<Option<String>, StoreError> {
    sqlite.pool().with(|conn| {
        let (count, min_rev, max_rev): (i64, Option<i64>, Option<i64>) = conn.query_row(
            "SELECT COUNT(*), MIN(rev), MAX(rev) FROM changes",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        if count > 0 && (min_rev != Some(1) || max_rev != Some(count)) {
            return Ok(Some(format!(
                "change revisions are not dense 1..={count} (min={min_rev:?}, max={max_rev:?})"
            )));
        }
        let max = max_rev.unwrap_or(0);
        let ahead_doc: Option<String> = rusqlite::OptionalExtension::optional(conn.query_row(
            "SELECT doc FROM documents WHERE rev > ?1 LIMIT 1",
            [max],
            |r| r.get(0),
        ))?;
        if let Some(doc) = ahead_doc {
            return Ok(Some(format!(
                "document `{doc}` has revision past change log head ({max})"
            )));
        }
        let missing_change: Option<String> =
            rusqlite::OptionalExtension::optional(conn.query_row(
                "SELECT d.doc FROM documents d WHERE NOT EXISTS
             (SELECT 1 FROM changes c WHERE c.rev = d.rev AND c.target = d.doc) LIMIT 1",
                [],
                |r| r.get(0),
            ))?;
        if let Some(doc) = missing_change {
            return Ok(Some(format!(
                "document `{doc}` has no matching change log entry at its revision"
            )));
        }
        // The put that wrote a document's revision logged its content hash, and the write of a
        // record its body's: a log entry that names another hash is not the change it records.
        let wrong_hash: Option<String> = rusqlite::OptionalExtension::optional(conn.query_row(
            "SELECT d.doc FROM documents d JOIN changes c ON c.rev = d.rev AND c.target = d.doc
             WHERE c.kind <> 'put' OR c.content_hash IS NOT d.content_hash
             UNION ALL
             SELECT r.ns || '/' || r.kind || '/' || r.id FROM records r
             JOIN changes c ON c.rev = r.rev AND c.target = r.ns || '/' || r.kind || '/' || r.id
             WHERE c.kind <> 'record' OR c.content_hash IS NOT r.content_hash
             LIMIT 1",
            [],
            |r| r.get(0),
        ))?;
        if let Some(target) = wrong_hash {
            return Ok(Some(format!(
                "`{target}`'s change log entry at its revision names another content hash"
            )));
        }
        Ok(None)
    })
}

fn check_memory(memory: &SqliteMemoryStore) -> Vec<CheckFinding> {
    let mut out = Vec::new();
    let checkpoint = memory.checkpoint();
    let check = match memory.check() {
        Ok(check) => check,
        Err(StoreError::NotProvisioned) => {
            out.push(finding_pass(
                "store.memory",
                "the memory store is not provisioned: nothing has been written to it",
            ));
            return out;
        }
        Err(StoreError::KeysMissing) => {
            out.push(finding_fail(
                "store.memory_keys",
                "MEMORY_KEYS_MISSING: memory.keys does not exist beside memory.sqlite3",
                "Restore memory.keys from your own backup; or, to start empty, stop every process using the space and remove memory.sqlite3 with its -wal and -shm, which loses all memory.",
            ));
            return out;
        }
        Err(StoreError::KeysMismatch) => {
            out.push(finding_fail(
                "store.memory_keys",
                "MEMORY_KEYS_MISMATCH: memory.keys does not belong to memory.sqlite3",
                "Put back the memory.keys that belongs to this memory.sqlite3; or restore memory.sqlite3. Never remove either file while you want its memory.",
            ));
            return out;
        }
        Err(error) => {
            out.push(finding_fail(
                "store.memory",
                format!("the memory store cannot be checked: {error}"),
                "Restore memory.sqlite3 from a store-backup, beside its memory.keys.",
            ));
            return out;
        }
    };
    out.push(if check.integrity.is_empty() {
        finding_pass(
            "store.memory",
            "SQLite's integrity check of memory.sqlite3 passed",
        )
    } else {
        finding_fail(
            "store.memory",
            format!(
                "SQLite reports on memory.sqlite3: {}",
                check.integrity.join("; ")
            ),
            "Restore memory.sqlite3 from a store-backup, beside its memory.keys.",
        )
    });
    out.push(if check.keys_integrity.is_empty() {
        finding_pass(
            "store.memory_keys",
            format!(
                "memory.keys belongs to this database and passes its integrity check; {} orphan key(s), {} unsettled marker(s)",
                check.orphans, check.unsettled
            ),
        )
    } else {
        finding_fail(
            "store.memory_keys",
            format!("SQLite reports on memory.keys: {}", check.keys_integrity.join("; ")),
            "Restore memory.keys from your own backup.",
        )
    });
    let counts_agree = check.indexed == check.derived && check.indexed == check.fts_rows;
    out.push(match (&check.fts, counts_agree) {
        (None, true) => finding_pass(
            "store.memory_index",
            format!(
                "the lexical lane holds the {} indexed record(s)",
                check.indexed
            ),
        ),
        (Some(error), _) => finding_fail(
            "store.memory_index",
            format!("FTS5's integrity check fails: {error}"),
            "Run memory-reindex: the lexical lane is rebuilt from the sealed records.",
        ),
        (None, false) => finding_fail(
            "store.memory_index",
            format!(
                "indexed records ({}), derived rows ({}) and index rows ({}) differ",
                check.indexed, check.derived, check.fts_rows
            ),
            "Run memory-reindex: the lexical lane is rebuilt from the sealed records.",
        ),
    });
    out.push(if check.access.is_empty() {
        finding_pass(
            "store.memory_access",
            "every memory record and change has an access token",
        )
    } else {
        finding_fail(
            "store.memory_access",
            format!("rows without an access token: {}", check.access.join(", ")),
            "Restore memory.sqlite3 from a store-backup.",
        )
    });
    let unreadable = check.absent.len() + check.seal_invalid.len();
    out.push(if unreadable > 0 || !check.not_indexed.is_empty() {
        finding_fail(
            "store.memory_rows",
            format!(
                "records that do not open: {} with no key entry (MEMORY_KEY_ABSENT), {} whose seal fails (MEMORY_SEAL_INVALID), {} not indexed",
                check.absent.len(),
                check.seal_invalid.len(),
                check.not_indexed.len()
            ),
            "Restore memory.keys from your own backup, or forget the records that do not open.",
        )
    } else if !check.marked.is_empty() {
        finding_warn(
            "store.memory_rows",
            format!(
                "{} record(s) whose key was destroyed still have rows: a file-level copy was put back",
                check.marked.len()
            ),
            "Run memory-reindex, which removes them and their plaintext index rows.",
        )
    } else if check.unsettled > 0 {
        finding_warn(
            "store.memory_rows",
            format!("{} erasure(s) have not finished their checkpoint", check.unsettled),
            "Close the processes holding the space and run store-check again; the next memory write retries too.",
        )
    } else {
        finding_pass("store.memory_rows", "every memory record opens under its key")
    });
    if let Err(error) = checkpoint {
        out.push(finding_warn(
            "store.memory_checkpoint",
            format!("the memory checkpoint failed: {error}"),
            "Retry store-check later.",
        ));
    }
    out
}

fn set_memory_frozen(
    mem_path: &Path,
    timeout: Duration,
    mark: Option<&FreezeMark>,
) -> Result<(), Fail> {
    let mut conn = crate::memory::pool::connect(mem_path, timeout)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let has_meta: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
        [],
        |r| r.get(0),
    )?;
    if has_meta {
        match mark {
            Some(m) => write_meta_frozen(&tx, m)?,
            None => delete_meta_frozen(&tx)?,
        }
    }
    tx.commit()?;
    Ok(())
}

fn set_memory_retired(mem_path: &Path, timeout: Duration, mark: &RetiredMark) -> Result<(), Fail> {
    let mut conn = crate::memory::pool::connect(mem_path, timeout)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let has_meta: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta')",
        [],
        |r| r.get(0),
    )?;
    if has_meta {
        write_meta_retired(&tx, mark)?;
    }
    tx.commit()?;
    Ok(())
}

fn remove_if_exists(path: &Path) -> Result<(), StoreError> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(StoreError::Io(format!("{}: {error}", path.display()))),
    }
}

fn validate_freeze_mark(mark: &FreezeMark) -> Result<(), StoreError> {
    if mark.move_id.is_empty() || mark.target_backend.is_empty() || mark.frozen_at.is_empty() {
        return Err(StoreError::invalid(
            "freeze mark requires non-empty moveId, targetBackend and frozenAt",
        ));
    }
    Ok(())
}

fn validate_retired_mark(mark: &RetiredMark) -> Result<(), StoreError> {
    if mark.move_id.is_empty() || mark.target_backend.is_empty() || mark.retired_at.is_empty() {
        return Err(StoreError::invalid(
            "retired mark requires non-empty moveId, targetBackend and retiredAt",
        ));
    }
    Ok(())
}

fn finding_pass(id: &str, message: impl Into<String>) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Pass,
        message: message.into(),
        suggestion: None,
    }
}

fn finding_warn(id: &str, message: impl Into<String>, suggestion: &str) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Warn,
        message: message.into(),
        suggestion: Some(suggestion.to_owned()),
    }
}

fn finding_fail(id: &str, message: impl Into<String>, suggestion: &str) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Fail,
        message: message.into(),
        suggestion: Some(suggestion.to_owned()),
    }
}
