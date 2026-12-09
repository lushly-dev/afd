//! PostgreSQL sealed sliding-window [`LimitStore`] (phase 6 specification, sections 3.1, 5.3
//! and 5.4).

use std::collections::{BTreeSet, HashMap};
use std::fmt;
#[cfg(feature = "testkit")]
use std::sync::Arc;
#[cfg(feature = "testkit")]
use std::sync::atomic::{AtomicUsize, Ordering};

use tokio_postgres::types::Type;
use umbel_store::StoreError;
use umbel_store::state::{Admission, LimitStore, StateResult};

use crate::error::map_pg_error;
use crate::seal::{LookupDomain, PaddingBucket, encode_hex};
use crate::tx::{TxAccess, TxMode, begin_limit_read_tx, begin_limit_write_tx};

use super::limits_batch::{
    AdmitCoalescer, BytesAddItem, BytesAddQueue, BytesAddWait, LimitInsertCols, PurgedRows,
    coalesce_database_bytes_add, delete_verified_purge_candidates, eval_bytes_admission,
    eval_hit_admission, insert_limit_rows_and_scan_purge, resolve_bracket_admission,
    verify_byte_row, verify_hit_row,
};
use super::limits_cache::{
    BucketDeleteGens, FastPathRead, PgSnapshot, VerifiedRow, VerifiedWindowCache,
    candidate_buckets, compute_row_sig, parse_xid_text,
};
use super::limits_commit::MarkerCaches;
use super::mirrors::{LimitByteMirror, LimitHitMirror};
use super::{
    PgStateContext, StateClockMode, effective_now_tx, map_store_to_state, seal_state_row,
    share_state_head, state_key_candidates,
};

pub(super) const STORE: &str = "limits";
pub(super) const HITS_TABLE: &str = "limit_hits";
pub(super) const BYTES_TABLE: &str = "limit_bytes";
const HITS_TABLE_KIND: i16 = 1;
const BYTES_TABLE_KIND: i16 = 2;
const PURGE_BATCH: i64 = 64;
/// Maximum bracket/rotation retry attempts for `bytes_admit_uncached` before returning `Busy`.
const MAX_ADMIT_RETRIES: u32 = 64;
/// Maximum wall-clock retry budget for `bytes_admit_uncached` bracket/rotation retries.
const MAX_ADMIT_RETRY_WINDOW: std::time::Duration = std::time::Duration::from_secs(2);

#[cfg(feature = "testkit")]
type AfterHitCommitHook = Arc<dyn Fn() -> Result<(), StoreError> + Send + Sync>;

struct PendingHitInsert {
    key_str: String,
    cur_lookup: Vec<u8>,
    eff_now: i64,
    exp: i64,
}

struct DecideOutcome {
    decided: Vec<Admission>,
    effective_xid: u64,
    committed_by_key: HashMap<Vec<u8>, Vec<VerifiedRow<()>>>,
    purged: PurgedRows,
}

#[cfg(feature = "testkit")]
#[derive(Default)]
struct WindowVerifyCounters {
    verify_rows: AtomicUsize,
    digest_fast_path_hits: AtomicUsize,
    reconcile_fallbacks: AtomicUsize,
    fast_path_delta_rows: AtomicUsize,
    reconcile_rows_scanned: AtomicUsize,
    /// `synchronous_commit` in effect in the last rate-limit write transaction (D244).
    last_sync_commit: std::sync::Mutex<Option<String>>,
}

#[cfg(feature = "testkit")]
impl WindowVerifyCounters {
    fn record_sync_commit(&self, setting: String) {
        *self
            .last_sync_commit
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(setting);
    }
}

struct LoadedWindow<T> {
    rows: Vec<(i64, T)>,
    /// Calling transaction's own assigned XID (from `pg_current_xact_id_if_assigned()`), if any.
    own_xid: u64,
    /// Per-bucket `limit_delete_gen` counters observed when this transaction loaded the window.
    delete_gens: BucketDeleteGens,
    /// Snapshot and per-bucket `limit_delete_gen` observed when the window had zero rows, allowing
    /// `decide()` to seed a complete cache bucket immediately after committing the first hit.
    empty_origin: Option<(PgSnapshot, BucketDeleteGens)>,
}

/// PostgreSQL-backed [`LimitStore`] storing sealed request and byte samples in `limit_hits` and
/// `limit_bytes`.
#[derive(Clone)]
pub struct PgLimitStore {
    pub(super) ctx: PgStateContext,
    /// Per-key verified row caches for `limit_hits` and `limit_bytes`, bound to trigger-stamped
    /// `write_xid`, `pg_current_snapshot()`, `limit_delete_gen`, the live keyring reconciliation
    /// stamp and the server start marker they were filled under (D244). Each transaction takes
    /// its handles from [`MarkerCaches::for_marker`] with the marker its setup query read.
    pub(super) caches: MarkerCaches,
    /// Starvation-free 1-batch-per-drainer queue for `bytes_add` writes.
    bytes_queue: BytesAddQueue,
    /// 2-phase linearizable round coalescer for `bytes_admit` in `StateClockMode::Database`.
    admit_coalescer: AdmitCoalescer,
    #[cfg(feature = "testkit")]
    read_tx_after_begin_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(feature = "testkit")]
    before_bytes_window_load_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    #[cfg(feature = "testkit")]
    after_hit_commit_hook: Option<AfterHitCommitHook>,
    #[cfg(feature = "testkit")]
    counters: Arc<WindowVerifyCounters>,
}

impl fmt::Debug for PgLimitStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgLimitStore")
            .field("schema", &self.ctx.schema().as_str())
            .finish_non_exhaustive()
    }
}

