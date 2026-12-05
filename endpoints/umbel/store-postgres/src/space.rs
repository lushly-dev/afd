//! Shared per-space PostgreSQL runtime context, 60-second host-side sorted-id cache (section
//! 4.6), live-epoch key preloading helpers, RFC 3339 timestamp parsing and `testkit` crash points.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use tokio_postgres::Transaction;
use umbel_store::{ReaderFilter, Rev, StoreError};

use crate::connect::PgPool;
use crate::error::{map_pg_error, map_pool_error};
use crate::keyring::Keyring;
use crate::rotation::PgKeyAdmin;
use crate::schema::SchemaName;
use crate::seal::{EpochKey, LookupDomain, LookupKey, derive_space_lookup_key, lookup_value};
use crate::tx::{HeadRow, TxAccess, begin_read_tx, check_readable_head};

/// Maximum TTL for cached host-side sorted id lists (phase 6 specification, section 4.6).
pub const DEFAULT_ID_CACHE_TTL: Duration = Duration::from_secs(60);

/// Maximum number of cached sorted id lists held per space instance (LRU eviction).
pub const DEFAULT_ID_CACHE_CAPACITY: usize = 64;

/// Maximum total plaintext id strings retained across all cached lists in one space instance.
pub const DEFAULT_ID_CACHE_MAX_IDS: usize = 100_000;

/// Maximum retries when `head.current_epoch` or `head.live_epochs` moves concurrently between
/// keyring preload and acquiring the PostgreSQL transaction snapshot / `head FOR UPDATE` lock.
pub(crate) const MAX_EPOCH_RETRIES: usize = 8;

/// Preloaded epoch keys and derived space lookup keys, indexed by epoch number.
pub(crate) type EpochKeyMap = HashMap<u64, (EpochKey, LookupKey)>;

/// Scope of a host-side sorted id listing cached in [`SortedIdCache`].
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum ListScope {
    Documents {
        collection: Option<String>,
        doc_type: Option<String>,
    },
    Records {
        ns: String,
        kind: String,
    },
}

/// Cache key for section 4.6's host-side sorted id list: `(scope, doc_rev, reader, live_epochs)`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct SortedIdKey {
    pub(crate) scope: ListScope,
    pub(crate) doc_rev: Rev,
    pub(crate) reader_digest: [u8; 32],
    pub(crate) live_epochs: Vec<u64>,
}

struct SortedIdEntry {
    key: SortedIdKey,
    ids: Arc<Vec<String>>,
    inserted_at: Instant,
}

struct SortedIdState {
    entries: Vec<SortedIdEntry>,
    total_ids: usize,
    generation: u64,
    min_doc_rev: Rev,
    caching_enabled: bool,
    retired: bool,
    stopped: bool,
}

impl SortedIdState {
    fn prune_expired(&mut self, now: Instant, ttl: Duration) {
        let mut removed_ids = 0usize;
        self.entries.retain(|e| {
            let keep = now.duration_since(e.inserted_at) < ttl;
            if !keep {
                removed_ids = removed_ids.saturating_add(e.ids.len());
            }
            keep
        });
        self.total_ids = self.total_ids.saturating_sub(removed_ids);
    }

    fn next_deadline(&self, ttl: Duration) -> Option<Instant> {
        self.entries.iter().map(|e| e.inserted_at + ttl).min()
    }
}

struct SortedIdInner {
    ttl: Duration,
    capacity: usize,
    max_total_ids: usize,
    state: Mutex<SortedIdState>,
    wake: Condvar,
    hits: AtomicU64,
    misses: AtomicU64,
}

/// Bounded, TTL-enforced (at most 60 seconds) in-memory cache of host-side UTF-8 sorted plaintext
/// ids per `(space, doc_rev, reader_filter, live_epochs)` (phase 6 specification, section 4.6).
///
/// Stores plaintext ids (never epoch-dependent `id_lookup` digests) so paging remains exact even
/// while individual rows move between epochs during an active rotation. A `Drop`-stopped exact-
/// deadline reaper thread evicts expired entries even on an idle instance, and a monotonic
/// invalidation generation + `min_doc_rev` watermark rejects stale fills from in-flight reads
/// after concurrent writes, deletes, imports, or retirements.
pub struct SortedIdCache {
    inner: Arc<SortedIdInner>,
    reaper: Mutex<Option<JoinHandle<()>>>,
}

impl Drop for SortedIdCache {
    fn drop(&mut self) {
        {
            let mut guard = self
                .inner
                .state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            guard.stopped = true;
            guard.entries.clear();
            guard.total_ids = 0;
        }
        self.inner.wake.notify_all();
        if let Some(handle) = self
            .reaper
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
        {
            let _ = handle.join();
        }
    }
}

impl std::fmt::Debug for SortedIdCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SortedIdCache")
            .field("ttl", &self.inner.ttl)
            .field("capacity", &self.inner.capacity)
            .field("len", &self.len())
            .finish()
    }
}

impl Default for SortedIdCache {
    fn default() -> Self {
        Self::new(DEFAULT_ID_CACHE_TTL, DEFAULT_ID_CACHE_CAPACITY)
    }
}

