//! Consistent MVCC space snapshots, streaming space archive v1 `export` and `import`, and
//! streaming section 6.1 digests (`archive_digest` and `content_digest`) for `umbel-store-postgres`
//! (#3702; phase 6 specification, sections 2.2, 3.1, 6.1 and 6.2; D143).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, TryLockError, mpsc};

use serde_json::{Value, json};
use tokio_postgres::Transaction;
use umbel_store::archive::{
    ArchiveHeads, ArchiveItem, ArchiveMemoryKey, ArchiveSortKey, base64url_decode,
};
use umbel_store::{
    AccessSet, ChangeKind, ContentHash, DocGraph, DocumentWrite, Envelope, GraphBatch, Rev,
    SpaceSnapshot, StoreError, canonical_json, check_identifier, check_record, record_target,
};

use crate::archive_stream::{
    BatchSink, BoundedBridge, EXPORT_BATCH_SIZE, StreamedItem, stream_archive_in_tx,
    stream_digests_in_tx,
};
use crate::connect::PgDedicatedConnection;
use crate::documents::insert_sealed_change;
use crate::documents_codec::{
    parse_change_kind, seal_change_row, seal_document_row, seal_record_row,
    sync_graph_origin_access,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::graph::{
    insert_sealed_graph_edge, insert_sealed_graph_node, seal_graph_edge_row, seal_graph_node_row,
};
use crate::memory::archive_import::StreamingMemoryImporter;
use crate::rotation::SharedExportLease;
use crate::schema::SchemaName;
use crate::seal::{DataKey, EpochKey, LookupKey, canonical_access_tokens};
use crate::space::{
    EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, parse_rfc3339_ms, rev_to_i64, sorted_epochs,
};
use crate::tx::{
    HeadRow, TxAccess, TxMode, begin_read_tx, begin_space_write_tx, check_readable_head,
    read_head_raw,
};

/// RAII guard that aborts a [`BoundedBridge`] and waits for its peer task to finish if the sync
/// side unwinds (e.g. a panicking export sink or import iterator), preventing stranded workers or
/// held PostgreSQL locks (#3702).
struct BridgeAbortGuard<'a, T, R> {
    bridge: &'a BoundedBridge<T>,
    wait_rx: Option<mpsc::Receiver<R>>,
    armed: bool,
}

impl<'a, T, R> BridgeAbortGuard<'a, T, R> {
    fn new(bridge: &'a BoundedBridge<T>, wait_rx: mpsc::Receiver<R>) -> Self {
        Self {
            bridge,
            wait_rx: Some(wait_rx),
            armed: true,
        }
    }

    fn disarm(mut self) -> Option<mpsc::Receiver<R>> {
        self.armed = false;
        self.wait_rx.take()
    }
}

impl<T, R> Drop for BridgeAbortGuard<'_, T, R> {
    fn drop(&mut self) {
        if self.armed {
            self.bridge.abort();
            if let Some(rx) = self.wait_rx.take() {
                let _ = rx.recv();
            }
        }
    }
}

/// Async-side drop guard that aborts the bridge if the spawned worker task unwinds unexpectedly.
struct AsyncBridgeAbortGuard<T> {
    bridge: Arc<BoundedBridge<T>>,
    armed: bool,
}

impl<T> AsyncBridgeAbortGuard<T> {
    fn new(bridge: Arc<BoundedBridge<T>>) -> Self {
        Self {
            bridge,
            armed: true,
        }
    }

    fn disarm(mut self) {
        self.armed = false;
    }
}

impl<T> Drop for AsyncBridgeAbortGuard<T> {
    fn drop(&mut self) {
        if self.armed {
            self.bridge.abort();
        }
    }
}

/// Consistent read-only snapshot of a PostgreSQL space pinned to an open
/// `REPEATABLE READ READ ONLY` MVCC transaction on a dedicated connection without blocking
/// concurrent writers or buffering `Vec<ArchiveItem>` (#3702; section 6.2).
pub struct PgSpaceSnapshot {
    ctx: PgSpaceContext,
    heads: ArchiveHeads,
    head: HeadRow,
    keys: EpochKeyMap,
    snapshot_conn: PgDedicatedConnection,
    stream_lock: Mutex<()>,
}

impl std::fmt::Debug for PgSpaceSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgSpaceSnapshot")
            .field("heads", &self.heads)
            .field("store_id", &self.head.store_id)
            .finish()
    }
}

