//! Verified row-digest window cache, 2-phase linearizable `bytes_admit` coalescing, and
//! starvation-free `bytes_add` batching for [`super::limits::PgLimitStore`].
//!
//! Every cached row is bound to the SHA-256 digest of all admission-verified columns
//! `(id, key_lookup, epoch, at_ms, expires_ms, octet_length(wrapped_key), wrapped_key,
//! sealed_mirror)` and to the live keyring cache reconciliation stamp `(generation,
//! reconcile_epoch)`. (`sealed_key` is not read during admission; `snapshot_rows()` opens and
//! authenticates `sealed_key` directly.) Buckets are keyed by the opaque HMAC lookup digest
//! (`cur_lookup`) rather than plaintext logical keys, and stale-stamp buckets are swept
//! immediately whenever the live keyring reconciliation stamp advances.
//!
//! On the hot path, a single SQL query compares PostgreSQL's collision-resistant SHA-256 over the
//! `id`-ordered concatenation of all row encodings returned for `key_lookup = ANY($1)` (with
//! `id <= max_known_id`) against the local verified cache. Within the rows matching
//! `key_lookup = ANY($1)`, any mutation to any admission-verified column, any coordinated
//! multi-row modification (including backdating `at_ms` outside the window or tampering
//! `sealed_mirror` on the writing instance), or any keyring reconciliation/invalidation changes
//! the ordered digest or stamp and forces fresh AEAD mirror verification, failing closed with
//! [`StoreError::Corrupt`] or [`StoreError::EpochMissing`]. Cached epoch verification persists at
//! most until the keyring cache's periodic live-set reconciliation (`reload_interval`, 30 s) or
//! immediately on any generation bump, which advances `reconcile_epoch` and sweeps prior buckets.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};
use umbel_store::StoreError;
use umbel_store::state::{Admission, StateError, StateResult};

use super::limits::STORE;

/// Maximum verified rows retained across all keys in one [`VerifiedWindowCache`].
pub(super) const MAX_CACHED_ROWS: usize = 65_536;

/// Maximum `bytes_add` writes coalesced into one PostgreSQL transaction.
pub(super) const BYTES_ADD_BATCH: usize = 64;

/// SQL expression building the unambiguous, length-prefixed canonical byte encoding of one
/// `limit_hits` or `limit_bytes` row (byte-for-byte identical to [`encode_row_bytes`]).
pub(super) const ROW_BYTES_SQL: &str = "\
    pg_catalog.int8send(id) \
    || pg_catalog.int4send(pg_catalog.octet_length(key_lookup)) \
    || key_lookup \
    || pg_catalog.int8send(epoch) \
    || pg_catalog.int8send(at_ms) \
    || pg_catalog.int8send(expires_ms) \
    || pg_catalog.int4send(pg_catalog.octet_length(wrapped_key)) \
    || wrapped_key \
    || pg_catalog.int4send(pg_catalog.octet_length(sealed_mirror)) \
    || sealed_mirror";

/// SQL expression computing a row's 32-byte authenticated content digest (byte-for-byte identical
/// to [`compute_row_sig`]), used on cold/mismatch per-row reconciliation.
pub(super) const ROW_SIG_SQL: &str = "pg_catalog.sha256(\
    pg_catalog.int8send(id) \
    || pg_catalog.int4send(pg_catalog.octet_length(key_lookup)) \
    || key_lookup \
    || pg_catalog.int8send(epoch) \
    || pg_catalog.int8send(at_ms) \
    || pg_catalog.int8send(expires_ms) \
    || pg_catalog.int4send(pg_catalog.octet_length(wrapped_key)) \
    || wrapped_key \
    || pg_catalog.int4send(pg_catalog.octet_length(sealed_mirror)) \
    || sealed_mirror\
)";

/// SQL projection computing ONE collision-resistant SHA-256 digest over the `id`-ordered
/// concatenation of all canonical row encodings, matching [`KeyBucket::streaming_hasher`].
pub(super) const ORDERED_DIGEST_SQL: &str = "\
    COALESCE(\
        pg_catalog.sha256(\
            pg_catalog.string_agg(row_bytes, ''::bytea ORDER BY id ASC)\
        ), \
        ''::bytea\
    )";

/// Feed one `limit_hits` or `limit_bytes` row's unambiguous canonical byte encoding into `hasher`,
/// matching [`ROW_BYTES_SQL`] byte-for-byte.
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

