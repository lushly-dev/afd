//! PostgreSQL lexical search index (`PgIndex` over [`PgDirectory`] and `umbel-store-lexical`;
//! phase 6 specification, section 4.8; D139).
//!
//! Runs the exact same tantivy schema 3, per-reader BM25 statistics, bounded per-token prefix
//! vocabularies (D232), total tie ordering, and snippet generator as `umbel-store-lexical`, over
//! [`PgDirectory`]'s sealed 1 MiB PostgreSQL chunks, compare-and-set `index_meta.generation`,
//! dedicated-connection `INDEX_WRITER_LOCK`, 10-minute deferred deletion with background purge
//! maintenance, and local mode-`0700` plaintext cache (`state/cache/index/<backend>/<schema>/`).

pub mod cache;
#[cfg(test)]
mod cache_tests;
pub(crate) mod codec;
pub mod directory;
pub mod instance_cache;
mod locks;
mod storage;
mod storage_gc;
mod sweep_lock;

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError, RwLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use tantivy::directory::error::{DeleteError, LockError, OpenReadError, OpenWriteError};
use tantivy::directory::{
    Directory, DirectoryLock, FileHandle, Lock, META_LOCK, OwnedBytes, WatchCallback, WatchHandle,
    WritePtr,
};
use umbel_store::{
    ChunkHit, DocId, IndexChunk, IndexQuery, IndexWriterSession, ReaderFilter, Rev, SearchIndex,
    StoreError,
};
use umbel_store_lexical::{IndexCheck, IndexInfo, LexicalIndex, NoopMetaLock};

pub use cache::{
    cleanup_unregistered_index_caches, cleanup_unregistered_index_caches_from_db,
    remove_space_index_cache,
};
pub use codec::{DEFAULT_DELETE_GRACE, INDEX_CHUNK_BYTES};
pub use directory::PgDirectory;
#[cfg(feature = "testkit")]
pub use directory::{
    AfterAtomicLoadHook, AfterPublishBeforeReopenHook, AfterWritePublishHook,
    BeforeAtomicCasCommitHook, set_after_atomic_load_hook, set_after_publish_before_reopen_hook,
    set_after_write_publish_hook, set_before_atomic_cas_commit_hook,
};
pub use instance_cache::InstanceCacheRoot;
#[cfg(feature = "testkit")]
pub use storage::{UploadAfterChunkHook, set_upload_after_chunk_hook};

/// Callback type for [`set_open_after_pin_hook`].
#[cfg(feature = "testkit")]
pub type OpenAfterPinHook = Arc<dyn Fn(&str) + Send + Sync>;

#[cfg(feature = "testkit")]
static OPEN_AFTER_PIN_HOOK: Mutex<Option<OpenAfterPinHook>> = Mutex::new(None);

/// Testkit hook invoked in [`PgIndex::open_with_delete_grace`] right after pinning the initial
/// generation and before `LexicalIndex::open` checks `meta.json` / acquires `INDEX_WRITER_LOCK`
/// (used by concurrent first-open regression tests).
#[cfg(feature = "testkit")]
pub fn set_open_after_pin_hook(hook: Option<OpenAfterPinHook>) {
    *OPEN_AFTER_PIN_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = hook;
}

#[cfg(feature = "testkit")]
fn fire_open_after_pin_hook(schema: &str) {
    let hook = OPEN_AFTER_PIN_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    if let Some(f) = hook {
        f(schema);
    }
}

/// Callback type for [`set_reload_before_lock_hook`].
#[cfg(feature = "testkit")]
pub type ReloadBeforeLockHook = Arc<dyn Fn(&str, u64) + Send + Sync>;

#[cfg(feature = "testkit")]
static RELOAD_BEFORE_LOCK_HOOK: Mutex<Option<ReloadBeforeLockHook>> = Mutex::new(None);

/// Testkit hook invoked in `PgIndex::with_consistent_reader` right after `sync_generation_snapshot`
/// returns `(target_gen, target_snap)` and before acquiring `inner` (used by out-of-order reload
/// regression tests to prove an older synced reader can never regress the published `IndexReader`).
#[cfg(feature = "testkit")]
pub fn set_reload_before_lock_hook(hook: Option<ReloadBeforeLockHook>) {
    *RELOAD_BEFORE_LOCK_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = hook;
}

#[cfg(feature = "testkit")]
fn fire_reload_before_lock_hook(schema: &str, target_gen: u64) {
    let hook = RELOAD_BEFORE_LOCK_HOOK
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    if let Some(f) = hook {
        f(schema, target_gen);
    }
}

use cache::{LocalIndexCache, cleanup_unregistered_siblings_on_startup, validate_index_file_name};
use codec::{parse_managed_paths, parse_meta_summary, validate_tantivy_checksum_streaming};
use directory::{MANAGED_FILE, META_FILE, PinnedSnapshot};

use crate::space::{IndexRetireHook, PgSpaceContext};

struct LoadedIndex {
    lexical: LexicalIndex,
    /// Monotonic generation currently loaded into `lexical`'s `IndexReader`.
    generation: u64,
    /// Exact immutable `(generation, files)` snapshot matching `lexical`'s reloaded `IndexReader`.
    snapshot: PinnedSnapshot,
}

