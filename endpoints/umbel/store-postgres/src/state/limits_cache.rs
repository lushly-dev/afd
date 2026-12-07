//! Verified `write_xid`/snapshot window cache for [`super::limits::PgLimitStore`].
//!
//! Every cached row is AEAD-verified against its sealed mirror and bound to PostgreSQL's
//! trigger-stamped `write_xid` (`pg_current_xact_id()`), its 32-byte row signature, and the live
//! keyring cache reconciliation stamp `(generation, reconcile_epoch)`. (`sealed_key` is not read
//! during admission; `snapshot_rows()` opens and authenticates `sealed_key` directly.) Buckets are
//! keyed by the opaque HMAC lookup digest (`cur_lookup`) rather than plaintext logical keys, and
//! stale-stamp buckets are swept immediately whenever the live keyring reconciliation stamp
//! advances.
//!
//! On the hot path, a single SQL query reads the key's `limit_delete_gen` bucket counter(s) (`O(1)`)
//! and `pg_current_snapshot()`, plus an index range scan on `(key_lookup, write_xid, id)` for ONLY
//! delta rows not already visible in the bucket's cached snapshot (`write_xid >= cached_xmax` or
//! `write_xid = ANY(cached_xip)`). Per-call database work is `O(log n + delta)` instead of scanning
//! or hashing every row in the window:
//! - Any `INSERT` (including out-of-order concurrent `limit_bytes` inserts without per-key advisory
//!   locks) has `write_xid >= cached_xmax` or `write_xid ∈ cached_xip`, so it is returned in the
//!   delta query and AEAD-verified.
//! - Any `UPDATE` (by rotation or a runtime-role attacker tampering `at_ms`, `expires_ms`,
//!   `sealed_mirror`, `wrapped_key`, `epoch`, `key_lookup`, or `id`) is stamped with a fresh
//!   `write_xid = pg_current_xact_id()` by the admin-owned `BEFORE INSERT OR UPDATE` trigger AND
//!   advances `limit_delete_gen` via the admin-owned `SECURITY DEFINER` `AFTER UPDATE` trigger,
//!   forcing fresh AEAD mirror verification and failing closed with [`StoreError::Corrupt`].
//! - Any `DELETE` or `TRUNCATE` advances `limit_delete_gen` for the affected bucket(s) in ascending
//!   bucket order, triggering an index-only `(id, write_xid)` reconciliation that drops purged IDs
//!   and AEAD-verifies only unseen or changed rows.
//! - Under D238 (phase 6 specification, section 8.2), the runtime role cannot disable or alter
//!   triggers or write `limit_delete_gen` (`SELECT`-only grant), while DBAs/schema owners are
//!   outside the integrity boundary for plain bookkeeping and trigger/statement behaviour.
//! - Cached epoch verification persists at most until the keyring cache's periodic live-set
//!   reconciliation (`reload_interval`, 30 s) or immediately on any generation bump, which advances
//!   `reconcile_epoch` and sweeps prior buckets.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};
use umbel_store::StoreError;

/// Maximum verified rows retained across all keys in one [`VerifiedWindowCache`].
pub(super) const MAX_CACHED_ROWS: usize = 65_536;

/// Map a `key_lookup` HMAC digest to its `limit_delete_gen` bucket (`0..256`), matching the SQL
/// trigger expression on `limit_hits` and `limit_bytes`.
#[must_use]
pub(super) fn key_lookup_bucket(key_lookup: &[u8]) -> i16 {
    key_lookup.first().copied().map_or(0, i16::from)
}

/// Return the sorted, deduplicated `limit_delete_gen` bucket IDs for all lookup candidates
/// (1 bucket normally, 1 or 2 buckets during `state_lookup` rotation).
#[must_use]
pub(super) fn candidate_buckets(candidates: &[Vec<u8>]) -> Vec<i16> {
    let mut buckets: Vec<i16> = candidates.iter().map(|k| key_lookup_bucket(k)).collect();
    buckets.sort_unstable();
    buckets.dedup();
    buckets
}

/// Parse a PostgreSQL `xid8::text` decimal value into `u64`.
pub(super) fn parse_xid_text(raw: &str) -> Result<u64, StoreError> {
    raw.parse::<u64>().map_err(|_| {
        StoreError::Corrupt(format!(
            "invalid PostgreSQL xid8 text `{raw}` in limit table"
        ))
    })
}

/// Sorted per-bucket `(bucket, gen)` counters from `limit_delete_gen` (1 entry normally, 1 or 2
/// entries during `state_lookup` rotation). Comparing per-bucket values directly prevents
/// cross-bucket sum ambiguity and lets local purges advance only buckets whose `gen` moved by
/// exactly `+1` (`cached == post_gen - 1`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct BucketDeleteGens(Vec<(i16, i64)>);