/// Encode one row's canonical authenticated byte representation (matching [`ROW_BYTES_SQL`]).
#[must_use]
pub(super) fn encode_row_bytes(
    id: i64,
    key_lookup: &[u8],
    epoch: i64,
    at_ms: i64,
    expires_ms: i64,
    wrapped_key: &[u8],
    sealed_mirror: &[u8],
) -> Vec<u8> {
    let kl_len = u32::try_from(key_lookup.len()).unwrap_or(u32::MAX);
    let wk_len = u32::try_from(wrapped_key.len()).unwrap_or(u32::MAX);
    let sm_len = u32::try_from(sealed_mirror.len()).unwrap_or(u32::MAX);
    let mut buf = Vec::with_capacity(
        8 + 4 + key_lookup.len() + 8 + 8 + 8 + 4 + wrapped_key.len() + 4 + sealed_mirror.len(),
    );
    buf.extend_from_slice(&id.to_be_bytes());
    buf.extend_from_slice(&kl_len.to_be_bytes());
    buf.extend_from_slice(key_lookup);
    buf.extend_from_slice(&epoch.to_be_bytes());
    buf.extend_from_slice(&at_ms.to_be_bytes());
    buf.extend_from_slice(&expires_ms.to_be_bytes());
    buf.extend_from_slice(&wk_len.to_be_bytes());
    buf.extend_from_slice(wrapped_key);
    buf.extend_from_slice(&sm_len.to_be_bytes());
    buf.extend_from_slice(sealed_mirror);
    buf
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

/// One AEAD-verified `limit_hits` (`T = ()`) or `limit_bytes` (`T = u64`) row bound to `sig` and
/// its canonical `raw_bytes` (retained inside [`KeyBucket`] so partial purges and reconciliations
/// immediately rebuild `ordered_digest` and keep the summary fast path active).
#[derive(Clone)]
pub(super) struct VerifiedRow<T: Copy> {
    pub(super) id: i64,
    pub(super) sig: [u8; 32],
    pub(super) raw_bytes: Vec<u8>,
    pub(super) at_ms: i64,
    pub(super) expires_ms: i64,
    pub(super) payload: T,
}

#[derive(Clone)]
struct CachedRow<T: Copy> {
    id: i64,
    sig: [u8; 32],
    raw_bytes: Vec<u8>,
    at_ms: i64,
    expires_ms: i64,
    payload: T,
}

#[derive(Clone)]
struct KeyBucket<T: Copy> {
    keyring_stamp: (u64, u64),
    rows: BTreeMap<i64, CachedRow<T>>,
    max_id: i64,
    /// Incremental SHA-256 over `raw_bytes` in strictly ascending `id` order, rebuilt from
    /// retained `raw_bytes` after partial purges or out-of-order updates.
    streaming_hasher: Option<Sha256>,
    ordered_digest: Option<[u8; 32]>,
}

impl<T: Copy> KeyBucket<T> {
    fn new(keyring_stamp: (u64, u64)) -> Self {
        Self {
            keyring_stamp,
            rows: BTreeMap::new(),
            max_id: 0,
            streaming_hasher: Some(Sha256::new()),
            ordered_digest: None,
        }
    }

    fn rebuild_digest(&mut self) {
        if self.rows.is_empty() {
            self.max_id = 0;
            self.streaming_hasher = Some(Sha256::new());
            self.ordered_digest = None;
            return;
        }
        let mut hasher = Sha256::new();
        for r in self.rows.values() {
            if r.raw_bytes.is_empty() {
                self.streaming_hasher = None;
                self.ordered_digest = None;
                return;
            }
            hasher.update(&r.raw_bytes);
        }
        self.ordered_digest = Some(hasher.clone().finalize().into());
        self.streaming_hasher = Some(hasher);
    }

    fn append_sorted(&mut self, rows: &[VerifiedRow<T>]) -> usize {
        if rows.is_empty() {
            return 0;
        }
        let mut order: Vec<usize> = (0..rows.len()).collect();
        order.sort_unstable_by_key(|&i| rows[i].id);
        let first_id = rows[order[0]].id;
        let strictly_appending = self.rows.is_empty() || first_id > self.max_id;
        let mut added = 0usize;
        let mut prev_id: Option<i64> = None;
        let mut had_dup = false;
        for &idx in &order {
            let r = &rows[idx];
            if prev_id == Some(r.id) {
                had_dup = true;
            }
            prev_id = Some(r.id);
            let cached = CachedRow {
                id: r.id,
                sig: r.sig,
                raw_bytes: r.raw_bytes.clone(),
                at_ms: r.at_ms,
                expires_ms: r.expires_ms,
                payload: r.payload,
            };
            if self.rows.insert(r.id, cached).is_none() {
                added += 1;
            }
        }
        self.max_id = self.rows.keys().next_back().copied().unwrap_or(0);
        if strictly_appending
            && !had_dup
            && let Some(hasher) = self.streaming_hasher.as_mut()
        {
            for &idx in &order {
                let r = &rows[idx];
                if r.raw_bytes.is_empty() {
                    self.streaming_hasher = None;
                    self.ordered_digest = None;
                    return added;
                }
                hasher.update(&r.raw_bytes);
            }
            self.ordered_digest = Some(hasher.clone().finalize().into());
        } else {
            self.rebuild_digest();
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
        if removed > 0 {
            self.max_id = self.rows.keys().next_back().copied().unwrap_or(0);
            self.rebuild_digest();
        }
        removed
    }
}

struct WindowCacheInner<T: Copy> {
    active_stamp: (u64, u64),
    buckets: HashMap<Vec<u8>, KeyBucket<T>>,
    id_to_key: HashMap<i64, Vec<u8>>,
    total_rows: usize,
}

impl<T: Copy> Default for WindowCacheInner<T> {
    fn default() -> Self {
        Self {
            active_stamp: (0, 0),
            buckets: HashMap::new(),
            id_to_key: HashMap::new(),
            total_rows: 0,
        }
    }
}

impl<T: Copy> WindowCacheInner<T> {
    fn clear_all(&mut self) {
        self.buckets.clear();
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
            for id in old.rows.keys() {
                self.id_to_key.remove(id);
            }
            self.total_rows = self.total_rows.saturating_sub(old.rows.len());
        }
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

/// O(1) collision-resistant digest summary of one cached key bucket bound to a live keyring
/// reconciliation stamp.
#[derive(Clone, Copy)]
pub(super) struct BucketDigest {
    pub(super) keyring_stamp: (u64, u64),
    pub(super) max_id: i64,
    pub(super) count: i64,
    pub(super) ordered_digest: [u8; 32],
}

impl<T: Copy> VerifiedWindowCache<T> {
    /// Return the current cached `(max_id, count, ordered_digest)` for `lookup_key` ONLY if
    /// `keyring_stamp` is non-zero, current, matches the bucket's recorded keyring reconciliation
    /// stamp, and the streaming digest is valid.
    pub(super) fn digest(
        &self,
        lookup_key: &[u8],
        keyring_stamp: (u64, u64),
    ) -> Option<BucketDigest> {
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
        let ordered_digest = bucket.ordered_digest?;
        let count = i64::try_from(bucket.rows.len()).ok()?;
        Some(BucketDigest {
            keyring_stamp,
            max_id: bucket.max_id,
            count,
            ordered_digest,
        })
    }

    /// Look up one already-verified row in `lookup_key`'s bucket, returning it ONLY if
    /// `keyring_stamp` is non-zero, current, matches the bucket's reconciliation stamp, AND its
    /// full 32-byte digest matches `sig` byte-for-byte.
    pub(super) fn lookup_matching(
        &self,
        lookup_key: &[u8],
        id: i64,
        sig: &[u8; 32],
        keyring_stamp: (u64, u64),
    ) -> Option<VerifiedRow<T>> {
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
        let row = bucket.rows.get(&id)?;
        if &row.sig == sig {
            Some(VerifiedRow {
                id: row.id,
                sig: row.sig,
                raw_bytes: row.raw_bytes.clone(),
                at_ms: row.at_ms,
                expires_ms: row.expires_ms,
                payload: row.payload,
            })
        } else {
            None
        }
    }

    /// Read all cached `(at_ms, payload)` pairs for `lookup_key` (called only after PostgreSQL
    /// confirmed the bucket's exact `(count, ordered_digest)` matches `id <= max_id` under the
    /// matching live keyring reconciliation stamp).
    pub(super) fn read_rows_matching_digest(
        &self,
        lookup_key: &[u8],
        expected: BucketDigest,
    ) -> Option<Vec<(i64, T)>> {
        if expected.keyring_stamp == (0, 0) {
            return None;
        }
        let guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.active_stamp != expected.keyring_stamp {
            return None;
        }
        let bucket = guard.buckets.get(lookup_key)?;
        let count = i64::try_from(bucket.rows.len()).ok()?;
        if bucket.keyring_stamp != expected.keyring_stamp
            || bucket.max_id != expected.max_id
            || count != expected.count
            || bucket.ordered_digest != Some(expected.ordered_digest)
        {
            return None;
        }
        Some(bucket.rows.values().map(|r| (r.at_ms, r.payload)).collect())
    }

    /// Append newly committed or newly verified rows into `lookup_key`'s bucket under
    /// `keyring_stamp`, strictly respecting [`MAX_CACHED_ROWS`]. Sweeps stale-stamp buckets on
    /// stamp advancement and ignores stale or `(0, 0)` stamps.
    pub(super) fn insert_rows(
        &self,
        lookup_key: &[u8],
        rows: &[VerifiedRow<T>],
        keyring_stamp: (u64, u64),
    ) {
        if rows.is_empty() {
            return;
        }
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.sync_stamp(keyring_stamp) {
            return;
        }
        let existing_len = guard.buckets.get(lookup_key).map_or(0, |b| b.rows.len());
        if existing_len.saturating_add(rows.len()) > MAX_CACHED_ROWS {
            guard.remove_bucket(lookup_key);
            return;
        }
        guard.make_room(rows.len(), lookup_key);
        if guard.total_rows.saturating_add(rows.len()) > MAX_CACHED_ROWS {
            return;
        }
        let key_owned = lookup_key.to_vec();
        let added = {
            let bucket = guard
                .buckets
                .entry(key_owned.clone())
                .or_insert_with(|| KeyBucket::new(keyring_stamp));
            bucket.append_sorted(rows)
        };
        for r in rows {
            guard.id_to_key.insert(r.id, key_owned.clone());
        }
        guard.total_rows = guard.total_rows.saturating_add(added);
    }

    /// Replace `lookup_key`'s bucket with a complete verified snapshot bound to `keyring_stamp`.
    /// Drops `lookup_key`'s bucket when `rows` is empty (never retaining empty map entries) or when
    /// `rows.len() > MAX_CACHED_ROWS`, and sweeps stale-stamp buckets on stamp advancement.
    pub(super) fn replace_key(
        &self,
        lookup_key: &[u8],
        rows: &[VerifiedRow<T>],
        keyring_stamp: (u64, u64),
    ) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.sync_stamp(keyring_stamp) {
            return;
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
        let mut bucket = KeyBucket::new(keyring_stamp);
        let added = bucket.append_sorted(rows);
        for r in rows {
            guard.id_to_key.insert(r.id, key_owned.clone());
        }
        guard.buckets.insert(key_owned, bucket);
        guard.total_rows = guard.total_rows.saturating_add(added);
    }

    /// Locate affected buckets in expected `O(|ids|)` via `id_to_key`, then remove the purged IDs
    /// and rebuild `ordered_digest` only for buckets that actually lost rows.
    pub(super) fn remove_purged_ids(&self, ids: &[i64]) {
        if ids.is_empty() {
            return;
        }
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut by_bucket: HashMap<Vec<u8>, Vec<i64>> = HashMap::new();
        for &id in ids {
            if let Some(key) = guard.id_to_key.remove(&id) {
                by_bucket.entry(key).or_default().push(id);
            }
        }
        for (key, bucket_ids) in by_bucket {
            let (removed, empty_after) = if let Some(bucket) = guard.buckets.get_mut(&key) {
                let removed = bucket.remove_ids(&bucket_ids);
                (removed, bucket.rows.is_empty())
            } else {
                (0, false)
            };
            guard.total_rows = guard.total_rows.saturating_sub(removed);
            if empty_after {
                guard.buckets.remove(&key);
            }
        }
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

// ---------------------------------------------------------------------------
// 2-phase linearizable `bytes_admit` coalescer (`StateClockMode::Database`)
// ---------------------------------------------------------------------------

type AdmitKey = (String, u64, i64);

enum AdmitTurn {
    Done(StateResult<Admission>),
    Lead(Vec<SyncSender<AdmitTurn>>),
}

#[derive(Default)]
struct AdmitSlot {
    next_waiters: Vec<SyncSender<AdmitTurn>>,
}

type AdmitMap = Arc<Mutex<HashMap<AdmitKey, AdmitSlot>>>;

/// 2-phase linearizable round coalescer for `bytes_admit` in `StateClockMode::Database`.
///
/// A caller arriving while a leader's `REPEATABLE READ` snapshot is already in flight NEVER
/// receives that earlier snapshot's answer; instead it joins `next_waiters` and is served by a
/// subsequent leader whose snapshot begins strictly AFTER all waiters in that round arrived.
#[derive(Clone, Default)]
pub(super) struct AdmitCoalescer {
    slots: AdmitMap,
}

struct AdmitLeadGuard<'a> {
    slots: &'a AdmitMap,
    key: &'a AdmitKey,
    followers: Vec<SyncSender<AdmitTurn>>,
    finished: bool,
}

fn handoff_or_remove_admit(slots: &AdmitMap, key: &AdmitKey) {
    loop {
        let next = {
            let mut map = slots
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some(slot) = map.get_mut(key) else {
                return;
            };
            let next = std::mem::take(&mut slot.next_waiters);
            if next.is_empty() {
                map.remove(key);
                return;
            }
            next
        };
        for i in 0..next.len() {
            if next[i]
                .send(AdmitTurn::Lead(next[i + 1..].to_vec()))
                .is_ok()
            {
                return;
            }
        }
    }
}

impl Drop for AdmitLeadGuard<'_> {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let err = StateError::Unavailable {
            store: STORE,
            message: "bytes_admit leader exited unexpectedly".to_owned(),
            retryable: true,
        };
        for tx in self.followers.drain(..) {
            let _ = tx.send(AdmitTurn::Done(Err(err.clone())));
        }
        handoff_or_remove_admit(self.slots, self.key);
    }
}

impl AdmitCoalescer {
    pub(super) fn run(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        eval: impl FnOnce() -> StateResult<Admission>,
    ) -> StateResult<Admission> {
        let admit_key = (key.to_owned(), limit, window_ms);
        let followers = {
            let mut map = self
                .slots
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(slot) = map.get_mut(&admit_key) {
                let (tx, rx) = mpsc::sync_channel(1);
                slot.next_waiters.push(tx);
                drop(map);
                match rx.recv() {
                    Ok(AdmitTurn::Done(res)) => return res,
                    Ok(AdmitTurn::Lead(followers)) => followers,
                    Err(_) => {
                        return Err(StateError::Unavailable {
                            store: STORE,
                            message: "bytes_admit leader exited without replying".to_owned(),
                            retryable: true,
                        });
                    }
                }
            } else {
                map.insert(admit_key.clone(), AdmitSlot::default());
                Vec::new()
            }
        };

        let mut guard = AdmitLeadGuard {
            slots: &self.slots,
            key: &admit_key,
            followers,
            finished: false,
        };
        let res = eval();
        for tx in guard.followers.drain(..) {
            let _ = tx.send(AdmitTurn::Done(res.clone()));
        }
        guard.finished = true;
        handoff_or_remove_admit(&self.slots, &admit_key);
        res
    }
}

// ---------------------------------------------------------------------------
// Starvation-free 1-batch-per-drainer `BytesAddQueue`
// ---------------------------------------------------------------------------

pub(super) struct BytesAddItem {
    pub(super) key: String,
    pub(super) bytes: u64,
    pub(super) window_ms: i64,
    pub(super) now_ms: i64,
    pub(super) reply: SyncSender<BytesAddWait>,
}

pub(super) enum BytesAddWait {
    Done(StateResult<()>),
    BecomeDrainer(Box<BytesAddItem>),
}

#[derive(Default)]
struct BytesAddQueueInner {
    waiting: VecDeque<BytesAddItem>,
    draining: bool,
}

#[derive(Clone, Default)]
pub(super) struct BytesAddQueue {
    inner: Arc<Mutex<BytesAddQueueInner>>,
}

struct BytesAddDrainGuard<'a> {
    inner: &'a Mutex<BytesAddQueueInner>,
    finished: bool,
}

