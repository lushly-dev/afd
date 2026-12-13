//! Per-space group-commit batching for [`super::events::PgEventLog::append`] (phase 6
//! specification, section 5.3; D242).
//!
//! Every journaled command acquires `<state>.head FOR NO KEY UPDATE` (upgrading transaction-local
//! `synchronous_commit` from `off` to `local` while preserving stronger server settings) so
//! journal sequences stay dense, in commit order, and durably flushed before `Ok(seq)` returns.
//! When several callers on one host instance arrive concurrently while an append transaction is
//! in flight, they share the next single PostgreSQL transaction (locking `<state>.head` once,
//! bulk-inserting sealed `events` and `journal` rows in byte-bounded `unnest(...)` chunks,
//! updating `event_heads` and `head` once, and waiting for `COMMIT` before returning `Ok(seq)`).
//! Single-caller appends run immediately with zero artificial delay, each drainer executes at
//! most one batch (the one containing its own entry) before handing leadership to the next waiter
//! so no caller can starve, queued callers honor `lock_timeout_ms` with atomic cancellation before
//! claim, and idle space queues are reclaimed immediately when empty.

use std::any::Any;
use std::collections::{HashMap, VecDeque};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio_postgres::types::Type;
use umbel_store::StoreError;
use umbel_store::state::{JournalAppend, LineError, Projection, StateError, StateResult};

use crate::error::map_pg_error;
use crate::keyservice::now_ms;
use crate::mirrors::composite_row_pk;
use crate::seal::{LookupDomain, PaddingBucket, encode_hex, lookup_value};
use crate::tx::{TxMode, begin_write_tx, format_bytea_array};

use super::events_rows::{
    EVENTS_TABLE, JOURNAL_TABLE, STORE, compute_access_lookups, lock_space_events_op,
    read_event_head_for_update, upsert_event_head_tx,
};
use super::mirrors::{EventMirror, JournalMirror};
use super::{PgStateContext, StateHeadRow, effective_now_tx, map_store_to_state, seal_state_row};

const APPEND_BATCH: usize = 64;
const MAX_ACTIVE_SPACE_QUEUES: usize = 256;
/// Byte budget per bulk `unnest(...)` statement (16 MiB), keeping each bind message far below
/// PostgreSQL's 1 GiB varlena/protocol field ceiling while keeping all chunks inside one
/// transaction with one `head` update and one `COMMIT`.
const DEFAULT_MAX_BULK_INSERT_BYTES: usize = 16 * 1024 * 1024;

struct AppendItem {
    id: u64,
    line_fn: Box<dyn FnOnce(u64) -> String + Send>,
    reply: SyncSender<AppendWait>,
}

enum AppendWait {
    Done(StateResult<u64>),
    BecomeDrainer(Box<AppendItem>),
}

#[derive(Default)]
struct AppendQueue {
    waiting: VecDeque<AppendItem>,
    draining: bool,
}

type SharedAppendQueue = Arc<Mutex<AppendQueue>>;
type SpaceQueueMap = Arc<Mutex<HashMap<Option<String>, SharedAppendQueue>>>;

/// Shared per-space append drain queues owned by a [`super::events::PgEventLog`].
#[derive(Clone)]
pub(super) struct AppendQueues {
    by_space: SpaceQueueMap,
    next_item_id: Arc<AtomicU64>,
    max_batch_seen: Arc<AtomicUsize>,
    max_bulk_insert_bytes: usize,
    #[cfg(feature = "testkit")]
    queue_wait_timeout_override: Option<Duration>,
    #[cfg(feature = "testkit")]
    last_sync_commit: Arc<Mutex<Option<String>>>,
    #[cfg(feature = "testkit")]
    bulk_journal_chunks: Arc<AtomicUsize>,
    #[cfg(feature = "testkit")]
    bulk_event_chunks: Arc<AtomicUsize>,
}

impl Default for AppendQueues {
    fn default() -> Self {
        Self {
            by_space: Arc::new(Mutex::new(HashMap::new())),
            next_item_id: Arc::new(AtomicU64::new(1)),
            max_batch_seen: Arc::new(AtomicUsize::new(0)),
            max_bulk_insert_bytes: DEFAULT_MAX_BULK_INSERT_BYTES,
            #[cfg(feature = "testkit")]
            queue_wait_timeout_override: None,
            #[cfg(feature = "testkit")]
            last_sync_commit: Arc::new(Mutex::new(None)),
            #[cfg(feature = "testkit")]
            bulk_journal_chunks: Arc::new(AtomicUsize::new(0)),
            #[cfg(feature = "testkit")]
            bulk_event_chunks: Arc::new(AtomicUsize::new(0)),
        }
    }
}

struct DrainGuard<'a> {
    by_space: &'a SpaceQueueMap,
    target_space: &'a Option<String>,
    queue: &'a SharedAppendQueue,
    finished: bool,
}

impl Drop for DrainGuard<'_> {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        handoff_or_reclaim(self.by_space, self.target_space, self.queue);
    }
}

