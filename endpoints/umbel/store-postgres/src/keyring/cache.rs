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
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Mutex, RwLock};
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
    /// Monotonic counter incremented ONLY when a full `list_all_live_epoch_keys()` reconciliation
    /// finishes (distinguishing full epoch-set verification from `clear_long_lived()`).
    epochs_reconcile_epoch: u64,
    /// Monotonic key-set counter binding downstream window caches (#4422). It advances with
    /// `reconcile_epoch` on every eviction, clear, rollback and generation change, and on a
    /// same-generation reconciliation only when that reconciliation loses a key: `retain` drops a
    /// cached epoch key, or an epoch in `prev_live_set` is missing from the new live set. A
    /// periodic reconciliation that proves nothing was retired leaves it unchanged, so verified
    /// window rows survive it. It also advances when the `state_lookup` pair is republished at
    /// the same generation with different bytes.
    keyset_epoch: u64,
    /// Live epoch set from the last full reconciliation, so a key deleted out of band that was
    /// loaded but never cached still advances `keyset_epoch` at the next reconciliation. `None`
    /// until the first reconciliation, which then advances `keyset_epoch` unconditionally.
    prev_live_set: Option<HashSet<(String, String, u64)>>,
    /// `(generation, digest)` of the last published `state_lookup` pair, kept after the pair
    /// itself is cleared so a same-generation republish with different bytes advances
    /// `keyset_epoch`. A one-way SHA-256 digest, never key material.
    state_lookup_pair_digest: Option<(u64, [u8; 32])>,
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
    /// Dedicated `(generation, (state_lookup, state_lookup_prev))` pair published ONLY after a
    /// bracketed `gen_before == gen_after` load succeeds, so no concurrent rotation can ever
    /// assemble a cross-generation pair.
    state_lookup_pair: Option<(u64, Box<StateLookupPair>)>,
    caching_enabled: bool,
}

/// Cached `(state_lookup, optional state_lookup_prev)` pair verified at one keyring generation.
pub type StateLookupPair = (
    Zeroizing<[u8; KEY_BYTES]>,
    Option<Zeroizing<[u8; KEY_BYTES]>>,
);

/// In-memory cache holding boxed, zeroizing unwrapped [`EpochKey`]s and long-lived keys.
pub struct KeyringCache {
    reload_interval: Duration,
    state: RwLock<CacheState>,
    refresh_flight: Mutex<RefreshFlight>,
}

#[derive(Default)]
struct RefreshFlight {
    running: bool,
    next_waiters: Vec<SyncSender<RefreshTurn>>,
}

enum RefreshTurn {
    Done(Result<u64, StoreError>),
    Lead(Vec<SyncSender<RefreshTurn>>),
}

struct RefreshFlightGuard<'a> {
    flight: &'a Mutex<RefreshFlight>,
    followers: Vec<SyncSender<RefreshTurn>>,
    finished: bool,
}

fn handoff_or_finish_refresh(flight_lock: &Mutex<RefreshFlight>) {
    loop {
        let next = {
            let mut guard = flight_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let next = std::mem::take(&mut guard.next_waiters);
            if next.is_empty() {
                guard.running = false;
                return;
            }
            next
        };
        for i in 0..next.len() {
            if next[i]
                .send(RefreshTurn::Lead(next[i + 1..].to_vec()))
                .is_ok()
            {
                return;
            }
        }
        // Every queued waiter already dropped its receiver; re-check in case new waiters arrived.
    }
}

