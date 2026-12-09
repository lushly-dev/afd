//! Unit tests for [`super::VerifiedWindowCache`]: delete generations, snapshots, the keyring
//! stamp sweep, purge folds and the cache's reverse indexes.

use super::*;

const STAMP_A: (u64, u64) = (1, 1);
const STAMP_B: (u64, u64) = (1, 2);

fn snap(xmax: u64, xip: &[u64]) -> PgSnapshot {
    PgSnapshot {
        xmax,
        xip: xip.to_vec(),
    }
}

fn dgen(pairs: &[(i16, i64)]) -> BucketDeleteGens {
    BucketDeleteGens(pairs.to_vec())
}

#[test]
fn cache_rejects_oversized_single_batch_instead_of_exceeding_cap() {
    let cache = VerifiedWindowCache::<u64>::default();
    let big: Vec<VerifiedRow<u64>> = (1..=(MAX_CACHED_ROWS + 10) as i64)
        .map(|id| {
            let sig = compute_row_sig(id, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]);
            VerifiedRow {
                id,
                write_xid: 10,
                sig,
                at_ms: 100,
                expires_ms: 200,
                payload: 10,
            }
        })
        .collect();
    cache.replace_key(b"huge", &big, snap(11, &[]), dgen(&[(1, 0)]), STAMP_A);
    assert!(
        cache.watermark(b"huge", STAMP_A).is_none(),
        "oversized key must not be cached"
    );
    let guard = cache.inner.lock().unwrap();
    assert_eq!(guard.total_rows, 0);
    assert!(guard.id_to_key.is_empty());
}

#[test]
fn replace_key_empty_drops_bucket_and_never_grows_map() {
    let cache = VerifiedWindowCache::<u64>::default();
    let row = VerifiedRow {
        id: 1,
        write_xid: 10,
        sig: compute_row_sig(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]),
        at_ms: 100,
        expires_ms: 200,
        payload: 10,
    };
    cache.replace_key(b"live", &[row], snap(11, &[]), dgen(&[(1, 0)]), STAMP_A);
    assert!(cache.watermark(b"live", STAMP_A).is_some());
    cache.replace_key(b"live", &[], snap(12, &[]), dgen(&[(1, 1)]), STAMP_A);
    assert!(cache.watermark(b"live", STAMP_A).is_none());
    for i in 0..1_000 {
        cache.replace_key(
            format!("empty-{i}").as_bytes(),
            &[],
            snap(12, &[]),
            dgen(&[(1, 0)]),
            STAMP_A,
        );
    }
    let guard = cache.inner.lock().unwrap();
    assert!(
        guard.buckets.is_empty(),
        "empty replace_key calls must not retain bucket map entries"
    );
    assert!(guard.id_to_key.is_empty());
    assert_eq!(guard.total_rows, 0);
}