impl BucketDeleteGens {
    /// Validate sorted `(bucket, gen)` arrays returned by PostgreSQL against `expected_buckets`.
    pub(super) fn from_pg_arrays(
        expected_buckets: &[i16],
        got_buckets: &[i16],
        got_gens: &[i64],
        table: &str,
    ) -> Result<Self, StoreError> {
        if got_buckets != expected_buckets || got_gens.len() != got_buckets.len() {
            return Err(StoreError::Corrupt(format!(
                "limit_delete_gen bucket mismatch for {table}: expected {expected_buckets:?}, got {got_buckets:?} (gens={})",
                got_gens.len()
            )));
        }
        let mut pairs = Vec::with_capacity(got_buckets.len());
        for (&b, &g) in got_buckets.iter().zip(got_gens.iter()) {
            if g < 0 {
                return Err(StoreError::Corrupt(format!(
                    "negative limit_delete_gen value {g} for {table} bucket {b}"
                )));
            }
            pairs.push((b, g));
        }
        Ok(Self(pairs))
    }

    /// Build from a lookup map of `bucket -> gen` for sorted `expected_buckets`.
    pub(super) fn from_map(expected_buckets: &[i16], gens: &HashMap<i16, i64>) -> Option<Self> {
        let mut pairs = Vec::with_capacity(expected_buckets.len());
        for &b in expected_buckets {
            let &g = gens.get(&b)?;
            if g < 0 {
                return None;
            }
            pairs.push((b, g));
        }
        Some(Self(pairs))
    }

    /// Returns `true` iff both sides cover the exact same buckets with identical `gen` counters.
    #[must_use]
    pub(super) fn matches(&self, other: &Self) -> bool {
        self.0 == other.0
    }

    /// Returns `true` iff both sides cover the same bucket set and at least one bucket in `self`
    /// has a strictly higher generation than `other` (preventing stale `REPEATABLE READ`
    /// reconciles from regressing a newer cache).
    #[must_use]
    pub(super) fn is_strictly_newer_than(&self, other: &Self) -> bool {
        if self.0.len() != other.0.len() {
            return false;
        }
        let mut any_higher = false;
        for (&(b1, g1), &(b2, g2)) in self.0.iter().zip(other.0.iter()) {
            if b1 != b2 {
                return false;
            }
            if g1 < g2 {
                return false;
            }
            if g1 > g2 {
                any_higher = true;
            }
        }
        any_higher
    }

    /// Atomically check and fold a locally committed `DELETE`'s exact post-trigger
    /// `(bucket, post_gen)` values into this watermark.
    ///
    /// Returns `true` and advances every overlapping bucket ONLY if every overlapping bucket in
    /// `self` satisfies `cached == post_gen - 1` (and, when `require_overlap` is `true`, at least
    /// one bucket overlapped). Otherwise leaves `self` untouched and returns `false` so the caller
    /// drops the bucket conservatively instead of mutating rows under a stale generation.
    fn try_advance_exact(&mut self, post_gens: &[(i16, i64)], require_overlap: bool) -> bool {
        if post_gens.is_empty() {
            return !require_overlap;
        }
        let mut matched = false;
        for &(bucket, gen_val) in &self.0 {
            if let Ok(idx) = post_gens.binary_search_by_key(&bucket, |&(b, _)| b) {
                let post_gen = post_gens[idx].1;
                if post_gen <= 0 || gen_val != post_gen - 1 {
                    return false;
                }
                matched = true;
            }
        }
        if require_overlap && !matched {
            return false;
        }
        for (bucket, gen_val) in &mut self.0 {
            if let Ok(idx) = post_gens.binary_search_by_key(bucket, |&(b, _)| b) {
                *gen_val = post_gens[idx].1;
            }
        }
        true
    }
}

/// MVCC visibility domain of a PostgreSQL `pg_snapshot` (`pg_current_snapshot()`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PgSnapshot {
    /// First unassigned `xid8` (`pg_snapshot_xmax`): every `xid >= xmax` was uncommitted.
    pub(super) xmax: u64,
    /// Strictly sorted in-progress `xid8`s `< xmax` (`pg_snapshot_xip`), plus the calling
    /// transaction's own assigned `xid8` when `< xmax` so uncommitted own writes are never
    /// treated as already visible to sibling threads before `COMMIT`.
    pub(super) xip: Vec<u64>,
}

impl PgSnapshot {
    /// Construct a validated [`PgSnapshot`] from PostgreSQL `pg_snapshot_xmax::text`,
    /// `pg_snapshot_xip::text[]`, and optional `pg_current_xact_id_if_assigned()::text`.
    ///
    /// PostgreSQL omits a session's own transaction ID from `pg_snapshot_xip(pg_current_snapshot())`.
    /// Adding `own_xid` when `< xmax` ensures that if a transaction reads its window after being
    /// assigned an XID (for example by `FOR KEY SHARE`), sibling threads reading the updated cache
    /// before this transaction's post-commit cache update runs still fetch `own_xid` in their delta
    /// query instead of treating `own_xid` as already visible.
    pub(super) fn from_pg_parts(
        xmax_text: &str,
        xip_texts: &[String],
        own_xid_text: Option<&str>,
    ) -> Result<Self, StoreError> {
        let xmax = parse_xid_text(xmax_text)?;
        let mut xip = Vec::with_capacity(xip_texts.len().saturating_add(1));
        for text in xip_texts {
            let x = parse_xid_text(text)?;
            if x >= xmax {
                return Err(StoreError::Corrupt(format!(
                    "pg_snapshot_xip entry {x} >= pg_snapshot_xmax {xmax}"
                )));
            }
            xip.push(x);
        }
        if let Some(own_raw) = own_xid_text
            && !own_raw.is_empty()
        {
            let own_xid = parse_xid_text(own_raw)?;
            if own_xid != 0 && own_xid < xmax {
                xip.push(own_xid);
            }
        }
        xip.sort_unstable();
        xip.dedup();
        Ok(Self { xmax, xip })
    }