/// `Drop`-stopped background maintenance sweeper that refreshes generation, purges expired
/// soft-deleted segment files, and prunes stale local cache entries even on an idle instance with
/// no subsequent foreground calls (section 4.8).
struct PurgeMaintenance {
    stop: Arc<(Mutex<bool>, Condvar)>,
    handle: Option<JoinHandle<()>>,
}

impl PurgeMaintenance {
    fn spawn(dir: PgDirectory) -> Self {
        let stop = Arc::new((Mutex::new(false), Condvar::new()));
        let stop_bg = Arc::clone(&stop);
        let interval = dir
            .delete_grace()
            .clamp(Duration::from_millis(25), Duration::from_secs(60));
        let handle = std::thread::Builder::new()
            .name("umbel-pg-idx-purge".to_owned())
            .spawn(move || {
                let (lock, cvar) = &*stop_bg;
                loop {
                    let stopped = {
                        let guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
                        if *guard {
                            true
                        } else {
                            let (guard, _) = cvar
                                .wait_timeout(guard, interval)
                                .unwrap_or_else(PoisonError::into_inner);
                            *guard
                        }
                    };
                    if stopped {
                        break;
                    }
                    if dir.is_cache_retired() {
                        let _ = dir.retire_cache();
                        break;
                    }
                    // Refresh committed generation first so an idle reader whose sibling already
                    // won the PostgreSQL purge still updates its manifest and prunes obsolete
                    // local plaintext files once `delete_grace` elapses.
                    match dir.sync_generation() {
                        Ok(_) => {}
                        Err(StoreError::Retired { .. }) => {
                            let _ = dir.retire_cache();
                            break;
                        }
                        Err(_) => {}
                    }
                    match dir.purge_deleted_files() {
                        Ok(_) => {}
                        Err(StoreError::Retired { .. }) => {
                            let _ = dir.retire_cache();
                            break;
                        }
                        Err(_) => {
                            dir.prune_stale_local_cache();
                        }
                    }
                }
            })
            .ok();
        Self { stop, handle }
    }
}

impl Drop for PurgeMaintenance {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.stop;
        {
            let mut stopped = lock.lock().unwrap_or_else(PoisonError::into_inner);
            *stopped = true;
        }
        cvar.notify_all();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

/// RAII guard ensuring any standby dedicated connection cached during `INDEX_WRITER_LOCK` polling
/// is released as soon as [`PgIndex::writer`] finishes.
struct StandbyConnGuard<'a> {
    dir: &'a PgDirectory,
}

impl Drop for StandbyConnGuard<'_> {
    fn drop(&mut self) {
        self.dir.clear_standby_conn();
    }
}

/// PostgreSQL [`SearchIndex`] implementation for one space (phase 6 specification, section 4.8).
pub struct PgIndex {
    ctx: PgSpaceContext,
    dir: PgDirectory,
    lock_timeout: Duration,
    managed_gen: Arc<AtomicU64>,
    /// Holds `LexicalIndex` together with the monotonic generation and exact immutable
    /// `PinnedSnapshot` its `IndexReader` has been reloaded to. Readers at the published
    /// generation hold `.read()` concurrently and pin to `guard.snapshot`; advancing generation
    /// takes `.write()` once, reloads Tantivy's `IndexReader` while pinned to the newer snapshot,
    /// and updates `(generation, snapshot)` atomically.
    inner: RwLock<LoadedIndex>,
    _retire_hook: Arc<IndexRetireHook>,
    _purge_maintenance: PurgeMaintenance,
}

impl std::fmt::Debug for PgIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgIndex")
            .field("backend_id", &self.ctx.backend_id)
            .field("schema", &self.ctx.schema)
            .field("cache_dir", &self.dir.cache_dir())
            .field("lock_timeout", &self.lock_timeout)
            .finish_non_exhaustive()
    }
}

impl PgIndex {
    /// Open (creating when new) the PostgreSQL lexical index for `ctx`, sweeping any unregistered
    /// or retired sibling schema caches when `ctx.schema()` is registered in `umbel_meta.spaces`,
    /// storing its local plaintext cache under `<cache_root>/<backend_id>/<schema>/` (mode `0700`)
    /// with the specification's 10-minute deferred-deletion grace period.
    ///
    /// Each live [`PgIndex`] instance should use its own `cache_root` (in-flight writer and pinned
    /// reader cache-prune protection is scoped to one [`PgDirectory`] instance).
    ///
    /// # Errors
    /// [`StoreError::Retired`] if the space is retired (deleting any local cache first),
    /// [`StoreError::Busy`] if initial creation cannot acquire `INDEX_WRITER_LOCK` within
    /// `lock_timeout`, or database/keyring/cache errors.
    pub fn open(
        ctx: PgSpaceContext,
        cache_root: impl AsRef<Path>,
        lock_timeout: Duration,
    ) -> Result<Self, StoreError> {
        Self::open_with_delete_grace(ctx, cache_root, lock_timeout, DEFAULT_DELETE_GRACE)
    }