impl Drop for RefreshFlightGuard<'_> {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        for tx in self.followers.drain(..) {
            let _ = tx.send(RefreshTurn::Done(Err(StoreError::Busy)));
        }
        handoff_or_finish_refresh(self.flight);
    }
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
                epochs_reconcile_epoch: 0,
                keyset_epoch: 0,
                prev_live_set: None,
                state_lookup_pair_digest: None,
                last_checked: None,
                verified_at: None,
                epochs: HashMap::new(),
                long_lived: HashMap::new(),
                absent_long_lived: HashSet::new(),
                state_lookup_pair: None,
                caching_enabled,
            }),
            refresh_flight: Mutex::new(RefreshFlight::default()),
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
        guard.keyset_epoch = guard.keyset_epoch.wrapping_add(1);
        guard.epochs.clear();
        guard.long_lived.clear();
        guard.absent_long_lived.clear();
        guard.state_lookup_pair = None;
        guard.state_lookup_pair_digest = None;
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
        if guard.epochs.is_empty()
            && guard.long_lived.is_empty()
            && guard.state_lookup_pair.is_none()
            && guard.state_lookup_pair_digest.is_none()
        {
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
    /// Uses 2-phase linearizable single-flight coalescing: callers arriving after an in-flight
    /// generation query started wait for the next round (whose query starts strictly after they
    /// arrived), and each leader executes at most one round before handing off so no caller ever
    /// starves or observes a stale generation.
    ///
    /// # Errors
    /// [`StoreError`] from `backend`.
    pub fn force_refresh(&self, backend: &dyn KeyringBackend) -> Result<u64, StoreError> {
        // Enforce the synchronous-store guard BEFORE joining any in-flight refresh so an
        // unguarded async caller never stalls a Tokio worker or receives another caller's result.
        umbel_store::blocking::check()?;
        // Deadline-bearing callers (e.g. `#4133` move-authority fences) MUST NOT block behind an
        // ordinary un-deadlined single-flight refresh; enforce their deadline immediately and run
        // the deadline-aware backend lookup directly.
        if let Some(deadline) = super::pg_state_authority::current_keyring_deadline() {
            if Instant::now() >= deadline {
                return Err(StoreError::Busy);
            }
            return self.force_refresh_once(backend);
        }
        let caching_enabled = self
            .state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .caching_enabled;
        if !caching_enabled {
            return self.force_refresh_once(backend);
        }

        let initial_followers = {
            let mut flight = self
                .refresh_flight
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !flight.running {
                flight.running = true;
                Some(Vec::new())
            } else {
                let (tx, rx) = mpsc::sync_channel(1);
                flight.next_waiters.push(tx);
                drop(flight);
                match rx.recv() {
                    Ok(RefreshTurn::Done(res)) => return res,
                    Ok(RefreshTurn::Lead(followers)) => Some(followers),
                    Err(_) => return Err(StoreError::Busy),
                }
            }
        };

        let mut guard = RefreshFlightGuard {
            flight: &self.refresh_flight,
            followers: initial_followers.unwrap_or_default(),
            finished: false,
        };
        let res = self.force_refresh_once(backend);
        for tx in guard.followers.drain(..) {
            let _ = tx.send(RefreshTurn::Done(res.clone()));
        }
        guard.finished = true;
        handoff_or_finish_refresh(&self.refresh_flight);
        res
    }

    fn confirm_generation_rollback(
        &self,
        backend: &dyn KeyringBackend,
        observed_higher: u64,
    ) -> Result<u64, StoreError> {
        let confirmed = backend.generation()?;
        if confirmed < observed_higher {
            let mut guard = self
                .state
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
            guard.keyset_epoch = guard.keyset_epoch.wrapping_add(1);
            guard.epochs.clear();
            guard.long_lived.clear();
            guard.absent_long_lived.clear();
            guard.state_lookup_pair = None;
            guard.state_lookup_pair_digest = None;
            guard.last_checked = None;
            guard.verified_at = None;
            return Err(StoreError::Corrupt(format!(
                "keyring generation regressed from {observed_higher} to {confirmed}"
            )));
        }
        Ok(confirmed)
    }

    fn force_refresh_once(&self, backend: &dyn KeyringBackend) -> Result<u64, StoreError> {
        for _ in 0..3 {
            let db_gen = backend.generation()?;
            let (
                cached_gen,
                reconcile_before,
                epochs_reconcile_before,
                needs_reconcile,
                caching_enabled,
            ) = {
                let guard = self
                    .state
                    .read()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let verified_expired = guard
                    .verified_at
                    .is_none_or(|verified| verified.elapsed() >= self.reload_interval);
                (
                    guard.generation,
                    guard.reconcile_epoch,
                    guard.epochs_reconcile_epoch,
                    guard.last_checked.is_none() || verified_expired,
                    guard.caching_enabled,
                )
            };
            if db_gen < cached_gen {
                let _ = self.confirm_generation_rollback(backend, cached_gen)?;
                continue;
            }
            if !caching_enabled {
                let mut guard = self
                    .state
                    .write()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
                guard.keyset_epoch = guard.keyset_epoch.wrapping_add(1);
                guard.epochs.clear();
                guard.long_lived.clear();
                guard.absent_long_lived.clear();
                guard.state_lookup_pair = None;
                guard.state_lookup_pair_digest = None;
                guard.generation = guard.generation.max(db_gen);
                guard.last_checked = None;
                guard.verified_at = None;
                return Ok(guard.generation);
            }
            if db_gen == cached_gen && cached_gen != 0 && !needs_reconcile {
                let higher = {
                    let mut guard = self
                        .state
                        .write()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if !guard.caching_enabled {
                        return Ok(db_gen);
                    }
                    if db_gen < guard.generation {
                        Some(guard.generation)
                    } else if guard.generation == db_gen
                        && guard.reconcile_epoch == reconcile_before
                    {
                        guard.last_checked = Some(Instant::now());
                        return Ok(guard.generation);
                    } else if guard.generation == db_gen
                        && guard.epochs_reconcile_epoch != epochs_reconcile_before
                        && guard.last_checked.is_some()
                        && guard
                            .verified_at
                            .is_some_and(|v| v.elapsed() < self.reload_interval)
                    {
                        return Ok(guard.generation);
                    } else {
                        None
                    }
                };
                if let Some(higher_gen) = higher {
                    let confirmed = self.confirm_generation_rollback(backend, higher_gen)?;
                    return Ok(confirmed);
                }
                continue;
            }

            let live_set = backend.list_all_live_epoch_keys()?;
            let now = Instant::now();
            let higher = {
                let mut guard = self
                    .state
                    .write()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if !guard.caching_enabled {
                    return Ok(db_gen);
                }
                if db_gen < guard.generation {
                    Some(guard.generation)
                } else if db_gen == guard.generation && guard.reconcile_epoch != reconcile_before {
                    // Only accept a concurrent same-generation reconciliation if a newer full
                    // live-set reconciliation completed with current verification (never accept a
                    // `clear_long_lived()` bump that left expired epochs unverified).
                    let current = guard.last_checked.is_some()
                        && guard
                            .verified_at
                            .is_some_and(|v| v.elapsed() < self.reload_interval);
                    if current && guard.epochs_reconcile_epoch != epochs_reconcile_before {
                        return Ok(guard.generation);
                    }
                    None
                } else {
                    guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
                    guard.epochs_reconcile_epoch = guard.epochs_reconcile_epoch.wrapping_add(1);
                    let cached_before = guard.epochs.len();
                    guard.epochs.retain(|key, _| live_set.contains(key));
                    // Advance the key-set stamp unless this reconciliation proves no key the
                    // window caches could have verified under was retired (#4422): same
                    // generation, no cached epoch key dropped, and no epoch from the previous
                    // live set missing (covers a key loaded but never cached).
                    let lost_key = guard.generation != db_gen
                        || guard.epochs.len() != cached_before
                        || guard
                            .prev_live_set
                            .as_ref()
                            .is_none_or(|prev| prev.iter().any(|key| !live_set.contains(key)));
                    if lost_key {
                        guard.keyset_epoch = guard.keyset_epoch.wrapping_add(1);
                    }
                    guard.prev_live_set = Some(live_set);
                    // Clear long-lived positive and negative caches so any rotated/created/retired/
                    // deleted long-lived key reloads and verifies cleanly on next access.
                    guard.long_lived.clear();
                    guard.absent_long_lived.clear();
                    guard.state_lookup_pair = None;
                    guard.generation = db_gen;
                    guard.last_checked = Some(now);
                    guard.verified_at = Some(now);
                    return Ok(db_gen);
                }
            };
            if let Some(higher_gen) = higher {
                let confirmed = self.confirm_generation_rollback(backend, higher_gen)?;
                return Ok(confirmed);
            }
        }
        Err(StoreError::Busy)
    }

    /// Clear cached long-lived positive and negative entries without dropping epoch keys.
    pub fn clear_long_lived(&self) {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
        guard.keyset_epoch = guard.keyset_epoch.wrapping_add(1);
        guard.long_lived.clear();
        guard.absent_long_lived.clear();
        guard.state_lookup_pair = None;
        guard.state_lookup_pair_digest = None;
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
                || !guard.absent_long_lived.is_empty()
                || guard.state_lookup_pair.is_some()
                || guard.state_lookup_pair_digest.is_some())
        {
            guard.reconcile_epoch = guard.reconcile_epoch.wrapping_add(1);
            guard.keyset_epoch = guard.keyset_epoch.wrapping_add(1);
            guard.epochs.clear();
            guard.long_lived.clear();
            guard.absent_long_lived.clear();
            guard.state_lookup_pair = None;
            guard.state_lookup_pair_digest = None;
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
        guard.keyset_epoch = guard.keyset_epoch.wrapping_add(1);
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

    /// Return the dedicated `(state_lookup, state_lookup_prev)` pair and its atomic window-cache
    /// stamp `(generation, keyset_epoch)` if it was previously published after a bracketed
    /// `gen_before == gen_after == expected_gen` verification.
    #[must_use]
    pub fn load_state_lookup_pair_cached(
        &self,
        expected_gen: u64,
    ) -> Option<((u64, u64), StateLookupPair)> {
        let guard = self
            .state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.caching_enabled
            || expected_gen == 0
            || guard.generation != expected_gen
            || guard.last_checked.is_none()
            || guard.verified_at.is_none()
        {
            return None;
        }
        let (pair_gen, pair) = guard.state_lookup_pair.as_ref()?;
        if *pair_gen != expected_gen {
            return None;
        }
        Some(((guard.generation, guard.keyset_epoch), (**pair).clone()))
    }

    /// The window-cache stamp `(generation, keyset_epoch)` while a verified `state_lookup` pair
    /// is still published for `expected_gen`, or `None` once a reconciliation, clear or
    /// generation change has withdrawn it. A caller that loaded the pair earlier compares this
    /// with the stamp it got then, so a reconciliation that ran in between (and could have found
    /// the pair's keys gone) makes it reload the pair even when no epoch key was retired.
    #[must_use]
    pub fn published_state_lookup_pair_stamp(&self, expected_gen: u64) -> Option<(u64, u64)> {
        let guard = self
            .state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.caching_enabled
            || expected_gen == 0
            || guard.generation != expected_gen
            || guard.last_checked.is_none()
            || guard.verified_at.is_none()
        {
            return None;
        }
        match guard.state_lookup_pair.as_ref() {
            Some((pair_gen, _)) if *pair_gen == expected_gen => {
                Some((guard.generation, guard.keyset_epoch))
            }
            _ => None,
        }
    }

    /// Current local reconciliation/invalidation counter (used to reject delayed publications
    /// that span a same-generation cache invalidation).
    #[must_use]
    pub fn reconcile_epoch(&self) -> u64 {
        self.state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .reconcile_epoch
    }

    /// Publish a verified `(state_lookup, state_lookup_prev)` pair for `verified_gen`, ONLY if
    /// the cache is still at `(verified_gen, expected_reconcile_epoch)` with valid verification
    /// timestamps. Returns `Some((generation, keyset_epoch))` captured atomically under the write
    /// lock (`(0, 0)` when caching is disabled), or `None` if a concurrent invalidation or
    /// reconciliation occurred so the caller retries instead of returning stale material.
    ///
    /// A pair republished at the same generation with bytes differing from the last published
    /// pair advances `keyset_epoch` first, so window caches bound to the old pair are swept.
    pub fn store_state_lookup_pair(
        &self,
        verified_gen: u64,
        expected_reconcile_epoch: u64,
        cur: &Zeroizing<[u8; KEY_BYTES]>,
        prev: Option<&Zeroizing<[u8; KEY_BYTES]>>,
    ) -> Option<(u64, u64)> {
        let mut guard = self
            .state
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.caching_enabled {
            return Some((0, 0));
        }
        if verified_gen != 0
            && guard.generation == verified_gen
            && guard.reconcile_epoch == expected_reconcile_epoch
            && guard.last_checked.is_some()
            && guard.verified_at.is_some()
        {
            let digest = state_lookup_pair_digest(cur, prev);
            if guard
                .state_lookup_pair_digest
                .is_some_and(|(pair_gen, old)| pair_gen == verified_gen && old != digest)
            {
                guard.keyset_epoch = guard.keyset_epoch.wrapping_add(1);
            }
            guard.state_lookup_pair_digest = Some((verified_gen, digest));
            guard.state_lookup_pair = Some((verified_gen, Box::new((cur.clone(), prev.cloned()))));
            return Some((guard.generation, guard.keyset_epoch));
        }
        None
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

    /// Return the key-set stamp `(generation, keyset_epoch)` when caching is enabled and
    /// positively verified, or `(0, 0)` otherwise. Unlike `reconcile_epoch`, it survives a
    /// periodic reconciliation that retires no key (#4422). The window caches receive it with
    /// the `state_lookup` pair (`load_state_lookup_pair_cached`, `store_state_lookup_pair`), and
    /// `bytes_admit` brackets its snapshot with [`Self::published_state_lookup_pair_stamp`].
    #[must_use]
    pub fn cache_stamp(&self) -> (u64, u64) {
        let guard = self
            .state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.caching_enabled
            || guard.generation == 0
            || guard.last_checked.is_none()
            || guard.verified_at.is_none()
        {
            return (0, 0);
        }
        (guard.generation, guard.keyset_epoch)
    }

    /// Current key-set counter binding downstream window caches (see [`Self::cache_stamp`]).
    #[must_use]
    pub fn keyset_epoch(&self) -> u64 {
        self.state
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .keyset_epoch
    }

    #[cfg(test)]
    fn refresh_waiter_count(&self) -> usize {
        self.refresh_flight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .next_waiters
            .len()
    }

    #[cfg(test)]
    fn is_refresh_running(&self) -> bool {
        self.refresh_flight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .running
    }
}

/// Domain-separated SHA-256 of a `(state_lookup, state_lookup_prev)` pair, compared across
/// republications at one generation (never stored alongside or instead of key material).
fn state_lookup_pair_digest(
    cur: &Zeroizing<[u8; KEY_BYTES]>,
    prev: Option<&Zeroizing<[u8; KEY_BYTES]>>,
) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"umbel/keyring-cache/state-lookup-pair/v1");
    hasher.update(&cur[..]);
    match prev {
        Some(p) => {
            hasher.update([1u8]);
            hasher.update(&p[..]);
        }
        None => hasher.update([0u8]),
    }
    hasher.finalize().into()
}