    /// Format `xip` entries as decimal `xid8` strings for `$3::text[]::xid8[]`.
    #[must_use]
    pub(super) fn xip_texts(&self) -> Vec<String> {
        self.xip.iter().map(u64::to_string).collect()
    }

    /// Returns `true` iff transaction `xid` was committed (visible) in this snapshot.
    #[must_use]
    pub(super) fn sees_xid(&self, xid: u64) -> bool {
        xid < self.xmax && self.xip.binary_search(&xid).is_err()
    }

    /// Returns `true` iff every transaction visible in `older` is guaranteed visible in `self`.
    #[must_use]
    pub(super) fn dominates(&self, older: &Self) -> bool {
        if self.xmax < older.xmax {
            return false;
        }
        for &x in &self.xip {
            if x < older.xmax && older.xip.binary_search(&x).is_err() {
                return false;
            }
        }
        true
    }
}

/// Feed one `limit_hits` or `limit_bytes` row's unambiguous canonical byte encoding into `hasher`.
#[allow(clippy::too_many_arguments)]
pub(super) fn update_row_bytes(
    hasher: &mut Sha256,
    id: i64,
    key_lookup: &[u8],
    epoch: i64,
    at_ms: i64,
    expires_ms: i64,
    wrapped_key: &[u8],
    sealed_mirror: &[u8],
) {
    let kl_len = u32::try_from(key_lookup.len()).unwrap_or(u32::MAX);
    let wk_len = u32::try_from(wrapped_key.len()).unwrap_or(u32::MAX);
    let sm_len = u32::try_from(sealed_mirror.len()).unwrap_or(u32::MAX);
    hasher.update(id.to_be_bytes());
    hasher.update(kl_len.to_be_bytes());
    hasher.update(key_lookup);
    hasher.update(epoch.to_be_bytes());
    hasher.update(at_ms.to_be_bytes());
    hasher.update(expires_ms.to_be_bytes());
    hasher.update(wk_len.to_be_bytes());
    hasher.update(wrapped_key);
    hasher.update(sm_len.to_be_bytes());
    hasher.update(sealed_mirror);
}

/// Compute the 32-byte authenticated content digest for one `limit_hits` or `limit_bytes` row.
#[must_use]
pub(super) fn compute_row_sig(
    id: i64,
    key_lookup: &[u8],
    epoch: i64,
    at_ms: i64,
    expires_ms: i64,
    wrapped_key: &[u8],
    sealed_mirror: &[u8],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    update_row_bytes(
        &mut hasher,
        id,
        key_lookup,
        epoch,
        at_ms,
        expires_ms,
        wrapped_key,
        sealed_mirror,
    );
    hasher.finalize().into()
}

/// One AEAD-verified `limit_hits` (`T = ()`) or `limit_bytes` (`T = u64`) row bound to its
/// trigger-stamped `write_xid` and 32-byte content digest `sig`.
#[derive(Clone)]
pub(super) struct VerifiedRow<T: Copy> {
    pub(super) id: i64,
    pub(super) write_xid: u64,
    pub(super) sig: [u8; 32],
    pub(super) at_ms: i64,
    pub(super) expires_ms: i64,
    pub(super) payload: T,
}

#[derive(Clone)]
struct CachedRow<T: Copy> {
    id: i64,
    write_xid: u64,
    sig: [u8; 32],
    at_ms: i64,
    expires_ms: i64,
    payload: T,
}

impl<T: Copy> CachedRow<T> {
    fn from_verified(row: &VerifiedRow<T>) -> Self {
        Self {
            id: row.id,
            write_xid: row.write_xid,
            sig: row.sig,
            at_ms: row.at_ms,
            expires_ms: row.expires_ms,
            payload: row.payload,
        }
    }

    fn to_verified(&self) -> VerifiedRow<T> {
        VerifiedRow {
            id: self.id,
            write_xid: self.write_xid,
            sig: self.sig,
            at_ms: self.at_ms,
            expires_ms: self.expires_ms,
            payload: self.payload,
        }
    }
}

/// Snapshot and delete-generation watermark of a complete verified key bucket.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct BucketWatermark {
    pub(super) keyring_stamp: (u64, u64),
    pub(super) delete_gens: BucketDeleteGens,
    pub(super) snap: PgSnapshot,
    /// Sorted list of locally committed XIDs `> snap.xmax` whose verified rows are already stored
    /// in the bucket. A reader's `cur_snap` may use this bucket on the fast path only when
    /// `cur_snap` sees every XID in `extra_xids` in addition to dominating `snap`.
    pub(super) extra_xids: Vec<u64>,
}