/// Canonical lock order: ALWAYS `by_space` before `queue`.
/// Hands leadership to the next live waiter (passing its own [`AppendItem`] back so its batch is
/// guaranteed to include its own entry), or marks the queue idle and removes it from `by_space`
/// so idle spaces never retain active slots.
fn handoff_or_reclaim(
    by_space: &SpaceQueueMap,
    target_space: &Option<String>,
    queue: &SharedAppendQueue,
) {
    loop {
        let next_item = {
            let mut map = by_space
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut q = queue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(item) = q.waiting.pop_front() {
                Some(item)
            } else {
                q.draining = false;
                if map
                    .get(target_space)
                    .is_some_and(|existing| Arc::ptr_eq(existing, queue))
                {
                    map.remove(target_space);
                }
                None
            }
        };
        let Some(item) = next_item else {
            return;
        };
        let tx = item.reply.clone();
        if tx.send(AppendWait::BecomeDrainer(Box::new(item))).is_ok() {
            return;
        }
    }
}

impl AppendQueues {
    #[cfg(feature = "testkit")]
    pub(super) fn with_queue_wait_timeout(mut self, timeout: Duration) -> Self {
        self.queue_wait_timeout_override = Some(timeout);
        self
    }

    #[cfg(feature = "testkit")]
    pub(super) fn with_max_bulk_insert_bytes(mut self, max_bytes: usize) -> Self {
        self.max_bulk_insert_bytes = max_bytes.max(1);
        self
    }

    #[cfg(feature = "testkit")]
    pub(super) fn max_batch_seen(&self) -> usize {
        self.max_batch_seen.load(Ordering::Relaxed)
    }

    #[cfg(any(test, feature = "testkit"))]
    pub(super) fn queued_waiters_for_space(&self, space: Option<&str>) -> usize {
        let key = space.map(ToOwned::to_owned);
        let map = self
            .by_space
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(q) = map.get(&key) else {
            return 0;
        };
        q.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .waiting
            .len()
    }