#[test]
fn snapshot_dominates_own_xid_in_xip_and_per_bucket_delete_gens() {
    // `from_pg_parts` includes `own_xid` in `xip` whenever `own_xid < xmax`, preventing
    // uncommitted own writes from appearing visible before commit.
    let s_own = PgSnapshot::from_pg_parts("740", &[], Some("738")).expect("own xid snap");
    assert_eq!(s_own, snap(740, &[738]));
    assert!(!s_own.sees_xid(738));
    assert!(s_own.sees_xid(739));
    let s_none = PgSnapshot::from_pg_parts("740", &[], None).expect("no own xid snap");
    assert_eq!(s_none, snap(740, &[]));

    // Older snapshot at xmax=100, xip=[95].
    let s1 = snap(100, &[95]);
    // Newer snapshot with 95 still running and 100 started: dominates s1.
    let s2 = snap(102, &[95, 100]);
    assert!(s2.dominates(&s1));
    // Snapshot taken BEFORE 98 committed (98 is in xip, but 98 was committed in s1):
    // does NOT dominate s1.
    let s_older_xip = snap(100, &[95, 98]);
    assert!(!s_older_xip.dominates(&s1));
    // Smaller xmax never dominates.
    assert!(!snap(99, &[]).dominates(&s1));

    // Per-bucket delete_gens distinguish (1, 1)+(2, 0) from (1, 0)+(2, 1) (same sum,
    // different per-bucket counters).
    let g_ab = dgen(&[(1, 1), (2, 0)]);
    let g_ba = dgen(&[(1, 0), (2, 1)]);
    assert!(!g_ab.matches(&g_ba));

    // Local write with `my_xid > snap.xmax` (gap for in-progress tx 100) records `extra_xids`
    // so an older snapshot at xmax=101 (cannot see 101) is incompatible, while xmax=102 is.
    let mut wm = BucketWatermark {
        keyring_stamp: STAMP_A,
        delete_gens: dgen(&[(1, 0)]),
        snap: snap(100, &[]),
        extra_xids: Vec::new(),
    };
    wm.record_local_xid(101);
    assert_eq!(wm.snap.xmax, 100);
    assert_eq!(wm.extra_xids, vec![101]);
    assert!(!wm.is_compatible_with(&dgen(&[(1, 0)]), &snap(101, &[])));
    assert!(!wm.is_compatible_with(&dgen(&[(1, 0)]), &snap(102, &[101])));
    assert!(wm.is_compatible_with(&dgen(&[(1, 0)]), &snap(102, &[])));
    assert!(!wm.is_compatible_with(&dgen(&[(1, 1)]), &snap(102, &[])));

    // Local write with `my_xid == snap.xmax` advances `snap.xmax` by 1 without extra_xids.
    let mut wm_exact = BucketWatermark {
        keyring_stamp: STAMP_A,
        delete_gens: dgen(&[(1, 0)]),
        snap: snap(100, &[95]),
        extra_xids: Vec::new(),
    };
    wm_exact.record_local_xid(100);
    assert_eq!(wm_exact.snap, snap(101, &[95]));
    assert!(wm_exact.extra_xids.is_empty());
    assert!(!wm_exact.is_compatible_with(&dgen(&[(1, 0)]), &snap(100, &[95])));
    assert!(!wm_exact.is_compatible_with(&dgen(&[(1, 0)]), &snap(101, &[95, 100])));
    assert!(wm_exact.is_compatible_with(&dgen(&[(1, 0)]), &snap(101, &[95])));

    // `try_advance_exact` advances ONLY when EVERY overlapping bucket has
    // `cached == post_gen - 1` (atomic: rejects the whole advance on any gap or overshoot).
    let mut g = dgen(&[(1, 5), (2, 10)]);
    assert!(!g.try_advance_exact(&[(1, 6), (2, 12)], false));
    assert_eq!(g, dgen(&[(1, 5), (2, 10)]));
    assert!(g.try_advance_exact(&[(1, 6)], true));
    assert_eq!(g, dgen(&[(1, 6), (2, 10)]));
    assert!(!g.try_advance_exact(&[(1, 6)], false)); // already at 6: must NOT overshoot to 7
    assert_eq!(g, dgen(&[(1, 6), (2, 10)]));
}