impl SortedIdCache {
    /// Construct a sorted-id cache with explicit TTL (clamped to at most 60 seconds) and capacity.
    #[must_use]
    pub fn new(ttl: Duration, capacity: usize) -> Self {
        let clamped_ttl = ttl.min(DEFAULT_ID_CACHE_TTL);
        let inner = Arc::new(SortedIdInner {
            ttl: clamped_ttl,
            capacity: capacity.max(1),
            max_total_ids: DEFAULT_ID_CACHE_MAX_IDS,
            state: Mutex::new(SortedIdState {
                entries: Vec::new(),
                total_ids: 0,
                generation: 1,
                min_doc_rev: 0,
                caching_enabled: true,
                retired: false,
                stopped: false,
            }),
            wake: Condvar::new(),
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
        });

        let reaper_inner = Arc::clone(&inner);
        let handle = std::thread::Builder::new()
            .name("umbel-pg-id-cache-reaper".to_owned())
            .spawn(move || {
                let mut guard = reaper_inner
                    .state
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                while !guard.stopped {
                    let now = Instant::now();
                    guard.prune_expired(now, reaper_inner.ttl);
                    match guard.next_deadline(reaper_inner.ttl) {
                        None => {
                            guard = reaper_inner
                                .wake
                                .wait(guard)
                                .unwrap_or_else(PoisonError::into_inner);
                        }
                        Some(deadline) => {
                            let wait = deadline.saturating_duration_since(Instant::now());
                            if wait.is_zero() {
                                continue;
                            }
                            let (g, _) = reaper_inner
                                .wake
                                .wait_timeout(guard, wait)
                                .unwrap_or_else(PoisonError::into_inner);
                            guard = g;
                        }
                    }
                }
            })
            .ok();

        if handle.is_none() {
            // Fail closed: never retain plaintext ids without an active idle-expiry reaper.
            let mut guard = inner.state.lock().unwrap_or_else(PoisonError::into_inner);
            guard.caching_enabled = false;
        }

        Self {
            inner,
            reaper: Mutex::new(handle),
        }
    }

    /// Sample the current invalidation generation before establishing a read snapshot.
    #[must_use]
    pub(crate) fn generation(&self) -> u64 {
        self.inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .generation
    }

    /// Look up a cached sorted id list, returning `(hit, current_generation)`.
    pub(crate) fn get_with_gen(&self, key: &SortedIdKey) -> (Option<Arc<Vec<String>>>, u64) {
        let now = Instant::now();
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.prune_expired(now, self.inner.ttl);
        let generation = guard.generation;
        if !guard.caching_enabled || guard.retired || key.doc_rev < guard.min_doc_rev {
            self.inner.misses.fetch_add(1, Ordering::Relaxed);
            return (None, generation);
        }
        if let Some(pos) = guard.entries.iter().position(|e| e.key == *key) {
            let entry = guard.entries.remove(pos);
            let ids = Arc::clone(&entry.ids);
            guard.entries.push(entry);
            self.inner.hits.fetch_add(1, Ordering::Relaxed);
            (Some(ids), generation)
        } else {
            self.inner.misses.fetch_add(1, Ordering::Relaxed);
            (None, generation)
        }
    }

    /// Insert or refresh a cached sorted id list only if no invalidation occurred since
    /// `expected_gen`, the space is not retired, and `key.doc_rev >= min_doc_rev`.
    pub(crate) fn insert_if_current(
        &self,
        key: SortedIdKey,
        ids: Arc<Vec<String>>,
        expected_gen: u64,
    ) {
        if ids.len() > self.inner.max_total_ids {
            return;
        }
        let now = Instant::now();
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if !guard.caching_enabled
            || guard.retired
            || guard.stopped
            || guard.generation != expected_gen
            || key.doc_rev < guard.min_doc_rev
        {
            return;
        }
        guard.prune_expired(now, self.inner.ttl);
        if let Some(pos) = guard.entries.iter().position(|e| e.key == key) {
            let old = guard.entries.remove(pos);
            guard.total_ids = guard.total_ids.saturating_sub(old.ids.len());
        }
        let added = ids.len();
        while !guard.entries.is_empty()
            && (guard.entries.len() >= self.inner.capacity
                || guard.total_ids.saturating_add(added) > self.inner.max_total_ids)
        {
            let evicted = guard.entries.remove(0);
            guard.total_ids = guard.total_ids.saturating_sub(evicted.ids.len());
        }
        guard.total_ids = guard.total_ids.saturating_add(added);
        guard.entries.push(SortedIdEntry {
            key,
            ids,
            inserted_at: now,
        });
        drop(guard);
        self.inner.wake.notify_all();
    }

    /// Evict entries whose revision is older than `new_rev` after a local write or delete and
    /// advance the invalidation generation so in-flight older lists cannot re-insert stale ids.
    pub(crate) fn evict_below_rev(&self, new_rev: Rev) {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.generation = guard.generation.wrapping_add(1);
        guard.min_doc_rev = guard.min_doc_rev.max(new_rev);
        let mut removed = 0usize;
        guard.entries.retain(|e| {
            let keep = e.key.doc_rev >= new_rev;
            if !keep {
                removed = removed.saturating_add(e.ids.len());
            }
            keep
        });
        guard.total_ids = guard.total_ids.saturating_sub(removed);
    }

    /// Clear every entry immediately and bump generation (used on `import`), keeping `min_doc_rev`
    /// monotonic so older in-flight snapshots cannot re-insert stale entries.
    pub(crate) fn clear(&self) {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.generation = guard.generation.wrapping_add(1);
        guard.entries.clear();
        guard.total_ids = 0;
    }

    /// Permanently disable caching for this context after space retirement and evict all plaintext
    /// ids immediately so no pre-retirement in-flight listing can refill the cache.
    pub(crate) fn mark_retired(&self) {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.retired = true;
        guard.caching_enabled = false;
        guard.generation = guard.generation.wrapping_add(1);
        guard.entries.clear();
        guard.total_ids = 0;
    }

    /// Whether this space has been marked retired on this instance.
    #[must_use]
    pub(crate) fn is_retired(&self) -> bool {
        self.inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retired
    }

    /// Number of non-expired cached id lists currently held (for operator `show` diagnostics).
    #[must_use]
    pub fn len(&self) -> usize {
        let now = Instant::now();
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.prune_expired(now, self.inner.ttl);
        guard.entries.len()
    }

    /// Inspect raw entry count without pruning (for idle-expiry reaper tests).
    #[cfg(test)]
    fn raw_len(&self) -> usize {
        self.inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .entries
            .len()
    }

    /// Whether the cache holds zero non-expired entries.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Total cache hits recorded by this instance (for diagnostics and tests).
    #[must_use]
    pub fn hits(&self) -> u64 {
        self.inner.hits.load(Ordering::Relaxed)
    }

    /// Total cache misses recorded by this instance (for diagnostics and tests).
    #[must_use]
    pub fn misses(&self) -> u64 {
        self.inner.misses.load(Ordering::Relaxed)
    }
}

