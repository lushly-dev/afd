use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::time::Duration;

use umbel_store::StoreError;
use zeroize::Zeroizing;

use super::KeyringCache;
use crate::keyring::{
    EpochEntryMeta, KeyringBackend, KeyringKind, PeriodAllocation, RootKeyInfo, STATE_LOOKUP_KEY,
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
    gen_pause: Option<(Arc<Barrier>, Arc<Barrier>)>,
    gen_calls: AtomicUsize,
    panic_on_gen_call: Option<usize>,
    live_pause: Option<(Arc<Barrier>, Arc<Barrier>)>,
    live_calls: AtomicUsize,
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
            gen_pause: None,
            gen_calls: AtomicUsize::new(0),
            panic_on_gen_call: None,
            live_pause: None,
            live_calls: AtomicUsize::new(0),
        }
    }

    fn with_gen_pause(mut self, enter: Arc<Barrier>, release: Arc<Barrier>) -> Self {
        self.gen_pause = Some((enter, release));
        self
    }

    fn with_panic_on_gen_call(mut self, call_idx: usize) -> Self {
        self.panic_on_gen_call = Some(call_idx);
        self
    }

    fn with_live_pause(mut self, enter: Arc<Barrier>, release: Arc<Barrier>) -> Self {
        self.live_pause = Some((enter, release));
        self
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
        let call = self.gen_calls.fetch_add(1, Ordering::AcqRel);
        if self.panic_on_gen_call == Some(call) {
            panic!("simulated generation() leader panic");
        }
        if call == 0
            && let Some((enter, release)) = &self.gen_pause
        {
            enter.wait();
            release.wait();
        }
        if let Some(dl) = crate::keyring::pg_state_authority::current_keyring_deadline()
            && std::time::Instant::now() >= dl
        {
            return Err(StoreError::Busy);
        }
        Ok(self.generation.load(Ordering::Acquire))
    }

    fn root_key_info(&self) -> Result<RootKeyInfo, StoreError> {
        Err(StoreError::invalid("unused in cache unit test"))
    }

    fn ensure_epoch_key(&self, _: &str, _: &str, _: u64, _: u64) -> Result<EpochKey, StoreError> {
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
        let call = self.live_calls.fetch_add(1, Ordering::AcqRel);
        if call == 0
            && let Some((enter, release)) = &self.live_pause
        {
            enter.wait();
            release.wait();
        }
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

    fn get_or_create_extended_long_lived(&self, _: &str) -> Result<Zeroizing<Vec<u8>>, StoreError> {
        Err(StoreError::invalid("unused in cache unit test"))
    }

    fn load_extended_long_lived(&self, _: &str) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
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

#[test]
fn state_lookup_pair_cache_rejects_unverified_individual_entries_and_clears_on_reconcile() {
    let old_key = [0x11; KEY_BYTES];
    let new_key = [0x22; KEY_BYTES];
    let backend = Arc::new(BarrierKeyringBackend::new(
        1,
        [(STATE_LOOKUP_KEY, old_key)],
        None,
        0,
    ));
    let cache = KeyringCache::new(Duration::from_secs(30));
    let g1 = cache.force_refresh(backend.as_ref()).expect("seed gen 1");
    assert_eq!(g1, 1);

    // Simulate a concurrent rotation in the backend while `cache` is still at gen 1:
    // individual `long_lived` reads can observe `old_key` as `state_lookup` and then `old_key`
    // as `state_lookup_prev`, producing `(old, old)` inside `long_lived`.
    let cur = cache
        .load_long_lived(backend.as_ref(), STATE_LOOKUP_KEY)
        .expect("load cur");
    assert_eq!(*cur, old_key);
    backend.set_key(STATE_LOOKUP_KEY, new_key);
    backend.set_key(STATE_LOOKUP_PREV_KEY, old_key);
    backend.bump_generation();
    let prev = cache
        .load_long_lived(backend.as_ref(), STATE_LOOKUP_PREV_KEY)
        .expect("load prev");
    assert_eq!(*prev, old_key);

    // The dedicated pair cache MUST still be empty (never returning `(old, old)` from
    // `long_lived`), and attempting to publish for gen 1 after refreshing to gen 2 MUST be
    // rejected.
    assert!(cache.load_state_lookup_pair_cached(g1).is_none());
    let g2 = cache
        .force_refresh(backend.as_ref())
        .expect("refresh gen 2");
    assert_eq!(g2, 2);
    let epoch_g2 = cache.reconcile_epoch();
    assert!(
        cache
            .store_state_lookup_pair(g1, epoch_g2, &cur, Some(&prev))
            .is_none()
    );
    assert!(cache.load_state_lookup_pair_cached(g1).is_none());
    assert!(cache.load_state_lookup_pair_cached(g2).is_none());

    // Publishing a verified gen-2 pair requires matching `reconcile_epoch`; a same-generation
    // `clear_long_lived()` invalidation MUST reject a delayed publication captured before it.
    let cur2 = cache
        .load_long_lived(backend.as_ref(), STATE_LOOKUP_KEY)
        .expect("load gen-2 cur");
    let prev2 = cache
        .load_long_lived(backend.as_ref(), STATE_LOOKUP_PREV_KEY)
        .expect("load gen-2 prev");
    assert_eq!(*cur2, new_key);
    assert_eq!(*prev2, old_key);
    cache.clear_long_lived();
    assert!(
        cache
            .store_state_lookup_pair(g2, epoch_g2, &cur2, Some(&prev2))
            .is_none(),
        "delayed reader spanning same-generation invalidation must not republish old pair"
    );
    assert!(cache.load_state_lookup_pair_cached(g2).is_none());
    let epoch_after_clear = cache.reconcile_epoch();
    let published_stamp = cache
        .store_state_lookup_pair(g2, epoch_after_clear, &cur2, Some(&prev2))
        .expect("publish verified gen-2 pair");
    assert_eq!(published_stamp, (g2, epoch_after_clear));
    let (cached_stamp, (cached_cur, cached_prev)) = cache
        .load_state_lookup_pair_cached(g2)
        .expect("verified pair cached at gen 2");
    assert_eq!(cached_stamp, published_stamp);
    assert_eq!(*cached_cur, new_key);
    assert_eq!(cached_prev.as_deref(), Some(&old_key));
    cache.clear_long_lived();
    assert!(cache.load_state_lookup_pair_cached(g2).is_none());
}

#[test]
fn force_refresh_with_keyring_deadline_and_async_guard_do_not_block_behind_ordinary() {
    let enter = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let backend = Arc::new(
        BarrierKeyringBackend::new(2, [], None, 0)
            .with_gen_pause(Arc::clone(&enter), Arc::clone(&release)),
    );
    let cache = Arc::new(KeyringCache::new(Duration::from_secs(30)));

    let b1 = Arc::clone(&backend);
    let c1 = Arc::clone(&cache);
    let ordinary = std::thread::spawn(move || c1.force_refresh(b1.as_ref()));
    enter.wait();

    // Run BOTH deadline caller and unguarded current-thread Tokio task on worker threads with
    // bounded timeouts, releasing the ordinary leader BEFORE asserting or joining so no regression
    // can ever deadlock the test.
    let (dl_tx, dl_rx) = std::sync::mpsc::sync_channel(1);
    let c_dl = Arc::clone(&cache);
    let b_dl = Arc::clone(&backend);
    let dl_thread = std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let res = crate::keyring::pg_state_authority::with_keyring_deadline(
            Some(started + Duration::from_secs(2)),
            || c_dl.force_refresh(b_dl.as_ref()),
        );
        let _ = dl_tx.send(res);
    });
    let dl_res = dl_rx.recv_timeout(Duration::from_millis(500));

    let (async_tx, async_rx) = std::sync::mpsc::sync_channel(1);
    let c_async = Arc::clone(&cache);
    let b_async = Arc::clone(&backend);
    let async_thread = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("current_thread runtime");
        let res = rt.block_on(async { c_async.force_refresh(b_async.as_ref()) });
        let _ = async_tx.send(res);
    });
    let async_res = async_rx.recv_timeout(Duration::from_millis(500));

    let expired_res = crate::keyring::pg_state_authority::with_keyring_deadline(
        Some(std::time::Instant::now() - Duration::from_millis(1)),
        || cache.force_refresh(backend.as_ref()),
    );

    release.wait();
    assert_eq!(ordinary.join().expect("ordinary").expect("ok"), 2);
    dl_thread.join().expect("dl_thread");
    async_thread.join().expect("async_thread");
    assert_eq!(
        dl_res
            .expect("deadline caller timed out behind ordinary refresh")
            .expect("deadline ok"),
        2
    );
    assert!(
        matches!(
            async_res.expect("unguarded async caller timed out behind ordinary refresh"),
            Err(StoreError::Invalid(_))
        ),
        "unguarded async caller must fail immediately"
    );
    assert!(
        matches!(expired_res, Err(StoreError::Busy)),
        "expired deadline must return Busy, got {expired_res:?}"
    );
}