#[test]
fn keyring_stamp_change_sweeps_stale_buckets_and_rejects_old_stamp() {
    let cache = VerifiedWindowCache::<u64>::default();
    let sig = compute_row_sig(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]);
    let row = VerifiedRow {
        id: 1,
        write_xid: 10,
        sig,
        at_ms: 100,
        expires_ms: 200,
        payload: 10,
    };
    cache.replace_key(
        b"k1",
        std::slice::from_ref(&row),
        snap(11, &[]),
        dgen(&[(1, 0)]),
        STAMP_A,
    );
    cache.replace_key(
        b"k2",
        std::slice::from_ref(&row),
        snap(11, &[]),
        dgen(&[(1, 0)]),
        STAMP_A,
    );
    let wm_a = cache.watermark(b"k1", STAMP_A).expect("warm under STAMP_A");
    assert!(matches!(
        cache.prepare_fast_path(b"k1", &wm_a, &dgen(&[(1, 0)]), &snap(11, &[]), &[]),
        FastPathRead::Ready(_)
    ));
    let (hits, miss) = cache.lookup_matching_xids(b"k1", &[(1, 10), (1, 0)], STAMP_A);
    assert_eq!(hits.len(), 1);
    // Legacy write_xid == 0 must never skip AEAD verification.
    assert_eq!(miss, vec![1]);

    // Advancing to STAMP_B sweeps every STAMP_A bucket immediately and refuses stale inserts.
    assert!(cache.watermark(b"k1", STAMP_B).is_none());
    let (hits_b, miss_b) = cache.lookup_matching_xids(b"k2", &[(1, 10)], STAMP_B);
    assert!(hits_b.is_empty());
    assert_eq!(miss_b, vec![1]);
    {
        let guard = cache.inner.lock().unwrap();
        assert!(
            guard.buckets.is_empty(),
            "stale-stamp buckets must be swept on stamp advance"
        );
        assert!(guard.id_to_key.is_empty());
        assert_eq!(guard.total_rows, 0);
    }
    let mut stale_writes = HashMap::new();
    stale_writes.insert(b"k1".to_vec(), vec![row]);
    let mut no_seeds = HashMap::new();
    let no_expected = HashMap::new();
    cache.apply_local_commit(
        &stale_writes,
        &no_expected,
        &mut no_seeds,
        &[],
        11,
        &[],
        &[],
        STAMP_A,
    );
    assert!(
        cache.watermark(b"k1", STAMP_A).is_none(),
        "stale stamp must not repopulate cache"
    );
    assert!(cache.watermark(b"k1", (0, 0)).is_none());
    let (hits_z, miss_z) = cache.lookup_matching_xids(b"k1", &[(1, 10)], (0, 0));
    assert!(hits_z.is_empty());
    assert_eq!(miss_z, vec![1]);
}

/// The cache's reverse indexes agree with its buckets: every row maps back to its key in
/// `id_to_key`, `bucket_to_keys` holds exactly the watermarked keys under their delete-gen
/// buckets, and `total_rows` counts the rows held.
fn assert_index_invariants<T: Copy>(cache: &VerifiedWindowCache<T>) {
    let guard = cache.inner.lock().unwrap();
    let mut rows = 0;
    let mut indexed = HashMap::<i16, HashSet<Vec<u8>>>::new();
    for (key, bucket) in &guard.buckets {
        rows += bucket.rows.len();
        for id in bucket.rows.keys() {
            assert_eq!(
                guard.id_to_key.get(id),
                Some(key),
                "row {id} maps to its key"
            );
        }
        if let Some(wm) = bucket.watermark.as_ref() {
            for &(b, _) in &wm.delete_gens.0 {
                indexed.entry(b).or_default().insert(key.clone());
            }
        }
    }
    assert_eq!(
        guard.id_to_key.len(),
        rows,
        "no id maps to a row that is gone"
    );
    assert_eq!(guard.total_rows, rows);
    assert_eq!(
        guard.bucket_to_keys, indexed,
        "only watermarked keys are indexed"
    );
}

