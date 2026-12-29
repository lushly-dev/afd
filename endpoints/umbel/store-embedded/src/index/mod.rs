//! `SearchIndex` on tantivy (phase 2 sections 3.1, 3.2 and 8.1; phase 6 D139): thin wrapper over
//! [`umbel_store_lexical::LexicalIndex`] backed by tantivy's `MmapDirectory` under `index/v3/`
//! (with cross-process `.managed.json` and `meta.json` guards on Windows).

#[cfg(windows)]
mod directory;

use std::path::{Path, PathBuf};
#[cfg(not(windows))]
use std::sync::RwLock;
#[cfg(windows)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use tantivy::directory::MmapDirectory;
use umbel_store::{
    ChunkHit, IndexChunk, IndexQuery, IndexWriterSession, ReaderFilter, Rev, SearchIndex,
    StoreError,
};
pub use umbel_store_lexical::{
    IndexCheck, IndexInfo, LexicalIndex, MetaLock, RETIRED_DIRS, SCHEMA_DIR as INDEX_SCHEMA_DIR,
};

use crate::StoreOptions;

/// The directory under a space's state directory (`index/v3/`; the `v3` is the schema version).
const INDEX_DIR: &str = "index";

/// The file in the index directory whose lock keeps reading `meta.json` apart from replacing it.
#[cfg(windows)]
const META_GUARD_FILE: &str = ".umbel-meta.lock";

/// Keeps reading an index's metadata apart from replacing it, on Windows, across threads,
/// handles and processes: an open file can make replacement fail with "access denied".
#[cfg(windows)]
struct WindowsMetaLock {
    path: PathBuf,
}

#[cfg(windows)]
impl MetaLock for WindowsMetaLock {
    fn reading(&self) -> Result<Box<dyn Send>, StoreError> {
        lock_file(&self.path, false)
            .map(|file| Box::new(file) as Box<dyn Send>)
            .map_err(|e| StoreError::Io(format!("{}: {e}", self.path.display())))
    }

    fn writing(&self) -> Result<Box<dyn Send>, StoreError> {
        lock_file(&self.path, true)
            .map(|file| Box::new(file) as Box<dyn Send>)
            .map_err(|e| StoreError::Io(format!("{}: {e}", self.path.display())))
    }
}

/// A lock on the file at `path`, created if missing, held until the file is closed: alone when
/// `exclusive`, otherwise shared. It waits as long as the holders do.
#[cfg(windows)]
pub(super) fn lock_file(path: &Path, exclusive: bool) -> std::io::Result<std::fs::File> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    if exclusive {
        file.lock()?;
    } else {
        file.lock_shared()?;
    }
    Ok(file)
}

#[cfg_attr(not(windows), allow(unused_variables))]
fn meta_lock(dir: &Path) -> Arc<dyn MetaLock> {
    #[cfg(windows)]
    {
        Arc::new(WindowsMetaLock {
            path: dir.join(META_GUARD_FILE),
        })
    }
    #[cfg(not(windows))]
    {
        Arc::new(umbel_store_lexical::NoopMetaLock)
    }
}

/// Shared slot holding the underlying [`LexicalIndex`] on Unix so retirement can release open
/// directory mmaps and file handles in the same process before unlinking `index/`. On Windows,
/// each operation opens and drops a fresh [`LexicalIndex`] under the shared move lock so an idle
/// process never retains mapped segment files that would block another process from retiring the
/// space.
struct IndexSlot {
    dir: PathBuf,
    lock_timeout: Duration,
    #[cfg(not(windows))]
    lexical: RwLock<Option<LexicalIndex>>,
    #[cfg(windows)]
    prefix_terms_visited: AtomicU64,
}