impl PgSpaceSnapshot {
    /// Open a consistent MVCC snapshot of `ctx` pinned in one `REPEATABLE READ READ ONLY`
    /// transaction on a dedicated connection.
    ///
    /// # Errors
    /// [`StoreError::Retired`], [`StoreError::Corrupt`], [`StoreError::EpochMissing`],
    /// [`StoreError::Busy`], [`StoreError::Unavailable`], [`StoreError::Io`].
    pub(crate) fn capture(ctx: &PgSpaceContext) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let hint = ctx.read_head_hint()?;
        let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);
        let snapshot_conn = ctx.pool.connect_dedicated()?;

        for _ in 0..MAX_EPOCH_RETRIES {
            let schema_c = ctx.schema.clone();
            let preloaded_c = preloaded.clone();

            let outcome: Result<HeadRow, Vec<u64>> =
                snapshot_conn.with_client(move |client_mutex| async move {
                    let client = client_mutex.lock().await;
                    client
                        .batch_execute("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let init_res: Result<Result<HeadRow, Vec<u64>>, StoreError> = async {
                        client
                            .query_one(
                                "SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true), \
                                        pg_catalog.set_config('default_transaction_read_only', 'on', true), \
                                        pg_catalog.set_config('idle_in_transaction_session_timeout', '0', true), \
                                        pg_catalog.set_config('umbel.mode', 'admin', true), \
                                        pg_catalog.set_config('umbel.reader', '', true)",
                                &[],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        let head = check_readable_head(&*client, &schema_c).await?;
                        let missing: Vec<u64> = head
                            .live_epochs
                            .iter()
                            .copied()
                            .filter(|ep| !preloaded_c.contains(ep))
                            .collect();
                        if !missing.is_empty() {
                            return Ok(Err(missing));
                        }
                        Ok(Ok(head))
                    }
                    .await;
                    match init_res {
                        Ok(Ok(head)) => Ok(Ok(head)),
                        Ok(Err(missing)) => {
                            let _ = client.batch_execute("ROLLBACK").await;
                            Ok(Err(missing))
                        }
                        Err(err) => {
                            let _ = client.batch_execute("ROLLBACK").await;
                            Err(err)
                        }
                    }
                })?;

            match outcome {
                Ok(head) => {
                    let heads = ArchiveHeads {
                        documents: head.doc_rev,
                        memory: head.memory_rev,
                    };
                    return Ok(Self {
                        ctx: ctx.clone(),
                        heads,
                        head,
                        keys,
                        snapshot_conn,
                        stream_lock: Mutex::new(()),
                    });
                }
                Err(missing) => {
                    ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    /// Hold the shared export lease and verify the space is not retired so `retire()` (which
    /// acquires the exclusive lease before writing its retired mark) cannot complete while the
    /// export lease session stays connected and streams plaintext (section 6.3).
    fn lock_not_retired(&self) -> Result<SharedExportLease, StoreError> {
        let lease = SharedExportLease::acquire(&self.ctx.pool, &self.ctx.schema)?;
        let schema = self.ctx.schema.clone();
        let head = lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let head = read_head_raw(&tx, &schema).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(head)
        })?;
        if head.retired_move_id.is_some() {
            self.ctx.id_cache.mark_retired();
            return Err(StoreError::Retired {
                to: head.retired_target,
            });
        }
        Ok(lease)
    }

    fn try_lock_stream(&self) -> Result<std::sync::MutexGuard<'_, ()>, StoreError> {
        match self.stream_lock.try_lock() {
            Ok(guard) => Ok(guard),
            Err(TryLockError::WouldBlock) => Err(StoreError::Busy),
            Err(TryLockError::Poisoned(poisoned)) => Ok(poisoned.into_inner()),
        }
    }

    fn compute_digest(
        &self,
        want_archive: bool,
        want_content: bool,
    ) -> Result<(Option<ContentHash>, Option<ContentHash>), StoreError> {
        umbel_store::blocking::check()?;
        let _guard = self.try_lock_stream()?;
        let lease = self.lock_not_retired()?;
        let lease_arc = Arc::new(lease);
        let lease_c = Arc::clone(&lease_arc);
        let client_arc = Arc::clone(self.snapshot_conn.client());
        let schema_c = self.ctx.schema.clone();
        let space_c = self.ctx.space_id.clone();
        let keys_c = self.keys.clone();
        let head_c = self.head.clone();

        let digests = self.ctx.pool.runtime().block_on(async move {
            let client = client_arc.lock().await;
            let _ = client.execute("CLOSE ALL", &[]).await;
            let res = stream_digests_in_tx(
                &*client,
                &schema_c,
                &space_c,
                &keys_c,
                &head_c,
                want_archive,
                want_content,
                Some(&lease_c),
            )
            .await;
            let _ = client.execute("CLOSE ALL", &[]).await;
            res
        })?;
        lease_arc.verify_alive()?;
        Ok(digests)
    }
}