#[test]
fn partial_purge_fold_and_batched_reconcile_preserve_survivor_xid_reuse() {
    let cache = VerifiedWindowCache::<u64>::default();
    let r1 = VerifiedRow {
        id: 1,
        write_xid: 10,
        sig: compute_row_sig(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]),
        at_ms: 100,
        expires_ms: 200,
        payload: 10,
    };
    let r2 = VerifiedRow {
        id: 2,
        write_xid: 11,
        sig: compute_row_sig(2, &[1; 32], 1, 105, 205, &[4; 16], &[5; 16]),
        at_ms: 105,
        expires_ms: 205,
        payload: 20,
    };
    let r3 = VerifiedRow {
        id: 3,
        write_xid: 12,
        sig: compute_row_sig(3, &[1; 32], 1, 110, 210, &[6; 16], &[7; 16]),
        at_ms: 110,
        expires_ms: 210,
        payload: 30,
    };
    cache.replace_key(
        b"busy",
        &[r1, r2.clone()],
        snap(13, &[12]),
        dgen(&[(1, 0)]),
        STAMP_A,
    );
    // Atomic commit: insert r3 (xid 12), purge r1, advance bucket 1 from 0 -> 1.
    let mut writes = HashMap::new();
    writes.insert(b"busy".to_vec(), vec![r3.clone()]);
    let mut expected = HashMap::new();
    expected.insert(b"busy".to_vec(), dgen(&[(1, 0)]));
    let mut seeds = HashMap::new();
    cache.apply_local_commit(
        &writes,
        &expected,
        &mut seeds,
        &[],
        12,
        &[1, 999],
        &[(1, 1)],
        STAMP_A,
    );

    let wm = cache.watermark(b"busy", STAMP_A).expect("folded watermark");
    assert_eq!(wm.delete_gens, dgen(&[(1, 1)]));
    assert_eq!(wm.snap, snap(13, &[]));

    let (survivors, missing) =
        cache.lookup_matching_xids(b"busy", &[(2, 11), (2, 12), (3, 12)], STAMP_A);
    assert_eq!(survivors.len(), 2);
    assert_eq!(survivors[0].sig, r2.sig);
    // Changed write_xid (2, 12) must miss and force AEAD verification.
    assert_eq!(missing, vec![2]);

    // Late commit for an already-seen XID (11) with matching gen must NOT resurrect a purged row.
    let mut late_writes = HashMap::new();
    late_writes.insert(
        b"busy".to_vec(),
        vec![VerifiedRow {
            id: 1,
            write_xid: 11,
            sig: compute_row_sig(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]),
            at_ms: 100,
            expires_ms: 200,
            payload: 10,
        }],
    );
    let mut expected_post = HashMap::new();
    expected_post.insert(b"busy".to_vec(), dgen(&[(1, 1)]));
    cache.apply_local_commit(
        &late_writes,
        &expected_post,
        &mut seeds,
        &[],
        11,
        &[],
        &[],
        STAMP_A,
    );
    let (check_hits, check_miss) = cache.lookup_matching_xids(b"busy", &[(1, 11)], STAMP_A);
    assert!(check_hits.is_empty());
    assert_eq!(check_miss, vec![1]);

    // Delayed writer whose `expected_delete_gens` is stale (0 vs cached 1) must demote the key
    // instead of upserting: no watermark, the late row absent, the survivors still reusable
    // by exact `(id, write_xid)` (#4422).
    cache.apply_local_commit(
        &late_writes,
        &expected,
        &mut seeds,
        &[],
        99,
        &[],
        &[],
        STAMP_A,
    );
    assert!(
        cache.watermark(b"busy", STAMP_A).is_none(),
        "stale expected_delete_gens must demote the bucket conservatively"
    );
    let (kept, refetch) =
        cache.lookup_matching_xids(b"busy", &[(1, 11), (2, 11), (3, 12)], STAMP_A);
    assert_eq!(
        kept.iter().map(|r| r.id).collect::<Vec<_>>(),
        vec![2, 3],
        "a demoted bucket keeps its verified survivors"
    );
    assert_eq!(
        refetch,
        vec![1],
        "the delayed writer's row must not be inserted"
    );
    assert_index_invariants(&cache);

    // Two-generation purge gap (cached 0 vs post_gen 2) must demote the key rather than
    // removing a row while leaving a stale watermark at 0; the purged row goes, the survivor
    // stays reusable.
    let gap_row = |id: i64, xid: u64| VerifiedRow {
        id,
        write_xid: xid,
        sig: compute_row_sig(id, &[2; 32], 1, 120, 220, &[8; 16], &[9; 16]),
        at_ms: 120,
        expires_ms: 220,
        payload: 40,
    };
    cache.replace_key(
        b"gap",
        &[gap_row(4, 12), gap_row(5, 12)],
        snap(13, &[]),
        dgen(&[(1, 0)]),
        STAMP_A,
    );
    assert_index_invariants(&cache);
    let empty_writes = HashMap::new();
    let empty_expected = HashMap::new();
    cache.apply_local_commit(
        &empty_writes,
        &empty_expected,
        &mut seeds,
        &[],
        0,
        &[4],
        &[(1, 2)],
        STAMP_A,
    );
    assert!(
        cache.watermark(b"gap", STAMP_A).is_none(),
        "two-generation purge gap must demote the bucket instead of advancing a stale gen"
    );
    let (gap_kept, gap_refetch) = cache.lookup_matching_xids(b"gap", &[(4, 12), (5, 12)], STAMP_A);
    assert_eq!(gap_kept.iter().map(|r| r.id).collect::<Vec<_>>(), vec![5]);
    assert_eq!(gap_refetch, vec![4], "the purged row must not be served");
    assert_index_invariants(&cache);

    // Purging a demoted bucket's last row removes the bucket.
    cache.apply_local_commit(
        &empty_writes,
        &empty_expected,
        &mut seeds,
        &[],
        0,
        &[5],
        &[(1, 3)],
        STAMP_A,
    );
    assert_index_invariants(&cache);
    let guard = cache.inner.lock().unwrap();
    assert!(!guard.buckets.contains_key(b"gap".as_slice()));
    assert_eq!(
        guard.buckets.keys().cloned().collect::<Vec<_>>(),
        vec![b"busy".to_vec()]
    );
    assert!(
        guard.bucket_to_keys.is_empty(),
        "no bucket is watermarked any more, so none is indexed"
    );
    assert_eq!(guard.total_rows, 2);
}

