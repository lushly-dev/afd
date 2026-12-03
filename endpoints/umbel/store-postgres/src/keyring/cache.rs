//! Generation-checked, zeroizing in-memory cache for unwrapped epoch and long-lived keys
//! (phase 6 specification, section 4.7).
//!
//! Each instance reads the keyring's `generation` at most every 30 seconds, and before every
//! rotation step; when `generation` advances, every cached epoch key no longer listed as live in
//! the keyring is immediately dropped (zeroized in memory via [`Zeroizing`]). Unwrapped keys are
//! heap-boxed so `HashMap` growth never relocates raw key bytes, and an idle-expiry reaper wakes
//! at the exact `last_checked + reload_interval` deadline so destroyed key material is erased from
//! memory within `reload_interval` even without incoming requests.

use std::collections::{HashMap, HashSet};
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
    /// Monotonic local invalidation counter incremented on every cache reconciliation, eviction,
    /// or clear (even when `backend.generation()` did not change), preventing an in-flight miss
    /// read from returning or re-caching a stale entry after positive verification expired.
    reconcile_epoch: u64,
    last_checked: Option<Instant>,
    /// Monotonic instant when cached entries (`epochs`, `long_lived`, `absent_long_lived`) were
    /// last reconciled against the durable keyring tables. Never extended by an unchanged
    /// `generation` poll, bounding how long a warm peer can serve a cached positive key entry if
    /// the durable row is deleted out-of-band without advancing `generation`.
    verified_at: Option<Instant>,
    epochs: HashMap<(String, String, u64), Box<EpochKey>>,
    long_lived: HashMap<String, Box<Zeroizing<[u8; KEY_BYTES]>>>,
    /// Names confirmed absent in `backend` at `generation` (e.g. `state_lookup_prev` in steady
    /// state), avoiding a keyring round trip on every state operation until `generation` changes.
    absent_long_lived: HashSet<String>,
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
                reconcile_epoch: 0,
                last_checked: None,
                verified_at: None,
                epochs: HashMap::new(),
                long_lived: HashMap::new(),
                absent_long_lived: HashSet::new(),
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
        guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
        guard.epochs.clear();
        guard.long_lived.clear();
        guard.absent_long_lived.clear();
        guard.last_checked = None;
        guard.verified_at = None;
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
                && guard
                    .verified_at
                    .is_some_and(|verified| verified.elapsed() < self.reload_interval)
            {
                return Ok(guard.generation);
            }
        }
        self.force_refresh(backend)
    }

    /// Unconditionally read `backend.generation()` and, if it changed (or has not yet been
    /// reconciled, or positive verification exceeded `reload_interval`), evict and zeroize every
    /// cached epoch key no longer present in the keyring and clear cached long-lived keys so
    /// rotated or deleted root/state keys reload and verify against the durable backend.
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
            let verified_expired = guard
                .verified_at
                .is_none_or(|verified| verified.elapsed() >= self.reload_interval);
            (
                guard.generation,
                guard.last_checked.is_none() || verified_expired,
                guard.caching_enabled,
            )
        };
        if !caching_enabled {
            let mut guard = self
                .state
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
            guard.epochs.clear();
            guard.long_lived.clear();
            guard.absent_long_lived.clear();
            guard.generation = db_gen;
            guard.last_checked = None;
            guard.verified_at = None;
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
        let now = Instant::now();
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
        guard.epochs.retain(|key, _| live_set.contains(key));
        // Clear long-lived positive and negative caches so any rotated/created/retired/deleted
        // long-lived key reloads and verifies cleanly on next access.
        guard.long_lived.clear();
        guard.absent_long_lived.clear();
        guard.generation = db_gen;
        guard.last_checked = Some(now);
        guard.verified_at = Some(now);
        Ok(db_gen)
    }

    /// Clear cached long-lived positive and negative entries without dropping epoch keys.
    pub fn clear_long_lived(&self) {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
        guard.long_lived.clear();
        guard.absent_long_lived.clear();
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
        if stale
            && (!guard.epochs.is_empty()
                || !guard.long_lived.is_empty()
                || !guard.absent_long_lived.is_empty())
        {
            guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
            guard.epochs.clear();
            guard.long_lived.clear();
            guard.absent_long_lived.clear();
            guard.last_checked = None;
            guard.verified_at = None;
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
        for _ in 0..3 {
            self.maybe_refresh(backend)?;
            let (gen_before, reconcile_before, caching_enabled) = {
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
                (
                    guard.generation,
                    guard.reconcile_epoch,
                    guard.caching_enabled,
                )
            };
            let loaded = backend.load_epoch_key(backend_id, schema_name, epoch)?;
            if !caching_enabled {
                return Ok(loaded);
            }
            let mut guard = self
                .state
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.caching_enabled
                && gen_before != 0
                && guard.generation == gen_before
                && guard.reconcile_epoch == reconcile_before
                && guard.last_checked.is_some()
            {
                guard.epochs.insert(
                    (backend_id.to_owned(), schema_name.to_owned(), epoch),
                    Box::new(loaded.clone()),
                );
                return Ok(loaded);
            }
            if !guard.caching_enabled {
                return Ok(loaded);
            }
        }
        Err(StoreError::Busy)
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
        guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
        guard
            .epochs
            .remove(&(backend_id.to_owned(), schema_name.to_owned(), epoch));
        // Leave `generation` untouched and clear `last_checked` + `verified_at` so any concurrent
        // destruction by another instance is still detected and reconciled on the very next refresh.
        guard.last_checked = None;
        guard.verified_at = None;
    }

    /// Get or create a long-lived key (`naming`, `attest`, `state_lookup`, `host:<name>`).
    ///
    /// # Errors
    /// [`StoreError::Busy`] if concurrent cache invalidations exhaust bounded retries, or
    /// [`StoreError`] from `backend`.
    pub fn get_or_load_long_lived(
        &self,
        backend: &dyn KeyringBackend,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        for _ in 0..3 {
            self.maybe_refresh(backend)?;
            let (gen_before, reconcile_before, caching_enabled) = {
                let guard = self
                    .state
                    .read()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if guard.caching_enabled
                    && let Some(found) = guard.long_lived.get(name)
                {
                    return Ok((**found).clone());
                }
                (
                    guard.generation,
                    guard.reconcile_epoch,
                    guard.caching_enabled,
                )
            };
            let loaded = backend.get_or_create_long_lived(name)?;
            if !caching_enabled {
                return Ok(loaded);
            }
            let mut guard = self
                .state
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.caching_enabled
                && gen_before != 0
                && guard.generation == gen_before
                && guard.reconcile_epoch == reconcile_before
                && guard.last_checked.is_some()
            {
                guard.absent_long_lived.remove(name);
                guard
                    .long_lived
                    .insert(name.to_owned(), Box::new(loaded.clone()));
                return Ok(loaded);
            }
            if !guard.caching_enabled {
                return Ok(loaded);
            }
            // A cache invalidation, reconciliation, or generation change occurred while the miss
            // read was in flight: retry so a superseded key is never returned or re-cached.
        }
        Err(StoreError::Busy)
    }

    /// Load an existing long-lived key without creating one if absent (used by read-only
    /// verification, open, and doctor paths so inspection can never mint a replacement key).
    ///
    /// Caches confirmed absences (`NotFound`) until the keyring `generation` advances so optional
    /// keys such as `state_lookup_prev` do not trigger a keyring round trip on every state
    /// operation in steady state.
    ///
    /// # Errors
    /// [`StoreError::NotFound`] if the key does not exist, [`StoreError::Busy`] if concurrent
    /// cache invalidations exhaust bounded retries, or [`StoreError`] from `backend`.
    pub fn load_long_lived(
        &self,
        backend: &dyn KeyringBackend,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        for _ in 0..3 {
            self.maybe_refresh(backend)?;
            let (gen_before, reconcile_before, caching_enabled) = {
                let guard = self
                    .state
                    .read()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if guard.caching_enabled {
                    if let Some(found) = guard.long_lived.get(name) {
                        return Ok((**found).clone());
                    }
                    if name == super::STATE_LOOKUP_PREV_KEY
                        && guard.absent_long_lived.contains(name)
                    {
                        return Err(StoreError::NotFound);
                    }
                }
                (
                    guard.generation,
                    guard.reconcile_epoch,
                    guard.caching_enabled,
                )
            };
            match backend.load_long_lived(name)? {
                Some(loaded) => {
                    if !caching_enabled {
                        return Ok(loaded);
                    }
                    let mut guard = self
                        .state
                        .write()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if guard.caching_enabled
                        && gen_before != 0
                        && guard.generation == gen_before
                        && guard.reconcile_epoch == reconcile_before
                        && guard.last_checked.is_some()
                    {
                        guard.absent_long_lived.remove(name);
                        guard
                            .long_lived
                            .insert(name.to_owned(), Box::new(loaded.clone()));
                        return Ok(loaded);
                    }
                    if !guard.caching_enabled {
                        return Ok(loaded);
                    }
                    // A cache invalidation or generation change occurred while the miss read was
                    // in flight: retry so a deleted or rotated key is never reinserted or
                    // returned past positive verification expiry (Astra B5).
                }
                None => {
                    if !caching_enabled {
                        return Err(StoreError::NotFound);
                    }
                    let mut guard = self
                        .state
                        .write()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if guard.caching_enabled
                        && gen_before != 0
                        && guard.generation == gen_before
                        && guard.reconcile_epoch == reconcile_before
                        && guard.last_checked.is_some()
                    {
                        // Only negative-cache `state_lookup_prev`, whose creation and retirement
                        // always advance `umbel_keyring.state.generation` atomically; other
                        // long-lived names may be created through another handle without bumping
                        // generation.
                        if name == super::STATE_LOOKUP_PREV_KEY {
                            guard.absent_long_lived.insert(name.to_owned());
                        }
                        return Err(StoreError::NotFound);
                    }
                    if !guard.caching_enabled {
                        return Err(StoreError::NotFound);
                    }
                    // A cache invalidation, reconciliation, or generation change occurred while
                    // the miss read was in flight (e.g. `state_lookup_prev` appeared during a
                    // concurrent rotation): retry instead of returning a stale `NotFound`.
                }
            }
        }
        Err(StoreError::Busy)
    }

    /// Whether `name` is currently negative-cached as absent.
    #[must_use]
    pub fn has_cached_absent_long_lived(&self, name: &str) -> bool {
        let guard = self
            .state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.absent_long_lived.contains(name)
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

#[cfg(test)]
mod tests {
    use std::collections::{HashMap, HashSet};
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier, Mutex};
    use std::time::Duration;

    use umbel_store::StoreError;
    use zeroize::Zeroizing;

    use super::KeyringCache;
    use crate::keyring::{
        EpochEntryMeta, KeyringBackend, KeyringKind, PeriodAllocation, RootKeyInfo,
        STATE_LOOKUP_PREV_KEY,
    };
    use crate::seal::{EpochKey, KEY_BYTES};

    struct BarrierKeyringBackend {
        generation: AtomicU64,
        keys: Mutex<HashMap<String, [u8; KEY_BYTES]>>,
        /// Optional `(pause_before_release, resume_after_reconcile)` barriers fired on the first
        /// `max_pauses` calls to `get_or_create_long_lived` / `load_long_lived` AFTER reading from
        /// `keys`.
        pause: Option<(Arc<Barrier>, Arc<Barrier>)>,
        pause_count: AtomicUsize,
        max_pauses: usize,
    }

    impl BarrierKeyringBackend {
        fn new(
            generation: u64,
            initial: impl IntoIterator<Item = (&'static str, [u8; KEY_BYTES])>,
            pause: Option<(Arc<Barrier>, Arc<Barrier>)>,
            max_pauses: usize,
        ) -> Self {
            let mut map = HashMap::new();
            for (k, v) in initial {
                map.insert(k.to_owned(), v);
            }
            Self {
                generation: AtomicU64::new(generation),
                keys: Mutex::new(map),
                pause,
                pause_count: AtomicUsize::new(0),
                max_pauses,
            }
        }

        fn maybe_pause(&self) {
            if let Some((enter, resume)) = &self.pause {
                let prev = self.pause_count.fetch_add(1, Ordering::AcqRel);
                if prev < self.max_pauses {
                    enter.wait();
                    resume.wait();
                }
            }
        }

        fn set_key(&self, name: &str, value: [u8; KEY_BYTES]) {
            self.keys
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(name.to_owned(), value);
        }

        fn remove_key(&self, name: &str) {
            self.keys
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(name);
        }

        fn bump_generation(&self) -> u64 {
            self.generation.fetch_add(1, Ordering::AcqRel) + 1
        }
    }

    impl KeyringBackend for BarrierKeyringBackend {
        fn kind(&self) -> KeyringKind {
            KeyringKind::Files
        }

        fn key_service_delay_days(&self) -> Option<u64> {
            None
        }

        fn generation(&self) -> Result<u64, StoreError> {
            Ok(self.generation.load(Ordering::Acquire))
        }

        fn root_key_info(&self) -> Result<RootKeyInfo, StoreError> {
            Err(StoreError::invalid("unused in cache unit test"))
        }

        fn ensure_epoch_key(
            &self,
            _: &str,
            _: &str,
            _: u64,
            _: u64,
        ) -> Result<EpochKey, StoreError> {
            Err(StoreError::invalid("unused in cache unit test"))
        }

        fn ensure_epoch_key_in_allocation_detailed(
            &self,
            _: &str,
            _: &str,
            _: u64,
            _: crate::keyring::PeriodAllocation,
        ) -> Result<crate::keyring::EpochAllocOutcome, crate::keyring::EpochAllocError> {
            Err(crate::keyring::EpochAllocError {
                commit_unknown: false,
                allocated: false,
                intent_recorded: false,
                metadata_recovered: false,
                cleanup_failed: false,
                orphaned_handle: None,
                cleanup_error: None,
                error: StoreError::invalid("unused in cache unit test"),
            })
        }

        fn load_epoch_key(&self, _: &str, _: &str, epoch: u64) -> Result<EpochKey, StoreError> {
            Err(StoreError::EpochMissing { epoch })
        }

        fn mark_epoch_current(&self, _: &str, _: &str, _: u64) -> Result<(), StoreError> {
            Ok(())
        }

        fn mark_epoch_retired(&self, _: &str, _: &str, _: u64) -> Result<(), StoreError> {
            Ok(())
        }

        fn destroy_epoch_key(&self, _: &str, _: &str, _: u64) -> Result<u64, StoreError> {
            Ok(self.bump_generation())
        }

        fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
            Ok(0)
        }

        fn list_epochs(&self, _: &str, _: &str) -> Result<Vec<EpochEntryMeta>, StoreError> {
            Ok(Vec::new())
        }

        fn list_all_live_epoch_keys(&self) -> Result<HashSet<(String, String, u64)>, StoreError> {
            Ok(HashSet::new())
        }

        fn max_period_id(&self, _: &str) -> Result<u64, StoreError> {
            Ok(0)
        }

        fn ensure_epoch_key_in_allocation(
            &self,
            _: &str,
            _: &str,
            _: u64,
            _: PeriodAllocation,
        ) -> Result<(EpochKey, u64), StoreError> {
            Err(StoreError::invalid("unused in cache unit test"))
        }

        fn get_or_create_long_lived(
            &self,
            name: &str,
        ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
            let value = {
                let mut map = self
                    .keys
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                *map.entry(name.to_owned()).or_insert([0x11; KEY_BYTES])
            };
            self.maybe_pause();
            Ok(Zeroizing::new(value))
        }

        fn load_long_lived(
            &self,
            name: &str,
        ) -> Result<Option<Zeroizing<[u8; KEY_BYTES]>>, StoreError> {
            let value = {
                let map = self
                    .keys
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                map.get(name).copied()
            };
            self.maybe_pause();
            Ok(value.map(Zeroizing::new))
        }

        fn import_long_lived(&self, _: &str, _: &[u8; KEY_BYTES]) -> Result<(), StoreError> {
            Ok(())
        }

        fn import_extended_long_lived(
            &self,
            _: &str,
            _: &[u8],
            _: Option<(&str, &str, Option<&crate::keyring::StateAuthorityProof>)>,
        ) -> Result<(), StoreError> {
            Ok(())
        }

        fn get_or_create_extended_long_lived(
            &self,
            _: &str,
        ) -> Result<Zeroizing<Vec<u8>>, StoreError> {
            Err(StoreError::invalid("unused in cache unit test"))
        }

        fn load_extended_long_lived(
            &self,
            _: &str,
        ) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
            Ok(None)
        }

        fn find_long_lived_with_prefix(&self, _: &str) -> Result<Option<String>, StoreError> {
            Ok(None)
        }

        fn reserve_host_key_move(
            &self,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: Option<&crate::keyring::StateAuthorityProof>,
        ) -> Result<bool, StoreError> {
            Ok(false)
        }

        fn active_host_key_move(&self) -> Result<Option<String>, StoreError> {
            Ok(None)
        }

        fn release_host_key_move(
            &self,
            _: &str,
            _: bool,
            _: &str,
            _: Option<&str>,
            _: Option<&crate::keyring::StateAuthorityProof>,
        ) -> Result<bool, StoreError> {
            Ok(true)
        }

        fn record_backup_verified(&self, _: i64) -> Result<(), StoreError> {
            Ok(())
        }

        fn copy_epoch_keys(&self, _: &str, _: &str, _: &str, _: &[u64]) -> Result<(), StoreError> {
            Ok(())
        }
    }

    #[test]
    fn get_or_load_long_lived_retries_on_reconciliation_and_returns_updated_key() {
        let old_key = [0xAA; KEY_BYTES];
        let new_key = [0xBB; KEY_BYTES];
        let enter = Arc::new(Barrier::new(2));
        let resume = Arc::new(Barrier::new(2));
        let backend = Arc::new(BarrierKeyringBackend::new(
            1,
            [("host:approval", old_key)],
            Some((Arc::clone(&enter), Arc::clone(&resume))),
            1,
        ));
        let cache = Arc::new(KeyringCache::new(Duration::from_secs(30)));
        cache.force_refresh(backend.as_ref()).expect("seed cache");

        let b_reader = Arc::clone(&backend);
        let c_reader = Arc::clone(&cache);
        let reader = std::thread::spawn(move || {
            c_reader.get_or_load_long_lived(b_reader.as_ref(), "host:approval")
        });

        // Wait until reader has already read `old_key` from the backend, then replace the key
        // (with UNCHANGED generation) and reconcile the cache before releasing the reader.
        enter.wait();
        backend.set_key("host:approval", new_key);
        cache.clear_long_lived();
        resume.wait();

        let returned = reader.join().expect("reader thread").expect("retry result");
        assert_eq!(
            *returned, new_key,
            "get_or_load_long_lived must retry and return the updated key instead of the superseded one"
        );
        // Subsequent cached hit must also serve `new_key`.
        let cached = cache
            .get_or_load_long_lived(backend.as_ref(), "host:approval")
            .expect("cached hit");
        assert_eq!(*cached, new_key);
    }

    #[test]
    fn load_long_lived_retries_absent_result_when_state_lookup_prev_appears_mid_flight() {
        let prev_key = [0xCC; KEY_BYTES];
        let enter = Arc::new(Barrier::new(2));
        let resume = Arc::new(Barrier::new(2));
        let backend = Arc::new(BarrierKeyringBackend::new(
            1,
            [],
            Some((Arc::clone(&enter), Arc::clone(&resume))),
            1,
        ));
        let cache = Arc::new(KeyringCache::new(Duration::from_secs(30)));
        cache.force_refresh(backend.as_ref()).expect("seed cache");

        let b_reader = Arc::clone(&backend);
        let c_reader = Arc::clone(&cache);
        let reader = std::thread::spawn(move || {
            c_reader.load_long_lived(b_reader.as_ref(), STATE_LOOKUP_PREV_KEY)
        });

        // Reader observed `None` for `state_lookup_prev`. Before it finishes, a concurrent
        // rotation creates `state_lookup_prev`, bumps `generation`, and refreshes the cache.
        enter.wait();
        backend.set_key(STATE_LOOKUP_PREV_KEY, prev_key);
        backend.bump_generation();
        cache
            .force_refresh(backend.as_ref())
            .expect("reconcile after rotation");
        resume.wait();

        let returned = reader
            .join()
            .expect("reader thread")
            .expect("must retry and observe newly created state_lookup_prev");
        assert_eq!(*returned, prev_key);
        assert!(
            !cache.has_cached_absent_long_lived(STATE_LOOKUP_PREV_KEY),
            "must not negative-cache state_lookup_prev after concurrent creation"
        );
    }

    #[test]
    fn load_long_lived_retries_positive_result_when_key_deleted_mid_flight() {
        let old_key = [0xDD; KEY_BYTES];
        let enter = Arc::new(Barrier::new(2));
        let resume = Arc::new(Barrier::new(2));
        let backend = Arc::new(BarrierKeyringBackend::new(
            1,
            [("state_lookup", old_key)],
            Some((Arc::clone(&enter), Arc::clone(&resume))),
            1,
        ));
        let cache = Arc::new(KeyringCache::new(Duration::from_secs(30)));
        cache.force_refresh(backend.as_ref()).expect("seed cache");

        let b_reader = Arc::clone(&backend);
        let c_reader = Arc::clone(&cache);
        let reader =
            std::thread::spawn(move || c_reader.load_long_lived(b_reader.as_ref(), "state_lookup"));

        enter.wait();
        backend.remove_key("state_lookup");
        cache.clear_long_lived();
        resume.wait();

        let err = reader
            .join()
            .expect("reader thread")
            .expect_err("must retry and report NotFound after mid-flight deletion");
        assert!(matches!(err, StoreError::NotFound), "got {err:?}");
    }

    #[test]
    fn long_lived_cache_misses_return_busy_when_retries_exhausted() {
        // Positive path (`get_or_load_long_lived`): reconcile on all 3 attempts -> Busy.
        let enter = Arc::new(Barrier::new(2));
        let resume = Arc::new(Barrier::new(2));
        let backend = Arc::new(BarrierKeyringBackend::new(
            1,
            [("host:cursor", [0xEE; KEY_BYTES])],
            Some((Arc::clone(&enter), Arc::clone(&resume))),
            3,
        ));
        let cache = Arc::new(KeyringCache::new(Duration::from_secs(30)));
        cache.force_refresh(backend.as_ref()).expect("seed cache");

        let b_reader = Arc::clone(&backend);
        let c_reader = Arc::clone(&cache);
        let reader = std::thread::spawn(move || {
            c_reader.get_or_load_long_lived(b_reader.as_ref(), "host:cursor")
        });
        for _ in 0..3 {
            enter.wait();
            cache.clear_long_lived();
            resume.wait();
        }
        let err = reader
            .join()
            .expect("reader thread")
            .expect_err("exhausted retries must return Busy");
        assert!(matches!(err, StoreError::Busy), "got {err:?}");

        // Absent path (`load_long_lived` returning `None`): reconcile on all 3 attempts -> Busy.
        let enter = Arc::new(Barrier::new(2));
        let resume = Arc::new(Barrier::new(2));
        let backend = Arc::new(BarrierKeyringBackend::new(
            1,
            [],
            Some((Arc::clone(&enter), Arc::clone(&resume))),
            3,
        ));
        let cache = Arc::new(KeyringCache::new(Duration::from_secs(30)));
        cache.force_refresh(backend.as_ref()).expect("seed cache");

        let b_reader = Arc::clone(&backend);
        let c_reader = Arc::clone(&cache);
        let reader = std::thread::spawn(move || {
            c_reader.load_long_lived(b_reader.as_ref(), STATE_LOOKUP_PREV_KEY)
        });
        for _ in 0..3 {
            enter.wait();
            cache.clear_long_lived();
            resume.wait();
        }
        let err = reader
            .join()
            .expect("reader thread")
            .expect_err("exhausted retries on absent load must return Busy");
        assert!(matches!(err, StoreError::Busy), "got {err:?}");
    }
}