impl BucketWatermark {
    /// Returns `true` iff a reader at `(cur_delete_gens, cur_snap)` sees every row present in this
    /// watermark with no intervening delete/update invalidation.
    #[must_use]
    pub(super) fn is_compatible_with(
        &self,
        cur_delete_gens: &BucketDeleteGens,
        cur_snap: &PgSnapshot,
    ) -> bool {
        self.delete_gens.matches(cur_delete_gens)
            && cur_snap.dominates(&self.snap)
            && self.extra_xids.iter().all(|&x| cur_snap.sees_xid(x))
    }

    /// Fold a locally committed write transaction's `my_xid` into this watermark without skipping
    /// any uncommitted peer transaction.
    fn record_local_xid(&mut self, my_xid: u64) {
        if my_xid == 0 {
            return;
        }
        if my_xid < self.snap.xmax {
            if let Ok(pos) = self.snap.xip.binary_search(&my_xid) {
                self.snap.xip.remove(pos);
            }
        } else if my_xid == self.snap.xmax {
            self.snap.xmax = my_xid.saturating_add(1);
        } else if let Err(pos) = self.extra_xids.binary_search(&my_xid) {
            self.extra_xids.insert(pos, my_xid);
        }
    }

    /// Clear a committed read-only transaction's own XID from `snap.xip` (without advancing `xmax`
    /// or `extra_xids`) after a refused `decide()` commits with zero writes.
    fn clear_own_xid_from_xip(&mut self, my_xid: u64) {
        if my_xid == 0 || my_xid >= self.snap.xmax {
            return;
        }
        if let Ok(pos) = self.snap.xip.binary_search(&my_xid) {
            self.snap.xip.remove(pos);
        }
    }
}

/// Classification of incoming delta rows against a warm bucket on the fast path.
pub(super) enum FastPathRead<T: Copy> {
    /// All delta rows (or zero delta rows) were already verified in the cache; the watermark has
    /// been advanced to `cur_snap` and the complete `(at_ms, payload)` window is returned.
    Ready(Vec<(i64, T)>),
    /// Some delta rows (identified by their indices into the caller's delta slice) must be
    /// AEAD-verified outside the cache lock before merging.
    NeedsVerify(Vec<usize>),
    /// The bucket was concurrently evicted, rotated, or advanced beyond `cur_snap`; fall back to
    /// index-only reconciliation.
    Fallback,
}

#[derive(Clone)]
struct KeyBucket<T: Copy> {
    keyring_stamp: (u64, u64),
    watermark: Option<BucketWatermark>,
    rows: BTreeMap<i64, CachedRow<T>>,
}

impl<T: Copy> KeyBucket<T> {
    fn new(keyring_stamp: (u64, u64), watermark: Option<BucketWatermark>) -> Self {
        Self {
            keyring_stamp,
            watermark,
            rows: BTreeMap::new(),
        }
    }

    fn upsert_rows(&mut self, rows: &[VerifiedRow<T>]) -> usize {
        let mut added = 0usize;
        for r in rows {
            if self
                .rows
                .insert(r.id, CachedRow::from_verified(r))
                .is_none()
            {
                added += 1;
            }
        }
        added
    }

    fn remove_ids(&mut self, ids: &[i64]) -> usize {
        let mut removed = 0usize;
        for &id in ids {
            if self.rows.remove(&id).is_some() {
                removed += 1;
            }
        }
        removed
    }
}

struct WindowCacheInner<T: Copy> {
    active_stamp: (u64, u64),
    buckets: HashMap<Vec<u8>, KeyBucket<T>>,
    /// Reverse index from `limit_delete_gen` bucket ID (`0..256`) to the watermarked `lookup_key`s
    /// tracking that bucket, so purge folding touches only keys in affected buckets under the lock.
    bucket_to_keys: HashMap<i16, HashSet<Vec<u8>>>,
    id_to_key: HashMap<i64, Vec<u8>>,
    total_rows: usize,
}

impl<T: Copy> Default for WindowCacheInner<T> {
    fn default() -> Self {
        Self {
            active_stamp: (0, 0),
            buckets: HashMap::new(),
            bucket_to_keys: HashMap::new(),
            id_to_key: HashMap::new(),
            total_rows: 0,
        }
    }
}

impl<T: Copy> WindowCacheInner<T> {
    fn clear_all(&mut self) {
        self.buckets.clear();
        self.bucket_to_keys.clear();
        self.id_to_key.clear();
        self.total_rows = 0;
    }

    /// Synchronize the cache with `keyring_stamp`, immediately sweeping stale-stamp buckets
    /// whenever the live keyring reconciliation stamp advances (or caching is disabled).
    /// Returns `true` when `keyring_stamp` is live and current.
    fn sync_stamp(&mut self, keyring_stamp: (u64, u64)) -> bool {
        if keyring_stamp == (0, 0) {
            if !self.buckets.is_empty() {
                self.clear_all();
            }
            self.active_stamp = (0, 0);
            return false;
        }
        if keyring_stamp > self.active_stamp {
            if !self.buckets.is_empty() {
                self.clear_all();
            }
            self.active_stamp = keyring_stamp;
            return true;
        }
        keyring_stamp == self.active_stamp
    }

