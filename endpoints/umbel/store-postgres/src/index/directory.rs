//! [`PgDirectory`]: tantivy 0.27 [`Directory`] backed by PostgreSQL sealed tables (`index_meta`,
//! `index_atomic`, `index_files`, `index_chunks`) and a local mode-`0700` plaintext cache
//! (phase 6 specification, section 4.8; D139).

use std::collections::HashMap;
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError, RwLock, Weak};
use std::thread::ThreadId;
use std::time::{Duration, Instant};

use tantivy::directory::error::{DeleteError, LockError, OpenReadError, OpenWriteError};
use tantivy::directory::{
    AntiCallToken, Directory, DirectoryLock, FileHandle, INDEX_WRITER_LOCK, Lock, META_LOCK,
    TerminatingWrite, WatchCallback, WatchHandle, WritePtr,
};
use umbel_store::StoreError;

use crate::connect::PgDedicatedConnection;
use crate::index::cache::{LocalIndexCache, StagingFile, validate_index_file_name};
use crate::index::codec::{
    is_file_live_in_metadata, parse_applied_rev_from_meta, parse_managed_paths, parse_meta_summary,
};
use crate::index::locks::{CustomLocks, InProcessLock, PgWriterLockGuard, WriterState};
use crate::index::storage;
use crate::space::PgSpaceContext;

/// Tantivy's metadata filename stored in `<schema>.index_atomic`.
pub(crate) const META_FILE: &str = "meta.json";
/// Tantivy's managed-files manifest stored in `<schema>.index_atomic`.
pub(crate) const MANAGED_FILE: &str = ".managed.json";

/// Callback type for [`set_after_publish_before_reopen_hook`].
#[cfg(feature = "testkit")]
pub type AfterPublishBeforeReopenHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

#[cfg(feature = "testkit")]
static AFTER_PUBLISH_BEFORE_REOPEN_HOOK: Mutex<Option<AfterPublishBeforeReopenHook>> =
    Mutex::new(None);

/// Testkit hook invoked in `PgDirectory::get_file_handle` right after `publish_staging_file`
/// succeeds and before `open_cached_handle` reopens the published file (used to test concurrent
/// purge unlink between publish and reopen deterministically).
#[cfg(feature = "testkit")]
pub fn set_after_publish_before_reopen_hook(hook: Option<AfterPublishBeforeReopenHook>) {
    *AFTER_PUBLISH_BEFORE_REOPEN_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = hook;
}

#[cfg(feature = "testkit")]
fn fire_after_publish_before_reopen_hook(schema: &str, name: &str) {
    let hook = AFTER_PUBLISH_BEFORE_REOPEN_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    if let Some(f) = hook {
        f(schema, name);
    }
}

/// Callback type for [`set_after_write_publish_hook`].
#[cfg(feature = "testkit")]
pub type AfterWritePublishHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

#[cfg(feature = "testkit")]
static AFTER_WRITE_PUBLISH_HOOK: Mutex<Option<AfterWritePublishHook>> = Mutex::new(None);

/// Testkit hook invoked in `PgWriteSink::terminate_ref` right after `publish_staging_file`
/// publishes a newly uploaded segment file and before `meta.json` commits (used to test
/// concurrent cache pruning while a writer commit is still in flight).
#[cfg(feature = "testkit")]
pub fn set_after_write_publish_hook(hook: Option<AfterWritePublishHook>) {
    *AFTER_WRITE_PUBLISH_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = hook;
}

#[cfg(feature = "testkit")]
fn fire_after_write_publish_hook(schema: &str, name: &str) {
    let hook = AFTER_WRITE_PUBLISH_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    if let Some(f) = hook {
        f(schema, name);
    }
}

/// Callback type for [`set_after_atomic_load_hook`].
///
/// Receives `(schema, space_cache_dir, loaded_gen)` and may return a completion callback invoked
/// once `sync_generation_snapshot` (including `maybe_prune_local_cache`) finishes.
#[cfg(feature = "testkit")]
pub type AfterAtomicLoadHook =
    Arc<dyn Fn(&str, &Path, i64) -> Option<Box<dyn FnOnce() + Send>> + Send + Sync>;

#[cfg(feature = "testkit")]
static AFTER_ATOMIC_LOAD_HOOK: Mutex<Option<AfterAtomicLoadHook>> = Mutex::new(None);

#[cfg(feature = "testkit")]
struct HookDropGuard(Option<Box<dyn FnOnce() + Send>>);

#[cfg(feature = "testkit")]
impl Drop for HookDropGuard {
    fn drop(&mut self) {
        if let Some(cb) = self.0.take() {
            cb();
        }
    }
}

/// Testkit hook invoked in `PgDirectory::sync_generation_snapshot` right after
/// `storage::load_atomic_snapshot` returns and before `atomic_cache` / local cache pruning run
/// (used to test stale-generation syncs racing a newer commit).
#[cfg(feature = "testkit")]
pub fn set_after_atomic_load_hook(hook: Option<AfterAtomicLoadHook>) {
    *AFTER_ATOMIC_LOAD_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = hook;
}

#[cfg(feature = "testkit")]
fn fire_after_atomic_load_hook(schema: &str, cache_dir: &Path, loaded_gen: i64) -> HookDropGuard {
    let hook = AFTER_ATOMIC_LOAD_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    HookDropGuard(hook.and_then(|f| f(schema, cache_dir, loaded_gen)))
}

/// Callback type for [`set_before_atomic_cas_commit_hook`].
#[cfg(feature = "testkit")]
pub type BeforeAtomicCasCommitHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

#[cfg(feature = "testkit")]
static BEFORE_ATOMIC_CAS_COMMIT_HOOK: Mutex<Option<BeforeAtomicCasCommitHook>> = Mutex::new(None);

