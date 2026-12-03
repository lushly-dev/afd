//! PostgreSQL [`StoreAdmin`] implementation: `show`, `check`, `digest`, `snapshot`, `freeze`,
//! `thaw`, `export`, `import`, `retire`, `retire_resume`, and `keys` (phase 6 specification,
//! sections 3.1, 4.6, 4.7, 6.1–6.3; D133, D143, D144).

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use tokio_postgres::Transaction;
use umbel_store::admin::{
    CheckFinding, CheckReport, CheckSeverity, FreezeMark, IndexShow, KeyAdmin, MemoryShow,
    RetiredMark, SpaceCounts, SpaceShow, SpaceSnapshot, StoreAdmin,
};
use umbel_store::archive::{ArchiveItem, SpaceDigests};
use umbel_store::memory::format_instant;
use umbel_store::{
    BackendKind, ChangeKind, ReaderFilter, Rev, STORE_TRAITS_VERSION, StoreError, record_target,
};

use crate::archive::{PgSpaceSnapshot, import_items};
use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, DOC_HEAD_SELECT, RECORD_FULL_SELECT, open_change_full,
    open_document_full, open_document_head, open_record_full,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::graph::{
    GRAPH_EDGE_SELECT, GRAPH_NODE_SELECT, open_graph_edge_row, open_graph_node_row,
};
use crate::index::codec::{
    INDEX_ATOMIC_SELECT, INDEX_FILES_SELECT, is_file_live_in_metadata, open_index_file_row,
    parse_meta_summary, validate_atomic_manifest_rows, verify_index_tables_in_tx,
};
use crate::index::directory::{META_FILE, PinnedSnapshot};
use crate::index::{PgIndex, remove_space_index_cache};
use crate::keyservice::now_ms;
use crate::rotation::RotationLease;
use crate::schema::{SCHEMA_VERSION, SchemaName};
use crate::space::{
    EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, crash_point, parse_rev_i64, parse_rfc3339_ms,
    sorted_epochs,
};
use crate::tx::{
    TxAccess, TxMode, begin_read_tx, begin_write_tx, check_readable_head, lock_head, read_head_raw,
};

/// Non-`head` per-space data tables deleted during retirement step 3, in FK-safe order.
const RETIRE_DATA_TABLES: &[&str] = &[
    "documents",
    "doc_standing",
    "record_terms",
    "record_keys",
    "record_vectors",
    "record_evidence",
    "record_charges",
    "record_decisions",
    "record_lane",
    "record_kinds",
    "records",
    "changes",
    "graph_nodes",
    "graph_edges",
    "index_chunks",
    "index_files",
    "index_atomic",
    "memory_terms",
    "memory_versions",
    "memory_records",
    "memory_keys",
    "memory_partitions",
    "memory_changes",
    "memory_markers",
    "memory_erase_requests",
    "memory_erasure_outbox",
];

/// PostgreSQL [`StoreAdmin`] handle for one space (phase 6 specification, section 3.1).
#[derive(Debug, Clone)]
pub struct PgSpaceAdmin {
    ctx: PgSpaceContext,
    index: Option<Arc<PgIndex>>,
}

impl PgSpaceAdmin {
    /// Construct a [`PgSpaceAdmin`] sharing `ctx`.
    #[must_use]
    pub fn new(ctx: PgSpaceContext) -> Self {
        Self { ctx, index: None }
    }

    /// Attach the space's [`PgIndex`] so `show` reports live segments/chunks and `check`
    /// validates tantivy segment checksums.
    #[must_use]
    pub fn with_index(mut self, index: Arc<PgIndex>) -> Self {
        self.index = Some(index);
        self
    }

