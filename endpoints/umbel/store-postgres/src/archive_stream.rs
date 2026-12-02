//! Cursor-backed streaming archive export, digest hashing, and bounded sync/async bridge for
//! `umbel-store-postgres` (#3702; phase 6 specification, sections 6.1 and 6.2).
//!
//! Every category is streamed in canonical [`ArchiveItem::sort_key`] order in bounded chunks
//! (`EXPORT_BATCH_SIZE`) without ever materializing a full `Vec<ArchiveItem>` in memory:
//! - Encrypted-id tables (`documents`, `records`, `graph_*`, `memory_records`) first scan only
//!   lightweight key/mirror columns via a PostgreSQL `NO SCROLL` cursor to build a sorted key
//!   index, then fetch full sealed rows in small `ANY($1)` chunks.
//! - Plaintext-ordered tables (`changes`, `memory_changes`) stream directly in one cursor pass
//!   ordered by `rev ASC`.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::{Condvar, Mutex};

use serde_json::{Map, Value, json};
use tokio::sync::Notify;
use tokio_postgres::{GenericClient, Row};
use umbel_store::archive::{
    ArchiveDigestHasher, ArchiveItem, ContentDigestHasher, base64url_encode,
};
use umbel_store::memory::format_instant;
use umbel_store::{ContentHash, Edge, Node, StoreError};

use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, RECORD_FULL_SELECT, StoredRecordMeta, open_change_full,
    open_document_full, open_record_full,
};
use crate::error::map_pg_error;
use crate::graph::{
    GRAPH_EDGE_SELECT, GRAPH_NODE_SELECT, open_graph_edge_row, open_graph_node_row,
};
use crate::lane::archive::{normalize_legacy_standing_for_export, unindexed_standing_json};
use crate::lane::codec::{
    RECORD_DECISION_SELECT, RECORD_EVIDENCE_SELECT, RECORD_LANE_SELECT, RECORD_VECTOR_SELECT,
    open_record_decision_row, open_record_evidence_row, open_record_lane_row,
    open_record_vector_row,
};
use crate::mirrors::{
    DocumentMirror, GraphEdgeMirror, GraphNodeMirror, RecordMirror, composite_row_pk,
};
use crate::rotation::SharedExportLease;
use crate::schema::SchemaName;
use crate::seal::{
    AAD_VERSION_V2, LookupDomain, PaddingBucket, ValueAad, open_mirror, open_value, unwrap_data_key,
};
use crate::space::{EpochKeyMap, all_epoch_lookups, parse_epoch_i64, parse_rev_i64};
use crate::tx::HeadRow;

/// Maximum decoded items held in one streamed batch (export or import).
pub(crate) const EXPORT_BATCH_SIZE: usize = 64;
/// Rows fetched per PostgreSQL `FETCH` round trip during cursor scans.
pub(crate) const CURSOR_FETCH_SIZE: i64 = 256;

/// One streamed item together with its optional memory plaintext hash (populated only when
/// `need_plaintext_hashes` is true).
pub(crate) type StreamedItem = (ArchiveItem, Option<ContentHash>);

struct BridgeState<T> {
    queue: VecDeque<T>,
    closed: bool,
    aborted: bool,
}

/// Bounded queue bridging a synchronous blocking thread (which may be inside an outer Tokio
/// runtime's `spawn_blocking` thread) and an async task running on [`crate::runtime::PgRuntime`],
/// with zero Tokio `blocking_recv` panics and zero Tokio worker blocking.
pub(crate) struct BoundedBridge<T> {
    state: Mutex<BridgeState<T>>,
    cap: usize,
    sync_cv: Condvar,
    async_notify: Notify,
}

impl<T> BoundedBridge<T> {
    pub(crate) fn new(cap: usize) -> Self {
        Self {
            state: Mutex::new(BridgeState {
                queue: VecDeque::with_capacity(cap),
                closed: false,
                aborted: false,
            }),
            cap: cap.max(1),
            sync_cv: Condvar::new(),
            async_notify: Notify::new(),
        }
    }