/// Callback type invoked under `index_cache_gate.write()` to retire an opened [`crate::PgIndex`]
/// cache and evict its in-memory handle map.
pub(crate) type IndexRetireHook = dyn Fn() -> Result<(), StoreError> + Send + Sync;

/// Shared PostgreSQL context for one space, held by [`crate::PgDocumentStore`],
/// [`crate::PgGraphStore`], [`crate::PgIndex`] and [`crate::PgSpaceAdmin`].
#[derive(Clone)]
pub struct PgSpaceContext {
    pub(crate) pool: PgPool,
    pub(crate) keyring: Arc<Keyring>,
    pub(crate) backend_id: String,
    pub(crate) space_id: String,
    pub(crate) schema: SchemaName,
    pub(crate) rotate_hours: u64,
    pub(crate) id_cache: Arc<SortedIdCache>,
    pub(crate) index_cache_root: Option<PathBuf>,
    /// Shared read/write gate serializing index-cache publication (`read`) against space
    /// retirement cleanup (`write`, setting `*gate = true` so in-flight cold reads can never
    /// recreate plaintext after retirement).
    pub(crate) index_cache_gate: Arc<std::sync::RwLock<bool>>,
    /// Every local index cache root configured on or opened against this shared context (including
    /// clones), so `PgSpaceAdmin::new(ctx).retire()` removes every root before marking completion.
    pub(crate) index_cache_roots: Arc<Mutex<Vec<PathBuf>>>,
    /// Weak retire callbacks for every live `PgIndex` opened against this context.
    pub(crate) index_retire_hooks: Arc<Mutex<Vec<std::sync::Weak<IndexRetireHook>>>>,
    /// Optional `(move_id, expected_store_id)` writer guard enforced atomically inside PostgreSQL
    /// write transactions during Phase B of `store-move`, preventing a delayed copier from writing
    /// into an aborted or replacement target store.
    pub(crate) move_writer_guard: Option<(String, String)>,
    /// Optional `(move_id, expected_store_id)` reader guard used by pre-switch verification to read
    /// a `copying` or `verified` move target while still verifying its HMAC-SHA256 move row (`#264`).
    pub(crate) move_reader_guard: Option<(String, String)>,
    /// Set once this context observes an `mv:` `store_id` so subsequent write transactions preload
    /// `(ATTEST_KEY, space_lookup)` BEFORE acquiring `head FOR UPDATE` (`#260`).
    pub(crate) seen_mv_store: Arc<std::sync::atomic::AtomicBool>,
    /// Optional pinned `store_id` bound when this context was opened for ordinary service (section
    /// 6.3). Once set, reads and writes fail with [`StoreError::Busy`] if the schema is later
    /// re-provisioned with a different `store_id`.
    pub(crate) bound_store_id: Arc<std::sync::OnceLock<String>>,
}

impl std::fmt::Debug for PgSpaceContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgSpaceContext")
            .field("backend_id", &self.backend_id)
            .field("schema", &self.schema)
            .field("rotate_hours", &self.rotate_hours)
            .field("id_cache", &self.id_cache)
            .field("index_cache_root", &self.index_cache_root)
            .finish_non_exhaustive()
    }
}

impl PgSpaceContext {
    /// Create a shared context for one space backed by `pool` and `keyring`.
    #[must_use]
    pub fn new(
        pool: PgPool,
        keyring: Arc<Keyring>,
        backend_id: impl Into<String>,
        space_id: impl Into<String>,
        schema: SchemaName,
        rotate_hours: u64,
    ) -> Self {
        Self {
            pool,
            keyring,
            backend_id: backend_id.into(),
            space_id: space_id.into(),
            schema,
            rotate_hours: rotate_hours.max(1),
            id_cache: Arc::new(SortedIdCache::default()),
            index_cache_root: None,
            index_cache_gate: Arc::new(std::sync::RwLock::new(false)),
            index_cache_roots: Arc::new(Mutex::new(Vec::new())),
            index_retire_hooks: Arc::new(Mutex::new(Vec::new())),
            move_writer_guard: None,
            move_reader_guard: None,
            seen_mv_store: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            bound_store_id: Arc::new(std::sync::OnceLock::new()),
        }
    }

    /// Pin this context to `store_id` so subsequent ordinary reads and writes reject a replaced or
    /// re-provisioned space incarnation (section 6.3).
    pub fn bind_store_id(&self, store_id: &str) {
        let _ = self.bound_store_id.set(store_id.to_owned());
    }

    /// Return the pinned `store_id` if this context was bound.
    #[must_use]
    pub fn bound_store_id(&self) -> Option<&str> {
        self.bound_store_id.get().map(String::as_str)
    }

    /// Return a clone with its own isolated `bound_store_id` cell (pre-populated from `self` if
    /// already bound) so a handle like `PgIndex` can pin its opened `store_id` without mutating
    /// the caller's context.
    pub(crate) fn clone_with_isolated_binding(&self) -> Self {
        let bound = Arc::new(std::sync::OnceLock::new());
        if let Some(existing) = self.bound_store_id.get() {
            let _ = bound.set(existing.clone());
        }
        Self {
            bound_store_id: bound,
            ..self.clone()
        }
    }

    /// Check that `head.store_id` still matches this context's pinned `bound_store_id`, if set.
    ///
    /// # Errors
    /// [`StoreError::Busy`] if the schema's `store_id` changed since this handle was bound.
    pub(crate) fn verify_bound_store_id(&self, head: &HeadRow) -> Result<(), StoreError> {
        if let Some(expected) = self.bound_store_id.get()
            && head.store_id != *expected
        {
            return Err(StoreError::Busy);
        }
        Ok(())
    }

    /// Bind this context to an active move target (`move_id`, `expected_store_id`) so PostgreSQL
    /// index uploads and generation commits fail with [`StoreError::Busy`] if the target store is
    /// aborted, retired, or re-prepared for another move before commit.
    #[must_use]
    pub fn with_move_writer_guard(mut self, move_id: String, expected_store_id: String) -> Self {
        self.move_writer_guard = Some((move_id, expected_store_id));
        self.seen_mv_store
            .store(true, std::sync::atomic::Ordering::Relaxed);
        self
    }