    /// Open (creating when new) the PostgreSQL lexical index with an explicit deferred-deletion
    /// grace period (useful for integration tests exercising purge after expiry).
    ///
    /// # Errors
    /// Same as [`Self::open`].
    pub fn open_with_delete_grace(
        ctx: PgSpaceContext,
        cache_root: impl AsRef<Path>,
        lock_timeout: Duration,
        delete_grace: Duration,
    ) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let cache_root_path = cache_root.as_ref();
        let _ = cleanup_unregistered_siblings_on_startup(
            cache_root_path,
            ctx.backend_id(),
            ctx.schema(),
            &ctx.pool,
        )?;
        let ctx = ctx.clone_with_isolated_binding();
        let cache = LocalIndexCache::open(
            cache_root_path,
            ctx.backend_id(),
            ctx.schema(),
            Arc::clone(&ctx.index_cache_gate),
        )?;
        // Pin this `PgIndex` to the live `head.store_id` at open time so a retained handle cannot
        // serve a stale local snapshot if the schema is later retired (resetting `generation = 0`)
        // and re-prepared under a new `store_id`.
        if ctx.move_writer_guard.is_none() && ctx.bound_store_id().is_none() {
            let (initial_head, _) = storage::read_head_and_generation(&ctx)?;
            ctx.bind_store_id(&initial_head.store_id);
        }
        let dir = PgDirectory::new(ctx.clone(), cache, delete_grace);

        // Register this cache root and retire hook on the shared context so even a bare
        // `PgSpaceAdmin::new(ctx).retire()` removes every opened cache root before completion.
        ctx.register_index_cache_root(cache_root_path);
        let dir_for_hook = dir.clone();
        let retire_hook: Arc<IndexRetireHook> =
            Arc::new(move || dir_for_hook.retire_cache_locked());
        ctx.register_index_retire_hook(Arc::downgrade(&retire_hook));

        let (_pinned_gen, pin) = dir.sync_and_pin_generation()?;
        #[cfg(feature = "testkit")]
        fire_open_after_pin_hook(ctx.schema().as_str());
        dir.clear_read_error();
        dir.clear_writer_error();
        let mut deferred = false;
        let lexical = match LexicalIndex::open(dir.clone(), lock_timeout, Arc::new(NoopMetaLock)) {
            Ok(lex) => lex,
            Err(err) => {
                let error = dir
                    .take_writer_error()
                    .or_else(|| dir.take_read_error())
                    .unwrap_or(err);
                if !matches!(error, StoreError::Frozen) {
                    return Err(error);
                }
                // A frozen space cannot create the new schema. Expose an unindexed
                // reader until thaw. Never let a writer commit to the RAM directory.
                deferred = true;
                LexicalIndex::open(
                    tantivy::directory::RamDirectory::create(),
                    lock_timeout,
                    Arc::new(NoopMetaLock),
                )?
            }
        };
        let managed_gen = pin.current_generation();
        let loaded_snapshot = pin.snapshot().unwrap_or_else(|| PinnedSnapshot {
            generation: i64::try_from(managed_gen).unwrap_or(0),
            files: HashMap::new(),
        });
        drop(pin);

