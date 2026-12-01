//! Generation-checked, zeroizing in-memory cache for unwrapped epoch and long-lived keys
//! (phase 6 specification, section 4.7).
//!
//! Each instance reads the keyring's `generation` at most every 30 seconds, and before every
//! rotation step; when `generation` advances, every cached epoch key no longer listed as live in
//! the keyring is immediately dropped (zeroized in memory via [`Zeroizing`]). Unwrapped keys are
//! heap-boxed so `HashMap` growth never relocates raw key bytes, and an idle-expiry reaper wakes
//! at the exact `last_checked + reload_interval` deadline so destroyed key material is erased from
//! memory within `reload_interval` even without incoming requests.

use std::collections::HashMap;
use std::sync::RwLock;
use std::time::{Duration, Instant};

use umbel_store::StoreError;
use zeroize::Zeroizing;

use crate::keyring::KeyringBackend;
use crate::seal::{EpochKey, KEY_BYTES};

/// Default interval between keyring generation checks (section 4.7: "at most every 30 seconds").
pub const DEFAULT_GENERATION_CHECK_INTERVAL: Duration = Duration::from_secs(30);

struct CacheState {
    generation: u64,
    last_checked: Option<Instant>,
    epochs: HashMap<(String, String, u64), Box<EpochKey>>,
    long_lived: HashMap<String, Box<Zeroizing<[u8; KEY_BYTES]>>>,
    caching_enabled: bool,
}

/// In-memory cache holding boxed, zeroizing unwrapped [`EpochKey`]s and long-lived keys.
pub struct KeyringCache {
    reload_interval: Duration,
    state: RwLock<CacheState>,
}

impl KeyringCache {
    /// Create an empty cache with the given generation check / idle-expiry interval.
    #[must_use]
    pub fn new(reload_interval: Duration) -> Self {
        Self::with_caching(reload_interval, true)
    }

    /// Create a cache with explicit `caching_enabled` control (disabled if the idle reaper thread
    /// could not be started so key material is never retained without an expiry bound).
    #[must_use]
    pub fn with_caching(reload_interval: Duration, caching_enabled: bool) -> Self {
        Self {
            reload_interval,
            state: RwLock::new(CacheState {
                generation: 0,
                last_checked: None,
                epochs: HashMap::new(),
                long_lived: HashMap::new(),
                caching_enabled,
            }),
        }
    }

    /// Configured generation check and idle-expiry interval.
    #[must_use]
    pub const fn reload_interval(&self) -> Duration {
        self.reload_interval
    }

    /// Disable caching and immediately drop and zeroize all cached keys.
    pub fn disable_caching(&self) {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.caching_enabled = false;
        guard.epochs.clear();
        guard.long_lived.clear();
        guard.last_checked = None;
    }

    /// Exact remaining duration until currently cached material reaches `last_checked +
    /// reload_interval` (`None` when the cache holds no key material).
    #[must_use]
    pub fn time_until_expiry(&self) -> Option<Duration> {
        let guard = self
            .state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.epochs.is_empty() && guard.long_lived.is_empty() {
            return None;
        }
        let Some(last) = guard.last_checked else {
            return Some(Duration::ZERO);
        };
        let deadline = last + self.reload_interval;
        Some(deadline.saturating_duration_since(Instant::now()))
    }

    /// Check `generation` if `reload_interval` has elapsed (or never checked), evicting any
    /// destroyed epoch keys when `generation` changed.
    ///
    /// # Errors
    /// [`StoreError`] from `backend`.
    pub fn maybe_refresh(&self, backend: &dyn KeyringBackend) -> Result<u64, StoreError> {
        {
            let guard = self
                .state
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.caching_enabled
                && let Some(last) = guard.last_checked
                && last.elapsed() < self.reload_interval
            {
                return Ok(guard.generation);
            }
        }
        self.force_refresh(backend)
    }

    /// Unconditionally read `backend.generation()` and, if it changed (or has not yet been
    /// reconciled), evict and zeroize every cached epoch key no longer present in the keyring and
    /// clear cached long-lived keys so rotated root/state keys reload cleanly.
    ///
    /// # Errors
    /// [`StoreError`] from `backend`.
    pub fn force_refresh(&self, backend: &dyn KeyringBackend) -> Result<u64, StoreError> {
        let db_gen = backend.generation()?;
        let (cached_gen, needs_reconcile, caching_enabled) = {
            let guard = self
                .state
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            (
                guard.generation,
                guard.last_checked.is_none(),
                guard.caching_enabled,
            )
        };
        if !caching_enabled {
            let mut guard = self
                .state
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.epochs.clear();
            guard.long_lived.clear();
            guard.generation = db_gen;
            guard.last_checked = None;
            return Ok(db_gen);
        }
        if db_gen == cached_gen && cached_gen != 0 && !needs_reconcile {
            let mut guard = self
                .state
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.generation == db_gen {
                guard.last_checked = Some(Instant::now());
            }
            return Ok(db_gen);
        }

        let live_set = backend.list_all_live_epoch_keys()?;
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.epochs.retain(|key, _| live_set.contains(key));
        // Clear long-lived cache so any rotated long-lived key reloads on next access.
        guard.long_lived.clear();
        guard.generation = db_gen;
        guard.last_checked = Some(Instant::now());
        Ok(db_gen)
    }

