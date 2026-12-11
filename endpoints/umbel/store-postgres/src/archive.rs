//! Consistent MVCC space snapshots, streaming space archive v1 `export` and `import`, and
//! section 6.1 digests (`archive_digest` and `content_digest`) for `umbel-store-postgres`
//! (phase 6 specification, sections 2.2, 3.1, 6.1 and 6.2; D143).

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::marker::PhantomData;
use std::sync::{Arc, mpsc};

use umbel_store::archive::{
    ArchiveHeads, ArchiveItem, ArchiveMemoryKey, ArchiveOrder, SpaceDigests,
};
use umbel_store::{ContentHash, SpaceSnapshot, StoreError};

use crate::archive_keys::{DestroyedMemoryKey, PgImportReport};
use crate::archive_stream::{compute_digests_in_tx, export_snapshot_streaming, next_sql_ident};
use crate::connect::PgDedicatedConnection;
use crate::epoch_retry::{EpochNeed, Retry, missing_epochs};
use crate::error::{map_pg_error, map_pool_error};
use crate::import_items::{FinishOrder, ItemImporter};
use crate::rotation::SharedExportLease;
use crate::runtime::sync_to_async_channel;
use crate::seal::{DataKey, EpochKey, LookupKey};
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext};
use crate::tx::{
    HeadRow, TxAccess, TxMode, begin_read_tx, check_readable_head_client, read_head_raw,
};

/// Maximum items buffered per producer->writer batch during streaming archive import.
const IMPORT_BATCH_SIZE: usize = 32;

/// Bounded number of in-flight batches between the synchronous iterator thread and the
/// PostgreSQL write transaction task (at most `IMPORT_CHANNEL_CAP * IMPORT_BATCH_SIZE` items).
const IMPORT_CHANNEL_CAP: usize = 2;

/// Consistent read-only snapshot of a PostgreSQL space backed by a live
/// `REPEATABLE READ READ ONLY` MVCC transaction on a dedicated connection (section 6.2).
///
/// Streams items directly from PostgreSQL cursors during [`SpaceSnapshot::export`],
/// [`SpaceSnapshot::archive_digest`], [`SpaceSnapshot::content_digest`], and
/// [`SpaceSnapshot::digests`] without buffering `Vec<ArchiveItem>` or
/// `HashMap<(String, u32), ContentHash>` in memory.
///
/// The dedicated connection inherits the pool's session `idle_in_transaction_session_timeout`
/// (default [`crate::connect::DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS`], 30 s), so callers should
/// stream or compute digests promptly and drop the snapshot when done rather than parking it idle
/// across long pauses.
///
/// `PgSpaceSnapshot` is `Send` (matching [`SpaceSnapshot`]) and intentionally `!Sync` so one
/// pinned PostgreSQL transaction is never driven concurrently from multiple threads; re-entrant
/// single-thread calls (for example calling `archive_digest()` from inside `export()`'s sink) use
/// unique cursor and savepoint identifiers.
pub struct PgSpaceSnapshot {
    ctx: PgSpaceContext,
    conn: PgDedicatedConnection,
    keys: Arc<EpochKeyMap>,
    head: HeadRow,
    heads: ArchiveHeads,
    store_id: String,
    _not_sync: PhantomData<Cell<()>>,
}

impl std::fmt::Debug for PgSpaceSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgSpaceSnapshot")
            .field("heads", &self.heads)
            .field("store_id", &self.store_id)
            .finish_non_exhaustive()
    }
}

impl Drop for PgSpaceSnapshot {
    fn drop(&mut self) {
        let _ = self.conn.with_client(|client_mutex| async move {
            let client = client_mutex.lock().await;
            let _ = client.simple_query("ROLLBACK").await;
            Ok(())
        });
    }
}

impl PgSpaceSnapshot {
    /// Capture a consistent MVCC snapshot of `ctx` by pinning one `REPEATABLE READ READ ONLY`
    /// transaction on a dedicated connection without blocking concurrent writers.
    ///
    /// # Errors
    /// [`StoreError::Retired`], [`StoreError::Corrupt`], [`StoreError::EpochMissing`],
    /// [`StoreError::Busy`], [`StoreError::Unavailable`], [`StoreError::Io`].
    pub(crate) fn capture(ctx: &PgSpaceContext) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let hint = ctx.read_head_hint()?;
        let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
        let mut move_auth = (hint.store_id.starts_with("mv:") || ctx.needs_move_auth_preload())
            .then(|| ctx.load_move_auth_keys())
            .transpose()?;
        let conn = ctx.pool.connect_dedicated()?;