/// Testkit hook invoked in `PgDirectory::atomic_write` right after `writer_state.pending_managed`
/// has been taken and before `commit_atomic_cas_and_cache` updates PostgreSQL and `atomic_cache`
/// (used to test that `writer_state.uploaded_in_session` protects in-flight segments even after
/// `pending_managed` has been drained).
#[cfg(feature = "testkit")]
pub fn set_before_atomic_cas_commit_hook(hook: Option<BeforeAtomicCasCommitHook>) {
    *BEFORE_ATOMIC_CAS_COMMIT_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = hook;
}

#[cfg(feature = "testkit")]
fn fire_before_atomic_cas_commit_hook(schema: &str, name: &str) {
    let hook = BEFORE_ATOMIC_CAS_COMMIT_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    if let Some(f) = hook {
        f(schema, name);
    }
}

fn is_atomic_name(name: &str) -> bool {
    name == META_FILE || name == MANAGED_FILE
}

#[derive(Debug, Default, Clone)]
struct AtomicCache {
    generation: Option<i64>,
    files: HashMap<String, Vec<u8>>,
}

#[derive(Debug, Clone)]
pub(crate) struct PinnedSnapshot {
    pub(crate) generation: i64,
    pub(crate) files: HashMap<String, Vec<u8>>,
}

/// RAII guard pinning this thread's atomic metadata reads to one immutable snapshot captured at
/// [`PgDirectory::sync_and_pin_generation`] or [`PgDirectory::pin_snapshot`] so warm searches and
/// `ManagedDirectory::wrap` never observe a torn or concurrently shifted generation.
pub(crate) struct GenerationPin {
    pins: Arc<Mutex<HashMap<ThreadId, PinnedSnapshot>>>,
    tid: ThreadId,
}

impl GenerationPin {
    /// Generation currently bound to this thread's pin (including any advance committed by this
    /// thread while holding the pin, such as initial `Index::create`).
    pub(crate) fn current_generation(&self) -> u64 {
        self.pins
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&self.tid)
            .and_then(|snap| u64::try_from(snap.generation).ok())
            .unwrap_or(0)
    }

    /// Snapshot currently bound to this thread's pin.
    pub(crate) fn snapshot(&self) -> Option<PinnedSnapshot> {
        self.pins
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&self.tid)
            .cloned()
    }

    /// Read an atomic manifest file directly from this thread's pinned immutable snapshot.
    pub(crate) fn atomic_file(&self, name: &str) -> Option<Vec<u8>> {
        self.pins
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&self.tid)
            .and_then(|snap| snap.files.get(name).cloned())
    }
}

impl Drop for GenerationPin {
    fn drop(&mut self) {
        self.pins
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&self.tid);
    }
}

struct PgDirectoryInner {
    ctx: PgSpaceContext,
    cache: LocalIndexCache,
    delete_grace: Duration,
    meta_lock: InProcessLock,
    custom_locks: CustomLocks,
    writer_state: Arc<Mutex<WriterState>>,
    atomic_cache: RwLock<AtomicCache>,
    read_pins: Arc<Mutex<HashMap<ThreadId, PinnedSnapshot>>>,
    read_errors: Mutex<HashMap<ThreadId, StoreError>>,
    handle_cache: Mutex<HashMap<String, Weak<dyn FileHandle>>>,
    last_local_prune: Mutex<Instant>,
    last_purge_error: Mutex<Option<String>>,
}

impl std::fmt::Debug for PgDirectoryInner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgDirectory")
            .field("backend_id", &self.ctx.backend_id)
            .field("schema", &self.ctx.schema)
            .field("cache_dir", &self.cache.space_dir())
            .field("delete_grace", &self.delete_grace)
            .finish_non_exhaustive()
    }
}

/// Tantivy [`Directory`] backed by PostgreSQL sealed index tables and a local mode-`0700`
/// plaintext segment cache (phase 6 specification, section 4.8; D139).
#[derive(Clone, Debug)]
pub struct PgDirectory {
    inner: Arc<PgDirectoryInner>,
}

impl PgDirectory {
    /// Construct a [`PgDirectory`] for one space using `cache` and deferred-deletion
    /// `delete_grace`.
    pub(crate) fn new(ctx: PgSpaceContext, cache: LocalIndexCache, delete_grace: Duration) -> Self {
        Self {
            inner: Arc::new(PgDirectoryInner {
                ctx,
                cache,
                delete_grace,
                meta_lock: InProcessLock::default(),
                custom_locks: CustomLocks::default(),
                writer_state: Arc::new(Mutex::new(WriterState::default())),
                atomic_cache: RwLock::new(AtomicCache::default()),
                read_pins: Arc::new(Mutex::new(HashMap::new())),
                read_errors: Mutex::new(HashMap::new()),
                handle_cache: Mutex::new(HashMap::new()),
                last_local_prune: Mutex::new(Instant::now()),
                last_purge_error: Mutex::new(None),
            }),
        }
    }

    /// Underlying shared space context.
    #[must_use]
    pub fn context(&self) -> &PgSpaceContext {
        &self.inner.ctx
    }

    /// Path to this space's local plaintext cache directory
    /// (`state/cache/index/<backend>/<schema>/`).
    #[must_use]
    pub fn cache_dir(&self) -> &Path {
        self.inner.cache.space_dir()
    }

    /// Deferred-deletion grace window configured for this directory.
    #[must_use]
    pub fn delete_grace(&self) -> Duration {
        self.inner.delete_grace
    }