impl super::Keyring {
    /// `(generation, keyset_epoch)` while the verified `state_lookup` pair is still published for
    /// `generation`, else `(0, 0)` (see [`KeyringCache::published_state_lookup_pair_stamp`]).
    #[must_use]
    pub(crate) fn published_state_lookup_pair_stamp(&self, generation: u64) -> (u64, u64) {
        self.cache
            .published_state_lookup_pair_stamp(generation)
            .unwrap_or((0, 0))
    }

    /// Load long-lived key `name` directly from the durable backend without consulting the
    /// 30-second in-memory cache so out-of-band deletion or replacement takes effect immediately
    /// even when the keyring generation counter did not advance.
    ///
    /// # Errors
    /// [`StoreError::NotFound`] if the key is absent, or [`StoreError`] from the backend.
    pub fn load_long_lived_key_live(
        &self,
        name: &str,
    ) -> Result<Zeroizing<[u8; KEY_BYTES]>, StoreError> {
        self.backend
            .load_long_lived(name)?
            .ok_or(StoreError::NotFound)
    }

    /// Load `(state_lookup, state_lookup_prev)` from a single consistent keyring generation after
    /// forcing a generation check against the backend, also returning the verified keyring
    /// generation and window-cache stamp `(generation, keyset_epoch)` so downstream window caches
    /// invalidate automatically on any generation change, epoch-key eviction or reconciliation
    /// that retires a key, but survive a periodic reconciliation that retires none (#4422).
    ///
    /// # Errors
    /// [`StoreError::Busy`] if the keyring generation kept advancing across retries, or
    /// [`StoreError`] from the backend.
    #[allow(clippy::type_complexity)]
    pub(crate) fn load_state_lookup_pair_fresh_with_stamp(
        &self,
    ) -> Result<
        (
            u64,
            (u64, u64),
            Zeroizing<[u8; KEY_BYTES]>,
            Option<Zeroizing<[u8; KEY_BYTES]>>,
        ),
        StoreError,
    > {
        for _ in 0..3 {
            let gen_before = self.cache.force_refresh(self.backend.as_ref())?;
            if let Some((stamp, (cur, prev))) = self.cache.load_state_lookup_pair_cached(gen_before)
            {
                self.notify_reaper();
                return Ok((gen_before, stamp, cur, prev));
            }
            let reconcile_before = self.cache.reconcile_epoch();
            let cur = match self
                .cache
                .load_long_lived(self.backend.as_ref(), super::STATE_LOOKUP_KEY)
            {
                Ok(k) => k,
                Err(StoreError::NotFound) => {
                    return Err(StoreError::Corrupt(
                        "missing `state_lookup` key in keyring; the keyring database may be incomplete or rolled back"
                            .to_owned(),
                    ));
                }
                Err(err) => return Err(err),
            };
            let prev = match self
                .cache
                .load_long_lived(self.backend.as_ref(), super::STATE_LOOKUP_PREV_KEY)
            {
                Ok(k) => Some(k),
                Err(StoreError::NotFound) => None,
                Err(err) => return Err(err),
            };
            let gen_after = self.cache.force_refresh(self.backend.as_ref())?;
            if gen_before == gen_after
                && let Some(stamp) = self.cache.store_state_lookup_pair(
                    gen_after,
                    reconcile_before,
                    &cur,
                    prev.as_ref(),
                )
            {
                self.notify_reaper();
                return Ok((gen_after, stamp, cur, prev));
            }
        }
        Err(StoreError::Busy)
    }
}

#[cfg(test)]
#[path = "cache_tests.rs"]
pub(crate) mod tests;