impl IndexSlot {
    fn open_lexical(&self) -> Result<LexicalIndex, StoreError> {
        let directory = MmapDirectory::open(&self.dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", self.dir.display())))?;
        let meta = meta_lock(&self.dir);
        #[cfg(windows)]
        {
            LexicalIndex::open_versioned(
                directory::GuardedDirectory::new(directory, &self.dir),
                self.lock_timeout,
                meta,
            )
        }
        #[cfg(not(windows))]
        {
            LexicalIndex::open_versioned(directory, self.lock_timeout, meta)
        }
    }

    /// The open index, kept between calls; Windows opens one per call (`with_open_locked`).
    #[cfg(not(windows))]
    fn with_open<T>(
        &self,
        work: impl FnOnce(&LexicalIndex) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        {
            let guard = self
                .lexical
                .read()
                .map_err(|_| StoreError::Io("index handle lock poisoned".to_owned()))?;
            if let Some(lexical) = guard.as_ref() {
                return work(lexical);
            }
        }
        let mut guard = self
            .lexical
            .write()
            .map_err(|_| StoreError::Io("index handle lock poisoned".to_owned()))?;
        let lexical = match guard.as_ref() {
            Some(lexical) => lexical,
            None => {
                let opened = self.open_lexical()?;
                guard.insert(opened)
            }
        };
        work(lexical)
    }

    fn with_open_locked<T>(
        &self,
        work: impl FnOnce(&LexicalIndex) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        #[cfg(windows)]
        {
            let lexical = self.open_lexical()?;
            let result = work(&lexical);
            self.prefix_terms_visited
                .fetch_add(lexical.prefix_terms_visited(), Ordering::AcqRel);
            drop(lexical);
            result
        }
        #[cfg(not(windows))]
        {
            self.with_open(work)
        }
    }

    fn close(&self) {
        #[cfg(not(windows))]
        if let Ok(mut guard) = self.lexical.write() {
            *guard = None;
        }
    }
}

impl crate::move_state::CloseHandle for IndexSlot {
    fn close_handles(&self) {
        self.close();
    }
}

/// One space's embedded lexical index.
///
/// Read operations check `moved.json` and the space's SQLite retirement marks read-only so a
/// source retired during a move stops serving as soon as `meta.move_retired` commits, even before
/// `moved.json` is written.
pub struct TantivyIndex {
    space_dir: PathBuf,
    space: String,
    dir: PathBuf,
    slot: Arc<IndexSlot>,
    lock_timeout: Duration,
    /// Space incarnation binding pinned when this handle was opened so retained writers and
    /// readers cannot touch a replacement store after a move switches or retires this path.
    binding: crate::move_state::SpaceBinding,
    /// Shared host connection cap (`store.max_connections`, D204) entered around read-only SQLite
    /// mark probes on `store.sqlite3`.
    limit: Option<crate::limit::ConnectionLimit>,
    /// Optional cryptographic move-record verifier enforced on ordinary reads/writes (`#265`).
    move_record_verifier: Option<crate::MoveRecordVerifier>,
}

struct WriterState {
    session: Box<dyn IndexWriterSession>,
    _handle_lock: crate::move_state::SpaceHandleLock,
}

struct WriterSlot {
    state: Mutex<Option<WriterState>>,
}

impl WriterSlot {
    fn close(&self) {
        if let Ok(mut guard) = self.state.lock()
            && let Some(mut state) = guard.take()
        {
            state.session.abort();
        }
    }
}

impl crate::move_state::CloseHandle for WriterSlot {
    fn close_handles(&self) {
        self.close();
    }
    fn is_active(&self) -> bool {
        self.state.lock().map(|g| g.is_some()).unwrap_or(true)
    }
}

/// The index's writer lock held for a physical backup ([`TantivyIndex::writer_for_backup`]): while
/// it stands no indexer commits or merges, and it cannot change the index itself. It never outlives
/// the guard it was given under.
pub struct IndexBackupLock<'guard> {
    slot: Arc<WriterSlot>,
    _guard: &'guard crate::move_state::SpaceBackupGuard,
}

impl Drop for IndexBackupLock<'_> {
    fn drop(&mut self) {
        self.slot.close();
    }
}

/// A writer session that checks the space's freeze and retire marks before each change, registers
/// with `move_state` so same-process retirement releases its Tantivy writer and lock files before
/// unlinking `index/`, and holds `handle.lock` shared so cross-process retirement answers `Busy`
/// rather than destroying keys while the writer still pins index files.
struct CheckedWriterSession {
    space_dir: PathBuf,
    space: String,
    slot: Arc<WriterSlot>,
    lock_timeout: Duration,
    move_guard: Option<(String, String)>,
    binding: crate::move_state::SpaceBinding,
    limit: Option<crate::limit::ConnectionLimit>,
    move_record_verifier: Option<crate::MoveRecordVerifier>,
}