        let purge_maintenance = PurgeMaintenance::spawn(dir.clone());
        Ok(Self {
            ctx,
            dir,
            lock_timeout,
            managed_gen: Arc::new(AtomicU64::new(if deferred {
                u64::MAX
            } else {
                managed_gen
            })),
            inner: RwLock::new(LoadedIndex {
                lexical,
                generation: managed_gen,
                snapshot: loaded_snapshot,
            }),
            _retire_hook: retire_hook,
            _purge_maintenance: purge_maintenance,
        })
    }

    /// Underlying [`PgDirectory`] (for diagnostics and cache integration tests).
    #[must_use]
    pub fn directory(&self) -> &PgDirectory {
        &self.dir
    }

    /// Local cache directory (`<cache_root>/<backend>/<schema>/`).
    #[must_use]
    pub fn cache_dir(&self) -> &Path {
        self.dir.cache_dir()
    }

    /// Last background/opportunistic purge verification error, if any.
    pub(crate) fn last_purge_error(&self) -> Option<String> {
        self.dir.last_purge_error()
    }

    /// Read the space's current `index_meta.generation` from PostgreSQL (reloading local atomic
    /// metadata if it moved).
    ///
    /// # Errors
    /// [`StoreError::Retired`] or database errors.
    pub fn generation(&self) -> Result<u64, StoreError> {
        self.dir.sync_generation()
    }

    /// Purge soft-deleted segment files whose deferred-deletion grace period has elapsed.
    ///
    /// # Errors
    /// [`StoreError::Frozen`] / [`StoreError::Retired`] / [`StoreError::Corrupt`] / database
    /// errors.
    pub fn purge_deleted_files(&self) -> Result<u64, StoreError> {
        self.dir.purge_deleted_files()
    }

    /// Execute a read operation on `inner.lexical` pinned to the exact immutable `PinnedSnapshot`
    /// published on `LoadedIndex`, reloading Tantivy's `IndexReader` exclusively under
    /// `inner.write()` whenever `target_gen > guard.generation` so an older concurrent reader can
    /// never regress `IndexReader` or observe mismatched `(chunks, applied)` across generations.
    fn with_consistent_reader<T>(
        &self,
        op: impl FnOnce(&LexicalIndex) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        umbel_store::blocking::check()?;
        let (target_gen, target_snap) = self.dir.sync_generation_snapshot()?;
        self.refresh_deferred(target_gen)?;
        #[cfg(feature = "testkit")]
        fire_reload_before_lock_hook(self.ctx.schema().as_str(), target_gen);

        loop {
            {
                let guard = self.inner.read().unwrap_or_else(PoisonError::into_inner);
                if guard.generation >= target_gen {
                    let _pin = self.dir.pin_snapshot(guard.snapshot.clone());
                    self.dir.clear_read_error();
                    return op(&guard.lexical)
                        .map_err(|err| self.dir.take_read_error().unwrap_or(err));
                }
            }

            let mut guard = self.inner.write().unwrap_or_else(PoisonError::into_inner);
            if guard.generation < target_gen {
                let _pin = self.dir.pin_snapshot(target_snap.clone());
                self.dir.clear_read_error();
                // `LexicalIndex::info(0)` calls `self.reader.reload()` while pinned to
                // `target_snap`, publishing the new searcher under the exclusive write lock.
                let _ = guard
                    .lexical
                    .info(0)
                    .map_err(|err| self.dir.take_read_error().unwrap_or(err))?;
                guard.generation = target_gen;
                guard.snapshot = target_snap.clone();
            }
            drop(guard);
        }
    }

    /// Count live chunks readable by `reader` at the exact `target_snap` captured by
    /// `PgSpaceAdmin::show`'s `REPEATABLE READ` transaction.
    ///
    /// Returns `Ok(None)` if this `PgIndex` has already advanced past `target_snap.generation`
    /// (signaling `show()` to re-read its transaction at the newer generation without ever
    /// regressing `IndexReader`).
    pub(crate) fn count_readable_at_snapshot(
        &self,
        target_snap: PinnedSnapshot,
        reader: &ReaderFilter,
    ) -> Result<Option<u64>, StoreError> {
        umbel_store::blocking::check()?;
        if self.managed_gen.load(Ordering::Acquire) == u64::MAX {
            return count_readable_bare_at_snapshot(&self.ctx, target_snap, reader);
        }
        let target_gen = u64::try_from(target_snap.generation).map_err(|_| {
            StoreError::Corrupt(format!("negative generation {}", target_snap.generation))
        })?;
        loop {
            {
                let guard = self.inner.read().unwrap_or_else(PoisonError::into_inner);
                if guard.generation == target_gen {
                    let _pin = self.dir.pin_snapshot(guard.snapshot.clone());
                    self.dir.clear_read_error();
                    let count = guard
                        .lexical
                        .count_readable(reader)
                        .map_err(|err| self.dir.take_read_error().unwrap_or(err))?;
                    return Ok(Some(count));
                }
                if guard.generation > target_gen {
                    return Ok(None);
                }
            }

            let mut guard = self.inner.write().unwrap_or_else(PoisonError::into_inner);
            if guard.generation < target_gen {
                let _pin = self.dir.pin_snapshot(target_snap.clone());
                self.dir.clear_read_error();
                let _ = guard
                    .lexical
                    .info(0)
                    .map_err(|err| self.dir.take_read_error().unwrap_or(err))?;
                guard.generation = target_gen;
                guard.snapshot = target_snap.clone();
            } else if guard.generation > target_gen {
                return Ok(None);
            }
            drop(guard);
        }
    }

    /// Live index summary (`applied`, `schema_version`, `segments`, live `chunks`, live `bytes`)
    /// captured from one consistent generation (so `bytes` never disagrees with `applied`,
    /// `segments`, and `chunks` under concurrent commits) for [`crate::PgSpaceAdmin::show`].
    ///
    /// # Errors
    /// [`StoreError::Retired`] / [`StoreError::Corrupt`] / database errors.
    pub fn info(&self) -> Result<IndexInfo, StoreError> {
        umbel_store::blocking::check()?;
        for _ in 0..crate::space::MAX_EPOCH_RETRIES {
            let snap = match storage_gc::load_verified_index_snapshot(&self.ctx) {
                Ok(s) => s,
                Err(err) => {
                    if matches!(err, StoreError::Retired { .. }) {
                        let _ = self.dir.retire_cache();
                    }
                    return Err(err);
                }
            };
            let target_gen = snap.generation;
            self.refresh_deferred(target_gen)?;
            let live_bytes = snap.live_bytes;
            #[cfg(feature = "testkit")]
            fire_reload_before_lock_hook(self.ctx.schema().as_str(), target_gen);

            loop {
                {
                    let guard = self.inner.read().unwrap_or_else(PoisonError::into_inner);
                    if guard.generation == target_gen {
                        let _pin = self.dir.pin_snapshot(guard.snapshot.clone());
                        self.dir.clear_read_error();
                        return guard
                            .lexical
                            .info(if self.managed_gen.load(Ordering::Acquire) == u64::MAX {
                                0
                            } else {
                                live_bytes
                            })
                            .map_err(|err| self.dir.take_read_error().unwrap_or(err));
                    }
                    if guard.generation > target_gen {
                        // Another caller already advanced `inner` past `target_gen`; re-read
                        // `(generation, snapshot, live_bytes)` together so `bytes` matches.
                        break;
                    }
                }

                let mut guard = self.inner.write().unwrap_or_else(PoisonError::into_inner);
                if guard.generation < target_gen {
                    let _pin = self.dir.pin_snapshot(snap.snapshot.clone());
                    self.dir.clear_read_error();
                    let _ = guard
                        .lexical
                        .info(0)
                        .map_err(|err| self.dir.take_read_error().unwrap_or(err))?;
                    guard.generation = target_gen;
                    guard.snapshot = snap.snapshot.clone();
                } else if guard.generation > target_gen {
                    break;
                }
                drop(guard);
            }
        }
        Err(StoreError::Busy)
    }

    /// Count live chunks readable by `reader` (for [`crate::PgSpaceAdmin::show`]).
    ///
    /// # Errors
    /// [`StoreError::Retired`] / [`StoreError::Corrupt`] / database errors.
    pub fn count_readable(&self, reader: &ReaderFilter) -> Result<u64, StoreError> {
        self.with_consistent_reader(|lex| lex.count_readable(reader))
    }

    /// Validate committed PostgreSQL `index_files` presence AND tantivy CRC-32 checksums of every
    /// live segment file from one `REPEATABLE READ` `(meta.json, .managed.json, index_files)`
    /// snapshot incrementally in 1 MiB ranges so `store-check` catches missing PostgreSQL rows
    /// even when the local cache is warm and never allocates a whole segment component into memory
    /// (for [`crate::PgSpaceAdmin::check`]).
    ///
    /// # Errors
    /// [`StoreError::Retired`] / [`StoreError::Corrupt`] / database errors.
    pub fn check(&self) -> Result<IndexCheck, StoreError> {
        umbel_store::blocking::check()?;
        let verified = match storage_gc::load_verified_index_snapshot(&self.ctx) {
            Ok(s) => s,
            Err(err) => {
                if matches!(err, StoreError::Retired { .. }) {
                    let _ = self.dir.retire_cache();
                }
                return Err(err);
            }
        };
        let pin_gen = verified.generation;
        if pin_gen == 0 {
            return Ok(IndexCheck {
                damaged: Vec::new(),
            });
        }
        let pin = self.dir.pin_snapshot(verified.snapshot);
        let meta_bytes = pin.atomic_file(META_FILE).ok_or_else(|| {
            StoreError::Corrupt(format!("missing `{META_FILE}` at generation {pin_gen}"))
        })?;
        let managed_bytes = pin.atomic_file(MANAGED_FILE).ok_or_else(|| {
            StoreError::Corrupt(format!("missing `{MANAGED_FILE}` at generation {pin_gen}"))
        })?;
        let summary = parse_meta_summary(&meta_bytes)?;
        let managed = parse_managed_paths(&managed_bytes)?;

        let mut missing_required: Vec<String> = summary
            .required_files
            .iter()
            .filter(|req| !managed.contains(*req))
            .cloned()
            .collect();
        if !missing_required.is_empty() {
            missing_required.sort();
            return Err(StoreError::Corrupt(format!(
                "required segment component(s) missing from committed `{MANAGED_FILE}`: {}",
                missing_required.join(", ")
            )));
        }

        let mut check_set: HashSet<String> = managed
            .into_iter()
            .filter(|f| f != META_FILE && f != MANAGED_FILE && summary.live_files.contains(f))
            .collect();
        check_set.extend(summary.required_files);
        let mut live_files: Vec<String> = check_set.into_iter().collect();
        live_files.sort();

        // Confirm every required/managed live segment file has a verified live header row in
        // PostgreSQL's `index_files` in the same snapshot, so a deleted remote row cannot hide
        // behind a warm local cache.
        for fname in &live_files {
            if !verified.live_file_names.contains(fname) {
                return Err(StoreError::Corrupt(format!(
                    "committed live segment file `{fname}` is missing or deleted in index_files"
                )));
            }
        }

        let mut damaged = Vec::new();
        for fname in live_files {
            self.dir.clear_read_error();
            let handle = match self.dir.get_file_handle(Path::new(&fname)) {
                Ok(h) => h,
                Err(err) => {
                    if let Some(typed) = self.dir.take_read_error() {
                        return Err(typed);
                    }
                    return Err(StoreError::Corrupt(format!(
                        "cannot open live segment file `{fname}`: {err}"
                    )));
                }
            };
            match validate_tantivy_checksum_streaming(handle, &fname) {
                Ok(true) => {}
                Ok(false) => damaged.push(fname),
                Err(err) => return Err(err),
            }
        }
        Ok(IndexCheck { damaged })
    }

    /// Total term entries inspected by prefix expansion since open or reset (#3298 / D232).
    #[must_use]
    pub fn prefix_terms_visited(&self) -> u64 {
        self.inner
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .lexical
            .prefix_terms_visited()
    }

    /// Reset the prefix-expansion work counter (#3298 / D232).
    pub fn reset_prefix_terms_visited(&self) {
        self.inner
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .lexical
            .reset_prefix_terms_visited();
    }

    // PostgreSQL generations fit in i64. The sentinel marks a frozen open
    // with no writable index. A peer may have migrated it since the thaw.
    fn refresh_deferred(&self, generation: u64) -> Result<(), StoreError> {
        if self.managed_gen.load(Ordering::Acquire) == u64::MAX
            && self
                .inner
                .read()
                .unwrap_or_else(PoisonError::into_inner)
                .generation
                < generation
        {
            self.refresh_for_writer(generation)?;
        }
        Ok(())
    }

    /// Reload the underlying [`LexicalIndex`] under a pinned snapshot so `ManagedDirectory`'s
    /// in-memory `managed_paths` matches the exact snapshot generation that supplied it.
    fn refresh_for_writer(&self, target_gen: u64) -> Result<(), StoreError> {
        let mut guard = self.inner.write().unwrap_or_else(PoisonError::into_inner);
        if self.managed_gen.load(Ordering::Acquire) == target_gen {
            return Ok(());
        }
        let (_pinned_gen, pin) = self.dir.sync_and_pin_generation()?;
        self.dir.clear_read_error();
        self.dir.clear_writer_error();
        let lexical =
            LexicalIndex::open(self.dir.clone(), self.lock_timeout, Arc::new(NoopMetaLock))
                .map_err(|err| {
                    self.dir
                        .take_writer_error()
                        .or_else(|| self.dir.take_read_error())
                        .unwrap_or(err)
                })?;
        let loaded_gen = pin.current_generation();
        let loaded_snap = pin.snapshot().unwrap_or_else(|| PinnedSnapshot {
            generation: i64::try_from(loaded_gen).unwrap_or(0),
            files: HashMap::new(),
        });
        drop(pin);
        guard.lexical = lexical;
        guard.generation = loaded_gen;
        guard.snapshot = loaded_snap;
        self.managed_gen.store(loaded_gen, Ordering::Release);
        Ok(())
    }
}

