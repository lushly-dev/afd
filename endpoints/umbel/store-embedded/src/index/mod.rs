//! `SearchIndex` on tantivy (phase 2 sections 3.1, 3.2 and 8.1; phase 6 D139): thin wrapper over
//! [`umbel_store_lexical::LexicalIndex`] backed by tantivy's `MmapDirectory` under `index/v2/`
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

/// The directory under a space's state directory (`index/v2/`; the `v2` is the schema version).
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
    space_dir: PathBuf,
    dir: PathBuf,
    lock_timeout: Duration,
    #[cfg(not(windows))]
    lexical: RwLock<Option<LexicalIndex>>,
    #[cfg(windows)]
    prefix_terms_visited: AtomicU64,
}

impl IndexSlot {
    fn open_lexical(&self) -> Result<LexicalIndex, StoreError> {
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        let directory = MmapDirectory::open(&self.dir).map_err(|e| {
            if let Err(retired) = crate::move_state::check_not_retired_dir(&self.space_dir) {
                return retired;
            }
            StoreError::Io(format!("{}: {e}", self.dir.display()))
        })?;
        let meta = meta_lock(&self.dir);
        #[cfg(windows)]
        {
            LexicalIndex::open(
                directory::GuardedDirectory::new(directory, &self.dir),
                self.lock_timeout,
                meta,
            )
        }
        #[cfg(not(windows))]
        {
            LexicalIndex::open(directory, self.lock_timeout, meta)
        }
    }

    fn with_open<T>(
        &self,
        work: impl FnOnce(&LexicalIndex) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        #[cfg(windows)]
        {
            let _move_lock =
                crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
            let lexical = self.open_lexical()?;
            let result = work(&lexical);
            self.prefix_terms_visited
                .fetch_add(lexical.prefix_terms_visited(), Ordering::AcqRel);
            drop(lexical);
            result
        }
        #[cfg(not(windows))]
        {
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
pub struct TantivyIndex {
    space_dir: PathBuf,
    dir: PathBuf,
    slot: Arc<IndexSlot>,
    lock_timeout: Duration,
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
}

/// A writer session that checks the space's freeze and retire marks before each change, registers
/// with `move_state` so same-process retirement releases its Tantivy writer and lock files before
/// unlinking `index/`, and holds `handle.lock` shared so cross-process retirement answers `Busy`
/// rather than destroying keys while the writer still pins index files.
struct CheckedWriterSession {
    space_dir: PathBuf,
    slot: Arc<WriterSlot>,
    lock_timeout: Duration,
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
            crate::move_state::check_not_retired_dir(&self.space_dir)?;
            return Err(StoreError::invalid("index writer session is closed"));
        };
        work(state.session.as_mut())
    }
}

impl IndexWriterSession for CheckedWriterSession {
    fn applied(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.with_session(|inner| inner.applied())
    }

    fn replace(
        &mut self,
        doc: &umbel_store::DocId,
        chunks: Vec<IndexChunk>,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_writable_space(&self.space_dir)?;
        self.with_session(|inner| inner.replace(doc, chunks))
    }

    fn clear(&mut self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_writable_space(&self.space_dir)?;
        self.with_session(|inner| inner.clear())
    }

