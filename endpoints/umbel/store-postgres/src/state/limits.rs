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
#[cfg(not(feature = "testkit"))]
use crate::tx::begin_read_tx_with_tx_clock_ms;
#[cfg(feature = "testkit")]
use crate::tx::begin_read_tx_with_tx_clock_ms_hooked;
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

use super::limits_cache::{
    AdmitCoalescer, BytesAddItem, BytesAddQueue, BytesAddWait, LimitInsertCols, ORDERED_DIGEST_SQL,
    ROW_BYTES_SQL, ROW_SIG_SQL, VerifiedRow, VerifiedWindowCache, coalesce_database_bytes_add,
    compute_row_sig, encode_row_bytes, eval_bytes_admission, eval_hit_admission, parse_sig_bytes,
    resolve_bracket_admission,
};
use super::mirrors::{LimitByteMirror, LimitHitMirror};
use super::{
    PgStateContext, StateClockMode, effective_now_tx, map_store_to_state, open_state_identifier,
    open_state_mirror, seal_state_row, share_state_head, state_key_candidates,
};

pub(super) const STORE: &str = "limits";
const HITS_TABLE: &str = "limit_hits";
const BYTES_TABLE: &str = "limit_bytes";
const PURGE_BATCH: i64 = 64;

/// Bulk-insert sealed limit rows and scan bounded expired purge candidates (`FOR UPDATE SKIP
/// LOCKED`) in one writable-CTE round trip when no newly inserted row is already expired, or a
/// separate `INSERT` + `SELECT` when any inserted row satisfies `expires_ms <= newest` so
/// PostgreSQL's command snapshot sees and purges those newly inserted expired rows too.
async fn insert_limit_rows_and_scan_purge(
    tx: &tokio_postgres::Transaction<'_>,
    s: &str,
    table: &str,
    cols: &LimitInsertCols,
    newest: i64,
    purge_limit: i64,
) -> Result<Vec<tokio_postgres::Row>, StoreError> {
    if cols.exps.iter().any(|&exp| exp <= newest) {
        tx.execute_typed(
            &format!(
                "INSERT INTO {s}.{table} \
                 (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                 OVERRIDING SYSTEM VALUE \
                 SELECT * FROM unnest(\
                     $1::bigint[], $2::bytea[], $3::bigint[], $4::bigint[], \
                     $5::bigint[], $6::bytea[], $7::bytea[], $8::bytea[]\
                 )"
            ),
            &[
                (&cols.ids, Type::INT8_ARRAY),
                (&cols.lookups, Type::BYTEA_ARRAY),
                (&cols.epochs, Type::INT8_ARRAY),
                (&cols.ats, Type::INT8_ARRAY),
                (&cols.exps, Type::INT8_ARRAY),
                (&cols.wrapped_keys, Type::BYTEA_ARRAY),
                (&cols.sealed_mirrors, Type::BYTEA_ARRAY),
                (&cols.sealed_keys, Type::BYTEA_ARRAY),
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        return tx
            .query_typed(
                &format!(
                    "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
                     FROM {s}.{table} \
                     WHERE expires_ms OPERATOR(pg_catalog.<=) $1 \
                     ORDER BY expires_ms ASC, id ASC \
                     LIMIT $2 \
                     FOR UPDATE SKIP LOCKED"
                ),
                &[(&newest, Type::INT8), (&purge_limit, Type::INT8)],
            )
            .await
            .map_err(|e| map_pg_error(&e));
    }
    tx.query_typed(
        &format!(
            "WITH ins AS (\
                 INSERT INTO {s}.{table} \
                 (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                 OVERRIDING SYSTEM VALUE \
                 SELECT * FROM unnest(\
                     $1::bigint[], $2::bytea[], $3::bigint[], $4::bigint[], \
                     $5::bigint[], $6::bytea[], $7::bytea[], $8::bytea[]\
                 )\
             ) \
             SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
             FROM {s}.{table} \
             WHERE expires_ms OPERATOR(pg_catalog.<=) $9 \
             ORDER BY expires_ms ASC, id ASC \
             LIMIT $10 \
             FOR UPDATE SKIP LOCKED"
        ),
        &[
            (&cols.ids, Type::INT8_ARRAY),
            (&cols.lookups, Type::BYTEA_ARRAY),
            (&cols.epochs, Type::INT8_ARRAY),
            (&cols.ats, Type::INT8_ARRAY),
            (&cols.exps, Type::INT8_ARRAY),
            (&cols.wrapped_keys, Type::BYTEA_ARRAY),
            (&cols.sealed_mirrors, Type::BYTEA_ARRAY),
            (&cols.sealed_keys, Type::BYTEA_ARRAY),
            (&newest, Type::INT8),
            (&purge_limit, Type::INT8),
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))
}

struct PendingHitInsert {
    key_str: String,
    cur_lookup: Vec<u8>,
    eff_now: i64,
    exp: i64,
}

#[cfg(feature = "testkit")]
#[derive(Default)]
struct WindowVerifyCounters {
    verify_rows: AtomicUsize,
    digest_fast_path_hits: AtomicUsize,
    reconcile_fallbacks: AtomicUsize,
}

/// PostgreSQL-backed [`LimitStore`] storing sealed request and byte samples in `limit_hits` and
/// `limit_bytes`.
#[derive(Clone)]
pub struct PgLimitStore {
    ctx: PgStateContext,
    /// Per-key verified row cache for `limit_hits`, bound to the SHA-256 digest of all
    /// admission-verified columns (`id`, `key_lookup`, `epoch`, `at_ms`, `expires_ms`,
    /// `wrapped_key`, `sealed_mirror`) and the live keyring reconciliation stamp.
    hits_cache: VerifiedWindowCache<()>,
    /// Per-key verified row cache for `limit_bytes`, bound to the SHA-256 digest of all
    /// admission-verified columns (`id`, `key_lookup`, `epoch`, `at_ms`, `expires_ms`,
    /// `wrapped_key`, `sealed_mirror`) and the live keyring reconciliation stamp.
    bytes_cache: VerifiedWindowCache<u64>,
    /// Starvation-free 1-batch-per-drainer queue for `bytes_add` writes.
    bytes_queue: BytesAddQueue,
    /// 2-phase linearizable round coalescer for `bytes_admit` in `StateClockMode::Database`.
    admit_coalescer: AdmitCoalescer,
    #[cfg(feature = "testkit")]
    read_tx_after_begin_hook: Option<Arc<dyn Fn() + Send + Sync>>,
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
            hits_cache: VerifiedWindowCache::default(),
            bytes_cache: VerifiedWindowCache::default(),
            bytes_queue: BytesAddQueue::default(),
            admit_coalescer: AdmitCoalescer::default(),
            #[cfg(feature = "testkit")]
            read_tx_after_begin_hook: None,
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

    /// Testkit observability: `(verify_rows, digest_fast_path_hits, reconcile_fallbacks)`.
    #[cfg(feature = "testkit")]
    #[must_use]
    pub fn window_cache_stats(&self) -> (usize, usize, usize) {
        (
            self.counters.verify_rows.load(Ordering::Relaxed),
            self.counters.digest_fast_path_hits.load(Ordering::Relaxed),
            self.counters.reconcile_fallbacks.load(Ordering::Relaxed),
        )
    }

    fn verify_hit_row(
        ctx: &PgStateContext,
        row: &tokio_postgres::Row,
    ) -> Result<VerifiedRow<()>, StoreError> {
        let row_id: i64 = row.get(0);
        let kl: Vec<u8> = row.get(1);
        let ep_i64: i64 = row.get(2);
        let ep = u64::try_from(ep_i64)
            .map_err(|_| StoreError::Corrupt("negative limit_hits epoch".to_owned()))?;
        let at_ms: i64 = row.get(3);
        let expires_ms: i64 = row.get(4);
        let wk: Vec<u8> = row.get(5);
        let sm: Vec<u8> = row.get(6);
        let row_pk = row_id.to_string();
        let (_, mirror) =
            open_state_mirror::<LimitHitMirror>(ctx, ep, HITS_TABLE, &row_pk, &wk, &sm)?;
        mirror.verify(row_id, &kl, at_ms, expires_ms)?;
        let sig = compute_row_sig(row_id, &kl, ep_i64, at_ms, expires_ms, &wk, &sm);
        let raw_bytes = encode_row_bytes(row_id, &kl, ep_i64, at_ms, expires_ms, &wk, &sm);
        Ok(VerifiedRow {
            id: row_id,
            sig,
            raw_bytes,
            at_ms,
            expires_ms,
            payload: (),
        })
    }

    fn verify_byte_row(
        ctx: &PgStateContext,
        row: &tokio_postgres::Row,
    ) -> Result<VerifiedRow<u64>, StoreError> {
        let row_id: i64 = row.get(0);
        let kl: Vec<u8> = row.get(1);
        let ep_i64: i64 = row.get(2);
        let ep = u64::try_from(ep_i64)
            .map_err(|_| StoreError::Corrupt("negative limit_bytes epoch".to_owned()))?;
        let at_ms: i64 = row.get(3);
        let expires_ms: i64 = row.get(4);
        let wk: Vec<u8> = row.get(5);
        let sm: Vec<u8> = row.get(6);
        let row_pk = row_id.to_string();
        let (_, mirror) =
            open_state_mirror::<LimitByteMirror>(ctx, ep, BYTES_TABLE, &row_pk, &wk, &sm)?;
        mirror.verify(row_id, &kl, at_ms, expires_ms)?;
        let amount = u64::try_from(mirror.amount)
            .map_err(|_| StoreError::Corrupt("negative limit_bytes amount".to_owned()))?;
        let sig = compute_row_sig(row_id, &kl, ep_i64, at_ms, expires_ms, &wk, &sm);
        let raw_bytes = encode_row_bytes(row_id, &kl, ep_i64, at_ms, expires_ms, &wk, &sm);
        Ok(VerifiedRow {
            id: row_id,
            sig,
            raw_bytes,
            at_ms,
            expires_ms,
            payload: amount,
        })
    }

    /// Load and cryptographically verify ALL rows for `key_lookup = ANY($1)` (never filtering on
    /// plaintext `at_ms` before verification, so backdated timestamps outside the window fail
    /// closed with [`StoreError::Corrupt`]).
    ///
    /// Fast path: compares a single collision-resistant `id`-ordered SHA-256 digest over all
    /// admission-verified columns against `cache` (requiring a matching live `keyring_stamp`) and
    /// opens only newly arrived peer rows (`id > max_id`). Any digest or stamp mismatch (peer
    /// purge, key rotation, keyring reconciliation/invalidation, or tampering of any
    /// admission-verified column) triggers full per-row `(id, sig)` reconciliation and AEAD
    /// verification of every unseen or changed row.
    #[allow(clippy::too_many_arguments)]
    async fn load_verified_window<T: Copy>(
        tx: &tokio_postgres::Transaction<'_>,
        ctx: &PgStateContext,
        table: &str,
        cur_lookup: &[u8],
        candidates: &[Vec<u8>],
        cache: &VerifiedWindowCache<T>,
        keyring_stamp: (u64, u64),
        verify_row: fn(&PgStateContext, &tokio_postgres::Row) -> Result<VerifiedRow<T>, StoreError>,
        #[cfg(feature = "testkit")] counters: &WindowVerifyCounters,
    ) -> Result<Vec<(i64, T)>, StoreError> {
        let s = ctx.schema().as_str();
        if let Some(digest) = cache.digest(cur_lookup, keyring_stamp) {
            // Single typed query combining the collision-resistant ordered SHA-256 summary for
            // `id <= $2` (returned as synthetic `id = 0`) with any newly arrived peer delta rows
            // (`id > $2`) in one round trip.
            let combined = tx
                .query_typed(
                    &format!(
                        "SELECT \
                             0::bigint AS id, \
                             {ORDERED_DIGEST_SQL} AS key_lookup, \
                             pg_catalog.count(*)::bigint AS epoch, \
                             0::bigint AS at_ms, \
                             0::bigint AS expires_ms, \
                             ''::bytea AS wrapped_key, \
                             ''::bytea AS sealed_mirror \
                         FROM (\
                             SELECT id, {ROW_BYTES_SQL} AS row_bytes \
                             FROM {s}.{table} \
                             WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND id OPERATOR(pg_catalog.<=) $2\
                         ) AS known \
                         UNION ALL \
                         SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
                         FROM {s}.{table} \
                         WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND id OPERATOR(pg_catalog.>) $2"
                    ),
                    &[(&candidates, Type::BYTEA_ARRAY), (&digest.max_id, Type::INT8)],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut summary_match = false;
            let mut delta_rows: Vec<&tokio_postgres::Row> = Vec::new();
            for row in &combined {
                let row_id: i64 = row.get(0);
                if row_id == 0 {
                    let ordered_digest_bytes: Vec<u8> = row.get(1);
                    let known_count: i64 = row.get(2);
                    summary_match = known_count == digest.count
                        && ordered_digest_bytes.as_slice() == digest.ordered_digest.as_slice();
                } else {
                    delta_rows.push(row);
                }
            }
            if summary_match
                && let Some(mut rows) = cache.read_rows_matching_digest(cur_lookup, digest)
            {
                #[cfg(feature = "testkit")]
                counters
                    .digest_fast_path_hits
                    .fetch_add(1, Ordering::Relaxed);
                if !delta_rows.is_empty() {
                    let mut newly_verified = Vec::with_capacity(delta_rows.len());
                    for r in delta_rows {
                        #[cfg(feature = "testkit")]
                        counters.verify_rows.fetch_add(1, Ordering::Relaxed);
                        let verified = verify_row(ctx, r)?;
                        rows.push((verified.at_ms, verified.payload));
                        newly_verified.push(verified);
                    }
                    cache.insert_rows(cur_lookup, &newly_verified, keyring_stamp);
                }
                return Ok(rows);
            }
        }

        #[cfg(feature = "testkit")]
        counters.reconcile_fallbacks.fetch_add(1, Ordering::Relaxed);
        // Cold cache, peer purge, key rotation, keyring invalidation, or tampered row: fetch
        // `(id, sig)` for every row of this key, reuse only byte-for-byte matching entries verified
        // under the current `keyring_stamp`, and AEAD-verify every missing or changed row (failing
        // closed on ANY tamper or missing epoch key).
        let sig_rows = tx
            .query_typed(
                &format!(
                    "SELECT id, {ROW_SIG_SQL} AS sig \
                     FROM {s}.{table} \
                     WHERE key_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[(&candidates, Type::BYTEA_ARRAY)],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

        let mut verified_all = Vec::with_capacity(sig_rows.len());
        let mut to_fetch_ids: Vec<i64> = Vec::new();
        for r in &sig_rows {
            let id: i64 = r.get(0);
            let raw_sig: Vec<u8> = r.get(1);
            let sig = parse_sig_bytes(&raw_sig)?;
            if let Some(cached) = cache.lookup_matching(cur_lookup, id, &sig, keyring_stamp) {
                verified_all.push(cached);
            } else {
                to_fetch_ids.push(id);
            }
        }

        if !to_fetch_ids.is_empty() {
            let fetched = tx
                .query_typed(
                    &format!(
                        "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror \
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
                verified_all.push(verify_row(ctx, r)?);
            }
        }

        let result: Vec<(i64, T)> = verified_all.iter().map(|r| (r.at_ms, r.payload)).collect();
        cache.replace_key(cur_lookup, &verified_all, keyring_stamp);
        Ok(result)
    }

    /// Verify and delete candidate expired rows returned by a `FOR UPDATE SKIP LOCKED` query.
    async fn delete_verified_purge_candidates<T: Copy>(
        tx: &tokio_postgres::Transaction<'_>,
        ctx: &PgStateContext,
        s: &str,
        table: &str,
        newest: i64,
        candidates: &[tokio_postgres::Row],
        verify_row: fn(&PgStateContext, &tokio_postgres::Row) -> Result<VerifiedRow<T>, StoreError>,
    ) -> Result<Vec<i64>, StoreError> {
        if candidates.is_empty() {
            return Ok(Vec::new());
        }
        let mut doomed_ids = Vec::with_capacity(candidates.len());
        for r in candidates {
            let verified = verify_row(ctx, r)?;
            if verified.expires_ms > newest {
                return Err(StoreError::Corrupt(format!(
                    "{table} row {} mirror expires_ms {} exceeds purge cutoff {newest}",
                    verified.id, verified.expires_ms
                )));
            }
            doomed_ids.push(verified.id);
        }
        tx.execute_typed(
            &format!("DELETE FROM {s}.{table} WHERE id OPERATOR(pg_catalog.=) ANY($1)"),
            &[(&doomed_ids, Type::INT8_ARRAY)],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        Ok(doomed_ids)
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
        let bytes_cache = self.bytes_cache.clone();

        // `limit_bytes` writes are append-only samples (unlike `limit_hits`, which must read and
        // decide admission atomically under a per-key advisory lock). Omitting a per-key advisory
        // lock lets concurrent instances append without cross-instance lock serialization; any
        // out-of-order `id` visibility safely misses the ordered-digest fast path and reconciles
        // via per-row `(id, sig)` verification.
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            // Generation-consistent lookup key selection across concurrent rotations, followed by
            // `epoch_key` so sealing and cache stamping share the reconciled keyring state.
            let (_, keyring_stamp, cur_lk, _) = ctx_bg.state_lookup_keys_consistent_with_stamp()?;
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
                    "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id')) \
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

            let mut cols = LimitInsertCols::with_capacity(coalesced_items.len());
            let mut to_cache: HashMap<Vec<u8>, Vec<VerifiedRow<u64>>> = HashMap::new();
            let mut newest = i64::MIN;

            for (row, (key_str, amount, window_ms, caller_now)) in
                id_rows.iter().zip(&coalesced_items)
            {
                let row_id: i64 = row.get(0);
                let eff_now = db_now.unwrap_or(*caller_now);
                let exp = eff_now.saturating_add(*window_ms);
                newest = newest.max(eff_now);
                let (cur_lookup, _) =
                    state_key_candidates(&cur_lk, None, LookupDomain::LimitKey, key_str.as_bytes());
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
                let raw_bytes =
                    encode_row_bytes(row_id, &cur_lookup, epoch_i64, eff_now, exp, &wk, &sm);
                let amount_u64 = u64::try_from(*amount)
                    .map_err(|_| StoreError::Corrupt("negative limit_bytes amount".to_owned()))?;
                to_cache
                    .entry(cur_lookup.clone())
                    .or_default()
                    .push(VerifiedRow {
                        id: row_id,
                        sig,
                        raw_bytes,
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
            let purge_candidates =
                insert_limit_rows_and_scan_purge(&tx, &s, BYTES_TABLE, &cols, newest, purge_limit)
                    .await?;

            let purged_ids = Self::delete_verified_purge_candidates(
                &tx,
                &ctx_bg,
                &s,
                BYTES_TABLE,
                newest,
                &purge_candidates,
                Self::verify_byte_row,
            )
            .await?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            // Update local verified cache ONLY after durable COMMIT.
            for (k, rows) in &to_cache {
                bytes_cache.insert_rows(k, rows, keyring_stamp);
            }
            bytes_cache.remove_purged_ids(&purged_ids);
            Ok(())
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
            HashMap<Vec<u8>, Vec<VerifiedRow<()>>>,
            Vec<tokio_postgres::Row>,
        ),
        StoreError,
    > {
        if pending.is_empty() {
            return Ok((HashMap::new(), Vec::new()));
        }
        let batch_len = i64::try_from(pending.len())
            .map_err(|_| StoreError::invalid("limit_hits batch exceeds i64"))?;
        let id_rows = tx
            .query_typed(
                "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id')) \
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
            let raw_bytes = encode_row_bytes(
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
                    sig,
                    raw_bytes,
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
        Ok((by_key, candidates))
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
        let hits_cache = self.hits_cache.clone();
        #[cfg(feature = "testkit")]
        let counters = Arc::clone(&self.counters);
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);

        self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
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
                    let verified = Self::load_verified_window(
                        &tx,
                        &ctx_bg,
                        HITS_TABLE,
                        &cur_lookup,
                        &candidates,
                        &hits_cache,
                        keyring_stamp,
                        Self::verify_hit_row,
                        #[cfg(feature = "testkit")]
                        &counters,
                    )
                    .await?;
                    let ats: Vec<i64> = verified.into_iter().map(|(at, ())| at).collect();
                    verified_db_by_key.insert(key_str.as_str(), ats);
                }

                let db_ats = verified_db_by_key
                    .get(key_str.as_str())
                    .map_or(&[][..], Vec::as_slice);
                let pending_ats = pending_by_key
                    .get(key_str.as_str())
                    .map_or(&[][..], Vec::as_slice);

                let adm = eval_hit_admission(db_ats, pending_ats, limit_i64, window_ms, eff_now);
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
            let (committed_by_key, purge_candidates) =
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

            let purged_ids = Self::delete_verified_purge_candidates(
                &tx,
                &ctx_bg,
                &s,
                HITS_TABLE,
                newest,
                &purge_candidates,
                Self::verify_hit_row,
            )
            .await?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            // Update local verified cache ONLY after durable COMMIT.
            for (k, rows) in &committed_by_key {
                hits_cache.insert_rows(k, rows, keyring_stamp);
            }
            hits_cache.remove_purged_ids(&purged_ids);
            Ok(decided)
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
        let bytes_cache = self.bytes_cache.clone();
        let key_owned = key.to_owned();
        #[cfg(feature = "testkit")]
        let after_begin_hook = self.read_tx_after_begin_hook.clone();
        #[cfg(feature = "testkit")]
        let counters = Arc::clone(&self.counters);
        // Match `bytes_add`'s `i64::MAX` clamp and SQLite's exact `i64` limit and retry calculation.
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);

        let res: Result<Admission, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            for _ in 0..8 {
                // Bracket snapshot establishment with keyring generation and cache-stamp checks so
                // a concurrent `state_lookup` rotation, `state_lookup_prev` retirement, or
                // live-set reconciliation cannot leave the `REPEATABLE READ` snapshot searching
                // with stale lookup keys.
                let (gen_before, stamp_before, cur_lk, prev_lk) =
                    ctx_bg.state_lookup_keys_consistent_with_stamp()?;
                #[cfg(feature = "testkit")]
                let (tx, clock_before_ms, clock_after_ms) = begin_read_tx_with_tx_clock_ms_hooked(
                    &mut client,
                    &TxAccess::Admin,
                    true,
                    after_begin_hook.clone(),
                )
                .await?;
                #[cfg(not(feature = "testkit"))]
                let (tx, clock_before_ms, clock_after_ms) =
                    begin_read_tx_with_tx_clock_ms(&mut client, &TxAccess::Admin, true).await?;
                let (gen_after, stamp_after) = ctx_bg.force_refresh_keyring_gen_and_stamp()?;
                if gen_before != gen_after
                    || (stamp_before != (0, 0) && stamp_before != stamp_after)
                {
                    tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                    continue;
                }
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
                let verified = Self::load_verified_window(
                    &tx,
                    &ctx_bg,
                    BYTES_TABLE,
                    &cur_lookup,
                    &candidates,
                    &bytes_cache,
                    keyring_stamp,
                    Self::verify_byte_row,
                    #[cfg(feature = "testkit")]
                    &counters,
                )
                .await?;

                match ctx_bg.clock_mode() {
                    StateClockMode::Caller => {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(eval_bytes_admission(
                            &verified, limit_i64, window_ms, now_ms,
                        ));
                    }
                    StateClockMode::Database => {
                        let adm_before =
                            eval_bytes_admission(&verified, limit_i64, window_ms, clock_before_ms);
                        let adm_after =
                            eval_bytes_admission(&verified, limit_i64, window_ms, clock_after_ms);
                        if let Some(adm) = resolve_bracket_admission(
                            clock_before_ms,
                            clock_after_ms,
                            adm_before,
                            adm_after,
                        ) {
                            tx.commit().await.map_err(|e| map_pg_error(&e))?;
                            return Ok(adm);
                        }
                        tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                    }
                }
            }
            Err(StoreError::Busy)
        });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Import one hit sample (`store-move --state`, section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn import_hit(&self, key: &str, at_ms: i64, expires_ms: i64) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let key_owned = key.to_owned();
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let (cur_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
            let (cur_lookup, _) = state_key_candidates(
                &cur_lk,
                None,
                LookupDomain::LimitKey,
                key_owned.as_bytes(),
            );
            let ek = ctx_bg.epoch_key(epoch)?;
            super::run_with_move_authority_fence(tx, &ctx_bg, |tx| async move {
                let qualified_hits = format!("{s}.{HITS_TABLE}");
                let row_id: i64 = tx
                    .query_one(
                        "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                        &[&qualified_hits],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                let row_pk = row_id.to_string();
                let mirror = LimitHitMirror {
                    id: row_id,
                    key_lookup: encode_hex(&cur_lookup),
                    at_ms,
                    expires_ms,
                };
                let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                    &ek,
                    epoch,
                    HITS_TABLE,
                    &row_pk,
                    &row_pk,
                    "sealed_key",
                    &mirror,
                    key_owned.as_bytes(),
                    PaddingBucket::Identifier,
                )?;
                tx.execute(
                    &format!(
                        "INSERT INTO {s}.{HITS_TABLE} \
                         (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                         OVERRIDING SYSTEM VALUE \
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                    ),
                    &[
                        &row_id,
                        &cur_lookup,
                        &epoch_i64,
                        &at_ms,
                        &expires_ms,
                        &wrapped_key,
                        &sealed_mirror,
                        &sealed_key,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                Ok((tx, ()))
            })
            .await
        });
        if res.is_ok() {
            self.hits_cache.clear();
        }
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Import one byte sample (`store-move --state`, section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn import_bytes(
        &self,
        key: &str,
        at_ms: i64,
        amount: i64,
        expires_ms: i64,
    ) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let key_owned = key.to_owned();
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let (cur_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
            let (cur_lookup, _) = state_key_candidates(
                &cur_lk,
                None,
                LookupDomain::LimitKey,
                key_owned.as_bytes(),
            );
            let ek = ctx_bg.epoch_key(epoch)?;
            super::run_with_move_authority_fence(tx, &ctx_bg, |tx| async move {
                let qualified_bytes = format!("{s}.{BYTES_TABLE}");
                let row_id: i64 = tx
                    .query_one(
                        "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                        &[&qualified_bytes],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                let row_pk = row_id.to_string();
                let mirror = LimitByteMirror {
                    id: row_id,
                    key_lookup: encode_hex(&cur_lookup),
                    at_ms,
                    amount,
                    expires_ms,
                };
                let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                    &ek,
                    epoch,
                    BYTES_TABLE,
                    &row_pk,
                    &row_pk,
                    "sealed_key",
                    &mirror,
                    key_owned.as_bytes(),
                    PaddingBucket::Identifier,
                )?;
                tx.execute(
                    &format!(
                        "INSERT INTO {s}.{BYTES_TABLE} \
                         (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                         OVERRIDING SYSTEM VALUE \
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                    ),
                    &[
                        &row_id,
                        &cur_lookup,
                        &epoch_i64,
                        &at_ms,
                        &expires_ms,
                        &wrapped_key,
                        &sealed_mirror,
                        &sealed_key,
                    ],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                Ok((tx, ()))
            })
            .await
        });
        if res.is_ok() {
            self.bytes_cache.clear();
        }
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Atomically replace all `limit_hits` and `limit_bytes` rows in one transaction during
    /// `store-move --state` so interrupted moves can resume without duplicating sliding-window
    /// samples (section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on storage or cryptographic failure.
    pub fn replace_all_for_import(
        &self,
        hits: &[(String, i64, i64)],
        bytes: &[(String, i64, i64, i64)],
    ) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let hits_owned = hits.to_vec();
        let bytes_owned = bytes.to_vec();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_for_replace_tx(&tx, &ctx_bg).await?;
            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let (cur_lk, _) = ctx_bg.state_lookup_keys_consistent()?;
            let ek = ctx_bg.epoch_key(epoch)?;
            super::run_with_move_authority_fence(tx, &ctx_bg, |tx| async move {
                tx.execute(&format!("DELETE FROM {s}.{HITS_TABLE}"), &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.execute(&format!("DELETE FROM {s}.{BYTES_TABLE}"), &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                let qualified_hits = format!("{s}.{HITS_TABLE}");
                for (key, at_ms, expires_ms) in &hits_owned {
                    let (cur_lookup, _) = state_key_candidates(
                        &cur_lk,
                        None,
                        LookupDomain::LimitKey,
                        key.as_bytes(),
                    );
                    let row_id: i64 = tx
                        .query_one(
                            "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                            &[&qualified_hits],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    let row_pk = row_id.to_string();
                    let mirror = LimitHitMirror {
                        id: row_id,
                        key_lookup: encode_hex(&cur_lookup),
                        at_ms: *at_ms,
                        expires_ms: *expires_ms,
                    };
                    let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                        &ek,
                        epoch,
                        HITS_TABLE,
                        &row_pk,
                        &row_pk,
                        "sealed_key",
                        &mirror,
                        key.as_bytes(),
                        PaddingBucket::Identifier,
                    )?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.{HITS_TABLE} \
                             (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                             OVERRIDING SYSTEM VALUE \
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                        ),
                        &[
                            &row_id,
                            &cur_lookup,
                            &epoch_i64,
                            at_ms,
                            expires_ms,
                            &wrapped_key,
                            &sealed_mirror,
                            &sealed_key,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }

                let qualified_bytes = format!("{s}.{BYTES_TABLE}");
                for (key, at_ms, amount, expires_ms) in &bytes_owned {
                    let (cur_lookup, _) = state_key_candidates(
                        &cur_lk,
                        None,
                        LookupDomain::LimitKey,
                        key.as_bytes(),
                    );
                    let row_id: i64 = tx
                        .query_one(
                            "SELECT pg_catalog.nextval(pg_catalog.pg_get_serial_sequence($1, 'id'))",
                            &[&qualified_bytes],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    let row_pk = row_id.to_string();
                    let mirror = LimitByteMirror {
                        id: row_id,
                        key_lookup: encode_hex(&cur_lookup),
                        at_ms: *at_ms,
                        amount: *amount,
                        expires_ms: *expires_ms,
                    };
                    let (wrapped_key, sealed_mirror, sealed_key) = seal_state_row(
                        &ek,
                        epoch,
                        BYTES_TABLE,
                        &row_pk,
                        &row_pk,
                        "sealed_key",
                        &mirror,
                        key.as_bytes(),
                        PaddingBucket::Identifier,
                    )?;
                    tx.execute(
                        &format!(
                            "INSERT INTO {s}.{BYTES_TABLE} \
                             (id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key) \
                             OVERRIDING SYSTEM VALUE \
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"
                        ),
                        &[
                            &row_id,
                            &cur_lookup,
                            &epoch_i64,
                            at_ms,
                            expires_ms,
                            &wrapped_key,
                            &sealed_mirror,
                            &sealed_key,
                        ],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }

                Ok((tx, ()))
            })
            .await
        });
        if res.is_ok() {
            self.hits_cache.clear();
            self.bytes_cache.clear();
        }
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Read back and decrypt all `limit_hits` `(key, at_ms, expires_ms)` and `limit_bytes`
    /// `(key, at_ms, amount, expires_ms)` sorted deterministically for `store-move --state`
    /// count and digest verification (section 6.4).
    ///
    /// # Errors
    /// [`umbel_store::state::StateError`] on database, keyring, or mirror integrity failure.
    #[allow(clippy::type_complexity)]
    pub fn snapshot_rows(
        &self,
    ) -> StateResult<(Vec<(String, i64, i64)>, Vec<(String, i64, i64, i64)>)> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let ctx = self.ctx.clone();
        let s = ctx.schema().as_str().to_owned();
        let res: Result<(Vec<(String, i64, i64)>, Vec<(String, i64, i64, i64)>), StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;

                let hit_rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key \
                             FROM {s}.{HITS_TABLE}"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut hits = Vec::with_capacity(hit_rows.len());
                for r in hit_rows {
                    let row_id: i64 = r.get(0);
                    let kl: Vec<u8> = r.get(1);
                    let ep = u64::try_from(r.get::<_, i64>(2))
                        .map_err(|_| StoreError::Corrupt("negative limit_hits epoch".to_owned()))?;
                    let at_ms: i64 = r.get(3);
                    let expires_ms: i64 = r.get(4);
                    let wk: Vec<u8> = r.get(5);
                    let sm: Vec<u8> = r.get(6);
                    let sk: Vec<u8> = r.get(7);
                    let row_pk = row_id.to_string();
                    let (dk, mirror) = open_state_mirror::<LimitHitMirror>(
                        &ctx, ep, HITS_TABLE, &row_pk, &wk, &sm,
                    )?;
                    mirror.verify(row_id, &kl, at_ms, expires_ms)?;
                    let raw = open_state_identifier(&dk, HITS_TABLE, &row_pk, "sealed_key", &sk)?;
                    let key = String::from_utf8(raw).map_err(|_| {
                        StoreError::Corrupt("limit_hits key is not valid UTF-8".to_owned())
                    })?;
                    hits.push((key, at_ms, expires_ms));
                }

                let byte_rows = tx
                    .query(
                        &format!(
                            "SELECT id, key_lookup, epoch, at_ms, expires_ms, wrapped_key, sealed_mirror, sealed_key \
                             FROM {s}.{BYTES_TABLE}"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut bytes = Vec::with_capacity(byte_rows.len());
                for r in byte_rows {
                    let row_id: i64 = r.get(0);
                    let kl: Vec<u8> = r.get(1);
                    let ep = u64::try_from(r.get::<_, i64>(2)).map_err(|_| {
                        StoreError::Corrupt("negative limit_bytes epoch".to_owned())
                    })?;
                    let at_ms: i64 = r.get(3);
                    let expires_ms: i64 = r.get(4);
                    let wk: Vec<u8> = r.get(5);
                    let sm: Vec<u8> = r.get(6);
                    let sk: Vec<u8> = r.get(7);
                    let row_pk = row_id.to_string();
                    let (dk, mirror) = open_state_mirror::<LimitByteMirror>(
                        &ctx,
                        ep,
                        BYTES_TABLE,
                        &row_pk,
                        &wk,
                        &sm,
                    )?;
                    mirror.verify(row_id, &kl, at_ms, expires_ms)?;
                    let raw = open_state_identifier(&dk, BYTES_TABLE, &row_pk, "sealed_key", &sk)?;
                    let key = String::from_utf8(raw).map_err(|_| {
                        StoreError::Corrupt("limit_bytes key is not valid UTF-8".to_owned())
                    })?;
                    bytes.push((key, at_ms, mirror.amount, expires_ms));
                }

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                hits.sort();
                bytes.sort();
                Ok((hits, bytes))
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
