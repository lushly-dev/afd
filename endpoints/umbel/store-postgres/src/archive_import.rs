//! Streaming transactional space archive v1 import for `umbel-store-postgres` (phase 6
//! specification, sections 3.1, 6.1 and 6.2; D143, #3702).
//!
//! Replaces full-archive `Vec<ArchiveItem>` collection with a bounded producer-consumer pipeline
//! into one ACID `Transaction<'_>` (`head FOR UPDATE`). Validation failures, stream errors,
//! non-empty targets, or post-import digest mismatches roll back the transaction cleanly.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Condvar, Mutex, mpsc};

use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio_postgres::Transaction;
use umbel_store::archive::{ArchiveHeads, ArchiveItem, ArchiveMemoryKey, base64url_decode};
use umbel_store::{
    AccessSet, ChangeKind, ContentHash, DocGraph, DocumentWrite, Envelope, GraphBatch, Rev,
    StoreError, canonical_json, check_identifier, check_record, record_target,
};

use crate::archive_keys::{DestroyedMemoryKey, PgImportReport};
use crate::archive_stream::stream_digests_on_client;
use crate::documents::insert_sealed_change;
use crate::documents_codec::{
    parse_change_kind, seal_change_row, seal_document_row, seal_record_row,
    sync_graph_origin_access,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::graph::{
    insert_sealed_graph_edge, insert_sealed_graph_node, seal_graph_edge_row, seal_graph_node_row,
};
use crate::memory::archive_import_stream::StreamingMemoryImporter;
use crate::schema::SchemaName;
use crate::seal::{DataKey, EpochKey, LookupKey, canonical_access_tokens};
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, parse_rfc3339_ms, rev_to_i64};
use crate::tx::{HeadRow, TxMode, begin_space_write_tx, read_head_raw};

/// Maximum archive items buffered in one producer batch.
const IMPORT_BATCH_MAX_ITEMS: usize = 64;
/// Soft byte cap per producer batch so large document/memory payloads stay bounded in memory.
const IMPORT_BATCH_MAX_BYTES: usize = 4 * 1024 * 1024;
/// Maximum in-flight batches between the synchronous iterator thread and the async write task.
const CHANNEL_CAPACITY: usize = 2;

// ---------------------------------------------------------------------------
// Bounded Sync -> Async channel (safe on plain OS threads AND `in_blocking`)
// ---------------------------------------------------------------------------

struct ChannelInner<T> {
    queue: VecDeque<T>,
    capacity: usize,
    tx_closed: bool,
    rx_closed: bool,
}

struct ChannelState<T> {
    inner: Mutex<ChannelInner<T>>,
    not_full: Condvar,
    not_empty: Notify,
}

pub(crate) struct SyncSender<T> {
    state: Arc<ChannelState<T>>,
}

pub(crate) struct AsyncReceiver<T> {
    state: Arc<ChannelState<T>>,
}

pub(crate) fn sync_to_async_channel<T>(capacity: usize) -> (SyncSender<T>, AsyncReceiver<T>) {
    let cap = capacity.max(1);
    let state = Arc::new(ChannelState {
        inner: Mutex::new(ChannelInner {
            queue: VecDeque::with_capacity(cap),
            capacity: cap,
            tx_closed: false,
            rx_closed: false,
        }),
        not_full: Condvar::new(),
        not_empty: Notify::new(),
    });
    (
        SyncSender {
            state: Arc::clone(&state),
        },
        AsyncReceiver { state },
    )
}

impl<T> SyncSender<T> {
    /// Push `value`, blocking the calling OS thread on a `Condvar` while the queue is full.
    /// Returns `Err(value)` immediately if the async receiver has closed.
    pub(crate) fn send(&self, value: T) -> Result<(), T> {
        let mut guard = self
            .state
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while guard.queue.len() >= guard.capacity && !guard.rx_closed {
            guard = self
                .state
                .not_full
                .wait(guard)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        if guard.rx_closed {
            return Err(value);
        }
        guard.queue.push_back(value);
        drop(guard);
        self.state.not_empty.notify_one();
        Ok(())
    }
}

impl<T> Drop for SyncSender<T> {
    fn drop(&mut self) {
        let mut guard = self
            .state
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.tx_closed = true;
        drop(guard);
        self.state.not_empty.notify_one();
    }
}

impl<T> AsyncReceiver<T> {
    /// Await the next queued value, or `None` once the sender has dropped and the queue is drained.
    pub(crate) async fn recv(&mut self) -> Option<T> {
        loop {
            let notified = self.state.not_empty.notified();
            tokio::pin!(notified);
            // Register waiter before locking so a concurrent `send`/`Drop` can never lose a wakeup.
            notified.as_mut().enable();
            {
                let mut guard = self
                    .state
                    .inner
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some(val) = guard.queue.pop_front() {
                    drop(guard);
                    self.state.not_full.notify_one();
                    return Some(val);
                }
                if guard.tx_closed {
                    return None;
                }
            }
            notified.await;
        }
    }
}

impl<T> Drop for AsyncReceiver<T> {
    fn drop(&mut self) {
        let mut guard = self
            .state
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.rx_closed = true;
        drop(guard);
        self.state.not_full.notify_all();
    }
}

// ---------------------------------------------------------------------------
// Streaming change-log density and doc/record agreement validator
// ---------------------------------------------------------------------------

struct ChangeSummary {
    rev: Rev,
    kind: ChangeKind,
    target: String,
    content_hash: Option<String>,
    canonical_access: Vec<String>,
}

/// Validates dense change-log revisions (`1..=max_change_rev`), delete-change hash/access
/// agreement, and two-way agreement between the change log and current documents/records.
///
/// In canonical ascending `rev` order (`changes.jsonl`), every change is folded in O(1) without
/// buffering a `Vec<ChangeSummary>`. Non-canonical out-of-order streams fall back cleanly to
/// sorting only the out-of-order suffix at finalize time.
#[derive(Default)]
struct ChangeLogValidator {
    next_expected_rev: Rev,
    max_change_rev: Rev,
    out_of_order: Vec<ChangeSummary>,
    expected_docs: HashMap<String, (Rev, Option<String>, Vec<String>)>,
    expected_records: HashMap<String, (Rev, Option<String>, Vec<String>)>,
}

impl ChangeLogValidator {
    fn new() -> Self {
        Self {
            next_expected_rev: 1,
            ..Self::default()
        }
    }