    fn commit(&mut self, applied: Rev) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        crate::move_state::check_writable_space(&self.space_dir)?;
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
    /// # Errors
    /// `Busy` when the lock wait ran past the timeout, `VersionUnsupported` when the index is a
    /// newer schema, `Corrupt` when it is not the index this build writes, `Retired` when moved,
    /// `Io` otherwise.
    pub fn open(space_dir: &Path, space: &str, options: StoreOptions) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        if !umbel_store::is_slug(space) {
            return Err(StoreError::invalid(
                "a space id must match ^[a-z][a-z0-9-]{0,62}$",
            ));
        }
        let lock_timeout = Duration::from_millis(options.lock_timeout_ms);
        let _move_lock = crate::move_state::lock_space_shared(space_dir, lock_timeout)?;
        crate::move_state::check_not_retired_space(space_dir)?;
        let dir = space_dir.join(INDEX_DIR).join(INDEX_SCHEMA_DIR);
        std::fs::create_dir_all(&dir)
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
            space_dir: space_dir.to_path_buf(),
            dir: dir.clone(),
            lock_timeout,
            #[cfg(not(windows))]
            lexical: RwLock::new(None),
            #[cfg(windows)]
            prefix_terms_visited: AtomicU64::new(0),
        });
        // Validate or create the on-disk index immediately. On Windows, drop the initial reader
        // handle so an idle process holds no mappings under `index/v2/` across calls.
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
            dir,
            slot,
            lock_timeout,
        })
    }

    /// Release open reader and directory handles before retirement removes `index/`.
    pub(crate) fn close(&self) {
        self.slot.close();
    }

    /// The index directory (`index/v2/`).
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.dir
    }

    /// The index's revision, schema, segments, chunk count and size, for `store-show`.
    ///
    /// # Errors
    /// `Retired`, `Io` or `Corrupt` if the index cannot be read.
    pub fn info(&self) -> Result<IndexInfo, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        let bytes = std::fs::read_dir(&self.dir)
            .map_err(|e| StoreError::Io(e.to_string()))?
            .filter_map(Result::ok)
            .filter_map(|entry| entry.metadata().ok())
            .filter(std::fs::Metadata::is_file)
            .map(|m| m.len())
            .sum();
        self.slot.with_open(|inner| inner.info(bytes))
    }

    /// The number of chunks `reader` can read (all of them for a derivation read).
    ///
    /// # Errors
    /// `Retired`, `Io` or `Corrupt` if the index cannot be read.
    pub fn count_readable(&self, reader: &ReaderFilter) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.slot.with_open(|inner| inner.count_readable(reader))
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
    /// `Retired`, `Io` or `Corrupt` if the index's metadata cannot be read.
    pub fn check(&self) -> Result<IndexCheck, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.slot.with_open(LexicalIndex::check)
    }

    /// The files a copy of the index must hold: `meta.json` and the live segments' files. A copy
    /// is consistent only while the caller holds the writer.
    ///
    /// # Errors
    /// `Retired`, `Io` or `Corrupt` if the index's metadata cannot be read.
    pub fn live_files(&self) -> Result<Vec<PathBuf>, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.slot.with_open(LexicalIndex::live_files)
    }
}

impl SearchIndex for TantivyIndex {
    fn writer(&self) -> Result<Box<dyn IndexWriterSession>, StoreError> {
        umbel_store::blocking::check()?;
        // Lock order: `move.lock` (shared) before `handle.lock` (shared), matching retirement's
        // `move.lock` (exclusive) before `handle.lock` (exclusive).
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        crate::move_state::check_writable_space(&self.space_dir)?;
        let handle_lock =
            crate::move_state::lock_handle_shared(&self.space_dir, self.lock_timeout)?;
        // Open directly while holding `_move_lock` (do not re-enter `lock_space_shared` on
        // Windows).
        let session = {
            #[cfg(windows)]
            {
                let lexical = self.slot.open_lexical()?;
                lexical.writer()?
            }
            #[cfg(not(windows))]
            {
                self.slot.with_open(LexicalIndex::writer)?
            }
        };
        let slot = Arc::new(WriterSlot {
            state: Mutex::new(Some(WriterState {
                session,
                _handle_lock: handle_lock,
            })),
        });
        let weak: Weak<dyn crate::move_state::CloseHandle> =
            Arc::downgrade(&slot) as Weak<dyn crate::move_state::CloseHandle>;
        crate::move_state::register_space_handle(&self.space_dir, weak, true);
        Ok(Box::new(CheckedWriterSession {
            space_dir: self.space_dir.clone(),
            slot,
            lock_timeout: self.lock_timeout,
        }))
    }

    fn applied(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.slot.with_open(LexicalIndex::applied)
    }

    fn search(&self, q: &IndexQuery, reader: &ReaderFilter) -> Result<Vec<ChunkHit>, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.slot.with_open(|inner| inner.search(q, reader))
    }

    fn chunks(&self, doc: &str, reader: &ReaderFilter) -> Result<Vec<IndexChunk>, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.slot.with_open(|inner| inner.chunks(doc, reader))
    }
}