    /// Last purge corruption/verification error observed by background or opportunistic purges,
    /// if any (cleared on the next clean purge).
    pub(crate) fn last_purge_error(&self) -> Option<String> {
        self.inner
            .last_purge_error
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Whether this directory's space/cache has been marked retired.
    #[must_use]
    pub(crate) fn is_cache_retired(&self) -> bool {
        self.inner.ctx.id_cache.is_retired() || self.inner.cache.is_retired()
    }

    /// Mark this space retired under the shared retirement gate (`index_cache_gate` ->
    /// `handle_cache` -> `cache.lifecycle`, one consistent lock order everywhere), clear cached
    /// file handles, and delete `<cache_root>/<backend>/<schema>/`. Surfaces any removal error so
    /// callers can retry.
    pub(crate) fn retire_cache(&self) -> Result<(), StoreError> {
        let mut gate = self
            .inner
            .ctx
            .index_cache_gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        *gate = true;
        self.retire_cache_locked()
    }

    /// Same as [`Self::retire_cache`] when the caller already holds the write lock on
    /// `ctx.index_cache_gate`.
    pub(crate) fn retire_cache_locked(&self) -> Result<(), StoreError> {
        self.inner.ctx.id_cache.mark_retired();
        {
            let mut hcache = self
                .inner
                .handle_cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            hcache.clear();
        }
        self.inner.cache.retire_and_remove_all_locked()
    }

    /// Look up an active cached handle using the global lock order (`index_cache_gate.read()` ->
    /// `handle_cache.lock()`). Never holds any lock on return.
    fn lookup_cached_handle(&self, name: &str) -> Result<Option<Arc<dyn FileHandle>>, StoreError> {
        let gate = self
            .inner
            .ctx
            .index_cache_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if *gate || self.inner.ctx.id_cache.is_retired() || self.inner.cache.is_retired_local() {
            return Err(StoreError::Retired { to: None });
        }
        let hcache = self
            .inner
            .handle_cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        Ok(hcache.get(name).and_then(Weak::upgrade))
    }

    /// Insert a cached handle if the space is still active using the global lock order
    /// (`index_cache_gate.read()` -> `handle_cache.lock()`). Returns `false` if retired; caller
    /// handles error reporting strictly AFTER all locks are released.
    fn insert_cached_handle(&self, name: String, handle: &Arc<dyn FileHandle>) -> bool {
        let gate = self
            .inner
            .ctx
            .index_cache_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if *gate || self.inner.ctx.id_cache.is_retired() || self.inner.cache.is_retired_local() {
            return false;
        }
        let mut hcache = self
            .inner
            .handle_cache
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        hcache.insert(name, Arc::downgrade(handle));
        true
    }

    fn is_current_thread_pinned(&self) -> bool {
        let tid = std::thread::current().id();
        self.inner
            .read_pins
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .contains_key(&tid)
    }

    /// Pin the calling thread directly to an explicit immutable [`PinnedSnapshot`] (used by
    /// `PgIndex` readers so every read under `inner.read()` and every reload under `inner.write()`
    /// observes the exact generation published on `LoadedIndex`, never a concurrently shifted
    /// `atomic_cache`).
    pub(crate) fn pin_snapshot(&self, snap: PinnedSnapshot) -> GenerationPin {
        let tid = std::thread::current().id();
        self.inner
            .read_pins
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(tid, snap);
        GenerationPin {
            pins: Arc::clone(&self.inner.read_pins),
            tid,
        }
    }

    /// Refresh the calling thread's pin (if pinned) from PostgreSQL; called right after acquiring
    /// `INDEX_WRITER_LOCK` so concurrent first-openers never act on a stale generation-0 pin while
    /// unpinned writer sessions skip the extra round trip.
    fn refresh_pin_if_present(&self) -> Result<(), StoreError> {
        if !self.is_current_thread_pinned() {
            return Ok(());
        }
        let (_, snap) = self.sync_generation_snapshot()?;
        let tid = std::thread::current().id();
        let mut pins = self
            .inner
            .read_pins
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(pin) = pins.get_mut(&tid) {
            *pin = snap;
        }
        Ok(())
    }

    /// Most recently observed `index_meta.generation`, if synchronized.
    #[must_use]
    pub fn cached_generation(&self) -> Option<u64> {
        self.inner
            .atomic_cache
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .generation
            .and_then(|g| u64::try_from(g).ok())
    }

    /// Expected generation recorded when `INDEX_WRITER_LOCK` was acquired on this directory.
    pub(crate) fn writer_expected_generation(&self) -> Option<u64> {
        self.inner
            .writer_state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .expected_generation
            .and_then(|g| u64::try_from(g).ok())
    }

    /// Take the exact committed generation recorded by the last writer lock release (before
    /// `INDEX_WRITER_LOCK` was unlocked).
    pub(crate) fn take_last_committed_generation(&self) -> Option<u64> {
        self.inner
            .writer_state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .last_committed_gen
            .take()
    }

    /// Release any standby dedicated connection cached during `INDEX_WRITER_LOCK` polling.
    pub(crate) fn clear_standby_conn(&self) {
        self.inner
            .writer_state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .standby_conn = None;
    }

    /// Clear any thread-local read error before a `PgIndex` read operation.
    pub(crate) fn clear_read_error(&self) {
        let tid = std::thread::current().id();
        self.inner
            .read_errors
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&tid);
    }