impl CheckedWriterSession {
    fn check_writer_allowed(&self) -> Result<(), StoreError> {
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.lock_timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        if let Some((ref move_id, ref store_id)) = self.move_guard {
            let allowed = [crate::move_gate::MoveRecordState::Copying];
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::MoveTarget {
                    expected_move_id: move_id,
                    expected_store_id: store_id,
                    allowed_states: &allowed,
                    for_write: true,
                },
            )?;
        } else {
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::IndexWriter {
                    binding: &self.binding,
                },
            )?;
        }
        Ok(())
    }
}

impl CheckedWriterSession {
    fn with_session<T>(
        &self,
        work: impl FnOnce(&mut dyn IndexWriterSession) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let mut guard = self
            .slot
            .state
            .lock()
            .map_err(|_| StoreError::Io("index writer handle lock poisoned".to_owned()))?;
        let Some(state) = guard.as_mut() else {
            self.check_writer_allowed()?;
            return Err(StoreError::invalid("index writer session is closed"));
        };
        work(state.session.as_mut())
    }
}

impl IndexWriterSession for CheckedWriterSession {
    fn applied(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.lock_timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        if let Some((ref move_id, ref store_id)) = self.move_guard {
            let allowed = [crate::move_gate::MoveRecordState::Copying];
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::MoveTarget {
                    expected_move_id: move_id,
                    expected_store_id: store_id,
                    allowed_states: &allowed,
                    for_write: false,
                },
            )?;
        } else {
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::Reader {
                    binding: Some(&self.binding),
                    doc_only: true,
                },
            )?;
        }
        self.with_session(|inner| inner.applied())
    }

    fn replace(
        &mut self,
        doc: &umbel_store::DocId,
        chunks: Vec<IndexChunk>,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_writer_allowed()?;
        self.with_session(|inner| inner.replace(doc, chunks))
    }

    fn clear(&mut self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_writer_allowed()?;
        self.with_session(|inner| inner.clear())
    }

    fn commit(&mut self, applied: Rev) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_writer_allowed()?;
        self.with_session(|inner| inner.commit(applied))
    }

    fn abort(&mut self) {
        self.slot.close();
    }
}

impl TantivyIndex {
    /// Open (creating when new) the index of `space` under `space_dir` (`state/spaces/<space>`).
    /// Several processes may do this at once: creation happens under tantivy's writer lock.
    ///
    /// Crosses `move_gate` (`GatePurpose::Open`) under `move.lock -> ConnectionLimit -> SQLite`
    /// BEFORE creating `index/v3/` or removing retired index schema directories.
    ///
    /// # Errors
    /// `Busy` when the lock wait ran past the timeout, `VersionUnsupported` when the index is a
    /// newer schema, `Corrupt` when it is not the index this build writes, `Retired` when moved,
    /// `Unavailable` when a move target lacks a verifier, `Io` otherwise.
    pub fn open(space_dir: &Path, space: &str, options: StoreOptions) -> Result<Self, StoreError> {
        Self::open_internal(
            space_dir,
            space,
            options,
            None,
            None,
            crate::move_gate::GatePurpose::Open,
            false,
        )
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
        limit: Option<crate::limit::ConnectionLimit>,
        verifier: Option<crate::MoveRecordVerifier>,
    ) -> Result<Self, StoreError> {
        Self::open_internal(
            space_dir,
            space,
            options,
            limit,
            verifier,
            crate::move_gate::GatePurpose::AdminOpen,
            false,
        )
    }

    /// Open while the caller already holds `move.lock` shared and any `ConnectionLimit` turn.
    pub(crate) fn open_locked(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<crate::limit::ConnectionLimit>,
        verifier: Option<crate::MoveRecordVerifier>,
        purpose: crate::move_gate::GatePurpose<'_>,
    ) -> Result<Self, StoreError> {
        Self::open_internal(space_dir, space, options, limit, verifier, purpose, true)
    }