        let head = ctx.retry_epochs_with(
            MAX_EPOCH_RETRIES + 1,
            &mut keys,
            &mut move_auth,
            |keys, move_auth| {
            let schema_c = ctx.schema.clone();
            let ctx_c = ctx.clone();
            let keys_c = keys.clone();
            let move_auth_c = move_auth.cloned();
                conn.with_client(move |client_mutex| async move {
                    let client = client_mutex.lock().await;
                    client
                        .simple_query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let setup_res = client
                        .query_one(
                            "SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true), \
                                    pg_catalog.set_config('default_transaction_read_only', 'on', true), \
                                    pg_catalog.set_config('umbel.mode', 'admin', true), \
                                    pg_catalog.set_config('umbel.reader', '', true)",
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e));
                    if let Err(err) = setup_res {
                        let _ = client.simple_query("ROLLBACK").await;
                        return Err(err);
                    }
                    // The first query in `REPEATABLE READ` pins the MVCC snapshot across all
                    // subsequent cursor scans in `export`, `archive_digest`, and `content_digest`.
                    let head = match check_readable_head_client(&*client, &schema_c).await {
                        Ok(head) => head,
                        Err(err) => {
                            let _ = client.simple_query("ROLLBACK").await;
                            return Err(err);
                        }
                    };
                    match ctx_c
                        .verify_head_move_access_no_io(&*client, &head, move_auth_c.as_ref())
                        .await
                    {
                        Ok(true) => {}
                        Ok(false) => {
                            let _ = client.simple_query("ROLLBACK").await;
                            return Ok(Err(Retry::MoveAuth));
                        }
                        Err(err) => {
                            let _ = client.simple_query("ROLLBACK").await;
                            return Err(err);
                        }
                    }
                    let missing = missing_epochs(&head, &keys_c, EpochNeed::Live);
                    if !missing.is_empty() {
                        let _ = client.simple_query("ROLLBACK").await;
                        return Ok(Err(Retry::Epochs(missing)));
                    }
                    Ok(Ok(head))
                })
            },
        )?;

        let heads = ArchiveHeads {
            documents: head.doc_rev,
            memory: head.memory_rev,
        };
        let store_id = head.store_id.clone();
        Ok(Self {
            ctx: ctx.clone(),
            conn,
            keys: Arc::new(keys),
            head,
            heads,
            store_id,
            _not_sync: PhantomData,
        })
    }

    fn lock_not_retired(&self) -> Result<SharedExportLease, StoreError> {
        let move_auth = (self.store_id.starts_with("mv:") || self.ctx.needs_move_auth_preload())
            .then(|| self.ctx.load_move_auth_keys())
            .transpose()?;
        let lease = SharedExportLease::acquire(&self.ctx.pool, &self.ctx.schema)?;
        let schema = self.ctx.schema.clone();
        let ctx_c = self.ctx.clone();
        let expected_sid = self.store_id.clone();
        let head = lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let head = read_head_raw(&tx, &schema).await?;
            if head.retired_move_id.is_some() {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(head);
            }
            if head.store_id != expected_sid {
                return Err(StoreError::Busy);
            }
            if !ctx_c
                .verify_head_move_access_no_io(&tx, &head, move_auth.as_ref())
                .await?
            {
                return Err(StoreError::Busy);
            }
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
}

impl PgSpaceSnapshot {
    /// Execute one read operation inside a PostgreSQL savepoint on the pinned
    /// `REPEATABLE READ READ ONLY` transaction so a transient SQL error rolls back only the
    /// failed sub-operation (clearing PostgreSQL `25P02 in_failed_sql_transaction` and keeping
    /// the snapshot usable for subsequent calls).
    fn with_snapshot_savepoint<T, F>(&self, op: F) -> Result<T, StoreError>
    where
        F: FnOnce() -> Result<T, StoreError>,
    {
        let sp = next_sql_ident("umbel_snap_sp");
        let sp_begin = sp.clone();
        self.conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            client
                .simple_query(&format!("SAVEPOINT {sp_begin}"))
                .await
                .map_err(|e| map_pg_error(&e))?;
            Ok(())
        })?;
        let res = op();
        let is_ok = res.is_ok();
        let cleanup = self.conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            if is_ok {
                client
                    .simple_query(&format!("RELEASE SAVEPOINT {sp}"))
                    .await
                    .map_err(|e| map_pg_error(&e))?;
            } else {
                let _ = client
                    .simple_query(&format!(
                        "ROLLBACK TO SAVEPOINT {sp}; RELEASE SAVEPOINT {sp}"
                    ))
                    .await;
            }
            Ok(())
        });
        match res {
            Ok(val) => {
                cleanup?;
                Ok(val)
            }
            Err(err) => Err(err),
        }
    }
}

