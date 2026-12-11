//! Streaming SQL-cursor snapshot export and single-pass digest computation for
//! `umbel-store-postgres` (phase 6 specification, sections 6.1 and 6.2; D143).
//!
//! Replaces whole-space `Vec<ArchiveItem>` and `HashMap<(String, u32), ContentHash>` buffering
//! with bounded-batch PostgreSQL `NO SCROLL` cursor streaming in canonical `ARCHIVE_FILES` /
//! `ArchiveItem::sort_key` order.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::{Map, Value, json};
use tokio_postgres::GenericClient;
use umbel_store::archive::{
    ArchiveDigestHasher, ArchiveItem, ContentDigestHasher, base64url_encode,
};
use umbel_store::memory::format_instant;
use umbel_store::{ContentHash, Document, Edge, Node, Record, Rev, StoreError};

use crate::connect::PgDedicatedConnection;
use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, DOC_KEY_SELECT, OpenedDocumentHead, RECORD_FULL_SELECT,
    RECORD_KEY_SELECT, RECORD_META_ONLY_SELECT, StoredRecordMeta, open_change_full,
    open_document_full, open_document_key_only, open_record_full, open_record_key_only,
    open_record_standing_decl_only,
};
use crate::error::map_pg_error;
use crate::graph::{
    GRAPH_EDGE_ORIGIN_SELECT, GRAPH_EDGE_SELECT, GRAPH_NODE_ORIGIN_SELECT, GRAPH_NODE_SELECT,
    open_graph_edge_origin_only, open_graph_edge_row, open_graph_node_origin_only,
    open_graph_node_row,
};
use crate::lane::archive::{
    fetch_lane_standings_batch, load_record_kinds, normalize_legacy_standing_for_export,
    unindexed_standing_json,
};
use crate::memory::archive_stream::{
    MEMORY_AUX_BATCH, MEMORY_CURSOR_BATCH, MEMORY_RECORD_BATCH, chunk_memory_entries,
    decode_memory_change_item, fetch_memory_entries_batch, fetch_memory_erasures_batch,
    fetch_memory_keys_batch, fetch_memory_receipts_batch, plan_memory_snapshot,
    stream_memory_snapshot,
};
use crate::memory::codec::CHANGE_SELECT as MEM_CHANGE_SELECT;
use crate::rotation::SharedExportLease;
use crate::schema::SchemaName;
use crate::space::{EpochKeyMap, parse_rev_i64};
use crate::tx::HeadRow;

/// SQL cursor fetch size for lightweight pass-1 scans and single-pass change streams.
pub(crate) const STREAM_CURSOR_BATCH: usize = 64;

/// Bounded payload fetch size for pass-2 document and record batches.
pub(crate) const STREAM_ITEM_BATCH: usize = 32;

/// Monotonic counter generating unique SQL cursor and savepoint identifiers so nested or
/// re-entrant snapshot operations (e.g. calling `archive_digest()` inside `export()`'s sink)
/// never collide with PostgreSQL `42P03 duplicate_cursor`.
static NEXT_SQL_OBJ_ID: AtomicU64 = AtomicU64::new(1);

/// Allocate a unique SQL identifier prefixed with `prefix` (ASCII alphanumeric + underscore only).
pub(crate) fn next_sql_ident(prefix: &str) -> String {
    let seq = NEXT_SQL_OBJ_ID.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}_{seq}")
}