    #[allow(clippy::too_many_arguments)]
    fn open_internal(
        space_dir: &Path,
        space: &str,
        options: StoreOptions,
        limit: Option<crate::limit::ConnectionLimit>,
        verifier: Option<crate::MoveRecordVerifier>,
        purpose: crate::move_gate::GatePurpose<'_>,
        lock_already_held: bool,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        if !lock_already_held {
            let _ = crate::move_gate::recover_and_check_open(
                space_dir,
                space,
                options,
                limit.as_ref(),
                verifier.as_ref(),
                purpose,
            )?;
        }
        let lock_timeout = Duration::from_millis(options.lock_timeout_ms);
        let _move_lock = if lock_already_held {
            None
        } else {
            Some(crate::move_state::lock_space_shared(
                space_dir,
                lock_timeout,
            )?)
        };
        let _turn = crate::limit::enter(limit.as_ref(), lock_timeout)?;
        let gate_ctx = crate::move_gate::GateContext::new(
            space_dir,
            space,
            lock_timeout,
            limit.as_ref(),
            verifier.as_ref(),
        );
        let state = crate::move_gate::check_unlocked(&gate_ctx, purpose)?;
        if matches!(state, crate::move_gate::MoveState::TargetPreSwitch { .. })
            && crate::move_state::read_db_meta_unlocked(
                space_dir,
                crate::DATABASE_FILE,
                lock_timeout,
                crate::move_state::read_store_id,
            )?
            .flatten()
            .is_none()
        {
            return Err(StoreError::Busy);
        }
        let binding = state.space_binding();
        let dir = space_dir.join(INDEX_DIR).join(INDEX_SCHEMA_DIR);
        #[cfg(windows)]
        {
            // Pin `space_dir` (resolving a top-level space link if present) and each managed child
            // directory before narrowing ACLs so an intermediate Windows junction at `index/`
            // cannot redirect ACL changes outside the workspace.
            crate::files::ensure_dir_private(space_dir)
                .map_err(|e| StoreError::Io(format!("{}: {e}", space_dir.display())))?;
            let resolved_space = std::fs::canonicalize(space_dir)
                .map_err(|e| StoreError::Io(format!("{}: {e}", space_dir.display())))?;
            let pinned_space = umbel_windows::security::open_pinned_dir_no_reparse(&resolved_space)
                .map_err(|e| StoreError::Io(format!("{}: {e}", space_dir.display())))?;
            let pinned_index =
                umbel_windows::security::ensure_owner_only_subdir_in_dir(&pinned_space, INDEX_DIR)
                    .map_err(|e| {
                        StoreError::Io(format!("{}: {e}", space_dir.join(INDEX_DIR).display()))
                    })?;
            let _pinned_v3 = umbel_windows::security::ensure_owner_only_subdir_in_dir(
                &pinned_index,
                INDEX_SCHEMA_DIR,
            )
            .map_err(|e| StoreError::Io(format!("{}: {e}", dir.display())))?;
        }
        #[cfg(not(windows))]
        Self::check_index_dirs(space_dir)?;
        #[cfg(not(windows))]
        crate::files::ensure_dir_private(&dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", dir.display())))?;
        // An index of an earlier schema is derived data the next `knowledge-index` rebuilds in
        // this one; left in place it would keep the text of documents forgotten since.
        for retired in RETIRED_DIRS {
            let old = space_dir.join(INDEX_DIR).join(retired);
            match std::fs::remove_dir_all(&old) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(StoreError::Io(format!("{}: {e}", old.display()))),
            }
        }
        let slot = Arc::new(IndexSlot {
            dir: dir.clone(),
            lock_timeout,
            #[cfg(not(windows))]
            lexical: RwLock::new(None),
            #[cfg(windows)]
            prefix_terms_visited: AtomicU64::new(0),
        });
        // Validate or create the on-disk index immediately. On Windows, drop the initial reader
        // handle so an idle process holds no mappings under `index/v3/` across calls.
        let opened = slot.open_lexical()?;
        #[cfg(not(windows))]
        {
            if let Ok(mut guard) = slot.lexical.write() {
                *guard = Some(opened);
            }
            let weak: Weak<dyn crate::move_state::CloseHandle> =
                Arc::downgrade(&slot) as Weak<dyn crate::move_state::CloseHandle>;
            crate::move_state::register_space_handle(space_dir, weak, false);
        }
        #[cfg(windows)]
        drop(opened);
        Ok(Self {
            space_dir: space_dir.to_path_buf(),
            space: space.to_owned(),
            dir,
            slot,
            lock_timeout,
            binding,
            limit,
            move_record_verifier: verifier,
        })
    }