    /// Take the last typed [`StoreError`] captured on this thread during a read operation.
    pub(crate) fn take_read_error(&self) -> Option<StoreError> {
        let tid = std::thread::current().id();
        self.inner
            .read_errors
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&tid)
    }

    fn record_read_error(&self, err: &StoreError) {
        if matches!(err, StoreError::Retired { .. }) {
            let _ = self.retire_cache();
        }
        let tid = std::thread::current().id();
        let mut map = self
            .inner
            .read_errors
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        match map.get_mut(&tid) {
            None => {
                map.insert(tid, err.clone());
            }
            Some(existing)
                if matches!(existing, StoreError::NotFound)
                    && !matches!(err, StoreError::NotFound) =>
            {
                *existing = err.clone();
            }
            Some(_) => {}
        }
    }

    /// Clear any recorded writer-session error before a `PgWriterSession` call.
    pub(crate) fn clear_writer_error(&self) {
        self.inner
            .writer_state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .last_error = None;
    }

    /// Take the last typed [`StoreError`] captured during a writer session (including background
    /// indexing threads).
    pub(crate) fn take_writer_error(&self) -> Option<StoreError> {
        self.inner
            .writer_state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .last_error
            .take()
    }

    fn record_writer_error(&self, err: &StoreError) {
        if matches!(err, StoreError::Retired { .. }) {
            let _ = self.retire_cache();
        }
        let mut st = self
            .inner
            .writer_state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if st.last_error.is_none() {
            st.last_error = Some(err.clone());
        }
    }

    /// Read `<schema>.index_meta.generation` (refusing retired spaces and cleaning up the local
    /// cache on retirement), refreshing the in-memory `index_atomic` cache whenever generation
    /// moved and pruning stale local cache files absent from the live metadata past `delete_grace`.
    ///
    /// # Errors
    /// [`StoreError::Retired`], [`StoreError::Corrupt`], [`StoreError::EpochMissing`], or
    /// database/pool errors.
    pub fn sync_generation(&self) -> Result<u64, StoreError> {
        let (gen_u64, _) = self.sync_generation_snapshot()?;
        Ok(gen_u64)
    }

    /// Synchronize `index_meta.generation` and pin this thread to the exact `(generation, files)`
    /// snapshot returned by that sync until the guard drops.
    pub(crate) fn sync_and_pin_generation(&self) -> Result<(u64, GenerationPin), StoreError> {
        let (gen_u64, snap) = self.sync_generation_snapshot()?;
        let pin = self.pin_snapshot(snap);
        Ok((gen_u64, pin))
    }

    /// Synchronize `index_meta.generation` and return `(generation, snapshot)` without pinning the
    /// calling thread yet.
    pub(crate) fn sync_generation_snapshot(&self) -> Result<(u64, PinnedSnapshot), StoreError> {
        umbel_store::blocking::check()?;
        let (head, db_gen) = match storage::read_head_and_generation(&self.inner.ctx) {
            Ok(pair) => pair,
            Err(err) => {
                if matches!(err, StoreError::Retired { .. }) {
                    let _ = self.retire_cache();
                }
                return Err(err);
            }
        };
        {
            let cache = self
                .inner
                .atomic_cache
                .read()
                .unwrap_or_else(PoisonError::into_inner);
            if cache.generation == Some(db_gen) {
                let snap = PinnedSnapshot {
                    generation: db_gen,
                    files: cache.files.clone(),
                };
                drop(cache);
                let gen_u64 = u64::try_from(snap.generation).map_err(|_| {
                    StoreError::Corrupt(format!("negative generation {}", snap.generation))
                })?;
                self.maybe_prune_local_cache(false);
                return Ok((gen_u64, snap));
            }
        }

        let (loaded_gen, files) = match storage::load_atomic_snapshot(&self.inner.ctx, &head) {
            Ok(pair) => pair,
            Err(err) => {
                if matches!(err, StoreError::Retired { .. }) {
                    let _ = self.retire_cache();
                }
                return Err(err);
            }
        };
        #[cfg(feature = "testkit")]
        let _after_load_done = fire_after_atomic_load_hook(
            self.inner.ctx.schema().as_str(),
            self.inner.cache.space_dir(),
            loaded_gen,
        );
        let gen_u64 = u64::try_from(loaded_gen)
            .map_err(|_| StoreError::Corrupt(format!("negative generation {loaded_gen}")))?;
        let snap = PinnedSnapshot {
            generation: loaded_gen,
            files: files.clone(),
        };
        {
            let mut cache = self
                .inner
                .atomic_cache
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            if cache.generation.is_none_or(|prev| loaded_gen >= prev) {
                cache.generation = Some(loaded_gen);
                cache.files = files;
            }
        }
        self.maybe_prune_local_cache(true);
        Ok((gen_u64, snap))
    }

    /// Prune local cached files that are absent from the live `meta.json` + `.managed.json` set
    /// and older than `delete_grace` (so reader instances that never ran `purge_deleted_files`
    /// still evict superseded and purged segments from their local disk cache).
    pub(crate) fn prune_stale_local_cache(&self) {
        self.maybe_prune_local_cache(true);
    }

    fn maybe_prune_local_cache(&self, force: bool) {
        if !force {
            let last = *self
                .inner
                .last_local_prune
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if last.elapsed() < self.inner.delete_grace {
                return;
            }
        }

        // Hold `atomic_cache.read()` and `writer_state.lock()` across `cache.prune_stale_files`
        // (respecting global lock order `atomic_cache -> writer_state -> read_pins ->
        // index_cache_gate -> handle_cache -> cache.lifecycle`) so:
        // 1. No stale generation snapshot can prune files committed by a newer generation, and
        // 2. Files uploaded and published by an in-flight writer session before `meta.json`
        //    commits (or pinned by active readers on this directory) are never pruned out from
        //    under the commit or read.
        //
        // Note: `writer_state` and `read_pins` are per `PgDirectory` instance; callers should give
        // each live `PgIndex` its own cache root (cross-instance sharing relies on `delete_grace`
        // plus publication mtime refresh in `LocalIndexCache::publish_staging_file`).
        let removed = {
            let cache = self
                .inner
                .atomic_cache
                .read()
                .unwrap_or_else(PoisonError::into_inner);
            let Some(gen_i64) = cache.generation else {
                return;
            };

            let (mut managed, mut meta_live_files) = if gen_i64 > 0 {
                let Some(managed_bytes) = cache.files.get(MANAGED_FILE) else {
                    return;
                };
                let Ok(managed) = parse_managed_paths(managed_bytes) else {
                    return;
                };
                let Some(meta_bytes) = cache.files.get(META_FILE) else {
                    return;
                };
                let Ok(summary) = parse_meta_summary(meta_bytes) else {
                    return;
                };
                (managed, summary.live_files)
            } else {
                (
                    std::collections::HashSet::new(),
                    std::collections::HashSet::new(),
                )
            };

            let writer = self
                .inner
                .writer_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            for name in &writer.uploaded_in_session {
                meta_live_files.insert(name.clone());
            }
            if let Some(pending) = &writer.pending_managed
                && let Ok(pending_paths) = parse_managed_paths(pending)
            {
                managed.extend(pending_paths);
            }

            {
                let pins = self
                    .inner
                    .read_pins
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                for snap in pins.values() {
                    if let Some(b) = snap.files.get(MANAGED_FILE)
                        && let Ok(paths) = parse_managed_paths(b)
                    {
                        managed.extend(paths);
                    }
                    if let Some(b) = snap.files.get(META_FILE)
                        && let Ok(summary) = parse_meta_summary(b)
                    {
                        meta_live_files.extend(summary.live_files);
                    }
                }
            }

            self.inner
                .cache
                .prune_stale_files(&managed, &meta_live_files, self.inner.delete_grace)
        };

        if !removed.is_empty() {
            let mut hcache = self
                .inner
                .handle_cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            for name in removed {
                hcache.remove(&name);
            }
        }
        *self
            .inner
            .last_local_prune
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Instant::now();
    }

    /// Hard-delete segment files whose deferred-deletion grace period has elapsed, removing their
    /// `index_files` rows (cascading `index_chunks` and destroying their wrapped `DataKey`s),
    /// their `umbel_meta.index_files` rows, and their local cache entries (section 4.8).
    ///
    /// # Errors
    /// [`StoreError::Frozen`] / [`StoreError::Retired`] / [`StoreError::Corrupt`] / database
    /// errors.
    pub fn purge_deleted_files(&self) -> Result<u64, StoreError> {
        umbel_store::blocking::check()?;
        let (count, names) =
            match storage::purge_deleted_files(&self.inner.ctx, self.inner.delete_grace) {
                Ok(pair) => {
                    *self
                        .inner
                        .last_purge_error
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner) = None;
                    pair
                }
                Err(err) => {
                    if matches!(err, StoreError::Corrupt(_)) {
                        *self
                            .inner
                            .last_purge_error
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner) = Some(err.to_string());
                    }
                    return Err(err);
                }
            };
        if !names.is_empty() {
            let mut hcache = self
                .inner
                .handle_cache
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            for name in &names {
                hcache.remove(name);
            }
            drop(hcache);
            for name in &names {
                self.inner.cache.remove_file(name);
            }
        }
        self.prune_stale_local_cache();
        Ok(count)
    }

    fn commit_atomic_cas_and_cache(
        &self,
        dedicated_conn: Option<&Arc<PgDedicatedConnection>>,
        expected_gen: i64,
        new_applied: Option<umbel_store::Rev>,
        entries: Vec<(String, Vec<u8>)>,
    ) -> Result<i64, StoreError> {
        let new_gen = storage::commit_atomic_cas(
            &self.inner.ctx,
            dedicated_conn,
            expected_gen,
            new_applied,
            &entries,
        )?;
        {
            let mut cache = self
                .inner
                .atomic_cache
                .write()
                .unwrap_or_else(PoisonError::into_inner);
            cache.generation = Some(new_gen);
            for (name, bytes) in &entries {
                cache.files.insert(name.clone(), bytes.clone());
            }
        }
        // Keep the current thread's pin (if any, e.g. during `Index::create`) consistent with the
        // generation we just committed.
        let tid = std::thread::current().id();
        let mut pins = self
            .inner
            .read_pins
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(pin) = pins.get_mut(&tid) {
            pin.generation = new_gen;
            for (name, bytes) in entries {
                pin.files.insert(name, bytes);
            }
        }
        Ok(new_gen)
    }

    fn read_atomic_from_pin_or_sync(&self, name: &str) -> Result<Option<Vec<u8>>, StoreError> {
        let tid = std::thread::current().id();
        {
            let pins = self
                .inner
                .read_pins
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if let Some(pin) = pins.get(&tid) {
                return Ok(pin.files.get(name).cloned());
            }
        }
        let (_, snap) = self.sync_generation_snapshot()?;
        Ok(snap.files.get(name).cloned())
    }
}