impl SpaceSnapshot for PgSpaceSnapshot {
    fn heads(&self) -> ArchiveHeads {
        self.heads
    }

    fn store_id(&self) -> &str {
        &self.head.store_id
    }

    fn export(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let _guard = self.try_lock_stream()?;
        // Section 6.3: hold the shared export lease across the entire sink stream and verify the
        // dedicated lease session is still live before delivering each item so a disconnected
        // session can never keep streaming after `retire()` acquires the exclusive lease.
        let lease = self.lock_not_retired()?;

        struct BridgeSink {
            bridge: Arc<BoundedBridge<Result<Vec<StreamedItem>, StoreError>>>,
            aborted: bool,
        }

        impl BatchSink for BridgeSink {
            async fn push_batch(&mut self, batch: Vec<StreamedItem>) -> Result<(), StoreError> {
                if !self.bridge.send_async(Ok(batch)).await {
                    self.aborted = true;
                    return Err(StoreError::Unavailable { retryable: false });
                }
                Ok(())
            }
        }

        let bridge = Arc::new(BoundedBridge::<Result<Vec<StreamedItem>, StoreError>>::new(
            2,
        ));
        let bridge_prod = Arc::clone(&bridge);
        let client_arc = Arc::clone(self.snapshot_conn.client());
        let schema_c = self.ctx.schema.clone();
        let space_c = self.ctx.space_id.clone();
        let keys_c = self.keys.clone();
        let head_c = self.head.clone();
        let (done_tx, done_rx) = mpsc::sync_channel::<()>(1);

        self.ctx.pool.runtime().spawn(async move {
            let async_guard = AsyncBridgeAbortGuard::new(Arc::clone(&bridge_prod));
            let client = client_arc.lock().await;
            let _ = client.execute("CLOSE ALL", &[]).await;
            let mut batch_sink = BridgeSink {
                bridge: Arc::clone(&bridge_prod),
                aborted: false,
            };
            let res = stream_archive_in_tx(
                &*client,
                &schema_c,
                &space_c,
                &keys_c,
                &head_c,
                false,
                &mut batch_sink,
            )
            .await;
            let _ = client.execute("CLOSE ALL", &[]).await;
            drop(client);
            if let Err(err) = res
                && !batch_sink.aborted
            {
                let _ = bridge_prod.send_async(Err(err)).await;
            }
            bridge_prod.close();
            async_guard.disarm();
            let _ = done_tx.send(());
        })?;

        let abort_guard = BridgeAbortGuard::new(&bridge, done_rx);
        let mut outcome: Result<(), StoreError> = Ok(());
        while let Some(msg) = bridge.recv_sync() {
            match msg {
                Ok(batch) => {
                    for (item, _) in batch {
                        if let Err(err) = lease.verify_alive().and_then(|()| sink(item)) {
                            outcome = Err(err);
                            break;
                        }
                    }
                    if outcome.is_err() {
                        break;
                    }
                }
                Err(err) => {
                    outcome = Err(err);
                    break;
                }
            }
        }
        let done_rx = abort_guard.disarm();
        if outcome.is_err() {
            bridge.abort();
        } else {
            bridge.close();
        }
        if let Some(rx) = done_rx {
            let _ = rx.recv();
        }
        outcome?;
        lease.verify_alive()?;
        Ok(())
    }

    fn archive_digest(&self) -> Result<ContentHash, StoreError> {
        let (arch, _) = self.compute_digest(true, false)?;
        arch.ok_or_else(|| StoreError::Corrupt("archive digest missing".to_owned()))
    }

    fn content_digest(&self) -> Result<ContentHash, StoreError> {
        let (_, cont) = self.compute_digest(false, true)?;
        cont.ok_or_else(|| StoreError::Corrupt("content digest missing".to_owned()))
    }
}

struct ChangeSummary {
    rev: Rev,
    kind: String,
    target: String,
    content_hash: Option<String>,
    access: Vec<String>,
}

struct ImportBatch {
    items: Vec<ArchiveItem>,
    extra_keys: Vec<(u64, EpochKey, LookupKey)>,
}

