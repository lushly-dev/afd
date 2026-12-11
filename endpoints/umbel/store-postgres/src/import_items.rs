//! The one PostgreSQL importer of archive items, shared by archive restore (`archive.rs`) and
//! the move import (`move_stream_import.rs`).
//!
//! [`ItemImporter`] writes each [`ArchiveItem`] into an open write transaction on an empty space
//! (both callers enforce canonical item order via [`umbel_store::archive::ArchiveOrder`], D253)
//! and verifies the change log via [`ChangeLogCheck`], the graph revision, record-kind standing,
//! and memory. Each caller keeps its own transaction set-up, stream framing and digests.

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};
use tokio_postgres::Transaction;
use umbel_store::archive::{ArchiveItem, ChangeLogCheck, base64url_decode};
use umbel_store::{
    AccessSet, ContentHash, DocGraph, DocumentWrite, Envelope, GraphBatch, Rev, StoreError,
    canonical_json, check_carried_record, check_identifier, record_target,
};

use crate::archive_keys::DestroyedMemoryKey;
use crate::documents::insert_sealed_change;
use crate::documents_codec::{
    parse_change_kind, seal_change_row, seal_document_row, seal_record_row,
};
use crate::error::map_pg_error;
use crate::graph::{
    insert_sealed_graph_edge, insert_sealed_graph_node, seal_graph_edge_row, seal_graph_node_row,
};
use crate::memory::archive_import::StreamingMemoryImporter;
use crate::schema::SchemaName;
use crate::seal::{DataKey, EpochKey, LookupKey, canonical_access_tokens};
use crate::space::{EpochKeyMap, parse_rfc3339_ms, rev_to_i64};
use crate::tx::{HeadRow, read_head_raw};

/// Order in which [`ItemImporter::finish`] runs change-log verification and memory finalization,
/// preserving each caller's error precedence when a stream carries faults in both.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FinishOrder {
    /// Archive restore (`archive.rs`): verify the change log and write heads, then finish memory.
    ChangeLogFirst,
    /// Move import (`move_stream_import.rs`): finish memory, then verify the change log and write
    /// heads.
    MemoryFirst,
}

/// Writes archive items into an empty space inside one write transaction (see the module docs).
pub(crate) struct ItemImporter<'a> {
    schema: &'a SchemaName,
    space_id: &'a str,
    head: &'a HeadRow,
    ek: &'a EpochKey,
    lk: &'a LookupKey,
    seen_docs: HashMap<String, (Rev, String, Vec<String>)>,
    seen_records: HashMap<String, (Rev, String, Vec<String>)>,
    seen_kind_decls: HashMap<(String, String), ContentHash>,
    kinds_with_missing_standing: HashSet<(String, String)>,
    change_log: ChangeLogCheck,
    max_graph_rev: Rev,
    mem: StreamingMemoryImporter<'a>,
}