fn handoff_or_finish_bytes_add(inner: &Mutex<BytesAddQueueInner>) {
    loop {
        let next_item = {
            let mut q = inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(item) = q.waiting.pop_front() {
                Some(item)
            } else {
                q.draining = false;
                None
            }
        };
        let Some(item) = next_item else {
            return;
        };
        let tx = item.reply.clone();
        if tx.send(BytesAddWait::BecomeDrainer(Box::new(item))).is_ok() {
            return;
        }
    }
}

impl Drop for BytesAddDrainGuard<'_> {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        handoff_or_finish_bytes_add(self.inner);
    }
}

impl BytesAddQueue {
    pub(super) fn enqueue_and_run(
        &self,
        key: String,
        bytes: u64,
        window_ms: i64,
        now_ms: i64,
        flush_batch: impl FnOnce(Vec<BytesAddItem>),
    ) -> StateResult<()> {
        let (tx, rx) = mpsc::sync_channel(1);
        let item = BytesAddItem {
            key,
            bytes,
            window_ms,
            now_ms,
            reply: tx,
        };
        let lead_item = {
            let mut q = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if q.draining {
                q.waiting.push_back(item);
                None
            } else {
                q.draining = true;
                Some(item)
            }
        };

        let my_lead_item = match lead_item {
            Some(first) => first,
            None => match rx.recv() {
                Ok(BytesAddWait::Done(res)) => return res,
                Ok(BytesAddWait::BecomeDrainer(item)) => *item,
                Err(_) => {
                    return Err(StateError::Unavailable {
                        store: STORE,
                        message: "bytes_add drainer exited without replying".to_owned(),
                        retryable: true,
                    });
                }
            },
        };

        let mut guard = BytesAddDrainGuard {
            inner: &self.inner,
            finished: false,
        };
        let mut batch = Vec::with_capacity(BYTES_ADD_BATCH);
        batch.push(my_lead_item);
        {
            let mut q = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let extra = q.waiting.len().min(BYTES_ADD_BATCH.saturating_sub(1));
            batch.extend(q.waiting.drain(..extra));
        }
        flush_batch(batch);
        guard.finished = true;
        handoff_or_finish_bytes_add(&self.inner);

        match rx.recv() {
            Ok(BytesAddWait::Done(res)) => res,
            Ok(BytesAddWait::BecomeDrainer(_)) | Err(_) => Err(StateError::Unavailable {
                store: STORE,
                message: "bytes_add drainer exited without replying".to_owned(),
                retryable: true,
            }),
        }
    }
}