    #[cfg(feature = "testkit")]
    pub(super) fn last_synchronous_commit(&self) -> Option<String> {
        self.last_sync_commit
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    #[cfg(feature = "testkit")]
    pub(super) fn bulk_insert_chunk_counts(&self) -> (usize, usize) {
        (
            self.bulk_journal_chunks.load(Ordering::Relaxed),
            self.bulk_event_chunks.load(Ordering::Relaxed),
        )
    }

    pub(super) fn append(
        &self,
        ctx: &PgStateContext,
        projection: &Arc<dyn Projection>,
        entry: JournalAppend,
    ) -> StateResult<u64> {
        let wait_timeout = {
            #[cfg(feature = "testkit")]
            {
                self.queue_wait_timeout_override
                    .unwrap_or_else(|| Duration::from_millis(ctx.pool().config().lock_timeout_ms()))
            }
            #[cfg(not(feature = "testkit"))]
            {
                Duration::from_millis(ctx.pool().config().lock_timeout_ms())
            }
        };
        let max_bulk_bytes = self.max_bulk_insert_bytes;
        #[cfg(feature = "testkit")]
        let metrics = BatchMetrics {
            last_sync_commit: Arc::clone(&self.last_sync_commit),
            bulk_journal_chunks: Arc::clone(&self.bulk_journal_chunks),
            bulk_event_chunks: Arc::clone(&self.bulk_event_chunks),
        };
        self.enqueue_and_run(
            entry.space,
            entry.line,
            wait_timeout,
            |target_space, batch| {
                run_append_batch(
                    ctx,
                    projection,
                    target_space,
                    batch,
                    max_bulk_bytes,
                    #[cfg(feature = "testkit")]
                    metrics,
                );
            },
        )
    }

    fn enqueue_and_run(
        &self,
        target_space: Option<String>,
        line_fn: Box<dyn FnOnce(u64) -> String + Send>,
        wait_timeout: Duration,
        run_batch: impl FnOnce(Option<&str>, Vec<AppendItem>),
    ) -> StateResult<u64> {
        let item_id = self.next_item_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::sync_channel(1);
        let item = AppendItem {
            id: item_id,
            line_fn,
            reply: tx,
        };

        // Canonical lock order: `by_space` -> `queue`.
        let (queue_opt, lead_item) = {
            let mut map = self
                .by_space
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(q) = map.get(&target_space).cloned() {
                let lead = {
                    let mut guard = q.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                    if guard.draining {
                        guard.waiting.push_back(item);
                        None
                    } else {
                        guard.draining = true;
                        Some(item)
                    }
                };
                (Some(q), lead)
            } else if map.len() < MAX_ACTIVE_SPACE_QUEUES {
                let q = Arc::new(Mutex::new(AppendQueue {
                    waiting: VecDeque::new(),
                    draining: true,
                }));
                map.insert(target_space.clone(), Arc::clone(&q));
                (Some(q), Some(item))
            } else {
                (None, Some(item))
            }
        };

        let Some(queue) = queue_opt else {
            // Over 256 spaces actively draining concurrently: run a single-entry batch directly.
            let single = lead_item.into_iter().collect();
            self.record_batch_size(1);
            run_batch(target_space.as_deref(), single);
            return recv_done(&rx);
        };

        let my_lead_item = match lead_item {
            Some(first) => first,
            None => {
                let deadline = Instant::now() + wait_timeout;
                let rem = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(rem) {
                    Ok(AppendWait::Done(res)) => return res,
                    Ok(AppendWait::BecomeDrainer(item)) => *item,
                    Err(RecvTimeoutError::Disconnected) => {
                        return Err(StateError::Unavailable {
                            store: STORE,
                            message: "journal append drainer exited without replying".to_owned(),
                            retryable: true,
                        });
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        // Cancel atomically ONLY while still unclaimed in `q.waiting`, and drop
                        // the removed `AppendItem` (and any caller closure captures) AFTER
                        // releasing the queue mutex so a re-entrant Drop can never deadlock.
                        let removed = {
                            let mut q = queue
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                            q.waiting
                                .iter()
                                .position(|w| w.id == item_id)
                                .and_then(|pos| q.waiting.remove(pos))
                        };
                        if let Some(cancelled_item) = removed {
                            drop(cancelled_item);
                            return Err(StateError::Timeout { store: STORE });
                        }
                        match rx.recv() {
                            Ok(AppendWait::Done(res)) => return res,
                            Ok(AppendWait::BecomeDrainer(item)) => *item,
                            Err(_) => {
                                return Err(StateError::Unavailable {
                                    store: STORE,
                                    message: "journal append drainer exited without replying"
                                        .to_owned(),
                                    retryable: true,
                                });
                            }
                        }
                    }
                }
            }
        };

        // Run AT MOST ONE batch (always including `my_lead_item` at index 0), hand off leadership
        // to the next waiter (or reclaim the idle queue), and return our own committed result.
        let mut guard = DrainGuard {
            by_space: &self.by_space,
            target_space: &target_space,
            queue: &queue,
            finished: false,
        };
        let mut batch = Vec::with_capacity(APPEND_BATCH);
        batch.push(my_lead_item);
        {
            let mut q = queue
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let extra = q.waiting.len().min(APPEND_BATCH.saturating_sub(1));
            batch.extend(q.waiting.drain(..extra));
        }
        self.record_batch_size(batch.len());
        run_batch(target_space.as_deref(), batch);
        guard.finished = true;
        handoff_or_reclaim(&self.by_space, &target_space, &queue);

        recv_done(&rx)
    }

    fn record_batch_size(&self, len: usize) {
        self.max_batch_seen.fetch_max(len, Ordering::Relaxed);
    }
}

#[cfg(feature = "testkit")]
struct BatchMetrics {
    last_sync_commit: Arc<Mutex<Option<String>>>,
    bulk_journal_chunks: Arc<AtomicUsize>,
    bulk_event_chunks: Arc<AtomicUsize>,
}

fn recv_done(rx: &mpsc::Receiver<AppendWait>) -> StateResult<u64> {
    match rx.recv() {
        Ok(AppendWait::Done(res)) => res,
        Ok(AppendWait::BecomeDrainer(_)) | Err(_) => Err(StateError::Unavailable {
            store: STORE,
            message: "journal append dropped before replying".to_owned(),
            retryable: true,
        }),
    }
}

fn panic_payload_message(payload: &(dyn Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "non-string panic payload".to_owned()
    }
}

/// Lock `<state>.head FOR NO KEY UPDATE` and enforce at least `synchronous_commit = local` inside
/// the transaction whenever the server/role default is `off` (preserving stronger configured
/// replication settings like `on`, `remote_write`, or `remote_apply`) in a single round trip.
async fn lock_state_head_for_journal(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &crate::SchemaName,
) -> Result<(StateHeadRow, String), StoreError> {
    let sql = format!(
        "SELECT journal_seq, current_epoch, live_epochs, store_id, \
                CASE WHEN pg_catalog.current_setting('synchronous_commit') OPERATOR(pg_catalog.=) 'off' \
                     THEN pg_catalog.set_config('synchronous_commit', 'local', true) \
                     ELSE pg_catalog.current_setting('synchronous_commit') \
                END \
         FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1 FOR NO KEY UPDATE",
        s = schema.as_str()
    );
    let row = tx
        .query_typed_opt(&sql, &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::Corrupt(format!("missing {}.head row", schema.as_str())))?;
    let journal_seq = u64::try_from(row.get::<_, i64>(0))
        .map_err(|_| StoreError::Corrupt("negative state journal_seq".to_owned()))?;
    let current_epoch = u64::try_from(row.get::<_, i64>(1))
        .map_err(|_| StoreError::Corrupt("negative state current_epoch".to_owned()))?;
    let raw_live: Vec<i64> = row.get(2);
    let mut live_epochs = Vec::with_capacity(raw_live.len());
    for ep in raw_live {
        live_epochs.push(
            u64::try_from(ep)
                .map_err(|_| StoreError::Corrupt("negative state live_epoch".to_owned()))?,
        );
    }
    let store_id: String = row.get(3);
    let sync_commit: String = row.get(4);
    Ok((
        StateHeadRow {
            journal_seq,
            current_epoch,
            live_epochs,
            store_id,
        },
        sync_commit,
    ))
}

struct SealedJournalRow {
    seq: i64,
    epoch: i64,
    trace_id: Option<String>,
    at_ms: i64,
    wk: Vec<u8>,
    sm: Vec<u8>,
    sl: Vec<u8>,
}

impl SealedJournalRow {
    fn approx_bytes(&self) -> usize {
        self.trace_id.as_ref().map_or(0, String::len)
            + self.wk.len()
            + self.sm.len()
            + self.sl.len()
            + 64
    }
}

struct SealedEventRow {
    seq: i64,
    journal_seq: i64,
    trace_id: Option<String>,
    at_ms: i64,
    access_lit: String,
    wk: Vec<u8>,
    sm: Vec<u8>,
    se: Vec<u8>,
}

impl SealedEventRow {
    fn approx_bytes(&self) -> usize {
        self.trace_id.as_ref().map_or(0, String::len)
            + self.access_lit.len()
            + self.wk.len()
            + self.sm.len()
            + self.se.len()
            + 64
    }
}

/// Partition indices `0..len` into non-empty contiguous byte-bounded slices (each slice has at
/// least one element so a single row exceeding `max_bytes` still flushes cleanly).
fn chunk_ranges(
    len: usize,
    max_bytes: usize,
    size_at: impl Fn(usize) -> usize,
) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut start = 0usize;
    while start < len {
        let mut end = start + 1;
        let mut bytes = size_at(start);
        while end < len {
            let next = size_at(end);
            if bytes.saturating_add(next) > max_bytes {
                break;
            }
            bytes = bytes.saturating_add(next);
            end += 1;
        }
        ranges.push((start, end));
        start = end;
    }
    ranges
}