    pub(crate) fn send_sync(&self, value: T) -> bool {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while st.queue.len() >= self.cap && !st.closed {
            st = self.sync_cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        if st.closed {
            return false;
        }
        st.queue.push_back(value);
        drop(st);
        self.async_notify.notify_one();
        true
    }

    pub(crate) fn recv_sync(&self) -> Option<T> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while st.queue.is_empty() && !st.closed {
            st = self.sync_cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        let item = st.queue.pop_front();
        drop(st);
        if item.is_some() {
            self.async_notify.notify_one();
        }
        item
    }

    pub(crate) async fn send_async(&self, value: T) -> bool {
        let mut pending = Some(value);
        loop {
            let notified = self.async_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if st.closed {
                    return false;
                }
                if st.queue.len() < self.cap {
                    if let Some(v) = pending.take() {
                        st.queue.push_back(v);
                    }
                    drop(st);
                    self.sync_cv.notify_one();
                    return true;
                }
            }
            notified.await;
        }
    }

    pub(crate) async fn recv_async(&self) -> Option<T> {
        loop {
            let notified = self.async_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(v) = st.queue.pop_front() {
                    drop(st);
                    self.sync_cv.notify_one();
                    return Some(v);
                }
                if st.closed {
                    return None;
                }
            }
            notified.await;
        }
    }

    pub(crate) fn close(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.closed = true;
        drop(st);
        self.sync_cv.notify_all();
        self.async_notify.notify_waiters();
    }

    pub(crate) fn abort(&self) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.aborted = true;
        st.closed = true;
        st.queue.clear();
        drop(st);
        self.sync_cv.notify_all();
        self.async_notify.notify_waiters();
    }

    pub(crate) fn is_aborted(&self) -> bool {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).aborted
    }
}

/// Async sink receiving bounded batches of [`StreamedItem`] in exact canonical archive order.
pub(crate) trait BatchSink {
    async fn push_batch(&mut self, batch: Vec<StreamedItem>) -> Result<(), StoreError>;
}