/// Coalesce same-`(key, window_ms)` charges within a single `StateClockMode::Database` batch
/// using checked `i64` addition, spilling to a new same-timestamp row on overflow so acknowledged
/// bytes are never discarded from persisted state or `snapshot_rows()`.
pub(super) fn coalesce_database_bytes_add(
    items: Vec<(String, i64, i64, i64)>,
) -> Vec<(String, i64, i64, i64)> {
    if items.len() <= 1 {
        return items;
    }
    let mut open_idx: HashMap<(String, i64), usize> = HashMap::new();
    let mut out: Vec<(String, i64, i64, i64)> = Vec::with_capacity(items.len());
    for (key, amount, window_ms, _) in items {
        let k = (key.clone(), window_ms);
        if let Some(&idx) = open_idx.get(&k)
            && let Some(summed) = out[idx].1.checked_add(amount)
        {
            out[idx].1 = summed;
        } else {
            let idx = out.len();
            out.push((key, amount, window_ms, 0));
            open_idx.insert(k, idx);
        }
    }
    out
}

/// Convert raw `bytea` returned by PostgreSQL `pg_catalog.sha256(...)` into `[u8; 32]`.
pub(super) fn parse_sig_bytes(raw: &[u8]) -> Result<[u8; 32], StoreError> {
    <[u8; 32]>::try_from(raw).map_err(|_| {
        StoreError::Corrupt(format!(
            "unexpected sha256 digest length {} in limit table",
            raw.len()
        ))
    })
}