/// Streaming segment writer returned by [`PgDirectory::open_write`].
///
/// Spools plaintext to an exclusive, locked mode-`0600` [`StagingFile`] in the local cache
/// directory; on [`TerminatingWrite::terminate_ref`] streams 1 MiB sealed chunks from the SAME
/// open file descriptor into PostgreSQL (never reopening by pathname), records the filename in
/// `writer_state.uploaded_in_session` so aborts/crashes clean it up, and publishes the staging
/// file into the local cache.
struct PgWriteSink {
    dir: PgDirectory,
    name: String,
    staging: Option<StagingFile>,
    staging_name: String,
    total_len: u64,
    terminated: bool,
}

impl Write for PgWriteSink {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let staging = self
            .staging
            .as_mut()
            .ok_or_else(|| io::Error::other("write after terminate on PgWriteSink"))?;
        let n = staging.file_mut().write(buf)?;
        self.total_len = self
            .total_len
            .checked_add(u64::try_from(n).unwrap_or(0))
            .ok_or_else(|| io::Error::other("segment file length overflow"))?;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        if let Some(staging) = self.staging.as_mut() {
            staging.file_mut().flush()?;
        }
        Ok(())
    }
}

impl TerminatingWrite for PgWriteSink {
    fn terminate_ref(&mut self, _: AntiCallToken) -> io::Result<()> {
        if self.terminated {
            return Ok(());
        }
        let mut staging = self
            .staging
            .take()
            .ok_or_else(|| io::Error::other("PgWriteSink already closed"))?;
        staging.file_mut().flush()?;
        staging.file_mut().sync_all()?;

        let upload_fd = staging
            .try_clone_file()
            .map_err(|err| store_err_to_io(&err))?;

        if let Err(err) = storage::upload_segment_from_file(
            &self.dir.inner.ctx,
            &self.name,
            &upload_fd,
            self.total_len,
        ) {
            drop(upload_fd);
            drop(staging);
            self.dir
                .inner
                .cache
                .discard_staging_file(&self.staging_name);
            self.dir.record_writer_error(&err);
            return Err(store_err_to_io(&err));
        }
        drop(upload_fd);

        {
            let mut st = self
                .dir
                .inner
                .writer_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if st.active {
                st.uploaded_in_session.push(self.name.clone());
            }
        }

        if let Err(err) = self
            .dir
            .inner
            .cache
            .publish_staging_file(staging, &self.name)
        {
            self.dir.record_writer_error(&err);
            return Err(store_err_to_io(&err));
        }
        #[cfg(feature = "testkit")]
        fire_after_write_publish_hook(self.dir.inner.ctx.schema().as_str(), &self.name);
        self.terminated = true;
        Ok(())
    }
}