    fn record_change(
        &mut self,
        rev: Rev,
        kind: ChangeKind,
        target: String,
        content_hash: Option<String>,
        canonical_access: Vec<String>,
    ) -> Result<(), StoreError> {
        self.max_change_rev = self.max_change_rev.max(rev);
        let summary = ChangeSummary {
            rev,
            kind,
            target,
            content_hash,
            canonical_access,
        };
        if self.out_of_order.is_empty() && rev == self.next_expected_rev {
            self.apply_in_order(summary)?;
            self.next_expected_rev = self
                .next_expected_rev
                .checked_add(1)
                .ok_or_else(|| StoreError::invalid("archive change rev overflow"))?;
        } else {
            self.out_of_order.push(summary);
        }
        Ok(())
    }

    fn apply_in_order(&mut self, ch: ChangeSummary) -> Result<(), StoreError> {
        match ch.kind {
            ChangeKind::Put => {
                self.expected_docs
                    .insert(ch.target, (ch.rev, ch.content_hash, ch.canonical_access));
            }
            ChangeKind::Delete => {
                let Some((_, prev_hash, prev_access)) = self.expected_docs.remove(&ch.target)
                else {
                    return Err(StoreError::invalid(format!(
                        "archive delete change rev {} targets `{}` with no live document",
                        ch.rev, ch.target
                    )));
                };
                if ch.canonical_access != prev_access {
                    return Err(StoreError::invalid(format!(
                        "archive delete change rev {} access disagrees with deleted document `{}`",
                        ch.rev, ch.target
                    )));
                }
                match (&ch.content_hash, &prev_hash) {
                    (Some(dh), Some(ph)) if dh == ph => {}
                    _ => {
                        return Err(StoreError::invalid(format!(
                            "archive delete change rev {} contentHash is missing or disagrees with deleted document `{}`",
                            ch.rev, ch.target
                        )));
                    }
                }
            }
            ChangeKind::Record => {
                self.expected_records
                    .insert(ch.target, (ch.rev, ch.content_hash, ch.canonical_access));
            }
            ChangeKind::Standing => {}
        }
        Ok(())
    }