/// Scan `query` via a PostgreSQL `NO SCROLL` cursor in `CURSOR_FETCH_SIZE` chunks without loading
/// the full result set into memory.
pub(crate) async fn cursor_scan<C, F>(
    conn: &C,
    cursor_name: &str,
    query: &str,
    mut on_row: F,
) -> Result<(), StoreError>
where
    C: GenericClient,
    F: FnMut(Row) -> Result<(), StoreError>,
{
    conn.execute(
        &format!("DECLARE {cursor_name} NO SCROLL CURSOR FOR {query}"),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let fetch_sql = format!("FETCH {CURSOR_FETCH_SIZE} FROM {cursor_name}");
    let scan_res: Result<(), StoreError> = async {
        loop {
            let rows = conn
                .query(&fetch_sql, &[])
                .await
                .map_err(|e| map_pg_error(&e))?;
            if rows.is_empty() {
                break;
            }
            for row in rows {
                on_row(row)?;
            }
        }
        Ok(())
    }
    .await;

    let close_res = conn
        .execute(&format!("CLOSE {cursor_name}"), &[])
        .await
        .map_err(|e| map_pg_error(&e));
    scan_res?;
    close_res?;
    Ok(())
}

/// Stream every archive item of the space inside an active transaction (`&Client` holding an open
/// `REPEATABLE READ READ ONLY` transaction, or `&Transaction<'_>` before commit) in exact
/// canonical `ArchiveItem::sort_key()` order without materializing a `Vec<ArchiveItem>`.
pub(crate) async fn stream_archive_in_tx<C, S>(
    conn: &C,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    head: &HeadRow,
    need_plaintext_hashes: bool,
    sink: &mut S,
) -> Result<(), StoreError>
where
    C: GenericClient,
    S: BatchSink,
{
    let s = schema.as_str();
    stream_documents(conn, s, space_id, keys, sink).await?;
    stream_records(conn, s, space_id, keys, head, sink).await?;
    stream_changes(conn, s, space_id, keys, sink).await?;
    stream_graph(conn, s, space_id, keys, sink).await?;
    crate::memory::archive::stream_memory_in_tx(
        conn,
        s,
        space_id,
        keys,
        need_plaintext_hashes,
        sink,
    )
    .await?;
    Ok(())
}

/// Compute `archive_digest` and/or `content_digest` inside an open transaction in one streaming
/// pass without buffering `Vec<ArchiveItem>`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn stream_digests_in_tx<C: GenericClient>(
    conn: &C,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    head: &HeadRow,
    want_archive: bool,
    want_content: bool,
    lease: Option<&SharedExportLease>,
) -> Result<(Option<ContentHash>, Option<ContentHash>), StoreError> {
    struct DigestSink<'a> {
        archive: Option<ArchiveDigestHasher>,
        content: Option<ContentDigestHasher>,
        lease: Option<&'a SharedExportLease>,
    }

    impl BatchSink for DigestSink<'_> {
        async fn push_batch(&mut self, batch: Vec<StreamedItem>) -> Result<(), StoreError> {
            if let Some(lease) = self.lease {
                lease.verify_alive_async().await?;
            }
            for (item, plaintext_hash) in batch {
                if let Some(h) = &mut self.archive {
                    h.push(&item)?;
                }
                if let Some(h) = &mut self.content {
                    h.push(&item, plaintext_hash)?;
                }
            }
            Ok(())
        }
    }

    let mut sink = DigestSink {
        archive: want_archive.then(ArchiveDigestHasher::new),
        content: want_content.then(ContentDigestHasher::new),
        lease,
    };
    stream_archive_in_tx(conn, schema, space_id, keys, head, want_content, &mut sink).await?;
    Ok((
        sink.archive.map(ArchiveDigestHasher::finish),
        sink.content.map(ContentDigestHasher::finish),
    ))
}