    /// Bind this context as an explicit move-target verifier for `(move_id, expected_store_id)`,
    /// permitting authenticated reads while `umbel_meta.moves.state` is `'copying'` or `'verified'`
    /// (`#264`).
    #[must_use]
    pub fn with_move_reader_guard(mut self, move_id: String, expected_store_id: String) -> Self {
        self.move_reader_guard = Some((move_id, expected_store_id));
        self.seen_mv_store
            .store(true, std::sync::atomic::Ordering::Relaxed);
        self
    }

    /// Configure the local plaintext index cache root (`state/cache/index`) so
    /// [`crate::PgSpaceAdmin::retire`] and retirement detection delete this space's cache
    /// directory automatically (section 4.8).
    #[must_use]
    pub fn with_index_cache_root(mut self, root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        self.register_index_cache_root(&root);
        self.index_cache_root = Some(root);
        self
    }

    /// Register a local index cache root opened against this context (deduplicated).
    pub(crate) fn register_index_cache_root(&self, root: &Path) {
        let mut roots = self
            .index_cache_roots
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if !roots.iter().any(|existing| existing == root) {
            roots.push(root.to_path_buf());
        }
    }

    /// Register a live `PgIndex` retire hook (invoked under `index_cache_gate.write()`).
    pub(crate) fn register_index_retire_hook(&self, hook: std::sync::Weak<IndexRetireHook>) {
        let mut hooks = self
            .index_retire_hooks
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        hooks.retain(|w| w.strong_count() > 0);
        hooks.push(hook);
    }

    /// Snapshot every cache root registered on this context (and any clones).
    pub(crate) fn registered_index_cache_roots(&self) -> Vec<PathBuf> {
        let mut roots = self
            .index_cache_roots
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        if let Some(primary) = &self.index_cache_root
            && !roots.iter().any(|existing| existing == primary)
        {
            roots.push(primary.clone());
        }
        roots
    }