    fn finish(
        mut self,
        seen_docs: &HashMap<String, (Rev, String, Vec<String>)>,
        seen_records: &HashMap<String, (Rev, String, Vec<String>)>,
        max_graph_rev: Rev,
    ) -> Result<Rev, StoreError> {
        if !self.out_of_order.is_empty() {
            let mut suffix = std::mem::take(&mut self.out_of_order);
            suffix.sort_by_key(|c| c.rev);
            for ch in suffix {
                if ch.rev != self.next_expected_rev {
                    return Err(StoreError::invalid(format!(
                        "archive change log is not dense: expected rev {}, found {}",
                        self.next_expected_rev, ch.rev
                    )));
                }
                self.apply_in_order(ch)?;
                self.next_expected_rev = self
                    .next_expected_rev
                    .checked_add(1)
                    .ok_or_else(|| StoreError::invalid("archive change rev overflow"))?;
            }
        }

        for (doc_id, (doc_rev, doc_hash, doc_access)) in seen_docs {
            match self.expected_docs.get(doc_id) {
                Some((exp_rev, Some(exp_hash), exp_access))
                    if *exp_rev == *doc_rev && exp_hash == doc_hash && exp_access == doc_access => {
                }
                _ => {
                    return Err(StoreError::invalid(format!(
                        "archived document `{doc_id}` (rev {doc_rev}) disagrees with the change log"
                    )));
                }
            }
        }
        for exp_id in self.expected_docs.keys() {
            if !seen_docs.contains_key(exp_id) {
                return Err(StoreError::invalid(format!(
                    "archive change log expects live document `{exp_id}`, which is missing"
                )));
            }
        }

        for (target, (rec_rev, rec_hash, rec_access)) in seen_records {
            match self.expected_records.get(target) {
                Some((exp_rev, Some(exp_hash), exp_access))
                    if *exp_rev == *rec_rev && exp_hash == rec_hash && exp_access == rec_access => {
                }
                _ => {
                    return Err(StoreError::invalid(format!(
                        "archived record `{target}` (rev {rec_rev}) disagrees with the change log"
                    )));
                }
            }
        }
        for exp_target in self.expected_records.keys() {
            if !seen_records.contains_key(exp_target) {
                return Err(StoreError::invalid(format!(
                    "archive change log expects live record `{exp_target}`, which is missing"
                )));
            }
        }

        if max_graph_rev > self.max_change_rev {
            return Err(StoreError::invalid(format!(
                "archived graph revision ({max_graph_rev}) is past change log head ({})",
                self.max_change_rev
            )));
        }
        Ok(self.max_change_rev)
    }
}

// ---------------------------------------------------------------------------
// Public entry points (`import_items`, `import_items_with_keys`)
// ---------------------------------------------------------------------------

enum ImportMsg {
    Batch {
        items: Vec<ArchiveItem>,
        extra_keys: Vec<(u64, (EpochKey, LookupKey))>,
    },
    Finish,
}

enum ReadyOutcome {
    Ready,
    MissingEpochs(Vec<u64>),
    Err(StoreError),
}

fn estimate_json_bytes(value: &Value) -> usize {
    match value {
        Value::Null => 4,
        Value::Bool(_) => 5,
        Value::Number(_) => 16,
        Value::String(s) => s.len() + 2,
        Value::Array(items) => 2 + items.iter().map(estimate_json_bytes).sum::<usize>(),
        Value::Object(map) => {
            2 + map
                .iter()
                .map(|(k, v)| k.len() + 4 + estimate_json_bytes(v))
                .sum::<usize>()
        }
    }
}

fn estimate_item_bytes(item: &ArchiveItem) -> usize {
    match item {
        ArchiveItem::Document { bytes, .. } => bytes.len() + 512,
        ArchiveItem::Memory { sealed, .. } => sealed.values().map(String::len).sum::<usize>() + 512,
        ArchiveItem::Record { body, .. } => estimate_json_bytes(body) + 256,
        ArchiveItem::Graph { contribution, .. } => estimate_json_bytes(contribution) + 128,
        _ => 256,
    }
}

/// Validate and atomically import `items` into an empty PostgreSQL space in one transaction
/// (`head FOR UPDATE`, section 3.1 and 6.2). Any validation error, stream error, or non-empty
/// target writes nothing.
pub(crate) fn import_items(
    ctx: &PgSpaceContext,
    items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
) -> Result<(), StoreError> {
    let _ = import_items_with_keys(
        ctx,
        items,
        &HashMap::new(),
        &HashMap::new(),
        None,
        None,
        None,
        false,
    )?;
    Ok(())
}

/// Validate and atomically stream `items` into an empty PostgreSQL space in one transaction,
/// wrapping any caller-supplied per-record `provided_keys` under `head.current_epoch`,
/// applying any D83 `destroyed_keys` (forget/purge) markers, verifying sealed payloads/mirrors,
/// indexing `memory_terms`, and optionally computing/verifying `archive_digest` and/or
/// `content_digest` inside the transaction before commit without buffering `Vec<ArchiveItem>`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn import_items_with_keys(
    ctx: &PgSpaceContext,
    items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    provided_keys: &HashMap<String, DataKey>,
    destroyed_keys: &HashMap<String, DestroyedMemoryKey>,
    source_archive_digest: Option<&str>,
    expected_archive_digest: Option<&ContentHash>,
    expected_content_digest: Option<&ContentHash>,
    compute_archive_digest: bool,
) -> Result<PgImportReport, StoreError> {
    umbel_store::blocking::check()?;

    let hint = ctx.read_head_hint()?;
    let mut sync_keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut loaded_epochs: HashSet<u64> = sync_keys.keys().copied().collect();

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let provided_keys = Arc::new(provided_keys.clone());
    let destroyed_keys = Arc::new(destroyed_keys.clone());
    let source_archive_digest = source_archive_digest.map(str::to_owned);
    let expected_archive_digest = expected_archive_digest.cloned();
    let expected_content_digest = expected_content_digest.cloned();

    type ActiveImportStream = (
        SyncSender<ImportMsg>,
        mpsc::Receiver<Result<PgImportReport, StoreError>>,
    );

    // Phase 1: acquire the write tx (`head FOR UPDATE`), confirm `head.current_epoch` is loaded,
    // and confirm the space is empty BEFORE pulling item #1 from `items`.
    let mut active_stream: Option<ActiveImportStream> = None;

    for _ in 0..MAX_EPOCH_RETRIES {
        let (tx_ch, rx_ch) = sync_to_async_channel::<ImportMsg>(CHANNEL_CAPACITY);
        let (ready_tx, ready_rx) = mpsc::sync_channel::<ReadyOutcome>(1);
        let (done_tx, done_rx) = mpsc::sync_channel::<Result<PgImportReport, StoreError>>(1);

        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = sync_keys.clone();
        let provided_c = Arc::clone(&provided_keys);
        let destroyed_c = Arc::clone(&destroyed_keys);
        let source_arch_c = source_archive_digest.clone();
        let expected_arch_c = expected_archive_digest.clone();
        let expected_cont_c = expected_content_digest.clone();

        ctx.pool.runtime().spawn(async move {
            let outcome = run_streaming_import_tx(
                pool_c,
                schema_c,
                space_c,
                keys_c,
                provided_c,
                destroyed_c,
                source_arch_c,
                expected_arch_c,
                expected_cont_c,
                compute_archive_digest,
                ready_tx,
                rx_ch,
            )
            .await;
            let _ = done_tx.send(outcome);
        })?;

        match ready_rx
            .recv()
            .map_err(|_| StoreError::Unavailable { retryable: true })?
        {
            ReadyOutcome::Ready => {
                active_stream = Some((tx_ch, done_rx));
                break;
            }
            ReadyOutcome::MissingEpochs(missing) => {
                drop(tx_ch);
                let _ = done_rx.recv();
                ctx.ensure_epochs_loaded(&mut sync_keys, &missing)?;
                loaded_epochs.extend(missing);
            }
            ReadyOutcome::Err(err) => {
                drop(tx_ch);
                let _ = done_rx.recv();
                return Err(err);
            }
        }
    }

    let Some((tx_ch, done_rx)) = active_stream else {
        return Err(StoreError::Busy);
    };

    // Phase 2: stream `items` into bounded batches while validating per-item invariants and
    // lazily preloading any referenced `MemoryKey::Wrapped` epochs on this sync thread.
    let mut seen_sort_keys = HashSet::new();
    let mut batch: Vec<ArchiveItem> = Vec::with_capacity(IMPORT_BATCH_MAX_ITEMS);
    let mut batch_bytes: usize = 0;
    let mut extra_keys: Vec<(u64, (EpochKey, LookupKey))> = Vec::new();

    let produce_res: Result<(), StoreError> = (|| {
        for item_res in items {
            let item = item_res?;
            item.validate()?;
            if !seen_sort_keys.insert(item.sort_key()) {
                return Err(StoreError::invalid(format!(
                    "the archive names one {} item twice",
                    item.file_name()
                )));
            }
            if matches!(item, ArchiveItem::Change { access: None, .. }) {
                return Err(StoreError::invalid(
                    "a change archive item must carry the access it was recorded with",
                ));
            }
            if let ArchiveItem::MemoryKey {
                key: ArchiveMemoryKey::Wrapped { epoch, .. },
                ..
            } = &item
                && !loaded_epochs.contains(epoch)
            {
                match ctx.ensure_epochs_loaded(&mut sync_keys, &[*epoch]) {
                    Ok(()) => {
                        loaded_epochs.insert(*epoch);
                        if let Some(pair) = sync_keys.get(epoch) {
                            extra_keys.push((*epoch, pair.clone()));
                        }
                    }
                    Err(StoreError::EpochMissing { .. }) => {
                        loaded_epochs.insert(*epoch);
                    }
                    Err(err) => return Err(err),
                }
            }

            batch_bytes += estimate_item_bytes(&item);
            batch.push(item);

            if batch.len() >= IMPORT_BATCH_MAX_ITEMS || batch_bytes >= IMPORT_BATCH_MAX_BYTES {
                let msg = ImportMsg::Batch {
                    items: std::mem::take(&mut batch),
                    extra_keys: std::mem::take(&mut extra_keys),
                };
                batch_bytes = 0;
                if tx_ch.send(msg).is_err() {
                    // Consumer terminated early with an error; break to retrieve it from `done_rx`.
                    return Ok(());
                }
            }
        }

        if !batch.is_empty() || !extra_keys.is_empty() {
            let msg = ImportMsg::Batch {
                items: std::mem::take(&mut batch),
                extra_keys: std::mem::take(&mut extra_keys),
            };
            if tx_ch.send(msg).is_err() {
                return Ok(());
            }
        }

        let _ = tx_ch.send(ImportMsg::Finish);
        Ok(())
    })();

    // Always drop sender before awaiting `done_rx` so the async transaction finishes rolling back
    // (or committing) cleanly before we return.
    drop(tx_ch);

    match produce_res {
        Ok(()) => {
            let report = done_rx
                .recv()
                .map_err(|_| StoreError::Unavailable { retryable: true })??;
            ctx.id_cache.clear();
            Ok(report)
        }
        Err(producer_err) => {
            let _ = done_rx.recv();
            Err(producer_err)
        }
    }
}