fn run_append_batch(
    ctx: &PgStateContext,
    projection: &Arc<dyn Projection>,
    target_space: Option<&str>,
    batch: Vec<AppendItem>,
    max_bulk_bytes: usize,
    #[cfg(feature = "testkit")] metrics: BatchMetrics,
) {
    if batch.is_empty() {
        return;
    }
    let mut replies: Vec<SyncSender<AppendWait>> = Vec::with_capacity(batch.len());
    let mut line_fns: Vec<Box<dyn FnOnce(u64) -> String + Send>> = Vec::with_capacity(batch.len());
    for item in batch {
        replies.push(item.reply);
        line_fns.push(item.line_fn);
    }

    let s = ctx.schema().as_str().to_owned();
    let ctx_bg = ctx.clone();
    let projection = Arc::clone(projection);
    let target_owned = target_space.map(ToOwned::to_owned);

    let batch_res: Result<Vec<StateResult<u64>>, StoreError> =
        ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            if let Some(sp) = target_owned.as_deref() {
                lock_space_events_op(&tx, &ctx_bg, sp).await?;
            }
            let (head, sync_commit) = lock_state_head_for_journal(&tx, ctx_bg.schema()).await?;
            #[cfg(feature = "testkit")]
            {
                *metrics
                    .last_sync_commit
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(sync_commit);
            }
            #[cfg(not(feature = "testkit"))]
            let _ = sync_commit;

            let epoch = head.current_epoch;
            let epoch_i64 = i64::try_from(epoch)
                .map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
            let ek = ctx_bg.epoch_key(epoch)?;
            let lk = ctx_bg.epoch_lookup_key(epoch)?;

            let mut current_seq = head.journal_seq;
            let mut last_at_ms: i64 = 0;
            // Sample the database clock at most once per batch for entries lacking `timestamp_ms`.
            let mut batch_fallback_now: Option<i64> = None;

            let mut ev_state = if let Some(sp) = target_owned.as_deref() {
                let space_lookup = lookup_value(&lk, LookupDomain::Space, sp.as_bytes());
                let prev = read_event_head_for_update(&tx, &ctx_bg, &head, sp).await?;
                let next_ev = prev.map_or(0, |(ev, _)| ev);
                Some((space_lookup, next_ev, 0u64, 0i64, false))
            } else {
                None
            };

            let n = line_fns.len();
            let mut staged_journal: Vec<SealedJournalRow> = Vec::with_capacity(n);
            let mut staged_events: Vec<SealedEventRow> = Vec::with_capacity(n);
            let mut outcomes: Vec<StateResult<u64>> = Vec::with_capacity(n);

            for line_fn in line_fns {
                let next_seq = current_seq
                    .checked_add(1)
                    .ok_or_else(|| StoreError::Corrupt("journal_seq overflow".to_owned()))?;
                let next_seq_i64 = i64::try_from(next_seq)
                    .map_err(|_| StoreError::Corrupt("journal_seq exceeds i64".to_owned()))?;

                let next_ev_seq_opt = ev_state.as_ref().map(|(_, ev_seq, _, _, _)| {
                    ev_seq
                        .checked_add(1)
                        .ok_or_else(|| StoreError::Corrupt("event_seq overflow".to_owned()))
                });
                let next_ev_seq = match next_ev_seq_opt {
                    Some(Ok(v)) => Some(v),
                    Some(Err(e)) => return Err(e),
                    None => None,
                };

                // Isolate ALL per-item caller and projection callbacks inside `catch_unwind` BEFORE
                // staging so a panic or validation error in `line_fn`, `projection.entry`,
                // `view.event`, or `projection.event` never aborts or unwinds valid siblings.
                let target_ref = target_owned.as_deref();
                let projection_ref = projection.as_ref();
                let item_parsed = catch_unwind(AssertUnwindSafe(|| {
                    let line = line_fn(next_seq);
                    if line.contains('\0') {
                        return Err(StateError::Invalid(
                            "journal entry line must not contain NUL bytes".to_owned(),
                        ));
                    }
                    let view = projection_ref.entry(line.as_bytes()).map_err(|e| {
                        StateError::Invalid(format!("journal entry line failed projection: {e}"))
                    })?;
                    if view.seq() != next_seq {
                        return Err(StateError::Invalid(format!(
                            "journal entry seq {} does not match assigned seq {next_seq}",
                            view.seq()
                        )));
                    }
                    let view_space = view.space();
                    if let Some(sp) = target_ref
                        && view_space.as_deref() != Some(sp)
                    {
                        return Err(StateError::Invalid(format!(
                            "journal entry projected space {:?} does not match caller space `{sp}`",
                            view_space
                        )));
                    }
                    let trace_id = view.trace_id().map(ToOwned::to_owned);
                    if trace_id.as_deref().is_some_and(|t| t.contains('\0')) {
                        return Err(StateError::Invalid(
                            "journal entry trace_id must not contain NUL bytes".to_owned(),
                        ));
                    }
                    let entry_ts = view.timestamp_ms();
                    let projected_event = if let (Some(sp), Some(ev_seq_next)) =
                        (target_ref, next_ev_seq)
                    {
                        let event_line = view.event(sp, ev_seq_next).map_err(|e| {
                            let message = format!("event projection for `{sp}` failed: {e}");
                            match e {
                                LineError::Damaged(_) => StateError::Invalid(message),
                                other => other.into_state(STORE, message),
                            }
                        })?;
                        let ev_view = projection_ref.event(event_line.as_bytes()).map_err(|e| {
                            StateError::Corrupt {
                                store: STORE,
                                message: format!("projected event failed parse: {e:?}"),
                            }
                        })?;
                        if ev_view.seq() != ev_seq_next {
                            return Err(StateError::Corrupt {
                                store: STORE,
                                message: format!(
                                    "projected event seq {} does not match assigned event seq {ev_seq_next}",
                                    ev_view.seq()
                                ),
                            });
                        }
                        if ev_view.journal_seq() != next_seq {
                            return Err(StateError::Corrupt {
                                store: STORE,
                                message: format!(
                                    "projected event journal_seq {} does not match assigned journal seq {next_seq}",
                                    ev_view.journal_seq()
                                ),
                            });
                        }
                        if ev_view.space() != Some(sp) {
                            return Err(StateError::Corrupt {
                                store: STORE,
                                message: format!(
                                    "projected event space {:?} does not match caller space `{sp}`",
                                    ev_view.space()
                                ),
                            });
                        }
                        let access_tokens = ev_view.access().map(|a| a.to_vec());
                        Some((ev_seq_next, event_line, access_tokens))
                    } else {
                        None
                    };
                    Ok((line, view_space, trace_id, entry_ts, projected_event))
                }));

                let (line, view_space, trace_id, entry_ts, projected_event) = match item_parsed {
                    Ok(Ok(parsed)) => parsed,
                    Ok(Err(err)) => {
                        outcomes.push(Err(err));
                        continue;
                    }
                    Err(payload) => {
                        let detail = panic_payload_message(payload.as_ref());
                        outcomes.push(Err(StateError::Failed {
                            store: STORE,
                            message: format!("journal append callback or projection panicked: {detail}"),
                        }));
                        continue;
                    }
                };

                let at_ms = match entry_ts {
                    Some(ts) => ts,
                    None => {
                        if let Some(ts) = batch_fallback_now {
                            ts
                        } else {
                            let ts =
                                effective_now_tx(&tx, ctx_bg.clock_mode(), now_ms()).await?;
                            batch_fallback_now = Some(ts);
                            ts
                        }
                    }
                };

                let row_pk = next_seq.to_string();
                let mirror = JournalMirror {
                    seq: next_seq,
                    trace_id: trace_id.clone(),
                    at_ms,
                    space: view_space,
                };
                let (wk, sm, sl) = seal_state_row(
                    &ek,
                    epoch,
                    JOURNAL_TABLE,
                    &row_pk,
                    &row_pk,
                    "sealed_line",
                    &mirror,
                    line.as_bytes(),
                    PaddingBucket::Content,
                )?;
                staged_journal.push(SealedJournalRow {
                    seq: next_seq_i64,
                    epoch: epoch_i64,
                    trace_id: trace_id.clone(),
                    at_ms,
                    wk,
                    sm,
                    sl,
                });

                if let (
                    Some((space_lookup, ev_seq, last_jseq, last_ev_at, dirty)),
                    Some(sp),
                    Some((next_ev_seq, event_line, access_tokens)),
                ) = (
                    ev_state.as_mut(),
                    target_owned.as_deref(),
                    projected_event,
                ) {
                    let ev_seq_i64 = i64::try_from(next_ev_seq)
                        .map_err(|_| StoreError::invalid("event seq exceeds i64"))?;
                    let access_lookups = compute_access_lookups(&lk, access_tokens.as_deref());
                    let access_lit = format_bytea_array(&access_lookups);
                    let ev_pk = composite_row_pk(&[space_lookup.as_slice(), &next_ev_seq.to_be_bytes()]);
                    let ev_id = format!("{sp}:{next_ev_seq}");
                    let ev_mirror = EventMirror {
                        space: sp.to_owned(),
                        space_lookup: encode_hex(space_lookup.as_slice()),
                        seq: next_ev_seq,
                        journal_seq: next_seq,
                        trace_id: trace_id.clone(),
                        at_ms,
                        access_tokens,
                        access_lookups: access_lookups.iter().map(|b| encode_hex(b)).collect(),
                    };
                    let (ev_wk, ev_sm, ev_se) = seal_state_row(
                        &ek,
                        epoch,
                        EVENTS_TABLE,
                        &ev_pk,
                        &ev_id,
                        "sealed_event",
                        &ev_mirror,
                        event_line.as_bytes(),
                        PaddingBucket::Content,
                    )?;
                    staged_events.push(SealedEventRow {
                        seq: ev_seq_i64,
                        journal_seq: next_seq_i64,
                        trace_id,
                        at_ms,
                        access_lit,
                        wk: ev_wk,
                        sm: ev_sm,
                        se: ev_se,
                    });
                    *ev_seq = next_ev_seq;
                    *last_jseq = next_seq;
                    *last_ev_at = at_ms;
                    *dirty = true;
                }

                current_seq = next_seq;
                last_at_ms = at_ms;
                outcomes.push(Ok(next_seq));
            }

            if staged_journal.is_empty() {
                tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                return Ok(outcomes);
            }

            // Execute the DB writes and COMMIT; if any DB statement or COMMIT fails, preserve
            // every pre-staging per-item rejection (`Err`) in `outcomes` and apply the transaction
            // error ONLY to entries whose writes depended on commit (`Ok`).
            let commit_res: Result<(), StoreError> = async {
                if let (Some(sp), Some((space_lookup, ev_seq, last_jseq, last_ev_at, true))) =
                    (target_owned.as_deref(), ev_state.as_ref())
                {
                    let sl_slice = space_lookup.as_slice();
                    let ev_chunks = chunk_ranges(staged_events.len(), max_bulk_bytes, |i| {
                        staged_events[i].approx_bytes()
                    });
                    for (start, end) in ev_chunks {
                        let chunk = &staged_events[start..end];
                        let ev_seqs: Vec<i64> = chunk.iter().map(|r| r.seq).collect();
                        let ev_jseqs: Vec<i64> = chunk.iter().map(|r| r.journal_seq).collect();
                        let ev_traces: Vec<Option<&str>> =
                            chunk.iter().map(|r| r.trace_id.as_deref()).collect();
                        let ev_ats: Vec<i64> = chunk.iter().map(|r| r.at_ms).collect();
                        let ev_access: Vec<&str> =
                            chunk.iter().map(|r| r.access_lit.as_str()).collect();
                        let ev_wks: Vec<&[u8]> = chunk.iter().map(|r| r.wk.as_slice()).collect();
                        let ev_sms: Vec<&[u8]> = chunk.iter().map(|r| r.sm.as_slice()).collect();
                        let ev_ses: Vec<&[u8]> = chunk.iter().map(|r| r.se.as_slice()).collect();
                        let inserted = tx
                            .execute_typed(
                                &format!(
                                    "INSERT INTO {s}.{EVENTS_TABLE} \
                                     (space_lookup, seq, journal_seq, epoch, trace_id, at_ms, access, wrapped_key, sealed_mirror, sealed_event) \
                                     SELECT $1, u.seq, u.journal_seq, $2, u.trace_id, u.at_ms, u.access_lit::bytea[], u.wk, u.sm, u.se \
                                     FROM unnest(\
                                         $3::bigint[], $4::bigint[], $5::text[], $6::bigint[], \
                                         $7::text[], $8::bytea[], $9::bytea[], $10::bytea[]\
                                     ) AS u(seq, journal_seq, trace_id, at_ms, access_lit, wk, sm, se) \
                                     ON CONFLICT (space_lookup, seq) DO NOTHING"
                                ),
                                &[
                                    (&sl_slice, Type::BYTEA),
                                    (&epoch_i64, Type::INT8),
                                    (&ev_seqs, Type::INT8_ARRAY),
                                    (&ev_jseqs, Type::INT8_ARRAY),
                                    (&ev_traces, Type::TEXT_ARRAY),
                                    (&ev_ats, Type::INT8_ARRAY),
                                    (&ev_access, Type::TEXT_ARRAY),
                                    (&ev_wks, Type::BYTEA_ARRAY),
                                    (&ev_sms, Type::BYTEA_ARRAY),
                                    (&ev_ses, Type::BYTEA_ARRAY),
                                ],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        #[cfg(feature = "testkit")]
                        metrics.bulk_event_chunks.fetch_add(1, Ordering::Relaxed);
                        if inserted != chunk.len() as u64 {
                            return Err(StoreError::Conflict {
                                current: Some(format!(
                                    "event conflict while inserting `{sp}` batch"
                                )),
                            });
                        }
                    }
                    upsert_event_head_tx(
                        &tx,
                        &ctx_bg,
                        &head,
                        &ek,
                        epoch,
                        epoch_i64,
                        sp,
                        sl_slice,
                        *ev_seq,
                        *last_jseq,
                        *last_ev_at,
                    )
                    .await?;
                }

                let head_seq_i64 = i64::try_from(current_seq)
                    .map_err(|_| StoreError::Corrupt("journal_seq exceeds i64".to_owned()))?;
                let j_chunks = chunk_ranges(staged_journal.len(), max_bulk_bytes, |i| {
                    staged_journal[i].approx_bytes()
                });
                let last_idx = j_chunks.len() - 1;
                for (idx, (start, end)) in j_chunks.into_iter().enumerate() {
                    let chunk = &staged_journal[start..end];
                    let seqs: Vec<i64> = chunk.iter().map(|r| r.seq).collect();
                    let epochs: Vec<i64> = chunk.iter().map(|r| r.epoch).collect();
                    let trace_ids: Vec<Option<&str>> =
                        chunk.iter().map(|r| r.trace_id.as_deref()).collect();
                    let at_mss: Vec<i64> = chunk.iter().map(|r| r.at_ms).collect();
                    let wks: Vec<&[u8]> = chunk.iter().map(|r| r.wk.as_slice()).collect();
                    let sms: Vec<&[u8]> = chunk.iter().map(|r| r.sm.as_slice()).collect();
                    let sls: Vec<&[u8]> = chunk.iter().map(|r| r.sl.as_slice()).collect();

                    if idx < last_idx {
                        tx.execute_typed(
                            &format!(
                                "INSERT INTO {s}.{JOURNAL_TABLE} \
                                 (seq, epoch, trace_id, at_ms, wrapped_key, sealed_mirror, sealed_line) \
                                 SELECT * FROM unnest(\
                                     $1::bigint[], $2::bigint[], $3::text[], $4::bigint[], \
                                     $5::bytea[], $6::bytea[], $7::bytea[]\
                                 )"
                            ),
                            &[
                                (&seqs, Type::INT8_ARRAY),
                                (&epochs, Type::INT8_ARRAY),
                                (&trace_ids, Type::TEXT_ARRAY),
                                (&at_mss, Type::INT8_ARRAY),
                                (&wks, Type::BYTEA_ARRAY),
                                (&sms, Type::BYTEA_ARRAY),
                                (&sls, Type::BYTEA_ARRAY),
                            ],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    } else {
                        let updated = tx
                            .execute_typed(
                                &format!(
                                    "WITH ins AS (\
                                         INSERT INTO {s}.{JOURNAL_TABLE} \
                                         (seq, epoch, trace_id, at_ms, wrapped_key, sealed_mirror, sealed_line) \
                                         SELECT * FROM unnest(\
                                             $1::bigint[], $2::bigint[], $3::text[], $4::bigint[], \
                                             $5::bytea[], $6::bytea[], $7::bytea[]\
                                         )\
                                     ) \
                                     UPDATE {s}.head \
                                     SET journal_seq = $8, updated_at = $9 \
                                     WHERE id OPERATOR(pg_catalog.=) 1"
                                ),
                                &[
                                    (&seqs, Type::INT8_ARRAY),
                                    (&epochs, Type::INT8_ARRAY),
                                    (&trace_ids, Type::TEXT_ARRAY),
                                    (&at_mss, Type::INT8_ARRAY),
                                    (&wks, Type::BYTEA_ARRAY),
                                    (&sms, Type::BYTEA_ARRAY),
                                    (&sls, Type::BYTEA_ARRAY),
                                    (&head_seq_i64, Type::INT8),
                                    (&last_at_ms, Type::INT8),
                                ],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        if updated != 1 {
                            return Err(StoreError::Corrupt(format!("missing {s}.head row")));
                        }
                    }
                    #[cfg(feature = "testkit")]
                    metrics.bulk_journal_chunks.fetch_add(1, Ordering::Relaxed);
                }

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(())
            }
            .await;

            if let Err(err) = commit_res {
                let mapped = map_store_to_state(STORE, err);
                for outcome in &mut outcomes {
                    if outcome.is_ok() {
                        *outcome = Err(mapped.clone());
                    }
                }
            }
            Ok(outcomes)
        });

    match batch_res {
        Ok(outcomes) => {
            for (reply, outcome) in replies.into_iter().zip(outcomes) {
                let _ = reply.send(AppendWait::Done(outcome));
            }
        }
        Err(err) => {
            let mapped = map_store_to_state(STORE, err);
            for reply in replies {
                let _ = reply.send(AppendWait::Done(Err(mapped.clone())));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;

    use super::*;

    #[test]
    fn drain_guard_recovers_after_drainer_panic_across_multiple_batches_and_reclaims_space() {
        let queues = AppendQueues::default();
        let (entered_tx, entered_rx) = mpsc::sync_channel::<()>(1);
        let (panic_tx, panic_rx) = mpsc::sync_channel::<()>(1);

        let q1 = queues.clone();
        let drainer1 = std::thread::spawn(move || {
            q1.enqueue_and_run(
                Some("alpha".to_owned()),
                Box::new(|seq| format!("{seq}")),
                Duration::from_secs(5),
                |_space, _batch| {
                    entered_tx.send(()).unwrap();
                    panic_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    panic!("simulated journal drainer unwind");
                },
            )
        });
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("drainer 1 entered batch");

        let total_waiters = APPEND_BATCH + 2;
        let next_seq = Arc::new(AtomicU64::new(1));
        let mut handles = Vec::with_capacity(total_waiters);
        for _ in 0..total_waiters {
            let q = queues.clone();
            let seq_gen = Arc::clone(&next_seq);
            handles.push(std::thread::spawn(move || {
                q.enqueue_and_run(
                    Some("alpha".to_owned()),
                    Box::new(|seq| format!("{seq}")),
                    Duration::from_secs(5),
                    |_space, batch| {
                        for item in batch {
                            let s = seq_gen.fetch_add(1, Ordering::SeqCst);
                            let _ = (item.line_fn)(s);
                            let _ = item.reply.send(AppendWait::Done(Ok(s)));
                        }
                    },
                )
            }));
        }

        let deadline = Instant::now() + Duration::from_secs(5);
        while queues.queued_waiters_for_space(Some("alpha")) < total_waiters {
            assert!(
                Instant::now() < deadline,
                "waiters did not enqueue within 5s"
            );
            std::thread::yield_now();
        }

        panic_tx.send(()).unwrap();
        assert!(drainer1.join().is_err(), "drainer 1 must panic");

        let mut seen = Vec::with_capacity(total_waiters);
        for h in handles {
            seen.push(
                h.join()
                    .unwrap()
                    .expect("waiter across post-panic batches must succeed"),
            );
        }
        seen.sort_unstable();
        assert_eq!(seen, (1..=(total_waiters as u64)).collect::<Vec<_>>());
        assert!(
            queues.by_space.lock().unwrap().is_empty(),
            "idle space queue must be reclaimed from by_space"
        );
    }

    #[test]
    fn queued_waiter_timeout_cancels_atomically_without_later_commit() {
        let queues = AppendQueues::default();
        let (entered_tx, entered_rx) = mpsc::sync_channel::<()>(1);
        let (release_tx, release_rx) = mpsc::sync_channel::<()>(1);

        let q1 = queues.clone();
        let drainer = std::thread::spawn(move || {
            q1.enqueue_and_run(
                Some("stall".to_owned()),
                Box::new(|seq| format!("{seq}")),
                Duration::from_secs(5),
                |_space, batch| {
                    entered_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    for item in batch {
                        let _ = (item.line_fn)(1);
                        let _ = item.reply.send(AppendWait::Done(Ok(1)));
                    }
                },
            )
        });
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("drainer entered");

        struct ReentrantDropGuard {
            queues: AppendQueues,
            dropped: Arc<AtomicBool>,
        }
        impl Drop for ReentrantDropGuard {
            fn drop(&mut self) {
                // Re-enters the same space queue lock during timeout cancellation; would deadlock
                // if `AppendItem` were dropped while still holding the queue mutex.
                assert_eq!(self.queues.queued_waiters_for_space(Some("stall")), 0);
                self.dropped.store(true, Ordering::SeqCst);
            }
        }

        let timed_out_ran = Arc::new(AtomicBool::new(false));
        let drop_ran = Arc::new(AtomicBool::new(false));
        let ran_flag = Arc::clone(&timed_out_ran);
        let guard = ReentrantDropGuard {
            queues: queues.clone(),
            dropped: Arc::clone(&drop_ran),
        };
        let err = queues
            .enqueue_and_run(
                Some("stall".to_owned()),
                Box::new(move |seq| {
                    let _keep = &guard;
                    ran_flag.store(true, Ordering::SeqCst);
                    format!("{seq}")
                }),
                Duration::from_millis(40),
                |_space, _batch| panic!("timed-out waiter must not become drainer"),
            )
            .expect_err("stalled waiter must time out");
        assert!(
            matches!(err, StateError::Timeout { store: "events" }),
            "expected StateError::Timeout, got {err:?}"
        );
        assert!(
            drop_ran.load(Ordering::SeqCst),
            "cancelled closure must drop cleanly outside the queue mutex"
        );
        assert_eq!(queues.queued_waiters_for_space(Some("stall")), 0);

        release_tx.send(()).unwrap();
        assert_eq!(drainer.join().unwrap().unwrap(), 1);
        assert!(
            !timed_out_ran.load(Ordering::SeqCst),
            "cancelled timed-out waiter must never execute or commit later"
        );
        assert!(queues.by_space.lock().unwrap().is_empty());
    }

    #[test]
    fn over_256_active_spaces_runs_direct_single_entry_batch() {
        let queues = AppendQueues::default();
        {
            let mut map = queues.by_space.lock().unwrap();
            for i in 0..MAX_ACTIVE_SPACE_QUEUES {
                map.insert(
                    Some(format!("busy-{i}")),
                    Arc::new(Mutex::new(AppendQueue {
                        waiting: VecDeque::new(),
                        draining: true,
                    })),
                );
            }
        }
        let ran_direct = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&ran_direct);
        let seq = queues
            .enqueue_and_run(
                Some("overflow-257".to_owned()),
                Box::new(|s| format!("{s}")),
                Duration::from_secs(1),
                |space, batch| {
                    assert_eq!(space, Some("overflow-257"));
                    assert_eq!(batch.len(), 1);
                    flag.store(true, Ordering::SeqCst);
                    for item in batch {
                        let _ = item.reply.send(AppendWait::Done(Ok(77)));
                    }
                },
            )
            .expect("257th active space must run directly without blocking");
        assert_eq!(seq, 77);
        assert!(ran_direct.load(Ordering::SeqCst));
        assert_eq!(
            queues.by_space.lock().unwrap().len(),
            MAX_ACTIVE_SPACE_QUEUES
        );
    }

    #[test]
    fn chunk_ranges_splits_by_byte_budget_and_keeps_oversized_single_row() {
        let sizes = [100usize, 100, 100, 500, 50, 50];
        let chunks = chunk_ranges(sizes.len(), 220, |i| sizes[i]);
        assert_eq!(chunks, vec![(0, 2), (2, 3), (3, 4), (4, 6)]);
    }

    #[test]
    fn handoff_skips_dropped_waiter_receivers_and_reclaims_idle_queue() {
        let queues = AppendQueues::default();
        let space = Some("dead-rx".to_owned());
        let (dead_tx, dead_rx) = mpsc::sync_channel(1);
        drop(dead_rx);
        let (live_tx, live_rx) = mpsc::sync_channel(1);

        let q = Arc::new(Mutex::new(AppendQueue {
            waiting: VecDeque::from([
                AppendItem {
                    id: 1,
                    line_fn: Box::new(|s| format!("{s}")),
                    reply: dead_tx,
                },
                AppendItem {
                    id: 2,
                    line_fn: Box::new(|s| format!("{s}")),
                    reply: live_tx,
                },
            ]),
            draining: true,
        }));
        queues
            .by_space
            .lock()
            .unwrap()
            .insert(space.clone(), Arc::clone(&q));

        handoff_or_reclaim(&queues.by_space, &space, &q);
        assert!(matches!(
            live_rx.recv_timeout(Duration::from_secs(1)),
            Ok(AppendWait::BecomeDrainer(_))
        ));
        assert!(queues.by_space.lock().unwrap().contains_key(&space));

        handoff_or_reclaim(&queues.by_space, &space, &q);
        assert!(queues.by_space.lock().unwrap().is_empty());
        assert!(!q.lock().unwrap().draining);
    }
}