/// End to end on the keyring stamp (#4422): a window cached under `KeyringCache::cache_stamp`
/// survives a periodic live-set reconciliation that retires no key, and is swept by the first
/// reconciliation after one of its epoch keys is deleted out of band.
#[test]
fn window_survives_unchanged_reconciliation_and_is_swept_when_its_epoch_key_is_retired() {
    use crate::keyring::KeyringCache;
    use crate::keyring::cache::tests::BarrierKeyringBackend;
    use crate::seal::KEY_BYTES;
    use std::time::Duration;

    let reload = Duration::from_millis(100);
    let backend = BarrierKeyringBackend::new(1, [], None, 0);
    backend.set_epoch("s", 1, [0x01; KEY_BYTES]);
    let keyring = KeyringCache::new(reload);
    keyring.force_refresh(&backend).expect("first refresh");
    keyring
        .get_or_load_epoch(&backend, "main", "s", 1)
        .expect("load epoch 1");
    let stamp = keyring.cache_stamp();

    let cache = VerifiedWindowCache::<u64>::default();
    let row = VerifiedRow {
        id: 1,
        write_xid: 10,
        sig: compute_row_sig(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]),
        at_ms: 100,
        expires_ms: 200,
        payload: 10,
    };
    cache.replace_key(b"k", &[row], snap(11, &[]), dgen(&[(1, 0)]), stamp);
    assert!(cache.watermark(b"k", stamp).is_some());

    // A periodic reconciliation with nothing retired keeps the stamp, so the window stays warm.
    std::thread::sleep(reload + Duration::from_millis(20));
    keyring.maybe_refresh(&backend).expect("periodic refresh");
    let unchanged = keyring.cache_stamp();
    assert_eq!(unchanged, stamp);
    assert!(
        cache.watermark(b"k", unchanged).is_some(),
        "a reconciliation that retires no key must keep the verified window"
    );
    let (hits, missing) = cache.lookup_matching_xids(b"k", &[(1, 10)], unchanged);
    assert_eq!((hits.len(), missing.len()), (1, 0));

    // Deleting the window's epoch key out of band (no generation bump) advances the stamp at the
    // next reconciliation, which sweeps the window so the next read re-fetches and re-verifies.
    backend.delete_epoch("s", 1);
    std::thread::sleep(reload + Duration::from_millis(20));
    keyring
        .maybe_refresh(&backend)
        .expect("periodic refresh after delete");
    let retired = keyring.cache_stamp();
    assert!(retired > stamp);
    assert!(cache.watermark(b"k", retired).is_none());
    let (hits, missing) = cache.lookup_matching_xids(b"k", &[(1, 10)], retired);
    assert!(hits.is_empty());
    assert_eq!(missing, vec![1]);
    assert!(cache.inner.lock().unwrap().buckets.is_empty());
    assert!(matches!(
        keyring.get_or_load_epoch(&backend, "main", "s", 1),
        Err(StoreError::EpochMissing { epoch: 1 })
    ));
}