impl<'a> ItemImporter<'a> {
    /// An importer writing under `head.current_epoch` with its keys `ek` and `lk`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        schema: &'a SchemaName,
        space_id: &'a str,
        head: &'a HeadRow,
        ek: &'a EpochKey,
        lk: &'a LookupKey,
        provided_keys: &'a HashMap<String, DataKey>,
        destroyed_keys: &'a HashMap<String, DestroyedMemoryKey>,
        source_archive_digest: Option<&'a str>,
        allow_pending: bool,
    ) -> Self {
        Self {
            schema,
            space_id,
            head,
            ek,
            lk,
            seen_docs: HashMap::new(),
            seen_records: HashMap::new(),
            seen_kind_decls: HashMap::new(),
            kinds_with_missing_standing: HashSet::new(),
            change_log: ChangeLogCheck::new(),
            max_graph_rev: 0,
            mem: StreamingMemoryImporter::new(
                schema.as_str(),
                space_id,
                head,
                provided_keys,
                destroyed_keys,
                source_archive_digest,
                allow_pending,
            ),
        }
    }

    /// Validate and write one item (callers enforce [`umbel_store::archive::ArchiveOrder`]).
    pub(crate) async fn push(
        &mut self,
        tx: &Transaction<'_>,
        keys: &EpochKeyMap,
        item: ArchiveItem,
    ) -> Result<(), StoreError> {
        let s = self.schema.as_str();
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
                doc.check_carried(self.space_id)?;

                let canonical_acc = canonical_access_tokens(doc.access.tokens());
                let sealed = seal_document_row(
                    self.space_id,
                    self.head.current_epoch,
                    self.ek,
                    self.lk,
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

                let standing_own = crate::lane::codec::StoredDocOwn::from_opt_value(own.as_ref())?;
                let is_held = held.as_deref() == Some(doc.content_hash.as_str());
                crate::lane::codec::upsert_doc_standing(
                    tx,
                    self.schema,
                    self.space_id,
                    self.head.current_epoch,
                    self.ek,
                    self.lk,
                    &self.head.live_epochs,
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

                self.seen_docs.insert(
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
                        if let Some(prev_hash) = self.seen_kind_decls.get(&nk) {
                            if *prev_hash != decl_hash {
                                return Err(StoreError::invalid(format!(
                                    "archive contains conflicting declarations for record kind `{ns}/{record_kind}`"
                                )));
                            }
                        } else {
                            self.seen_kind_decls.insert(nk, decl_hash);
                        }
                        Some((decl, standing_val))
                    }
                    None => None,
                };
                let env: Envelope = serde_json::from_value(envelope)
                    .map_err(|e| StoreError::invalid(format!("record envelope: {e}")))?;
                check_carried_record(&ns, &record_kind, &id, &body, &env, self.space_id)?;
                let hash = ContentHash::of(canonical_json(&body).as_bytes());
                let sealed = seal_record_row(
                    self.space_id,
                    self.head.current_epoch,
                    self.ek,
                    self.lk,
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
                        tx,
                        self.schema,
                        self.space_id,
                        self.head.current_epoch,
                        self.ek,
                        self.lk,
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
                    self.kinds_with_missing_standing
                        .insert((ns.clone(), record_kind.clone()));
                }

                let target = record_target(&ns, &record_kind, &id);
                self.seen_records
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
                    StoreError::invalid("a change archive item must carry its access tokens")
                })?;
                let _ = AccessSet::new(access.iter().map(String::as_str))?;
                self.change_log
                    .push(rev, kind, target.clone(), content_hash.clone(), &access)?;
                let sealed = seal_change_row(
                    self.space_id,
                    self.head.current_epoch,
                    self.ek,
                    self.lk,
                    rev,
                    &change,
                    &target,
                    content_hash,
                    trace_id,
                    principal,
                    &at,
                    &access,
                )?;
                insert_sealed_change(tx, self.schema, &sealed).await?;
            }
            ArchiveItem::Graph {
                origin,
                rev,
                contribution,
            } => {
                check_identifier("a graph origin", &origin)?;
                let graph: DocGraph = serde_json::from_value(contribution)
                    .map_err(|e| StoreError::invalid(format!("graph contribution: {e}")))?;
                // Validate per-origin node/edge invariants (duplicates across origins
                // are already rejected by `ArchiveOrder` on `ArchiveItem::sort_key()`).
                GraphBatch {
                    entries: vec![(origin.clone(), Some(graph.clone()))],
                }
                .check()?;
                self.max_graph_rev = self.max_graph_rev.max(rev);

                // Canonical order (`ArchiveOrder`) guarantees every Document arrives before Graph.
                let access = self
                    .seen_docs
                    .get(&origin)
                    .map_or(&[][..], |(_, _, acc)| acc.as_slice());
                for node in &graph.nodes {
                    let sealed = seal_graph_node_row(
                        self.space_id,
                        self.head.current_epoch,
                        self.ek,
                        self.lk,
                        &origin,
                        node,
                        access,
                    )?;
                    insert_sealed_graph_node(tx, self.schema, &sealed).await?;
                }
                for edge in &graph.edges {
                    let sealed = seal_graph_edge_row(
                        self.space_id,
                        self.head.current_epoch,
                        self.ek,
                        self.lk,
                        &origin,
                        edge,
                        access,
                    )?;
                    insert_sealed_graph_edge(tx, self.schema, &sealed).await?;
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
                self.mem
                    .push_memory(
                        tx, keys, self.ek, self.lk, id, version, state, metadata, sealed, aad,
                    )
                    .await?;
            }
            ArchiveItem::MemoryKey { id, key } => {
                self.mem
                    .push_memory_key(tx, keys, self.ek, self.lk, id, key)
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
                self.mem
                    .push_memory_change(
                        tx,
                        self.ek,
                        self.lk,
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
                self.mem
                    .push_memory_erasure(
                        tx, self.ek, self.lk, owner, key_prefix, erased_at, trace_id,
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
                self.mem
                    .push_memory_receipt(
                        tx, self.ek, self.lk, owner, authority, key, rev, at, receipt,
                    )
                    .await?;
            }
        }
        Ok(())
    }

    /// Verify the whole stream, write the heads and finish memory (in `finish_order`); returns
    /// the head read back.
    pub(crate) async fn finish(
        self,
        tx: &Transaction<'_>,
        keys: &EpochKeyMap,
        finish_order: FinishOrder,
    ) -> Result<HeadRow, StoreError> {
        let s = self.schema.as_str();
        let mem = match finish_order {
            FinishOrder::MemoryFirst => {
                self.mem.finish(tx, keys, self.ek, self.lk).await?;
                None
            }
            FinishOrder::ChangeLogFirst => Some(self.mem),
        };

        self.change_log
            .finish(&self.seen_docs, &self.seen_records, self.max_graph_rev)?;

        for (ns, kind) in &self.kinds_with_missing_standing {
            crate::lane::mark_kind_stale_on_undeclared_put(tx, self.schema, ns, kind).await?;
        }

        let head_rev_i64 = rev_to_i64(self.change_log.head())?;
        tx.execute(
            &format!("UPDATE {s}.head SET doc_rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
            &[&head_rev_i64],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        let applied_i64 = rev_to_i64(self.max_graph_rev)?;
        tx.execute(
            &format!("UPDATE {s}.graph_applied SET rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
            &[&applied_i64],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        if let Some(mem) = mem {
            mem.finish(tx, keys, self.ek, self.lk).await?;
        }

        read_head_raw(tx, self.schema).await
    }
}