/// Scan a PostgreSQL `NO SCROLL` cursor in bounded batches, guaranteeing `CLOSE` on every path.
pub(crate) async fn scan_cursor<C, F>(
    client: &C,
    cursor_prefix: &str,
    query: &str,
    fetch_count: usize,
    mut on_row: F,
) -> Result<(), StoreError>
where
    C: GenericClient,
    F: FnMut(&tokio_postgres::Row) -> Result<(), StoreError>,
{
    let cursor_name = next_sql_ident(cursor_prefix);
    client
        .execute(
            &format!("DECLARE {cursor_name} NO SCROLL CURSOR FOR {query}"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let fetch_sql = format!("FETCH {fetch_count} FROM {cursor_name}");
    let mut outcome = Ok(());
    loop {
        let rows = match client.query(&fetch_sql, &[]).await {
            Ok(rows) => rows,
            Err(err) => {
                outcome = Err(map_pg_error(&err));
                break;
            }
        };
        if rows.is_empty() {
            break;
        }
        for row in &rows {
            if let Err(err) = on_row(row) {
                outcome = Err(err);
                break;
            }
        }
        if outcome.is_err() {
            break;
        }
    }
    let close_res = client
        .execute(&format!("CLOSE {cursor_name}"), &[])
        .await
        .map_err(|e| map_pg_error(&e));
    outcome?;
    close_res?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Per-category lightweight planners and bounded batch fetchers
// ---------------------------------------------------------------------------

async fn plan_documents<C: GenericClient>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<Vec<(String, Vec<u8>)>, StoreError> {
    let mut doc_keys: Vec<(String, Vec<u8>)> = Vec::new();
    let query = format!("SELECT {DOC_KEY_SELECT} FROM {s}.documents");
    scan_cursor(
        client,
        "umbel_arc_doc_cur",
        &query,
        STREAM_CURSOR_BATCH,
        |row| {
            doc_keys.push(open_document_key_only(row, space_id, keys)?);
            Ok(())
        },
    )
    .await?;
    doc_keys.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(doc_keys)
}

async fn fetch_documents_batch<C: GenericClient>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    batch: &[(String, Vec<u8>)],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if batch.is_empty() {
        return Ok(Vec::new());
    }
    let lookups: Vec<Vec<u8>> = batch.iter().map(|(_, l)| l.clone()).collect();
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

    let mut by_lookup: HashMap<Vec<u8>, ArchiveItem> = HashMap::with_capacity(rows.len());
    for row in rows {
        let (doc, mut opened) = open_document_full(&row, space_id, keys)?;
        let id_lookup = std::mem::take(&mut opened.id_lookup);
        by_lookup.insert(id_lookup, document_item(doc, opened)?);
    }

    let mut out = Vec::with_capacity(batch.len());
    for (id, lookup) in batch {
        let item = by_lookup.remove(lookup).ok_or_else(|| {
            StoreError::Corrupt(format!(
                "planned document `{id}` missing during snapshot batch fetch"
            ))
        })?;
        out.push(item);
    }
    Ok(out)
}

struct RecordPlan {
    entries: Vec<((String, String, String), i64)>,
    declared_kinds: HashMap<(String, String), (Value, bool)>,
    snapshot_kind_decls: HashMap<(String, String), (Value, bool)>,
}

async fn plan_records<C: GenericClient>(
    client: &C,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<RecordPlan, StoreError> {
    let s = schema.as_str();
    let declared_kinds = load_record_kinds(client, schema).await?;

    let mut entries: Vec<((String, String, String), i64)> = Vec::new();
    let query = format!("SELECT {RECORD_KEY_SELECT} FROM {s}.records");
    scan_cursor(
        client,
        "umbel_arc_rec_cur",
        &query,
        STREAM_CURSOR_BATCH,
        |row| {
            entries.push(open_record_key_only(row, space_id, keys)?);
            Ok(())
        },
    )
    .await?;
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    // Legacy v1 fallback: if any record's `(ns, kind)` is absent from `record_kinds`, check its
    // `sealed_meta.standing.decl` in UTF-8 order (without reading `sealed_body`) so every record
    // of that kind sees the same snapshot-level declaration.
    let mut snapshot_kind_decls = declared_kinds.clone();
    let mut undeclared: Vec<((String, String), i64)> = Vec::new();
    for ((ns, kind, _), rec_uid) in &entries {
        let nk = (ns.clone(), kind.clone());
        if !declared_kinds.contains_key(&nk) {
            undeclared.push((nk, *rec_uid));
        }
    }
    for chunk in undeclared.chunks(STREAM_CURSOR_BATCH) {
        let uids: Vec<i64> = chunk
            .iter()
            .filter(|(nk, _)| !snapshot_kind_decls.contains_key(nk))
            .map(|(_, uid)| *uid)
            .collect();
        if uids.is_empty() {
            continue;
        }
        let meta_rows = client
            .query(
                &format!(
                    "SELECT {RECORD_META_ONLY_SELECT}, rec_uid FROM {s}.records \
                     WHERE rec_uid OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&uids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut decl_by_uid: HashMap<i64, Value> = HashMap::new();
        for row in &meta_rows {
            let uid: i64 = row.get(8);
            if let Some(decl_val) = open_record_standing_decl_only(row, space_id, keys)? {
                decl_by_uid.insert(uid, decl_val);
            }
        }
        for (nk, uid) in chunk {
            if !snapshot_kind_decls.contains_key(nk)
                && let Some(decl_val) = decl_by_uid.remove(uid)
            {
                snapshot_kind_decls.insert(nk.clone(), (decl_val, true));
            }
        }
    }

    Ok(RecordPlan {
        entries,
        declared_kinds,
        snapshot_kind_decls,
    })
}

#[allow(clippy::too_many_arguments)]
async fn fetch_records_batch<C: GenericClient>(
    client: &C,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    declared_kinds: &HashMap<(String, String), (Value, bool)>,
    snapshot_kind_decls: &HashMap<(String, String), (Value, bool)>,
    batch: &[((String, String, String), i64)],
) -> Result<Vec<ArchiveItem>, StoreError> {
    if batch.is_empty() {
        return Ok(Vec::new());
    }
    let s = schema.as_str();
    let rec_uids: Vec<i64> = batch.iter().map(|(_, uid)| *uid).collect();
    let rows = client
        .query(
            &format!(
                "SELECT {RECORD_FULL_SELECT}, rec_uid FROM {s}.records \
                 WHERE rec_uid OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&rec_uids],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut lane_standings = fetch_lane_standings_batch(
        client,
        schema,
        space_id,
        keys,
        live_epochs,
        declared_kinds,
        batch,
    )
    .await?;

    let mut by_uid: HashMap<i64, ArchiveItem> = HashMap::with_capacity(rows.len());
    for row in rows {
        let uid: i64 = row.get(13);
        let (rec, _mirror, meta, _, _) = open_record_full(&row, space_id, keys)?;
        let item = record_item(
            rec,
            meta,
            |sort_key| lane_standings.remove(sort_key),
            snapshot_kind_decls,
        )?;
        by_uid.insert(uid, item);
    }

    let mut out = Vec::with_capacity(batch.len());
    for ((ns, kind, id), uid) in batch {
        let item = by_uid.remove(uid).ok_or_else(|| {
            StoreError::Corrupt(format!(
                "planned record `{ns}/{kind}/{id}` (uid {uid}) missing during snapshot batch fetch"
            ))
        })?;
        out.push(item);
    }
    Ok(out)
}

pub(crate) fn decode_change_item(
    row: &tokio_postgres::Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<ArchiveItem, StoreError> {
    let (change, mirror) = open_change_full(row, space_id, keys)?;
    let access = (!mirror.access.is_empty()).then_some(mirror.access);
    Ok(ArchiveItem::Change {
        rev: change.rev,
        change: mirror.kind,
        target: change.target,
        content_hash: change.content_hash,
        trace_id: change.trace_id,
        at: format_instant(mirror.at),
        access,
        principal: change.principal,
    })
}

async fn plan_graph_origins<C: GenericClient>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(Rev, Vec<(String, Vec<Vec<u8>>)>), StoreError> {
    let graph_applied_i64: i64 = client
        .query_one(
            &format!("SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    let graph_rev = parse_rev_i64(graph_applied_i64)?.max(1);

    let mut by_origin: BTreeMap<String, Vec<Vec<u8>>> = BTreeMap::new();
    let node_query = format!(
        "SELECT DISTINCT ON (origin_lookup, epoch) {GRAPH_NODE_ORIGIN_SELECT} \
         FROM {s}.graph_nodes \
         ORDER BY origin_lookup, epoch, node_lookup"
    );
    scan_cursor(
        client,
        "umbel_arc_gn_cur",
        &node_query,
        STREAM_CURSOR_BATCH,
        |row| {
            let (origin, origin_lookup) = open_graph_node_origin_only(row, space_id, keys)?;
            let lookups = by_origin.entry(origin).or_default();
            if !lookups.iter().any(|existing| existing == &origin_lookup) {
                lookups.push(origin_lookup);
            }
            Ok(())
        },
    )
    .await?;

    let edge_query = format!(
        "SELECT DISTINCT ON (origin_lookup, epoch) {GRAPH_EDGE_ORIGIN_SELECT} \
         FROM {s}.graph_edges \
         ORDER BY origin_lookup, epoch, from_lookup, to_lookup, kind"
    );
    scan_cursor(
        client,
        "umbel_arc_ge_cur",
        &edge_query,
        STREAM_CURSOR_BATCH,
        |row| {
            let (origin, origin_lookup) = open_graph_edge_origin_only(row, space_id, keys)?;
            let lookups = by_origin.entry(origin).or_default();
            if !lookups.iter().any(|existing| existing == &origin_lookup) {
                lookups.push(origin_lookup);
            }
            Ok(())
        },
    )
    .await?;

    Ok((graph_rev, by_origin.into_iter().collect()))
}

async fn fetch_graph_origin_item<C: GenericClient>(
    client: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    origin: &str,
    origin_lookups: &[Vec<u8>],
    graph_rev: Rev,
) -> Result<Option<ArchiveItem>, StoreError> {
    let node_rows = client
        .query(
            &format!(
                "SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes \
                 WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&origin_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let edge_rows = client
        .query(
            &format!(
                "SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges \
                 WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&origin_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut nodes: Vec<Node> = Vec::with_capacity(node_rows.len());
    for row in node_rows {
        let opened = open_graph_node_row(&row, space_id, keys)?;
        if opened.origin == origin {
            nodes.push(opened.node);
        }
    }
    let mut edges: Vec<Edge> = Vec::with_capacity(edge_rows.len());
    for row in edge_rows {
        let opened = open_graph_edge_row(&row, space_id, keys)?;
        if opened.origin == origin {
            edges.push(opened.edge);
        }
    }
    if nodes.is_empty() && edges.is_empty() {
        return Ok(None);
    }

    Ok(Some(graph_item(origin.to_owned(), graph_rev, nodes, edges)))
}

// ---------------------------------------------------------------------------
// Archive item builders shared by snapshot export and the move export
// ---------------------------------------------------------------------------

/// The archive item for an opened document row. Snapshot export (here) and the move export
/// (`move_stream.rs`) both build their document items with it.
pub(crate) fn document_item(
    doc: Document,
    opened: OpenedDocumentHead,
) -> Result<ArchiveItem, StoreError> {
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

    Ok(ArchiveItem::Document {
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
    })
}

/// The archive item for an opened record row. Its standing is, in order of preference, the
/// record's lane standing (`lane_standing`), its legacy inline standing normalised against the
/// snapshot's declaration for its kind, or an unindexed standing from that declaration.
pub(crate) fn record_item(
    rec: Record,
    meta: StoredRecordMeta,
    lane_standing: impl FnOnce(&(String, String, String)) -> Option<Value>,
    snapshot_kind_decls: &HashMap<(String, String), (Value, bool)>,
) -> Result<ArchiveItem, StoreError> {
    let sort_key = (rec.ns.clone(), rec.kind.clone(), rec.id.clone());
    let env_val = serde_json::to_value(&rec.envelope)
        .map_err(|e| StoreError::Corrupt(format!("record envelope json: {e}")))?;
    let nk = (rec.ns.clone(), rec.kind.clone());
    let standing = if let Some(st) = lane_standing(&sort_key) {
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
    Ok(ArchiveItem::Record {
        ns: rec.ns,
        record_kind: rec.kind,
        id: rec.id,
        rev: rec.rev,
        body: rec.body,
        envelope: env_val,
        standing,
    })
}

/// The archive item for one graph origin's nodes and edges, sorted canonically.
pub(crate) fn graph_item(
    origin: String,
    rev: Rev,
    mut nodes: Vec<Node>,
    mut edges: Vec<Edge>,
) -> ArchiveItem {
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
    ArchiveItem::Graph {
        origin,
        rev,
        contribution: json!({ "nodes": nodes_val, "edges": edges_val }),
    }
}

// ---------------------------------------------------------------------------
// Unified async streaming & single-pass digest computation
// ---------------------------------------------------------------------------

/// Stream every archive item in `schema` inside an open transaction (`REPEATABLE READ READ ONLY`
/// snapshot client or pre-commit write transaction) in strictly ascending canonical order without
/// buffering `Vec<ArchiveItem>` or `HashMap<(String, u32), ContentHash>`.
pub(crate) async fn stream_snapshot_in_tx<C, F>(
    client: &C,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    head: &HeadRow,
    compute_plaintext_hashes: bool,
    mut on_item: F,
) -> Result<(), StoreError>
where
    C: GenericClient,
    F: FnMut(ArchiveItem, Option<ContentHash>) -> Result<(), StoreError>,
{
    let s = schema.as_str();

    // 1. Documents in UTF-8 byte order by id.
    let doc_plan = plan_documents(client, s, space_id, keys).await?;
    for chunk in doc_plan.chunks(STREAM_ITEM_BATCH) {
        let items = fetch_documents_batch(client, s, space_id, keys, chunk).await?;
        for item in items {
            on_item(item, None)?;
        }
    }
    drop(doc_plan);

    // 2. Records in UTF-8 byte order by (ns, kind, id).
    let rec_plan = plan_records(client, schema, space_id, keys).await?;
    for chunk in rec_plan.entries.chunks(STREAM_ITEM_BATCH) {
        let items = fetch_records_batch(
            client,
            schema,
            space_id,
            keys,
            &head.live_epochs,
            &rec_plan.declared_kinds,
            &rec_plan.snapshot_kind_decls,
            chunk,
        )
        .await?;
        for item in items {
            on_item(item, None)?;
        }
    }
    drop(rec_plan);

    // 3. Changes in revision order (single-pass SQL cursor).
    let ch_query = format!("SELECT {CHANGE_FULL_SELECT} FROM {s}.changes ORDER BY rev ASC");
    scan_cursor(
        client,
        "umbel_arc_ch_cur",
        &ch_query,
        STREAM_CURSOR_BATCH,
        |row| {
            let item = decode_change_item(row, space_id, keys)?;
            on_item(item, None)
        },
    )
    .await?;

    // 4. Graph contributions grouped by origin in UTF-8 byte order (one origin at a time).
    let (graph_rev, origins) = plan_graph_origins(client, s, space_id, keys).await?;
    for (origin, lookups) in &origins {
        if let Some(item) =
            fetch_graph_origin_item(client, s, space_id, keys, origin, lookups, graph_rev).await?
        {
            on_item(item, None)?;
        }
    }
    drop(origins);

    // 5..9. Memory archive categories (when memory_rev > 0).
    if head.memory_rev > 0 {
        stream_memory_snapshot(
            client,
            s,
            space_id,
            keys,
            compute_plaintext_hashes,
            &mut on_item,
        )
        .await?;
    }

    Ok(())
}

/// Compute `archive_digest` and/or `content_digest` directly in a single streaming pass inside an
/// open transaction, without materializing `Vec<ArchiveItem>` or `HashMap<(String, u32), ContentHash>`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn compute_digests_in_tx<C: GenericClient>(
    client: &C,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    head: &HeadRow,
    want_archive: bool,
    want_content: bool,
) -> Result<(Option<ContentHash>, Option<ContentHash>), StoreError> {
    if !want_archive && !want_content {
        return Ok((None, None));
    }
    let mut arch_hasher = want_archive.then(ArchiveDigestHasher::new);
    let mut cont_hasher = want_content.then(ContentDigestHasher::new);

    stream_snapshot_in_tx(
        client,
        schema,
        space_id,
        keys,
        head,
        want_content,
        |item, plain_hash| {
            if let Some(h) = &mut arch_hasher {
                h.push(&item)?;
            }
            if let Some(h) = &mut cont_hasher {
                h.push(&item, plain_hash)?;
            }
            Ok(())
        },
    )
    .await?;

    Ok((
        arch_hasher.map(ArchiveDigestHasher::finish),
        cont_hasher.map(ContentDigestHasher::finish),
    ))
}

// ---------------------------------------------------------------------------
// Synchronous bounded-batch exporter for `PgSpaceSnapshot::export`
// ---------------------------------------------------------------------------

/// Deliver one bounded batch of items to `sink`, checking `lease.verify_alive()` before every item.
fn deliver_batch(
    lease: &SharedExportLease,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    batch: Vec<ArchiveItem>,
) -> Result<(), StoreError> {
    for item in batch {
        lease.verify_alive()?;
        sink(item)?;
    }
    Ok(())
}

/// Stream a single-pass SQL cursor (`changes` or `memory_changes`) in bounded batches across
/// `conn.with_client(...)`, always closing the cursor even if `lease` or `sink` errors mid-stream.
#[allow(clippy::too_many_arguments)]
fn export_cursor_stream<F>(
    conn: &PgDedicatedConnection,
    cursor_prefix: &str,
    query: String,
    fetch_count: usize,
    space_id: &str,
    keys: &Arc<EpochKeyMap>,
    lease: &SharedExportLease,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
    decode: F,
) -> Result<(), StoreError>
where
    F: Fn(&tokio_postgres::Row, &str, &EpochKeyMap) -> Result<ArchiveItem, StoreError>
        + Copy
        + Send
        + 'static,
{
    let cursor_name = next_sql_ident(cursor_prefix);
    let cur_decl = cursor_name.clone();
    conn.with_client(move |client_mutex| async move {
        let client = client_mutex.lock().await;
        client
            .execute(
                &format!("DECLARE {cur_decl} NO SCROLL CURSOR FOR {query}"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        Ok(())
    })?;

    let mut outcome = Ok(());
    loop {
        let cur_fetch = cursor_name.clone();
        let space_c = space_id.to_owned();
        let keys_c = Arc::clone(keys);
        let batch_res = conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            let rows = client
                .query(&format!("FETCH {fetch_count} FROM {cur_fetch}"), &[])
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut items = Vec::with_capacity(rows.len());
            for row in &rows {
                items.push(decode(row, &space_c, &keys_c)?);
            }
            Ok(items)
        });
        let batch = match batch_res {
            Ok(items) => items,
            Err(err) => {
                outcome = Err(err);
                break;
            }
        };
        if batch.is_empty() {
            break;
        }
        if let Err(err) = deliver_batch(lease, sink, batch) {
            outcome = Err(err);
            break;
        }
    }

    let close_res = conn.with_client(move |client_mutex| async move {
        let client = client_mutex.lock().await;
        client
            .execute(&format!("CLOSE {cursor_name}"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        Ok(())
    });
    outcome?;
    close_res?;
    Ok(())
}

/// Stream every item of a pinned `PgSpaceSnapshot` transaction directly to `sink` in bounded
/// batches, checking `lease.verify_alive()` before every item and at the end of the stream.
#[allow(clippy::too_many_arguments)]
pub(crate) fn export_snapshot_streaming(
    conn: &PgDedicatedConnection,
    schema: &SchemaName,
    space_id: &str,
    keys: &Arc<EpochKeyMap>,
    head: &HeadRow,
    lease: &SharedExportLease,
    sink: &mut dyn FnMut(ArchiveItem) -> Result<(), StoreError>,
) -> Result<(), StoreError> {
    let s = schema.as_str().to_owned();

    // 1. Documents.
    let doc_plan = {
        let s_c = s.clone();
        let space_c = space_id.to_owned();
        let keys_c = Arc::clone(keys);
        conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            plan_documents(&*client, &s_c, &space_c, &keys_c).await
        })?
    };
    for chunk in doc_plan.chunks(STREAM_ITEM_BATCH) {
        let s_c = s.clone();
        let space_c = space_id.to_owned();
        let keys_c = Arc::clone(keys);
        let chunk_owned = chunk.to_vec();
        let batch = conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            fetch_documents_batch(&*client, &s_c, &space_c, &keys_c, &chunk_owned).await
        })?;
        deliver_batch(lease, sink, batch)?;
    }
    drop(doc_plan);

    // 2. Records.
    let rec_plan = {
        let schema_c = schema.clone();
        let space_c = space_id.to_owned();
        let keys_c = Arc::clone(keys);
        conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            plan_records(&*client, &schema_c, &space_c, &keys_c).await
        })?
    };
    let declared_kinds = Arc::new(rec_plan.declared_kinds);
    let snapshot_kind_decls = Arc::new(rec_plan.snapshot_kind_decls);
    let live_epochs = Arc::new(head.live_epochs.clone());
    for chunk in rec_plan.entries.chunks(STREAM_ITEM_BATCH) {
        let schema_c = schema.clone();
        let space_c = space_id.to_owned();
        let keys_c = Arc::clone(keys);
        let live_c = Arc::clone(&live_epochs);
        let declared_c = Arc::clone(&declared_kinds);
        let snap_decls_c = Arc::clone(&snapshot_kind_decls);
        let chunk_owned = chunk.to_vec();
        let batch = conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            fetch_records_batch(
                &*client,
                &schema_c,
                &space_c,
                &keys_c,
                &live_c,
                &declared_c,
                &snap_decls_c,
                &chunk_owned,
            )
            .await
        })?;
        deliver_batch(lease, sink, batch)?;
    }
    drop(rec_plan.entries);

    // 3. Changes (single-pass cursor).
    export_cursor_stream(
        conn,
        "umbel_arc_ch_cur",
        format!("SELECT {CHANGE_FULL_SELECT} FROM {s}.changes ORDER BY rev ASC"),
        STREAM_ITEM_BATCH,
        space_id,
        keys,
        lease,
        sink,
        decode_change_item,
    )?;

    // 4. Graph origins (one origin at a time).
    let (graph_rev, origins) = {
        let s_c = s.clone();
        let space_c = space_id.to_owned();
        let keys_c = Arc::clone(keys);
        conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            plan_graph_origins(&*client, &s_c, &space_c, &keys_c).await
        })?
    };
    for (origin, lookups) in origins {
        let s_c = s.clone();
        let space_c = space_id.to_owned();
        let keys_c = Arc::clone(keys);
        let item_opt = conn.with_client(move |client_mutex| async move {
            let client = client_mutex.lock().await;
            fetch_graph_origin_item(
                &*client, &s_c, &space_c, &keys_c, &origin, &lookups, graph_rev,
            )
            .await
        })?;
        if let Some(item) = item_opt {
            lease.verify_alive()?;
            sink(item)?;
        }
    }

    // 5..9. Memory archive categories (when memory_rev > 0).
    if head.memory_rev > 0 {
        let mem_plan = {
            let s_c = s.clone();
            let space_c = space_id.to_owned();
            let keys_c = Arc::clone(keys);
            conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                plan_memory_snapshot(&*client, &s_c, &space_c, &keys_c).await
            })?
        };

        // 5. memory.jsonl (live versions + tombstones).
        for (start, end) in chunk_memory_entries(&mem_plan.memory_entries, MEMORY_RECORD_BATCH) {
            let s_c = s.clone();
            let space_c = space_id.to_owned();
            let keys_c = Arc::clone(keys);
            let chunk_owned = mem_plan.memory_entries[start..end].to_vec();
            let batch = conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                let pairs = fetch_memory_entries_batch(
                    &*client,
                    &s_c,
                    &space_c,
                    &keys_c,
                    &chunk_owned,
                    false,
                )
                .await?;
                Ok(pairs.into_iter().map(|(item, _)| item).collect())
            })?;
            deliver_batch(lease, sink, batch)?;
        }

        // 6. memory-keys.jsonl.
        for chunk in mem_plan.key_entries.chunks(MEMORY_AUX_BATCH) {
            let s_c = s.clone();
            let space_c = space_id.to_owned();
            let keys_c = Arc::clone(keys);
            let chunk_owned = chunk.to_vec();
            let batch = conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                fetch_memory_keys_batch(&*client, &s_c, &space_c, &keys_c, &chunk_owned).await
            })?;
            deliver_batch(lease, sink, batch)?;
        }

        // 7. memory-changes.jsonl (single-pass cursor).
        export_cursor_stream(
            conn,
            "umbel_mem_ch_cur",
            format!("SELECT {MEM_CHANGE_SELECT} FROM {s}.memory_changes ORDER BY rev ASC"),
            MEMORY_CURSOR_BATCH,
            space_id,
            keys,
            lease,
            sink,
            decode_memory_change_item,
        )?;

        // 8. memory.jsonl capture erasures.
        for chunk in mem_plan.erasures.chunks(MEMORY_AUX_BATCH) {
            let s_c = s.clone();
            let space_c = space_id.to_owned();
            let keys_c = Arc::clone(keys);
            let chunk_owned = chunk.to_vec();
            let batch = conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                fetch_memory_erasures_batch(&*client, &s_c, &space_c, &keys_c, &chunk_owned).await
            })?;
            deliver_batch(lease, sink, batch)?;
        }

        // 9. memory.jsonl idempotency receipts.
        for chunk in mem_plan.receipts.chunks(MEMORY_AUX_BATCH) {
            let s_c = s.clone();
            let space_c = space_id.to_owned();
            let keys_c = Arc::clone(keys);
            let chunk_owned = chunk.to_vec();
            let batch = conn.with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                fetch_memory_receipts_batch(&*client, &s_c, &space_c, &keys_c, &chunk_owned).await
            })?;
            deliver_batch(lease, sink, batch)?;
        }
    }

    lease.verify_alive()?;
    Ok(())
}