impl PgLimitStore {
    /// Create a [`PgLimitStore`] backed by `ctx`.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self {
            ctx,
            caches: MarkerCaches::default(),
            bytes_queue: BytesAddQueue::default(),
            admit_coalescer: AdmitCoalescer::default(),
            #[cfg(feature = "testkit")]
            read_tx_after_begin_hook: None,
            #[cfg(feature = "testkit")]
            before_bytes_window_load_hook: None,
            #[cfg(feature = "testkit")]
            after_hit_commit_hook: None,
            #[cfg(feature = "testkit")]
            counters: Arc::new(WindowVerifyCounters::default()),
        }
    }

    /// Testkit hook invoked between `BEGIN REPEATABLE READ` and the first snapshot-establishing
    /// `SELECT` inside `bytes_admit`.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_read_tx_after_begin_hook(mut self, hook: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.read_tx_after_begin_hook = Some(hook);
        self
    }

    /// Testkit hook invoked inside `bytes_admit` AFTER the `REPEATABLE READ` snapshot is
    /// established and BEFORE `load_verified_window` reads `bytes_cache`.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_before_bytes_window_load_hook(mut self, hook: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.before_bytes_window_load_hook = Some(hook);
        self
    }

    /// Testkit hook invoked inside `decide()` immediately after durable `tx.commit()` and BEFORE
    /// updating `hits_cache`. Returning `Ok(())` lets tests pause between commit and cache update;
    /// returning `Err(e)` simulates a client-side commit error after the server committed.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn with_after_hit_commit_hook(mut self, hook: AfterHitCommitHook) -> Self {
        self.after_hit_commit_hook = Some(hook);
        self
    }

    /// Testkit observability: the `synchronous_commit` in effect in the last `limit_hits` or
    /// `limit_bytes` write transaction (D244 sets it to `off` for that transaction only).
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn last_synchronous_commit(&self) -> Option<String> {
        self.counters
            .last_sync_commit
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Testkit observability: `(verify_rows, fast_path_hits, reconcile_fallbacks)`.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn window_cache_stats(&self) -> (usize, usize, usize) {
        (
            self.counters.verify_rows.load(Ordering::Relaxed),
            self.counters.digest_fast_path_hits.load(Ordering::Relaxed),
            self.counters.reconcile_fallbacks.load(Ordering::Relaxed),
        )
    }

    /// Testkit observability: `(fast_path_delta_rows, reconcile_rows_scanned)` — total
    /// non-synthetic rows returned by PostgreSQL across fast-path delta queries and reconcile
    /// index-only scans.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn window_scan_stats(&self) -> (usize, usize) {
        (
            self.counters.fast_path_delta_rows.load(Ordering::Relaxed),
            self.counters.reconcile_rows_scanned.load(Ordering::Relaxed),
        )
    }

    /// Load and cryptographically verify ALL rows for `key_lookup = ANY($1)` (never filtering on
    /// plaintext `at_ms` before verification, so backdated timestamps outside the window fail
    /// closed with [`StoreError::Corrupt`]).
    ///
    /// Fast path (`O(log n + delta)`): in one SQL round trip, reads the bucket's `limit_delete_gen`
    /// counter (`O(1)`) and `pg_current_snapshot()`, plus an index range scan on
    /// `(key_lookup, write_xid, id)` for ONLY delta rows not already visible in the bucket's cached
    /// snapshot (`write_xid >= cached_xmax` or `write_xid = ANY(cached_xip)`). Any `DELETE`,
    /// `UPDATE`, `TRUNCATE`, keyring stamp change, or concurrent older `REPEATABLE READ` snapshot
    /// triggers an index-only `(id, write_xid)` reconciliation that reuses unchanged verified rows
    /// and AEAD-verifies every unseen or changed row, failing closed on any tamper or missing epoch
    /// key.
    #[allow(clippy::too_many_arguments, clippy::too_many_lines)]
    async fn load_verified_window<T: Copy>(
        tx: &tokio_postgres::Transaction<'_>,
        ctx: &PgStateContext,
        table: &str,
        table_kind: i16,
        cur_lookup: &[u8],
        candidates: &[Vec<u8>],
        cache: &VerifiedWindowCache<T>,
        keyring_stamp: (u64, u64),
        verify_row: fn(
            &PgStateContext,
            &tokio_postgres::Row,
            u64,
        ) -> Result<VerifiedRow<T>, StoreError>,
        #[cfg(feature = "testkit")] counters: &WindowVerifyCounters,
    ) -> Result<LoadedWindow<T>, StoreError> {
        let s = ctx.schema().as_str();
        let buckets = candidate_buckets(candidates);

        if let Some(wm) = cache.watermark(cur_lookup, keyring_stamp) {
            let xmax_text = wm.snap.xmax.to_string();
            // Single typed query reading per-bucket `(buckets, gens)` from `limit_delete_gen`,
            // `pg_current_snapshot()`, and `pg_current_xact_id_if_assigned()` as synthetic
            // `id = 0` alongside ONLY delta rows not yet visible in `wm.snap` via the
            // `(key_lookup, write_xid, id)` covering index. When `wm.snap.xip` is empty (the common
            // case), omit the `xip` branch so PostgreSQL plans a single B-tree range scan.
            let combined = if wm.snap.xip.is_empty() {
                tx.query_typed(
                    &format!(
                        "WITH snap AS (\
                             SELECT pg_catalog.pg_current_snapshot() AS s, \
                                    pg_catalog.pg_current_xact_id_if_assigned()::pg_catalog.text AS own_xid\
                         ), \
                         dg AS (\
                             SELECT \
                                 COALESCE(pg_catalog.array_agg(bucket ORDER BY bucket ASC), ARRAY[]::smallint[]) AS buckets, \
                                 COALESCE(pg_catalog.array_agg(gen ORDER BY bucket ASC), ARRAY[]::bigint[]) AS gens \
                             FROM {s}.limit_delete_gen \
                             WHERE table_kind OPERATOR(pg_catalog.=) $3 \
                               AND bucket OPERATOR(pg_catalog.=) ANY($4)\
                         ) \
                         SELECT \
                             0::bigint AS id, \
                             ''::bytea AS key_lookup, \
                             0::bigint AS epoch, \
                             0::bigint AS at_ms, \
                             0::bigint AS expires_ms, \
                             ''::bytea AS wrapped_key, \
                             ''::bytea AS sealed_mirror, \
                             pg_catalog.pg_snapshot_xmax(snap.s)::pg_catalog.text AS write_xid_text, \
                             COALESCE(\
                                 (SELECT pg_catalog.array_agg(x::pg_catalog.text ORDER BY x ASC) \
                                  FROM pg_catalog.pg_snapshot_xip(snap.s) AS x), \
                                 ARRAY[]::text[]\
                             ) AS xip_texts, \
                             snap.own_xid AS own_xid_text, \
                             dg.buckets AS gen_buckets, \
                             dg.gens AS gen_values \
                         FROM snap, dg \
                         UNION ALL \
                         SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, \
                                write_xid::pg_catalog.text AS write_xid_text, \
                                ARRAY[]::text[] AS xip_texts, \
                                NULL::text AS own_xid_text, \
                                ARRAY[]::smallint[] AS gen_buckets, \
                                ARRAY[]::bigint[] AS gen_values \
                         FROM {s}.{table} \
                         WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND write_xid OPERATOR(pg_catalog.>=) $2::pg_catalog.text::pg_catalog.xid8"
                    ),
                    &[
                        (&candidates, Type::BYTEA_ARRAY),
                        (&xmax_text, Type::TEXT),
                        (&table_kind, Type::INT2),
                        (&buckets, Type::INT2_ARRAY),
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
            } else {
                let xip_texts = wm.snap.xip_texts();
                tx.query_typed(
                    &format!(
                        "WITH snap AS (\
                             SELECT pg_catalog.pg_current_snapshot() AS s, \
                                    pg_catalog.pg_current_xact_id_if_assigned()::pg_catalog.text AS own_xid\
                         ), \
                         dg AS (\
                             SELECT \
                                 COALESCE(pg_catalog.array_agg(bucket ORDER BY bucket ASC), ARRAY[]::smallint[]) AS buckets, \
                                 COALESCE(pg_catalog.array_agg(gen ORDER BY bucket ASC), ARRAY[]::bigint[]) AS gens \
                             FROM {s}.limit_delete_gen \
                             WHERE table_kind OPERATOR(pg_catalog.=) $4 \
                               AND bucket OPERATOR(pg_catalog.=) ANY($5)\
                         ) \
                         SELECT \
                             0::bigint AS id, \
                             ''::bytea AS key_lookup, \
                             0::bigint AS epoch, \
                             0::bigint AS at_ms, \
                             0::bigint AS expires_ms, \
                             ''::bytea AS wrapped_key, \
                             ''::bytea AS sealed_mirror, \
                             pg_catalog.pg_snapshot_xmax(snap.s)::pg_catalog.text AS write_xid_text, \
                             COALESCE(\
                                 (SELECT pg_catalog.array_agg(x::pg_catalog.text ORDER BY x ASC) \
                                  FROM pg_catalog.pg_snapshot_xip(snap.s) AS x), \
                                 ARRAY[]::text[]\
                             ) AS xip_texts, \
                             snap.own_xid AS own_xid_text, \
                             dg.buckets AS gen_buckets, \
                             dg.gens AS gen_values \
                         FROM snap, dg \
                         UNION ALL \
                         SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, \
                                write_xid::pg_catalog.text AS write_xid_text, \
                                ARRAY[]::text[] AS xip_texts, \
                                NULL::text AS own_xid_text, \
                                ARRAY[]::smallint[] AS gen_buckets, \
                                ARRAY[]::bigint[] AS gen_values \
                         FROM {s}.{table} \
                         WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND write_xid OPERATOR(pg_catalog.>=) $2::pg_catalog.text::pg_catalog.xid8 \
                         UNION ALL \
                         SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, \
                                write_xid::pg_catalog.text AS write_xid_text, \
                                ARRAY[]::text[] AS xip_texts, \
                                NULL::text AS own_xid_text, \
                                ARRAY[]::smallint[] AS gen_buckets, \
                                ARRAY[]::bigint[] AS gen_values \
                         FROM {s}.{table} \
                         WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND write_xid OPERATOR(pg_catalog.=) ANY($3::pg_catalog.text[]::pg_catalog.xid8[])"
                    ),
                    &[
                        (&candidates, Type::BYTEA_ARRAY),
                        (&xmax_text, Type::TEXT),
                        (&xip_texts, Type::TEXT_ARRAY),
                        (&table_kind, Type::INT2),
                        (&buckets, Type::INT2_ARRAY),
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
            };

            let mut cur_meta: Option<(BucketDeleteGens, PgSnapshot, u64)> = None;
            let mut delta_rows: Vec<&tokio_postgres::Row> = Vec::new();
            let mut delta_meta: Vec<(i64, u64, [u8; 32])> = Vec::new();
            for row in &combined {
                let row_id: i64 = row.get(0);
                if row_id == 0 {
                    let snap_xmax_text: String = row.get(7);
                    let snap_xip_texts: Vec<String> = row.get(8);
                    let own_xid_text: Option<String> = row.get(9);
                    let gen_buckets: Vec<i16> = row.get(10);
                    let gen_values: Vec<i64> = row.get(11);
                    let delete_gens = BucketDeleteGens::from_pg_arrays(
                        &buckets,
                        &gen_buckets,
                        &gen_values,
                        table,
                    )?;
                    let own_xid = match own_xid_text.as_deref() {
                        Some(raw) if !raw.is_empty() => parse_xid_text(raw)?,
                        _ => 0,
                    };
                    let cur_snap = PgSnapshot::from_pg_parts(
                        &snap_xmax_text,
                        &snap_xip_texts,
                        own_xid_text.as_deref(),
                    )?;
                    cur_meta = Some((delete_gens, cur_snap, own_xid));
                } else {
                    let kl: Vec<u8> = row.get(1);
                    let ep_i64: i64 = row.get(2);
                    let at_ms: i64 = row.get(3);
                    let expires_ms: i64 = row.get(4);
                    let wk: Vec<u8> = row.get(5);
                    let sm: Vec<u8> = row.get(6);
                    let wx_text: String = row.get(7);
                    let write_xid = parse_xid_text(&wx_text)?;
                    let sig = compute_row_sig(row_id, &kl, ep_i64, at_ms, expires_ms, &wk, &sm);
                    delta_rows.push(row);
                    delta_meta.push((row_id, write_xid, sig));
                }
            }
            #[cfg(feature = "testkit")]
            counters
                .fast_path_delta_rows
                .fetch_add(delta_rows.len(), Ordering::Relaxed);

            if let Some((cur_delete_gens, cur_snap, own_xid)) = cur_meta
                && wm.is_compatible_with(&cur_delete_gens, &cur_snap)
            {
                match cache.prepare_fast_path(
                    cur_lookup,
                    &wm,
                    &cur_delete_gens,
                    &cur_snap,
                    &delta_meta,
                ) {
                    FastPathRead::Ready(rows) => {
                        #[cfg(feature = "testkit")]
                        counters
                            .digest_fast_path_hits
                            .fetch_add(1, Ordering::Relaxed);
                        let empty_origin =
                            rows.is_empty().then(|| (cur_snap, cur_delete_gens.clone()));
                        return Ok(LoadedWindow {
                            rows,
                            own_xid,
                            delete_gens: cur_delete_gens,
                            empty_origin,
                        });
                    }
                    FastPathRead::NeedsVerify(indices) => {
                        let mut newly_verified = Vec::with_capacity(indices.len());
                        for idx in indices {
                            #[cfg(feature = "testkit")]
                            counters.verify_rows.fetch_add(1, Ordering::Relaxed);
                            let verified = verify_row(ctx, delta_rows[idx], delta_meta[idx].1)?;
                            newly_verified.push(verified);
                        }
                        if let Some(rows) = cache.finish_fast_path(
                            cur_lookup,
                            &wm,
                            &cur_delete_gens,
                            &cur_snap,
                            &newly_verified,
                        ) {
                            #[cfg(feature = "testkit")]
                            counters
                                .digest_fast_path_hits
                                .fetch_add(1, Ordering::Relaxed);
                            let empty_origin =
                                rows.is_empty().then(|| (cur_snap, cur_delete_gens.clone()));
                            return Ok(LoadedWindow {
                                rows,
                                own_xid,
                                delete_gens: cur_delete_gens,
                                empty_origin,
                            });
                        }
                    }
                    FastPathRead::Fallback => {}
                }
            }
        }

        #[cfg(feature = "testkit")]
        counters.reconcile_fallbacks.fetch_add(1, Ordering::Relaxed);
        // Cold cache, peer purge, key rotation, keyring invalidation, concurrent older snapshot, or
        // tampered row: in ONE command snapshot, read per-bucket `(buckets, gens)` plus
        // `pg_current_snapshot()` / `pg_current_xact_id_if_assigned()` and index-only
        // `(id, write_xid)` for every row of this key, batch-lookup matching non-zero `write_xid`
        // entries under ONE cache lock, and AEAD-verify every unseen or changed row (failing closed
        // on ANY tamper or missing epoch key).
        let index_rows = tx
            .query_typed(
                &format!(
                    "WITH snap AS (\
                         SELECT pg_catalog.pg_current_snapshot() AS s, \
                                pg_catalog.pg_current_xact_id_if_assigned()::pg_catalog.text AS own_xid\
                     ), \
                     dg AS (\
                         SELECT \
                             COALESCE(pg_catalog.array_agg(bucket ORDER BY bucket ASC), ARRAY[]::smallint[]) AS buckets, \
                             COALESCE(pg_catalog.array_agg(gen ORDER BY bucket ASC), ARRAY[]::bigint[]) AS gens \
                         FROM {s}.limit_delete_gen \
                         WHERE table_kind OPERATOR(pg_catalog.=) $2 \
                           AND bucket OPERATOR(pg_catalog.=) ANY($3)\
                     ) \
                     SELECT \
                         0::bigint AS id, \
                         pg_catalog.pg_snapshot_xmax(snap.s)::pg_catalog.text AS write_xid_text, \
                         COALESCE(\
                             (SELECT pg_catalog.array_agg(x::pg_catalog.text ORDER BY x ASC) \
                              FROM pg_catalog.pg_snapshot_xip(snap.s) AS x), \
                             ARRAY[]::text[]\
                         ) AS xip_texts, \
                         snap.own_xid AS own_xid_text, \
                         dg.buckets AS gen_buckets, \
                         dg.gens AS gen_values \
                     FROM snap, dg \
                     UNION ALL \
                     SELECT \
                         id, \
                         write_xid::pg_catalog.text AS write_xid_text, \
                         ARRAY[]::text[] AS xip_texts, \
                         NULL::text AS own_xid_text, \
                         ARRAY[]::smallint[] AS gen_buckets, \
                         ARRAY[]::bigint[] AS gen_values \
                     FROM {s}.{table} \
                     WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[
                    (&candidates, Type::BYTEA_ARRAY),
                    (&table_kind, Type::INT2),
                    (&buckets, Type::INT2_ARRAY),
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

        let mut reconcile_meta: Option<(BucketDeleteGens, PgSnapshot, u64)> = None;
        let mut index_pairs: Vec<(i64, u64)> =
            Vec::with_capacity(index_rows.len().saturating_sub(1));
        for r in &index_rows {
            let id: i64 = r.get(0);
            if id == 0 {
                let snap_xmax_text: String = r.get(1);
                let snap_xip_texts: Vec<String> = r.get(2);
                let own_xid_text: Option<String> = r.get(3);
                let gen_buckets: Vec<i16> = r.get(4);
                let gen_values: Vec<i64> = r.get(5);
                let delete_gens =
                    BucketDeleteGens::from_pg_arrays(&buckets, &gen_buckets, &gen_values, table)?;
                let own_xid = match own_xid_text.as_deref() {
                    Some(raw) if !raw.is_empty() => parse_xid_text(raw)?,
                    _ => 0,
                };
                let cur_snap = PgSnapshot::from_pg_parts(
                    &snap_xmax_text,
                    &snap_xip_texts,
                    own_xid_text.as_deref(),
                )?;
                reconcile_meta = Some((delete_gens, cur_snap, own_xid));
            } else {
                let wx_text: String = r.get(1);
                let write_xid = parse_xid_text(&wx_text)?;
                index_pairs.push((id, write_xid));
            }
        }
        #[cfg(feature = "testkit")]
        counters
            .reconcile_rows_scanned
            .fetch_add(index_pairs.len(), Ordering::Relaxed);

        let (cur_delete_gens, cur_snap, own_xid) = reconcile_meta.ok_or_else(|| {
            StoreError::Corrupt(format!("missing snapshot metadata row for {table}"))
        })?;

        let (mut verified_all, to_fetch_ids) =
            cache.lookup_matching_xids(cur_lookup, &index_pairs, keyring_stamp);

        if !to_fetch_ids.is_empty() {
            let fetched = tx
                .query_typed(
                    &format!(
                        "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, \
                                write_xid::pg_catalog.text \
                         FROM {s}.{table} \
                         WHERE id OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[(&to_fetch_ids, Type::INT8_ARRAY)],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for r in &fetched {
                #[cfg(feature = "testkit")]
                counters.verify_rows.fetch_add(1, Ordering::Relaxed);
                let wx_text: String = r.get(7);
                let write_xid = parse_xid_text(&wx_text)?;
                verified_all.push(verify_row(ctx, r, write_xid)?);
            }
        }

        let rows: Vec<(i64, T)> = verified_all.iter().map(|r| (r.at_ms, r.payload)).collect();
        let empty_origin = rows
            .is_empty()
            .then(|| (cur_snap.clone(), cur_delete_gens.clone()));
        cache.replace_key(
            cur_lookup,
            &verified_all,
            cur_snap,
            cur_delete_gens.clone(),
            keyring_stamp,
        );
        Ok(LoadedWindow {
            rows,
            own_xid,
            delete_gens: cur_delete_gens,
            empty_origin,
        })
    }

    fn flush_bytes_add_batch(&self, batch: Vec<BytesAddItem>) {
        if batch.is_empty() {
            return;
        }
        let mut replies = Vec::with_capacity(batch.len());
        let mut items = Vec::with_capacity(batch.len());
        for item in batch {
            let amount = i64::try_from(item.bytes).unwrap_or(i64::MAX);
            replies.push(item.reply);
            items.push((item.key, amount, item.window_ms, item.now_ms));
        }

        let batch_count = items.len();
        let coalesced_items = if self.ctx.clock_mode() == StateClockMode::Database {
            coalesce_database_bytes_add(items)
        } else {
            items
        };

        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let caches = self.caches.clone();
        #[cfg(feature = "testkit")]
        let counters = Arc::clone(&self.counters);

        // `limit_bytes` writes are append-only samples (unlike `limit_hits`, which must read and
        // decide admission atomically under a per-key advisory lock). Omitting a per-key advisory
        // lock lets concurrent instances append without cross-instance lock serialization; any
        // out-of-order commit is caught directly by `pg_current_snapshot()`'s `xip` delta query.
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let (tx, sync_commit, marker) = begin_limit_write_tx(&mut client, TxMode::Admin).await?;
            let (_, bytes_cache) = caches.for_marker(&marker);
            #[cfg(feature = "testkit")]
            counters.record_sync_commit(sync_commit);
            #[cfg(not(feature = "testkit"))]
            let _ = sync_commit;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            // Generation-consistent lookup key selection across concurrent rotations, followed by
            // `epoch_key` so sealing and cache stamping share the reconciled keyring state.
            let (_, keyring_stamp, cur_lk, prev_lk) =
                ctx_bg.state_lookup_keys_consistent_with_stamp()?;
            let ek = ctx_bg.epoch_key(epoch)?;
            let db_now = match ctx_bg.clock_mode() {
                StateClockMode::Database => {
                    Some(effective_now_tx(&tx, StateClockMode::Database, 0).await?)
                }
                StateClockMode::Caller => None,
            };

            let qualified_bytes = format!("{s}.{BYTES_TABLE}");
            let row_len = i64::try_from(coalesced_items.len())
                .map_err(|_| StoreError::invalid("limit_bytes batch exceeds i64"))?;
            let purge_batch_len = i64::try_from(batch_count)
                .map_err(|_| StoreError::invalid("limit_bytes batch exceeds i64"))?;
            let id_rows = tx
                .query_typed(
                    "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id')), \
                            pg_catalog.pg_current_xact_id()::pg_catalog.text \
                     FROM pg_catalog.generate_series(1::bigint, $2)",
                    &[(&qualified_bytes, Type::TEXT), (&row_len, Type::INT8)],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            if id_rows.len() != coalesced_items.len() {
                return Err(StoreError::Corrupt(
                    "sequence allocation count mismatch in limit_bytes".to_owned(),
                ));
            }
            let my_xid = if let Some(first) = id_rows.first() {
                let xid_text: String = first.get(1);
                parse_xid_text(&xid_text)?
            } else {
                0
            };

            // Precompute lookups and check whether any key in this batch lacks a complete cached
            // watermark; for cold keys, run one O(1) pre-insert check so keys confirmed empty can
            // seed a complete watermark immediately on commit (zero cold reconcile on first read).
            let mut key_lookups: Vec<(Vec<u8>, Vec<Vec<u8>>)> =
                Vec::with_capacity(coalesced_items.len());
            let mut cold_keys: HashMap<Vec<u8>, Vec<Vec<u8>>> = HashMap::new();
            let mut expected_delete_gens: HashMap<Vec<u8>, BucketDeleteGens> = HashMap::new();
            for (key_str, _, _, _) in &coalesced_items {
                let (cur_lookup, candidates) = state_key_candidates(
                    &cur_lk,
                    prev_lk.as_ref(),
                    LookupDomain::LimitKey,
                    key_str.as_bytes(),
                );
                if keyring_stamp != (0, 0) {
                    if let Some(wm) = bytes_cache.watermark(&cur_lookup, keyring_stamp) {
                        expected_delete_gens
                            .entry(cur_lookup.clone())
                            .or_insert(wm.delete_gens);
                    } else {
                        cold_keys
                            .entry(cur_lookup.clone())
                            .or_insert_with(|| candidates.clone());
                    }
                }
                key_lookups.push((cur_lookup, candidates));
            }

            let mut empty_seeds: HashMap<Vec<u8>, (PgSnapshot, BucketDeleteGens)> = HashMap::new();
            if !cold_keys.is_empty() {
                let mut all_cold_candidates: Vec<Vec<u8>> = Vec::new();
                for cands in cold_keys.values() {
                    all_cold_candidates.extend(cands.iter().cloned());
                }
                all_cold_candidates.sort();
                all_cold_candidates.dedup();
                let all_cold_buckets = candidate_buckets(&all_cold_candidates);
                let probe_rows = tx
                    .query_typed(
                        &format!(
                            "WITH snap AS (\
                                 SELECT pg_catalog.pg_current_snapshot() AS s, \
                                        pg_catalog.pg_current_xact_id_if_assigned()::pg_catalog.text AS own_xid\
                             ) \
                             SELECT \
                                 0::smallint AS kind, \
                                 0::smallint AS bucket, \
                                 0::bigint AS gen, \
                                 ''::bytea AS key_lookup, \
                                 pg_catalog.pg_snapshot_xmax(snap.s)::pg_catalog.text AS xmax_text, \
                                 COALESCE(\
                                     (SELECT pg_catalog.array_agg(x::pg_catalog.text ORDER BY x ASC) \
                                      FROM pg_catalog.pg_snapshot_xip(snap.s) AS x), \
                                     ARRAY[]::text[]\
                                 ) AS xip_texts, \
                                 snap.own_xid AS own_xid_text \
                             FROM snap \
                             UNION ALL \
                             SELECT \
                                 1::smallint AS kind, \
                                 bucket, \
                                 gen, \
                                 ''::bytea AS key_lookup, \
                                 ''::text AS xmax_text, \
                                 ARRAY[]::text[] AS xip_texts, \
                                 NULL::text AS own_xid_text \
                             FROM {s}.limit_delete_gen \
                             WHERE table_kind OPERATOR(pg_catalog.=) $2 \
                               AND bucket OPERATOR(pg_catalog.=) ANY($3) \
                             UNION ALL \
                             SELECT \
                                 2::smallint AS kind, \
                                 0::smallint AS bucket, \
                                 0::bigint AS gen, \
                                 c.kl AS key_lookup, \
                                 ''::text AS xmax_text, \
                                 ARRAY[]::text[] AS xip_texts, \
                                 NULL::text AS own_xid_text \
                             FROM pg_catalog.unnest($1::bytea[]) AS c(kl) \
                             WHERE EXISTS (\
                                 SELECT 1 FROM {s}.{BYTES_TABLE} b \
                                 WHERE b.key_lookup OPERATOR(pg_catalog.=) c.kl\
                             )"
                        ),
                        &[
                            (&all_cold_candidates, Type::BYTEA_ARRAY),
                            (&BYTES_TABLE_KIND, Type::INT2),
                            (&all_cold_buckets, Type::INT2_ARRAY),
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut pre_snap: Option<PgSnapshot> = None;
                let mut bucket_gens: HashMap<i16, i64> = HashMap::new();
                let mut occupied_lookups: BTreeSet<Vec<u8>> = BTreeSet::new();
                for pr in &probe_rows {
                    let kind: i16 = pr.get(0);
                    match kind {
                        0 => {
                            let xmax_text: String = pr.get(4);
                            let xip_texts: Vec<String> = pr.get(5);
                            let own_xid_text: Option<String> = pr.get(6);
                            pre_snap = Some(PgSnapshot::from_pg_parts(
                                &xmax_text,
                                &xip_texts,
                                own_xid_text.as_deref(),
                            )?);
                        }
                        1 => {
                            let b: i16 = pr.get(1);
                            let g: i64 = pr.get(2);
                            bucket_gens.insert(b, g);
                        }
                        2 => {
                            let kl: Vec<u8> = pr.get(3);
                            occupied_lookups.insert(kl);
                        }
                        _ => {}
                    }
                }
                if let Some(snap) = pre_snap {
                    for (cur_lookup, cands) in cold_keys {
                        if cands.iter().all(|c| !occupied_lookups.contains(c))
                            && let Some(dgens) =
                                BucketDeleteGens::from_map(&candidate_buckets(&cands), &bucket_gens)
                        {
                            empty_seeds.insert(cur_lookup, (snap.clone(), dgens));
                        }
                    }
                }
            }

            let mut cols = LimitInsertCols::with_capacity(coalesced_items.len());
            let mut to_cache: HashMap<Vec<u8>, Vec<VerifiedRow<u64>>> = HashMap::new();
            let mut newest = i64::MIN;

            for ((row, (key_str, amount, window_ms, caller_now)), (cur_lookup, _)) in
                id_rows.iter().zip(&coalesced_items).zip(key_lookups)
            {
                let row_id: i64 = row.get(0);
                let eff_now = db_now.unwrap_or(*caller_now);
                let exp = eff_now.saturating_add(*window_ms);
                newest = newest.max(eff_now);
                let row_pk = row_id.to_string();
                let mirror = LimitByteMirror {
                    id: row_id,
                    key_lookup: encode_hex(&cur_lookup),
                    at_ms: eff_now,
                    amount: *amount,
                    expires_ms: exp,
                };
                let (wk, sm, sk) = seal_state_row(
                    &ek,
                    epoch,
                    BYTES_TABLE,
                    &row_pk,
                    &row_pk,
                    "sealed_key",
                    &mirror,
                    key_str.as_bytes(),
                    PaddingBucket::Identifier,
                )?;
                let sig = compute_row_sig(row_id, &cur_lookup, epoch_i64, eff_now, exp, &wk, &sm);
                let amount_u64 = u64::try_from(*amount)
                    .map_err(|_| StoreError::Corrupt("negative limit_bytes amount".to_owned()))?;
                to_cache
                    .entry(cur_lookup.clone())
                    .or_default()
                    .push(VerifiedRow {
                        id: row_id,
                        write_xid: my_xid,
                        sig,
                        at_ms: eff_now,
                        expires_ms: exp,
                        payload: amount_u64,
                    });
                cols.ids.push(row_id);
                cols.lookups.push(cur_lookup);
                cols.epochs.push(epoch_i64);
                cols.ats.push(eff_now);
                cols.exps.push(exp);
                cols.wrapped_keys.push(wk);
                cols.sealed_mirrors.push(sm);
                cols.sealed_keys.push(sk);
            }

            let purge_limit = PURGE_BATCH.saturating_mul(purge_batch_len);
            let commit_res: Result<PurgedRows, StoreError> = async {
                let purge_candidates = insert_limit_rows_and_scan_purge(
                    &tx,
                    &s,
                    BYTES_TABLE,
                    &cols,
                    newest,
                    purge_limit,
                )
                .await?;
                let purged = delete_verified_purge_candidates(
                    &tx,
                    &ctx_bg,
                    &s,
                    BYTES_TABLE,
                    BYTES_TABLE_KIND,
                    newest,
                    &purge_candidates,
                    verify_byte_row,
                )
                .await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(purged)
            }
            .await;

            match commit_res {
                Ok(purged) => {
                    // Atomically fold local writes, purged IDs, and exact post-trigger `delete_gen`
                    // advancements ONLY after COMMIT (D244: not waiting for its flush) into this
                    // transaction's marker-scoped cache.
                    bytes_cache.apply_local_commit(
                        &to_cache,
                        &expected_delete_gens,
                        &mut empty_seeds,
                        &[],
                        my_xid,
                        &purged.ids,
                        &purged.post_gens,
                        keyring_stamp,
                    );
                    Ok(())
                }
                Err(err) => {
                    for k in to_cache.keys() {
                        bytes_cache.remove_key(k);
                    }
                    Err(err)
                }
            }
        });

        match res {
            Ok(()) => {
                for reply in replies {
                    let _ = reply.send(BytesAddWait::Done(Ok(())));
                }
            }
            Err(err) => {
                let mapped = map_store_to_state(STORE, err);
                for reply in replies {
                    let _ = reply.send(BytesAddWait::Done(Err(mapped.clone())));
                }
            }
        }
    }

    /// Bulk-insert admitted `limit_hits` rows and concurrently scan bounded expired purge
    /// candidates (`FOR UPDATE SKIP LOCKED`) in one typed writable-CTE round trip.
    #[allow(clippy::too_many_arguments, clippy::type_complexity)]
    async fn flush_pending_hits_and_purge_candidates(
        tx: &tokio_postgres::Transaction<'_>,
        s: &str,
        qualified_hits: &str,
        ek: &crate::seal::EpochKey,
        epoch: u64,
        epoch_i64: i64,
        pending: &mut Vec<PendingHitInsert>,
        newest: i64,
        purge_limit: i64,
    ) -> Result<
        (
            u64,
            HashMap<Vec<u8>, Vec<VerifiedRow<()>>>,
            Vec<tokio_postgres::Row>,
        ),
        StoreError,
    > {
        if pending.is_empty() {
            return Ok((0, HashMap::new(), Vec::new()));
        }
        let batch_len = i64::try_from(pending.len())
            .map_err(|_| StoreError::invalid("limit_hits batch exceeds i64"))?;
        let id_rows = tx
            .query_typed(
                "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id')), \
                        pg_catalog.pg_current_xact_id()::pg_catalog.text \
                 FROM pg_catalog.generate_series(1::bigint, $2)",
                &[(&qualified_hits, Type::TEXT), (&batch_len, Type::INT8)],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if id_rows.len() != pending.len() {
            return Err(StoreError::Corrupt(
                "sequence allocation count mismatch in limit_hits".to_owned(),
            ));
        }
        let my_xid = if let Some(first) = id_rows.first() {
            let xid_text: String = first.get(1);
            parse_xid_text(&xid_text)?
        } else {
            0
        };

        let mut cols = LimitInsertCols::with_capacity(pending.len());
        let mut by_key: HashMap<Vec<u8>, Vec<VerifiedRow<()>>> = HashMap::new();

        for (row, item) in id_rows.iter().zip(pending.drain(..)) {
            let row_id: i64 = row.get(0);
            let row_pk = row_id.to_string();
            let mirror = LimitHitMirror {
                id: row_id,
                key_lookup: encode_hex(&item.cur_lookup),
                at_ms: item.eff_now,
                expires_ms: item.exp,
            };
            let (wk, sm, sk) = seal_state_row(
                ek,
                epoch,
                HITS_TABLE,
                &row_pk,
                &row_pk,
                "sealed_key",
                &mirror,
                item.key_str.as_bytes(),
                PaddingBucket::Identifier,
            )?;
            let sig = compute_row_sig(
                row_id,
                &item.cur_lookup,
                epoch_i64,
                item.eff_now,
                item.exp,
                &wk,
                &sm,
            );
            by_key
                .entry(item.cur_lookup.clone())
                .or_default()
                .push(VerifiedRow {
                    id: row_id,
                    write_xid: my_xid,
                    sig,
                    at_ms: item.eff_now,
                    expires_ms: item.exp,
                    payload: (),
                });
            cols.ids.push(row_id);
            cols.lookups.push(item.cur_lookup);
            cols.epochs.push(epoch_i64);
            cols.ats.push(item.eff_now);
            cols.exps.push(item.exp);
            cols.wrapped_keys.push(wk);
            cols.sealed_mirrors.push(sm);
            cols.sealed_keys.push(sk);
        }

        let candidates =
            insert_limit_rows_and_scan_purge(tx, s, HITS_TABLE, &cols, newest, purge_limit).await?;
        Ok((my_xid, by_key, candidates))
    }

    fn decide(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> Result<Vec<Admission>, StoreError> {
        if hits.is_empty() {
            return Ok(Vec::new());
        }
        let raw_hits: Vec<(String, i64)> =
            hits.iter().map(|(k, ts)| ((*k).to_owned(), *ts)).collect();
        // Lock on rotation-stable logical counter keys so concurrent instances spanning a
        // `state_lookup` rotation serialize on the exact same advisory locks, then load a fresh
        // consistent `(state_lookup, state_lookup_prev)` pair inside the transaction.
        let lock_keys: BTreeSet<String> = raw_hits.iter().map(|(k, _)| k.clone()).collect();

        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let caches = self.caches.clone();
        #[cfg(feature = "testkit")]
        let after_hit_commit_hook = self.after_hit_commit_hook.clone();
        #[cfg(feature = "testkit")]
        let counters = Arc::clone(&self.counters);
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);

        self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let (tx, sync_commit, marker) =
                begin_limit_write_tx(&mut client, TxMode::Admin).await?;
            let (hits_cache, _) = caches.for_marker(&marker);
            #[cfg(feature = "testkit")]
            counters.record_sync_commit(sync_commit);
            #[cfg(not(feature = "testkit"))]
            let _ = sync_commit;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;

            for raw_key in &lock_keys {
                let (k1, k2) = ctx_bg.secret_advisory_lock_key("limit-key", raw_key)?;
                tx.query_typed_one(
                    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
                    &[(&k1, Type::INT4), (&k2, Type::INT4)],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            }

            // Fresh generation-consistent `(state_lookup, state_lookup_prev)` inside the advisory
            // lock so two instances spanning a rotation never disagree on counts, followed by
            // `epoch_key` so sealing and window cache checks share the reconciled keyring stamp.
            let (_, keyring_stamp, cur_lk, prev_lk) =
                ctx_bg.state_lookup_keys_consistent_with_stamp()?;
            let ek = ctx_bg.epoch_key(epoch)?;
            let db_now = match ctx_bg.clock_mode() {
                StateClockMode::Database => {
                    Some(effective_now_tx(&tx, StateClockMode::Database, 0).await?)
                }
                StateClockMode::Caller => None,
            };

            let mut loaded_lookups: Vec<Vec<u8>> = Vec::with_capacity(lock_keys.len());
            let mut loaded_delete_gens: HashMap<Vec<u8>, BucketDeleteGens> = HashMap::new();
            let mut empty_origin_by_lookup: HashMap<Vec<u8>, (PgSnapshot, BucketDeleteGens)> =
                HashMap::new();
            let mut tx_xid: u64 = 0;

            let outcome: Result<DecideOutcome, StoreError> = async {
                let mut decided = Vec::with_capacity(raw_hits.len());
                let mut counted_writes: i64 = 0;
                let mut newest = i64::MIN;
                let qualified_hits = format!("{s}.{HITS_TABLE}");
                let mut pending_inserts: Vec<PendingHitInsert> = Vec::with_capacity(raw_hits.len());
                let mut verified_db_by_key: HashMap<&str, Vec<i64>> = HashMap::new();
                let mut pending_by_key: HashMap<&str, Vec<i64>> = HashMap::new();

                for (key_str, caller_now_ms) in &raw_hits {
                    let (cur_lookup, candidates) = state_key_candidates(
                        &cur_lk,
                        prev_lk.as_ref(),
                        LookupDomain::LimitKey,
                        key_str.as_bytes(),
                    );
                    let eff_now = db_now.unwrap_or(*caller_now_ms);
                    if !verified_db_by_key.contains_key(key_str.as_str()) {
                        let loaded = Self::load_verified_window(
                            &tx,
                            &ctx_bg,
                            HITS_TABLE,
                            HITS_TABLE_KIND,
                            &cur_lookup,
                            &candidates,
                            &hits_cache,
                            keyring_stamp,
                            verify_hit_row,
                            #[cfg(feature = "testkit")]
                            &counters,
                        )
                        .await?;
                        loaded_lookups.push(cur_lookup.clone());
                        loaded_delete_gens.insert(cur_lookup.clone(), loaded.delete_gens);
                        if loaded.own_xid != 0 {
                            tx_xid = loaded.own_xid;
                        }
                        if let Some(origin) = loaded.empty_origin {
                            empty_origin_by_lookup.insert(cur_lookup.clone(), origin);
                        }
                        let ats: Vec<i64> = loaded.rows.into_iter().map(|(at, ())| at).collect();
                        verified_db_by_key.insert(key_str.as_str(), ats);
                    }

                    let db_ats = verified_db_by_key
                        .get(key_str.as_str())
                        .map_or(&[][..], Vec::as_slice);
                    let pending_ats = pending_by_key
                        .get(key_str.as_str())
                        .map_or(&[][..], Vec::as_slice);

                    let adm =
                        eval_hit_admission(db_ats, pending_ats, limit_i64, window_ms, eff_now);
                    if matches!(adm, Admission::Refused { .. }) {
                        decided.push(adm);
                        continue;
                    }

                    let exp = eff_now.saturating_add(window_ms);
                    pending_inserts.push(PendingHitInsert {
                        key_str: key_str.clone(),
                        cur_lookup,
                        eff_now,
                        exp,
                    });
                    pending_by_key
                        .entry(key_str.as_str())
                        .or_default()
                        .push(eff_now);
                    counted_writes = counted_writes.saturating_add(1);
                    newest = newest.max(eff_now);
                    decided.push(Admission::Allowed);
                }

                let purge_limit = PURGE_BATCH.saturating_mul(counted_writes.max(0));
                let (my_xid, committed_by_key, purge_candidates) =
                    Self::flush_pending_hits_and_purge_candidates(
                        &tx,
                        &s,
                        &qualified_hits,
                        &ek,
                        epoch,
                        epoch_i64,
                        &mut pending_inserts,
                        newest,
                        purge_limit,
                    )
                    .await?;

                let purged = delete_verified_purge_candidates(
                    &tx,
                    &ctx_bg,
                    &s,
                    HITS_TABLE,
                    HITS_TABLE_KIND,
                    newest,
                    &purge_candidates,
                    verify_hit_row,
                )
                .await?;

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                #[cfg(feature = "testkit")]
                if let Some(hook) = after_hit_commit_hook.as_ref() {
                    hook()?;
                }
                let effective_xid = if my_xid != 0 { my_xid } else { tx_xid };
                Ok(DecideOutcome {
                    decided,
                    effective_xid,
                    committed_by_key,
                    purged,
                })
            }
            .await;

            match outcome {
                Ok(out) => {
                    let read_only_lookups: Vec<Vec<u8>> = loaded_lookups
                        .into_iter()
                        .filter(|k| !out.committed_by_key.contains_key(k))
                        .collect();
                    // Fold into this transaction's marker-scoped verified cache atomically ONLY
                    // after COMMIT (D244: not waiting for its flush).
                    hits_cache.apply_local_commit(
                        &out.committed_by_key,
                        &loaded_delete_gens,
                        &mut empty_origin_by_lookup,
                        &read_only_lookups,
                        out.effective_xid,
                        &out.purged.ids,
                        &out.purged.post_gens,
                        keyring_stamp,
                    );
                    Ok(out.decided)
                }
                Err(err) => {
                    // Drop every bucket touched after load so no speculative pre-commit watermark
                    // can survive a post-load or post-commit error.
                    for k in &loaded_lookups {
                        hits_cache.remove_key(k);
                    }
                    Err(err)
                }
            }
        })
    }

    fn bytes_admit_uncached(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> StateResult<Admission> {
        let ctx_bg = self.ctx.clone();
        let caches = self.caches.clone();
        let key_owned = key.to_owned();
        #[cfg(feature = "testkit")]
        let after_begin_hook = self.read_tx_after_begin_hook.clone();
        #[cfg(feature = "testkit")]
        let before_load_hook = self.before_bytes_window_load_hook.clone();
        #[cfg(feature = "testkit")]
        let counters = Arc::clone(&self.counters);
        // Match `bytes_add`'s `i64::MAX` clamp and SQLite's exact `i64` limit and retry calculation.
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);

        let res: Result<Admission, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let retry_deadline = std::time::Instant::now() + MAX_ADMIT_RETRY_WINDOW;
            for attempt in 0..MAX_ADMIT_RETRIES {
                // Bracket snapshot establishment with keyring generation and key-set stamp checks
                // so a concurrent `state_lookup` rotation, `state_lookup_prev` retirement, epoch
                // eviction or reconciliation that retires a key cannot leave the `REPEATABLE READ`
                // snapshot searching with stale lookup keys or a stale verified window.
                let (gen_before, stamp_before, cur_lk, prev_lk) =
                    ctx_bg.state_lookup_keys_consistent_with_stamp()?;
                let (tx, clock_before_ms, clock_after_ms, marker) = begin_limit_read_tx(
                    &mut client,
                    &TxAccess::Admin,
                    true,
                    #[cfg(feature = "testkit")]
                    after_begin_hook.clone(),
                )
                .await?;
                let (_, bytes_cache) = caches.for_marker(&marker);
                let mut should_retry = ctx_bg.clock_mode() == StateClockMode::Database
                    && clock_before_ms > clock_after_ms;
                if !should_retry {
                    let (gen_after, stamp_after) = ctx_bg.force_refresh_keyring_gen_and_stamp()?;
                    if gen_before != gen_after
                        || (stamp_before != (0, 0) && stamp_before != stamp_after)
                    {
                        should_retry = true;
                    } else {
                        let keyring_stamp = if stamp_before == stamp_after {
                            stamp_after
                        } else {
                            (0, 0)
                        };

                        let (cur_lookup, candidates) = state_key_candidates(
                            &cur_lk,
                            prev_lk.as_ref(),
                            LookupDomain::LimitKey,
                            key_owned.as_bytes(),
                        );
                        #[cfg(feature = "testkit")]
                        if let Some(hook) = before_load_hook.clone() {
                            let _ = tokio::task::spawn_blocking(move || hook()).await;
                        }
                        let loaded = Self::load_verified_window(
                            &tx,
                            &ctx_bg,
                            BYTES_TABLE,
                            BYTES_TABLE_KIND,
                            &cur_lookup,
                            &candidates,
                            &bytes_cache,
                            keyring_stamp,
                            verify_byte_row,
                            #[cfg(feature = "testkit")]
                            &counters,
                        )
                        .await?;
                        let verified = loaded.rows;

                        match ctx_bg.clock_mode() {
                            StateClockMode::Caller => {
                                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                                return Ok(eval_bytes_admission(
                                    &verified, limit_i64, window_ms, now_ms,
                                ));
                            }
                            StateClockMode::Database => {
                                let adm_before = eval_bytes_admission(
                                    &verified,
                                    limit_i64,
                                    window_ms,
                                    clock_before_ms,
                                );
                                let adm_after = eval_bytes_admission(
                                    &verified,
                                    limit_i64,
                                    window_ms,
                                    clock_after_ms,
                                );
                                if let Some(adm) = resolve_bracket_admission(
                                    clock_before_ms,
                                    clock_after_ms,
                                    adm_before,
                                    adm_after,
                                ) {
                                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                                    return Ok(adm);
                                }
                                should_retry = true;
                            }
                        }
                    }
                }

                if should_retry {
                    tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                    if std::time::Instant::now() >= retry_deadline {
                        break;
                    }
                    // Retry the first few 1 ms tick straddles immediately, then yield briefly
                    // (1–5 ms) so a transient VM scheduling burst clears instead of exhausting all
                    // retries inside one ~10 ms stall.
                    if attempt >= 3 {
                        let backoff_ms = u64::from((attempt - 2).min(5));
                        tokio::time::sleep(std::time::Duration::from_millis(backoff_ms)).await;
                    }
                }
            }
            Err(StoreError::Busy)
        });
        res.map_err(|e| map_store_to_state(STORE, e))
    }
}

impl LimitStore for PgLimitStore {
    fn hit(&self, key: &str, limit: u64, window_ms: i64, now_ms: i64) -> StateResult<Admission> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let mut results = self
            .decide(&[(key, now_ms)], limit, window_ms)
            .map_err(|e| map_store_to_state(STORE, e))?;
        Ok(results.pop().unwrap_or(Admission::Allowed))
    }

    fn hit_all(
        &self,
        hits: &[(&str, i64)],
        limit: u64,
        window_ms: i64,
    ) -> Vec<StateResult<Admission>> {
        if let Err(e) = umbel_store::blocking::check() {
            let err = map_store_to_state(STORE, e);
            return vec![Err(err); hits.len()];
        }
        match self.decide(hits, limit, window_ms) {
            Ok(adms) => adms.into_iter().map(Ok).collect(),
            Err(e) => {
                let err = map_store_to_state(STORE, e);
                vec![Err(err); hits.len()]
            }
        }
    }

    fn bytes_admit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> StateResult<Admission> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if self.ctx.clock_mode() == StateClockMode::Database {
            return self.admit_coalescer.run(key, limit, window_ms, || {
                self.bytes_admit_uncached(key, limit, window_ms, now_ms)
            });
        }
        self.bytes_admit_uncached(key, limit, window_ms, now_ms)
    }

    fn bytes_add(&self, key: &str, bytes: u64, window_ms: i64, now_ms: i64) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if self.ctx.clock_mode() == StateClockMode::Database {
            return self.bytes_queue.enqueue_and_run(
                key.to_owned(),
                bytes,
                window_ms,
                now_ms,
                |batch| {
                    self.flush_bytes_add_batch(batch);
                },
            );
        }
        // In `StateClockMode::Caller`, execute one item per transaction so each call keeps its
        // own `now_ms` purge cutoff and 64-row purge budget (exact SQLite parity).
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.flush_bytes_add_batch(vec![BytesAddItem {
            key: key.to_owned(),
            bytes,
            window_ms,
            now_ms,
            reply: tx,
        }]);
        match rx.recv() {
            Ok(BytesAddWait::Done(res)) => res,
            Ok(BytesAddWait::BecomeDrainer(_)) | Err(_) => {
                Err(umbel_store::state::StateError::Unavailable {
                    store: STORE,
                    message: "bytes_add flush exited without replying".to_owned(),
                    retryable: true,
                })
            }
        }
    }
}