    /// Open the index's writer and register it, holding `handle.lock` shared. The caller holds
    /// `move.lock` and has crossed the move gate for what it will do with it.
    fn open_writer_slot(&self) -> Result<Arc<WriterSlot>, StoreError> {
        let handle_lock =
            crate::move_state::lock_handle_shared(&self.space_dir, self.lock_timeout)?;
        let session = self.slot.with_open_locked(LexicalIndex::writer)?;
        let slot = Arc::new(WriterSlot {
            state: Mutex::new(Some(WriterState {
                session,
                _handle_lock: handle_lock,
            })),
        });
        let weak: Weak<dyn crate::move_state::CloseHandle> =
            Arc::downgrade(&slot) as Weak<dyn crate::move_state::CloseHandle>;
        crate::move_state::register_space_writer_handle(&self.space_dir, weak);
        Ok(slot)
    }

    /// Hold the index's writer lock while a physical `workspace-backup` copies its files. Unlike
    /// [`SearchIndex::writer`] it is given for a space frozen for a move, whose store, index and
    /// `frozen.json` a backup copies (D240): the holder can write nothing, and the guard already
    /// holds `move.lock`, which is not taken again.
    ///
    /// # Errors
    /// `Invalid` when `guard` is another space's; `Busy` when the lock wait ran past the timeout,
    /// an import is in progress or the space is a move's target that has not switched; `Retired`
    /// when moved; `Io` otherwise.
    pub fn writer_for_backup<'guard>(
        &self,
        guard: &'guard crate::move_state::SpaceBackupGuard,
    ) -> Result<IndexBackupLock<'guard>, StoreError> {
        umbel_store::blocking::check()?;
        if !guard.covers(&self.space_dir) {
            return Err(StoreError::invalid(
                "the backup guard holds another space's move.lock",
            ));
        }
        self.check_readable()?;
        Ok(IndexBackupLock {
            slot: self.open_writer_slot()?,
            _guard: guard,
        })
    }

    /// Release open reader and directory handles before retirement removes `index/`.
    pub(crate) fn close(&self) {
        self.slot.close();
    }

    /// Account read-only SQLite mark probes on `store.sqlite3` against the host's shared
    /// [`crate::limit::ConnectionLimit`] (`store.max_connections`, D204).
    #[must_use]
    pub fn with_connection_limit(mut self, limit: crate::limit::ConnectionLimit) -> Self {
        self.limit = Some(limit);
        self
    }

    /// Attach a cryptographic move-record verifier enforced on ordinary lexical reads and writes
    /// (`#265`, `#266`).
    #[must_use]
    pub fn with_move_record_verifier(mut self, verifier: crate::MoveRecordVerifier) -> Self {
        self.move_record_verifier = Some(verifier);
        self
    }

    fn check_readable(&self) -> Result<(), StoreError> {
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.lock_timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        crate::move_gate::check_unlocked(
            &ctx,
            crate::move_gate::GatePurpose::Reader {
                binding: Some(&self.binding),
                doc_only: true,
            },
        )?;
        Ok(())
    }

    fn check_admin_read(&self) -> Result<(), StoreError> {
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.lock_timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        crate::move_gate::check_unlocked(&ctx, crate::move_gate::GatePurpose::AdminRead)?;
        Ok(())
    }

    /// Return the path of `space_dir`'s active lexical index directory (`index/v3/`).
    #[must_use]
    pub fn lexical_dir(space_dir: &Path) -> PathBuf {
        space_dir.join(INDEX_DIR).join(INDEX_SCHEMA_DIR)
    }

    fn check_index_dirs(space_dir: &Path) -> Result<(), StoreError> {
        for path in [space_dir.join(INDEX_DIR), Self::lexical_dir(space_dir)] {
            match std::fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.is_symlink() => {
                    return Err(StoreError::Corrupt(
                        "expected a local index directory".into(),
                    ));
                }
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    return Err(StoreError::Io(e.to_string()));
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Return `true` if `space_dir`'s lexical index has no committed chunks and `applied == 0`,
    /// without acquiring `move.lock` or creating any index directory when none exists yet.
    pub(crate) fn is_empty_unlocked(
        space_dir: &Path,
        options: StoreOptions,
    ) -> Result<bool, StoreError> {
        Self::check_index_dirs(space_dir)?;
        let dir = Self::lexical_dir(space_dir);
        let meta_path = dir.join("meta.json");
        match std::fs::metadata(&meta_path) {
            Ok(meta) if meta.is_file() => {}
            Ok(_) => return Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
            Err(e) => return Err(StoreError::Io(format!("{}: {e}", meta_path.display()))),
        }
        let lock_timeout = Duration::from_millis(options.lock_timeout_ms);
        let directory = MmapDirectory::open(&dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", dir.display())))?;
        let meta = meta_lock(&dir);
        #[cfg(windows)]
        let inner = LexicalIndex::open_versioned(
            directory::GuardedDirectory::new(directory, &dir),
            lock_timeout,
            meta,
        )?;
        #[cfg(not(windows))]
        let inner = LexicalIndex::open_versioned(directory, lock_timeout, meta)?;
        if inner.applied()? > 0 {
            return Ok(false);
        }
        let docs = inner.indexed_docs(&ReaderFilter::derivation())?;
        Ok(docs.is_empty())
    }

    /// The index directory (`index/v3/`).
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.dir
    }

    /// The index's revision, schema, segments, chunk count and size, for `store-show`.
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Io` or `Corrupt` if the index cannot be read.
    pub fn info(&self) -> Result<IndexInfo, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_readable()?;
        let bytes = std::fs::read_dir(&self.dir)
            .map_err(|e| StoreError::Io(e.to_string()))?
            .filter_map(Result::ok)
            .filter_map(|entry| entry.metadata().ok())
            .filter(std::fs::Metadata::is_file)
            .map(|m| m.len())
            .sum();
        self.slot.with_open_locked(|inner| inner.info(bytes))
    }

    /// The number of chunks `reader` can read (all of them for a derivation read).
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Io` or `Corrupt` if the index cannot be read.
    pub fn count_readable(&self, reader: &ReaderFilter) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_readable()?;
        self.slot
            .with_open_locked(|inner| inner.count_readable(reader))
    }

    /// Total term entries inspected by prefix expansion since open or reset (#3298).
    #[must_use]
    pub fn prefix_terms_visited(&self) -> u64 {
        #[cfg(windows)]
        {
            self.slot.prefix_terms_visited.load(Ordering::Acquire)
        }
        #[cfg(not(windows))]
        {
            self.slot
                .lexical
                .read()
                .ok()
                .and_then(|guard| guard.as_ref().map(LexicalIndex::prefix_terms_visited))
                .unwrap_or(0)
        }
    }

    /// Reset the prefix-expansion work counter (#3298).
    pub fn reset_prefix_terms_visited(&self) {
        #[cfg(windows)]
        {
            self.slot.prefix_terms_visited.store(0, Ordering::Release);
        }
        #[cfg(not(windows))]
        if let Ok(guard) = self.slot.lexical.read()
            && let Some(inner) = guard.as_ref()
        {
            inner.reset_prefix_terms_visited();
        }
    }

    /// Validate the checksum of every file of every live segment (`store-check`).
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Io` or `Corrupt` if the index's metadata cannot be read.
    pub fn check(&self) -> Result<IndexCheck, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_readable()?;
        self.slot.with_open_locked(LexicalIndex::check)
    }

    /// Administrative / move-verification checksum check that permits inspecting an unswitched
    /// `copying`/`verified` move target before switch.
    pub(crate) fn check_for_admin(&self) -> Result<IndexCheck, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_admin_read()?;
        self.slot.with_open_locked(LexicalIndex::check)
    }

    /// Administrative read of the index's applied revision, called ONLY from
    /// [`crate::EmbeddedSpaceAdmin::check_inner`] after ordinary or move-target authentication.
    pub(crate) fn applied_for_admin(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_admin_read()?;
        self.slot.with_open_locked(LexicalIndex::applied)
    }

    fn verify_move_read_unlocked(
        &self,
        expected_move_id: &str,
        expected_store_id: &str,
        allowed_states: &[&str],
    ) -> Result<(), StoreError> {
        let allowed = crate::move_gate::MoveRecordState::parse_slice(allowed_states)?;
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.lock_timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        let state = crate::move_gate::check_unlocked(
            &ctx,
            crate::move_gate::GatePurpose::MoveTarget {
                expected_move_id,
                expected_store_id,
                allowed_states: &allowed,
                for_write: false,
            },
        )?;
        // R8 #7: verify this handle's open-time incarnation binding so a stale TantivyIndex from
        // an earlier incarnation cannot read a replacement target even with valid target IDs.
        if let crate::move_state::SpaceBinding::Bound {
            move_id,
            store_db_id,
            memory_db_id,
        } = state.space_binding()
        {
            crate::move_gate::verify_handle_binding(
                &ctx,
                &self.binding,
                move_id.as_deref(),
                store_db_id.as_deref(),
                memory_db_id.as_deref(),
                true,
            )?;
        } else {
            return Err(StoreError::Busy);
        }
        Ok(())
    }

    /// Move-verification read of the index's applied revision, authenticated against
    /// `(expected_move_id, expected_store_id, allowed_states)` via `move_record_verifier` (`#276`).
    ///
    /// # Errors
    /// `Unavailable`, `Retired`, `Busy`, `Io` or `Corrupt`.
    pub fn applied_for_move(
        &self,
        expected_move_id: &str,
        expected_store_id: &str,
        allowed_states: &[&str],
    ) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.verify_move_read_unlocked(expected_move_id, expected_store_id, allowed_states)?;
        self.slot.with_open_locked(LexicalIndex::applied)
    }

    /// Move-verification enumeration of indexed document ids, authenticated against
    /// `(expected_move_id, expected_store_id, allowed_states)` via `move_record_verifier` (`#276`).
    ///
    /// # Errors
    /// `Unavailable`, `Retired`, `Busy`, `Io` or `Corrupt`.
    pub fn indexed_docs_for_move(
        &self,
        reader: &ReaderFilter,
        expected_move_id: &str,
        expected_store_id: &str,
        allowed_states: &[&str],
    ) -> Result<Vec<String>, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.verify_move_read_unlocked(expected_move_id, expected_store_id, allowed_states)?;
        self.slot
            .with_open_locked(|inner| inner.indexed_docs(reader))
    }

    /// Move-verification chunk read for `doc`, authenticated against
    /// `(expected_move_id, expected_store_id, allowed_states)` via `move_record_verifier` (`#276`).
    ///
    /// # Errors
    /// `Unavailable`, `Retired`, `Busy`, `Io` or `Corrupt`.
    pub fn chunks_for_move(
        &self,
        doc: &str,
        reader: &ReaderFilter,
        expected_move_id: &str,
        expected_store_id: &str,
        allowed_states: &[&str],
    ) -> Result<Vec<IndexChunk>, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.verify_move_read_unlocked(expected_move_id, expected_store_id, allowed_states)?;
        self.slot
            .with_open_locked(|inner| inner.chunks(doc, reader))
    }

    /// The files a copy of the index must hold: `meta.json` and the live segments' files. A copy
    /// is consistent only while the caller holds the writer.
    ///
    /// # Errors
    /// `Retired`, `Busy`, `Io` or `Corrupt` if the index's metadata cannot be read.
    pub fn live_files(&self) -> Result<Vec<PathBuf>, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_readable()?;
        self.slot.with_open_locked(LexicalIndex::live_files)
    }

    /// Open a writer session bound to a `store-move` copying target (`expected_move_id`,
    /// `expected_store_id`, `state == "copying"`), authenticating the move record while holding
    /// `move.lock` shared right before committing segments (`#277`).
    ///
    /// # Errors
    /// [`StoreError::Busy`] if the target left `copying` or lock wait timed out;
    /// [`StoreError::Unavailable`] if no verifier is attached; [`StoreError::Retired`],
    /// [`StoreError::Frozen`], [`StoreError::Corrupt`], or [`StoreError::Io`].
    pub fn begin_write_for_move(
        &self,
        expected_move_id: &str,
        expected_store_id: &str,
    ) -> Result<Box<dyn IndexWriterSession>, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        let allowed = [crate::move_gate::MoveRecordState::Copying];
        let ctx = crate::move_gate::GateContext::new(
            &self.space_dir,
            &self.space,
            self.lock_timeout,
            self.limit.as_ref(),
            self.move_record_verifier.as_ref(),
        );
        let state = crate::move_gate::check_unlocked(
            &ctx,
            crate::move_gate::GatePurpose::MoveTarget {
                expected_move_id,
                expected_store_id,
                allowed_states: &allowed,
                for_write: true,
            },
        )?;
        // R8 #7: validate this handle's captured open-time binding before opening a writer and
        // propagate `self.binding` into `CheckedWriterSession` rather than synthesizing a binding
        // from caller arguments.
        if let crate::move_state::SpaceBinding::Bound {
            move_id,
            store_db_id,
            memory_db_id,
        } = state.space_binding()
        {
            crate::move_gate::verify_handle_binding(
                &ctx,
                &self.binding,
                move_id.as_deref(),
                store_db_id.as_deref(),
                memory_db_id.as_deref(),
                true,
            )?;
        } else {
            return Err(StoreError::Busy);
        }
        let slot = self.open_writer_slot()?;
        Ok(Box::new(CheckedWriterSession {
            space_dir: self.space_dir.clone(),
            space: self.space.clone(),
            slot,
            lock_timeout: self.lock_timeout,
            move_guard: Some((expected_move_id.to_owned(), expected_store_id.to_owned())),
            binding: self.binding.clone(),
            limit: self.limit.clone(),
            move_record_verifier: self.move_record_verifier.clone(),
        }))
    }
}