#[test]
fn force_refresh_single_flight_round_boundary_unwind_and_generation_order() {
    // 1. Round boundary: caller 2 enqueues behind paused round 1 (gen 1); generation bumps to
    //    2 before round 1 finishes; caller 2 MUST observe gen 2 with `gen_calls == 2`.
    let enter1 = Arc::new(Barrier::new(2));
    let release1 = Arc::new(Barrier::new(2));
    let backend1 = Arc::new(
        BarrierKeyringBackend::new(1, [], None, 0)
            .with_gen_pause(Arc::clone(&enter1), Arc::clone(&release1)),
    );
    let cache1 = Arc::new(KeyringCache::new(Duration::from_secs(30)));
    let t1 = {
        let (c, b) = (Arc::clone(&cache1), Arc::clone(&backend1));
        std::thread::spawn(move || c.force_refresh(b.as_ref()))
    };
    enter1.wait();
    let (c2_tx, c2_rx) = std::sync::mpsc::sync_channel(1);
    let t2 = {
        let (c, b) = (Arc::clone(&cache1), Arc::clone(&backend1));
        std::thread::spawn(move || {
            let _ = c2_tx.send(c.force_refresh(b.as_ref()));
        })
    };
    let dl = std::time::Instant::now() + Duration::from_secs(5);
    while cache1.refresh_waiter_count() < 1 {
        assert!(std::time::Instant::now() < dl, "caller 2 did not enqueue");
        std::thread::yield_now();
    }
    assert_eq!(backend1.bump_generation(), 2);
    release1.wait();
    assert_eq!(t1.join().unwrap().unwrap(), 2);
    assert_eq!(
        c2_rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap(),
        2
    );
    t2.join().unwrap();
    assert_eq!(backend1.gen_calls.load(Ordering::Acquire), 2);
    assert!(!cache1.is_refresh_running());

    // 2. Leader unwind: round-2 leader panics inside `generation()` while caller 3 is its
    //    follower -> caller 3 gets `Err(StoreError::Busy)` and `running` resets to false.
    let enter2 = Arc::new(Barrier::new(2));
    let release2 = Arc::new(Barrier::new(2));
    let backend2 = Arc::new(
        BarrierKeyringBackend::new(1, [], None, 0)
            .with_gen_pause(Arc::clone(&enter2), Arc::clone(&release2))
            .with_panic_on_gen_call(1),
    );
    let cache2 = Arc::new(KeyringCache::new(Duration::from_secs(30)));
    let u1 = {
        let (c, b) = (Arc::clone(&cache2), Arc::clone(&backend2));
        std::thread::spawn(move || c.force_refresh(b.as_ref()))
    };
    enter2.wait();
    let u2 = {
        let (c, b) = (Arc::clone(&cache2), Arc::clone(&backend2));
        std::thread::spawn(move || {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = c.force_refresh(b.as_ref());
            }))
            .is_err()
        })
    };
    let dl2 = std::time::Instant::now() + Duration::from_secs(5);
    while cache2.refresh_waiter_count() < 1 {
        assert!(std::time::Instant::now() < dl2);
        std::thread::yield_now();
    }
    let (u3_tx, u3_rx) = std::sync::mpsc::sync_channel(1);
    let u3 = {
        let (c, b) = (Arc::clone(&cache2), Arc::clone(&backend2));
        std::thread::spawn(move || {
            let _ = u3_tx.send(c.force_refresh(b.as_ref()));
        })
    };
    while cache2.refresh_waiter_count() < 2 {
        assert!(std::time::Instant::now() < dl2);
        std::thread::yield_now();
    }
    release2.wait();
    assert_eq!(u1.join().unwrap().unwrap(), 1);
    assert!(u2.join().unwrap(), "round-2 leader must panic");
    assert!(matches!(
        u3_rx.recv_timeout(Duration::from_secs(5)).unwrap(),
        Err(StoreError::Busy)
    ));
    u3.join().unwrap();
    assert!(!cache2.is_refresh_running());

    // 3. Generation publication order (both completion orders between ordinary and deadline
    //    bypass): an older refresh paused inside `list_all_live_epoch_keys` at G=1 MUST NOT
    //    overwrite a concurrent refresh that already published G=2.
    for first_is_deadline in [false, true] {
        let enter = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let backend = Arc::new(
            BarrierKeyringBackend::new(1, [], None, 0)
                .with_live_pause(Arc::clone(&enter), Arc::clone(&release)),
        );
        let cache = Arc::new(KeyringCache::new(Duration::from_secs(30)));
        let first = {
            let (c, b) = (Arc::clone(&cache), Arc::clone(&backend));
            std::thread::spawn(move || {
                if first_is_deadline {
                    crate::keyring::pg_state_authority::with_keyring_deadline(
                        Some(std::time::Instant::now() + Duration::from_secs(5)),
                        || c.force_refresh(b.as_ref()),
                    )
                } else {
                    c.force_refresh(b.as_ref())
                }
            })
        };
        enter.wait();
        assert_eq!(backend.bump_generation(), 2);
        let (sec_tx, sec_rx) = std::sync::mpsc::sync_channel(1);
        let second = {
            let (c, b) = (Arc::clone(&cache), Arc::clone(&backend));
            std::thread::spawn(move || {
                let res = if first_is_deadline {
                    c.force_refresh(b.as_ref())
                } else {
                    crate::keyring::pg_state_authority::with_keyring_deadline(
                        Some(std::time::Instant::now() + Duration::from_secs(5)),
                        || c.force_refresh(b.as_ref()),
                    )
                };
                let _ = sec_tx.send(res);
            })
        };
        let second_res = sec_rx.recv_timeout(Duration::from_millis(500));
        release.wait();
        assert_eq!(
            second_res
                .expect("second refresh timed out behind paused first refresh")
                .expect("newer refresh publishes G=2"),
            2
        );
        second.join().unwrap();
        assert_eq!(first.join().unwrap().unwrap(), 2);
        assert_eq!(
            cache.maybe_refresh(backend.as_ref()).unwrap(),
            2,
            "older refresh (first_is_deadline={first_is_deadline}) must not regress cache to G=1"
        );
    }
}