    /// Run every live registered index retire hook while the caller holds `index_cache_gate.write()`.
    pub(crate) fn run_index_retire_hooks_locked(&self) -> Result<(), StoreError> {
        let live: Vec<Arc<IndexRetireHook>> = {
            let mut hooks = self
                .index_retire_hooks
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            hooks.retain(|w| w.strong_count() > 0);
            hooks.iter().filter_map(std::sync::Weak::upgrade).collect()
        };
        let mut first_err: Option<StoreError> = None;
        for hook in live {
            if let Err(err) = hook()
                && first_err.is_none()
            {
                first_err = Some(err);
            }
        }
        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    /// Configured local index cache root, if any.
    #[must_use]
    pub fn index_cache_root(&self) -> Option<&Path> {
        self.index_cache_root.as_deref()
    }

    /// Override the sorted-id cache TTL (clamped to at most 60 seconds; useful for tests).
    #[must_use]
    pub fn with_id_cache_ttl(mut self, ttl: Duration) -> Self {
        self.id_cache = Arc::new(SortedIdCache::new(ttl, DEFAULT_ID_CACHE_CAPACITY));
        self
    }

    /// Access the space's host-side sorted-id cache (section 4.6).
    #[must_use]
    pub fn id_cache(&self) -> &SortedIdCache {
        &self.id_cache
    }

    /// Construct the space's [`PgKeyAdmin`], inheriting this context's pinned `store_id` (or
    /// move-guard expected `store_id`) so retained handles cannot rotate a replacement incarnation.
    #[must_use]
    pub fn key_admin(&self) -> PgKeyAdmin {
        let binding = if let Some((_, sid)) = self
            .move_writer_guard
            .as_ref()
            .or(self.move_reader_guard.as_ref())
        {
            let cell = Arc::new(std::sync::OnceLock::new());
            let _ = cell.set(sid.clone());
            cell
        } else {
            Arc::clone(&self.bound_store_id)
        };
        PgKeyAdmin::new_with_shared_binding(
            self.pool.clone(),
            Arc::clone(&self.keyring),
            self.backend_id.clone(),
            self.space_id.clone(),
            self.schema.clone(),
            self.rotate_hours,
            binding,
        )
    }

    /// Authenticate `<schema>.head` (including HMAC verification when `store_id` is `mv:`) and
    /// pin its `store_id` onto this shared context so every handle sharing it rejects any later
    /// re-provisioned incarnation with [`StoreError::Busy`].
    ///
    /// # Errors
    /// [`StoreError::Retired`], [`StoreError::Busy`], [`StoreError::Corrupt`], or DB/keyring errors.
    pub fn pin_authenticated_store_id(&self) -> Result<String, StoreError> {
        let head = self.read_head_hint()?;
        if self.move_writer_guard.is_none() && self.move_reader_guard.is_none() {
            self.bind_store_id(&head.store_id);
        }
        Ok(head.store_id)
    }

    /// Space identifier.
    #[must_use]
    pub fn space_id(&self) -> &str {
        &self.space_id
    }

    /// Underlying runtime connection pool.
    #[must_use]
    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Shared keyring used to unwrap epoch keys.
    #[must_use]
    pub fn keyring(&self) -> &Arc<Keyring> {
        &self.keyring
    }

    /// Validated PostgreSQL schema name (`us_<26 base32>`).
    #[must_use]
    pub fn schema(&self) -> &SchemaName {
        &self.schema
    }

    /// Backend instance identifier.
    #[must_use]
    pub fn backend_id(&self) -> &str {
        &self.backend_id
    }

    /// Read `<schema>.head` in a short read transaction, failing with [`StoreError::Retired`] if
    /// retired, [`StoreError::Busy`] if a bound handle observes a replaced `store_id` or an
    /// unswitched move target, or [`StoreError::Corrupt`] if an `mv:` move record fails HMAC
    /// authentication (`#264`).
    pub fn read_head_hint(&self) -> Result<HeadRow, StoreError> {
        let mut move_auth = if self.needs_move_auth_preload() {
            Some(self.load_move_auth_keys()?)
        } else {
            None
        };
        for _ in 0..2 {
            let pool = self.pool.inner().clone();
            let ctx_c = self.clone();
            let auth_c = move_auth.clone();
            let outcome: Option<HeadRow> = self.pool.runtime().block_on(async move {
                let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), false).await?;
                let head = check_readable_head(&tx, &ctx_c.schema).await?;
                if head.store_id.starts_with("mv:") && auth_c.is_none() {
                    return Ok(None);
                }
                ctx_c
                    .verify_head_move_access(&tx, &head, auth_c.as_ref())
                    .await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Some(head))
            })?;
            if let Some(head) = outcome {
                return Ok(head);
            }
            self.seen_mv_store
                .store(true, std::sync::atomic::Ordering::Relaxed);
            move_auth = Some(self.load_move_auth_keys()?);
        }
        Err(StoreError::Busy)
    }

    /// Read `<schema>.head` without rejecting unswitched `copying` targets (for internal
    /// streaming move-target consistency checks in `move_check.rs`).
    pub(crate) fn read_head_hint_raw(&self) -> Result<HeadRow, StoreError> {
        let pool = self.pool.inner().clone();
        let schema = self.schema.clone();
        let head = self.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), false).await?;
            let head = check_readable_head(&tx, &schema).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(head)
        })?;
        self.verify_bound_store_id(&head)?;
        Ok(head)
    }

    pub(crate) fn needs_move_auth_preload(&self) -> bool {
        self.seen_mv_store
            .load(std::sync::atomic::Ordering::Relaxed)
            || self.move_writer_guard.is_some()
            || self.move_reader_guard.is_some()
            || self
                .bound_store_id
                .get()
                .is_some_and(|sid| sid.starts_with("mv:"))
    }

    /// Preload epoch keys and derived lookup keys for every epoch in `epochs` (outside any DB
    /// transaction lock).
    pub(crate) fn preload_epochs(&self, epochs: &[u64]) -> Result<EpochKeyMap, StoreError> {
        let mut map = HashMap::with_capacity(epochs.len());
        for &ep in epochs {
            if map.contains_key(&ep) {
                continue;
            }
            let ek = self
                .keyring
                .epoch_key(&self.backend_id, self.schema.as_str(), ep)?;
            let lk = derive_space_lookup_key(&ek, &self.space_id, ep);
            map.insert(ep, (ek, lk));
        }
        Ok(map)
    }

    /// Preload any missing epochs from `needed` into `keys`.
    pub(crate) fn ensure_epochs_loaded(
        &self,
        keys: &mut EpochKeyMap,
        needed: &[u64],
    ) -> Result<(), StoreError> {
        for &ep in needed {
            if keys.contains_key(&ep) {
                continue;
            }
            let ek = self
                .keyring
                .epoch_key(&self.backend_id, self.schema.as_str(), ep)?;
            let lk = derive_space_lookup_key(&ek, &self.space_id, ep);
            keys.insert(ep, (ek, lk));
        }
        Ok(())
    }

    /// Execute a `REPEATABLE READ READ ONLY` transaction with `reader`'s [`TxAccess`], reloading
    /// epoch keys automatically if `head.live_epochs` grew past our preloaded set.
    pub(crate) fn with_read_snapshot<T, F>(
        &self,
        reader: &ReaderFilter,
        mut f: F,
    ) -> Result<T, StoreError>
    where
        F: for<'a, 'c> FnMut(
                &'a Transaction<'c>,
                &'a HeadRow,
                &'a TxAccess,
                &'a EpochKeyMap,
            )
                -> Pin<Box<dyn Future<Output = Result<T, StoreError>> + Send + 'a>>
            + Send
            + 'static,
        T: Send + 'static,
    {
        enum ReadRetry {
            MissingEpochs(Vec<u64>),
            NeedMoveAuth,
        }

        let res: Result<T, StoreError> = (|| {
            let hint = self.read_head_hint()?;
            let mut keys = self.preload_epochs(&hint.live_epochs)?;
            let mut preloaded = sorted_epochs(&hint.live_epochs);
            let mut move_auth = if hint.store_id.starts_with("mv:") {
                Some(self.load_move_auth_keys()?)
            } else {
                None
            };

            let pool = self.pool.inner().clone();
            let schema = self.schema.clone();

            for _ in 0..=MAX_EPOCH_RETRIES {
                let tx_access = build_tx_access(reader, &preloaded, &keys)?;
                let pool_c = pool.clone();
                let schema_c = schema.clone();
                let ctx_c = self.clone();
                let keys_c = keys.clone();
                let preloaded_c = preloaded.clone();
                let move_auth_c = move_auth.clone();

                let (outcome, f_back): (Result<T, ReadRetry>, F) =
                    self.pool.runtime().block_on(async move {
                        let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                        let tx = begin_read_tx(&mut client, &tx_access, true).await?;
                        let head = check_readable_head(&tx, &schema_c).await?;
                        if head.store_id.starts_with("mv:") && move_auth_c.is_none() {
                            return Ok((Err(ReadRetry::NeedMoveAuth), f));
                        }
                        ctx_c
                            .verify_head_move_access(&tx, &head, move_auth_c.as_ref())
                            .await?;
                        let missing: Vec<u64> = head
                            .live_epochs
                            .iter()
                            .copied()
                            .filter(|ep| !preloaded_c.contains(ep))
                            .collect();
                        if !missing.is_empty() {
                            return Ok((Err(ReadRetry::MissingEpochs(missing)), f));
                        }
                        let result = f(&tx, &head, &tx_access, &keys_c).await?;
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        Ok((Ok(result), f))
                    })?;
                f = f_back;

                match outcome {
                    Ok(value) => return Ok(value),
                    Err(ReadRetry::NeedMoveAuth) => {
                        self.seen_mv_store
                            .store(true, std::sync::atomic::Ordering::Relaxed);
                        move_auth = Some(self.load_move_auth_keys()?);
                    }
                    Err(ReadRetry::MissingEpochs(missing)) => {
                        self.ensure_epochs_loaded(&mut keys, &missing)?;
                        preloaded.extend(missing);
                        preloaded.sort_unstable();
                        preloaded.dedup();
                    }
                }
            }
            Err(StoreError::Busy)
        })();
        if matches!(res, Err(StoreError::Retired { .. })) {
            self.id_cache.mark_retired();
        }
        res
    }

    /// Strictly read-only diagnostic check for `workspace-doctor` (`stores.access`): stream every
    /// row of `documents` (`DOC_HEAD_SELECT`, without `sealed_body`), `records`, and `changes` in
    /// bounded `NO SCROLL` cursor batches inside one `REPEATABLE READ READ ONLY` transaction to
    /// verify that every row carries at least one access token AND that its SQL `access` column
    /// agrees with its authenticated canonical mirror.
    ///
    /// Integrity failures (`StoreError::Corrupt`) are collected into the returned problem list;
    /// infrastructure or key errors (`EpochMissing`, `Unavailable`, `Io`) propagate as `Err` so
    /// the caller distinguishes inspection failures from access-token mismatches.
    ///
    /// # Errors
    /// [`StoreError::Io`], [`StoreError::Unavailable`], or [`StoreError::EpochMissing`] if the
    /// PostgreSQL read transaction or epoch-key lookup fails.
    pub fn access_problems(&self) -> Result<Vec<String>, StoreError> {
        use crate::documents_codec::{
            CHANGE_FULL_SELECT, DOC_HEAD_SELECT, RECORD_FULL_SELECT, open_change_full,
            open_document_head, open_record_full,
        };

        const BATCH_SIZE: usize = 128;
        const MAX_PROBLEMS: usize = 100;

        umbel_store::blocking::check()?;
        let hint = self.read_head_hint()?;
        let mut preloaded = hint.live_epochs.clone();
        let mut keys = self.preload_epochs(&preloaded)?;
        let pool = self.pool.inner().clone();
        let schema = self.schema.clone();
        let space_id = self.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let outcome: Result<Vec<String>, Vec<u64>> =
                self.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                    let head = check_readable_head(&tx, &schema_c).await?;
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        return Ok(Err(missing));
                    }
                    let s = schema_c.as_str();
                    let mut problems = Vec::new();

                    // 1. Stream `documents` headers (`DOC_HEAD_SELECT` — omits `sealed_body`).
                    tx.batch_execute(&format!(
                        "DECLARE doc_acc_cur NO SCROLL CURSOR FOR \
                         SELECT {DOC_HEAD_SELECT} FROM {s}.documents"
                    ))
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    loop {
                        if problems.len() >= MAX_PROBLEMS {
                            break;
                        }
                        let rows = tx
                            .query(&format!("FETCH {BATCH_SIZE} FROM doc_acc_cur"), &[])
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        if rows.is_empty() {
                            break;
                        }
                        for row in &rows {
                            if problems.len() >= MAX_PROBLEMS {
                                break;
                            }
                            match open_document_head(row, &space_c, &keys_c) {
                                Ok(opened) => {
                                    if opened.mirror.access.is_empty() {
                                        problems.push(format!("document {}", opened.mirror.id));
                                    }
                                }
                                Err(StoreError::Corrupt(msg)) => {
                                    problems
                                        .push(format!("document mirror/access mismatch: {msg}"));
                                }
                                Err(err) => return Err(err),
                            }
                        }
                    }
                    tx.batch_execute("CLOSE doc_acc_cur")
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    // 2. Stream `records` in bounded batches.
                    if problems.len() < MAX_PROBLEMS {
                        tx.batch_execute(&format!(
                            "DECLARE rec_acc_cur NO SCROLL CURSOR FOR \
                             SELECT {RECORD_FULL_SELECT} FROM {s}.records"
                        ))
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                        loop {
                            if problems.len() >= MAX_PROBLEMS {
                                break;
                            }
                            let rows = tx
                                .query(&format!("FETCH {BATCH_SIZE} FROM rec_acc_cur"), &[])
                                .await
                                .map_err(|e| map_pg_error(&e))?;
                            if rows.is_empty() {
                                break;
                            }
                            for row in &rows {
                                if problems.len() >= MAX_PROBLEMS {
                                    break;
                                }
                                match open_record_full(row, &space_c, &keys_c) {
                                    Ok((rec, mirror, _, _, _)) => {
                                        if mirror.access.is_empty() {
                                            problems.push(format!(
                                                "record {}/{}/{}",
                                                rec.ns, rec.kind, rec.id
                                            ));
                                        }
                                    }
                                    Err(StoreError::Corrupt(msg)) => {
                                        problems
                                            .push(format!("record mirror/access mismatch: {msg}"));
                                    }
                                    Err(err) => return Err(err),
                                }
                            }
                        }
                        tx.batch_execute("CLOSE rec_acc_cur")
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                    }

                    // 3. Stream `changes` in bounded batches.
                    if problems.len() < MAX_PROBLEMS {
                        tx.batch_execute(&format!(
                            "DECLARE ch_acc_cur NO SCROLL CURSOR FOR \
                             SELECT {CHANGE_FULL_SELECT} FROM {s}.changes"
                        ))
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                        loop {
                            if problems.len() >= MAX_PROBLEMS {
                                break;
                            }
                            let rows = tx
                                .query(&format!("FETCH {BATCH_SIZE} FROM ch_acc_cur"), &[])
                                .await
                                .map_err(|e| map_pg_error(&e))?;
                            if rows.is_empty() {
                                break;
                            }
                            for row in &rows {
                                if problems.len() >= MAX_PROBLEMS {
                                    break;
                                }
                                match open_change_full(row, &space_c, &keys_c) {
                                    Ok((ch, mirror)) => {
                                        if mirror.access.is_empty() {
                                            problems.push(format!("change {}", ch.rev));
                                        }
                                    }
                                    Err(StoreError::Corrupt(msg)) => {
                                        problems
                                            .push(format!("change mirror/access mismatch: {msg}"));
                                    }
                                    Err(err) => return Err(err),
                                }
                            }
                        }
                        tx.batch_execute("CLOSE ch_acc_cur")
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                    }

                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(Ok(problems))
                })?;
            match outcome {
                Err(missing) => {
                    self.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
                Ok(problems) => return Ok(problems),
            }
        }
        Err(StoreError::Busy)
    }
}