    /// Drop and zeroize cached keys if no generation check has completed within
    /// `reload_interval` (enforces the 30-second memory-erasure bound even on an idle instance).
    pub fn expire_if_idle(&self) {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let stale = match guard.last_checked {
            None => true,
            Some(last) => last.elapsed() >= self.reload_interval,
        };
        if stale && (!guard.epochs.is_empty() || !guard.long_lived.is_empty()) {
            guard.epochs.clear();
            guard.long_lived.clear();
            guard.last_checked = None;
        }
    }

    /// Get `(backend_id, schema_name, epoch)` from cache after [`Self::maybe_refresh`], loading
    /// and unwrapping from `backend` on a cache miss.
    ///
    /// A concurrent generation bump or local eviction during the miss load suppresses caching of
    /// the potentially obsolete result so a destroyed epoch key can never be re-inserted.
    ///
    /// # Errors
    /// [`StoreError::EpochMissing`] if absent or destroyed; [`StoreError::Unavailable`] /
    /// [`StoreError::Corrupt`].
    pub fn get_or_load_epoch(
        &self,
        backend: &dyn KeyringBackend,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
    ) -> Result<EpochKey, StoreError> {
        self.maybe_refresh(backend)?;
        let (gen_before, caching_enabled) = {
            let guard = self
                .state
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.caching_enabled
                && let Some(found) =
                    guard
                        .epochs
                        .get(&(backend_id.to_owned(), schema_name.to_owned(), epoch))
            {
                return Ok((**found).clone());
            }
            (guard.generation, guard.caching_enabled)
        };
        let loaded = backend.load_epoch_key(backend_id, schema_name, epoch)?;
        if caching_enabled {
            let mut guard = self
                .state
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.caching_enabled
                && gen_before != 0
                && guard.generation == gen_before
                && guard.last_checked.is_some()
            {
                guard.epochs.insert(
                    (backend_id.to_owned(), schema_name.to_owned(), epoch),
                    Box::new(loaded.clone()),
                );
            }
        }
        Ok(loaded)
    }

    /// Insert a newly created epoch key directly into the cache when the cache is synchronized
    /// with `expected_gen`.
    pub fn insert_epoch(
        &self,
        backend_id: &str,
        schema_name: &str,
        epoch: u64,
        key: EpochKey,
        expected_gen: u64,
    ) {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.caching_enabled
            && expected_gen != 0
            && guard.generation == expected_gen
            && guard.last_checked.is_some()
        {
            guard.epochs.insert(
                (backend_id.to_owned(), schema_name.to_owned(), epoch),
                Box::new(key),
            );
        }
    }

    /// Immediately evict (dropping and zeroizing) one epoch key and mark the cache for full
    /// live-set reconciliation on the next refresh without advancing `generation`.
    pub fn evict_epoch(&self, backend_id: &str, schema_name: &str, epoch: u64) {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard
            .epochs
            .remove(&(backend_id.to_owned(), schema_name.to_owned(), epoch));
        // Leave `generation` untouched and clear `last_checked` so any concurrent destruction by
        // another instance is still detected and reconciled on the very next refresh.
        guard.last_checked = None;
    }

    /// Get or create a long-lived key (`naming`, `attest`, `state_lookup`, `host:<name>`).
    ///
    /// # Errors
    /// [`StoreError`] from `backend`.
    pub fn get_or_load_long_lived(
        &self,
        backend: &dyn KeyringBackend,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        self.maybe_refresh(backend)?;
        let (gen_before, caching_enabled) = {
            let guard = self
                .state
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.caching_enabled
                && let Some(found) = guard.long_lived.get(name)
            {
                return Ok((**found).clone());
            }
            (guard.generation, guard.caching_enabled)
        };
        let loaded = backend.get_or_create_long_lived(name)?;
        if caching_enabled {
            let mut guard = self
                .state
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.caching_enabled
                && gen_before != 0
                && guard.generation == gen_before
                && guard.last_checked.is_some()
            {
                guard
                    .long_lived
                    .insert(name.to_owned(), Box::new(loaded.clone()));
            }
        }
        Ok(loaded)
    }

    /// Load an existing long-lived key without creating one if absent (used by read-only
    /// verification, open, and doctor paths so inspection can never mint a replacement key).
    ///
    /// # Errors
    /// [`StoreError::NotFound`] if the key does not exist, or [`StoreError`] from `backend`.
    pub fn load_long_lived(
        &self,
        backend: &dyn KeyringBackend,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        self.maybe_refresh(backend)?;
        let (gen_before, caching_enabled) = {
            let guard = self
                .state
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.caching_enabled
                && let Some(found) = guard.long_lived.get(name)
            {
                return Ok((**found).clone());
            }
            (guard.generation, guard.caching_enabled)
        };
        let loaded = backend.load_long_lived(name)?.ok_or(StoreError::NotFound)?;
        if caching_enabled {
            let mut guard = self
                .state
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.caching_enabled
                && gen_before != 0
                && guard.generation == gen_before
                && guard.last_checked.is_some()
            {
                guard
                    .long_lived
                    .insert(name.to_owned(), Box::new(loaded.clone()));
            }
        }
        Ok(loaded)
    }

    /// Whether `(backend_id, schema_name, epoch)` is currently held in memory.
    #[must_use]
    pub fn has_cached_epoch(&self, backend_id: &str, schema_name: &str, epoch: u64) -> bool {
        let guard = self
            .state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard
            .epochs
            .contains_key(&(backend_id.to_owned(), schema_name.to_owned(), epoch))
    }

    /// Most recent generation counter cached by this instance.
    #[must_use]
    pub fn cached_generation(&self) -> u64 {
        let guard = self
            .state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.generation
    }
}