/// Read-only in-memory [`Directory`] pinned to a single `(generation, atomic_files)` snapshot for
/// bare `PgSpaceAdmin::new(ctx).show(&reader)` when no on-disk section-4.8 cache root is
/// registered on `ctx`. Never writes plaintext to disk (zero `$TMPDIR` files even on crash).
#[derive(Clone)]
struct MemorySnapshotDirectory {
    ctx: PgSpaceContext,
    atomic_files: Arc<HashMap<String, Vec<u8>>>,
    segments: Arc<Mutex<HashMap<String, Arc<dyn FileHandle>>>>,
    last_error: Arc<Mutex<Option<StoreError>>>,
}

impl std::fmt::Debug for MemorySnapshotDirectory {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MemorySnapshotDirectory")
            .field("schema", &self.ctx.schema)
            .finish_non_exhaustive()
    }
}

impl MemorySnapshotDirectory {
    fn new(ctx: PgSpaceContext, snap: PinnedSnapshot) -> Self {
        Self {
            ctx,
            atomic_files: Arc::new(snap.files),
            segments: Arc::new(Mutex::new(HashMap::new())),
            last_error: Arc::new(Mutex::new(None)),
        }
    }

    fn take_error(&self) -> Option<StoreError> {
        self.last_error
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
    }