enum StartFailure {
    NeedEpoch(u64),
    Error(StoreError),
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

/// Stream, validate, and atomically import `items` into an empty PostgreSQL space in one ACID
/// transaction without buffering `Vec<ArchiveItem>`, wrapping any caller-supplied per-record
/// `provided_keys` under `head.current_epoch`, applying D83 `destroyed_keys` markers, verifying
/// sealed payloads/mirrors, indexing `memory_terms`, and optionally computing/verifying
/// `archive_digest` and/or `content_digest` via streaming before commit (#3702).
#[allow(clippy::too_many_arguments)]
pub(crate) fn import_items_with_keys(
    ctx: &PgSpaceContext,
    items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    provided_keys: &HashMap<String, DataKey>,
    destroyed_keys: &HashMap<String, crate::archive_keys::DestroyedMemoryKey>,
    source_archive_digest: Option<&str>,
    expected_archive_digest: Option<&ContentHash>,
    expected_content_digest: Option<&ContentHash>,
    compute_archive_digest: bool,
) -> Result<crate::archive_keys::PgImportReport, StoreError> {
    umbel_store::blocking::check()?;

    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut loaded_epochs: HashSet<u64> = keys.keys().copied().collect();

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let provided_keys_arc = Arc::new(provided_keys.clone());
    let destroyed_keys_arc = Arc::new(destroyed_keys.clone());
    let source_archive_digest = source_archive_digest.map(str::to_owned);
    let expected_archive_digest = expected_archive_digest.cloned();
    let expected_content_digest = expected_content_digest.cloned();

    for _ in 0..MAX_EPOCH_RETRIES {
        let bridge = Arc::new(BoundedBridge::<ImportBatch>::new(2));
        let bridge_rx = Arc::clone(&bridge);
        let (start_tx, start_rx) = mpsc::sync_channel::<Result<(), StartFailure>>(1);
        let (result_tx, result_rx) =
            mpsc::sync_channel::<Result<crate::archive_keys::PgImportReport, StoreError>>(1);

        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = keys.clone();
        let provided_c = Arc::clone(&provided_keys_arc);
        let destroyed_c = Arc::clone(&destroyed_keys_arc);
        let source_arch_c = source_archive_digest.clone();
        let expected_arch_c = expected_archive_digest.clone();
        let expected_cont_c = expected_content_digest.clone();

        ctx.pool.runtime().spawn(async move {
            let async_guard = AsyncBridgeAbortGuard::new(Arc::clone(&bridge_rx));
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
                bridge_rx,
                start_tx,
            )
            .await;
            async_guard.disarm();
            let _ = result_tx.send(outcome);
        })?;

        let abort_guard = BridgeAbortGuard::new(&bridge, result_rx);
        match start_rx
            .recv()
            .map_err(|_| StoreError::Unavailable { retryable: true })?
        {
            Ok(()) => {
                // Transaction is open with `head FOR UPDATE` on an empty space and
                // `head.current_epoch` preloaded. Stream items in bounded batches.
                let mut batch: Vec<ArchiveItem> = Vec::with_capacity(EXPORT_BATCH_SIZE);
                let mut extra_keys: Vec<(u64, EpochKey, LookupKey)> = Vec::new();
                let mut prod_err: Option<StoreError> = None;

                for next in items {
                    let item = match next {
                        Ok(it) => it,
                        Err(err) => {
                            prod_err = Some(err);
                            break;
                        }
                    };
                    if let Err(err) = item.validate() {
                        prod_err = Some(err);
                        break;
                    }
                    if let ArchiveItem::MemoryKey {
                        key: ArchiveMemoryKey::Wrapped { epoch, .. },
                        ..
                    } = &item
                        && !loaded_epochs.contains(epoch)
                    {
                        loaded_epochs.insert(*epoch);
                        match ctx.ensure_epochs_loaded(&mut keys, &[*epoch]) {
                            Ok(()) => {
                                if let Some((ek, lk)) = keys.get(epoch) {
                                    extra_keys.push((*epoch, ek.clone(), lk.clone()));
                                }
                            }
                            Err(StoreError::EpochMissing { .. }) => {}
                            Err(err) => {
                                prod_err = Some(err);
                                break;
                            }
                        }
                    }
                    batch.push(item);
                    if batch.len() >= EXPORT_BATCH_SIZE {
                        let msg = ImportBatch {
                            items: std::mem::replace(
                                &mut batch,
                                Vec::with_capacity(EXPORT_BATCH_SIZE),
                            ),
                            extra_keys: std::mem::take(&mut extra_keys),
                        };
                        if !bridge.send_sync(msg) {
                            break;
                        }
                    }
                }

                let result_rx = abort_guard.disarm();
                if let Some(err) = prod_err {
                    bridge.abort();
                    if let Some(rx) = result_rx {
                        let _ = rx.recv();
                    }
                    return Err(err);
                }

                if !batch.is_empty() || !extra_keys.is_empty() {
                    let _ = bridge.send_sync(ImportBatch {
                        items: batch,
                        extra_keys,
                    });
                }
                bridge.close();
                let report = result_rx
                    .ok_or(StoreError::Unavailable { retryable: true })?
                    .recv()
                    .map_err(|_| StoreError::Unavailable { retryable: true })??;
                ctx.id_cache.clear();
                return Ok(report);
            }
            Err(StartFailure::NeedEpoch(ep)) => {
                let result_rx = abort_guard.disarm();
                bridge.close();
                if let Some(rx) = result_rx {
                    let _ = rx.recv();
                }
                ctx.ensure_epochs_loaded(&mut keys, &[ep])?;
                loaded_epochs.insert(ep);
            }
            Err(StartFailure::Error(err)) => {
                let result_rx = abort_guard.disarm();
                bridge.close();
                if let Some(rx) = result_rx {
                    let _ = rx.recv();
                }
                return Err(err);
            }
        }
    }
    Err(StoreError::Busy)
}