    fn remove_bucket(&mut self, key: &[u8]) {
        if let Some(old) = self.buckets.remove(key) {
            if let Some(wm) = old.watermark.as_ref() {
                for &(b, _) in &wm.delete_gens.0 {
                    if let Some(keys) = self.bucket_to_keys.get_mut(&b) {
                        keys.remove(key);
                        if keys.is_empty() {
                            self.bucket_to_keys.remove(&b);
                        }
                    }
                }
            }
            for id in old.rows.keys() {
                self.id_to_key.remove(id);
            }
            self.total_rows = self.total_rows.saturating_sub(old.rows.len());
        }
    }

    fn insert_bucket(&mut self, key: Vec<u8>, bucket: KeyBucket<T>) {
        if let Some(wm) = bucket.watermark.as_ref() {
            for &(b, _) in &wm.delete_gens.0 {
                self.bucket_to_keys
                    .entry(b)
                    .or_default()
                    .insert(key.clone());
            }
        }
        self.buckets.insert(key, bucket);
    }

    fn make_room(&mut self, needed: usize, keep_key: &[u8]) {
        if self.total_rows.saturating_add(needed) <= MAX_CACHED_ROWS {
            return;
        }
        let victims: Vec<Vec<u8>> = self
            .buckets
            .keys()
            .filter(|k| k.as_slice() != keep_key)
            .cloned()
            .collect();
        for victim in victims {
            self.remove_bucket(&victim);
            if self.total_rows.saturating_add(needed) <= MAX_CACHED_ROWS {
                return;
            }
        }
    }
}

/// Bounded in-memory cache of AEAD-verified limit rows keyed by opaque HMAC `cur_lookup`.
#[derive(Clone)]
pub(super) struct VerifiedWindowCache<T: Copy> {
    inner: Arc<Mutex<WindowCacheInner<T>>>,
}

impl<T: Copy> Default for VerifiedWindowCache<T> {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(WindowCacheInner::default())),
        }
    }
}