    fn check_not_retired(&self) -> Result<(), StoreError> {
        let gate = self
            .ctx
            .index_cache_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if *gate || self.ctx.id_cache.is_retired() {
            return Err(StoreError::Retired { to: None });
        }
        Ok(())
    }

    fn record_err(&self, err: &StoreError) {
        let mut slot = self
            .last_error
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        match slot.as_mut() {
            None => *slot = Some(err.clone()),
            Some(existing)
                if matches!(existing, StoreError::NotFound)
                    && !matches!(err, StoreError::NotFound) =>
            {
                *existing = err.clone();
            }
            Some(_) => {}
        }
    }
}

impl Directory for MemorySnapshotDirectory {
    fn get_file_handle(&self, path: &Path) -> Result<Arc<dyn FileHandle>, OpenReadError> {
        let name = validate_index_file_name(path).map_err(|e| {
            self.record_err(&e);
            OpenReadError::wrap_io_error(io::Error::other(e.to_string()), path.to_path_buf())
        })?;
        if let Err(err) = self.check_not_retired() {
            self.record_err(&err);
            return Err(OpenReadError::wrap_io_error(
                io::Error::other(err.to_string()),
                path.to_path_buf(),
            ));
        }
        if let Some(bytes) = self.atomic_files.get(&name) {
            return Ok(Arc::new(OwnedBytes::new(bytes.clone())));
        }
        if let Some(hit) = self
            .segments
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(&name)
            .cloned()
        {
            return Ok(hit);
        }
        match storage::fetch_segment_to_vec(&self.ctx, &name) {
            Ok(Some(bytes)) => {
                if let Err(err) = self.check_not_retired() {
                    self.record_err(&err);
                    return Err(OpenReadError::wrap_io_error(
                        io::Error::other(err.to_string()),
                        path.to_path_buf(),
                    ));
                }
                let handle: Arc<dyn FileHandle> = Arc::new(OwnedBytes::new(bytes));
                self.segments
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .insert(name, Arc::clone(&handle));
                Ok(handle)
            }
            Ok(None) => {
                if !name.ends_with(".pos") {
                    self.record_err(&StoreError::NotFound);
                }
                Err(OpenReadError::FileDoesNotExist(path.to_path_buf()))
            }
            Err(err) => {
                self.record_err(&err);
                Err(OpenReadError::wrap_io_error(
                    io::Error::other(err.to_string()),
                    path.to_path_buf(),
                ))
            }
        }
    }

    fn delete(&self, path: &Path) -> Result<(), DeleteError> {
        Err(DeleteError::IoError {
            io_error: Arc::new(io::Error::new(
                io::ErrorKind::ReadOnlyFilesystem,
                "read-only snapshot directory",
            )),
            filepath: path.to_path_buf(),
        })
    }

    fn exists(&self, path: &Path) -> Result<bool, OpenReadError> {
        let name = validate_index_file_name(path).map_err(|e| {
            OpenReadError::wrap_io_error(io::Error::other(e.to_string()), path.to_path_buf())
        })?;
        Ok(self.atomic_files.contains_key(&name)
            || self
                .segments
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .contains_key(&name))
    }

    fn open_write(&self, path: &Path) -> Result<WritePtr, OpenWriteError> {
        Err(OpenWriteError::wrap_io_error(
            io::Error::new(io::ErrorKind::ReadOnlyFilesystem, "read-only snapshot"),
            path.to_path_buf(),
        ))
    }