async fn stream_documents<C, S>(
    conn: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    sink: &mut S,
) -> Result<(), StoreError>
where
    C: GenericClient,
    S: BatchSink,
{
    let mut doc_keys: Vec<(String, Vec<u8>)> = Vec::new();
    cursor_scan(
        conn,
        "umbel_doc_keys_cur",
        &format!("SELECT id_lookup, epoch, wrapped_key, sealed_mirror FROM {s}.documents"),
        |row| {
            let id_lookup: Vec<u8> = row.get(0);
            let epoch = parse_epoch_i64(row.get(1))?;
            let wrapped_key: Vec<u8> = row.get(2);
            let sealed_mirror: Vec<u8> = row.get(3);
            let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
            let dk = unwrap_data_key(ek, space_id, epoch, "documents", &id_lookup, &wrapped_key)?;
            let (mirror, _): (DocumentMirror, _) =
                open_mirror(&dk, space_id, "documents", AAD_VERSION_V2, &sealed_mirror)?;
            doc_keys.push((mirror.id, id_lookup));
            Ok(())
        },
    )
    .await?;
    doc_keys.sort_by(|a, b| a.0.cmp(&b.0));

    for chunk in doc_keys.chunks(EXPORT_BATCH_SIZE) {
        let lookups: Vec<Vec<u8>> = chunk.iter().map(|(_, l)| l.clone()).collect();
        let rows = conn
            .query(
                &format!(
                    "SELECT {DOC_FULL_SELECT} FROM {s}.documents \
                     WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut batch: Vec<(String, ArchiveItem)> = Vec::with_capacity(rows.len());
        for row in rows {
            let (doc, opened) = open_document_full(&row, space_id, keys)?;
            let mut record_obj: Map<String, Value> = serde_json::from_str(&opened.meta.record_json)
                .map_err(|e| StoreError::Corrupt(format!("document record json: {e}")))?;
            let envelope = record_obj.remove("envelope").ok_or_else(|| {
                StoreError::Corrupt(format!("document `{}` has no envelope", doc.id))
            })?;
            record_obj.remove("access");
            record_obj.remove("sensitivity");
            record_obj.remove("flags");

            let mut flags: Vec<String> = serde_json::to_value(&doc.flags)
                .ok()
                .and_then(|v| serde_json::from_value(v).ok())
                .ok_or_else(|| {
                    StoreError::Corrupt("document flags did not serialise".to_owned())
                })?;
            flags.sort();

            let id = doc.id.clone();
            batch.push((
                id.clone(),
                ArchiveItem::Document {
                    id,
                    rev: doc.rev,
                    bytes: base64url_encode(&doc.bytes),
                    metadata: Value::Object(record_obj),
                    envelope,
                    access: opened.mirror.access,
                    sensitivity: opened.mirror.sensitivity,
                    flags,
                    own: opened.meta.own,
                    held: opened.meta.held_hash,
                },
            ));
        }
        batch.sort_by(|a, b| a.0.cmp(&b.0));
        let out: Vec<StreamedItem> = batch.into_iter().map(|(_, item)| (item, None)).collect();
        if !out.is_empty() {
            sink.push_batch(out).await?;
        }
    }
    Ok(())
}

async fn stream_records<C, S>(
    conn: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    head: &HeadRow,
    sink: &mut S,
) -> Result<(), StoreError>
where
    C: GenericClient,
    S: BatchSink,
{
    let kind_rows = conn
        .query(
            &format!("SELECT ns, kind, decl_json, stale FROM {s}.record_kinds"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut snapshot_kind_decls: HashMap<(String, String), (Value, bool)> = HashMap::new();
    for row in kind_rows {
        let ns: String = row.get(0);
        let kind: String = row.get(1);
        let decl_json: String = row.get(2);
        let stale: bool = row.get(3);
        if decl_json.is_empty() {
            continue;
        }
        let decl_val: Value = serde_json::from_str(&decl_json)
            .map_err(|e| StoreError::Corrupt(format!("record_kinds decl_json: {e}")))?;
        snapshot_kind_decls.insert((ns, kind), (decl_val, stale));
    }

    let mut rec_keys: Vec<((String, String, String), i64)> = Vec::new();
    cursor_scan(
        conn,
        "umbel_rec_keys_cur",
        &format!(
            "SELECT rec_uid, ns, kind, id_lookup, epoch, wrapped_key, sealed_mirror \
             FROM {s}.records"
        ),
        |row| {
            let rec_uid: i64 = row.get(0);
            let ns: String = row.get(1);
            let kind: String = row.get(2);
            let id_lookup: Vec<u8> = row.get(3);
            let epoch = parse_epoch_i64(row.get(4))?;
            let wrapped_key: Vec<u8> = row.get(5);
            let sealed_mirror: Vec<u8> = row.get(6);
            let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
            let row_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &id_lookup]);
            let dk = unwrap_data_key(ek, space_id, epoch, "records", &row_pk, &wrapped_key)?;
            let (mirror, _): (RecordMirror, _) =
                open_mirror(&dk, space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;
            rec_keys.push(((mirror.ns, mirror.kind, mirror.id), rec_uid));
            Ok(())
        },
    )
    .await?;
    rec_keys.sort_by(|a, b| a.0.cmp(&b.0));

    // Pre-discover legacy v1 `sealed_meta.standing.decl` declarations across ALL records of any
    // `(ns, kind)` absent from `record_kinds` before emitting any chunk, so a plain sibling in
    // chunk 1 never misses a declaration appearing on a later sibling in chunk 2+.
    let undeclared_uids: Vec<((String, String), i64)> = rec_keys
        .iter()
        .filter(|((ns, kind, _), _)| !snapshot_kind_decls.contains_key(&(ns.clone(), kind.clone())))
        .map(|((ns, kind, _), uid)| ((ns.clone(), kind.clone()), *uid))
        .collect();
    if !undeclared_uids.is_empty() {
        for chunk in undeclared_uids.chunks(EXPORT_BATCH_SIZE) {
            let pending_uids: Vec<i64> = chunk
                .iter()
                .filter(|(nk, _)| !snapshot_kind_decls.contains_key(nk))
                .map(|(_, uid)| *uid)
                .collect();
            if pending_uids.is_empty() {
                continue;
            }
            let meta_rows = conn
                .query(
                    &format!(
                        "SELECT ns, kind, id_lookup, rev, epoch, wrapped_key, sealed_meta, \
                                sealed_mirror \
                         FROM {s}.records \
                         WHERE rec_uid OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[&pending_uids],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in meta_rows {
                let ns: String = row.get(0);
                let kind: String = row.get(1);
                let nk = (ns.clone(), kind.clone());
                if snapshot_kind_decls.contains_key(&nk) {
                    continue;
                }
                let id_lookup: Vec<u8> = row.get(2);
                let rev = parse_rev_i64(row.get(3))?;
                let epoch = parse_epoch_i64(row.get(4))?;
                let wrapped_key: Vec<u8> = row.get(5);
                let sealed_meta: Vec<u8> = row.get(6);
                let sealed_mirror: Vec<u8> = row.get(7);
                let (ek, _) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
                let row_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &id_lookup]);
                let dk = unwrap_data_key(ek, space_id, epoch, "records", &row_pk, &wrapped_key)?;
                let (mirror, _): (RecordMirror, _) =
                    open_mirror(&dk, space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;
                let target = umbel_store::record_target(&mirror.ns, &mirror.kind, &mirror.id);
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
                if let Some(decl_val) = meta
                    .standing
                    .as_ref()
                    .and_then(|st| st.get("decl"))
                    .cloned()
                {
                    snapshot_kind_decls.insert(nk, (decl_val, true));
                }
            }
        }
    }

    for chunk in rec_keys.chunks(EXPORT_BATCH_SIZE) {
        let uids: Vec<i64> = chunk.iter().map(|(_, uid)| *uid).collect();
        let rows = conn
            .query(
                &format!(
                    "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                     WHERE rec_uid OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&uids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

        let mut decoded = Vec::with_capacity(rows.len());
        let mut decision_lookups: Vec<Vec<u8>> = Vec::new();
        let mut seen_dec_lookups: HashSet<Vec<u8>> = HashSet::new();
        for row in rows {
            let (rec, _mirror, meta, _, _) = open_record_full(&row, space_id, keys)?;
            for lkp in all_epoch_lookups(
                LookupDomain::RecordId,
                rec.id.as_bytes(),
                &head.live_epochs,
                keys,
            )? {
                if seen_dec_lookups.insert(lkp.clone()) {
                    decision_lookups.push(lkp);
                }
            }
            let sort_key = (rec.ns.clone(), rec.kind.clone(), rec.id.clone());
            decoded.push((sort_key, rec, meta));
        }
        decoded.sort_by(|a, b| a.0.cmp(&b.0));

        // Fetch lane/evidence/vectors/decisions ONLY for this 64-record batch.
        let lane_rows = conn
            .query(
                &format!(
                    "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                     WHERE rec_uid OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&uids],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut opened_lanes = Vec::with_capacity(lane_rows.len());
        let mut lane_ids = Vec::with_capacity(lane_rows.len());
        for row in lane_rows {
            let opened = open_record_lane_row(&row, space_id, keys)?;
            lane_ids.push(opened.mirror.lane);
            opened_lanes.push(opened);
        }

        let mut ev_by_lane = HashMap::new();
        let mut vecs_by_lane: HashMap<i64, Vec<Value>> = HashMap::new();
        if !lane_ids.is_empty() {
            let ev_rows = conn
                .query(
                    &format!(
                        "SELECT {RECORD_EVIDENCE_SELECT} FROM {s}.record_evidence \
                         WHERE lane OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[&lane_ids],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in ev_rows {
                let opened = open_record_evidence_row(&row, space_id, keys)?;
                ev_by_lane.insert(opened.mirror.lane, opened.payload);
            }

            let vec_rows = conn
                .query(
                    &format!(
                        "SELECT {RECORD_VECTOR_SELECT} FROM {s}.record_vectors \
                         WHERE lane OPERATOR(pg_catalog.=) ANY($1) \
                         ORDER BY lane ASC, model COLLATE \"C\" ASC"
                    ),
                    &[&lane_ids],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in vec_rows {
                let opened = open_record_vector_row(&row, space_id, keys)?;
                vecs_by_lane
                    .entry(opened.mirror.lane)
                    .or_default()
                    .push(json!({
                        "model": opened.mirror.model,
                        "vector": base64url_encode(&opened.vector_bytes),
                    }));
            }
        }

        let mut decs_by_rec: HashMap<(String, String, String), Vec<Value>> = HashMap::new();
        if !decision_lookups.is_empty() {
            let dec_rows = conn
                .query(
                    &format!(
                        "SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions \
                         WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                         ORDER BY seq ASC"
                    ),
                    &[&decision_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            for row in dec_rows {
                let opened = open_record_decision_row(&row, space_id, keys)?;
                let assurance_val = serde_json::to_value(&opened.payload.assurance)
                    .map_err(|e| StoreError::Corrupt(format!("decision assurance json: {e}")))?;
                decs_by_rec
                    .entry((
                        opened.mirror.ns.clone(),
                        opened.mirror.kind.clone(),
                        opened.mirror.id.clone(),
                    ))
                    .or_default()
                    .push(json!({
                        "seq": opened.mirror.seq,
                        "decision": opened.payload.decision,
                        "wordingHash": opened.payload.wording_hash,
                        "by": opened.payload.by,
                        "at": opened.payload.at,
                        "assurance": assurance_val,
                        "traceId": opened.payload.trace_id,
                    }));
            }
        }

        let mut standings: HashMap<(String, String, String), Value> =
            HashMap::with_capacity(opened_lanes.len() + decs_by_rec.len());
        for opened in opened_lanes {
            let nk = (opened.mirror.ns.clone(), opened.mirror.kind.clone());
            let Some((decl_val, stale)) = snapshot_kind_decls.get(&nk) else {
                continue;
            };
            let evidence = ev_by_lane.remove(&opened.mirror.lane).map(|ev| {
                json!({
                    "doc": ev.doc,
                    "docHash": ev.doc_hash,
                    "units": ev.units,
                    "rule": ev.rule,
                    "speaker": ev.speaker,
                    "verbatim": ev.verbatim,
                })
            });
            let vectors = vecs_by_lane.remove(&opened.mirror.lane).unwrap_or_default();
            let rec_key = (
                opened.mirror.ns.clone(),
                opened.mirror.kind.clone(),
                opened.mirror.id.clone(),
            );
            let decisions = decs_by_rec.remove(&rec_key).unwrap_or_default();
            let flags_val = json!(opened.payload.flags);
            standings.insert(
                rec_key,
                json!({
                    "decl": decl_val,
                    "kindStale": stale,
                    "createdRev": opened.mirror.created_rev,
                    "createdAt": opened.payload.created_at,
                    "flags": flags_val,
                    "affirmedSeq": opened.mirror.affirmed_seq,
                    "evidence": evidence,
                    "vectors": vectors,
                    "decisions": decisions,
                    "laneWordingHash": opened.payload.wording_hash,
                    "laneMatchDigest": opened.mirror.match_digest.as_ref().map(|d| base64url_encode(d)),
                }),
            );
        }
        for (rec_key, decisions) in decs_by_rec {
            if decisions.is_empty() {
                continue;
            }
            let Some((decl_val, stale)) =
                snapshot_kind_decls.get(&(rec_key.0.clone(), rec_key.1.clone()))
            else {
                continue;
            };
            standings.insert(
                rec_key,
                unindexed_standing_json(decl_val, *stale, decisions),
            );
        }

        // Preserve legacy snapshot-level declaration consistency for undeclared stale kinds.
        for (_, rec, meta) in &decoded {
            let nk = (rec.ns.clone(), rec.kind.clone());
            if !snapshot_kind_decls.contains_key(&nk)
                && let Some(decl_val) = meta
                    .standing
                    .as_ref()
                    .and_then(|st| st.get("decl"))
                    .cloned()
            {
                snapshot_kind_decls.insert(nk, (decl_val, true));
            }
        }

        let mut out: Vec<StreamedItem> = Vec::with_capacity(decoded.len());
        for (sort_key, rec, meta) in decoded {
            let env_val = serde_json::to_value(&rec.envelope)
                .map_err(|e| StoreError::Corrupt(format!("record envelope json: {e}")))?;
            let nk = (rec.ns.clone(), rec.kind.clone());
            let standing = if let Some(st) = standings.remove(&sort_key) {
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
            out.push((
                ArchiveItem::Record {
                    ns: rec.ns,
                    record_kind: rec.kind,
                    id: rec.id,
                    rev: rec.rev,
                    body: rec.body,
                    envelope: env_val,
                    standing,
                },
                None,
            ));
        }
        if !out.is_empty() {
            sink.push_batch(out).await?;
        }
    }
    Ok(())
}

async fn stream_changes<C, S>(
    conn: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    sink: &mut S,
) -> Result<(), StoreError>
where
    C: GenericClient,
    S: BatchSink,
{
    conn.execute(
        &format!(
            "DECLARE umbel_ch_cur NO SCROLL CURSOR FOR \
             SELECT {CHANGE_FULL_SELECT} FROM {s}.changes ORDER BY rev ASC"
        ),
        &[],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;

    let fetch_sql = format!("FETCH {EXPORT_BATCH_SIZE} FROM umbel_ch_cur");
    let res: Result<(), StoreError> = async {
        loop {
            let rows = conn
                .query(&fetch_sql, &[])
                .await
                .map_err(|e| map_pg_error(&e))?;
            if rows.is_empty() {
                break;
            }
            let mut batch: Vec<StreamedItem> = Vec::with_capacity(rows.len());
            for row in rows {
                let (change, mirror) = open_change_full(&row, space_id, keys)?;
                let access = (!mirror.access.is_empty()).then_some(mirror.access);
                batch.push((
                    ArchiveItem::Change {
                        rev: change.rev,
                        change: mirror.kind,
                        target: change.target,
                        content_hash: change.content_hash,
                        trace_id: change.trace_id,
                        at: format_instant(mirror.at),
                        access,
                        principal: change.principal,
                    },
                    None,
                ));
            }
            sink.push_batch(batch).await?;
        }
        Ok(())
    }
    .await;

    let close_res = conn
        .execute("CLOSE umbel_ch_cur", &[])
        .await
        .map_err(|e| map_pg_error(&e));
    res?;
    close_res?;
    Ok(())
}

async fn stream_graph<C, S>(
    conn: &C,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    sink: &mut S,
) -> Result<(), StoreError>
where
    C: GenericClient,
    S: BatchSink,
{
    let graph_applied_i64: i64 = conn
        .query_one(
            &format!("SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    let graph_rev = parse_rev_i64(graph_applied_i64)?.max(1);

    let mut by_origin: BTreeMap<String, Vec<Vec<u8>>> = BTreeMap::new();
    cursor_scan(
        conn,
        "umbel_gn_origins_cur",
        &format!(
            "SELECT DISTINCT ON (origin_lookup) \
                    origin_lookup, node_lookup, epoch, wrapped_key, sealed_mirror \
             FROM {s}.graph_nodes ORDER BY origin_lookup"
        ),
        |row| {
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
            let entry = by_origin.entry(mirror.origin).or_default();
            if !entry.contains(&origin_lookup) {
                entry.push(origin_lookup);
            }
            Ok(())
        },
    )
    .await?;

    cursor_scan(
        conn,
        "umbel_ge_origins_cur",
        &format!(
            "SELECT DISTINCT ON (origin_lookup) \
                    origin_lookup, from_lookup, to_lookup, kind, epoch, wrapped_key, sealed_mirror \
             FROM {s}.graph_edges ORDER BY origin_lookup"
        ),
        |row| {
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
            let entry = by_origin.entry(mirror.origin).or_default();
            if !entry.contains(&origin_lookup) {
                entry.push(origin_lookup);
            }
            Ok(())
        },
    )
    .await?;

    // Stream one origin at a time so even large legal graph contributions never accumulate.
    for (origin, lookups) in by_origin {
        let node_rows = conn
            .query(
                &format!(
                    "SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes \
                     WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&lookups],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let edge_rows = conn
            .query(
                &format!(
                    "SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges \
                     WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&lookups],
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
        sink.push_batch(vec![(
            ArchiveItem::Graph {
                origin,
                rev: graph_rev,
                contribution: json!({ "nodes": nodes_val, "edges": edges_val }),
            },
            None,
        )])
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::BoundedBridge;

    #[test]
    fn bounded_bridge_streams_sync_to_async_with_backpressure() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("build runtime");
        let bridge = Arc::new(BoundedBridge::<usize>::new(2));
        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_in_flight = Arc::new(AtomicUsize::new(0));

        let b_cons = Arc::clone(&bridge);
        let in_flight_cons = Arc::clone(&in_flight);
        let handle = rt.spawn(async move {
            let mut got = Vec::new();
            while let Some(v) = b_cons.recv_async().await {
                in_flight_cons.fetch_sub(1, Ordering::SeqCst);
                got.push(v);
            }
            got
        });

        for i in 0..200 {
            let cur = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            max_in_flight.fetch_max(cur, Ordering::SeqCst);
            assert!(bridge.send_sync(i));
        }
        bridge.close();

        let got = rt.block_on(handle).expect("join consumer");
        assert_eq!(got, (0..200).collect::<Vec<_>>());
        assert!(!bridge.is_aborted());
        assert!(
            max_in_flight.load(Ordering::SeqCst) <= 4,
            "bridge should keep bounded backpressure"
        );
    }

    #[test]
    fn bounded_bridge_streams_async_to_sync_inside_spawn_blocking() {
        let outer = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build outer runtime");
        let inner = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("build inner runtime");

        let got = outer.block_on(async move {
            tokio::task::spawn_blocking(move || {
                let bridge = Arc::new(BoundedBridge::<usize>::new(2));
                let b_prod = Arc::clone(&bridge);
                inner.spawn(async move {
                    for i in 0..150 {
                        if !b_prod.send_async(i).await {
                            break;
                        }
                    }
                    b_prod.close();
                });

                let mut out = Vec::new();
                while let Some(v) = bridge.recv_sync() {
                    out.push(v);
                }
                out
            })
            .await
            .expect("spawn_blocking must not panic on Tokio blocking_recv")
        });

        assert_eq!(got, (0..150).collect::<Vec<_>>());
    }

    #[test]
    fn bounded_bridge_abort_drops_queued_items_and_signals_waiters() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build runtime");
        let bridge = Arc::new(BoundedBridge::<usize>::new(2));
        assert!(bridge.send_sync(1));
        assert!(bridge.send_sync(2));

        bridge.abort();
        assert!(bridge.is_aborted());
        assert!(!bridge.send_sync(3));
        assert_eq!(rt.block_on(bridge.recv_async()), None);
        assert_eq!(bridge.recv_sync(), None);
    }
}