#[test]
fn expired_refresh_retries_past_clear_long_lived_and_fails_closed_on_durable_rollback() {
    // 1. `clear_long_lived()` firing during an EXPIRED same-generation live-set read MUST NOT
    //    cause `force_refresh` to discard the live set and keep serving an epoch key that is
    //    absent from the durable live set.
    let enter = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let backend = Arc::new(
        BarrierKeyringBackend::new(1, [], None, 0)
            .with_live_pause(Arc::clone(&enter), Arc::clone(&release)),
    );
    let cache = Arc::new(KeyringCache::new(Duration::from_millis(20)));
    // Seed gen 1 and insert an epoch key directly into the cache, then let `reload_interval` expire.
    cache.insert_epoch("pg", "us_test", 1, EpochKey::from_bytes([0x77; 32]), 0);
    {
        let mut guard = cache.state.write().unwrap();
        guard.generation = 1;
        guard.last_checked = Some(std::time::Instant::now() - Duration::from_secs(1));
        guard.verified_at = Some(std::time::Instant::now() - Duration::from_secs(1));
        guard.epochs.insert(
            ("pg".to_owned(), "us_test".to_owned(), 1),
            Box::new(EpochKey::from_bytes([0x77; 32])),
        );
    }
    assert!(cache.has_cached_epoch("pg", "us_test", 1));

    let (ref_tx, ref_rx) = std::sync::mpsc::sync_channel(1);
    let t = {
        let (c, b) = (Arc::clone(&cache), Arc::clone(&backend));
        std::thread::spawn(move || {
            let _ = ref_tx.send(c.force_refresh(b.as_ref()));
        })
    };
    enter.wait();
    // Same-generation `clear_long_lived()` bumps `reconcile_epoch` while leaving `epochs` intact.
    cache.clear_long_lived();
    release.wait();
    assert_eq!(
        ref_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("refresh must finish")
            .expect("refresh must retry and reconcile"),
        1
    );
    t.join().unwrap();
    assert!(
        !cache.has_cached_epoch("pg", "us_test", 1),
        "expired refresh must retry after clear_long_lived and evict epoch absent from live set"
    );

    // 2. Durable generation rollback (2 -> 1) MUST evict cached keys and fail closed with
    //    `StoreError::Corrupt` rather than returning the stale higher cached generation.
    let rb_backend = Arc::new(BarrierKeyringBackend::new(
        2,
        [(STATE_LOOKUP_KEY, [0x44; KEY_BYTES])],
        None,
        0,
    ));
    let rb_cache = KeyringCache::new(Duration::from_secs(30));
    assert_eq!(rb_cache.force_refresh(rb_backend.as_ref()).unwrap(), 2);
    let _ = rb_cache
        .load_long_lived(rb_backend.as_ref(), STATE_LOOKUP_KEY)
        .unwrap();
    // Simulate durable keyring rollback from generation 2 back to 1.
    rb_backend.generation.store(1, Ordering::Release);
    let rb_err = rb_cache
        .force_refresh(rb_backend.as_ref())
        .expect_err("durable generation rollback must fail closed");
    assert!(
        matches!(rb_err, StoreError::Corrupt(_)),
        "expected Corrupt on durable generation rollback, got {rb_err:?}"
    );
    assert!(
        rb_cache.load_state_lookup_pair_cached(2).is_none(),
        "rollback must clear cached state_lookup_pair"
    );
}