    fn atomic_read(&self, path: &Path) -> Result<Vec<u8>, OpenReadError> {
        let name = validate_index_file_name(path).map_err(|e| {
            OpenReadError::wrap_io_error(io::Error::other(e.to_string()), path.to_path_buf())
        })?;
        self.atomic_files
            .get(&name)
            .cloned()
            .ok_or_else(|| OpenReadError::FileDoesNotExist(path.to_path_buf()))
    }

    fn atomic_write(&self, _path: &Path, _data: &[u8]) -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::ReadOnlyFilesystem,
            "read-only snapshot directory",
        ))
    }

    fn sync_directory(&self) -> io::Result<()> {
        Ok(())
    }

    fn watch(&self, _watch_callback: WatchCallback) -> tantivy::Result<WatchHandle> {
        Ok(WatchHandle::empty())
    }

    fn acquire_lock(&self, lock: &Lock) -> Result<DirectoryLock, LockError> {
        if lock.filepath == META_LOCK.filepath {
            Ok(DirectoryLock::from(Box::new(())))
        } else {
            Err(LockError::LockBusy)
        }
    }
}

/// Compute exact reader-filtered live chunk count for a bare [`crate::PgSpaceAdmin::new`] handle
/// pinned to the exact `snap` captured by `show()`'s `REPEATABLE READ` transaction.
///
/// Uses a registered section-4.8 cache root (`<cache_root>/<backend>/<schema>/`) coordinated with
/// `ctx.index_cache_gate` when one exists on `ctx`, or a pure in-memory snapshot directory (zero
/// disk plaintext) when no cache root is configured. Never writes temporary plaintext under
/// `$TMPDIR`. Returns `Ok(None)` only if a referenced segment file was already purged past the
/// grace period so the caller can retry `show()` at the latest generation.
pub(crate) fn count_readable_bare_at_snapshot(
    ctx: &PgSpaceContext,
    snap: PinnedSnapshot,
    reader: &ReaderFilter,
) -> Result<Option<u64>, StoreError> {
    if ctx.id_cache.is_retired()
        || *ctx
            .index_cache_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner)
    {
        return Err(StoreError::Retired { to: None });
    }

    if let Some(root) = ctx.registered_index_cache_roots().into_iter().next() {
        let cache = LocalIndexCache::open(
            &root,
            ctx.backend_id(),
            ctx.schema(),
            Arc::clone(&ctx.index_cache_gate),
        )?;
        let dir = PgDirectory::new(ctx.clone(), cache, DEFAULT_DELETE_GRACE);
        let _pin = dir.pin_snapshot(snap);
        dir.clear_read_error();
        return match LexicalIndex::count_snapshot(dir.clone(), reader) {
            Ok(c) => Ok(Some(c)),
            Err(err) => {
                let effective = dir.take_read_error().unwrap_or(err);
                if matches!(effective, StoreError::NotFound) {
                    return Ok(None);
                }
                Err(effective)
            }
        };
    }

    let mem_dir = MemorySnapshotDirectory::new(ctx.clone(), snap);
    match LexicalIndex::count_snapshot(mem_dir.clone(), reader) {
        Ok(c) => Ok(Some(c)),
        Err(err) => {
            let effective = mem_dir.take_error().unwrap_or(err);
            if matches!(effective, StoreError::NotFound) {
                return Ok(None);
            }
            Err(effective)
        }
    }
}

/// Read the authoritative `index_meta.generation` from PostgreSQL (used by `PgSpaceAdmin::show`
/// to distinguish a concurrent generation advance from a genuinely missing segment).
pub(crate) fn current_index_generation(ctx: &PgSpaceContext) -> Result<i64, StoreError> {
    storage::read_head_and_generation(ctx).map(|(_, g)| g)
}

/// Writer session wrapper enforcing blocking checks, frozen/retired checks, typed error
/// propagation across tantivy's `io::Error` boundary, and opportunistic expired-file purge.
struct PgWriterSession {
    dir: PgDirectory,
    managed_gen: Arc<AtomicU64>,
    inner: Box<dyn IndexWriterSession>,
}

impl IndexWriterSession for PgWriterSession {
    fn applied(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let _ = self.dir.sync_generation()?;
        self.inner.applied()
    }

    fn replace(&mut self, doc: &DocId, chunks: Vec<IndexChunk>) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let head = self.dir.context().read_head_hint()?;
        if head.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        self.dir.clear_writer_error();
        self.inner
            .replace(doc, chunks)
            .map_err(|err| self.dir.take_writer_error().unwrap_or(err))
    }

    fn clear(&mut self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let head = self.dir.context().read_head_hint()?;
        if head.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        self.dir.clear_writer_error();
        self.inner
            .clear()
            .map_err(|err| self.dir.take_writer_error().unwrap_or(err))
    }

    fn commit(&mut self, applied: Rev) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let head = self.dir.context().read_head_hint()?;
        if head.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        self.dir.clear_writer_error();
        let res = self
            .inner
            .commit(applied)
            .map_err(|err| self.dir.take_writer_error().unwrap_or(err));
        if res.is_ok() {
            // Record the exact generation committed by this session before `INDEX_WRITER_LOCK`
            // was released (never sampling shared `cached_generation` after unlock).
            if let Some(committed_gen) = self.dir.take_last_committed_generation() {
                self.managed_gen.store(committed_gen, Ordering::Release);
            }
            // Opportunistically purge expired soft-deleted segment files (best-effort; never fail
            // a committed write on cleanup contention).
            let _ = self.dir.purge_deleted_files();
        }
        res
    }

    fn abort(&mut self) {
        self.inner.abort();
    }
}

