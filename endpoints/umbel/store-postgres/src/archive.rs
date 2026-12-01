//! Consistent MVCC space snapshots, space archive v1 `export` and `import`, and section 6.1
//! digests (`archive_digest` and `content_digest`) for `umbel-store-postgres` (phase 6
//! specification, sections 2.2, 3.1, 6.1 and 6.2; D143).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Map, Value, json};
use tokio_postgres::Transaction;
use umbel_store::archive::{
    ArchiveHeads, ArchiveItem, archive_digest, base64url_decode, base64url_encode, content_digest,
};
use umbel_store::lane::RecordDecl;
use umbel_store::memory::format_instant;
use umbel_store::{
    AccessSet, ChangeKind, ContentHash, DocGraph, DocumentWrite, Edge, Envelope, GraphBatch, Node,
    Rev, SpaceSnapshot, StoreError, canonical_json, check_identifier, check_record, record_target,
};

use crate::documents::insert_sealed_change;
use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, RECORD_FULL_SELECT, open_change_full, open_document_full,
    open_record_full, parse_change_kind, seal_change_row, seal_document_row, seal_record_row,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::graph::{
    GRAPH_EDGE_SELECT, GRAPH_NODE_SELECT, insert_sealed_graph_edge, insert_sealed_graph_node,
    open_graph_edge_row, open_graph_node_row, seal_graph_edge_row, seal_graph_node_row,
};
use crate::rotation::SharedExportLease;
use crate::schema::SchemaName;
use crate::seal::canonical_access_tokens;
use crate::space::{
    MAX_EPOCH_RETRIES, PgSpaceContext, parse_rev_i64, parse_rfc3339_ms, rev_to_i64, sorted_epochs,
};
use crate::tx::{
    TxAccess, TxMode, begin_read_tx, begin_space_write_tx, check_readable_head, read_head_raw,
};

/// Consistent read-only snapshot of a PostgreSQL space captured in one `REPEATABLE READ READ ONLY`
/// MVCC transaction without blocking concurrent writers (section 6.2).
pub struct PgSpaceSnapshot {
    ctx: PgSpaceContext,
    heads: ArchiveHeads,
    store_id: String,
    items: Vec<ArchiveItem>,
    memory_plaintext_hashes: HashMap<(String, u32), ContentHash>,
}

impl std::fmt::Debug for PgSpaceSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PgSpaceSnapshot")
            .field("heads", &self.heads)
            .field("store_id", &self.store_id)
            .field("items", &self.items.len())
            .finish()
    }
}

impl PgSpaceSnapshot {
    /// Capture a consistent snapshot of `ctx` in one `REPEATABLE READ READ ONLY` transaction.
    ///
    /// # Errors
    /// [`StoreError::Retired`], [`StoreError::Corrupt`], [`StoreError::EpochMissing`],
    /// [`StoreError::Busy`], [`StoreError::Unavailable`], [`StoreError::Io`].
    pub(crate) fn capture(ctx: &PgSpaceContext) -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        let hint = ctx.read_head_hint()?;
        let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = ctx.pool.inner().clone();
        let schema = ctx.schema.clone();
        let space_id = ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();

