//! 2-phase linearizable `bytes_admit` coalescing, starvation-free `bytes_add` batching, and
//! sliding-window admission evaluation for [`super::limits::PgLimitStore`].

use std::collections::{HashMap, VecDeque};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex};

use tokio_postgres::types::Type;
use umbel_store::StoreError;
use umbel_store::state::{Admission, StateError, StateResult};

use crate::error::map_pg_error;

use super::limits::{BYTES_TABLE, HITS_TABLE, STORE};
use super::limits_cache::{VerifiedRow, compute_row_sig, key_lookup_bucket};
use super::mirrors::{LimitByteMirror, LimitHitMirror};
use super::{PgStateContext, open_state_mirror};

/// Maximum `bytes_add` writes coalesced into one PostgreSQL transaction.
pub(super) const BYTES_ADD_BATCH: usize = 64;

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

/// Bulk-insert sealed limit rows and scan bounded expired purge candidates (`FOR UPDATE SKIP
/// LOCKED`) in one writable-CTE round trip when no newly inserted row is already expired, or a
/// separate `INSERT` + `SELECT` when any inserted row satisfies `expires_ms <= newest` so
/// PostgreSQL's command snapshot sees and purges those newly inserted expired rows too.
pub(super) async fn insert_limit_rows_and_scan_purge(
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

/// Open and verify a single `limit_hits` row's sealed mirror and compute its content digest.
pub(super) fn verify_hit_row(
    ctx: &PgStateContext,
    row: &tokio_postgres::Row,
    write_xid: u64,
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
    let (_, mirror) = open_state_mirror::<LimitHitMirror>(ctx, ep, HITS_TABLE, &row_pk, &wk, &sm)?;
    mirror.verify(row_id, &kl, at_ms, expires_ms)?;
    let sig = compute_row_sig(row_id, &kl, ep_i64, at_ms, expires_ms, &wk, &sm);
    Ok(VerifiedRow {
        id: row_id,
        write_xid,
        sig,
        at_ms,
        expires_ms,
        payload: (),
    })
}

/// Open and verify a single `limit_bytes` row's sealed mirror and compute its content digest.
pub(super) fn verify_byte_row(
    ctx: &PgStateContext,
    row: &tokio_postgres::Row,
    write_xid: u64,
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
    Ok(VerifiedRow {
        id: row_id,
        write_xid,
        sig,
        at_ms,
        expires_ms,
        payload: amount,
    })
}

/// Purged expired row IDs and the exact post-trigger `(bucket, gen)` counters observed while the
/// `AFTER DELETE` trigger's `FOR UPDATE` locks on `limit_delete_gen` are still held.
pub(super) struct PurgedRows {
    pub(super) ids: Vec<i64>,
    pub(super) post_gens: Vec<(i16, i64)>,
}

/// Verify and delete candidate expired rows returned by a `FOR UPDATE SKIP LOCKED` query,
/// returning [`PurgedRows`] so the caller can atomically remove the purged IDs and fold its own
/// `+1` `limit_delete_gen` increment after durable `COMMIT`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn delete_verified_purge_candidates<T: Copy>(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: &PgStateContext,
    s: &str,
    table: &str,
    table_kind: i16,
    newest: i64,
    candidates: &[tokio_postgres::Row],
    verify_row: fn(
        &PgStateContext,
        &tokio_postgres::Row,
        u64,
    ) -> Result<VerifiedRow<T>, StoreError>,
) -> Result<PurgedRows, StoreError> {
    if candidates.is_empty() {
        return Ok(PurgedRows {
            ids: Vec::new(),
            post_gens: Vec::new(),
        });
    }
    let mut doomed_ids = Vec::with_capacity(candidates.len());
    let mut purged_buckets = Vec::with_capacity(candidates.len());
    for r in candidates {
        let kl: Vec<u8> = r.get(1);
        let verified = verify_row(ctx, r, 0)?;
        if verified.expires_ms > newest {
            return Err(StoreError::Corrupt(format!(
                "{table} row {} mirror expires_ms {} exceeds purge cutoff {newest}",
                verified.id, verified.expires_ms
            )));
        }
        doomed_ids.push(verified.id);
        purged_buckets.push(key_lookup_bucket(&kl));
    }
    purged_buckets.sort_unstable();
    purged_buckets.dedup();
    tx.execute_typed(
        &format!("DELETE FROM {s}.{table} WHERE id OPERATOR(pg_catalog.=) ANY($1)"),
        &[(&doomed_ids, Type::INT8_ARRAY)],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    // Read the exact post-trigger `gen` values while our `AFTER DELETE` trigger still holds
    // `FOR UPDATE` row locks on `purged_buckets`. A separate statement gets a new command ID
    // so it sees the trigger's `+1` increment; after `COMMIT`, cached buckets advance ONLY if
    // `cached == post_gen - 1`.
    let gen_rows = tx
        .query_typed(
            &format!(
                "SELECT bucket, gen \
                 FROM {s}.limit_delete_gen \
                 WHERE table_kind OPERATOR(pg_catalog.=) $1 \
                   AND bucket OPERATOR(pg_catalog.=) ANY($2) \
                 ORDER BY bucket ASC"
            ),
            &[
                (&table_kind, Type::INT2),
                (&purged_buckets, Type::INT2_ARRAY),
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut post_gens = Vec::with_capacity(gen_rows.len());
    for gr in &gen_rows {
        post_gens.push((gr.get::<_, i16>(0), gr.get::<_, i64>(1)));
    }
    Ok(PurgedRows {
        ids: doomed_ids,
        post_gens,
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
        assert_eq!(
            resolve_bracket_admission(100, 110, refused_50, refused_40),
            None
        );
        assert_eq!(
            resolve_bracket_admission(100, 105, refused_50, Admission::Allowed),
            None
        );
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

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if queue.inner.lock().unwrap().waiting.len() == total_waiters {
                break;
            }
            std::thread::yield_now();
        }
        assert_eq!(queue.inner.lock().unwrap().waiting.len(), total_waiters);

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
