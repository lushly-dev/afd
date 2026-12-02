//! Streaming MVCC PostgreSQL snapshots, space archive v1 `export`, and section 6.1 digests
//! (`archive_digest` and `content_digest`) without buffering `Vec<ArchiveItem>` (phase 6
//! specification, sections 2.2, 3.1, 6.1 and 6.2; D143, #3702).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

use serde_json::{Map, Value, json};
use tokio_postgres::{GenericClient, Row};
use umbel_store::archive::{
    ArchiveDigestHasher, ArchiveHeads, ArchiveItem, ContentDigestHasher, base64url_encode,
};
use umbel_store::memory::format_instant;
use umbel_store::{ContentHash, Edge, Node, Rev, SpaceSnapshot, StoreError, record_target};

use crate::connect::PgDedicatedConnection;
use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, RECORD_FULL_SELECT, StoredRecordMeta, open_change_full,
    open_document_full, open_record_full,
};
use crate::error::map_pg_error;
use crate::graph::{
    GRAPH_EDGE_SELECT, GRAPH_NODE_SELECT, open_graph_edge_row, open_graph_node_row,
};
use crate::lane::archive::{
    fetch_lane_standings_for_chunk, fetch_record_kinds, normalize_legacy_standing_for_export,
    unindexed_standing_json,
};
use crate::memory::archive_stream::{
    MEMORY_CHANGE_PAGE_SIZE, MEMORY_STREAM_CHUNK, build_memory_export_index,
    fetch_memory_changes_page, fetch_memory_chunk, fetch_memory_erasures_chunk,
    fetch_memory_key_chunk, fetch_memory_receipts_chunk, stream_memory_items_on_client,
    target_chunk_bounds,
};
use crate::mirrors::{
    DocumentMirror, GraphEdgeMirror, GraphNodeMirror, RecordMirror, composite_row_pk,
};
use crate::rotation::SharedExportLease;
use crate::schema::SchemaName;
use crate::seal::{
    AAD_VERSION_V2, PaddingBucket, ValueAad, open_mirror, open_value, unwrap_data_key,
};
use crate::space::{
    EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, parse_epoch_i64, parse_rev_i64, sorted_epochs,
};
use crate::tx::{HeadRow, TxAccess, begin_read_tx, check_readable_head_on, read_head_raw};

/// Rows fetched per PostgreSQL `FETCH` during lightweight Pass 1 cursor scans.
const CURSOR_FETCH_BATCH: usize = 256;
/// Maximum documents or records fetched per chunk during streaming export/digests.
const ROW_STREAM_CHUNK: usize = 64;
/// Maximum change-log rows fetched per keyset page.
const CHANGE_PAGE_SIZE: i64 = 64;
/// Maximum distinct graph origins fetched per chunk.
const GRAPH_ORIGIN_CHUNK: usize = 16;

/// Run `query` through a PostgreSQL `NO SCROLL` cursor inside the caller's open transaction,
/// passing batches of up to [`CURSOR_FETCH_BATCH`] rows to `on_batch` and always closing the
/// cursor before returning.
pub(crate) async fn cursor_for_each<C, F>(
    client: &C,
    cursor_name: &str,
    query: &str,
    mut on_batch: F,
) -> Result<(), StoreError>
where
    C: GenericClient + Sync,
    F: FnMut(Vec<Row>) -> Result<(), StoreError>,
{
    client
        .batch_execute(&format!(
            "DECLARE {cursor_name} NO SCROLL CURSOR FOR {query}"
        ))
        .await
        .map_err(|e| map_pg_error(&e))?;
    let fetch_sql = format!("FETCH {CURSOR_FETCH_BATCH} FROM {cursor_name}");
    let res: Result<(), StoreError> = async {
        loop {
            let rows = client
                .query(&fetch_sql, &[])
                .await
                .map_err(|e| map_pg_error(&e))?;
            if rows.is_empty() {
                break;
            }
            on_batch(rows)?;
        }
        Ok(())
    }
    .await;
    let _ = client.batch_execute(&format!("CLOSE {cursor_name}")).await;
    res
}