impl SearchIndex for PgIndex {
    fn writer(&self) -> Result<Box<dyn IndexWriterSession>, StoreError> {
        umbel_store::blocking::check()?;
        let _standby = StandbyConnGuard { dir: &self.dir };

        // Synchronize first so a retired space immediately deletes its local plaintext cache on
        // the writer path too, before checking frozen state.
        let mut db_gen = self.dir.sync_generation()?;
        let head = self.ctx.read_head_hint()?;
        if head.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }

        let deadline = Instant::now() + self.lock_timeout;
        loop {
            if self.managed_gen.load(Ordering::Acquire) != db_gen {
                self.refresh_for_writer(db_gen)?;
            }

            self.dir.clear_writer_error();
            self.dir.clear_read_error();
            let (session, loaded_gen) = {
                let guard = self.inner.read().unwrap_or_else(PoisonError::into_inner);
                let loaded_gen = self.managed_gen.load(Ordering::Acquire);
                let session = guard.lexical.writer().map_err(|err| {
                    self.dir
                        .take_writer_error()
                        .or_else(|| self.dir.take_read_error())
                        .unwrap_or(err)
                })?;
                (session, loaded_gen)
            };

            // Verify no remote writer committed in the tiny window between `sync_generation` and
            // acquiring `INDEX_WRITER_LOCK`.
            if let Some(lock_gen) = self.dir.writer_expected_generation()
                && lock_gen != loaded_gen
            {
                drop(session);
                if Instant::now() >= deadline {
                    return Err(StoreError::Busy);
                }
                self.refresh_for_writer(lock_gen)?;
                db_gen = self.dir.sync_generation()?;
                continue;
            }

            return Ok(Box::new(PgWriterSession {
                dir: self.dir.clone(),
                managed_gen: Arc::clone(&self.managed_gen),
                inner: session,
            }));
        }
    }

    fn applied(&self) -> Result<Rev, StoreError> {
        self.with_consistent_reader(LexicalIndex::applied)
    }

    fn search(&self, q: &IndexQuery, reader: &ReaderFilter) -> Result<Vec<ChunkHit>, StoreError> {
        self.with_consistent_reader(|lex| lex.search(q, reader))
    }

    fn chunks(&self, doc: &str, reader: &ReaderFilter) -> Result<Vec<IndexChunk>, StoreError> {
        self.with_consistent_reader(|lex| lex.chunks(doc, reader))
    }

    fn indexed_docs(&self, reader: &ReaderFilter) -> Result<Vec<String>, StoreError> {
        self.with_consistent_reader(|lex| lex.indexed_docs(reader))
    }
}

/// Strictly read-only diagnostic [`SearchIndex`] for `workspace-doctor` that reads `index_meta.applied_rev`
/// directly from PostgreSQL without creating local index caches, initializing an empty lexical index,
/// or spawning purge maintenance.
pub struct PgReadOnlyIndex {
    ctx: PgSpaceContext,
}

impl PgReadOnlyIndex {
    /// Wrap `ctx` for read-only inspection (`applied()` only).
    #[must_use]
    pub fn new(ctx: PgSpaceContext) -> Self {
        Self { ctx }
    }
}

impl SearchIndex for PgReadOnlyIndex {
    fn writer(&self) -> Result<Box<dyn IndexWriterSession>, StoreError> {
        Err(StoreError::invalid(
            "read-only diagnostic host does not support index writes",
        ))
    }

    fn applied(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        self.ctx.pool.runtime().block_on(async move {
            let mut client = pool
                .get()
                .await
                .map_err(|e| crate::error::map_pool_error(&e))?;
            let tx =
                crate::tx::begin_read_tx(&mut client, &crate::tx::TxAccess::Admin, false).await?;
            let row = tx
                .query_one(
                    &format!(
                        "SELECT applied_rev FROM {}.index_meta WHERE id OPERATOR(pg_catalog.=) 1",
                        schema.as_str()
                    ),
                    &[],
                )
                .await
                .map_err(|e| crate::error::map_pg_error(&e))?;
            let rev_i64: i64 = row.get(0);
            tx.commit()
                .await
                .map_err(|e| crate::error::map_pg_error(&e))?;
            u64::try_from(rev_i64).map_err(|_| {
                StoreError::Corrupt(format!("negative index_meta.applied_rev: {rev_i64}"))
            })
        })
    }

    fn search(&self, _q: &IndexQuery, _reader: &ReaderFilter) -> Result<Vec<ChunkHit>, StoreError> {
        Err(StoreError::invalid(
            "read-only diagnostic host does not support lexical search",
        ))
    }

    fn chunks(&self, _doc: &str, _reader: &ReaderFilter) -> Result<Vec<IndexChunk>, StoreError> {
        Err(StoreError::invalid(
            "read-only diagnostic host does not support index chunk reads",
        ))
    }

    fn indexed_docs(&self, _reader: &ReaderFilter) -> Result<Vec<String>, StoreError> {
        Err(StoreError::invalid(
            "read-only diagnostic host does not support indexed_docs",
        ))
    }
}