            type CaptureOutput = (
                ArchiveHeads,
                String,
                Vec<ArchiveItem>,
                HashMap<(String, u32), ContentHash>,
            );
            let outcome: Result<CaptureOutput, Vec<u64>> =
                ctx.pool.runtime().block_on(async move {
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
                    let graph_applied_i64: i64 = tx
                    .query_one(
                        &format!(
                            "SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                    let graph_applied = parse_rev_i64(graph_applied_i64)?;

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
                            &format!(
                                "SELECT {CHANGE_FULL_SELECT} FROM {s}.changes ORDER BY rev ASC"
                            ),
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
                    let mut captured_lane = crate::lane::archive::capture_lane_standings(
                        &tx, &schema_c, &space_c, keys_ref,
                    )
                    .await?;
                    let mem_captured = if head.memory_rev > 0 {
                        Some(
                            crate::memory::archive::capture_memory_snapshot(
                                &tx, s, &space_c, keys_ref,
                            )
                            .await?,
                        )
                    } else {
                        None
                    };

                    tx.commit().await.map_err(|e| map_pg_error(&e))?;

                    // 1. Documents in UTF-8 byte order by id.
                    let mut doc_items: Vec<(String, ArchiveItem)> =
                        Vec::with_capacity(doc_rows.len());
                    for row in doc_rows {
                        let (doc, opened) = open_document_full(&row, &space_c, keys_ref)?;
                        let mut record_obj: Map<String, Value> =
                            serde_json::from_str(&opened.meta.record_json).map_err(|e| {
                                StoreError::Corrupt(format!("document record json: {e}"))
                            })?;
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
                        doc_items.push((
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
                    doc_items.sort_by(|a, b| a.0.cmp(&b.0));

                    // 2. Records in UTF-8 byte order by (ns, kind, id).
                    let mut decoded_recs = Vec::with_capacity(rec_rows.len());
                    for row in rec_rows {
                        let (rec, _mirror, meta, _, _) =
                            open_record_full(&row, &space_c, keys_ref)?;
                        let sort_key = (rec.ns.clone(), rec.kind.clone(), rec.id.clone());
                        decoded_recs.push((sort_key, rec, meta));
                    }
                    decoded_recs.sort_by(|a, b| a.0.cmp(&b.0));

                    // Build one snapshot-level `(decl, stale)` per `(ns, kind)` so a mid-rebuild
                    // snapshot (where chunk 1 has the new declaration in `record_kinds` and
                    // pending legacy records still carry the old declaration in `sealed_meta`)
                    // never emits two conflicting declarations for the same kind, AND a plain
                    // sibling record in a pre-rebuild v1 space (without its own `meta.standing`)
                    // exports `"unindexed": true` under the same stale declaration so immediate
                    // restore keeps an identical `archive_digest`.
                    let mut snapshot_kind_decls: HashMap<(String, String), (Value, bool)> =
                        captured_lane.kinds.clone();
                    for (_, rec, meta) in &decoded_recs {
                        let nk = (rec.ns.clone(), rec.kind.clone());
                        if !snapshot_kind_decls.contains_key(&nk)
                            && let Some(decl_val) =
                                meta.standing.as_ref().and_then(|s| s.get("decl")).cloned()
                        {
                            snapshot_kind_decls.insert(nk, (decl_val, true));
                        }
                    }

                    let mut rec_items: Vec<((String, String, String), ArchiveItem)> =
                        Vec::with_capacity(decoded_recs.len());
                    for (sort_key, rec, meta) in decoded_recs {
                        let env_val = serde_json::to_value(&rec.envelope).map_err(|e| {
                            StoreError::Corrupt(format!("record envelope json: {e}"))
                        })?;
                        let nk = (rec.ns.clone(), rec.kind.clone());
                        let standing = if let Some(st) = captured_lane.standings.remove(&sort_key) {
                            Some(st)
                        } else if let Some(Value::Object(mut map)) = meta.standing {
                            // Normalize legacy v1 standing so every stale record exports explicit
                            // `kindStale: true`, `laneWordingHash`, `laneMatchDigest`, and the
                            // snapshot's single declaration for the kind (while honoring original
                            // bindings and clearing unproven evidence/vectors fail-closed).
                            let snap_decl = snapshot_kind_decls.get(&nk).map(|(d, _)| d);
                            crate::lane::archive::normalize_legacy_standing_for_export(
                                &rec.body, &mut map, snap_decl,
                            );
                            Some(Value::Object(map))
                        } else if let Some((decl_val, stale)) = snapshot_kind_decls.get(&nk) {
                            // Preserve declaration and ready/stale state for unindexed records
                            // of a declared (or legacy-v1) kind even when decision history is
                            // empty or the sibling carried no `meta.standing`.
                            Some(crate::lane::archive::unindexed_standing_json(
                                decl_val,
                                *stale,
                                Vec::new(),
                            ))
                        } else {
                            None
                        };
                        rec_items.push((
                            sort_key,
                            ArchiveItem::Record {
                                ns: rec.ns,
                                record_kind: rec.kind,
                                id: rec.id,
                                rev: rec.rev,
                                body: rec.body,
                                envelope: env_val,
                                standing,
                            },
                        ));
                    }

                    // 3. Changes in revision order. Normalize `at` to exact UTC milliseconds
                    //    (YYYY-MM-DDTHH:MM:SS.mmmZ) so any accepted RFC 3339 timestamp round-trips
                    //    through archive v1 validation.
                    let mut change_items = Vec::with_capacity(ch_rows.len());
                    for row in ch_rows {
                        let (change, mirror) = open_change_full(&row, &space_c, keys_ref)?;
                        let access = (!mirror.access.is_empty()).then_some(mirror.access);
                        change_items.push(ArchiveItem::Change {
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

                    // 4. Graph contributions grouped by origin in UTF-8 byte order.
                    let mut by_origin: BTreeMap<String, (Vec<Node>, Vec<Edge>)> = BTreeMap::new();
                    for row in node_rows {
                        let opened = open_graph_node_row(&row, &space_c, keys_ref)?;
                        by_origin
                            .entry(opened.origin)
                            .or_default()
                            .0
                            .push(opened.node);
                    }
                    for row in edge_rows {
                        let opened = open_graph_edge_row(&row, &space_c, keys_ref)?;
                        by_origin
                            .entry(opened.origin)
                            .or_default()
                            .1
                            .push(opened.edge);
                    }
                    let graph_rev = graph_applied.max(1);
                    let mut graph_items = Vec::with_capacity(by_origin.len());
                    for (origin, (mut nodes, mut edges)) in by_origin {
                        nodes.sort_by(|a, b| a.id.cmp(&b.id));
                        edges.sort_by(|a, b| {
                            (&a.from, &a.to, &a.kind).cmp(&(&b.from, &b.to, &b.kind))
                        });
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
                        graph_items.push(ArchiveItem::Graph {
                            origin,
                            rev: graph_rev,
                            contribution: json!({ "nodes": nodes_val, "edges": edges_val }),
                        });
                    }

                    let (mem_items, mem_hashes) = match mem_captured {
                        Some(c) => (c.items, c.plaintext_hashes),
                        None => (Vec::new(), HashMap::new()),
                    };

                    let mut items = Vec::with_capacity(
                        doc_items.len()
                            + rec_items.len()
                            + change_items.len()
                            + graph_items.len()
                            + mem_items.len(),
                    );
                    items.extend(doc_items.into_iter().map(|(_, i)| i));
                    items.extend(rec_items.into_iter().map(|(_, i)| i));
                    items.extend(change_items);
                    items.extend(graph_items);
                    items.extend(mem_items);

                    let heads = ArchiveHeads {
                        documents: head.doc_rev,
                        memory: head.memory_rev,
                    };
                    Ok(Ok((heads, head.store_id, items, mem_hashes)))
                })?;

            match outcome {
                Ok((heads, store_id, items, memory_plaintext_hashes)) => {
                    return Ok(Self {
                        ctx: ctx.clone(),
                        heads,
                        store_id,
                        items,
                        memory_plaintext_hashes,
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
}

impl PgSpaceSnapshot {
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
        for item in &self.items {
            lease.verify_alive()?;
            sink(item.clone())?;
        }
        lease.verify_alive()?;
        Ok(())
    }

    fn archive_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let lease = self.lock_not_retired()?;
        let digest = archive_digest(&self.items)?;
        lease.verify_alive()?;
        Ok(digest)
    }

    fn content_digest(&self) -> Result<ContentHash, StoreError> {
        umbel_store::blocking::check()?;
        let lease = self.lock_not_retired()?;
        let digest = content_digest(&self.items, |id, version| {
            Ok(self
                .memory_plaintext_hashes
                .get(&(id.to_owned(), version))
                .cloned())
        })?;
        lease.verify_alive()?;
        Ok(digest)
    }
}

struct PreparedDocument {
    doc: DocumentWrite,
    rev: Rev,
    held_hash: Option<String>,
    own: Option<Value>,
}

struct PreparedRecord {
    ns: String,
    kind: String,
    id: String,
    rev: Rev,
    hash: ContentHash,
    body: Value,
    envelope: Envelope,
    standing: Option<(RecordDecl, Value)>,
}

struct PreparedChange {
    rev: Rev,
    kind: String,
    target: String,
    content_hash: Option<String>,
    trace_id: Option<String>,
    principal: Option<String>,
    at: String,
    access: Vec<String>,
}

/// Validate and atomically import `items` into an empty PostgreSQL space in one transaction
/// (`head FOR UPDATE`, section 3.1 and 6.2). Any validation error, stream error, or non-empty
/// target writes nothing.
pub(crate) fn import_items(
    ctx: &PgSpaceContext,
    items: &mut dyn Iterator<Item = Result<ArchiveItem, StoreError>>,
) -> Result<(), StoreError> {
    umbel_store::blocking::check()?;

    // 1. Drain and validate every item up front before touching PostgreSQL.
    let mut all = Vec::new();
    for item in items {
        let item = item?;
        item.validate()?;
        all.push(item);
    }

    let mut seen = HashSet::with_capacity(all.len());
    for item in &all {
        if !seen.insert(item.sort_key()) {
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
    }

    let mut prepared_docs = Vec::new();
    let mut prepared_records = Vec::new();
    let mut prepared_changes = Vec::new();
    let mut prepared_graphs: Vec<(String, DocGraph)> = Vec::new();
    let mut mem_items = Vec::new();
    let mut mem_keys = Vec::new();
    let mut mem_changes = Vec::new();
    let mut mem_erasures = Vec::new();
    let mut mem_receipts = Vec::new();
    let mut doc_access: HashMap<String, Vec<String>> = HashMap::new();
    let mut seen_kind_decls: HashMap<(String, String), ContentHash> = HashMap::new();
    let mut max_change_rev: Rev = 0;
    let mut max_graph_rev: Rev = 0;

    for item in all {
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
                let mut obj = metadata
                    .as_object()
                    .cloned()
                    .ok_or_else(|| StoreError::invalid("document metadata must be an object"))?;
                obj.insert("id".to_owned(), Value::String(id));
                obj.insert("envelope".to_owned(), envelope);
                obj.insert("access".to_owned(), json!(access));
                obj.insert("sensitivity".to_owned(), Value::String(sensitivity));
                obj.insert("flags".to_owned(), json!(flags));
                let meta_json = serde_json::to_string(&Value::Object(obj))
                    .map_err(|e| StoreError::invalid(format!("document metadata json: {e}")))?;
                let doc = DocumentWrite::from_metadata_json(&meta_json, raw_bytes)?;
                doc.check(&ctx.space_id)?;
                doc_access.insert(doc.id.clone(), canonical_access_tokens(doc.access.tokens()));
                prepared_docs.push(PreparedDocument {
                    doc,
                    rev,
                    held_hash: held,
                    own,
                });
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
                check_record(&ns, &record_kind, &id, &body, &env, &ctx.space_id)?;
                let hash = ContentHash::of(canonical_json(&body).as_bytes());
                prepared_records.push(PreparedRecord {
                    ns,
                    kind: record_kind,
                    id,
                    rev,
                    hash,
                    body,
                    envelope: env,
                    standing: parsed_standing,
                });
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
                    StoreError::invalid("a change archive item must carry its access tokens")
                })?;
                let _ = AccessSet::new(access.iter().map(String::as_str))?;
                max_change_rev = max_change_rev.max(rev);
                prepared_changes.push(PreparedChange {
                    rev,
                    kind: change,
                    target,
                    content_hash,
                    trace_id,
                    principal,
                    at,
                    access,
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
                max_graph_rev = max_graph_rev.max(rev);
                prepared_graphs.push((origin, graph));
            }
            ArchiveItem::Memory { .. } => mem_items.push(item),
            ArchiveItem::MemoryKey { .. } => mem_keys.push(item),
            ArchiveItem::MemoryChange { .. } => mem_changes.push(item),
            ArchiveItem::MemoryErasure { .. } => mem_erasures.push(item),
            ArchiveItem::MemoryReceipt { .. } => mem_receipts.push(item),
        }
    }
    let validated_memory = crate::memory::archive::validate_memory_archive(
        mem_items,
        mem_keys,
        mem_changes,
        mem_erasures,
        mem_receipts,
    )?;

    // Validate change-log density (1..=max_change_rev), two-way agreement (revision, hash, and
    // canonical access set) between the change log and current documents/records, delete-change
    // access agreement with the removed version, and graph revision bounds so import can never
    // commit a space that `check()` would reject.
    prepared_changes.sort_by_key(|c| c.rev);
    let mut expected_docs: HashMap<String, (Rev, Option<String>, Vec<String>)> = HashMap::new();
    let mut expected_records: HashMap<String, (Rev, Option<String>, Vec<String>)> = HashMap::new();
    for (idx, ch) in prepared_changes.iter().enumerate() {
        let expected_rev = u64::try_from(idx + 1).unwrap_or(u64::MAX);
        if ch.rev != expected_rev {
            return Err(StoreError::invalid(format!(
                "archive change log is not dense: expected rev {expected_rev}, found {}",
                ch.rev
            )));
        }
        let ch_access = canonical_access_tokens(&ch.access);
        match parse_change_kind(&ch.kind)? {
            ChangeKind::Put => {
                expected_docs.insert(
                    ch.target.clone(),
                    (ch.rev, ch.content_hash.clone(), ch_access),
                );
            }
            ChangeKind::Delete => {
                let Some((_, prev_hash, prev_access)) = expected_docs.remove(&ch.target) else {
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
                expected_records.insert(
                    ch.target.clone(),
                    (ch.rev, ch.content_hash.clone(), ch_access),
                );
            }
            ChangeKind::Standing => {}
        }
    }

    let mut seen_doc_ids = HashSet::with_capacity(prepared_docs.len());
    for doc in &prepared_docs {
        seen_doc_ids.insert(doc.doc.id.as_str());
        let doc_access = canonical_access_tokens(doc.doc.access.tokens());
        match expected_docs.get(&doc.doc.id) {
            Some((exp_rev, Some(exp_hash), exp_access))
                if *exp_rev == doc.rev
                    && exp_hash == doc.doc.content_hash.as_str()
                    && *exp_access == doc_access => {}
            _ => {
                return Err(StoreError::invalid(format!(
                    "archived document `{}` (rev {}) disagrees with the change log",
                    doc.doc.id, doc.rev
                )));
            }
        }
    }
    for exp_id in expected_docs.keys() {
        if !seen_doc_ids.contains(exp_id.as_str()) {
            return Err(StoreError::invalid(format!(
                "archive change log expects live document `{exp_id}`, which is missing"
            )));
        }
    }

    let mut seen_rec_targets = HashSet::with_capacity(prepared_records.len());
    for rec in &prepared_records {
        let target = record_target(&rec.ns, &rec.kind, &rec.id);
        let rec_access = canonical_access_tokens(&rec.envelope.access);
        match expected_records.get(&target) {
            Some((exp_rev, Some(exp_hash), exp_access))
                if *exp_rev == rec.rev
                    && exp_hash == rec.hash.as_str()
                    && *exp_access == rec_access => {}
            _ => {
                return Err(StoreError::invalid(format!(
                    "archived record `{target}` (rev {}) disagrees with the change log",
                    rec.rev
                )));
            }
        }
        seen_rec_targets.insert(target);
    }
    for exp_target in expected_records.keys() {
        if !seen_rec_targets.contains(exp_target) {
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

    // Validate all graph contributions using GraphBatch's canonical checks.
    if !prepared_graphs.is_empty() {
        let batch = GraphBatch {
            entries: prepared_graphs
                .iter()
                .map(|(origin, graph)| (origin.clone(), Some(graph.clone())))
                .collect(),
        };
        batch.check()?;
    }

    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    // Preload any epochs referenced by `ArchiveMemoryKey::Wrapped` so same-space restores unwrap
    // record keys directly without pending mirrors. Only `EpochMissing` (destroyed/absent epoch)
    // is tolerated as unreadable per section 6.2; HSM/keyring transport errors fail the import.
    for key_desc in validated_memory.keys.values() {
        if let umbel_store::archive::ArchiveMemoryKey::Wrapped { epoch, .. } = key_desc
            && !keys.contains_key(epoch)
        {
            match ctx.ensure_epochs_loaded(&mut keys, &[*epoch]) {
                Ok(()) | Err(StoreError::EpochMissing { .. }) => {}
                Err(err) => return Err(err),
            }
        }
    }

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    let prepared_docs = std::sync::Arc::new(prepared_docs);
    let prepared_records = std::sync::Arc::new(prepared_records);
    let prepared_changes = std::sync::Arc::new(prepared_changes);
    let prepared_graphs = std::sync::Arc::new(prepared_graphs);
    let validated_memory = std::sync::Arc::new(validated_memory);
    let doc_access = std::sync::Arc::new(doc_access);

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = keys.clone();
        let docs_c = std::sync::Arc::clone(&prepared_docs);
        let recs_c = std::sync::Arc::clone(&prepared_records);
        let changes_c = std::sync::Arc::clone(&prepared_changes);
        let graphs_c = std::sync::Arc::clone(&prepared_graphs);
        let memory_c = std::sync::Arc::clone(&validated_memory);
        let doc_access_c = std::sync::Arc::clone(&doc_access);

        let outcome: Result<(), Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let (tx, head) = begin_space_write_tx(&mut client, &schema_c, TxMode::Admin).await?;
            if !keys_c.contains_key(&head.current_epoch) {
                return Ok(Err(vec![head.current_epoch]));
            }
            let keys_ref = &keys_c;
            let docs_ref = docs_c.as_slice();
            let recs_ref = recs_c.as_slice();
            let changes_ref = changes_c.as_slice();
            let graphs_ref = graphs_c.as_slice();
            let doc_access_ref = &*doc_access_c;

            if !is_space_tx_empty(&tx, &schema_c, &head).await? {
                return Err(StoreError::Conflict {
                    current: Some("target space is not empty".to_owned()),
                });
            }

            let (ek, lk) = keys_ref
                .get(&head.current_epoch)
                .ok_or(StoreError::EpochMissing {
                    epoch: head.current_epoch,
                })?;
            let s = schema_c.as_str();

            for item in docs_ref {
                let sealed = seal_document_row(
                    &space_c,
                    head.current_epoch,
                    ek,
                    lk,
                    &item.doc,
                    item.rev,
                    item.held_hash.clone(),
                    item.own.clone(),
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
                    crate::lane::codec::StoredDocOwn::from_opt_value(item.own.as_ref())?;
                let held = item.held_hash.as_deref() == Some(item.doc.content_hash.as_str());
                crate::lane::codec::upsert_doc_standing(
                    &tx,
                    &schema_c,
                    &space_c,
                    head.current_epoch,
                    ek,
                    lk,
                    &head.live_epochs,
                    keys_ref,
                    &crate::lane::codec::StoredDocStanding {
                        doc_id: item.doc.id.clone(),
                        rev: item.rev,
                        collection: item.doc.collection.clone(),
                        content_hash: item.doc.content_hash.as_str().to_owned(),
                        held,
                        own: standing_own,
                    },
                )
                .await?;
            }

            let mut kinds_with_missing_standing: HashSet<(&str, &str)> = HashSet::new();
            for item in recs_ref {
                let sealed = seal_record_row(
                    &space_c,
                    head.current_epoch,
                    ek,
                    lk,
                    &item.ns,
                    &item.kind,
                    &item.id,
                    item.rev,
                    &item.hash,
                    &item.body,
                    &item.envelope,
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

                if let Some((decl, standing_val)) = &item.standing {
                    let access_plain = canonical_access_tokens(&item.envelope.access);
                    crate::lane::archive::import_standing(
                        &tx,
                        &schema_c,
                        &space_c,
                        head.current_epoch,
                        ek,
                        lk,
                        rec_uid,
                        &item.ns,
                        &item.id,
                        item.rev,
                        &item.body,
                        &item.envelope.observed_at,
                        &access_plain,
                        item.envelope.principal.as_deref(),
                        decl,
                        standing_val,
                    )
                    .await?;
                } else {
                    kinds_with_missing_standing.insert((item.ns.as_str(), item.kind.as_str()));
                }
            }
            for (ns, kind) in kinds_with_missing_standing {
                crate::lane::mark_kind_stale_on_undeclared_put(&tx, &schema_c, ns, kind).await?;
            }

            for item in changes_ref {
                let sealed = seal_change_row(
                    &space_c,
                    head.current_epoch,
                    ek,
                    lk,
                    item.rev,
                    &item.kind,
                    &item.target,
                    item.content_hash.clone(),
                    item.trace_id.clone(),
                    item.principal.clone(),
                    &item.at,
                    &item.access,
                )?;
                insert_sealed_change(&tx, &schema_c, &sealed).await?;
            }

            let empty_access: Vec<String> = Vec::new();
            for (origin, graph) in graphs_ref {
                let access = doc_access_ref.get(origin).unwrap_or(&empty_access);
                for node in &graph.nodes {
                    let sealed = seal_graph_node_row(
                        &space_c,
                        head.current_epoch,
                        ek,
                        lk,
                        origin,
                        node,
                        access,
                    )?;
                    insert_sealed_graph_node(&tx, &schema_c, &sealed).await?;
                }
                for edge in &graph.edges {
                    let sealed = seal_graph_edge_row(
                        &space_c,
                        head.current_epoch,
                        ek,
                        lk,
                        origin,
                        edge,
                        access,
                    )?;
                    insert_sealed_graph_edge(&tx, &schema_c, &sealed).await?;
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

            crate::memory::archive::import_memory_items_in_tx(
                &tx, s, &space_c, &head, keys_ref, ek, lk, &memory_c,
            )
            .await?;

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(()))
        })?;

        match outcome {
            Ok(()) => {
                ctx.id_cache.clear();
                return Ok(());
            }
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    Err(StoreError::Busy)
}

async fn is_space_tx_empty(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    head: &crate::tx::HeadRow,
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