/// Consistent read-only snapshot of a PostgreSQL space pinned by one `REPEATABLE READ READ ONLY`
/// MVCC transaction on a dedicated connection without blocking concurrent writers (section 6.2).
///
/// Streams rows category-by-category in bounded chunks on [`SpaceSnapshot::export`],
/// [`SpaceSnapshot::archive_digest`], and [`SpaceSnapshot::content_digest`] without buffering the
/// archive into `Vec<ArchiveItem>`.
pub struct PgSpaceSnapshot {
    ctx: PgSpaceContext,
    heads: ArchiveHeads,
    store_id: String,
    head: Arc<HeadRow>,
    keys: Arc<EpochKeyMap>,
    conn: Option<PgDedicatedConnection>,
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
        if let Some(conn) = self.conn.take() {
            if umbel_store::blocking::check().is_ok() {
                let _ = conn.with_client(|cm| async move {
                    let guard = cm.lock().await;
                    let _ = guard.batch_execute("ROLLBACK").await;
                    Ok(())
                });
            } else {
                conn.rollback_and_drop_async();
            }
        }
    }
}

impl PgSpaceSnapshot {
    /// Capture a consistent snapshot of `ctx` by pinning one `REPEATABLE READ READ ONLY` MVCC
    /// transaction on a dedicated runtime connection.
    ///
    /// # Errors
    /// [`StoreError::Retired`], [`StoreError::Corrupt`], [`StoreError::EpochMissing`],
    /// [`StoreError::Busy`], [`StoreError::Unavailable`], [`StoreError::Io`].
    pub(crate) fn capture(ctx: &PgSpaceContext) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let hint = ctx.read_head_hint()?;
        let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let conn = ctx.pool.connect_dedicated()?;
        let schema = ctx.schema.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let schema_c = schema.clone();
            let preloaded_c = preloaded.clone();

