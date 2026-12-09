//! Consistent MVCC space snapshots, streaming space archive v1 `export` and `import`, and
//! section 6.1 digests (`archive_digest` and `content_digest`) for `umbel-store-postgres`
//! (phase 6 specification, sections 2.2, 3.1, 6.1 and 6.2; D143).

use std::cell::Cell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::marker::PhantomData;
use std::sync::{Arc, mpsc};

use serde_json::{Value, json};
use umbel_store::archive::{
    ArchiveHeads, ArchiveItem, ArchiveMemoryKey, ArchiveSortKey, SpaceDigests, base64url_decode,
};
use umbel_store::{
    AccessSet, ChangeKind, ContentHash, DocGraph, DocumentWrite, Envelope, GraphBatch, Rev,
    SpaceSnapshot, StoreError, canonical_json, check_identifier, check_record, record_target,
};

use crate::archive_keys::{DestroyedMemoryKey, PgImportReport};
use crate::archive_stream::{compute_digests_in_tx, export_snapshot_streaming, next_sql_ident};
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
use crate::runtime::sync_to_async_channel;
use crate::seal::{DataKey, EpochKey, LookupKey, canonical_access_tokens};
use crate::space::{
    EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, parse_rfc3339_ms, rev_to_i64, sorted_epochs,
};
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
        enum CaptureRetry {
            MissingEpochs(Vec<u64>),
            NeedMoveAuth,
        }
        let hint = ctx.read_head_hint()?;
        let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);
        let mut move_auth = (hint.store_id.starts_with("mv:") || ctx.needs_move_auth_preload())
            .then(|| ctx.load_move_auth_keys())
            .transpose()?;
        let conn = ctx.pool.connect_dedicated()?;

        for _ in 0..=MAX_EPOCH_RETRIES {
            let schema_c = ctx.schema.clone();
            let ctx_c = ctx.clone();
            let preloaded_c = preloaded.clone();
            let move_auth_c = move_auth.clone();
            let outcome: Result<HeadRow, CaptureRetry> =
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
                            return Ok(Err(CaptureRetry::NeedMoveAuth));
                        }
                        Err(err) => {
                            let _ = client.simple_query("ROLLBACK").await;
                            return Err(err);
                        }
                    }
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        let _ = client.simple_query("ROLLBACK").await;
                        return Ok(Err(CaptureRetry::MissingEpochs(missing)));
                    }
                    Ok(Ok(head))
                })?;

            match outcome {
                Ok(head) => {
                    let heads = ArchiveHeads {
                        documents: head.doc_rev,
                        memory: head.memory_rev,
                    };
                    let store_id = head.store_id.clone();
                    return Ok(Self {
                        ctx: ctx.clone(),
                        conn,
                        keys: Arc::new(keys),
                        head,
                        heads,
                        store_id,
                        _not_sync: PhantomData,
                    });
                }
                Err(CaptureRetry::NeedMoveAuth) => {
                    move_auth = Some(ctx.load_move_auth_keys()?);
                }
                Err(CaptureRetry::MissingEpochs(missing)) => {
                    ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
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
// Streaming change-log density & doc/record consistency tracker
// ---------------------------------------------------------------------------

struct ChangeSummary {
    rev: Rev,
    kind: ChangeKind,
    target: String,
    content_hash: Option<String>,
    access: Vec<String>,
}

/// Verifies change-log density (`1..=max_change_rev`), delete-change agreement, and two-way
/// doc/record consistency in O(live docs + live records) memory when changes arrive in canonical
/// ascending `rev` order (and buffers only out-of-order gaps when non-canonical).
struct StreamChangeTracker {
    next_expected_rev: Rev,
    out_of_order: BTreeMap<Rev, ChangeSummary>,
    max_change_rev: Rev,
    expected_docs: HashMap<String, (Rev, Option<String>, Vec<String>)>,
    expected_records: HashMap<String, (Rev, Option<String>, Vec<String>)>,
}

impl StreamChangeTracker {
    fn new() -> Self {
        Self {
            next_expected_rev: 1,
            out_of_order: BTreeMap::new(),
            max_change_rev: 0,
            expected_docs: HashMap::new(),
            expected_records: HashMap::new(),
        }
    }

    fn push(&mut self, summary: ChangeSummary) -> Result<(), StoreError> {
        if summary.rev == 0 {
            return Err(StoreError::invalid(
                "archive change log is not dense: expected rev 1, found 0",
            ));
        }
        self.max_change_rev = self.max_change_rev.max(summary.rev);
        if summary.rev == self.next_expected_rev {
            self.apply_in_order(summary)?;
            self.next_expected_rev = self.next_expected_rev.saturating_add(1);
            while let Some(next) = self.out_of_order.remove(&self.next_expected_rev) {
                self.apply_in_order(next)?;
                self.next_expected_rev = self.next_expected_rev.saturating_add(1);
            }
        } else {
            self.out_of_order.insert(summary.rev, summary);
        }
        Ok(())
    }

    fn apply_in_order(&mut self, ch: ChangeSummary) -> Result<(), StoreError> {
        let ch_access = canonical_access_tokens(&ch.access);
        match ch.kind {
            ChangeKind::Put => {
                self.expected_docs
                    .insert(ch.target, (ch.rev, ch.content_hash, ch_access));
            }
            ChangeKind::Delete => {
                let Some((_, prev_hash, prev_access)) = self.expected_docs.remove(&ch.target)
                else {
                    return Err(StoreError::invalid(format!(
                        "archive delete change rev {} targets `{}` with no live document",
                        ch.rev, ch.target
                    )));
                };
                if ch_access != prev_access {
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
                    .insert(ch.target, (ch.rev, ch.content_hash, ch_access));
            }
            ChangeKind::Standing => {}
        }
        Ok(())
    }

    fn verify(
        &self,
        seen_docs: &HashMap<String, (Rev, String, Vec<String>)>,
        seen_records: &HashMap<String, (Rev, String, Vec<String>)>,
        max_graph_rev: Rev,
    ) -> Result<(), StoreError> {
        if let Some((&found, _)) = self.out_of_order.iter().next() {
            return Err(StoreError::invalid(format!(
                "archive change log is not dense: expected rev {}, found {found}",
                self.next_expected_rev
            )));
        }

        for (doc_id, (rev, hash, doc_access)) in seen_docs {
            match self.expected_docs.get(doc_id) {
                Some((exp_rev, Some(exp_hash), exp_access))
                    if exp_rev == rev && exp_hash == hash && exp_access == doc_access => {}
                _ => {
                    return Err(StoreError::invalid(format!(
                        "archived document `{doc_id}` (rev {rev}) disagrees with the change log"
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

        for (target, (rev, hash, rec_access)) in seen_records {
            match self.expected_records.get(target) {
                Some((exp_rev, Some(exp_hash), exp_access))
                    if exp_rev == rev && exp_hash == hash && exp_access == rec_access => {}
                _ => {
                    return Err(StoreError::invalid(format!(
                        "archived record `{target}` (rev {rev}) disagrees with the change log"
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
        Ok(())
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
    let mut ready_handle = None;
    for _ in 0..MAX_EPOCH_RETRIES {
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
            TxReady::Ready => {
                ready_handle = Some((msg_tx, done_rx));
                break;
            }
            TxReady::MissingEpochs(missing) => {
                let _ = done_rx.recv();
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
            }
            TxReady::Failed(err) => {
                let _ = done_rx.recv();
                return Err(err);
            }
        }
    }

    let Some((msg_tx, done_rx)) = ready_handle else {
        return Err(StoreError::Busy);
    };

    // Track epochs already loaded or confirmed missing so each archive wrapping epoch is probed
    // against the keyring at most once on the synchronous caller thread.
    let mut probed_epochs: HashSet<u64> = keys.keys().copied().collect();
    let mut seen_keys: HashSet<ArchiveSortKey> = HashSet::new();
    let mut batch: Vec<ArchiveItem> = Vec::with_capacity(IMPORT_BATCH_SIZE);
    let mut extra_epochs: Vec<(u64, (EpochKey, LookupKey))> = Vec::new();

    let producer_res: Result<(), StoreError> = (|| {
        for next in items {
            let item = next?;
            item.validate()?;
            if !seen_keys.insert(item.sort_key()) {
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
    let mut missing: Vec<u64> = head
        .live_epochs
        .iter()
        .copied()
        .chain(std::iter::once(head.current_epoch))
        .filter(|ep| !keys.contains_key(ep))
        .collect();
    missing.sort_unstable();
    missing.dedup();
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

    let s = schema.as_str();
    let mut seen_docs: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
    let mut seen_records: HashMap<String, (Rev, String, Vec<String>)> = HashMap::new();
    let mut seen_kind_decls: HashMap<(String, String), ContentHash> = HashMap::new();
    let mut kinds_with_missing_standing: HashSet<(String, String)> = HashSet::new();
    let mut graphs_before_doc: HashSet<String> = HashSet::new();
    let mut change_tracker = StreamChangeTracker::new();
    let mut max_graph_rev: Rev = 0;
    let mut mem_importer = StreamingMemoryImporter::new(
        s,
        &space_id,
        &head,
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

                            let canonical_acc = canonical_access_tokens(doc.access.tokens());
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
                                    doc_id: doc.id.clone(),
                                    rev,
                                    collection: doc.collection.clone(),
                                    content_hash: doc.content_hash.as_str().to_owned(),
                                    held: is_held,
                                    own: standing_own,
                                },
                            )
                            .await?;

                            // If a non-canonical stream sent a Graph item before its Document,
                            // synchronize the graph rows' denormalized access immediately.
                            if graphs_before_doc.remove(&doc.id) && !canonical_acc.is_empty() {
                                sync_graph_origin_access(
                                    &tx,
                                    &schema,
                                    &space_id,
                                    &doc.id,
                                    &canonical_acc,
                                    &[head.current_epoch],
                                    &keys,
                                )
                                .await?;
                            }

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

                            let access_plain = canonical_access_tokens(&env.access);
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
                                    &access_plain,
                                    env.principal.as_deref(),
                                    decl,
                                    standing_val,
                                )
                                .await?;
                            } else {
                                kinds_with_missing_standing
                                    .insert((ns.clone(), record_kind.clone()));
                            }

                            let target = record_target(&ns, &record_kind, &id);
                            seen_records
                                .insert(target, (rev, hash.as_str().to_owned(), access_plain));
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

                            let sealed = seal_change_row(
                                &space_id,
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
                            insert_sealed_change(&tx, &schema, &sealed).await?;

                            change_tracker.push(ChangeSummary {
                                rev,
                                kind,
                                target,
                                content_hash,
                                access,
                            })?;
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
                            // Validate per-origin node/edge invariants (duplicates across origins
                            // are already rejected by `seen_keys` on `ArchiveItem::sort_key()`).
                            GraphBatch {
                                entries: vec![(origin.clone(), Some(graph.clone()))],
                            }
                            .check()?;
                            max_graph_rev = max_graph_rev.max(rev);

                            let empty_access: Vec<String> = Vec::new();
                            let access = match seen_docs.get(&origin) {
                                Some((_, _, acc)) => acc.as_slice(),
                                None => {
                                    graphs_before_doc.insert(origin.clone());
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
                        ArchiveItem::Memory {
                            id,
                            version,
                            state,
                            metadata,
                            sealed,
                            aad,
                            ..
                        } => {
                            mem_importer
                                .push_memory(
                                    &tx, &keys, &ek_cur, &lk_cur, id, version, state, metadata,
                                    sealed, aad,
                                )
                                .await?;
                        }
                        ArchiveItem::MemoryKey { id, key } => {
                            mem_importer
                                .push_memory_key(&tx, &keys, &ek_cur, &lk_cur, id, key)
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
                            mem_importer
                                .push_memory_change(
                                    &tx,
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
                            mem_importer
                                .push_memory_erasure(
                                    &tx, &ek_cur, &lk_cur, owner, key_prefix, erased_at, trace_id,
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
                            mem_importer
                                .push_memory_receipt(
                                    &tx, &ek_cur, &lk_cur, owner, authority, key, rev, at, receipt,
                                )
                                .await?;
                        }
                    }
                }
            }
        }
    }

    if !finished_cleanly {
        return Err(StoreError::Invalid(
            "archive import stream closed early".to_owned(),
        ));
    }

    change_tracker.verify(&seen_docs, &seen_records, max_graph_rev)?;

    for (ns, kind) in &kinds_with_missing_standing {
        crate::lane::mark_kind_stale_on_undeclared_put(&tx, &schema, ns, kind).await?;
    }

    let head_rev_i64 = rev_to_i64(change_tracker.max_change_rev)?;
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

    mem_importer.finish(&tx, &keys, &ek_cur, &lk_cur).await?;

    let head_after = read_head_raw(&tx, &schema).await?;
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

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_change(
        rev: Rev,
        kind: ChangeKind,
        target: &str,
        hash: Option<&str>,
        access: &[&str],
    ) -> ChangeSummary {
        ChangeSummary {
            rev,
            kind,
            target: target.to_owned(),
            content_hash: hash.map(str::to_owned),
            access: access.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    #[test]
    fn stream_change_tracker_accepts_canonical_order_with_zero_out_of_order_buffer() {
        let mut tracker = StreamChangeTracker::new();
        tracker
            .push(mk_change(
                1,
                ChangeKind::Put,
                "notes/a",
                Some("h1"),
                &["space"],
            ))
            .expect("rev 1");
        tracker
            .push(mk_change(
                2,
                ChangeKind::Put,
                "notes/b",
                Some("h2"),
                &["space"],
            ))
            .expect("rev 2");
        tracker
            .push(mk_change(
                3,
                ChangeKind::Delete,
                "notes/a",
                Some("h1"),
                &["space"],
            ))
            .expect("rev 3");
        assert!(tracker.out_of_order.is_empty());

        let mut docs = HashMap::new();
        docs.insert(
            "notes/b".to_owned(),
            (2, "h2".to_owned(), vec!["space".to_owned()]),
        );
        tracker.verify(&docs, &HashMap::new(), 2).expect("valid");
    }

    #[test]
    fn stream_change_tracker_handles_out_of_order_delete_after_put() {
        let mut tracker = StreamChangeTracker::new();
        tracker
            .push(mk_change(
                2,
                ChangeKind::Delete,
                "notes/a",
                Some("h1"),
                &["space"],
            ))
            .expect("rev 2 buffered");
        assert_eq!(tracker.out_of_order.len(), 1);
        tracker
            .push(mk_change(
                1,
                ChangeKind::Put,
                "notes/a",
                Some("h1"),
                &["space"],
            ))
            .expect("rev 1 drains rev 2");
        assert!(tracker.out_of_order.is_empty());
        tracker
            .verify(&HashMap::new(), &HashMap::new(), 0)
            .expect("valid");
    }

    #[test]
    fn stream_change_tracker_rejects_gap_and_graph_rev_past_head() {
        let mut gap = StreamChangeTracker::new();
        gap.push(mk_change(
            2,
            ChangeKind::Put,
            "notes/a",
            Some("h1"),
            &["space"],
        ))
        .expect("buffered");
        let err = gap
            .verify(&HashMap::new(), &HashMap::new(), 0)
            .expect_err("gap must fail");
        assert!(matches!(err, StoreError::Invalid(_)));

        let mut ok = StreamChangeTracker::new();
        ok.push(mk_change(
            1,
            ChangeKind::Put,
            "notes/a",
            Some("h1"),
            &["space"],
        ))
        .expect("rev 1");
        let mut docs = HashMap::new();
        docs.insert(
            "notes/a".to_owned(),
            (1, "h1".to_owned(), vec!["space".to_owned()]),
        );
        let err = ok
            .verify(&docs, &HashMap::new(), 2)
            .expect_err("graph past head");
        assert!(matches!(err, StoreError::Invalid(_)));
    }
}