pub(super) struct LimitInsertCols {
    pub(super) ids: Vec<i64>,
    pub(super) lookups: Vec<Vec<u8>>,
    pub(super) epochs: Vec<i64>,
    pub(super) ats: Vec<i64>,
    pub(super) exps: Vec<i64>,
    pub(super) wrapped_keys: Vec<Vec<u8>>,
    pub(super) sealed_mirrors: Vec<Vec<u8>>,
    pub(super) sealed_keys: Vec<Vec<u8>>,
}

impl LimitInsertCols {
    pub(super) fn with_capacity(n: usize) -> Self {
        Self {
            ids: Vec::with_capacity(n),
            lookups: Vec::with_capacity(n),
            epochs: Vec::with_capacity(n),
            ats: Vec::with_capacity(n),
            exps: Vec::with_capacity(n),
            wrapped_keys: Vec::with_capacity(n),
            sealed_mirrors: Vec::with_capacity(n),
            sealed_keys: Vec::with_capacity(n),
        }
    }
}

/// Evaluate sliding-window hit admission against verified persisted timestamps and in-batch
/// pending timestamps at `eff_now`, matching SQLite's exact `retry_after_ms` calculation.
#[must_use]
pub(super) fn eval_hit_admission(
    db_ats: &[i64],
    pending_ats: &[i64],
    limit_i64: i64,
    window_ms: i64,
    eff_now: i64,
) -> Admission {
    let since = eff_now.saturating_sub(window_ms);
    let in_window_count = db_ats.iter().filter(|&&t| t > since).count()
        + pending_ats.iter().filter(|&&t| t > since).count();
    let counted = i64::try_from(in_window_count).unwrap_or(i64::MAX);
    if counted < limit_i64 {
        return Admission::Allowed;
    }
    let holding = if limit_i64 <= 0 {
        None
    } else {
        let mut live: Vec<i64> = db_ats
            .iter()
            .chain(pending_ats.iter())
            .copied()
            .filter(|&t| t > since)
            .collect();
        live.sort_unstable();
        usize::try_from(counted - limit_i64)
            .ok()
            .and_then(|idx| live.get(idx).copied())
    };
    let leaves = holding.unwrap_or(eff_now).saturating_add(window_ms);
    Admission::Refused {
        retry_after_ms: leaves.saturating_sub(eff_now).max(1),
    }
}

/// Evaluate sliding-window byte admission against verified `(at_ms, amount)` samples at `eff_now`,
/// matching SQLite's exact saturating `i64` sum and `retry_after_ms` calculation.
#[must_use]
pub(super) fn eval_bytes_admission(
    verified: &[(i64, u64)],
    limit_i64: i64,
    window_ms: i64,
    eff_now: i64,
) -> Admission {
    let since = eff_now.saturating_sub(window_ms);
    let mut active: Vec<(i64, i64)> = Vec::new();
    for &(at_ms, amount) in verified {
        if at_ms > since {
            active.push((at_ms, i64::try_from(amount).unwrap_or(i64::MAX)));
        }
    }
    active.sort_unstable_by_key(|&(at, _)| at);
    let mut total: i64 = active
        .iter()
        .fold(0, |sum, (_, amount)| sum.saturating_add(*amount));
    if total < limit_i64 {
        return Admission::Allowed;
    }

    let mut leaves = eff_now.saturating_add(window_ms);
    for (at, amount) in &active {
        total = total.saturating_sub(*amount);
        if total < limit_i64 {
            leaves = at.saturating_add(window_ms);
            break;
        }
    }
    Admission::Refused {
        retry_after_ms: leaves.saturating_sub(eff_now).max(1),
    }
}