impl SpaceSnapshot for PgSpaceSnapshot {
    fn heads(&self) -> ArchiveHeads {
        self.heads
    }

    fn store_id(&self) -> &str {
        &self.store_id
    }

    fn export(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let lease = self.lock_not_retired()?;
        self.with_snapshot_savepoint(|| {
            export_snapshot_streaming(
                &self.conn,
                &self.ctx.schema,
                &self.ctx.space_id,
                &self.keys,
                &self.head,
                &lease,
                sink,
            )
        })
    }

    fn archive_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let lease = self.lock_not_retired()?;
        let (arch, _) = self.with_snapshot_savepoint(|| {
            let schema_c = self.ctx.schema.clone();
            let space_c = self.ctx.space_id.clone();
            let keys_c = Arc::clone(&self.keys);
            let head_c = self.head.clone();
            self.conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                compute_digests_in_tx(&*client, &schema_c, &space_c, &keys_c, &head_c, true, false)
                    .await
            })
        })?;
        lease.verify_alive()?;
        arch.ok_or_else(|| StoreError::Corrupt("archive digest not computed".to_owned()))
    }

    fn content_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let lease = self.lock_not_retired()?;
        let (_, cont) = self.with_snapshot_savepoint(|| {
            let schema_c = self.ctx.schema.clone();
            let space_c = self.ctx.space_id.clone();
            let keys_c = Arc::clone(&self.keys);
            let head_c = self.head.clone();
            self.conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                compute_digests_in_tx(&*client, &schema_c, &space_c, &keys_c, &head_c, false, true)
                    .await
            })
        })?;
        lease.verify_alive()?;
        cont.ok_or_else(|| StoreError::Corrupt("content digest not computed".to_owned()))
    }

    fn digests(&self) -> Result<SpaceDigests, StoreError> {
        umbel_store::blocking::check()?;
        let lease = self.lock_not_retired()?;
        let (arch, cont) = self.with_snapshot_savepoint(|| {
            let schema_c = self.ctx.schema.clone();
            let space_c = self.ctx.space_id.clone();
            let keys_c = Arc::clone(&self.keys);
            let head_c = self.head.clone();
            self.conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                compute_digests_in_tx(&*client, &schema_c, &space_c, &keys_c, &head_c, true, true)
                    .await
            })
        })?;
        lease.verify_alive()?;
        Ok(SpaceDigests {
            archive: arch
                .ok_or_else(|| StoreError::Corrupt("archive digest not computed".to_owned()))?,
            content: cont
                .ok_or_else(|| StoreError::Corrupt("content digest not computed".to_owned()))?,
        })
    }
}

// ---------------------------------------------------------------------------
// Streaming transactional archive import
// ---------------------------------------------------------------------------

enum ImportMessage {
    Batch {
        items: Vec<ArchiveItem>,
        extra_epochs: Vec<(u64, (EpochKey, LookupKey))>,
    },
    Finish,
}

enum TxReady {
    Ready,
    MissingEpochs(Vec<u64>),
    Failed(StoreError),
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
        false,
    )?;
    Ok(())
}