impl Drop for PgWriteSink {
    fn drop(&mut self) {
        self.staging = None;
        if !self.terminated {
            self.dir
                .inner
                .cache
                .discard_staging_file(&self.staging_name);
        }
    }
}

impl Directory for PgDirectory {
    fn get_file_handle(&self, path: &Path) -> Result<Arc<dyn FileHandle>, OpenReadError> {
        let name = validate_index_file_name(path)
            .map_err(|e| OpenReadError::wrap_io_error(store_err_to_io(&e), path.to_path_buf()))?;

        // Every direct, unpinned handle open checks authoritative retirement state in PostgreSQL
        // (even when an idle writer session is held on this directory, because space retirement
        // uses a separate advisory lock) so an independent context retiring the space immediately
        // blocks warm plaintext reads.
        if !self.is_current_thread_pinned()
            && let Err(err) = storage::read_head_and_generation(&self.inner.ctx)
        {
            self.record_read_error(&err);
            return Err(OpenReadError::wrap_io_error(
                store_err_to_io(&err),
                path.to_path_buf(),
            ));
        }

        // 1. Fast path: reuse an already-open file-backed handle under the global lock order
        //    (`index_cache_gate.read()` -> `handle_cache.lock()`).
        match self.lookup_cached_handle(&name) {
            Ok(Some(handle)) => return Ok(handle),
            Ok(None) => {}
            Err(err) => {
                self.record_read_error(&err);
                return Err(OpenReadError::wrap_io_error(
                    store_err_to_io(&err),
                    path.to_path_buf(),
                ));
            }
        }

        // 2. Warm disk cache path: open anchored 0600 file as a file-backed `CachedFileHandle`.
        match self.inner.cache.open_cached_handle(&name) {
            Ok(Some(handle)) => {
                if self.insert_cached_handle(name, &handle) {
                    return Ok(handle);
                }
                let err = StoreError::Retired { to: None };
                self.record_read_error(&err);
                return Err(OpenReadError::wrap_io_error(
                    store_err_to_io(&err),
                    path.to_path_buf(),
                ));
            }
            Ok(None) => {}
            Err(err) => {
                self.record_read_error(&err);
                return Err(OpenReadError::wrap_io_error(
                    store_err_to_io(&err),
                    path.to_path_buf(),
                ));
            }
        }

        // 3. Cold path: stream 1 MiB verified chunks directly into an exclusive staging file and
        //    publish atomically under the retirement gate only after full verification succeeds.
        let mut staging = match self.inner.cache.create_staging_file() {
            Ok(s) => s,
            Err(err) => {
                self.record_read_error(&err);
                return Err(OpenReadError::wrap_io_error(
                    store_err_to_io(&err),
                    path.to_path_buf(),
                ));
            }
        };
        let staging_name = staging.name().to_owned();

        match storage::fetch_segment_to_staging(&self.inner.ctx, &name, staging.file_mut()) {
            Ok(Some(_size)) => {
                if let Err(err) = self.inner.cache.publish_staging_file(staging, &name) {
                    self.record_read_error(&err);
                    return Err(OpenReadError::wrap_io_error(
                        store_err_to_io(&err),
                        path.to_path_buf(),
                    ));
                }
                #[cfg(feature = "testkit")]
                fire_after_publish_before_reopen_hook(self.inner.ctx.schema().as_str(), &name);
                match self.inner.cache.open_cached_handle(&name) {
                    Ok(Some(handle)) => {
                        if self.insert_cached_handle(name, &handle) {
                            return Ok(handle);
                        }
                        let err = StoreError::Retired { to: None };
                        self.record_read_error(&err);
                        Err(OpenReadError::wrap_io_error(
                            store_err_to_io(&err),
                            path.to_path_buf(),
                        ))
                    }
                    Ok(None) => {
                        if !name.ends_with(".pos") {
                            self.record_read_error(&StoreError::NotFound);
                        }
                        Err(OpenReadError::FileDoesNotExist(path.to_path_buf()))
                    }
                    Err(err) => {
                        self.record_read_error(&err);
                        Err(OpenReadError::wrap_io_error(
                            store_err_to_io(&err),
                            path.to_path_buf(),
                        ))
                    }
                }
            }
            Ok(None) => {
                drop(staging);
                self.inner.cache.discard_staging_file(&staging_name);
                if !name.ends_with(".pos") {
                    self.record_read_error(&StoreError::NotFound);
                }
                Err(OpenReadError::FileDoesNotExist(path.to_path_buf()))
            }
            Err(err) => {
                drop(staging);
                self.inner.cache.discard_staging_file(&staging_name);
                self.record_read_error(&err);
                Err(OpenReadError::wrap_io_error(
                    store_err_to_io(&err),
                    path.to_path_buf(),
                ))
            }
        }
    }