/// Resolve a `Database`-clock admission bracket `[clock_before_ms, clock_after_ms]` spanning a
/// `REPEATABLE READ` snapshot (`clock_before_ms <= T_snap <= clock_after_ms`).
///
/// Requires the FULL `Admission` (including `retry_after_ms`) to agree at both endpoints:
/// - Since `active(clock_after_ms) ⊆ active(T_snap) ⊆ active(clock_before_ms)` and the
///   refusal-holding `leaves` timestamp is invariant across `[clock_before_ms, clock_after_ms]`
///   whenever `after` is `Refused`, `before == after` holds iff `eval(T_snap) == before == after`
///   for the full `Admission` (either `Allowed`, same millisecond `clock_before_ms == clock_after_ms`,
///   or both clamped to `retry_after_ms == 1`).
/// - Whenever `before != after` (e.g., an expiry boundary fell inside the bracket or
///   `retry_after_ms` shifted across a millisecond tick, which could otherwise report a delay
///   that was invalid at every instant during a concurrent peer write) or the host clock stepped
///   backward (`clock_before_ms > clock_after_ms`), return `None` so the caller rolls back and
///   retries with a fresh snapshot.
#[must_use]
pub(super) fn resolve_bracket_admission(
    clock_before_ms: i64,
    clock_after_ms: i64,
    before: Admission,
    after: Admission,
) -> Option<Admission> {
    if clock_before_ms > clock_after_ms {
        return None;
    }
    (before == after).then_some(after)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use super::*;

    const STAMP_A: (u64, u64) = (1, 1);
    const STAMP_B: (u64, u64) = (1, 2);

    #[test]
    fn cache_rejects_oversized_single_batch_instead_of_exceeding_cap() {
        let cache = VerifiedWindowCache::<u64>::default();
        let big: Vec<VerifiedRow<u64>> = (1..=(MAX_CACHED_ROWS + 10) as i64)
            .map(|id| {
                let raw_bytes = encode_row_bytes(id, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]);
                let sig = compute_row_sig(id, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]);
                VerifiedRow {
                    id,
                    sig,
                    raw_bytes,
                    at_ms: 100,
                    expires_ms: 200,
                    payload: 10,
                }
            })
            .collect();
        cache.replace_key(b"huge", &big, STAMP_A);
        assert!(
            cache.digest(b"huge", STAMP_A).is_none(),
            "oversized key must not be cached"
        );
        let guard = cache.inner.lock().unwrap();
        assert_eq!(guard.total_rows, 0);
        assert!(guard.id_to_key.is_empty());
    }

    #[test]
    fn replace_key_empty_drops_bucket_and_never_grows_map() {
        let cache = VerifiedWindowCache::<u64>::default();
        let raw_bytes = encode_row_bytes(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]);
        let row = VerifiedRow {
            id: 1,
            sig: compute_row_sig(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]),
            raw_bytes,
            at_ms: 100,
            expires_ms: 200,
            payload: 10,
        };
        cache.replace_key(b"live", &[row], STAMP_A);
        assert!(cache.digest(b"live", STAMP_A).is_some());
        cache.replace_key(b"live", &[], STAMP_A);
        assert!(cache.digest(b"live", STAMP_A).is_none());
        for i in 0..1_000 {
            cache.replace_key(format!("empty-{i}").as_bytes(), &[], STAMP_A);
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
    fn ordered_digest_distinguishes_coordinated_two_row_cancellation() {
        let cache_a = VerifiedWindowCache::<u64>::default();
        let cache_b = VerifiedWindowCache::<u64>::default();
        let r1 = vec![0x11u8; 32];
        let r2 = vec![0x22u8; 32];
        let mut t1 = r1.clone();
        let mut t2 = r2.clone();
        for byte in &mut t1 {
            *byte ^= 0xaa;
        }
        for byte in &mut t2 {
            *byte ^= 0xaa;
        }
        cache_a.replace_key(
            b"k",
            &[
                VerifiedRow {
                    id: 1,
                    sig: [0x11; 32],
                    raw_bytes: r1,
                    at_ms: 100,
                    expires_ms: 200,
                    payload: 10,
                },
                VerifiedRow {
                    id: 2,
                    sig: [0x22; 32],
                    raw_bytes: r2,
                    at_ms: 101,
                    expires_ms: 201,
                    payload: 20,
                },
            ],
            STAMP_A,
        );
        cache_b.replace_key(
            b"k",
            &[
                VerifiedRow {
                    id: 1,
                    sig: [0xbb; 32],
                    raw_bytes: t1,
                    at_ms: 100,
                    expires_ms: 200,
                    payload: 10,
                },
                VerifiedRow {
                    id: 2,
                    sig: [0x88; 32],
                    raw_bytes: t2,
                    at_ms: 101,
                    expires_ms: 201,
                    payload: 20,
                },
            ],
            STAMP_A,
        );
        let da = cache_a.digest(b"k", STAMP_A).expect("digest a");
        let db = cache_b.digest(b"k", STAMP_A).expect("digest b");
        assert_eq!(da.max_id, db.max_id);
        assert_eq!(da.count, db.count);
        assert_ne!(
            da.ordered_digest, db.ordered_digest,
            "coordinated two-row modifications must change ordered_digest"
        );
    }

    #[test]
    fn keyring_stamp_change_sweeps_stale_buckets_and_rejects_old_stamp() {
        let cache = VerifiedWindowCache::<u64>::default();
        let raw_bytes = encode_row_bytes(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]);
        let sig = compute_row_sig(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]);
        let row = VerifiedRow {
            id: 1,
            sig,
            raw_bytes,
            at_ms: 100,
            expires_ms: 200,
            payload: 10,
        };
        cache.replace_key(b"k1", std::slice::from_ref(&row), STAMP_A);
        cache.replace_key(b"k2", std::slice::from_ref(&row), STAMP_A);
        let d_a = cache.digest(b"k1", STAMP_A).expect("warm under STAMP_A");
        assert!(cache.read_rows_matching_digest(b"k1", d_a).is_some());
        assert!(cache.lookup_matching(b"k1", 1, &sig, STAMP_A).is_some());

        // Advancing to STAMP_B sweeps every STAMP_A bucket immediately and refuses stale inserts.
        assert!(cache.digest(b"k1", STAMP_B).is_none());
        assert!(cache.lookup_matching(b"k2", 1, &sig, STAMP_B).is_none());
        {
            let guard = cache.inner.lock().unwrap();
            assert!(
                guard.buckets.is_empty(),
                "stale-stamp buckets must be swept on stamp advance"
            );
            assert!(guard.id_to_key.is_empty());
            assert_eq!(guard.total_rows, 0);
        }
        cache.insert_rows(b"k1", &[row], STAMP_A);
        assert!(
            cache.digest(b"k1", STAMP_A).is_none(),
            "stale stamp must not repopulate cache"
        );
        assert!(cache.digest(b"k1", (0, 0)).is_none());
        assert!(cache.lookup_matching(b"k1", 1, &sig, (0, 0)).is_none());
    }

    #[test]
    fn partial_purge_and_reconciliation_keep_ordered_digest_active() {
        let cache = VerifiedWindowCache::<u64>::default();
        let rb1 = encode_row_bytes(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]);
        let rb2 = encode_row_bytes(2, &[1; 32], 1, 105, 205, &[4; 16], &[5; 16]);
        let r1 = VerifiedRow {
            id: 1,
            sig: compute_row_sig(1, &[1; 32], 1, 100, 200, &[2; 16], &[3; 16]),
            raw_bytes: rb1,
            at_ms: 100,
            expires_ms: 200,
            payload: 10,
        };
        let r2 = VerifiedRow {
            id: 2,
            sig: compute_row_sig(2, &[1; 32], 1, 105, 205, &[4; 16], &[5; 16]),
            raw_bytes: rb2.clone(),
            at_ms: 105,
            expires_ms: 205,
            payload: 20,
        };
        cache.replace_key(b"busy", &[r1, r2.clone()], STAMP_A);
        cache.remove_purged_ids(&[1, 999]);

        let expected_digest: [u8; 32] = Sha256::digest(&rb2).into();
        let after_purge = cache
            .digest(b"busy", STAMP_A)
            .expect("partial purge must immediately rebuild ordered_digest");
        assert_eq!(after_purge.count, 1);
        assert_eq!(after_purge.max_id, 2);
        assert_eq!(after_purge.ordered_digest, expected_digest);

        let survivor = cache
            .lookup_matching(b"busy", 2, &r2.sig, STAMP_A)
            .expect("survivor lookup");
        assert!(!survivor.raw_bytes.is_empty());
        cache.replace_key(b"busy", &[survivor], STAMP_A);
        let after_reconcile = cache
            .digest(b"busy", STAMP_A)
            .expect("post-reconcile bucket must retain ordered_digest");
        assert_eq!(after_reconcile.ordered_digest, expected_digest);

        // Purging the last row removes the empty bucket and cleans `id_to_key`.
        cache.remove_purged_ids(&[2]);
        let guard = cache.inner.lock().unwrap();
        assert!(guard.buckets.is_empty());
        assert!(guard.id_to_key.is_empty());
        assert_eq!(guard.total_rows, 0);
    }

    #[test]
    fn coalesce_database_bytes_add_spills_new_row_on_i64_overflow() {
        let out = coalesce_database_bytes_add(vec![
            ("k".to_owned(), i64::MAX, 60_000, 0),
            ("k".to_owned(), 1, 60_000, 0),
            ("k".to_owned(), 5, 60_000, 0),
            ("other".to_owned(), 10, 60_000, 0),
        ]);
        assert_eq!(
            out,
            vec![
                ("k".to_owned(), i64::MAX, 60_000, 0),
                ("k".to_owned(), 6, 60_000, 0),
                ("other".to_owned(), 10, 60_000, 0),
            ]
        );
    }

    #[test]
    fn bracket_admission_requires_exact_agreement_on_full_admission_including_retry_after() {
        let refused_50 = Admission::Refused { retry_after_ms: 50 };
        let refused_40 = Admission::Refused { retry_after_ms: 40 };
        let refused_1 = Admission::Refused { retry_after_ms: 1 };
        assert_eq!(
            resolve_bracket_admission(100, 105, Admission::Allowed, Admission::Allowed),
            Some(Admission::Allowed)
        );
        assert_eq!(
            resolve_bracket_admission(100, 100, refused_50, refused_50),
            Some(refused_50)
        );
        assert_eq!(
            resolve_bracket_admission(100, 101, refused_1, refused_1),
            Some(refused_1)
        );
        // Distinct `retry_after_ms` across `[100, 110]` (e.g. snapshot at 100 saw expiry 150 while
        // peer wrote expiry 201 at 101): must return None rather than a hybrid 40 ms delay.
        assert_eq!(
            resolve_bracket_admission(100, 110, refused_50, refused_40),
            None
        );
        // Expiry boundary fell inside [100, 105]: must return None so caller retries.
        assert_eq!(
            resolve_bracket_admission(100, 105, refused_50, Admission::Allowed),
            None
        );
        // Backward host clock jump: must return None so caller retries.
        assert_eq!(
            resolve_bracket_admission(105, 100, Admission::Allowed, Admission::Allowed),
            None
        );
    }

    #[test]
    fn admit_coalescer_recovers_after_leader_panic_and_serves_next_waiters() {
        let coalescer = AdmitCoalescer::default();
        let (entered_tx, entered_rx) = mpsc::sync_channel::<()>(1);
        let (panic_tx, panic_rx) = mpsc::sync_channel::<()>(1);

        let c1 = coalescer.clone();
        let leader = std::thread::spawn(move || {
            c1.run("k", 10, 1_000, || {
                entered_tx.send(()).unwrap();
                panic_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                panic!("simulated leader unwind");
            })
        });
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("leader entered eval");

        // Enqueue two next-round waiters deterministically while leader is inside eval.
        let c2 = coalescer.clone();
        let c3 = coalescer.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let calls2 = Arc::clone(&calls);
        let calls3 = Arc::clone(&calls);
        let w1 = std::thread::spawn(move || {
            c2.run("k", 10, 1_000, || {
                calls2.fetch_add(1, Ordering::SeqCst);
                Ok(Admission::Allowed)
            })
        });
        let w2 = std::thread::spawn(move || {
            c3.run("k", 10, 1_000, || {
                calls3.fetch_add(1, Ordering::SeqCst);
                Ok(Admission::Allowed)
            })
        });

        // Wait until both waiters are registered in `next_waiters` before unwinding leader.
        let key = ("k".to_owned(), 10_u64, 1_000_i64);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if coalescer
                .slots
                .lock()
                .unwrap()
                .get(&key)
                .is_some_and(|s| s.next_waiters.len() == 2)
            {
                break;
            }
            std::thread::yield_now();
        }
        assert_eq!(
            coalescer
                .slots
                .lock()
                .unwrap()
                .get(&key)
                .unwrap()
                .next_waiters
                .len(),
            2
        );

        // Trigger leader panic; AdmitLeadGuard::drop must hand leadership to w1/w2 without deadlock.
        panic_tx.send(()).unwrap();
        assert!(leader.join().is_err(), "leader thread must panic");
        assert_eq!(w1.join().unwrap().unwrap(), Admission::Allowed);
        assert_eq!(w2.join().unwrap().unwrap(), Admission::Allowed);
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "second round must coalesce both waiters into one eval"
        );
        assert!(
            coalescer.slots.lock().unwrap().is_empty(),
            "slot must be removed once waiters finish"
        );

        // Also verify a subsequent call after panic runs cleanly on an empty slot.
        assert_eq!(
            coalescer
                .run("k", 10, 1_000, || Ok(Admission::Allowed))
                .unwrap(),
            Admission::Allowed
        );
    }

    #[test]
    fn bytes_add_queue_recovers_after_drainer_panic_across_multiple_batches() {
        let queue = BytesAddQueue::default();
        let (entered_tx, entered_rx) = mpsc::sync_channel::<()>(1);
        let (panic_tx, panic_rx) = mpsc::sync_channel::<()>(1);

        // Drainer 1 takes batch 1 (its own item) and pauses inside flush_batch.
        let q1 = queue.clone();
        let drainer1 = std::thread::spawn(move || {
            q1.enqueue_and_run("k".to_owned(), 1, 1_000, 10, |_batch| {
                entered_tx.send(()).unwrap();
                panic_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                panic!("simulated drainer unwind");
            })
        });
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("drainer 1 entered flush");

        // Enqueue `BYTES_ADD_BATCH + 2` waiters (spans two full batches after drainer 1 panics).
        let total_waiters = BYTES_ADD_BATCH + 2;
        let flushed_items = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::with_capacity(total_waiters);
        for i in 0..total_waiters {
            let q = queue.clone();
            let flushed = Arc::clone(&flushed_items);
            handles.push(std::thread::spawn(move || {
                q.enqueue_and_run(format!("k-{i}"), 1, 1_000, 10, |batch| {
                    flushed.fetch_add(batch.len(), Ordering::SeqCst);
                    for item in batch {
                        let _ = item.reply.send(BytesAddWait::Done(Ok(())));
                    }
                })
            }));
        }

        // Wait until all `total_waiters` are enqueued behind drainer 1.
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if queue.inner.lock().unwrap().waiting.len() == total_waiters {
                break;
            }
            std::thread::yield_now();
        }
        assert_eq!(queue.inner.lock().unwrap().waiting.len(), total_waiters);

        // Panic drainer 1; BytesAddDrainGuard::drop must hand off to waiter 0, who drains batch 1
        // (`BYTES_ADD_BATCH` items) and hands off to the remaining 2 items in batch 2.
        panic_tx.send(()).unwrap();
        assert!(drainer1.join().is_err(), "drainer 1 must panic");

        for h in handles {
            assert!(
                h.join().unwrap().is_ok(),
                "all waiters across both post-panic batches must succeed"
            );
        }
        assert_eq!(flushed_items.load(Ordering::SeqCst), total_waiters);
        {
            let q = queue.inner.lock().unwrap();
            assert!(!q.draining, "draining flag must clear after final batch");
            assert!(q.waiting.is_empty());
        }
    }
}