// ---------------------------------------------------------------------------
// Async write transaction consumer
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
async fn run_streaming_import_tx(
    pool: deadpool_postgres::Pool,
    schema: SchemaName,
    space_id: String,
    mut keys: EpochKeyMap,
    provided_keys: Arc<HashMap<String, DataKey>>,
    destroyed_keys: Arc<HashMap<String, DestroyedMemoryKey>>,
    source_archive_digest: Option<String>,
    expected_archive_digest: Option<ContentHash>,
    expected_content_digest: Option<ContentHash>,
    compute_archive_digest: bool,
    ready_tx: mpsc::SyncSender<ReadyOutcome>,
    mut rx_ch: AsyncReceiver<ImportMsg>,
) -> Result<PgImportReport, StoreError> {
    let mut client = match pool.get().await.map_err(|e| map_pool_error(&e)) {
        Ok(c) => c,
        Err(err) => {
            let _ = ready_tx.send(ReadyOutcome::Err(err));
            return Err(StoreError::Unavailable { retryable: true });
        }
    };
    let (tx, head) = match begin_space_write_tx(&mut client, &schema, TxMode::Admin).await {
        Ok(pair) => pair,
        Err(err) => {
            let _ = ready_tx.send(ReadyOutcome::Err(err));
            return Err(StoreError::Unavailable { retryable: true });
        }
    };
    if let Err(err) = tx
        .query_one(
            "SELECT pg_catalog.set_config('idle_in_transaction_session_timeout', '0', true)",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))
    {
        let _ = tx.rollback().await;
        let _ = ready_tx.send(ReadyOutcome::Err(err));
        return Err(StoreError::Unavailable { retryable: true });
    }
    let missing_epochs: Vec<u64> = head
        .live_epochs
        .iter()
        .copied()
        .chain(std::iter::once(head.current_epoch))
        .filter(|ep| !keys.contains_key(ep))
        .collect();
    if !missing_epochs.is_empty() {
        let first = missing_epochs[0];
        let _ = tx.rollback().await;
        let _ = ready_tx.send(ReadyOutcome::MissingEpochs(missing_epochs));
        return Err(StoreError::EpochMissing { epoch: first });
    }
    match is_space_tx_empty(&tx, &schema, &head).await {
        Ok(true) => {}
        Ok(false) => {
            let _ = tx.rollback().await;
            let _ = ready_tx.send(ReadyOutcome::Err(StoreError::Conflict {
                current: Some("target space is not empty".to_owned()),
            }));
            return Err(StoreError::Conflict {
                current: Some("target space is not empty".to_owned()),
            });
        }
        Err(err) => {
            let _ = tx.rollback().await;
            let _ = ready_tx.send(ReadyOutcome::Err(err));
            return Err(StoreError::Unavailable { retryable: true });
        }
    }

    if ready_tx.send(ReadyOutcome::Ready).is_err() {
        let _ = tx.rollback().await;
        return Err(StoreError::Unavailable { retryable: false });
    }

    let body_res: Result<PgImportReport, StoreError> = async {
    let s = schema.as_str();
    let mut seen_docs: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
    let mut seen_records: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
    let mut seen_kind_decls: HashMap<(String, String), ContentHash> = HashMap::new();
    let mut kinds_with_missing_standing: HashSet<(String, String)> = HashSet::new();
    let mut deferred_graph_origins: Vec<String> = Vec::new();
    let mut max_graph_rev: Rev = 0;
    let mut change_validator = ChangeLogValidator::new();
    let mut mem_importer = StreamingMemoryImporter::new();
    let mut finished = false;

    while let Some(msg) = rx_ch.recv().await {
        match msg {
            ImportMsg::Batch { items, extra_keys } => {
                for (ep, pair) in extra_keys {
                    keys.insert(ep, pair);
                }
                let (ek_cur, lk_cur) = keys
                    .get(&head.current_epoch)
                    .ok_or(StoreError::EpochMissing {
                        epoch: head.current_epoch,
                    })?
                    .clone();

                for item in items {
                    match item {
                        ArchiveItem::Document {
                            id,
                            rev,
                            bytes,
                            metadata,
                            envelope,
                            access,
                            sensitivity,
                            flags,
                            own,
                            held,
                        } => {
                            if let Some(own_val) = &own {
                                crate::lane::archive::check_own(own_val)?;
                            }
                            let raw_bytes = base64url_decode(&bytes)?;
                            let mut obj = metadata.as_object().cloned().ok_or_else(|| {
                                StoreError::invalid("document metadata must be an object")
                            })?;
                            obj.insert("id".to_owned(), Value::String(id));
                            obj.insert("envelope".to_owned(), envelope);
                            obj.insert("access".to_owned(), json!(access));
                            obj.insert("sensitivity".to_owned(), Value::String(sensitivity));
                            obj.insert("flags".to_owned(), json!(flags));
                            let meta_json =
                                serde_json::to_string(&Value::Object(obj)).map_err(|e| {
                                    StoreError::invalid(format!("document metadata json: {e}"))
                                })?;
                            let doc = DocumentWrite::from_metadata_json(&meta_json, raw_bytes)?;
                            doc.check(&space_id)?;
                            let doc_access = canonical_access_tokens(doc.access.tokens());
                            seen_docs.insert(
                                doc.id.clone(),
                                (rev, doc.content_hash.as_str().to_owned(), doc_access),
                            );

                            let sealed = seal_document_row(
                                &space_id,
                                head.current_epoch,
                                &ek_cur,
                                &lk_cur,
                                &doc,
                                rev,
                                held.clone(),
                                own.clone(),
                            )?;
                            tx.execute(
                                &format!(
                                    "INSERT INTO {s}.documents \
                                     (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, \
                                      flags, padded_size, updated_at, trace_id, access, wrapped_key, \
                                      sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)"
                                ),
                                &[
                                    &sealed.id_lookup,
                                    &sealed.rev_i64,
                                    &sealed.epoch_i64,
                                    &sealed.collection,
                                    &sealed.doc_type,
                                    &sealed.status,
                                    &sealed.sensitivity,
                                    &sealed.flags,
                                    &sealed.padded_size,
                                    &sealed.updated_at,
                                    &sealed.trace_id,
                                    &sealed.access,
                                    &sealed.wrapped_key,
                                    &sealed.sealed_id,
                                    &sealed.sealed_body,
                                    &sealed.sealed_meta,
                                    &sealed.sealed_mirror,
                                ],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;

                            let standing_own =
                                crate::lane::codec::StoredDocOwn::from_opt_value(own.as_ref())?;
                            let is_held = held.as_deref() == Some(doc.content_hash.as_str());
                            crate::lane::codec::upsert_doc_standing(
                                &tx,
                                &schema,
                                &space_id,
                                head.current_epoch,
                                &ek_cur,
                                &lk_cur,
                                &head.live_epochs,
                                &keys,
                                &crate::lane::codec::StoredDocStanding {
                                    doc_id: doc.id,
                                    rev,
                                    collection: doc.collection,
                                    content_hash: doc.content_hash.as_str().to_owned(),
                                    held: is_held,
                                    own: standing_own,
                                },
                            )
                            .await?;
                        }
                        ArchiveItem::Record {
                            ns,
                            record_kind,
                            id,
                            rev,
                            body,
                            envelope,
                            standing,
                        } => {
                            let parsed_standing = match standing {
                                Some(standing_val) => {
                                    let decl = crate::lane::archive::check_standing(
                                        &record_kind,
                                        &standing_val,
                                    )?;
                                    let decl_hash = decl.hash();
                                    let nk = (ns.clone(), record_kind.clone());
                                    if let Some(prev_hash) = seen_kind_decls.get(&nk) {
                                        if *prev_hash != decl_hash {
                                            return Err(StoreError::invalid(format!(
                                                "archive contains conflicting declarations for record kind `{ns}/{record_kind}`"
                                            )));
                                        }
                                    } else {
                                        seen_kind_decls.insert(nk, decl_hash);
                                    }
                                    Some((decl, standing_val))
                                }
                                None => None,
                            };
                            let env: Envelope = serde_json::from_value(envelope).map_err(|e| {
                                StoreError::invalid(format!("record envelope: {e}"))
                            })?;
                            check_record(&ns, &record_kind, &id, &body, &env, &space_id)?;
                            let hash = ContentHash::of(canonical_json(&body).as_bytes());
                            let rec_access = canonical_access_tokens(&env.access);
                            seen_records.insert(
                                record_target(&ns, &record_kind, &id),
                                (rev, hash.as_str().to_owned(), rec_access.clone()),
                            );

                            let sealed = seal_record_row(
                                &space_id,
                                head.current_epoch,
                                &ek_cur,
                                &lk_cur,
                                &ns,
                                &record_kind,
                                &id,
                                rev,
                                &hash,
                                &body,
                                &env,
                                None,
                            )?;
                            let rec_uid: i64 = tx
                                .query_one(
                                    &format!(
                                        "INSERT INTO {s}.records \
                                         (ns, kind, id_lookup, rev, epoch, updated_at, trace_id, access, \
                                          wrapped_key, sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) \
                                         RETURNING rec_uid"
                                    ),
                                    &[
                                        &sealed.ns,
                                        &sealed.kind,
                                        &sealed.id_lookup,
                                        &sealed.rev_i64,
                                        &sealed.epoch_i64,
                                        &sealed.updated_at,
                                        &sealed.trace_id,
                                        &sealed.access,
                                        &sealed.wrapped_key,
                                        &sealed.sealed_id,
                                        &sealed.sealed_body,
                                        &sealed.sealed_meta,
                                        &sealed.sealed_mirror,
                                    ],
                                )
                                .await
                                .map_err(|e| map_pg_error(&e))?
                                .get(0);

                            if let Some((decl, standing_val)) = &parsed_standing {
                                crate::lane::archive::import_standing(
                                    &tx,
                                    &schema,
                                    &space_id,
                                    head.current_epoch,
                                    &ek_cur,
                                    &lk_cur,
                                    rec_uid,
                                    &ns,
                                    &id,
                                    rev,
                                    &body,
                                    &env.observed_at,
                                    &rec_access,
                                    env.principal.as_deref(),
                                    decl,
                                    standing_val,
                                )
                                .await?;
                            } else {
                                kinds_with_missing_standing.insert((ns, record_kind));
                            }
                        }
                        ArchiveItem::Change {
                            rev,
                            change,
                            target,
                            content_hash,
                            trace_id,
                            at,
                            access,
                            principal,
                        } => {
                            let kind = parse_change_kind(&change)?;
                            if parse_rfc3339_ms(&at).is_none() {
                                return Err(StoreError::invalid(format!(
                                    "invalid change timestamp `{at}`"
                                )));
                            }
                            let access = access.ok_or_else(|| {
                                StoreError::invalid(
                                    "a change archive item must carry its access tokens",
                                )
                            })?;
                            let _ = AccessSet::new(access.iter().map(String::as_str))?;
                            let canonical_acc = canonical_access_tokens(&access);

                            change_validator.record_change(
                                rev,
                                kind,
                                target.clone(),
                                content_hash.clone(),
                                canonical_acc,
                            )?;

                            let sealed = seal_change_row(
                                &space_id,
                                head.current_epoch,
                                &ek_cur,
                                &lk_cur,
                                rev,
                                &change,
                                &target,
                                content_hash,
                                trace_id,
                                principal,
                                &at,
                                &access,
                            )?;
                            insert_sealed_change(&tx, &schema, &sealed).await?;
                        }
                        ArchiveItem::Graph {
                            origin,
                            rev,
                            contribution,
                        } => {
                            check_identifier("a graph origin", &origin)?;
                            let graph: DocGraph =
                                serde_json::from_value(contribution).map_err(|e| {
                                    StoreError::invalid(format!("graph contribution: {e}"))
                                })?;
                            let single_batch = GraphBatch {
                                entries: vec![(origin.clone(), Some(graph.clone()))],
                            };
                            single_batch.check()?;
                            max_graph_rev = max_graph_rev.max(rev);

                            let empty_access: Vec<String> = Vec::new();
                            let access = match seen_docs.get(&origin) {
                                Some((_, _, acc)) => acc.as_slice(),
                                None => {
                                    // Non-canonical order (`Graph` arrived before `Document`):
                                    // insert with empty access now and re-seal at finalize if the
                                    // origin document arrives later in the stream.
                                    deferred_graph_origins.push(origin.clone());
                                    empty_access.as_slice()
                                }
                            };
                            for node in &graph.nodes {
                                let sealed = seal_graph_node_row(
                                    &space_id,
                                    head.current_epoch,
                                    &ek_cur,
                                    &lk_cur,
                                    &origin,
                                    node,
                                    access,
                                )?;
                                insert_sealed_graph_node(&tx, &schema, &sealed).await?;
                            }
                            for edge in &graph.edges {
                                let sealed = seal_graph_edge_row(
                                    &space_id,
                                    head.current_epoch,
                                    &ek_cur,
                                    &lk_cur,
                                    &origin,
                                    edge,
                                    access,
                                )?;
                                insert_sealed_graph_edge(&tx, &schema, &sealed).await?;
                            }
                        }
                        mem_item @ (ArchiveItem::Memory { .. }
                        | ArchiveItem::MemoryKey { .. }
                        | ArchiveItem::MemoryChange { .. }
                        | ArchiveItem::MemoryErasure { .. }
                        | ArchiveItem::MemoryReceipt { .. }) => {
                            mem_importer
                                .ingest_item(
                                    &tx,
                                    s,
                                    &space_id,
                                    &head,
                                    &keys,
                                    &ek_cur,
                                    &lk_cur,
                                    &provided_keys,
                                    &destroyed_keys,
                                    source_archive_digest.as_deref(),
                                    mem_item,
                                )
                                .await?;
                        }
                    }
                }
            }
            ImportMsg::Finish => {
                finished = true;
                break;
            }
        }
    }

    if !finished {
        // Producer aborted or dropped early; returning Err triggers explicit `tx.rollback().await`.
        return Err(StoreError::Unavailable { retryable: false });
    }

    let max_change_rev = change_validator.finish(&seen_docs, &seen_records, max_graph_rev)?;

    for (ns, kind) in &kinds_with_missing_standing {
        crate::lane::mark_kind_stale_on_undeclared_put(&tx, &schema, ns, kind).await?;
    }

    for origin in &deferred_graph_origins {
        if let Some((_, _, acc)) = seen_docs.get(origin) {
            sync_graph_origin_access(
                &tx,
                &schema,
                &space_id,
                origin,
                acc,
                &head.live_epochs,
                &keys,
            )
            .await?;
        }
    }

    let head_rev_i64 = rev_to_i64(max_change_rev)?;
    tx.execute(
        &format!("UPDATE {s}.head SET doc_rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
        &[&head_rev_i64],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let applied_i64 = rev_to_i64(max_graph_rev)?;
    tx.execute(
        &format!("UPDATE {s}.graph_applied SET rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
        &[&applied_i64],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let (ek_cur, lk_cur) = keys
        .get(&head.current_epoch)
        .ok_or(StoreError::EpochMissing {
            epoch: head.current_epoch,
        })?
        .clone();
    mem_importer
        .finish(&tx, s, &space_id, &head, &keys, &ek_cur, &lk_cur)
        .await?;

    let head_after = read_head_raw(&tx, &schema).await?;
    let heads = ArchiveHeads {
        documents: head_after.doc_rev,
        memory: head_after.memory_rev,
    };

    let want_archive = compute_archive_digest || expected_archive_digest.is_some();
    let want_content = expected_content_digest.is_some();
    let (actual_arch, actual_cont) = if want_archive || want_content {
        let (arch, cont) = stream_digests_on_client(
            &tx,
            &schema,
            &space_id,
            &keys,
            &head_after,
            want_archive,
            want_content,
        )
        .await?;
        if let (Some(exp), Some(actual)) = (&expected_archive_digest, &arch)
            && actual != exp
        {
            return Err(StoreError::invalid(format!(
                "restored archive digest mismatch before commit (expected {}, got {})",
                exp.as_str(),
                actual.as_str()
            )));
        }
        if let (Some(exp), Some(actual)) = (&expected_content_digest, &cont)
            && actual != exp
        {
            return Err(StoreError::invalid(format!(
                "restored content digest mismatch before commit (expected {}, got {})",
                exp.as_str(),
                actual.as_str()
            )));
        }
        (arch, cont)
    } else {
        (None, None)
    };

    Ok(PgImportReport {
        heads,
        archive_digest: actual_arch,
        content_digest: actual_cont,
    })
    }
    .await;

    match body_res {
        Ok(report) => {
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(report)
        }
        Err(err) => {
            let _ = tx.rollback().await;
            Err(err)
        }
    }
}

async fn is_space_tx_empty(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    head: &HeadRow,
) -> Result<bool, StoreError> {
    if head.doc_rev > 0 || head.memory_rev > 0 {
        return Ok(false);
    }
    let s = schema.as_str();
    for table in [
        "documents",
        "doc_standing",
        "records",
        "record_kinds",
        "record_lane",
        "record_decisions",
        "changes",
        "graph_nodes",
        "graph_edges",
        "memory_records",
        "memory_changes",
    ] {
        let has_any: bool = tx
            .query_one(&format!("SELECT EXISTS (SELECT 1 FROM {s}.{table})"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if has_any {
            return Ok(false);
        }
    }
    let graph_rev: i64 = tx
        .query_one(
            &format!("SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    Ok(graph_rev == 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::PgRuntime;

    #[test]
    fn sync_to_async_channel_backpressure_and_ordering() {
        let rt = PgRuntime::new().unwrap();
        let (tx, mut rx) = sync_to_async_channel::<usize>(2);
        let (done_tx, done_rx) = mpsc::sync_channel(1);
        rt.spawn(async move {
            let mut got = Vec::new();
            while let Some(v) = rx.recv().await {
                got.push(v);
            }
            let _ = done_tx.send(got);
        })
        .unwrap();

        for i in 0..200 {
            tx.send(i).unwrap();
        }
        drop(tx);
        let got = done_rx.recv().unwrap();
        assert_eq!(got, (0..200).collect::<Vec<_>>());
    }

    #[test]
    fn sync_to_async_channel_wakes_producer_when_receiver_drops_early() {
        let rt = PgRuntime::new().unwrap();
        let (tx, mut rx) = sync_to_async_channel::<usize>(1);
        let (done_tx, done_rx) = mpsc::sync_channel(1);
        rt.spawn(async move {
            let first = rx.recv().await;
            drop(rx);
            let _ = done_tx.send(first);
        })
        .unwrap();

        let mut stopped = false;
        for i in 0..100 {
            if tx.send(i).is_err() {
                stopped = true;
                break;
            }
        }
        assert!(stopped, "producer must observe receiver close");
        assert_eq!(done_rx.recv().unwrap(), Some(0));
    }

    #[test]
    fn sync_to_async_channel_works_inside_current_thread_in_blocking() {
        let outer = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let pg_rt = Arc::new(PgRuntime::new().unwrap());
        let pg_rt_c = Arc::clone(&pg_rt);
        let sum = outer.block_on(async move {
            tokio::task::spawn_blocking(move || {
                umbel_store::blocking::in_blocking(move || {
                    let (tx, mut rx) = sync_to_async_channel::<u64>(2);
                    let (done_tx, done_rx) = mpsc::sync_channel(1);
                    pg_rt_c
                        .spawn(async move {
                            let mut acc = 0u64;
                            while let Some(v) = rx.recv().await {
                                acc += v;
                            }
                            let _ = done_tx.send(acc);
                        })
                        .unwrap();
                    for i in 1..=50 {
                        tx.send(i).unwrap();
                    }
                    drop(tx);
                    done_rx.recv().unwrap()
                })
            })
            .await
            .unwrap()
        });
        assert_eq!(sum, 1275);
    }

    #[test]
    fn change_log_validator_accepts_canonical_and_out_of_order_and_rejects_gaps() {
        let h1 = ContentHash::of(b"doc1").as_str().to_owned();
        let h2 = ContentHash::of(b"doc2").as_str().to_owned();
        let acc = vec!["space".to_owned()];

        // Canonical in-order stream (zero out_of_order buffering).
        let mut v = ChangeLogValidator::new();
        v.record_change(
            1,
            ChangeKind::Put,
            "a.md".into(),
            Some(h1.clone()),
            acc.clone(),
        )
        .unwrap();
        v.record_change(
            2,
            ChangeKind::Put,
            "b.md".into(),
            Some(h2.clone()),
            acc.clone(),
        )
        .unwrap();
        v.record_change(
            3,
            ChangeKind::Delete,
            "a.md".into(),
            Some(h1.clone()),
            acc.clone(),
        )
        .unwrap();
        assert!(v.out_of_order.is_empty());
        let docs = HashMap::from([("b.md".to_owned(), (2, h2.clone(), acc.clone()))]);
        assert_eq!(v.finish(&docs, &HashMap::new(), 2).unwrap(), 3);

        // Out-of-order stream (rev 2 before rev 1) still validates identically.
        let mut v_ooo = ChangeLogValidator::new();
        v_ooo
            .record_change(
                2,
                ChangeKind::Delete,
                "a.md".into(),
                Some(h1.clone()),
                acc.clone(),
            )
            .unwrap();
        v_ooo
            .record_change(
                1,
                ChangeKind::Put,
                "a.md".into(),
                Some(h1.clone()),
                acc.clone(),
            )
            .unwrap();
        assert_eq!(
            v_ooo.finish(&HashMap::new(), &HashMap::new(), 0).unwrap(),
            2
        );

        // Missing rev 2 rejected as non-dense.
        let mut v_gap = ChangeLogValidator::new();
        v_gap
            .record_change(
                1,
                ChangeKind::Put,
                "a.md".into(),
                Some(h1.clone()),
                acc.clone(),
            )
            .unwrap();
        v_gap
            .record_change(
                3,
                ChangeKind::Put,
                "b.md".into(),
                Some(h2.clone()),
                acc.clone(),
            )
            .unwrap();
        let docs_both = HashMap::from([
            ("a.md".to_owned(), (1, h1, acc.clone())),
            ("b.md".to_owned(), (3, h2, acc)),
        ]);
        assert!(v_gap.finish(&docs_both, &HashMap::new(), 0).is_err());
    }
}