impl SearchIndex for TantivyIndex {
    fn writer(&self) -> Result<Box<dyn IndexWriterSession>, StoreError> {
        umbel_store::blocking::check()?;
        // Lock order: `move.lock` (shared) before `handle.lock` (shared), matching retirement's
        // `move.lock` (exclusive) before `handle.lock` (exclusive).
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        {
            let ctx = crate::move_gate::GateContext::new(
                &self.space_dir,
                &self.space,
                self.lock_timeout,
                self.limit.as_ref(),
                self.move_record_verifier.as_ref(),
            );
            crate::move_gate::check_unlocked(
                &ctx,
                crate::move_gate::GatePurpose::IndexWriter {
                    binding: &self.binding,
                },
            )?;
        }
        let slot = self.open_writer_slot()?;
        Ok(Box::new(CheckedWriterSession {
            space_dir: self.space_dir.clone(),
            space: self.space.clone(),
            slot,
            lock_timeout: self.lock_timeout,
            move_guard: None,
            binding: self.binding.clone(),
            limit: self.limit.clone(),
            move_record_verifier: self.move_record_verifier.clone(),
        }))
    }

    fn applied(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_readable()?;
        self.slot.with_open_locked(LexicalIndex::applied)
    }

    fn search(&self, q: &IndexQuery, reader: &ReaderFilter) -> Result<Vec<ChunkHit>, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_readable()?;
        self.slot.with_open_locked(|inner| inner.search(q, reader))
    }

    fn chunks(&self, doc: &str, reader: &ReaderFilter) -> Result<Vec<IndexChunk>, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_readable()?;
        self.slot
            .with_open_locked(|inner| inner.chunks(doc, reader))
    }

    fn indexed_docs(&self, reader: &ReaderFilter) -> Result<Vec<String>, StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        self.check_readable()?;
        self.slot
            .with_open_locked(|inner| inner.indexed_docs(reader))
    }
}