            let outcome: Result<HeadRow, Vec<u64>> = conn.with_client(move |client_mutex| {
                async move {
                    let client = client_mutex.lock().await;
                    client
                        .batch_execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let init_res: Result<Result<HeadRow, Vec<u64>>, StoreError> = async {
                        // Transaction-local safety settings (section 4.2 & 4.5) plus disabling
                        // `idle_in_transaction_session_timeout` so long streaming exports do not
                        // lose their pinned MVCC snapshot between caller writes.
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
                        // First query pins PostgreSQL's REPEATABLE READ snapshot.
                        let head = check_readable_head_on(&*client, &schema_c).await?;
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
                }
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
                        heads,
                        store_id,
                        head: Arc::new(head),
                        keys: Arc::new(keys),
                        conn: Some(conn),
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

    fn conn(&self) -> Result<&PgDedicatedConnection, StoreError> {
        self.conn
            .as_ref()
            .ok_or(StoreError::Unavailable { retryable: false })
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
}

// ---------------------------------------------------------------------------
// Shared streaming helpers (work on both snapshot `&Client` and write `&Transaction`)
// ---------------------------------------------------------------------------

async fn read_graph_rev<C: GenericClient + Sync>(client: &C, s: &str) -> Result<Rev, StoreError> {
    let graph_applied_i64: i64 = client
        .query_one(
            &format!("SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    Ok(parse_rev_i64(graph_applied_i64)?.max(1))
}

async fn index_documents<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<Vec<(String, Vec<u8>)>, StoreError> {
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    let sql = format!("SELECT id_lookup, epoch, wrapped_key, sealed_mirror FROM {s}.documents");
    cursor_for_each(client, "umbel_arc_docs", &sql, |rows| {
        for row in rows {
            let id_lookup: Vec<u8> = row.get(0);
            let epoch = parse_epoch_i64(row.get(1))?;
            let wrapped_key: Vec<u8> = row.get(2);
            let sealed_mirror: Vec<u8> = row.get(3);
            let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
            let dk = unwrap_data_key(ek, space_id, epoch, "documents", &id_lookup, &wrapped_key)?;
            let (mirror, _): (DocumentMirror, _) =
                open_mirror(&dk, space_id, "documents", AAD_VERSION_V2, &sealed_mirror)?;
            entries.push((mirror.id, id_lookup));
        }
        Ok(())
    })
    .await?;
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(entries)
}

async fn fetch_document_chunk<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    entries: &[(String, Vec<u8>)],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    let lookups: Vec<Vec<u8>> = entries.iter().map(|(_, lk)| lk.clone()).collect();
    let rows = client
        .query(
            &format!(
                "SELECT {DOC_FULL_SELECT} FROM {s}.documents \
                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let (doc, opened) = open_document_full(&row, space_id, keys)?;
        let mut record_obj: Map<String, Value> = serde_json::from_str(&opened.meta.record_json)
            .map_err(|e| StoreError::Corrupt(format!("document record json: {e}")))?;
        let envelope = record_obj
            .remove("envelope")
            .ok_or_else(|| StoreError::Corrupt(format!("document `{}` has no envelope", doc.id)))?;
        record_obj.remove("access");
        record_obj.remove("sensitivity");
        record_obj.remove("flags");

        let mut flags: Vec<String> = serde_json::to_value(&doc.flags)
            .ok()
            .and_then(|v| serde_json::from_value(v).ok())
            .ok_or_else(|| StoreError::Corrupt("document flags did not serialise".to_owned()))?;
        flags.sort();

        out.push(ArchiveItem::Document {
            id: doc.id.clone(),
            rev: doc.rev,
            bytes: base64url_encode(&doc.bytes),
            metadata: Value::Object(record_obj),
            envelope,
            access: opened.mirror.access,
            sensitivity: opened.mirror.sensitivity,
            flags,
            own: opened.meta.own,
            held: opened.meta.held_hash,
        });
    }
    out.sort_by_key(ArchiveItem::sort_key);
    Ok(out)
}

#[derive(Debug, Clone)]
struct RecordIndexEntry {
    sort_key: (String, String, String),
    rec_uid: i64,
}

#[derive(Debug, Clone)]
struct RecordExportIndex {
    entries: Vec<RecordIndexEntry>,
    kinds: HashMap<(String, String), (Value, bool)>,
    snapshot_kind_decls: HashMap<(String, String), (Value, bool)>,
}

async fn index_records<C: GenericClient + Sync>(
    client: &C,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<RecordExportIndex, StoreError> {
    let s = schema.as_str();
    let kinds = fetch_record_kinds(client, schema).await?;
    let mut entries: Vec<RecordIndexEntry> = Vec::new();
    // For legacy schema-v1 records whose `(ns, kind)` is not in `record_kinds`, retain the
    // declaration from the first record in UTF-8 `(ns, kind, id)` order (matching prior behavior).
    let mut legacy_decls: HashMap<(String, String), (String, Value)> = HashMap::new();

    let sql = format!(
        "SELECT r.rec_uid, r.ns, r.kind, r.id_lookup, r.rev, r.epoch, r.wrapped_key, \
                r.sealed_mirror, \
                CASE WHEN EXISTS ( \
                    SELECT 1 FROM {s}.record_kinds rk \
                    WHERE rk.ns OPERATOR(pg_catalog.=) r.ns \
                      AND rk.kind OPERATOR(pg_catalog.=) r.kind \
                      AND rk.decl_json OPERATOR(pg_catalog.<>) '' \
                ) THEN NULL ELSE r.sealed_meta END \
         FROM {s}.records r"
    );
    cursor_for_each(client, "umbel_arc_recs", &sql, |rows| {
        for row in rows {
            let rec_uid: i64 = row.get(0);
            let ns: String = row.get(1);
            let kind: String = row.get(2);
            let id_lookup: Vec<u8> = row.get(3);
            let rev = parse_rev_i64(row.get(4))?;
            let epoch = parse_epoch_i64(row.get(5))?;
            let wrapped_key: Vec<u8> = row.get(6);
            let sealed_mirror: Vec<u8> = row.get(7);
            let legacy_meta: Option<Vec<u8>> = row.get(8);

            let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
            let row_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &id_lookup]);
            let dk = unwrap_data_key(ek, space_id, epoch, "records", &row_pk, &wrapped_key)?;
            let (mirror, _): (RecordMirror, _) =
                open_mirror(&dk, space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;

            if let Some(sealed_meta) = legacy_meta {
                let target = record_target(&mirror.ns, &mirror.kind, &mirror.id);
                let meta_bytes = open_value(
                    &dk,
                    &ValueAad {
                        space_id,
                        table: "records",
                        row_id: &target,
                        rev,
                        column: "sealed_meta",
                    },
                    &sealed_meta,
                    PaddingBucket::Content,
                )?;
                let meta: StoredRecordMeta = serde_json::from_slice(&meta_bytes)
                    .map_err(|e| StoreError::Corrupt(format!("stored record meta json: {e}")))?;
                if let Some(decl_val) = meta.standing.as_ref().and_then(|st| st.get("decl")) {
                    let nk = (mirror.ns.clone(), mirror.kind.clone());
                    let should_replace = match legacy_decls.get(&nk) {
                        None => true,
                        Some((prev_id, _)) => mirror.id < *prev_id,
                    };
                    if should_replace {
                        legacy_decls.insert(nk, (mirror.id.clone(), decl_val.clone()));
                    }
                }
            }

            entries.push(RecordIndexEntry {
                sort_key: (mirror.ns, mirror.kind, mirror.id),
                rec_uid,
            });
        }
        Ok(())
    })
    .await?;

    entries.sort_by(|a, b| a.sort_key.cmp(&b.sort_key));
    let mut snapshot_kind_decls = kinds.clone();
    for (nk, (_, decl_val)) in legacy_decls {
        snapshot_kind_decls.entry(nk).or_insert((decl_val, true));
    }

    Ok(RecordExportIndex {
        entries,
        kinds,
        snapshot_kind_decls,
    })
}

#[allow(clippy::too_many_arguments)]
async fn fetch_record_chunk<C: GenericClient + Sync>(
    client: &C,
    schema: &SchemaName,
    space_id: &str,
    live_epochs: &[u64],
    keys: &EpochKeyMap,
    kinds: &HashMap<(String, String), (Value, bool)>,
    snapshot_kind_decls: &HashMap<(String, String), (Value, bool)>,
    chunk: &[RecordIndexEntry],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if chunk.is_empty() {
        return Ok(Vec::new());
    }
    let s = schema.as_str();
    let rec_uids: Vec<i64> = chunk.iter().map(|e| e.rec_uid).collect();
    let rec_keys: Vec<(String, String, String)> =
        chunk.iter().map(|e| e.sort_key.clone()).collect();

    let rows = client
        .query(
            &format!(
                "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                 WHERE rec_uid OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&rec_uids],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut lane_standings = fetch_lane_standings_for_chunk(
        client,
        schema,
        space_id,
        live_epochs,
        keys,
        kinds,
        &rec_uids,
        &rec_keys,
    )
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let (rec, _mirror, meta, _, _) = open_record_full(&row, space_id, keys)?;
        let sort_key = (rec.ns.clone(), rec.kind.clone(), rec.id.clone());
        let env_val = serde_json::to_value(&rec.envelope)
            .map_err(|e| StoreError::Corrupt(format!("record envelope json: {e}")))?;
        let nk = (rec.ns.clone(), rec.kind.clone());
        let standing = if let Some(st) = lane_standings.remove(&sort_key) {
            Some(st)
        } else if let Some(Value::Object(mut map)) = meta.standing {
            let snap_decl = snapshot_kind_decls.get(&nk).map(|(d, _)| d);
            normalize_legacy_standing_for_export(&rec.body, &mut map, snap_decl);
            Some(Value::Object(map))
        } else if let Some((decl_val, stale)) = snapshot_kind_decls.get(&nk) {
            Some(unindexed_standing_json(decl_val, *stale, Vec::new()))
        } else {
            None
        };
        out.push(ArchiveItem::Record {
            ns: rec.ns,
            record_kind: rec.kind,
            id: rec.id,
            rev: rec.rev,
            body: rec.body,
            envelope: env_val,
            standing,
        });
    }
    out.sort_by_key(ArchiveItem::sort_key);
    Ok(out)
}

async fn fetch_changes_page<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    after_rev: i64,
    limit: i64,
) -> Result<(Vec<ArchiveItem>, Option<i64>), StoreError> {
    let rows = client
        .query(
            &format!(
                "SELECT {CHANGE_FULL_SELECT} FROM {s}.changes \
                 WHERE rev OPERATOR(pg_catalog.>) $1 \
                 ORDER BY rev ASC \
                 LIMIT $2"
            ),
            &[&after_rev, &limit],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut out = Vec::with_capacity(rows.len());
    let mut last_rev = None;
    for row in rows {
        let rev_i64: i64 = row.get(0);
        last_rev = Some(rev_i64);
        let (change, mirror) = open_change_full(&row, space_id, keys)?;
        let access = (!mirror.access.is_empty()).then_some(mirror.access);
        out.push(ArchiveItem::Change {
            rev: change.rev,
            change: mirror.kind,
            target: change.target,
            content_hash: change.content_hash,
            trace_id: change.trace_id,
            at: format_instant(mirror.at),
            access,
            principal: change.principal,
        });
    }
    Ok((out, last_rev))
}

async fn index_graph_origins<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<Vec<(String, Vec<Vec<u8>>)>, StoreError> {
    let mut origins: BTreeMap<String, BTreeSet<Vec<u8>>> = BTreeMap::new();

    let node_sql = format!(
        "SELECT DISTINCT ON (origin_lookup) \
                origin_lookup, node_lookup, epoch, wrapped_key, sealed_mirror \
         FROM {s}.graph_nodes \
         ORDER BY origin_lookup"
    );
    cursor_for_each(client, "umbel_arc_gnodes", &node_sql, |rows| {
        for row in rows {
            let origin_lookup: Vec<u8> = row.get(0);
            let node_lookup: Vec<u8> = row.get(1);
            let epoch = parse_epoch_i64(row.get(2))?;
            let wrapped_key: Vec<u8> = row.get(3);
            let sealed_mirror: Vec<u8> = row.get(4);
            let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
            let pk = composite_row_pk(&[&origin_lookup, &node_lookup]);
            let dk = unwrap_data_key(ek, space_id, epoch, "graph_nodes", &pk, &wrapped_key)?;
            let (mirror, _): (GraphNodeMirror, _) =
                open_mirror(&dk, space_id, "graph_nodes", AAD_VERSION_V2, &sealed_mirror)?;
            origins
                .entry(mirror.origin)
                .or_default()
                .insert(origin_lookup);
        }
        Ok(())
    })
    .await?;

    let edge_sql = format!(
        "SELECT DISTINCT ON (origin_lookup) \
                origin_lookup, from_lookup, to_lookup, kind, epoch, wrapped_key, sealed_mirror \
         FROM {s}.graph_edges \
         ORDER BY origin_lookup"
    );
    cursor_for_each(client, "umbel_arc_gedges", &edge_sql, |rows| {
        for row in rows {
            let origin_lookup: Vec<u8> = row.get(0);
            let from_lookup: Vec<u8> = row.get(1);
            let to_lookup: Vec<u8> = row.get(2);
            let kind: String = row.get(3);
            let epoch = parse_epoch_i64(row.get(4))?;
            let wrapped_key: Vec<u8> = row.get(5);
            let sealed_mirror: Vec<u8> = row.get(6);
            let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
            let pk = composite_row_pk(&[&origin_lookup, &from_lookup, &to_lookup, kind.as_bytes()]);
            let dk = unwrap_data_key(ek, space_id, epoch, "graph_edges", &pk, &wrapped_key)?;
            let (mirror, _): (GraphEdgeMirror, _) =
                open_mirror(&dk, space_id, "graph_edges", AAD_VERSION_V2, &sealed_mirror)?;
            origins
                .entry(mirror.origin)
                .or_default()
                .insert(origin_lookup);
        }
        Ok(())
    })
    .await?;

    Ok(origins
        .into_iter()
        .map(|(origin, lks)| (origin, lks.into_iter().collect()))
        .collect())
}

async fn fetch_graph_chunk<C: GenericClient + Sync>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    graph_rev: Rev,
    origins: &[(String, Vec<Vec<u8>>)],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if origins.is_empty() {
        return Ok(Vec::new());
    }
    let mut by_origin: BTreeMap<String, (Vec<Node>, Vec<Edge>)> = BTreeMap::new();
    let mut lookups: Vec<Vec<u8>> = Vec::new();
    for (origin, lks) in origins {
        by_origin.insert(origin.clone(), (Vec::new(), Vec::new()));
        lookups.extend(lks.iter().cloned());
    }

    let node_rows = client
        .query(
            &format!(
                "SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes \
                 WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in node_rows {
        let opened = open_graph_node_row(&row, space_id, keys)?;
        if let Some((nodes, _)) = by_origin.get_mut(&opened.origin) {
            nodes.push(opened.node);
        }
    }

    let edge_rows = client
        .query(
            &format!(
                "SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges \
                 WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in edge_rows {
        let opened = open_graph_edge_row(&row, space_id, keys)?;
        if let Some((_, edges)) = by_origin.get_mut(&opened.origin) {
            edges.push(opened.edge);
        }
    }

    let mut out = Vec::with_capacity(by_origin.len());
    for (origin, (mut nodes, mut edges)) in by_origin {
        if nodes.is_empty() && edges.is_empty() {
            continue;
        }
        nodes.sort_by(|a, b| a.id.cmp(&b.id));
        edges.sort_by(|a, b| (&a.from, &a.to, &a.kind).cmp(&(&b.from, &b.to, &b.kind)));
        let nodes_val: Vec<Value> = nodes
            .into_iter()
            .map(|n| json!({ "id": n.id, "kind": n.kind, "label": n.label }))
            .collect();
        let edges_val: Vec<Value> = edges
            .into_iter()
            .map(|e| {
                json!({
                    "from": e.from,
                    "to": e.to,
                    "kind": e.kind,
                    "weight": e.weight,
                })
            })
            .collect();
        out.push(ArchiveItem::Graph {
            origin,
            rev: graph_rev,
            contribution: json!({ "nodes": nodes_val, "edges": edges_val }),
        });
    }
    Ok(out)
}

/// Stream every archive item in canonical order on an open snapshot or write transaction directly
/// into [`ArchiveDigestHasher`] and/or [`ContentDigestHasher`] without buffering `Vec<ArchiveItem>`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn stream_digests_on_client<C: GenericClient + Sync>(
    client: &C,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    head: &HeadRow,
    compute_archive: bool,
    compute_content: bool,
) -> Result<(Option<ContentHash>, Option<ContentHash>), StoreError> {
    if !compute_archive && !compute_content {
        return Ok((None, None));
    }
    let s = schema.as_str();
    let mut arch_hasher = compute_archive.then(ArchiveDigestHasher::new);
    let mut cont_hasher = compute_content.then(ContentDigestHasher::new);

    let mut push_item =
        |item: &ArchiveItem, plain: Option<ContentHash>| -> Result<(), StoreError> {
            if let Some(h) = &mut arch_hasher {
                h.push(item)?;
            }
            if let Some(h) = &mut cont_hasher {
                h.push(item, plain)?;
            }
            Ok(())
        };

    // 1. Documents.
    let doc_index = index_documents(client, s, space_id, keys).await?;
    for chunk in doc_index.chunks(ROW_STREAM_CHUNK) {
        let items = fetch_document_chunk(client, s, space_id, keys, chunk).await?;
        for item in &items {
            push_item(item, None)?;
        }
    }
    drop(doc_index);

    // 2. Records.
    let rec_index = index_records(client, schema, space_id, keys).await?;
    for chunk in rec_index.entries.chunks(ROW_STREAM_CHUNK) {
        let items = fetch_record_chunk(
            client,
            schema,
            space_id,
            &head.live_epochs,
            keys,
            &rec_index.kinds,
            &rec_index.snapshot_kind_decls,
            chunk,
        )
        .await?;
        for item in &items {
            push_item(item, None)?;
        }
    }
    drop(rec_index);

    // 3. Changes (keyset-paginated in rev order).
    let mut after_rev = 0i64;
    loop {
        let (items, last_rev) =
            fetch_changes_page(client, s, space_id, keys, after_rev, CHANGE_PAGE_SIZE).await?;
        if items.is_empty() {
            break;
        }
        for item in &items {
            push_item(item, None)?;
        }
        let Some(next) = last_rev else {
            break;
        };
        after_rev = next;
    }

    // 4. Graph contributions.
    let graph_rev = read_graph_rev(client, s).await?;
    let graph_origins = index_graph_origins(client, s, space_id, keys).await?;
    for chunk in graph_origins.chunks(GRAPH_ORIGIN_CHUNK) {
        let items = fetch_graph_chunk(client, s, space_id, keys, graph_rev, chunk).await?;
        for item in &items {
            push_item(item, None)?;
        }
    }
    drop(graph_origins);

    // 5. Memory (when provisioned).
    if head.memory_rev > 0 {
        stream_memory_items_on_client(
            client,
            s,
            space_id,
            keys,
            compute_archive,
            compute_content,
            |item, plain| push_item(&item, plain),
        )
        .await?;
    }

    Ok((
        arch_hasher.map(ArchiveDigestHasher::finish),
        cont_hasher.map(ContentDigestHasher::finish),
    ))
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
        // Section 6.3: hold the shared export lease across the entire sink stream and verify the
        // dedicated lease session is still live before delivering each item so a disconnected
        // session can never keep streaming after `retire()` acquires the exclusive lease.
        let lease = self.lock_not_retired()?;
        let conn = self.conn()?;
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        let deliver_chunk = |items: Vec<ArchiveItem>,
                             sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>|
         -> Result<(), StoreError> {
            for item in items {
                lease.verify_alive()?;
                sink(item)?;
            }
            Ok(())
        };

        // 1. Documents.
        let doc_index = {
            let s = schema.as_str().to_owned();
            let sp = space_id.clone();
            let keys = Arc::clone(&self.keys);
            conn.with_client(move |cm| async move {
                let client = cm.lock().await;
                index_documents(&*client, &s, &sp, &keys).await
            })?
        };
        for chunk in doc_index.chunks(ROW_STREAM_CHUNK) {
            let chunk_owned = chunk.to_vec();
            let s = schema.as_str().to_owned();
            let sp = space_id.clone();
            let keys = Arc::clone(&self.keys);
            let items = conn.with_client(move |cm| async move {
                let client = cm.lock().await;
                fetch_document_chunk(&*client, &s, &sp, &keys, &chunk_owned).await
            })?;
            deliver_chunk(items, sink)?;
        }
        drop(doc_index);

        // 2. Records.
        let rec_index = {
            let sc = schema.clone();
            let sp = space_id.clone();
            let keys = Arc::clone(&self.keys);
            conn.with_client(move |cm| async move {
                let client = cm.lock().await;
                index_records(&*client, &sc, &sp, &keys).await
            })?
        };
        let kinds = Arc::new(rec_index.kinds);
        let snap_decls = Arc::new(rec_index.snapshot_kind_decls);
        for chunk in rec_index.entries.chunks(ROW_STREAM_CHUNK) {
            let chunk_owned = chunk.to_vec();
            let sc = schema.clone();
            let sp = space_id.clone();
            let head = Arc::clone(&self.head);
            let keys = Arc::clone(&self.keys);
            let kinds_c = Arc::clone(&kinds);
            let decls_c = Arc::clone(&snap_decls);
            let items = conn.with_client(move |cm| async move {
                let client = cm.lock().await;
                fetch_record_chunk(
                    &*client,
                    &sc,
                    &sp,
                    &head.live_epochs,
                    &keys,
                    &kinds_c,
                    &decls_c,
                    &chunk_owned,
                )
                .await
            })?;
            deliver_chunk(items, sink)?;
        }
        drop(rec_index.entries);

        // 3. Changes (keyset-paginated in rev order).
        let mut after_rev = 0i64;
        loop {
            let s = schema.as_str().to_owned();
            let sp = space_id.clone();
            let keys = Arc::clone(&self.keys);
            let (items, last_rev) = conn.with_client(move |cm| async move {
                let client = cm.lock().await;
                fetch_changes_page(&*client, &s, &sp, &keys, after_rev, CHANGE_PAGE_SIZE).await
            })?;
            if items.is_empty() {
                break;
            }
            deliver_chunk(items, sink)?;
            let Some(next) = last_rev else {
                break;
            };
            after_rev = next;
        }

        // 4. Graph contributions.
        let (graph_rev, graph_origins) = {
            let s = schema.as_str().to_owned();
            let sp = space_id.clone();
            let keys = Arc::clone(&self.keys);
            conn.with_client(move |cm| async move {
                let client = cm.lock().await;
                let rev = read_graph_rev(&*client, &s).await?;
                let origins = index_graph_origins(&*client, &s, &sp, &keys).await?;
                Ok((rev, origins))
            })?
        };
        for chunk in graph_origins.chunks(GRAPH_ORIGIN_CHUNK) {
            let chunk_owned = chunk.to_vec();
            let s = schema.as_str().to_owned();
            let sp = space_id.clone();
            let keys = Arc::clone(&self.keys);
            let items = conn.with_client(move |cm| async move {
                let client = cm.lock().await;
                fetch_graph_chunk(&*client, &s, &sp, &keys, graph_rev, &chunk_owned).await
            })?;
            deliver_chunk(items, sink)?;
        }
        drop(graph_origins);

        // 5. Memory (when provisioned).
        if self.head.memory_rev > 0 {
            let mem_index = {
                let s = schema.as_str().to_owned();
                let sp = space_id.clone();
                let keys = Arc::clone(&self.keys);
                conn.with_client(move |cm| async move {
                    let client = cm.lock().await;
                    build_memory_export_index(&*client, &s, &sp, &keys).await
                })?
            };

            for (start, end) in target_chunk_bounds(&mem_index.targets) {
                let chunk_owned = mem_index.targets[start..end].to_vec();
                let s = schema.as_str().to_owned();
                let sp = space_id.clone();
                let keys = Arc::clone(&self.keys);
                let items = conn.with_client(move |cm| async move {
                    let client = cm.lock().await;
                    let pairs =
                        fetch_memory_chunk(&*client, &s, &sp, &keys, &chunk_owned, false).await?;
                    Ok(pairs.into_iter().map(|(item, _)| item).collect())
                })?;
                deliver_chunk(items, sink)?;
            }

            for chunk in mem_index.keys.chunks(MEMORY_STREAM_CHUNK) {
                let chunk_owned = chunk.to_vec();
                let s = schema.as_str().to_owned();
                let sp = space_id.clone();
                let keys = Arc::clone(&self.keys);
                let items = conn.with_client(move |cm| async move {
                    let client = cm.lock().await;
                    fetch_memory_key_chunk(&*client, &s, &sp, &keys, &chunk_owned).await
                })?;
                deliver_chunk(items, sink)?;
            }

            let mut mem_after_rev = 0i64;
            loop {
                let s = schema.as_str().to_owned();
                let sp = space_id.clone();
                let keys = Arc::clone(&self.keys);
                let (items, last_rev) = conn.with_client(move |cm| async move {
                    let client = cm.lock().await;
                    fetch_memory_changes_page(
                        &*client,
                        &s,
                        &sp,
                        &keys,
                        mem_after_rev,
                        MEMORY_CHANGE_PAGE_SIZE,
                    )
                    .await
                })?;
                if items.is_empty() {
                    break;
                }
                deliver_chunk(items, sink)?;
                let Some(next) = last_rev else {
                    break;
                };
                mem_after_rev = next;
            }

            for chunk in mem_index.erasures.chunks(MEMORY_STREAM_CHUNK) {
                let chunk_owned = chunk.to_vec();
                let s = schema.as_str().to_owned();
                let sp = space_id.clone();
                let keys = Arc::clone(&self.keys);
                let items = conn.with_client(move |cm| async move {
                    let client = cm.lock().await;
                    fetch_memory_erasures_chunk(&*client, &s, &sp, &keys, &chunk_owned).await
                })?;
                deliver_chunk(items, sink)?;
            }

            for chunk in mem_index.receipts.chunks(MEMORY_STREAM_CHUNK) {
                let chunk_owned = chunk.to_vec();
                let s = schema.as_str().to_owned();
                let sp = space_id.clone();
                let keys = Arc::clone(&self.keys);
                let items = conn.with_client(move |cm| async move {
                    let client = cm.lock().await;
                    fetch_memory_receipts_chunk(&*client, &s, &sp, &keys, &chunk_owned).await
                })?;
                deliver_chunk(items, sink)?;
            }
        }

        lease.verify_alive()?;
        Ok(())
    }

    fn archive_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let lease = self.lock_not_retired()?;
        let conn = self.conn()?;
        let sc = self.ctx.schema.clone();
        let sp = self.ctx.space_id.clone();
        let keys = Arc::clone(&self.keys);
        let head = Arc::clone(&self.head);
        let (arch, _) = conn.with_client(move |cm| async move {
            let client = cm.lock().await;
            stream_digests_on_client(&*client, &sc, &sp, &keys, &head, true, false).await
        })?;
        lease.verify_alive()?;
        arch.ok_or_else(|| StoreError::Corrupt("missing streamed archive digest".to_owned()))
    }

    fn content_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let lease = self.lock_not_retired()?;
        let conn = self.conn()?;
        let sc = self.ctx.schema.clone();
        let sp = self.ctx.space_id.clone();
        let keys = Arc::clone(&self.keys);
        let head = Arc::clone(&self.head);
        let (_, cont) = conn.with_client(move |cm| async move {
            let client = cm.lock().await;
            stream_digests_on_client(&*client, &sc, &sp, &keys, &head, false, true).await
        })?;
        lease.verify_alive()?;
        cont.ok_or_else(|| StoreError::Corrupt("missing streamed content digest".to_owned()))
    }
}