impl crate::admin::PgSpaceAdmin {
    /// Strictly read-only check for rows without an access token (used by `workspace-doctor`).
    ///
    /// # Errors
    /// [`StoreError::Io`] or [`StoreError::Unavailable`] if PostgreSQL cannot be queried.
    pub fn access_problems(&self) -> Result<Vec<String>, StoreError> {
        self.context().access_problems()
    }
}

/// Deterministic SHA-256 digest of a [`ReaderFilter`] for cache keying.
pub(crate) fn reader_digest(reader: &ReaderFilter) -> [u8; 32] {
    let mut hasher = Sha256::new();
    match reader.token_list() {
        None => {
            hasher.update(b"derivation");
        }
        Some(tokens) => {
            hasher.update(b"tokens\0");
            let mut sorted: Vec<&str> = tokens.iter().map(String::as_str).collect();
            sorted.sort_unstable();
            sorted.dedup();
            for tok in sorted {
                let len = u32::try_from(tok.len()).unwrap_or(u32::MAX);
                hasher.update(len.to_be_bytes());
                hasher.update(tok.as_bytes());
            }
        }
    }
    hasher.finalize().into()
}

/// Build [`TxAccess`] covering `reader`'s tokens across every epoch in `live_epochs`.
pub(crate) fn build_tx_access(
    reader: &ReaderFilter,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
) -> Result<TxAccess, StoreError> {
    match reader.token_list() {
        None => Ok(TxAccess::Derivation),
        Some(tokens) => {
            let mut lookups = Vec::with_capacity(tokens.len().saturating_mul(live_epochs.len()));
            for &ep in live_epochs {
                let (_, lk) = keys
                    .get(&ep)
                    .ok_or(StoreError::EpochMissing { epoch: ep })?;
                for tok in tokens {
                    lookups.push(lookup_value(lk, LookupDomain::AccessToken, tok.as_bytes()));
                }
            }
            Ok(TxAccess::Read(lookups))
        }
    }
}