    fn delete(&self, path: &Path) -> Result<(), DeleteError> {
        let name = validate_index_file_name(path).map_err(|e| DeleteError::IoError {
            io_error: Arc::new(store_err_to_io(&e)),
            filepath: path.to_path_buf(),
        })?;
        match storage::mark_deleted(&self.inner.ctx, &name) {
            Ok(true) => Ok(()),
            Ok(false) => Err(DeleteError::FileDoesNotExist(path.to_path_buf())),
            Err(err) => {
                self.record_writer_error(&err);
                Err(DeleteError::IoError {
                    io_error: Arc::new(store_err_to_io(&err)),
                    filepath: path.to_path_buf(),
                })
            }
        }
    }

    fn exists(&self, path: &Path) -> Result<bool, OpenReadError> {
        let name = validate_index_file_name(path)
            .map_err(|e| OpenReadError::wrap_io_error(store_err_to_io(&e), path.to_path_buf()))?;

        if is_atomic_name(&name) {
            // Pinned reader threads always observe their committed immutable snapshot, never a
            // concurrent writer's staged `pending_managed`.
            if !self.is_current_thread_pinned() && name == MANAGED_FILE {
                let st = self
                    .inner
                    .writer_state
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                if st.active && st.pending_managed.is_some() {
                    return Ok(true);
                }
            }
            match self.read_atomic_from_pin_or_sync(&name) {
                Ok(opt) => return Ok(opt.is_some()),
                Err(err) => {
                    self.record_read_error(&err);
                    return Err(OpenReadError::wrap_io_error(
                        store_err_to_io(&err),
                        path.to_path_buf(),
                    ));
                }
            }
        }

        match storage::segment_exists(&self.inner.ctx, &name, false) {
            Ok(found) => Ok(found),
            Err(err) => {
                self.record_read_error(&err);
                Err(OpenReadError::wrap_io_error(
                    store_err_to_io(&err),
                    path.to_path_buf(),
                ))
            }
        }
    }

    fn open_write(&self, path: &Path) -> Result<WritePtr, OpenWriteError> {
        let name = validate_index_file_name(path)
            .map_err(|e| OpenWriteError::wrap_io_error(store_err_to_io(&e), path.to_path_buf()))?;

        match storage::segment_exists(&self.inner.ctx, &name, true) {
            Ok(true) => return Err(OpenWriteError::FileAlreadyExists(path.to_path_buf())),
            Ok(false) => {}
            Err(err) => {
                self.record_writer_error(&err);
                return Err(OpenWriteError::wrap_io_error(
                    store_err_to_io(&err),
                    path.to_path_buf(),
                ));
            }
        }

        let staging = self.inner.cache.create_staging_file().map_err(|err| {
            self.record_writer_error(&err);
            OpenWriteError::wrap_io_error(store_err_to_io(&err), path.to_path_buf())
        })?;
        let staging_name = staging.name().to_owned();
        let sink = PgWriteSink {
            dir: self.clone(),
            name,
            staging: Some(staging),
            staging_name,
            total_len: 0,
            terminated: false,
        };
        Ok(BufWriter::new(Box::new(sink)))
    }

    fn atomic_read(&self, path: &Path) -> Result<Vec<u8>, OpenReadError> {
        let name = validate_index_file_name(path)
            .map_err(|e| OpenReadError::wrap_io_error(store_err_to_io(&e), path.to_path_buf()))?;

        if !self.is_current_thread_pinned() && name == MANAGED_FILE {
            let st = self
                .inner
                .writer_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if st.active
                && let Some(bytes) = &st.pending_managed
            {
                return Ok(bytes.clone());
            }
        }

        match self.read_atomic_from_pin_or_sync(&name) {
            Ok(Some(bytes)) => Ok(bytes),
            Ok(None) => Err(OpenReadError::FileDoesNotExist(path.to_path_buf())),
            Err(err) => {
                self.record_read_error(&err);
                Err(OpenReadError::wrap_io_error(
                    store_err_to_io(&err),
                    path.to_path_buf(),
                ))
            }
        }
    }

