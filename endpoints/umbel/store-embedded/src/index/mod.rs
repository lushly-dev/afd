//! `SearchIndex` on tantivy (phase 2 sections 3.1, 3.2 and 8.1; phase 6 D139): thin wrapper over
//! [`umbel_store_lexical::LexicalIndex`] backed by tantivy's `MmapDirectory` under `index/v2/`
//! (with cross-process `.managed.json` and `meta.json` guards on Windows).

#[cfg(windows)]
mod directory;

use std::path::{Path, PathBuf};
use std::sync::Arc;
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

/// One space's embedded lexical index.
pub struct TantivyIndex {
    space_dir: PathBuf,
    dir: PathBuf,
    inner: LexicalIndex,
    lock_timeout: Duration,
}

/// A writer session that checks the space's freeze and retire marks before each change and holds
/// `move.lock` shared across its commit. Reads check `moved.json` only: retire writes it before
/// it destroys anything, and a read opens no database for it (D204's connection cap).
struct CheckedWriterSession {
    space_dir: PathBuf,
    inner: Box<dyn IndexWriterSession>,
    lock_timeout: Duration,
}

impl IndexWriterSession for CheckedWriterSession {
    fn applied(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.inner.applied()
    }

    fn replace(
        &mut self,
        doc: &umbel_store::DocId,
        chunks: Vec<IndexChunk>,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_writable_space(&self.space_dir)?;
        self.inner.replace(doc, chunks)
    }

    fn clear(&mut self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_writable_space(&self.space_dir)?;
        self.inner.clear()
    }

    fn commit(&mut self, applied: Rev) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let _move_lock = crate::move_state::lock_space_shared(&self.space_dir, self.lock_timeout)?;
        crate::move_state::check_writable_space(&self.space_dir)?;
        self.inner.commit(applied)
    }

    fn abort(&mut self) {
        self.inner.abort();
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
        let directory = MmapDirectory::open(&dir)
            .map_err(|e| StoreError::Io(format!("{}: {e}", dir.display())))?;
        let meta = meta_lock(&dir);
        #[cfg(windows)]
        let inner = LexicalIndex::open(
            directory::GuardedDirectory::new(directory, &dir),
            lock_timeout,
            meta,
        )?;
        #[cfg(not(windows))]
        let inner = LexicalIndex::open(directory, lock_timeout, meta)?;
        Ok(Self {
            space_dir: space_dir.to_path_buf(),
            dir,
            inner,
            lock_timeout,
        })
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
        self.inner.info(bytes)
    }

    /// The number of chunks `reader` can read (all of them for a derivation read).
    ///
    /// # Errors
    /// `Retired`, `Io` or `Corrupt` if the index cannot be read.
    pub fn count_readable(&self, reader: &ReaderFilter) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.inner.count_readable(reader)
    }

    /// Total term entries inspected by prefix expansion since open or reset (#3298).
    #[must_use]
    pub fn prefix_terms_visited(&self) -> u64 {
        self.inner.prefix_terms_visited()
    }

    /// Reset the prefix-expansion work counter (#3298).
    pub fn reset_prefix_terms_visited(&self) {
        self.inner.reset_prefix_terms_visited();
    }

    /// Validate the checksum of every file of every live segment (`store-check`).
    ///
    /// # Errors
    /// `Retired`, `Io` or `Corrupt` if the index's metadata cannot be read.
    pub fn check(&self) -> Result<IndexCheck, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.inner.check()
    }

    /// The files a copy of the index must hold: `meta.json` and the live segments' files. A copy
    /// is consistent only while the caller holds the writer.
    ///
    /// # Errors
    /// `Retired`, `Io` or `Corrupt` if the index's metadata cannot be read.
    pub fn live_files(&self) -> Result<Vec<PathBuf>, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.inner.live_files()
    }
}

impl SearchIndex for TantivyIndex {
    fn writer(&self) -> Result<Box<dyn IndexWriterSession>, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_writable_space(&self.space_dir)?;
        let inner = self.inner.writer()?;
        Ok(Box::new(CheckedWriterSession {
            space_dir: self.space_dir.clone(),
            inner,
            lock_timeout: self.lock_timeout,
        }))
    }

    fn applied(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.inner.applied()
    }

    fn search(&self, q: &IndexQuery, reader: &ReaderFilter) -> Result<Vec<ChunkHit>, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.inner.search(q, reader)
    }

    fn chunks(&self, doc: &str, reader: &ReaderFilter) -> Result<Vec<IndexChunk>, StoreError> {
        umbel_store::blocking::check()?;
        crate::move_state::check_not_retired_dir(&self.space_dir)?;
        self.inner.chunks(doc, reader)
    }
}