#[test]
fn load_state_lookup_pair_fresh_retries_across_same_generation_invalidation() {
    let old_cur = [0x10u8; KEY_BYTES];
    let old_prev = [0x20u8; KEY_BYTES];
    let new_cur = [0x30u8; KEY_BYTES];
    let new_prev = [0x40u8; KEY_BYTES];
    let enter = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let backend = Arc::new(BarrierKeyringBackend::new(
        1,
        [
            (STATE_LOOKUP_KEY, old_cur),
            (STATE_LOOKUP_PREV_KEY, old_prev),
        ],
        Some((Arc::clone(&enter), Arc::clone(&release))),
        1,
    ));
    let keyring = Arc::new(crate::keyring::Keyring::new(
        Arc::clone(&backend) as Arc<dyn KeyringBackend>
    ));
    let kr_worker = Arc::clone(&keyring);
    let (done_tx, done_rx) = std::sync::mpsc::sync_channel(1);
    let worker = std::thread::spawn(move || {
        let _ = done_tx.send(kr_worker.load_state_lookup_pair_fresh_with_stamp());
    });

    // Pause right after `load_state_lookup_pair_fresh_with_stamp` reads `STATE_LOOKUP_KEY`, replace
    // both keys and invalidate via `clear_long_lived()` WITHOUT bumping generation, then resume.
    enter.wait();
    backend.set_key(STATE_LOOKUP_KEY, new_cur);
    backend.set_key(STATE_LOOKUP_PREV_KEY, new_prev);
    keyring.cache.clear_long_lived();
    release.wait();

    let (_, _, cur, prev) = done_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("pair load must finish")
        .expect("pair load must retry and succeed");
    worker.join().unwrap();
    assert_eq!(
        *cur, new_cur,
        "load_state_lookup_pair_fresh must retry and return replacement current key"
    );
    assert_eq!(
        prev.as_deref(),
        Some(&new_prev),
        "load_state_lookup_pair_fresh must return replacement previous key"
    );
}