    fn atomic_write(&self, path: &Path, data: &[u8]) -> io::Result<()> {
        let name = validate_index_file_name(path).map_err(|e| store_err_to_io(&e))?;

        let writer_info = {
            let mut st = self
                .inner
                .writer_state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            if st.active {
                if name == MANAGED_FILE {
                    st.pending_managed = Some(data.to_vec());
                    return Ok(());
                }
                let expected_gen = st.expected_generation.ok_or_else(|| {
                    io::Error::other("active writer lock missing expected generation")
                })?;
                let conn = st
                    .conn
                    .clone()
                    .ok_or_else(|| io::Error::other("active writer lock missing connection"))?;
                let pending = st.pending_managed.take();
                Some((conn, expected_gen, pending))
            } else {
                None
            }
        };

        if let Some((conn, expected_gen, pending_managed)) = writer_info {
            let new_applied = if name == META_FILE {
                match parse_applied_rev_from_meta(data) {
                    Ok(rev) => Some(rev),
                    Err(err) => {
                        self.record_writer_error(&err);
                        return Err(store_err_to_io(&err));
                    }
                }
            } else {
                None
            };

            let mut batch: Vec<(String, Vec<u8>)> = Vec::with_capacity(2);
            batch.push((name.clone(), data.to_vec()));
            if let Some(managed) = &pending_managed {
                batch.push((MANAGED_FILE.to_owned(), managed.clone()));
            } else if name == META_FILE && expected_gen == 0 {
                batch.push((MANAGED_FILE.to_owned(), b"[]".to_vec()));
            }

            #[cfg(feature = "testkit")]
            fire_before_atomic_cas_commit_hook(self.inner.ctx.schema().as_str(), &name);

            match self.commit_atomic_cas_and_cache(Some(&conn), expected_gen, new_applied, batch) {
                Ok(new_gen) => {
                    let committed_live_files = if name == META_FILE {
                        parse_meta_summary(data)
                            .map(|s| s.live_files)
                            .unwrap_or_default()
                    } else {
                        std::collections::HashSet::new()
                    };
                    let committed_managed = pending_managed
                        .as_deref()
                        .and_then(|b| parse_managed_paths(b).ok())
                        .unwrap_or_default();
                    let mut st = self
                        .inner
                        .writer_state
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner);
                    st.expected_generation = Some(new_gen);
                    if name == META_FILE {
                        st.committed = true;
                        st.uploaded_in_session.retain(|fname| {
                            !is_file_live_in_metadata(
                                fname,
                                &committed_managed,
                                &committed_live_files,
                            )
                        });
                    }
                    Ok(())
                }
                Err(err) => {
                    {
                        let mut st = self
                            .inner
                            .writer_state
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner);
                        if st.pending_managed.is_none() {
                            st.pending_managed = pending_managed;
                        }
                    }
                    self.record_writer_error(&err);
                    Err(store_err_to_io(&err))
                }
            }
        } else {
            let expected_gen = self
                .inner
                .atomic_cache
                .read()
                .unwrap_or_else(PoisonError::into_inner)
                .generation
                .unwrap_or(0);
            let new_applied = if name == META_FILE {
                match parse_applied_rev_from_meta(data) {
                    Ok(rev) => Some(rev),
                    Err(err) => {
                        self.record_writer_error(&err);
                        return Err(store_err_to_io(&err));
                    }
                }
            } else {
                None
            };
            let mut batch = vec![(name.clone(), data.to_vec())];
            if name == META_FILE && expected_gen == 0 {
                batch.push((MANAGED_FILE.to_owned(), b"[]".to_vec()));
            }
            match self.commit_atomic_cas_and_cache(None, expected_gen, new_applied, batch) {
                Ok(_) => Ok(()),
                Err(err) => {
                    self.record_writer_error(&err);
                    Err(store_err_to_io(&err))
                }
            }
        }
    }

    fn sync_directory(&self) -> io::Result<()> {
        Ok(())
    }

    fn acquire_lock(&self, lock: &Lock) -> Result<DirectoryLock, LockError> {
        if lock.filepath == INDEX_WRITER_LOCK.filepath {
            let dir_for_acquire = self.clone();
            let on_acquire = Box::new(move |conn: &Arc<PgDedicatedConnection>| {
                let _ = storage::reconcile_uncommitted_segments(&dir_for_acquire.inner.ctx, conn)?;
                // Refresh this thread's pin (if pinned during `PgIndex::open`) under the newly
                // acquired lock so a concurrent opener waiting for first initialization observes
                // the committed `meta.json` instead of re-creating an empty index.
                dir_for_acquire.refresh_pin_if_present()?;
                let _ = dir_for_acquire.purge_deleted_files();
                Ok(())
            });
            let dir_for_flush = self.clone();
            let flush_cb = Box::new(
                move |conn: &Arc<PgDedicatedConnection>, expected_gen: i64, managed: &[u8]| {
                    dir_for_flush
                        .commit_atomic_cas_and_cache(
                            Some(conn),
                            expected_gen,
                            None,
                            vec![(MANAGED_FILE.to_owned(), managed.to_vec())],
                        )
                        .ok()
                },
            );
            let dir_for_abort = self.clone();
            let abort_cb = Box::new(move |conn: &Arc<PgDedicatedConnection>, names: &[String]| {
                let _ = storage::soft_delete_names_on_conn(&dir_for_abort.inner.ctx, conn, names);
                let mut hcache = dir_for_abort
                    .inner
                    .handle_cache
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                for name in names {
                    hcache.remove(name);
                }
                drop(hcache);
                for name in names {
                    dir_for_abort.inner.cache.remove_file(name);
                }
            });
            return PgWriterLockGuard::try_acquire(
                &self.inner.ctx.pool,
                &self.inner.ctx.schema,
                Arc::clone(&self.inner.writer_state),
                on_acquire,
                flush_cb,
                abort_cb,
            );
        }
        if lock.filepath == META_LOCK.filepath {
            return self.inner.meta_lock.acquire(lock.is_blocking);
        }
        let name = lock.filepath.to_string_lossy().into_owned();
        self.inner.custom_locks.acquire(&name, lock.is_blocking)
    }

    fn watch(&self, _watch_callback: WatchCallback) -> tantivy::Result<WatchHandle> {
        Ok(WatchHandle::empty())
    }
}

fn store_err_to_io(err: &StoreError) -> io::Error {
    match err {
        StoreError::Busy => io::Error::new(io::ErrorKind::WouldBlock, err.to_string()),
        StoreError::NotFound => io::Error::new(io::ErrorKind::NotFound, err.to_string()),
        StoreError::Invalid(_) => io::Error::new(io::ErrorKind::InvalidInput, err.to_string()),
        StoreError::Corrupt(_) => io::Error::new(io::ErrorKind::InvalidData, err.to_string()),
        _ => io::Error::other(err.to_string()),
    }
}