/// Compute lookup values for one `value` under `domain` across every epoch in `live_epochs`,
/// sorted ascending and deduplicated for deterministic SQL lock order.
pub(crate) fn all_epoch_lookups(
    domain: LookupDomain,
    value: &[u8],
    live_epochs: &[u64],
    keys: &EpochKeyMap,
) -> Result<Vec<Vec<u8>>, StoreError> {
    let mut out = Vec::with_capacity(live_epochs.len());
    for &ep in live_epochs {
        let (_, lk) = keys
            .get(&ep)
            .ok_or(StoreError::EpochMissing { epoch: ep })?;
        out.push(lookup_value(lk, domain, value));
    }
    out.sort();
    out.dedup();
    Ok(out)
}

/// Compute lookup values for a slice of plaintext `values` under `domain` across every epoch in
/// `live_epochs`, sorted ascending and deduplicated.
pub(crate) fn many_epoch_lookups<'a>(
    domain: LookupDomain,
    values: impl IntoIterator<Item = &'a [u8]>,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
) -> Result<Vec<Vec<u8>>, StoreError> {
    let mut out = Vec::new();
    for val in values {
        for &ep in live_epochs {
            let (_, lk) = keys
                .get(&ep)
                .ok_or(StoreError::EpochMissing { epoch: ep })?;
            out.push(lookup_value(lk, domain, val));
        }
    }
    out.sort();
    out.dedup();
    Ok(out)
}

/// Normalize a `live_epochs` list (sorted, deduplicated) for cache keys and subset checks.
pub(crate) fn sorted_epochs(epochs: &[u64]) -> Vec<u64> {
    let mut out = epochs.to_vec();
    out.sort_unstable();
    out.dedup();
    out
}

/// Convert `i64` epoch from PostgreSQL to `u64`, failing closed with [`StoreError::Corrupt`].
pub(crate) fn parse_epoch_i64(raw: i64) -> Result<u64, StoreError> {
    u64::try_from(raw).map_err(|_| StoreError::Corrupt(format!("negative epoch {raw}")))
}

/// Convert `i64` revision from PostgreSQL to `u64`, failing closed with [`StoreError::Corrupt`].
pub(crate) fn parse_rev_i64(raw: i64) -> Result<Rev, StoreError> {
    u64::try_from(raw).map_err(|_| StoreError::Corrupt(format!("negative revision {raw}")))
}

/// Convert `Rev` (`u64`) to `i64` for PostgreSQL `bigint`.
pub(crate) fn rev_to_i64(rev: Rev) -> Result<i64, StoreError> {
    i64::try_from(rev).map_err(|_| StoreError::invalid("revision exceeds signed 64-bit limit"))
}

fn parse_ascii_digits(s: &str) -> Option<i64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