impl<T: Copy> VerifiedWindowCache<T> {
    /// Return the current complete [`BucketWatermark`] for `lookup_key` ONLY if `keyring_stamp`
    /// is non-zero, current, and matches the bucket's recorded stamp.
    pub(super) fn watermark(
        &self,
        lookup_key: &[u8],
        keyring_stamp: (u64, u64),
    ) -> Option<BucketWatermark> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.sync_stamp(keyring_stamp) {
            return None;
        }
        let bucket = guard.buckets.get(lookup_key)?;
        if bucket.keyring_stamp != keyring_stamp {
            return None;
        }
        bucket.watermark.clone()
    }

    /// Fast-path step 1: check that `lookup_key`'s cached watermark is still compatible with
    /// `(cur_delete_gens, cur_snap)` and classify `delta_meta` (`(id, write_xid, sig)`) into either
    /// an immediate `Ready` result (0 AEAD opens) or the subset of delta indices requiring AEAD
    /// verification outside the lock.
    pub(super) fn prepare_fast_path(
        &self,
        lookup_key: &[u8],
        queried_wm: &BucketWatermark,
        cur_delete_gens: &BucketDeleteGens,
        cur_snap: &PgSnapshot,
        delta_meta: &[(i64, u64, [u8; 32])],
    ) -> FastPathRead<T> {
        if queried_wm.keyring_stamp == (0, 0) {
            return FastPathRead::Fallback;
        }
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.active_stamp != queried_wm.keyring_stamp {
            return FastPathRead::Fallback;
        }
        let Some(bucket) = guard.buckets.get_mut(lookup_key) else {
            return FastPathRead::Fallback;
        };
        let Some(wm) = bucket.watermark.as_mut() else {
            return FastPathRead::Fallback;
        };
        if bucket.keyring_stamp != queried_wm.keyring_stamp
            || !wm.is_compatible_with(cur_delete_gens, cur_snap)
            || !wm.snap.dominates(&queried_wm.snap)
        {
            return FastPathRead::Fallback;
        }

        let mut needs_verify = Vec::new();
        for (idx, &(row_id, _write_xid, sig)) in delta_meta.iter().enumerate() {
            let matches_cached = bucket
                .rows
                .get(&row_id)
                .is_some_and(|cached| cached.sig == sig);
            if !matches_cached {
                needs_verify.push(idx);
            }
        }
        if !needs_verify.is_empty() {
            return FastPathRead::NeedsVerify(needs_verify);
        }

        // Every delta row (if any) matched its already-verified cached copy byte-for-byte.
        for &(row_id, write_xid, _) in delta_meta {
            if let Some(cached) = bucket.rows.get_mut(&row_id)
                && write_xid != 0
            {
                cached.write_xid = write_xid;
            }
        }
        wm.snap = cur_snap.clone();
        wm.extra_xids.clear();
        let rows = bucket.rows.values().map(|r| (r.at_ms, r.payload)).collect();
        FastPathRead::Ready(rows)
    }

    /// Fast-path step 2: merge AEAD-verified `newly_verified` delta rows into `lookup_key`'s bucket,
    /// advance its watermark to `(cur_delete_gens, cur_snap)`, and return the complete
    /// `(at_ms, payload)` window. Respects [`MAX_CACHED_ROWS`]: if inserting `newly_verified` would
    /// exceed the cap, computes the exact result and evicts the oversized bucket.
    pub(super) fn finish_fast_path(
        &self,
        lookup_key: &[u8],
        queried_wm: &BucketWatermark,
        cur_delete_gens: &BucketDeleteGens,
        cur_snap: &PgSnapshot,
        newly_verified: &[VerifiedRow<T>],
    ) -> Option<Vec<(i64, T)>> {
        if queried_wm.keyring_stamp == (0, 0) {
            return None;
        }
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.active_stamp != queried_wm.keyring_stamp {
            return None;
        }
        let (compatible, net_new) = {
            let bucket = guard.buckets.get(lookup_key)?;
            let wm = bucket.watermark.as_ref()?;
            let ok = bucket.keyring_stamp == queried_wm.keyring_stamp
                && wm.is_compatible_with(cur_delete_gens, cur_snap)
                && wm.snap.dominates(&queried_wm.snap);
            if !ok {
                return None;
            }
            let new_count = newly_verified
                .iter()
                .filter(|r| !bucket.rows.contains_key(&r.id))
                .count();
            (ok, new_count)
        };
        if !compatible {
            return None;
        }

        let existing_len = guard.buckets.get(lookup_key).map_or(0, |b| b.rows.len());
        if existing_len.saturating_add(net_new) > MAX_CACHED_ROWS {
            // Compute the exact result from the existing bucket + verified delta rows, then evict
            // the oversized bucket so `total_rows` never exceeds `MAX_CACHED_ROWS`.
            let mut merged: BTreeMap<i64, (i64, T)> = guard
                .buckets
                .get(lookup_key)?
                .rows
                .values()
                .map(|r| (r.id, (r.at_ms, r.payload)))
                .collect();
            for r in newly_verified {
                merged.insert(r.id, (r.at_ms, r.payload));
            }
            guard.remove_bucket(lookup_key);
            return Some(merged.into_values().collect());
        }

        guard.make_room(net_new, lookup_key);
        let key_owned = lookup_key.to_vec();
        let added = {
            let bucket = guard.buckets.get_mut(lookup_key)?;
            let added = bucket.upsert_rows(newly_verified);
            if let Some(wm) = bucket.watermark.as_mut() {
                wm.snap = cur_snap.clone();
                wm.extra_xids.clear();
            }
            added
        };
        for r in newly_verified {
            guard.id_to_key.insert(r.id, key_owned.clone());
        }
        guard.total_rows = guard.total_rows.saturating_add(added);
        let bucket = guard.buckets.get(lookup_key)?;
        Some(bucket.rows.values().map(|r| (r.at_ms, r.payload)).collect())
    }

    /// Batched reconcile lookup under ONE cache lock: classifies every `(id, write_xid)` into
    /// reusable verified rows (only when `keyring_stamp` is non-zero and current, `write_xid != 0`,
    /// and the cached row's `write_xid` matches exactly) vs `id`s that must be fetched and
    /// AEAD-verified.
    pub(super) fn lookup_matching_xids(
        &self,
        lookup_key: &[u8],
        candidates: &[(i64, u64)],
        keyring_stamp: (u64, u64),
    ) -> (Vec<VerifiedRow<T>>, Vec<i64>) {
        let mut verified = Vec::with_capacity(candidates.len());
        let mut missing = Vec::new();
        if candidates.is_empty() {
            return (verified, missing);
        }
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let bucket = if guard.sync_stamp(keyring_stamp) {
            guard
                .buckets
                .get(lookup_key)
                .filter(|b| b.keyring_stamp == keyring_stamp)
        } else {
            None
        };
        for &(id, write_xid) in candidates {
            if write_xid != 0
                && let Some(row) = bucket.and_then(|b| b.rows.get(&id))
                && row.write_xid == write_xid
            {
                verified.push(row.to_verified());
            } else {
                missing.push(id);
            }
        }
        (verified, missing)
    }

    /// Replace `lookup_key`'s bucket with a complete verified snapshot at `(snap, delete_gens)`
    /// bound to `keyring_stamp`. Never regresses a concurrently advanced newer watermark, drops
    /// `lookup_key`'s bucket when `rows` is empty (never retaining empty map entries) or when
    /// `rows.len() > MAX_CACHED_ROWS`, and sweeps stale-stamp buckets on stamp advancement.
    pub(super) fn replace_key(
        &self,
        lookup_key: &[u8],
        rows: &[VerifiedRow<T>],
        snap: PgSnapshot,
        delete_gens: BucketDeleteGens,
        keyring_stamp: (u64, u64),
    ) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.sync_stamp(keyring_stamp) {
            return;
        }
        if let Some(existing) = guard.buckets.get(lookup_key)
            && let Some(wm) = existing.watermark.as_ref()
            && existing.keyring_stamp == keyring_stamp
        {
            // Do not let a stale concurrent `REPEATABLE READ` snapshot regress a newer cache.
            if wm.delete_gens.is_strictly_newer_than(&delete_gens)
                || (wm.delete_gens.matches(&delete_gens)
                    && !wm.is_compatible_with(&delete_gens, &snap))
            {
                return;
            }
        }
        guard.remove_bucket(lookup_key);
        if rows.is_empty() || rows.len() > MAX_CACHED_ROWS {
            return;
        }
        guard.make_room(rows.len(), lookup_key);
        if guard.total_rows.saturating_add(rows.len()) > MAX_CACHED_ROWS {
            return;
        }
        let key_owned = lookup_key.to_vec();
        let mut bucket = KeyBucket::new(
            keyring_stamp,
            Some(BucketWatermark {
                keyring_stamp,
                delete_gens,
                snap,
                extra_xids: Vec::new(),
            }),
        );
        let added = bucket.upsert_rows(rows);
        for r in rows {
            guard.id_to_key.insert(r.id, key_owned.clone());
        }
        guard.insert_bucket(key_owned, bucket);
        guard.total_rows = guard.total_rows.saturating_add(added);
    }

    /// Atomically fold a locally committed transaction's inserts, read-only `xip` clearances,
    /// purged row IDs, and exact post-trigger `limit_delete_gen` advancements under ONE cache lock
    /// (called ONLY after durable PostgreSQL `COMMIT`).
    ///
    /// Safety invariants (conservative drop-on-doubt):
    /// - If a warm key's `delete_gens` moved since this transaction read/checked it (e.g. another
    ///   key's purge or a concurrent reconcile advanced the bucket), drop the key instead of
    ///   inserting so a delayed writer can never resurrect a row deleted by another key's purge.
    /// - Never resurrects rows if a concurrent reader already observed `tx_xid` committed
    ///   (`wm.snap.sees_xid(tx_xid)`) and may have reconciled or purged past it.
    /// - Filters out any row both inserted and immediately purged in the same transaction.
    /// - Applies purged row removals and `delete_gens` advancement together, visiting ONLY keys
    ///   in the affected `limit_delete_gen` buckets (`bucket_to_keys`) or owning purged IDs; if
    ///   any affected key's `delete_gens` does not match `post_gen - 1` (e.g. a peer purge
    ///   created a multi-generation gap), drops that key instead of removing rows under a stale
    ///   watermark.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn apply_local_commit(
        &self,
        committed_by_key: &HashMap<Vec<u8>, Vec<VerifiedRow<T>>>,
        expected_delete_gens: &HashMap<Vec<u8>, BucketDeleteGens>,
        empty_seeds: &mut HashMap<Vec<u8>, (PgSnapshot, BucketDeleteGens)>,
        read_only_keys: &[Vec<u8>],
        tx_xid: u64,
        purged_ids: &[i64],
        purged_post_gens: &[(i16, i64)],
        keyring_stamp: (u64, u64),
    ) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let stamp_live = guard.sync_stamp(keyring_stamp);
        if !stamp_live {
            return;
        }

        let purged_set: HashSet<i64> = purged_ids.iter().copied().collect();

        // 1. Fold locally committed inserts (or seed cold empty keys).
        for (lookup_key, rows) in committed_by_key {
            let surviving: Vec<VerifiedRow<T>> = if purged_set.is_empty() {
                rows.clone()
            } else {
                rows.iter()
                    .filter(|r| !purged_set.contains(&r.id))
                    .cloned()
                    .collect()
            };
            if let Some((pre_snap, pre_delete_gens)) = empty_seeds.remove(lookup_key)
                && guard
                    .buckets
                    .get(lookup_key)
                    .is_none_or(|b| b.watermark.is_none())
            {
                guard.remove_bucket(lookup_key);
                if surviving.is_empty() || surviving.len() > MAX_CACHED_ROWS {
                    continue;
                }
                guard.make_room(surviving.len(), lookup_key);
                if guard.total_rows.saturating_add(surviving.len()) > MAX_CACHED_ROWS {
                    continue;
                }
                let mut wm = BucketWatermark {
                    keyring_stamp,
                    delete_gens: pre_delete_gens,
                    snap: pre_snap,
                    extra_xids: Vec::new(),
                };
                wm.record_local_xid(tx_xid);
                let mut bucket = KeyBucket::new(keyring_stamp, Some(wm));
                let added = bucket.upsert_rows(&surviving);
                for r in &surviving {
                    guard.id_to_key.insert(r.id, lookup_key.clone());
                }
                guard.insert_bucket(lookup_key.clone(), bucket);
                guard.total_rows = guard.total_rows.saturating_add(added);
                continue;
            }

            if let Some(existing) = guard.buckets.get(lookup_key)
                && let Some(wm) = existing.watermark.as_ref()
            {
                let gen_unchanged = expected_delete_gens
                    .get(lookup_key)
                    .is_some_and(|exp| exp.matches(&wm.delete_gens));
                if !gen_unchanged {
                    // Another key's purge or a concurrent reconcile advanced this key's delete
                    // generation since this transaction read it; drop conservatively so we can
                    // never resurrect a row deleted in the interim.
                    guard.remove_bucket(lookup_key);
                    continue;
                }
                if tx_xid != 0 && wm.snap.sees_xid(tx_xid) {
                    // A concurrent reader already observed `tx_xid` committed from PostgreSQL and
                    // advanced this bucket past `tx_xid`; skip upserting.
                    continue;
                }
            }

            if surviving.is_empty() {
                if let Some(bucket) = guard.buckets.get_mut(lookup_key)
                    && let Some(wm) = bucket.watermark.as_mut()
                {
                    wm.record_local_xid(tx_xid);
                }
                continue;
            }

            let existing_len = guard.buckets.get(lookup_key).map_or(0, |b| b.rows.len());
            if existing_len.saturating_add(surviving.len()) > MAX_CACHED_ROWS {
                guard.remove_bucket(lookup_key);
                continue;
            }
            guard.make_room(surviving.len(), lookup_key);
            if guard.total_rows.saturating_add(surviving.len()) > MAX_CACHED_ROWS {
                continue;
            }
            let added = {
                let bucket = guard
                    .buckets
                    .entry(lookup_key.clone())
                    .or_insert_with(|| KeyBucket::new(keyring_stamp, None));
                let added = bucket.upsert_rows(&surviving);
                if let Some(wm) = bucket.watermark.as_mut() {
                    wm.record_local_xid(tx_xid);
                }
                added
            };
            for r in &surviving {
                guard.id_to_key.insert(r.id, lookup_key.clone());
            }
            guard.total_rows = guard.total_rows.saturating_add(added);
        }

        // 2. Clear own XID from `snap.xip` for keys loaded read-only (refused) in this commit.
        if tx_xid != 0 {
            for key in read_only_keys {
                if let Some(bucket) = guard.buckets.get_mut(key)
                    && let Some(wm) = bucket.watermark.as_mut()
                {
                    wm.clear_own_xid_from_xip(tx_xid);
                }
            }
        }

        // 3. Apply purged row removals and `delete_gens` advancement together, restricted to keys
        //    in affected `limit_delete_gen` buckets or owning purged IDs. If `try_advance_exact`
        //    rejects any affected key, drop that key completely rather than removing rows while
        //    leaving an un-advanced watermark (which a pinned older snapshot could accept).
        if !purged_ids.is_empty() || !purged_post_gens.is_empty() {
            let mut purged_by_key: HashMap<Vec<u8>, Vec<i64>> = HashMap::new();
            for &id in purged_ids {
                if let Some(key) = guard.id_to_key.get(&id).cloned() {
                    purged_by_key.entry(key).or_default().push(id);
                }
            }
            let mut affected_keys: HashSet<Vec<u8>> = purged_by_key.keys().cloned().collect();
            for &(b, _) in purged_post_gens {
                if let Some(keys) = guard.bucket_to_keys.get(&b) {
                    affected_keys.extend(keys.iter().cloned());
                }
            }
            for key in affected_keys {
                let key_purged_ids = purged_by_key.remove(&key).unwrap_or_default();
                let can_fold = guard
                    .buckets
                    .get_mut(&key)
                    .and_then(|bucket| bucket.watermark.as_mut())
                    .is_some_and(|wm| {
                        wm.delete_gens
                            .try_advance_exact(purged_post_gens, !key_purged_ids.is_empty())
                    });
                if !can_fold {
                    guard.remove_bucket(&key);
                    continue;
                }
                if !key_purged_ids.is_empty() {
                    for &id in &key_purged_ids {
                        guard.id_to_key.remove(&id);
                    }
                    let (removed, empty_after) = if let Some(bucket) = guard.buckets.get_mut(&key) {
                        let removed = bucket.remove_ids(&key_purged_ids);
                        (removed, bucket.rows.is_empty())
                    } else {
                        (0, false)
                    };
                    guard.total_rows = guard.total_rows.saturating_sub(removed);
                    if empty_after {
                        guard.remove_bucket(&key);
                    }
                }
            }
        }
    }

    /// Drop a single key's cached bucket (called when a transaction errors after loading or
    /// writing that key, so no speculative pre-commit watermark survives a failed commit).
    pub(super) fn remove_key(&self, lookup_key: &[u8]) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.remove_bucket(lookup_key);
    }

    /// Whether `self` and `other` are handles to the same cache.
    #[cfg(test)]
    pub(super) fn same_cache(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }

    /// Drop every cached entry (called after full-table replacement in `replace_all`).
    pub(super) fn clear(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.clear_all();
    }
}