    /// Serialize retirement cache deletion against in-flight cold reads under `index_cache_gate`,
    /// disable all subsequent cache access, invoke every registered live index retire hook, and
    /// remove every registered local plaintext cache root (section 4.8). Surfaces any removal
    /// failure so retirement can be retried before marking `retired_complete = true`.
    fn remove_local_index_cache(&self) -> Result<(), StoreError> {
        let mut gate = self
            .ctx
            .index_cache_gate
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *gate = true;
        let mut first_err = self.ctx.run_index_retire_hooks_locked().err();
        for root in self.ctx.registered_index_cache_roots() {
            if let Err(err) =
                remove_space_index_cache(&root, self.ctx.backend_id(), self.ctx.schema())
                && first_err.is_none()
            {
                first_err = Some(err);
            }
        }
        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    /// Underlying shared space context.
    #[must_use]
    pub fn context(&self) -> &PgSpaceContext {
        &self.ctx
    }

    /// Number of non-expired entries currently held in this instance's 60-second sorted-id cache
    /// (section 4.6).
    #[must_use]
    pub fn id_cache_size(&self) -> usize {
        self.ctx.id_cache.len()
    }

    /// Roll forward any unfinished retire on open (section 6.3 step 5) and verify the space is not
    /// retired, returning [`StoreError::Retired`] if it is.
    ///
    /// # Errors
    /// [`StoreError::Retired`] if the space is retired (after completing any pending retire steps),
    /// or database/keyring errors.
    pub fn open_and_roll_forward(&self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let head = self.ctx.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let head = read_head_raw(&tx, &schema).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(head)
        })?;
        let mut retired_target = head.retired_target;
        let mut needs_roll_forward = head.retired_move_id.is_some() && !head.retired_complete;
        if head.retired_move_id.is_none() {
            // Step 4b reopen contract: verify the live current epoch key exists in the keyring
            // (bypassing the in-memory cache) so a missing key fails closed on open.
            // If a concurrent `retire()` committed its mark between our unlocked read above and
            // `verify_current_epoch()`'s leased check, fall through to retirement roll-forward
            // instead of returning early while keys/rows are still pending.
            match self.ctx.key_admin().verify_current_epoch() {
                Ok(_) => return Ok(()),
                Err(StoreError::Retired { to }) => {
                    retired_target = to;
                    needs_roll_forward = true;
                }
                Err(err) => return Err(err),
            }
        }
        self.ctx.id_cache.mark_retired();
        let _ = self.remove_local_index_cache();
        if needs_roll_forward {
            // After a crash at `retire-mark`, the server may take a few milliseconds to tear down
            // the crashed session's advisory lock; retry briefly on `Busy`.
            let mut last_err = None;
            for attempt in 0..10u32 {
                match self.retire_resume() {
                    Ok(_) => {
                        last_err = None;
                        break;
                    }
                    Err(StoreError::Busy) if attempt < 9 => {
                        std::thread::sleep(std::time::Duration::from_millis(50));
                        last_err = Some(StoreError::Busy);
                    }
                    Err(err) => return Err(err),
                }
            }
            if let Some(err) = last_err {
                return Err(err);
            }
        }
        Err(StoreError::Retired { to: retired_target })
    }

    /// Strictly read-only space-open check (safe for `workspace-doctor`): never rolls forward
    /// retirements, never takes a rotation lease, and never resumes pending key destructions.
    pub fn verify_open_readonly(&self) -> Result<(), StoreError> {
        crate::meta::verify_space_open_readonly(
            &self.ctx.pool,
            &self.ctx.keyring,
            &self.ctx.backend_id,
            &self.ctx.schema,
        )
    }

    /// Execute steps 2–4 of section 6.3 retirement while holding `lease`:
    /// 2. Destroy all epoch keys for this schema in the keyring (and unreferenced period keys).
    /// 3. Delete all data rows from all non-`head` space tables and reset counters.
    /// 4. Mark `retired_complete = true` in `<schema>.head` and `umbel_meta.spaces`.
    fn finish_retire_locked(&self, lease: &RotationLease) -> Result<(), StoreError> {
        // Step 2: destroy every epoch key for this schema immediately (no recovery window).
        let (backend, bid, s) = (
            self.ctx.keyring.backend(),
            self.ctx.backend_id.as_str(),
            self.ctx.schema.as_str(),
        );
        for entry in backend.list_epochs(bid, s)? {
            match self.ctx.keyring.destroy_epoch_key(bid, s, entry.epoch) {
                Ok(_) | Err(StoreError::EpochMissing { .. }) => {}
                Err(err) => return Err(err),
            }
        }
        let _ = backend
            .resume_pending_destructions_detailed(Some((bid, s)))
            .map_err(|e| e.error)?;
        let _ = backend.purge_pending_creates(bid, s)?;

        // Step 3: delete all data rows, reset counters, and mark umbel_meta.epochs destroyed.
        let schema = self.ctx.schema.clone();
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let _ = lock_head(&tx, &schema).await?;
            let s = schema.as_str();
            for table in RETIRE_DATA_TABLES {
                tx.execute(&format!("DELETE FROM {s}.{table}"), &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;
            }
            tx.execute(
                &format!("UPDATE {s}.graph_applied SET rev = 0 WHERE id OPERATOR(pg_catalog.=) 1"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                &format!(
                    "UPDATE {s}.index_meta SET generation = 0, applied_rev = 0, updated_at = 0 \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                &format!(
                    "UPDATE {s}.record_lane_meta SET next_lane = 0 \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                "DELETE FROM umbel_meta.index_files WHERE schema_name OPERATOR(pg_catalog.=) $1",
                &[&s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let now = now_ms();
            tx.execute(
                "UPDATE umbel_meta.epochs \
                 SET state = 'destroyed', destroyed_at = COALESCE(destroyed_at, $1) \
                 WHERE schema_name OPERATOR(pg_catalog.=) $2",
                &[&now, &s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            let empty_epochs: Vec<i64> = Vec::new();
            tx.execute(
                &format!(
                    "UPDATE {s}.head \
                     SET doc_rev = 0, memory_rev = 0, live_epochs = $1 \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[&empty_epochs],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })?;

        // Remove local plaintext cache before marking `retired_complete = true` so any cleanup
        // failure surfaces for retry via `retire_resume` / `open_and_roll_forward`.
        self.ctx.id_cache.mark_retired();
        self.remove_local_index_cache()?;

        // Step 4: record completion durably on `<schema>.head` and `umbel_meta.spaces`.
        let schema = self.ctx.schema.clone();
        lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let _ = lock_head(&tx, &schema).await?;
            let s = schema.as_str();
            let now = now_ms();
            tx.execute(
                &format!(
                    "UPDATE {s}.head SET retired_complete = true \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                "UPDATE umbel_meta.spaces SET retired_complete = true, updated_at = $1 \
                 WHERE schema_name OPERATOR(pg_catalog.=) $2",
                &[&now, &s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })?;

        Ok(())
    }
}

fn mirror_readable_by(mirror_access: &[String], reader_tokens: Option<&HashSet<&str>>) -> bool {
    match reader_tokens {
        None => true,
        Some(tokens) => {
            !tokens.is_empty() && mirror_access.iter().any(|t| tokens.contains(t.as_str()))
        }
    }
}

/// Compute verified reader-visible counts and (optionally) unfiltered totals inside ONE
/// `REPEATABLE READ READ ONLY` transaction (sections 4.4, 4.5 and 4.6).
///
/// Every row's mirror is unwrapped and verified so a tampered `access` column fails closed with
/// [`StoreError::Corrupt`], and `counts.edges` enforces the same cross-epoch endpoint visibility
/// as [`crate::PgGraphStore`] reads.
async fn verified_counts_in_tx(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    reader: &ReaderFilter,
    include_totals: bool,
    keys: &EpochKeyMap,
) -> Result<(SpaceCounts, Option<SpaceCounts>), StoreError> {
    let s = schema.as_str();
    let reader_set: Option<HashSet<&str>> = reader
        .token_list()
        .map(|list| list.iter().map(String::as_str).collect());
    let is_derivation = reader_set.is_none();

    let doc_rows = tx
        .query(&format!("SELECT {DOC_HEAD_SELECT} FROM {s}.documents"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    let rec_rows = tx
        .query(
            &format!("SELECT {RECORD_FULL_SELECT} FROM {s}.records"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let ch_rows = tx
        .query(
            &format!("SELECT {CHANGE_FULL_SELECT} FROM {s}.changes"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let node_rows = tx
        .query(
            &format!("SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let edge_rows = tx
        .query(
            &format!("SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut counts = SpaceCounts::default();
    let mut totals = SpaceCounts::default();

    for row in doc_rows {
        let opened = open_document_head(&row, space_id, keys)?;
        totals.documents += 1;
        if mirror_readable_by(&opened.mirror.access, reader_set.as_ref()) {
            counts.documents += 1;
        }
    }
    for row in rec_rows {
        let (_rec, mirror, _, _, _) = open_record_full(&row, space_id, keys)?;
        totals.records += 1;
        if mirror_readable_by(&mirror.access, reader_set.as_ref()) {
            counts.records += 1;
        }
    }
    for row in ch_rows {
        let (_ch, mirror) = open_change_full(&row, space_id, keys)?;
        totals.changes += 1;
        if mirror_readable_by(&mirror.access, reader_set.as_ref()) {
            counts.changes += 1;
        }
    }

    let mut total_nodes: HashSet<String> = HashSet::new();
    let mut readable_nodes: HashSet<String> = HashSet::new();
    for row in node_rows {
        let opened = open_graph_node_row(&row, space_id, keys)?;
        if mirror_readable_by(&opened.access, reader_set.as_ref()) {
            readable_nodes.insert(opened.node.id.clone());
        }
        total_nodes.insert(opened.node.id);
    }
    totals.nodes = u64::try_from(total_nodes.len()).unwrap_or(u64::MAX);
    counts.nodes = u64::try_from(readable_nodes.len()).unwrap_or(u64::MAX);

    for row in edge_rows {
        let opened = open_graph_edge_row(&row, space_id, keys)?;
        totals.edges += 1;
        if mirror_readable_by(&opened.access, reader_set.as_ref())
            && (is_derivation
                || (readable_nodes.contains(&opened.edge.from)
                    && readable_nodes.contains(&opened.edge.to)))
        {
            counts.edges += 1;
        }
    }

    Ok((counts, include_totals.then_some(totals)))
}

async fn schema_relation_bytes(
    tx: &Transaction<'_>,
    schema: &SchemaName,
) -> Result<u64, StoreError> {
    let s = schema.as_str();
    let size_i64: i64 = tx
        .query_one(
            "SELECT COALESCE(\
                 pg_catalog.sum(pg_catalog.pg_total_relation_size(c.oid)), 0\
             )::bigint \
             FROM pg_catalog.pg_class c \
             JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace \
             WHERE n.nspname OPERATOR(pg_catalog.=) $1 \
               AND c.relkind IN ('r', 'p', 'm')",
            &[&s],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    u64::try_from(size_i64)
        .map_err(|_| StoreError::Corrupt(format!("negative schema byte size {size_i64}")))
}

/// Callback type for [`set_show_before_bare_count_hook`].
#[cfg(feature = "testkit")]
pub type ShowBeforeBareCountHook = Arc<dyn Fn(&str, i64) + Send + Sync>;

#[cfg(feature = "testkit")]
static SHOW_BEFORE_BARE_COUNT_HOOK: std::sync::Mutex<Option<ShowBeforeBareCountHook>> =
    std::sync::Mutex::new(None);

/// Testkit hook invoked in `PgSpaceAdmin::show` right after Transaction 1 commits and before bare
/// `count_readable_bare_at_snapshot` opens the pinned snapshot (used to test purge-after-advance
/// retry vs genuine unchanged-generation corruption deterministically).
#[cfg(feature = "testkit")]
pub fn set_show_before_bare_count_hook(hook: Option<ShowBeforeBareCountHook>) {
    *SHOW_BEFORE_BARE_COUNT_HOOK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = hook;
}

#[cfg(feature = "testkit")]
fn fire_show_before_bare_count_hook(schema: &str, index_gen: i64) {
    let hook = SHOW_BEFORE_BARE_COUNT_HOOK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    if let Some(f) = hook {
        f(schema, index_gen);
    }
}

struct ShowSnapshot {
    head: crate::tx::HeadRow,
    graph_applied: Rev,
    index_gen: i64,
    index_applied: Rev,
    index_segments: usize,
    index_chunks: u64,
    index_bytes: u64,
    index_atomic: HashMap<String, Vec<u8>>,
    db_bytes: u64,
    counts: SpaceCounts,
    totals: Option<SpaceCounts>,
}

impl StoreAdmin for PgSpaceAdmin {
    fn show(&self, reader: &ReaderFilter, include_totals: bool) -> Result<SpaceShow, StoreError> {
        umbel_store::blocking::check()?;
        let hint = self.ctx.read_head_hint()?;
        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let reader_c = reader.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();

            let outcome: Result<ShowSnapshot, Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                    let head = check_readable_head(&tx, &schema_c).await?;
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        return Ok(Err(missing));
                    }

                    let s = schema_c.as_str();
                    let graph_rev_i64: i64 = tx
                        .query_one(
                            &format!(
                                "SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"
                            ),
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .get(0);
                    let idx_meta_row = tx
                        .query_one(
                            &format!(
                                "SELECT applied_rev, generation FROM {s}.index_meta \
                                 WHERE id OPERATOR(pg_catalog.=) 1"
                            ),
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let index_rev_i64: i64 = idx_meta_row.get(0);
                    let index_gen_i64: i64 = idx_meta_row.get(1);

                    // Always validate `index_atomic` inside this REPEATABLE READ snapshot so
                    // `index.{applied,segments,chunks,bytes}`, `totals.chunks`, and reader-filtered
                    // `counts.chunks` all come from one consistent committed index generation.
                    let arows = tx
                        .query(
                            &format!("SELECT {INDEX_ATOMIC_SELECT} FROM {s}.index_atomic"),
                            &[],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let manifests = validate_atomic_manifest_rows(
                        index_gen_i64,
                        index_rev_i64,
                        &arows,
                        &space_c,
                        &keys_c,
                    )?;
                    let (index_segments, index_chunks, index_bytes, index_atomic) =
                        if index_gen_i64 > 0 {
                            let bytes = manifests.files.get(META_FILE).ok_or_else(|| {
                                StoreError::Corrupt(format!(
                                    "missing `{META_FILE}` in index_atomic at generation {index_gen_i64}"
                                ))
                            })?;
                            let summary = parse_meta_summary(bytes)?;
                            // Sum deduplicated headers strictly for committed live segment files in
                            // this snapshot (excluding unpublished uploads and unreferenced rows).
                            let frows = tx
                                .query(
                                    &format!(
                                        "SELECT {INDEX_FILES_SELECT} FROM {s}.index_files \
                                         WHERE deleted_at IS NULL"
                                    ),
                                    &[],
                                )
                                .await
                                .map_err(|e| map_pg_error(&e))?;
                            let mut by_name: HashMap<String, u64> =
                                HashMap::with_capacity(frows.len());
                            for row in &frows {
                                let opened = open_index_file_row(row, &space_c, &keys_c)?;
                                if is_file_live_in_metadata(
                                    &opened.name,
                                    &manifests.managed,
                                    &manifests.live_files,
                                ) {
                                    by_name.entry(opened.name).or_insert(opened.size_bytes);
                                }
                            }
                            let committed_bytes: u64 = by_name.values().copied().sum();
                            (
                                summary.segments,
                                summary.chunks,
                                committed_bytes,
                                manifests.files,
                            )
                        } else {
                            (0, 0, 0, HashMap::new())
                        };

                    let db_bytes = schema_relation_bytes(&tx, &schema_c).await?;
                    let (counts, totals) = verified_counts_in_tx(
                        &tx,
                        &schema_c,
                        &space_c,
                        &reader_c,
                        include_totals,
                        &keys_c,
                    )
                    .await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(Ok(ShowSnapshot {
                        head,
                        graph_applied: parse_rev_i64(graph_rev_i64)?,
                        index_gen: index_gen_i64,
                        index_applied: parse_rev_i64(index_rev_i64)?,
                        index_segments,
                        index_chunks,
                        index_bytes,
                        index_atomic,
                        db_bytes,
                        counts,
                        totals,
                    }))
                })?;

            match outcome {
                Ok(ShowSnapshot {
                    head,
                    graph_applied,
                    index_gen,
                    index_applied,
                    index_segments,
                    index_chunks,
                    index_bytes,
                    index_atomic,
                    db_bytes,
                    mut counts,
                    mut totals,
                }) => {
                    // Derive content-side epoch state (`current`, `live`, `rotation_in_progress`)
                    // from the same `head` captured inside the REPEATABLE READ snapshot above;
                    // only keyring metadata (`oldest_kept`, `rotation_overdue`) is read from the
                    // separate keyring cluster.
                    let epochs = Some(self.ctx.key_admin().status_from_head(&head)?);
                    let frozen = head.frozen_move_id.map(|move_id| FreezeMark {
                        move_id,
                        target_backend: head.frozen_target.unwrap_or_default(),
                        frozen_at: format_instant(head.frozen_at.unwrap_or(0)),
                    });
                    if let Some(tot) = totals.as_mut() {
                        tot.chunks = index_chunks;
                    }
                    if reader.is_derivation() {
                        counts.chunks = index_chunks;
                    } else if index_chunks > 0 {
                        let snap = PinnedSnapshot {
                            generation: index_gen,
                            files: index_atomic,
                        };
                        let maybe_count = if let Some(idx) = &self.index {
                            idx.count_readable_at_snapshot(snap, reader)?
                        } else {
                            #[cfg(feature = "testkit")]
                            fire_show_before_bare_count_hook(self.ctx.schema().as_str(), index_gen);
                            crate::index::count_readable_bare_at_snapshot(&self.ctx, snap, reader)?
                        };
                        match maybe_count {
                            Some(c) => counts.chunks = c,
                            None => {
                                // Only retry if `index_meta.generation` actually moved (a newer
                                // commit or purge superseded our snapshot); if the generation is
                                // unchanged, a missing segment is genuine corruption, not Busy.
                                if self.index.is_none()
                                    && crate::index::current_index_generation(&self.ctx)?
                                        == index_gen
                                {
                                    return Err(StoreError::Corrupt(format!(
                                        "committed index segment missing at generation {index_gen}"
                                    )));
                                }
                                continue;
                            }
                        }
                    }
                    let index_show = IndexShow {
                        applied: index_applied,
                        schema: umbel_store_lexical::SCHEMA_VERSION,
                        segments: index_segments,
                        chunks: index_chunks,
                        bytes: index_bytes,
                    };
                    let memory_key_status = if head.memory_rev > 0 {
                        Some(umbel_store::MemoryStore::key_status(
                            &crate::memory::PgMemoryStore::new(self.ctx.clone()),
                        )?)
                    } else {
                        None
                    };
                    return Ok(SpaceShow {
                        space: self.ctx.space_id.clone(),
                        backend: BackendKind::Postgres,
                        store_id: head.store_id,
                        store_version: STORE_TRAITS_VERSION,
                        schema_version: SCHEMA_VERSION,
                        head: head.doc_rev,
                        graph_applied,
                        index: index_show,
                        database_bytes: db_bytes,
                        wal_bytes: 0,
                        counts,
                        totals,
                        memory: MemoryShow {
                            provisioned: head.memory_rev > 0,
                            head: head.memory_rev,
                            schema_version: (head.memory_rev > 0).then_some(SCHEMA_VERSION),
                            database_bytes: 0,
                            wal_bytes: 0,
                            keys_bytes: 0,
                            key_status: memory_key_status,
                        },
                        epochs,
                        frozen,
                        retired: None,
                        id_cache_size: Some(self.ctx.id_cache.len()),
                    });
                }
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    fn check(&self) -> Result<CheckReport, StoreError> {
        umbel_store::blocking::check()?;
        let hint = self.ctx.read_head_hint()?;
        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();

            let outcome: Result<(CheckReport, Vec<String>), Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                    let head = check_readable_head(&tx, &schema_c).await?;
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        return Ok(Err(missing));
                    }
                    let keys_ref = &keys_c;

                let s = schema_c.as_str();
                let graph_rev = parse_rev_i64(
                    tx.query_one(
                        &format!(
                            "SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0),
                )?;
                let index_rev = parse_rev_i64(
                    tx.query_one(
                        &format!(
                            "SELECT applied_rev FROM {s}.index_meta \
                             WHERE id OPERATOR(pg_catalog.=) 1"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0),
                )?;

                let doc_rows = tx
                    .query(&format!("SELECT {DOC_FULL_SELECT} FROM {s}.documents"), &[])
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let rec_rows = tx
                    .query(
                        &format!("SELECT {RECORD_FULL_SELECT} FROM {s}.records"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let ch_rows = tx
                    .query(
                        &format!("SELECT {CHANGE_FULL_SELECT} FROM {s}.changes ORDER BY rev ASC"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let node_rows = tx
                    .query(
                        &format!("SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let edge_rows = tx
                    .query(
                        &format!("SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mem_check = crate::memory::archive::check_memory_in_tx(
                    &tx, s, &space_c, &head, keys_ref,
                )
                .await?;

                let mut findings = Vec::new();
                let mut seal_errors: Vec<String> = mem_check.seal_errors;
                let mut index_seal_errors: Vec<String> = Vec::new();
                let mut access_errors: Vec<String> = mem_check.access_errors;
                let mut log_errors: Vec<String> = mem_check.log_errors;

                // Verify sealed index tables inside the same REPEATABLE READ snapshot using its
                // own error cap so damaged index rows cannot crowd out document/record seal
                // failures in `store.seals`.
                verify_index_tables_in_tx(
                    &tx,
                    &schema_c,
                    &space_c,
                    keys_ref,
                    &mut index_seal_errors,
                    10,
                )
                .await?;

                crate::lane::check::verify_lane_tables_in_tx(
                    &tx,
                    &schema_c,
                    &space_c,
                    keys_ref,
                    &mut findings,
                )
                .await?;

                tx.commit().await.map_err(|e| map_pg_error(&e))?;

                // 1. Open and verify every change row; check revision density 1..=head.doc_rev
                //    and replay the log to derive the expected live documents and records —
                //    including canonical access sets — catching revived deleted rows, rolled-back
                //    versions, withheld/missing rows, and change/row access disagreement.
                let mut expected_docs: HashMap<String, (Rev, Option<String>, Vec<String>)> =
                    HashMap::new();
                let mut expected_records: HashMap<String, (Rev, Option<String>, Vec<String>)> =
                    HashMap::new();
                let mut verified_changes = 0u64;
                let mut expected_rev = 1u64;
                for row in ch_rows {
                    match open_change_full(&row, &space_c, keys_ref) {
                        Ok((change, mirror)) => {
                            if mirror.access.is_empty() {
                                access_errors.push(format!("change {}", change.rev));
                            }
                            if change.rev != expected_rev && log_errors.is_empty() {
                                log_errors.push(format!(
                                    "change revisions are not dense: expected {expected_rev}, found {}",
                                    change.rev
                                ));
                            }
                            expected_rev = change.rev.saturating_add(1);
                            verified_changes += 1;
                            match change.kind {
                                ChangeKind::Put => {
                                    expected_docs.insert(
                                        change.target,
                                        (change.rev, change.content_hash, mirror.access),
                                    );
                                }
                                ChangeKind::Delete => {
                                    match expected_docs.remove(&change.target) {
                                        Some((_, prev_hash, prev_access)) => {
                                            if mirror.access != prev_access {
                                                access_errors.push(format!(
                                                    "delete change {} access disagrees with deleted document `{}`",
                                                    change.rev, change.target
                                                ));
                                            }
                                            match (&change.content_hash, &prev_hash) {
                                                (Some(dh), Some(ph)) if dh == ph => {}
                                                _ if log_errors.len() < 10 => {
                                                    log_errors.push(format!(
                                                        "delete change {} hash is missing or disagrees with deleted document `{}`",
                                                        change.rev, change.target
                                                    ));
                                                }
                                                _ => {}
                                            }
                                        }
                                        None if log_errors.len() < 10 => {
                                            log_errors.push(format!(
                                                "delete change {} targets `{}` with no live document",
                                                change.rev, change.target
                                            ));
                                        }
                                        None => {}
                                    }
                                }
                                ChangeKind::Record => {
                                    expected_records.insert(
                                        change.target,
                                        (change.rev, change.content_hash, mirror.access),
                                    );
                                }
                                ChangeKind::Standing => {}
                            }
                        }
                        Err(err) => {
                            if seal_errors.len() < 10 {
                                seal_errors.push(format!("changes row failed verification: {err}"));
                            }
                        }
                    }
                }
                if verified_changes != head.doc_rev && log_errors.is_empty() {
                    log_errors.push(format!(
                        "head.doc_rev ({}) disagrees with dense change log count ({verified_changes})",
                        head.doc_rev
                    ));
                }

                // 2. Open and verify every document row and compare BOTH directions (rev, hash,
                //    and canonical access set) against the replayed change log (plus duplicate-id
                //    detection across live epochs).
                let mut seen_docs: HashSet<String> = HashSet::with_capacity(doc_rows.len());
                for row in doc_rows {
                    match open_document_full(&row, &space_c, keys_ref) {
                        Ok((doc, opened)) => {
                            if opened.mirror.access.is_empty() {
                                access_errors.push(format!("document {}", doc.id));
                            }
                            if !seen_docs.insert(doc.id.clone()) {
                                log_errors.push(format!(
                                    "duplicate document `{}` present across live epochs",
                                    doc.id
                                ));
                            }
                            if doc.rev > head.doc_rev {
                                log_errors.push(format!(
                                    "document `{}` rev ({}) is past head ({})",
                                    doc.id, doc.rev, head.doc_rev
                                ));
                            } else {
                                match expected_docs.get(&doc.id) {
                                    Some((exp_rev, Some(exp_hash), exp_access))
                                        if *exp_rev == doc.rev
                                            && exp_hash == doc.content_hash.as_str() =>
                                    {
                                        if *exp_access != opened.mirror.access {
                                            access_errors.push(format!(
                                                "document `{}` access disagrees with change {}",
                                                doc.id, doc.rev
                                            ));
                                        }
                                    }
                                    Some((exp_rev, _, _)) => {
                                        log_errors.push(format!(
                                            "document `{}` (rev {}) disagrees with latest change log state (expected rev {exp_rev})",
                                            doc.id, doc.rev
                                        ));
                                    }
                                    None => {
                                        log_errors.push(format!(
                                            "document `{}` exists on disk but is deleted or absent in the change log",
                                            doc.id
                                        ));
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            if seal_errors.len() < 10 {
                                seal_errors
                                    .push(format!("documents row failed verification: {err}"));
                            }
                        }
                    }
                }
                for exp_id in expected_docs.keys() {
                    if !seen_docs.contains(exp_id) && log_errors.len() < 10 {
                        log_errors.push(format!(
                            "document `{exp_id}` is live in the change log but missing from documents"
                        ));
                    }
                }

                // 3. Open and verify every record row and compare BOTH directions (rev, hash,
                //    and canonical access set) against the replayed change log (plus duplicate-id
                //    detection across live epochs).
                let mut seen_records: HashSet<String> = HashSet::with_capacity(rec_rows.len());
                for row in rec_rows {
                    match open_record_full(&row, &space_c, keys_ref) {
                        Ok((rec, mirror, _, _, _)) => {
                            let target = record_target(&rec.ns, &rec.kind, &rec.id);
                            if mirror.access.is_empty() {
                                access_errors.push(format!("record {target}"));
                            }
                            if !seen_records.insert(target.clone()) {
                                log_errors.push(format!(
                                    "duplicate record `{target}` present across live epochs"
                                ));
                            }
                            if rec.rev > head.doc_rev {
                                log_errors.push(format!(
                                    "record `{target}` rev ({}) is past head ({})",
                                    rec.rev, head.doc_rev
                                ));
                            } else {
                                match expected_records.get(&target) {
                                    Some((exp_rev, Some(exp_hash), exp_access))
                                        if *exp_rev == rec.rev
                                            && exp_hash == rec.content_hash.as_str() =>
                                    {
                                        if *exp_access != mirror.access {
                                            access_errors.push(format!(
                                                "record `{target}` access disagrees with change {}",
                                                rec.rev
                                            ));
                                        }
                                    }
                                    Some((exp_rev, _, _)) => {
                                        log_errors.push(format!(
                                            "record `{target}` (rev {}) disagrees with latest change log state (expected rev {exp_rev})",
                                            rec.rev
                                        ));
                                    }
                                    None => {
                                        log_errors.push(format!(
                                            "record `{target}` exists on disk but has no matching change log entry"
                                        ));
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            if seal_errors.len() < 10 {
                                seal_errors.push(format!("records row failed verification: {err}"));
                            }
                        }
                    }
                }
                for exp_target in expected_records.keys() {
                    if !seen_records.contains(exp_target) && log_errors.len() < 10 {
                        log_errors.push(format!(
                            "record `{exp_target}` is live in the change log but missing from records"
                        ));
                    }
                }

                // 4. Open and verify every graph node and edge row.
                for row in node_rows {
                    if let Err(err) = open_graph_node_row(&row, &space_c, keys_ref)
                        && seal_errors.len() < 10
                    {
                        seal_errors.push(format!("graph_nodes row failed verification: {err}"));
                    }
                }
                for row in edge_rows {
                    if let Err(err) = open_graph_edge_row(&row, &space_c, keys_ref)
                        && seal_errors.len() < 10
                    {
                        seal_errors.push(format!("graph_edges row failed verification: {err}"));
                    }
                }

                // Emit structured findings.
                if seal_errors.is_empty() {
                    findings.push(finding_pass(
                        "store.seals",
                        "every sealed row and canonical mirror opened and verified",
                    ));
                } else {
                    findings.push(finding_fail(
                        "store.seals",
                        seal_errors.join("; "),
                        "Restore the space from a verified store-backup or inspect for database tampering.",
                    ));
                }

                if log_errors.is_empty() {
                    findings.push(finding_pass(
                        "store.postgres",
                        "revisions are dense and every document and record matches the change log",
                    ));
                } else {
                    findings.push(finding_fail(
                        "store.postgres",
                        log_errors.join("; "),
                        "Restore the space from a verified store-backup.",
                    ));
                }

                if access_errors.is_empty() {
                    findings.push(finding_pass(
                        "store.access",
                        "every document, record and change carries at least one access token",
                    ));
                } else {
                    findings.push(finding_fail(
                        "store.access",
                        format!("rows without an access token: {}", access_errors.join(", ")),
                        "Restore the space from a verified store-backup.",
                    ));
                }

                if graph_rev > head.doc_rev || index_rev > head.doc_rev {
                    findings.push(finding_fail(
                        "store.revisions",
                        format!(
                            "the graph ({graph_rev}) or index ({index_rev}) is ahead of head ({})",
                            head.doc_rev
                        ),
                        "Rebuild derived data or restore from a store-backup.",
                    ));
                } else if graph_rev < head.doc_rev || index_rev < head.doc_rev {
                    findings.push(finding_warn(
                        "store.revisions",
                        format!(
                            "the graph ({graph_rev}) or index ({index_rev}) is behind head ({})",
                            head.doc_rev
                        ),
                        "Run knowledge-index (or knowledge-refresh) to catch up.",
                    ));
                } else {
                    findings.push(finding_pass(
                        "store.revisions",
                        format!("the graph and index reflect head ({})", head.doc_rev),
                    ));
                }

                Ok(Ok((CheckReport { findings }, index_seal_errors)))
            })?;

            match outcome {
                Ok((mut report, index_seal_errors)) => {
                    const INDEX_ADVICE: &str =
                        "The index is derived data: run knowledge-index rebuild=true.";
                    if !index_seal_errors.is_empty() {
                        report.findings.push(finding_fail(
                            "store.index",
                            format!(
                                "sealed index rows failed verification: {}",
                                index_seal_errors.join("; ")
                            ),
                            INDEX_ADVICE,
                        ));
                    } else if let Some(idx) = &self.index {
                        if let Some(purge_err) = idx.last_purge_error() {
                            report.findings.push(finding_fail(
                                "store.index",
                                format!("deferred index purge verification failed: {purge_err}"),
                                INDEX_ADVICE,
                            ));
                        } else {
                            match idx.check() {
                                Ok(check) if check.damaged.is_empty() => {
                                    report.findings.push(finding_pass(
                                        "store.index",
                                        "every live lexical index segment checksum verified",
                                    ));
                                }
                                Ok(check) => {
                                    report.findings.push(finding_fail(
                                        "store.index",
                                        format!(
                                            "damaged index segment files: {}",
                                            check.damaged.join(", ")
                                        ),
                                        INDEX_ADVICE,
                                    ));
                                }
                                Err(err) => {
                                    report.findings.push(finding_fail(
                                        "store.index",
                                        format!("lexical index verification failed: {err}"),
                                        INDEX_ADVICE,
                                    ));
                                }
                            }
                        }
                    }
                    return Ok(report);
                }
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    fn digest(&self) -> Result<SpaceDigests, StoreError> {
        self.snapshot()?.digests()
    }

    fn snapshot(&self) -> Result<Box<dyn SpaceSnapshot>, StoreError> {
        Ok(Box::new(PgSpaceSnapshot::capture(&self.ctx)?))
    }

    fn freeze(&self, mark: FreezeMark) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let frozen_at_ms = validate_freeze_mark(&mark)?;
        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        self.ctx.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = lock_head(&tx, &schema).await?;
            if head.retired_move_id.is_some() {
                return Err(StoreError::Retired {
                    to: head.retired_target,
                });
            }
            if head.frozen_move_id.is_some() {
                return Err(StoreError::Frozen);
            }
            let s = schema.as_str();
            let now = now_ms();
            tx.execute(
                &format!(
                    "UPDATE {s}.head \
                     SET frozen_move_id = $1, frozen_target = $2, frozen_at = $3 \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[&mark.move_id, &mark.target_backend, &frozen_at_ms],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                "UPDATE umbel_meta.spaces \
                 SET frozen_move_id = $1, frozen_target = $2, frozen_at = $3, updated_at = $4 \
                 WHERE schema_name OPERATOR(pg_catalog.=) $5",
                &[&mark.move_id, &mark.target_backend, &frozen_at_ms, &now, &s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    fn thaw(&self) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        self.ctx.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = lock_head(&tx, &schema).await?;
            if head.retired_move_id.is_some() {
                return Err(StoreError::Retired {
                    to: head.retired_target,
                });
            }
            let s = schema.as_str();
            let now = now_ms();
            tx.execute(
                &format!(
                    "UPDATE {s}.head \
                     SET frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL \
                     WHERE id OPERATOR(pg_catalog.=) 1"
                ),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                "UPDATE umbel_meta.spaces \
                 SET frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL, \
                     updated_at = $1 \
                 WHERE schema_name OPERATOR(pg_catalog.=) $2",
                &[&now, &s],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    fn export(
        &self,
        sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    ) -> Result<(), StoreError> {
        self.snapshot()?.export(sink)
    }

    fn import(
        &self,
        items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
    ) -> Result<(), StoreError> {
        import_items(&self.ctx, items)
    }

    fn retire(&self, mark: RetiredMark) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let retired_at_ms = validate_retired_mark(&mark)?;
        let lease = RotationLease::acquire(&self.ctx.pool, &self.ctx.schema)?;

        // Step 1: durably write the retired mark (completed = false) before destroying any key or
        // deleting any row. From commit, every handle in every process answers `Retired`.
        let schema = self.ctx.schema.clone();
        let move_id = mark.move_id.clone();
        let target_backend = mark.target_backend.clone();
        let mark_result: Result<(), StoreError> =
            lease.conn().with_client(move |client_mutex| async move {
                let mut client = client_mutex.lock().await;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = lock_head(&tx, &schema).await?;
                if head.retired_complete {
                    return Err(StoreError::Retired {
                        to: head.retired_target,
                    });
                }
                if head.retired_move_id.is_none() {
                    let s = schema.as_str();
                    let now = now_ms();
                    tx.execute(
                        &format!(
                            "UPDATE {s}.head \
                         SET retired_move_id = $1, retired_target = $2, retired_at = $3, \
                             retired_complete = false, \
                             frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL \
                         WHERE id OPERATOR(pg_catalog.=) 1"
                        ),
                        &[&move_id, &target_backend, &retired_at_ms],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    tx.execute(
                        "UPDATE umbel_meta.spaces \
                     SET retired_move_id = $1, retired_target = $2, retired_at = $3, \
                         retired_complete = false, \
                         frozen_move_id = NULL, frozen_target = NULL, frozen_at = NULL, \
                         updated_at = $4 \
                     WHERE schema_name OPERATOR(pg_catalog.=) $5",
                        &[&move_id, &target_backend, &retired_at_ms, &now, &s],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(())
            });

        if let Err(err) = mark_result {
            lease.release();
            return Err(err);
        }

        self.ctx.id_cache.mark_retired();
        crash_point("retire-mark");

        // Steps 2–4: destroy epoch keys, delete all non-head rows, mark completed.
        let res = self.finish_retire_locked(&lease);
        lease.release();
        res
    }

    fn retire_resume(&self) -> Result<bool, StoreError> {
        umbel_store::blocking::check()?;
        let lease = RotationLease::acquire(&self.ctx.pool, &self.ctx.schema)?;
        let schema = self.ctx.schema.clone();
        let pending = lease.conn().with_client(move |client_mutex| async move {
            let mut client = client_mutex.lock().await;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
            let head = read_head_raw(&tx, &schema).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(head.retired_move_id.is_some() && !head.retired_complete)
        });
        let needs_finish = match pending {
            Ok(v) => v,
            Err(err) => {
                lease.release();
                return Err(err);
            }
        };
        if !needs_finish {
            lease.release();
            return Ok(false);
        }
        let res = self.finish_retire_locked(&lease);
        lease.release();
        res.map(|()| true)
    }

    fn keys(&self) -> Result<Box<dyn KeyAdmin>, StoreError> {
        umbel_store::blocking::check()?;
        Ok(Box::new(self.ctx.key_admin()))
    }
}

fn validate_freeze_mark(mark: &FreezeMark) -> Result<i64, StoreError> {
    if mark.move_id.is_empty() || mark.target_backend.is_empty() || mark.frozen_at.is_empty() {
        return Err(StoreError::invalid(
            "freeze mark requires non-empty moveId, targetBackend and frozenAt",
        ));
    }
    parse_rfc3339_ms(&mark.frozen_at).ok_or_else(|| {
        StoreError::invalid(format!("invalid freeze timestamp `{}`", mark.frozen_at))
    })
}

fn validate_retired_mark(mark: &RetiredMark) -> Result<i64, StoreError> {
    if mark.move_id.is_empty() || mark.target_backend.is_empty() || mark.retired_at.is_empty() {
        return Err(StoreError::invalid(
            "retired mark requires non-empty moveId, targetBackend and retiredAt",
        ));
    }
    parse_rfc3339_ms(&mark.retired_at).ok_or_else(|| {
        StoreError::invalid(format!("invalid retired timestamp `{}`", mark.retired_at))
    })
}

fn finding_pass(id: &str, message: impl Into<String>) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Pass,
        message: message.into(),
        suggestion: None,
    }
}

fn finding_warn(id: &str, message: impl Into<String>, suggestion: &str) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Warn,
        message: message.into(),
        suggestion: Some(suggestion.to_owned()),
    }
}

fn finding_fail(id: &str, message: impl Into<String>, suggestion: &str) -> CheckFinding {
    CheckFinding {
        id: id.to_owned(),
        severity: CheckSeverity::Fail,
        message: message.into(),
        suggestion: Some(suggestion.to_owned()),
    }
}