/// Validate and atomically stream `items` into an empty PostgreSQL space in one transaction
/// without buffering `Vec<ArchiveItem>`, wrapping any caller-supplied per-record `provided_keys`
/// under `head.current_epoch`, applying any D83 `destroyed_keys` markers, verifying sealed
/// payloads/mirrors, indexing `memory_terms`, and optionally computing/verifying `archive_digest`
/// and/or `content_digest` inside the transaction before commit.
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
    allow_pending: bool,
) -> Result<PgImportReport, StoreError> {
    umbel_store::blocking::check()?;

    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;

    // Acquire `<schema>.head FOR UPDATE`, confirm `head.current_epoch` is loaded, and verify the
    // target space is empty BEFORE pulling any item from `items`, so epoch retries never require
    // buffering the archive stream in memory.
    let (msg_tx, done_rx) = ctx.retry_epochs(&mut keys, |keys| {
        let (msg_tx, msg_rx) = sync_to_async_channel::<ImportMessage>(IMPORT_CHANNEL_CAP);
        let (ready_tx, ready_rx) = mpsc::sync_channel::<TxReady>(1);
        let (done_tx, done_rx) = mpsc::sync_channel::<Result<PgImportReport, StoreError>>(1);

        let ctx_c = ctx.clone();
        let keys_c = keys.clone();
        let provided_c = provided_keys.clone();
        let destroyed_c = destroyed_keys.clone();
        let source_arch_c = source_archive_digest.map(str::to_owned);
        let expected_arch_c = expected_archive_digest.cloned();
        let expected_cont_c = expected_content_digest.cloned();

        ctx.pool.runtime().spawn(async move {
            let outcome = run_streaming_import_tx(
                ctx_c,
                keys_c,
                provided_c,
                destroyed_c,
                source_arch_c,
                expected_arch_c,
                expected_cont_c,
                compute_archive_digest,
                allow_pending,
                ready_tx,
                msg_rx,
            )
            .await;
            let _ = done_tx.send(outcome);
        })?;

        match ready_rx
            .recv()
            .map_err(|_| StoreError::Unavailable { retryable: true })?
        {
            TxReady::Ready => Ok(Ok((msg_tx, done_rx))),
            TxReady::MissingEpochs(missing) => {
                let _ = done_rx.recv();
                Ok(Err(missing))
            }
            TxReady::Failed(err) => {
                let _ = done_rx.recv();
                Err(err)
            }
        }
    })?;

    // Track epochs already loaded or confirmed missing so each archive wrapping epoch is probed
    // against the keyring at most once on the synchronous caller thread.
    let mut probed_epochs: HashSet<u64> = keys.keys().copied().collect();
    // One canonical item order for every importer (D253, #4808 review row 24).
    let mut order = ArchiveOrder::new();
    let mut batch: Vec<ArchiveItem> = Vec::with_capacity(IMPORT_BATCH_SIZE);
    let mut extra_epochs: Vec<(u64, (EpochKey, LookupKey))> = Vec::new();

    let producer_res: Result<(), StoreError> = (|| {
        for next in items {
            let item = next?;
            item.validate()?;
            order.check(&item)?;
            if matches!(item, ArchiveItem::Change { access: None, .. }) {
                return Err(StoreError::invalid(
                    "a change archive item must carry the access it was recorded with",
                ));
            }
            if let ArchiveItem::MemoryKey {
                key: ArchiveMemoryKey::Wrapped { epoch, .. },
                ..
            } = &item
                && probed_epochs.insert(*epoch)
            {
                // Tolerate only `EpochMissing` here: a record whose key was supplied or destroyed
                // needs no epoch, and one that does is refused at `finish()` (D251). Transport
                // and HSM errors abort the import immediately.
                match ctx.ensure_epochs_loaded(&mut keys, &[*epoch]) {
                    Ok(()) => {
                        if let Some(pair) = keys.get(epoch) {
                            extra_epochs.push((*epoch, pair.clone()));
                        }
                    }
                    Err(StoreError::EpochMissing { .. }) => {}
                    Err(err) => return Err(err),
                }
            }

            batch.push(item);
            if batch.len() >= IMPORT_BATCH_SIZE {
                let send_batch =
                    std::mem::replace(&mut batch, Vec::with_capacity(IMPORT_BATCH_SIZE));
                let send_epochs = std::mem::take(&mut extra_epochs);
                if msg_tx
                    .send(ImportMessage::Batch {
                        items: send_batch,
                        extra_epochs: send_epochs,
                    })
                    .is_err()
                {
                    // Writer task errored and dropped its receiver; surface its error below.
                    return Ok(());
                }
            }
        }
        if !batch.is_empty() || !extra_epochs.is_empty() {
            let _ = msg_tx.send(ImportMessage::Batch {
                items: batch,
                extra_epochs,
            });
        }
        let _ = msg_tx.send(ImportMessage::Finish);
        Ok(())
    })();

    if let Err(err) = producer_res {
        msg_tx.abort();
        drop(msg_tx);
        let _ = done_rx.recv();
        return Err(err);
    }

    drop(msg_tx);
    let report = done_rx
        .recv()
        .map_err(|_| StoreError::Unavailable { retryable: true })??;
    ctx.id_cache.clear();
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
async fn run_streaming_import_tx(
    ctx: PgSpaceContext,
    mut keys: EpochKeyMap,
    provided_keys: HashMap<String, DataKey>,
    destroyed_keys: HashMap<String, DestroyedMemoryKey>,
    source_archive_digest: Option<String>,
    expected_archive_digest: Option<ContentHash>,
    expected_content_digest: Option<ContentHash>,
    compute_archive_digest: bool,
    allow_pending: bool,
    ready_tx: mpsc::SyncSender<TxReady>,
    mut msg_rx: crate::runtime::SyncToAsyncReceiver<ImportMessage>,
) -> Result<PgImportReport, StoreError> {
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let mut client = match ctx.pool.inner().get().await {
        Ok(c) => c,
        Err(e) => {
            let err = map_pool_error(&e);
            let _ = ready_tx.send(TxReady::Failed(err.clone()));
            return Err(err);
        }
    };
    let (tx, head) = match ctx.begin_space_write_tx(&mut client, TxMode::Admin).await {
        Ok(pair) => pair,
        Err(err) => {
            let _ = ready_tx.send(TxReady::Failed(err.clone()));
            return Err(err);
        }
    };
    let missing = missing_epochs(&head, &keys, EpochNeed::LiveAndCurrent);
    if !missing.is_empty() {
        let first = missing[0];
        let _ = ready_tx.send(TxReady::MissingEpochs(missing));
        return Err(StoreError::EpochMissing { epoch: first });
    }
    match is_space_tx_empty(&tx, &schema, &head).await {
        Ok(true) => {}
        Ok(false) => {
            let err = StoreError::Conflict {
                current: Some("target space is not empty".to_owned()),
            };
            let _ = ready_tx.send(TxReady::Failed(err.clone()));
            return Err(err);
        }
        Err(err) => {
            let _ = ready_tx.send(TxReady::Failed(err.clone()));
            return Err(err);
        }
    }

    let (ek_cur, lk_cur) = match keys.get(&head.current_epoch).cloned() {
        Some(pair) => pair,
        None => {
            let err = StoreError::EpochMissing {
                epoch: head.current_epoch,
            };
            let _ = ready_tx.send(TxReady::Failed(err.clone()));
            return Err(err);
        }
    };
    // Streaming import holds the write transaction open while the producer thread reads archive
    // items and probes archive wrapping epochs against the key service; disable the session's
    // idle-in-transaction timer locally for this transaction so slow producer I/O cannot abort it.
    if let Err(err) = tx
        .query_one(
            "SELECT pg_catalog.set_config('idle_in_transaction_session_timeout', '0', true)",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))
    {
        let _ = ready_tx.send(TxReady::Failed(err.clone()));
        return Err(err);
    }
    if ready_tx.send(TxReady::Ready).is_err() {
        return Err(StoreError::Unavailable { retryable: true });
    }

    let mut importer = ItemImporter::new(
        &schema,
        &space_id,
        &head,
        &ek_cur,
        &lk_cur,
        &provided_keys,
        &destroyed_keys,
        source_archive_digest.as_deref(),
        allow_pending,
    );

    let mut finished_cleanly = false;
    while let Some(msg) = msg_rx.recv().await {
        match msg {
            ImportMessage::Finish => {
                finished_cleanly = true;
                break;
            }
            ImportMessage::Batch {
                items,
                extra_epochs,
            } => {
                for (ep, pair) in extra_epochs {
                    keys.entry(ep).or_insert(pair);
                }
                for item in items {
                    importer.push(&tx, &keys, item).await?;
                }
            }
        }
    }

    if !finished_cleanly {
        return Err(StoreError::Invalid(
            "archive import stream closed early".to_owned(),
        ));
    }

    let head_after = importer
        .finish(&tx, &keys, FinishOrder::ChangeLogFirst)
        .await?;
    let heads = ArchiveHeads {
        documents: head_after.doc_rev,
        memory: head_after.memory_rev,
    };

    let want_arch = compute_archive_digest || expected_archive_digest.is_some();
    let want_cont = expected_content_digest.is_some();
    let (actual_arch, actual_cont) = if want_arch || want_cont {
        let (arch, cont) = compute_digests_in_tx(
            &tx,
            &schema,
            &space_id,
            &keys,
            &head_after,
            want_arch,
            want_cont,
        )
        .await?;
        if let Some(exp) = &expected_archive_digest
            && let Some(actual) = &arch
            && actual != exp
        {
            return Err(StoreError::invalid(format!(
                "restored archive digest mismatch before commit (expected {}, got {})",
                exp.as_str(),
                actual.as_str()
            )));
        }
        if let Some(exp) = &expected_content_digest
            && let Some(actual) = &cont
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

    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(PgImportReport {
        heads,
        archive_digest: actual_arch,
        content_digest: actual_cont,
    })
}

pub(crate) use crate::tx::is_space_tx_empty;