#[allow(clippy::too_many_arguments)]
async fn run_streaming_import_tx(
    pool: deadpool_postgres::Pool,
    schema: SchemaName,
    space_id: String,
    mut keys: EpochKeyMap,
    provided_keys: Arc<HashMap<String, DataKey>>,
    destroyed_keys: Arc<HashMap<String, crate::archive_keys::DestroyedMemoryKey>>,
    source_archive_digest: Option<String>,
    expected_archive_digest: Option<ContentHash>,
    expected_content_digest: Option<ContentHash>,
    compute_archive_digest: bool,
    bridge: Arc<BoundedBridge<ImportBatch>>,
    start_tx: mpsc::SyncSender<Result<(), StartFailure>>,
) -> Result<crate::archive_keys::PgImportReport, StoreError> {
    let mut client = match pool.get().await {
        Ok(c) => c,
        Err(e) => {
            let err = map_pool_error(&e);
            let _ = start_tx.send(Err(StartFailure::Error(err)));
            return Err(StoreError::Unavailable { retryable: true });
        }
    };
    let (tx, head) = match begin_space_write_tx(&mut client, &schema, TxMode::Admin).await {
        Ok(pair) => pair,
        Err(err) => {
            let _ = start_tx.send(Err(StartFailure::Error(err)));
            return Err(StoreError::Unavailable { retryable: false });
        }
    };
    if !keys.contains_key(&head.current_epoch) {
        let _ = start_tx.send(Err(StartFailure::NeedEpoch(head.current_epoch)));
        return Err(StoreError::EpochMissing {
            epoch: head.current_epoch,
        });
    }
    match is_space_tx_empty(&tx, &schema, &head).await {
        Ok(true) => {}
        Ok(false) => {
            let _ = start_tx.send(Err(StartFailure::Error(StoreError::Conflict {
                current: Some("target space is not empty".to_owned()),
            })));
            return Err(StoreError::Conflict {
                current: Some("target space is not empty".to_owned()),
            });
        }
        Err(err) => {
            let _ = start_tx.send(Err(StartFailure::Error(err)));
            return Err(StoreError::Unavailable { retryable: false });
        }
    }
    let _ = start_tx.send(Ok(()));

    let res = stream_import_body(
        &tx,
        &schema,
        &space_id,
        &head,
        &mut keys,
        &provided_keys,
        &destroyed_keys,
        source_archive_digest.as_deref(),
        expected_archive_digest.as_ref(),
        expected_content_digest.as_ref(),
        compute_archive_digest,
        &bridge,
    )
    .await;
    // Abort bridge immediately and await PostgreSQL ROLLBACK synchronously on error so the
    // sync producer stops pulling items and `head FOR UPDATE` is released before returning.
    if res.is_err() {
        bridge.abort();
        let _ = tx.rollback().await;
        return res;
    }
    let report = res?;
    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
async fn stream_import_body(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    keys: &mut EpochKeyMap,
    provided_keys: &HashMap<String, DataKey>,
    destroyed_keys: &HashMap<String, crate::archive_keys::DestroyedMemoryKey>,
    source_archive_digest: Option<&str>,
    expected_archive_digest: Option<&ContentHash>,
    expected_content_digest: Option<&ContentHash>,
    compute_archive_digest: bool,
    bridge: &BoundedBridge<ImportBatch>,
) -> Result<crate::archive_keys::PgImportReport, StoreError> {
    let s = schema.as_str();
    let (ek_cur, lk_cur) = keys
        .get(&head.current_epoch)
        .map(|(ek, lk)| (ek.clone(), lk.clone()))
        .ok_or(StoreError::EpochMissing {
            epoch: head.current_epoch,
        })?;

    let mut seen: HashSet<ArchiveSortKey> = HashSet::new();
    let mut seen_docs: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
    let mut seen_records: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
    let mut change_history: Vec<ChangeSummary> = Vec::new();
    let mut seen_kind_decls: HashMap<(String, String), ContentHash> = HashMap::new();
    let mut kinds_with_missing_standing: HashSet<(String, String)> = HashSet::new();
    let mut graph_origins_without_doc: HashSet<String> = HashSet::new();
    let mut max_change_rev: Rev = 0;
    let mut max_graph_rev: Rev = 0;
    let mut memory_importer = StreamingMemoryImporter::new();
    let empty_access: Vec<String> = Vec::new();

    while let Some(ImportBatch {
        items: batch_items,
        extra_keys,
    }) = bridge.recv_async().await
    {
        for (ep, ek, lk) in extra_keys {
            keys.insert(ep, (ek, lk));
        }

        for item in batch_items {
            if !seen.insert(item.sort_key()) {
                return Err(StoreError::invalid(format!(
                    "the archive names one {} item twice",
                    item.file_name()
                )));
            }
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
                    let meta_json = serde_json::to_string(&Value::Object(obj))
                        .map_err(|e| StoreError::invalid(format!("document metadata json: {e}")))?;
                    let doc = DocumentWrite::from_metadata_json(&meta_json, raw_bytes)?;
                    doc.check(space_id)?;
                    let canonical_acc = canonical_access_tokens(doc.access.tokens());

                    let sealed = seal_document_row(
                        space_id,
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
                        tx,
                        schema,
                        space_id,
                        head.current_epoch,
                        &ek_cur,
                        &lk_cur,
                        &head.live_epochs,
                        keys,
                        &crate::lane::codec::StoredDocStanding {
                            doc_id: doc.id.clone(),
                            rev,
                            collection: doc.collection.clone(),
                            content_hash: doc.content_hash.as_str().to_owned(),
                            held: is_held,
                            own: standing_own,
                        },
                    )
                    .await?;

                    seen_docs.insert(
                        doc.id,
                        (rev, doc.content_hash.as_str().to_owned(), canonical_acc),
                    );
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
                            let decl =
                                crate::lane::archive::check_standing(&record_kind, &standing_val)?;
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
                    let env: Envelope = serde_json::from_value(envelope)
                        .map_err(|e| StoreError::invalid(format!("record envelope: {e}")))?;
                    check_record(&ns, &record_kind, &id, &body, &env, space_id)?;
                    let hash = ContentHash::of(canonical_json(&body).as_bytes());
                    let access_plain = canonical_access_tokens(&env.access);

                    let sealed = seal_record_row(
                        space_id,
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
                            tx,
                            schema,
                            space_id,
                            head.current_epoch,
                            &ek_cur,
                            &lk_cur,
                            rec_uid,
                            &ns,
                            &id,
                            rev,
                            &body,
                            &env.observed_at,
                            &access_plain,
                            env.principal.as_deref(),
                            decl,
                            standing_val,
                        )
                        .await?;
                    } else {
                        kinds_with_missing_standing.insert((ns.clone(), record_kind.clone()));
                    }

                    let target = record_target(&ns, &record_kind, &id);
                    seen_records.insert(target, (rev, hash.as_str().to_owned(), access_plain));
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
                    let _ = parse_change_kind(&change)?;
                    if parse_rfc3339_ms(&at).is_none() {
                        return Err(StoreError::invalid(format!(
                            "invalid change timestamp `{at}`"
                        )));
                    }
                    let access = access.ok_or_else(|| {
                        StoreError::invalid(
                            "a change archive item must carry the access it was recorded with",
                        )
                    })?;
                    let _ = AccessSet::new(access.iter().map(String::as_str))?;
                    max_change_rev = max_change_rev.max(rev);

                    let sealed = seal_change_row(
                        space_id,
                        head.current_epoch,
                        &ek_cur,
                        &lk_cur,
                        rev,
                        &change,
                        &target,
                        content_hash.clone(),
                        trace_id,
                        principal,
                        &at,
                        &access,
                    )?;
                    insert_sealed_change(tx, schema, &sealed).await?;

                    change_history.push(ChangeSummary {
                        rev,
                        kind: change,
                        target,
                        content_hash,
                        access: canonical_access_tokens(&access),
                    });
                }
                ArchiveItem::Graph {
                    origin,
                    rev,
                    contribution,
                } => {
                    check_identifier("a graph origin", &origin)?;
                    let graph: DocGraph = serde_json::from_value(contribution)
                        .map_err(|e| StoreError::invalid(format!("graph contribution: {e}")))?;
                    GraphBatch {
                        entries: vec![(origin.clone(), Some(graph.clone()))],
                    }
                    .check()?;
                    max_graph_rev = max_graph_rev.max(rev);

                    let access = match seen_docs.get(&origin) {
                        Some((_, _, doc_acc)) => doc_acc.as_slice(),
                        None => {
                            graph_origins_without_doc.insert(origin.clone());
                            &empty_access
                        }
                    };
                    for node in &graph.nodes {
                        let sealed = seal_graph_node_row(
                            space_id,
                            head.current_epoch,
                            &ek_cur,
                            &lk_cur,
                            &origin,
                            node,
                            access,
                        )?;
                        insert_sealed_graph_node(tx, schema, &sealed).await?;
                    }
                    for edge in &graph.edges {
                        let sealed = seal_graph_edge_row(
                            space_id,
                            head.current_epoch,
                            &ek_cur,
                            &lk_cur,
                            &origin,
                            edge,
                            access,
                        )?;
                        insert_sealed_graph_edge(tx, schema, &sealed).await?;
                    }
                }
                ArchiveItem::Memory {
                    id,
                    version,
                    state,
                    metadata,
                    sealed,
                    aad,
                    ..
                } => {
                    memory_importer
                        .push_memory(
                            tx,
                            s,
                            space_id,
                            head,
                            keys,
                            &ek_cur,
                            &lk_cur,
                            provided_keys,
                            destroyed_keys,
                            source_archive_digest,
                            id,
                            version,
                            state,
                            metadata,
                            sealed,
                            aad,
                        )
                        .await?;
                }
                ArchiveItem::MemoryKey { id, key } => {
                    memory_importer
                        .push_memory_key(
                            tx,
                            s,
                            space_id,
                            head,
                            keys,
                            &ek_cur,
                            &lk_cur,
                            provided_keys,
                            destroyed_keys,
                            id,
                            key,
                        )
                        .await?;
                }
                ArchiveItem::MemoryChange {
                    rev,
                    change,
                    id,
                    record_version,
                    trace_id,
                    at,
                    access,
                    owner,
                    agent,
                    bytes,
                    principal,
                } => {
                    memory_importer
                        .push_memory_change(
                            tx,
                            s,
                            space_id,
                            head.current_epoch,
                            &ek_cur,
                            &lk_cur,
                            rev,
                            change,
                            id,
                            record_version,
                            trace_id,
                            at,
                            access,
                            owner,
                            agent,
                            bytes,
                            principal,
                        )
                        .await?;
                }
                ArchiveItem::MemoryErasure {
                    owner,
                    key_prefix,
                    erased_at,
                    trace_id,
                } => {
                    memory_importer
                        .push_memory_erasure(
                            tx,
                            s,
                            space_id,
                            head.current_epoch,
                            &ek_cur,
                            &lk_cur,
                            owner,
                            key_prefix,
                            erased_at,
                            trace_id,
                        )
                        .await?;
                }
                ArchiveItem::MemoryReceipt {
                    owner,
                    authority,
                    key,
                    rev,
                    at,
                    receipt,
                } => {
                    memory_importer
                        .push_memory_receipt(
                            tx,
                            s,
                            space_id,
                            head.current_epoch,
                            &ek_cur,
                            &lk_cur,
                            owner,
                            authority,
                            key,
                            rev,
                            at,
                            receipt,
                        )
                        .await?;
                }
            }
        }
    }

    if bridge.is_aborted() {
        return Err(StoreError::Unavailable { retryable: false });
    }

    // Validate change-log density (1..=max_change_rev), two-way agreement (revision, hash, and
    // canonical access set) between the change log and current documents/records, delete-change
    // access agreement with the removed version, and graph revision bounds before commit.
    verify_change_history(
        &mut change_history,
        &seen_docs,
        &seen_records,
        max_change_rev,
        max_graph_rev,
    )?;

    // Sync graph access for any out-of-order stream where `Graph` arrived before its `Document`.
    for origin in graph_origins_without_doc {
        if let Some((_, _, doc_acc)) = seen_docs.get(&origin) {
            sync_graph_origin_access(
                tx,
                schema,
                space_id,
                &origin,
                doc_acc,
                &head.live_epochs,
                keys,
            )
            .await?;
        }
    }

    for (ns, kind) in kinds_with_missing_standing {
        crate::lane::mark_kind_stale_on_undeclared_put(tx, schema, &ns, &kind).await?;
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

    memory_importer
        .finish(tx, s, space_id, head, keys, &ek_cur, &lk_cur)
        .await?;

    let head_after = read_head_raw(tx, schema).await?;
    let heads = ArchiveHeads {
        documents: head_after.doc_rev,
        memory: head_after.memory_rev,
    };
    let want_arch = compute_archive_digest || expected_archive_digest.is_some();
    let want_cont = expected_content_digest.is_some();
    let (actual_arch, actual_cont) = if want_arch || want_cont {
        let (arch, cont) = stream_digests_in_tx(
            tx,
            schema,
            space_id,
            keys,
            &head_after,
            want_arch,
            want_cont,
            None,
        )
        .await?;
        if let (Some(actual), Some(exp)) = (&arch, expected_archive_digest)
            && actual != exp
        {
            return Err(StoreError::invalid(format!(
                "restored archive digest mismatch before commit (expected {}, got {})",
                exp.as_str(),
                actual.as_str()
            )));
        }
        if let (Some(actual), Some(exp)) = (&cont, expected_content_digest)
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

    Ok(crate::archive_keys::PgImportReport {
        heads,
        archive_digest: actual_arch,
        content_digest: actual_cont,
    })
}

fn verify_change_history(
    changes: &mut [ChangeSummary],
    seen_docs: &HashMap<String, (Rev, String, Vec<String>)>,
    seen_records: &HashMap<String, (Rev, String, Vec<String>)>,
    max_change_rev: Rev,
    max_graph_rev: Rev,
) -> Result<(), StoreError> {
    changes.sort_by_key(|c| c.rev);
    let mut expected_docs: HashMap<&str, (Rev, Option<&str>, &[String])> = HashMap::new();
    let mut expected_records: HashMap<&str, (Rev, Option<&str>, &[String])> = HashMap::new();
    for (idx, ch) in changes.iter().enumerate() {
        let expected_rev = u64::try_from(idx + 1).unwrap_or(u64::MAX);
        if ch.rev != expected_rev {
            return Err(StoreError::invalid(format!(
                "archive change log is not dense: expected rev {expected_rev}, found {}",
                ch.rev
            )));
        }
        match parse_change_kind(&ch.kind)? {
            ChangeKind::Put => {
                expected_docs.insert(
                    ch.target.as_str(),
                    (ch.rev, ch.content_hash.as_deref(), ch.access.as_slice()),
                );
            }
            ChangeKind::Delete => {
                let Some((_, prev_hash, prev_access)) = expected_docs.remove(ch.target.as_str())
                else {
                    return Err(StoreError::invalid(format!(
                        "archive delete change rev {} targets `{}` with no live document",
                        ch.rev, ch.target
                    )));
                };
                if ch.access.as_slice() != prev_access {
                    return Err(StoreError::invalid(format!(
                        "archive delete change rev {} access disagrees with deleted document `{}`",
                        ch.rev, ch.target
                    )));
                }
                match (ch.content_hash.as_deref(), prev_hash) {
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
                expected_records.insert(
                    ch.target.as_str(),
                    (ch.rev, ch.content_hash.as_deref(), ch.access.as_slice()),
                );
            }
            ChangeKind::Standing => {}
        }
    }

    for (doc_id, (rev, hash, access)) in seen_docs {
        match expected_docs.get(doc_id.as_str()) {
            Some((exp_rev, Some(exp_hash), exp_access))
                if exp_rev == rev
                    && *exp_hash == hash.as_str()
                    && *exp_access == access.as_slice() => {}
            _ => {
                return Err(StoreError::invalid(format!(
                    "archived document `{doc_id}` (rev {rev}) disagrees with the change log"
                )));
            }
        }
    }
    for exp_id in expected_docs.keys() {
        if !seen_docs.contains_key(*exp_id) {
            return Err(StoreError::invalid(format!(
                "archive change log expects live document `{exp_id}`, which is missing"
            )));
        }
    }

    for (target, (rev, hash, access)) in seen_records {
        match expected_records.get(target.as_str()) {
            Some((exp_rev, Some(exp_hash), exp_access))
                if exp_rev == rev
                    && *exp_hash == hash.as_str()
                    && *exp_access == access.as_slice() => {}
            _ => {
                return Err(StoreError::invalid(format!(
                    "archived record `{target}` (rev {rev}) disagrees with the change log"
                )));
            }
        }
    }
    for exp_target in expected_records.keys() {
        if !seen_records.contains_key(*exp_target) {
            return Err(StoreError::invalid(format!(
                "archive change log expects live record `{exp_target}`, which is missing"
            )));
        }
    }

    if max_graph_rev > max_change_rev {
        return Err(StoreError::invalid(format!(
            "archived graph revision ({max_graph_rev}) is past change log head ({max_change_rev})"
        )));
    }
    Ok(())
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
        "memory_markers",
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