/// Parse an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS(.sss)?(Z|+HH:MM|-HH:MM)`) into Unix epoch
/// milliseconds (exact inverse of [`umbel_store::memory::format_instant`]).
pub(crate) fn parse_rfc3339_ms(text: &str) -> Option<i64> {
    if !text.is_ascii() {
        return None;
    }
    let bytes = text.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year = parse_ascii_digits(&text[0..4])?;
    let month = parse_ascii_digits(&text[5..7])?;
    let day = parse_ascii_digits(&text[8..10])?;
    let hour = parse_ascii_digits(&text[11..13])?;
    let minute = parse_ascii_digits(&text[14..16])?;
    let second = parse_ascii_digits(&text[17..19])?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }
    let mut rest = &text[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        let frac = &after_dot[..digits];
        let mut ms_str = String::with_capacity(3);
        for ch in frac.chars().take(3) {
            ms_str.push(ch);
        }
        while ms_str.len() < 3 {
            ms_str.push('0');
        }
        millis = parse_ascii_digits(&ms_str)?;
        rest = &after_dot[digits..];
    }
    let offset_ms: i64 = if rest == "Z" || rest == "z" {
        0
    } else if rest.len() == 6
        && (rest.starts_with('+') || rest.starts_with('-'))
        && rest.as_bytes()[3] == b':'
    {
        let sign: i64 = if rest.starts_with('+') { 1 } else { -1 };
        let oh = parse_ascii_digits(&rest[1..3])?;
        let om = parse_ascii_digits(&rest[4..6])?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60) * 1000
    } else {
        return None;
    };
    let days = days_from_civil(year, month, day)?;
    let secs = days
        .checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?;
    secs.checked_mul(1000)?
        .checked_add(millis)?
        .checked_sub(offset_ms)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> Option<i64> {
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if day > max_day {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

static CERTIFY_CRASH_POINTS: AtomicBool = AtomicBool::new(false);

/// Enable [`crash_point`] handling for the current process.
///
/// Called **only** by the host's `store certify --child` writer process (phase 6 specification,
/// section 4.11) so the production certification runner can exercise the conformance suite's
/// `crash` group without compiling `testkit`. `serve` and every other host command never call
/// this function, so `UMBEL_TEST_CRASH_AT` has zero effect outside the certify child and
/// `testkit` builds.
pub fn enable_certify_crash_points() {
    CERTIFY_CRASH_POINTS.store(true, Ordering::Release);
}

/// Abort the process when `UMBEL_TEST_CRASH_AT` matches `point` (only active in `testkit` builds
/// or when [`enable_certify_crash_points`] was called by `store-certify --child`, matching
/// conformance suite v4's `CRASH_LINE` protocol).
pub(crate) fn crash_point(point: &str) {
    if (cfg!(feature = "testkit") || CERTIFY_CRASH_POINTS.load(Ordering::Acquire))
        && std::env::var("UMBEL_TEST_CRASH_AT").ok().as_deref() == Some(point)
    {
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), "UMBEL-CRASH-AT {point}");
        let _ = std::io::stderr().flush();
        std::process::abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sorted_id_cache_hits_evicts_and_expires() {
        // A TTL of a second, not milliseconds, so a descheduled test thread does not see the
        // entries the assertions before the expiry step read expire under it (#4071).
        let cache = SortedIdCache::new(Duration::from_secs(1), 2);
        let key1 = SortedIdKey {
            scope: ListScope::Documents {
                collection: None,
                doc_type: None,
            },
            doc_rev: 1,
            reader_digest: [1u8; 32],
            live_epochs: vec![1],
        };
        let key2 = SortedIdKey {
            doc_rev: 2,
            ..key1.clone()
        };
        let key3 = SortedIdKey {
            doc_rev: 3,
            ..key1.clone()
        };

        let (hit, g1) = cache.get_with_gen(&key1);
        assert!(hit.is_none());
        cache.insert_if_current(key1.clone(), Arc::new(vec!["a".to_owned()]), g1);
        assert_eq!(
            cache.get_with_gen(&key1).0.as_deref(),
            Some(&vec!["a".to_owned()])
        );
        assert_eq!(cache.hits(), 1);
        assert_eq!(cache.misses(), 1);

        // Capacity 2 evicts LRU (key1) when key2 and key3 are inserted.
        let (_, g2) = cache.get_with_gen(&key2);
        cache.insert_if_current(key2.clone(), Arc::new(vec!["b".to_owned()]), g2);
        let (_, g3) = cache.get_with_gen(&key3);
        cache.insert_if_current(key3.clone(), Arc::new(vec!["c".to_owned()]), g3);
        assert_eq!(cache.len(), 2);
        assert!(cache.get_with_gen(&key1).0.is_none());

        // evict_below_rev removes rev 2, keeps rev 3, and rejects stale fill from before eviction.
        cache.evict_below_rev(3);
        cache.insert_if_current(key2.clone(), Arc::new(vec!["stale".to_owned()]), g2);
        assert_eq!(cache.len(), 1);
        assert!(cache.get_with_gen(&key2).0.is_none());
        assert!(cache.get_with_gen(&key3).0.is_some());

        // Idle-expiry reaper evicts key3 automatically without any get/insert/len call.
        // `raw_len` reads without pruning. The reaper is due at 1 s, but a loaded runner can
        // schedule it much later, so wait for it with a deadline, not a fixed sleep (#4071).
        let deadline = Instant::now() + Duration::from_secs(10);
        while cache.raw_len() != 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            cache.raw_len(),
            0,
            "the reaper did not evict key3 within 10 s"
        );
        assert!(cache.get_with_gen(&key3).0.is_none());

        // `clear()` preserves monotonic `min_doc_rev`, rejecting older rev 2 fills even at the
        // new generation.
        cache.clear();
        let g_after_clear = cache.generation();
        cache.insert_if_current(
            key2.clone(),
            Arc::new(vec!["stale-after-clear".to_owned()]),
            g_after_clear,
        );
        assert_eq!(cache.len(), 0);

        // `mark_retired()` permanently disables caching even for newer revisions and fresh gens.
        cache.mark_retired();
        let g_retired = cache.generation();
        cache.insert_if_current(
            key3.clone(),
            Arc::new(vec!["post-retire".to_owned()]),
            g_retired,
        );
        assert_eq!(cache.len(), 0);
        assert!(cache.get_with_gen(&key3).0.is_none());
    }

    #[test]
    fn rfc3339_roundtrip_matches_format_instant() {
        let ts = "2026-11-30T12:34:56.789Z";
        let ms = parse_rfc3339_ms(ts).expect("parse timestamp");
        assert_eq!(umbel_store::memory::format_instant(ms), ts);
        assert!(parse_rfc3339_ms("2026-11-30T12:34:56Z").is_some());
        assert!(parse_rfc3339_ms("not-a-timestamp").is_none());
        // Signed fields inside date/time components must be rejected.
        assert!(parse_rfc3339_ms("2026-11-30T+1:00:00Z").is_none());
        assert!(parse_rfc3339_ms("2026-11-30T12:-1:00Z").is_none());
        // Non-ASCII UTF-8 strings must return None without panicking on byte slicing.
        assert!(parse_rfc3339_ms("2026-11-30T12:34:56éZ").is_none());
        assert!(parse_rfc3339_ms("2026-11-30T12:34:56🦀").is_none());
        assert!(parse_rfc3339_ms("éééééééééééééééééééé").is_none());
    }
}