#[cfg(test)]
mod tests {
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
        writes.insert(b"busy".to_vec(), vec![r3]);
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

        // Delayed writer whose `expected_delete_gens` is stale (0 vs cached 1) must drop the key
        // conservatively instead of upserting.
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
            "stale expected_delete_gens must drop the bucket conservatively"
        );

        // Two-generation purge gap (cached 0 vs post_gen 2) must drop the key rather than removing
        // a row while leaving a stale watermark at 0.
        cache.replace_key(
            b"gap",
            std::slice::from_ref(&r2),
            snap(13, &[]),
            dgen(&[(1, 0)]),
            STAMP_A,
        );
        let empty_writes = HashMap::new();
        let empty_expected = HashMap::new();
        cache.apply_local_commit(
            &empty_writes,
            &empty_expected,
            &mut seeds,
            &[],
            0,
            &[2],
            &[(1, 2)],
            STAMP_A,
        );
        assert!(
            cache.watermark(b"gap", STAMP_A).is_none(),
            "two-generation purge gap must drop the bucket instead of mutating under stale gen"
        );
        let guard = cache.inner.lock().unwrap();
        assert!(guard.buckets.is_empty());
        assert!(guard.bucket_to_keys.is_empty());
        assert!(guard.id_to_key.is_empty());
        assert_eq!(guard.total_rows, 0);
    }
}
