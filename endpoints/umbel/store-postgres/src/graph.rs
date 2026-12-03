//! PostgreSQL [`GraphStore`] implementation: per-origin sealed nodes and edges, forced-RLS
//! reader filtering with cross-epoch endpoint verification, host-side UTF-8 byte ordering and
//! weight aggregation (phase 6 specification, sections 4.3–4.7; D53, D136, D137).

use std::collections::{BTreeMap, HashMap, HashSet};

use tokio_postgres::{Row, Transaction};
use umbel_store::{
    Direction, Edge, EdgeKey, GraphBatch, GraphStore, MAX_NODE_LOOKUP, Node, ReaderFilter, Rev,
    StoreError, Subgraph,
};

use crate::documents_codec::{DOC_HEAD_SELECT, open_document_head};
use crate::error::{map_pg_error, map_pool_error};
use crate::mirrors::{GraphEdgeMirror, GraphNodeMirror, composite_row_pk};
use crate::schema::SchemaName;
use crate::seal::{
    AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, PaddingBucket, ValueAad,
    access_lookups, canonical_access_tokens, lookup_value, open_mirror, open_value, seal_mirror,
    seal_value, unwrap_data_key, wrap_data_key,
};
use crate::space::{
    EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, all_epoch_lookups, many_epoch_lookups,
    parse_epoch_i64, parse_rev_i64, rev_to_i64,
};
use crate::tx::{TxAccess, TxMode, begin_read_tx};

/// Column list for selecting lightweight `graph_nodes` origin-discovery columns (5 columns).
pub(crate) const GRAPH_NODE_ORIGIN_SELECT: &str =
    "origin_lookup, node_lookup, epoch, wrapped_key, sealed_mirror";

/// Column list for selecting lightweight `graph_edges` origin-discovery columns (7 columns).
pub(crate) const GRAPH_EDGE_ORIGIN_SELECT: &str =
    "origin_lookup, from_lookup, to_lookup, kind, epoch, wrapped_key, sealed_mirror";

/// Column list for selecting full `graph_nodes` rows (10 columns, indices 0..=9).
pub(crate) const GRAPH_NODE_SELECT: &str = "origin_lookup, node_lookup, kind, epoch, access, \
     wrapped_key, sealed_origin, sealed_node, sealed_label, sealed_mirror";

/// Column list for selecting full `graph_edges` rows (10 columns, indices 0..=9).
pub(crate) const GRAPH_EDGE_SELECT: &str = "origin_lookup, from_lookup, to_lookup, kind, weight, \
     epoch, access, wrapped_key, sealed_edge, sealed_mirror";

/// Sealed `graph_nodes` row ready for `INSERT`.
pub(crate) struct SealedGraphNodeRow {
    pub(crate) origin_lookup: Vec<u8>,
    pub(crate) node_lookup: Vec<u8>,
    pub(crate) kind: String,
    pub(crate) epoch_i64: i64,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_origin: Vec<u8>,
    pub(crate) sealed_node: Vec<u8>,
    pub(crate) sealed_label: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

/// Sealed `graph_edges` row ready for `INSERT`.
pub(crate) struct SealedGraphEdgeRow {
    pub(crate) origin_lookup: Vec<u8>,
    pub(crate) from_lookup: Vec<u8>,
    pub(crate) to_lookup: Vec<u8>,
    pub(crate) kind: String,
    pub(crate) weight: i64,
    pub(crate) epoch_i64: i64,
    pub(crate) access: Vec<Vec<u8>>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_edge: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

/// Opened and mirror-verified `graph_nodes` row.
pub(crate) struct OpenedGraphNode {
    pub(crate) origin: String,
    pub(crate) node: Node,
    pub(crate) access: Vec<String>,
}

/// Opened and mirror-verified `graph_edges` row.
pub(crate) struct OpenedGraphEdge {
    pub(crate) origin: String,
    pub(crate) edge: Edge,
    pub(crate) weight_i64: i64,
    pub(crate) access: Vec<String>,
}

fn node_aad_id(origin: &str, node_id: &str) -> String {
    format!("{origin}\0{node_id}")
}

fn edge_aad_id(origin: &str, from: &str, to: &str, kind: &str) -> String {
    format!("{origin}\0{from}\0{to}\0{kind}")
}

/// Seal one `graph_nodes` row under `epoch` with a fresh [`DataKey`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_graph_node_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    origin: &str,
    node: &Node,
    access_plain: &[String],
) -> Result<SealedGraphNodeRow, StoreError> {
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let canonical_acc = canonical_access_tokens(access_plain);
    let dk = DataKey::generate()?;
    let origin_lookup = lookup_value(lk, LookupDomain::GraphOrigin, origin.as_bytes());
    let node_lookup = lookup_value(lk, LookupDomain::GraphNode, node.id.as_bytes());
    let access = access_lookups(lk, &canonical_acc);
    let pk = composite_row_pk(&[&origin_lookup, &node_lookup]);
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "graph_nodes", &pk, &dk)?;

    let row_id = node_aad_id(origin, &node.id);
    let sealed_origin = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "graph_nodes",
            row_id: &row_id,
            rev: 0,
            column: "sealed_origin",
        },
        origin.as_bytes(),
        PaddingBucket::Identifier,
    )?;
    let sealed_node = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "graph_nodes",
            row_id: &row_id,
            rev: 0,
            column: "sealed_node",
        },
        node.id.as_bytes(),
        PaddingBucket::Identifier,
    )?;
    let sealed_label = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "graph_nodes",
            row_id: &row_id,
            rev: 0,
            column: "sealed_label",
        },
        node.label.as_bytes(),
        PaddingBucket::Content,
    )?;

    let mirror = GraphNodeMirror {
        origin: origin.to_owned(),
        node: node.id.clone(),
        kind: node.kind.clone(),
        access: canonical_acc,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "graph_nodes", AAD_VERSION_V2, &mirror)?;

    Ok(SealedGraphNodeRow {
        origin_lookup,
        node_lookup,
        kind: node.kind.clone(),
        epoch_i64,
        access,
        wrapped_key,
        sealed_origin,
        sealed_node,
        sealed_label,
        sealed_mirror,
    })
}

/// Seal one `graph_edges` row under `epoch` with a fresh [`DataKey`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_graph_edge_row(
    space_id: &str,
    epoch: u64,
    ek: &EpochKey,
    lk: &LookupKey,
    origin: &str,
    edge: &Edge,
    access_plain: &[String],
) -> Result<SealedGraphEdgeRow, StoreError> {
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let weight = i64::try_from(edge.weight)
        .map_err(|_| StoreError::invalid("an edge weight is at most 2^63 - 1"))?;
    let canonical_acc = canonical_access_tokens(access_plain);
    let dk = DataKey::generate()?;
    let origin_lookup = lookup_value(lk, LookupDomain::GraphOrigin, origin.as_bytes());
    let from_lookup = lookup_value(lk, LookupDomain::GraphNode, edge.from.as_bytes());
    let to_lookup = lookup_value(lk, LookupDomain::GraphNode, edge.to.as_bytes());
    let access = access_lookups(lk, &canonical_acc);
    let pk = composite_row_pk(&[
        &origin_lookup,
        &from_lookup,
        &to_lookup,
        edge.kind.as_bytes(),
    ]);
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "graph_edges", &pk, &dk)?;

    let row_id = edge_aad_id(origin, &edge.from, &edge.to, &edge.kind);
    let edge_bytes = serde_json::to_vec(edge)
        .map_err(|e| StoreError::Corrupt(format!("graph edge json: {e}")))?;
    let sealed_edge = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "graph_edges",
            row_id: &row_id,
            rev: 0,
            column: "sealed_edge",
        },
        &edge_bytes,
        PaddingBucket::Content,
    )?;

    let mirror = GraphEdgeMirror {
        origin: origin.to_owned(),
        from: edge.from.clone(),
        to: edge.to.clone(),
        kind: edge.kind.clone(),
        weight,
        access: canonical_acc,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "graph_edges", AAD_VERSION_V2, &mirror)?;

    Ok(SealedGraphEdgeRow {
        origin_lookup,
        from_lookup,
        to_lookup,
        kind: edge.kind.clone(),
        weight,
        epoch_i64,
        access,
        wrapped_key,
        sealed_edge,
        sealed_mirror,
    })
}

/// Insert one sealed `graph_nodes` row into `<schema>.graph_nodes`.
pub(crate) async fn insert_sealed_graph_node(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    row: &SealedGraphNodeRow,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    tx.execute(
        &format!(
            "INSERT INTO {s}.graph_nodes \
             (origin_lookup, node_lookup, kind, epoch, access, wrapped_key, \
              sealed_origin, sealed_node, sealed_label, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"
        ),
        &[
            &row.origin_lookup,
            &row.node_lookup,
            &row.kind,
            &row.epoch_i64,
            &row.access,
            &row.wrapped_key,
            &row.sealed_origin,
            &row.sealed_node,
            &row.sealed_label,
            &row.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Insert one sealed `graph_edges` row into `<schema>.graph_edges`.
pub(crate) async fn insert_sealed_graph_edge(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    row: &SealedGraphEdgeRow,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    tx.execute(
        &format!(
            "INSERT INTO {s}.graph_edges \
             (origin_lookup, from_lookup, to_lookup, kind, weight, epoch, access, \
              wrapped_key, sealed_edge, sealed_mirror) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)"
        ),
        &[
            &row.origin_lookup,
            &row.from_lookup,
            &row.to_lookup,
            &row.kind,
            &row.weight,
            &row.epoch_i64,
            &row.access,
            &row.wrapped_key,
            &row.sealed_edge,
            &row.sealed_mirror,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Open only `(origin, origin_lookup)` from a `graph_nodes` row selected with
/// [`GRAPH_NODE_ORIGIN_SELECT`] during streaming snapshot pass 1.
pub(crate) fn open_graph_node_origin_only(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(String, Vec<u8>), StoreError> {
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
    Ok((mirror.origin, origin_lookup))
}

/// Open only `(origin, origin_lookup)` from a `graph_edges` row selected with
/// [`GRAPH_EDGE_ORIGIN_SELECT`] during streaming snapshot pass 1.
pub(crate) fn open_graph_edge_origin_only(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<(String, Vec<u8>), StoreError> {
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
    Ok((mirror.origin, origin_lookup))
}

/// Open and verify one `graph_nodes` row selected with [`GRAPH_NODE_SELECT`].
pub(crate) fn open_graph_node_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedGraphNode, StoreError> {
    let origin_lookup: Vec<u8> = row.get(0);
    let node_lookup: Vec<u8> = row.get(1);
    let kind: String = row.get(2);
    let epoch = parse_epoch_i64(row.get(3))?;
    let access: Vec<Vec<u8>> = row.get(4);
    let wrapped_key: Vec<u8> = row.get(5);
    let sealed_origin: Vec<u8> = row.get(6);
    let sealed_node: Vec<u8> = row.get(7);
    let sealed_label: Vec<u8> = row.get(8);
    let sealed_mirror: Vec<u8> = row.get(9);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let pk = composite_row_pk(&[&origin_lookup, &node_lookup]);
    let dk = unwrap_data_key(ek, space_id, epoch, "graph_nodes", &pk, &wrapped_key)?;
    let (mirror, _): (GraphNodeMirror, _) =
        open_mirror(&dk, space_id, "graph_nodes", AAD_VERSION_V2, &sealed_mirror)?;
    mirror.verify(lk, &origin_lookup, &node_lookup, &kind, &access)?;

    let row_id = node_aad_id(&mirror.origin, &mirror.node);
    let plain_origin = String::from_utf8(open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "graph_nodes",
            row_id: &row_id,
            rev: 0,
            column: "sealed_origin",
        },
        &sealed_origin,
        PaddingBucket::Identifier,
    )?)
    .map_err(|_| StoreError::Corrupt("graph node sealed_origin is not UTF-8".to_owned()))?;
    if plain_origin != mirror.origin {
        return Err(StoreError::Corrupt(
            "graph_nodes sealed_origin disagrees with mirror".to_owned(),
        ));
    }

    let plain_node = String::from_utf8(open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "graph_nodes",
            row_id: &row_id,
            rev: 0,
            column: "sealed_node",
        },
        &sealed_node,
        PaddingBucket::Identifier,
    )?)
    .map_err(|_| StoreError::Corrupt("graph node sealed_node is not UTF-8".to_owned()))?;
    if plain_node != mirror.node {
        return Err(StoreError::Corrupt(
            "graph_nodes sealed_node disagrees with mirror".to_owned(),
        ));
    }

    let label = String::from_utf8(open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "graph_nodes",
            row_id: &row_id,
            rev: 0,
            column: "sealed_label",
        },
        &sealed_label,
        PaddingBucket::Content,
    )?)
    .map_err(|_| StoreError::Corrupt("graph node sealed_label is not UTF-8".to_owned()))?;

    Ok(OpenedGraphNode {
        origin: mirror.origin,
        node: Node {
            id: mirror.node,
            kind: mirror.kind,
            label,
        },
        access: mirror.access,
    })
}

/// Open and verify one `graph_edges` row selected with [`GRAPH_EDGE_SELECT`].
pub(crate) fn open_graph_edge_row(
    row: &Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedGraphEdge, StoreError> {
    let origin_lookup: Vec<u8> = row.get(0);
    let from_lookup: Vec<u8> = row.get(1);
    let to_lookup: Vec<u8> = row.get(2);
    let kind: String = row.get(3);
    let weight: i64 = row.get(4);
    let epoch = parse_epoch_i64(row.get(5))?;
    let access: Vec<Vec<u8>> = row.get(6);
    let wrapped_key: Vec<u8> = row.get(7);
    let sealed_edge: Vec<u8> = row.get(8);
    let sealed_mirror: Vec<u8> = row.get(9);

    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let pk = composite_row_pk(&[&origin_lookup, &from_lookup, &to_lookup, kind.as_bytes()]);
    let dk = unwrap_data_key(ek, space_id, epoch, "graph_edges", &pk, &wrapped_key)?;
    let (mirror, _): (GraphEdgeMirror, _) =
        open_mirror(&dk, space_id, "graph_edges", AAD_VERSION_V2, &sealed_mirror)?;
    mirror.verify(
        lk,
        &origin_lookup,
        &from_lookup,
        &to_lookup,
        &kind,
        weight,
        &access,
    )?;

    let row_id = edge_aad_id(&mirror.origin, &mirror.from, &mirror.to, &mirror.kind);
    let edge_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "graph_edges",
            row_id: &row_id,
            rev: 0,
            column: "sealed_edge",
        },
        &sealed_edge,
        PaddingBucket::Content,
    )?;
    let edge: Edge = serde_json::from_slice(&edge_bytes)
        .map_err(|e| StoreError::Corrupt(format!("stored graph edge json: {e}")))?;
    let expected_weight = u64::try_from(mirror.weight)
        .map_err(|_| StoreError::Corrupt("negative graph edge weight in mirror".to_owned()))?;
    if edge.from != mirror.from
        || edge.to != mirror.to
        || edge.kind != mirror.kind
        || edge.weight != expected_weight
    {
        return Err(StoreError::Corrupt(
            "graph_edges sealed_edge disagrees with mirror".to_owned(),
        ));
    }

    Ok(OpenedGraphEdge {
        origin: mirror.origin,
        edge,
        weight_i64: mirror.weight,
        access: mirror.access,
    })
}

/// PostgreSQL [`GraphStore`] for one space (phase 6 specification, sections 4.3–4.7).
#[derive(Debug, Clone)]
pub struct PgGraphStore {
    ctx: PgSpaceContext,
}

impl PgGraphStore {
    /// Construct a [`PgGraphStore`] sharing `ctx`.
    #[must_use]
    pub fn new(ctx: PgSpaceContext) -> Self {
        Self { ctx }
    }

    /// Underlying shared space context.
    #[must_use]
    pub fn context(&self) -> &PgSpaceContext {
        &self.ctx
    }
}

async fn check_graph_applied(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    head_doc_rev: Rev,
    applied: Rev,
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let current_i64: i64 = tx
        .query_one(
            &format!(
                "SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1 FOR UPDATE"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    let current = parse_rev_i64(current_i64)?;
    if applied < current {
        return Err(StoreError::Conflict {
            current: Some(current.to_string()),
        });
    }
    if applied > head_doc_rev {
        return Err(StoreError::invalid(format!(
            "the graph cannot reflect revision {applied}: the store's head is {head_doc_rev}"
        )));
    }
    Ok(())
}

/// Resolve which plaintext node ids in `candidates` are readable under `tx_access` across all
/// `live_epochs` (section 4.5 & 4.7: cross-epoch endpoint verification during rotation).
async fn readable_node_set(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    candidates: &HashSet<String>,
    live_epochs: &[u64],
    tx_access: &TxAccess,
    keys: &EpochKeyMap,
) -> Result<HashSet<String>, StoreError> {
    if candidates.is_empty() {
        return Ok(HashSet::new());
    }
    let lookups = many_epoch_lookups(
        LookupDomain::GraphNode,
        candidates.iter().map(String::as_bytes),
        live_epochs,
        keys,
    )?;
    let s = schema.as_str();
    let rows = match tx_access {
        TxAccess::Read(reader_tokens) => {
            tx.query(
                &format!(
                    "SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes \
                     WHERE node_lookup OPERATOR(pg_catalog.=) ANY($1) \
                       AND access OPERATOR(pg_catalog.&&) $2"
                ),
                &[&lookups, reader_tokens],
            )
            .await
        }
        _ => {
            tx.query(
                &format!(
                    "SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes \
                     WHERE node_lookup OPERATOR(pg_catalog.=) ANY($1)"
                ),
                &[&lookups],
            )
            .await
        }
    }
    .map_err(|e| map_pg_error(&e))?;

    let mut readable = HashSet::new();
    for row in rows {
        let opened = open_graph_node_row(&row, space_id, keys)?;
        if candidates.contains(&opened.node.id) {
            readable.insert(opened.node.id);
        }
    }
    Ok(readable)
}

impl GraphStore for PgGraphStore {
    fn apply(&self, batch: GraphBatch, applied: Rev) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        batch.check()?;
        let applied_i64 = rev_to_i64(applied)?;

        let hint = self.ctx.read_head_hint()?;
        let mut needed = hint.live_epochs;
        if !needed.contains(&hint.current_epoch) {
            needed.push(hint.current_epoch);
        }
        let mut keys = self.ctx.preload_epochs(&needed)?;

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let ctx_c = self.ctx.clone();
            let batch_c = batch.clone();
            let keys_c = keys.clone();

            let outcome: Result<(), Vec<u64>> = self.ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let (tx, head) = ctx_c
                    .begin_space_write_tx(&mut client, TxMode::Derivation)
                    .await?;
                let mut missing = Vec::new();
                if !keys_c.contains_key(&head.current_epoch) {
                    missing.push(head.current_epoch);
                }
                for &ep in &head.live_epochs {
                    if !keys_c.contains_key(&ep) && !missing.contains(&ep) {
                        missing.push(ep);
                    }
                }
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }

                check_graph_applied(&tx, &schema_c, head.doc_rev, applied).await?;

                // Verify every `Some` origin exists in `documents` across all live epochs and
                // load its canonical access set, locking document rows in `id_lookup` order.
                let origins_needing_doc: Vec<&str> = batch_c
                    .entries
                    .iter()
                    .filter_map(|(origin, contrib)| contrib.as_ref().map(|_| origin.as_str()))
                    .collect();
                let mut origin_access: HashMap<String, Vec<String>> =
                    HashMap::with_capacity(origins_needing_doc.len());
                let s = schema_c.as_str();

                if !origins_needing_doc.is_empty() {
                    let doc_lookups = many_epoch_lookups(
                        LookupDomain::DocId,
                        origins_needing_doc.iter().map(|o| o.as_bytes()),
                        &head.live_epochs,
                        &keys_c,
                    )?;
                    let doc_rows = tx
                        .query(
                            &format!(
                                "SELECT {DOC_HEAD_SELECT} FROM {s}.documents \
                                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                 ORDER BY id_lookup ASC FOR UPDATE"
                            ),
                            &[&doc_lookups],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    for row in doc_rows {
                        let opened = open_document_head(&row, &space_c, &keys_c)?;
                        origin_access.insert(opened.mirror.id, opened.mirror.access);
                    }
                    for origin in &origins_needing_doc {
                        if !origin_access.contains_key(*origin) {
                            return Err(StoreError::invalid(format!(
                                "`{origin}` is not a stored document, so it cannot originate graph rows"
                            )));
                        }
                    }
                }

                // Remove every existing graph node & edge across ALL live epochs for each origin
                // named in the batch (step 4b writer contract).
                if !batch_c.entries.is_empty() {
                    let origin_lookups = many_epoch_lookups(
                        LookupDomain::GraphOrigin,
                        batch_c.entries.iter().map(|(o, _)| o.as_bytes()),
                        &head.live_epochs,
                        &keys_c,
                    )?;
                    tx.execute(
                        &format!(
                            "DELETE FROM {s}.graph_nodes \
                             WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1)"
                        ),
                        &[&origin_lookups],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                    tx.execute(
                        &format!(
                            "DELETE FROM {s}.graph_edges \
                             WHERE origin_lookup OPERATOR(pg_catalog.=) ANY($1)"
                        ),
                        &[&origin_lookups],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                }

                let (cur_ek, cur_lk) = keys_c
                    .get(&head.current_epoch)
                    .ok_or(StoreError::EpochMissing {
                        epoch: head.current_epoch,
                    })?;

                for (origin, contrib) in &batch_c.entries {
                    let Some(doc_graph) = contrib else {
                        continue;
                    };
                    let access_plain = origin_access.get(origin).ok_or_else(|| {
                        StoreError::invalid(format!(
                            "`{origin}` is not a stored document, so it cannot originate graph rows"
                        ))
                    })?;
                    for node in &doc_graph.nodes {
                        let sealed = seal_graph_node_row(
                            &space_c,
                            head.current_epoch,
                            cur_ek,
                            cur_lk,
                            origin,
                            node,
                            access_plain,
                        )?;
                        insert_sealed_graph_node(&tx, &schema_c, &sealed).await?;
                    }
                    for edge in &doc_graph.edges {
                        let sealed = seal_graph_edge_row(
                            &space_c,
                            head.current_epoch,
                            cur_ek,
                            cur_lk,
                            origin,
                            edge,
                            access_plain,
                        )?;
                        insert_sealed_graph_edge(&tx, &schema_c, &sealed).await?;
                    }
                }

                tx.execute(
                    &format!(
                        "UPDATE {s}.graph_applied SET rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"
                    ),
                    &[&applied_i64],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Ok(()))
            })?;

            match outcome {
                Ok(()) => return Ok(()),
                Err(missing) => self.ctx.ensure_epochs_loaded(&mut keys, &missing)?,
            }
        }
        Err(StoreError::Busy)
    }

    fn clear(&self, applied: Rev) -> Result<(), StoreError> {
        umbel_store::blocking::check()?;
        let applied_i64 = rev_to_i64(applied)?;

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let ctx_c = self.ctx.clone();
        self.ctx.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let (tx, head) = ctx_c
                .begin_space_write_tx(&mut client, TxMode::Derivation)
                .await?;
            check_graph_applied(&tx, &schema, head.doc_rev, applied).await?;
            let s = schema.as_str();
            tx.execute(&format!("DELETE FROM {s}.graph_nodes"), &[])
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.execute(&format!("DELETE FROM {s}.graph_edges"), &[])
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.execute(
                &format!("UPDATE {s}.graph_applied SET rev = $1 WHERE id OPERATOR(pg_catalog.=) 1"),
                &[&applied_i64],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        })
    }

    fn applied(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let ctx_c = self.ctx.clone();
        self.ctx.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
            let _head = ctx_c.check_readable_head_auth(&tx).await?;
            let s = schema.as_str();
            let rev_i64: i64 = tx
                .query_one(
                    &format!("SELECT rev FROM {s}.graph_applied WHERE id OPERATOR(pg_catalog.=) 1"),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            parse_rev_i64(rev_i64)
        })
    }

    fn neighbors(
        &self,
        node: &str,
        kinds: &[String],
        direction: Direction,
        limit: u32,
        reader: &ReaderFilter,
    ) -> Result<Vec<Edge>, StoreError> {
        umbel_store::blocking::check()?;
        if limit == 0 {
            return Err(StoreError::invalid("limit must be at least 1"));
        }
        if reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(Vec::new());
        }

        let node_owned = node.to_owned();
        let kinds_owned = kinds.to_vec();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        let is_derivation = reader.token_list().is_none();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let node_c = node_owned.clone();
                let kinds_c = kinds_owned.clone();
                let schema_c = schema.clone();
                let space_c = space_id.clone();
                Box::pin(async move {
                    // Non-derivation readers see no edges for an unreadable anchor node.
                    if !is_derivation {
                        let mut anchor = HashSet::with_capacity(1);
                        anchor.insert(node_c.clone());
                        let found = readable_node_set(
                            tx,
                            &schema_c,
                            &space_c,
                            &anchor,
                            &head.live_epochs,
                            tx_access,
                            keys,
                        )
                        .await?;
                        if !found.contains(&node_c) {
                            return Ok(Vec::new());
                        }
                    }

                    let node_lookups = all_epoch_lookups(
                        LookupDomain::GraphNode,
                        node_c.as_bytes(),
                        &head.live_epochs,
                        keys,
                    )?;
                    let s = schema_c.as_str();
                    let mut sql = format!("SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges WHERE ");
                    let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                        vec![&node_lookups];
                    match direction {
                        Direction::Out => {
                            sql.push_str("from_lookup OPERATOR(pg_catalog.=) ANY($1)");
                        }
                        Direction::In => {
                            sql.push_str("to_lookup OPERATOR(pg_catalog.=) ANY($1)");
                        }
                        Direction::Both => {
                            sql.push_str(
                                "(from_lookup OPERATOR(pg_catalog.=) ANY($1) \
                              OR to_lookup OPERATOR(pg_catalog.=) ANY($1))",
                            );
                        }
                    }
                    if !kinds_c.is_empty() {
                        params.push(&kinds_c);
                        sql.push_str(&format!(
                            " AND kind OPERATOR(pg_catalog.=) ANY(${})",
                            params.len()
                        ));
                    }
                    if let TxAccess::Read(reader_tokens) = tx_access {
                        params.push(reader_tokens);
                        sql.push_str(&format!(
                            " AND access OPERATOR(pg_catalog.&&) ${}",
                            params.len()
                        ));
                    }

                    let rows = tx
                        .query(&sql, &params)
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let mut candidates = Vec::with_capacity(rows.len());
                    let mut endpoints = HashSet::new();
                    for row in rows {
                        let opened = open_graph_edge_row(&row, &space_c, keys)?;
                        let matches_dir = match direction {
                            Direction::Out => opened.edge.from == node_c,
                            Direction::In => opened.edge.to == node_c,
                            Direction::Both => {
                                opened.edge.from == node_c || opened.edge.to == node_c
                            }
                        };
                        if !matches_dir {
                            continue;
                        }
                        if !is_derivation {
                            endpoints.insert(opened.edge.from.clone());
                            endpoints.insert(opened.edge.to.clone());
                        }
                        candidates.push(opened);
                    }

                    let readable = if is_derivation {
                        None
                    } else {
                        Some(
                            readable_node_set(
                                tx,
                                &schema_c,
                                &space_c,
                                &endpoints,
                                &head.live_epochs,
                                tx_access,
                                keys,
                            )
                            .await?,
                        )
                    };

                    let mut agg: BTreeMap<(String, String, String), i64> = BTreeMap::new();
                    for item in candidates {
                        if let Some(ref set) = readable
                            && (!set.contains(&item.edge.from) || !set.contains(&item.edge.to))
                        {
                            continue;
                        }
                        let key = (item.edge.from, item.edge.to, item.edge.kind);
                        let entry = agg.entry(key).or_insert(0);
                        *entry = entry.checked_add(item.weight_i64).ok_or_else(|| {
                            StoreError::Io("an edge's summed weight overflows".to_owned())
                        })?;
                    }

                    let mut edges = Vec::with_capacity(agg.len().min(limit as usize));
                    for ((from, to, kind), weight) in agg.into_iter().take(limit as usize) {
                        let weight = u64::try_from(weight).map_err(|_| {
                            StoreError::Corrupt("negative aggregated weight".to_owned())
                        })?;
                        edges.push(Edge {
                            from,
                            to,
                            kind,
                            weight,
                        });
                    }
                    Ok(edges)
                })
            })
    }

    fn nodes(&self, ids: &[String], reader: &ReaderFilter) -> Result<Vec<Node>, StoreError> {
        umbel_store::blocking::check()?;
        if ids.len() > MAX_NODE_LOOKUP {
            return Err(StoreError::invalid(format!(
                "nodes takes at most {MAX_NODE_LOOKUP} ids"
            )));
        }
        if ids.is_empty() || reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(Vec::new());
        }

        let ids_owned = ids.to_vec();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let ids_c = ids_owned.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                Box::pin(async move {
                    let wanted: HashSet<&str> = ids_c.iter().map(String::as_str).collect();
                    let lookups = many_epoch_lookups(
                        LookupDomain::GraphNode,
                        wanted.iter().map(|id| id.as_bytes()),
                        &head.live_epochs,
                        keys,
                    )?;
                    let rows = match tx_access {
                        TxAccess::Read(reader_tokens) => {
                            tx.query(
                                &format!(
                                    "SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes \
                                 WHERE node_lookup OPERATOR(pg_catalog.=) ANY($1) \
                                   AND access OPERATOR(pg_catalog.&&) $2"
                                ),
                                &[&lookups, reader_tokens],
                            )
                            .await
                        }
                        _ => {
                            tx.query(
                                &format!(
                                    "SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes \
                                 WHERE node_lookup OPERATOR(pg_catalog.=) ANY($1)"
                                ),
                                &[&lookups],
                            )
                            .await
                        }
                    }
                    .map_err(|e| map_pg_error(&e))?;

                    let mut agg: BTreeMap<String, (String, String)> = BTreeMap::new();
                    for row in rows {
                        let opened = open_graph_node_row(&row, &space_c, keys)?;
                        if !wanted.contains(opened.node.id.as_str()) {
                            continue;
                        }
                        agg.entry(opened.node.id)
                            .and_modify(|(min_kind, min_label)| {
                                if opened.node.kind < *min_kind {
                                    min_kind.clone_from(&opened.node.kind);
                                }
                                if opened.node.label < *min_label {
                                    min_label.clone_from(&opened.node.label);
                                }
                            })
                            .or_insert((opened.node.kind, opened.node.label));
                    }

                    Ok(agg
                        .into_iter()
                        .map(|(id, (kind, label))| Node { id, kind, label })
                        .collect())
                })
            })
    }

    fn edges_of_kind(
        &self,
        kind: &str,
        limit: u32,
        after: Option<&EdgeKey>,
        reader: &ReaderFilter,
    ) -> Result<Vec<Edge>, StoreError> {
        umbel_store::blocking::check()?;
        if limit == 0 {
            return Err(StoreError::invalid("limit must be at least 1"));
        }
        if reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(Vec::new());
        }

        let kind_owned = kind.to_owned();
        let after_owned = after.cloned();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        let is_derivation = reader.token_list().is_none();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let kind_c = kind_owned.clone();
                let after_c = after_owned.clone();
                let schema_c = schema.clone();
                let space_c = space_id.clone();
                Box::pin(async move {
                    let s = schema_c.as_str();
                    let rows = match tx_access {
                        TxAccess::Read(reader_tokens) => {
                            tx.query(
                                &format!(
                                    "SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges \
                                 WHERE kind OPERATOR(pg_catalog.=) $1 \
                                   AND access OPERATOR(pg_catalog.&&) $2"
                                ),
                                &[&kind_c, reader_tokens],
                            )
                            .await
                        }
                        _ => {
                            tx.query(
                                &format!(
                                    "SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges \
                                 WHERE kind OPERATOR(pg_catalog.=) $1"
                                ),
                                &[&kind_c],
                            )
                            .await
                        }
                    }
                    .map_err(|e| map_pg_error(&e))?;

                    let mut candidates = Vec::with_capacity(rows.len());
                    let mut endpoints = HashSet::new();
                    for row in rows {
                        let opened = open_graph_edge_row(&row, &space_c, keys)?;
                        if !is_derivation {
                            endpoints.insert(opened.edge.from.clone());
                            endpoints.insert(opened.edge.to.clone());
                        }
                        candidates.push(opened);
                    }

                    let readable = if is_derivation {
                        None
                    } else {
                        Some(
                            readable_node_set(
                                tx,
                                &schema_c,
                                &space_c,
                                &endpoints,
                                &head.live_epochs,
                                tx_access,
                                keys,
                            )
                            .await?,
                        )
                    };

                    let mut agg: BTreeMap<(String, String), i64> = BTreeMap::new();
                    for item in candidates {
                        if let Some(ref set) = readable
                            && (!set.contains(&item.edge.from) || !set.contains(&item.edge.to))
                        {
                            continue;
                        }
                        if let Some(ref cursor) = after_c
                            && (&item.edge.from, &item.edge.to) <= (&cursor.from, &cursor.to)
                        {
                            continue;
                        }
                        let entry = agg.entry((item.edge.from, item.edge.to)).or_insert(0);
                        *entry = entry.checked_add(item.weight_i64).ok_or_else(|| {
                            StoreError::Io("an edge's summed weight overflows".to_owned())
                        })?;
                    }

                    let mut edges = Vec::with_capacity(agg.len().min(limit as usize));
                    for ((from, to), weight) in agg.into_iter().take(limit as usize) {
                        let weight = u64::try_from(weight).map_err(|_| {
                            StoreError::Corrupt("negative aggregated weight".to_owned())
                        })?;
                        edges.push(Edge {
                            from,
                            to,
                            kind: kind_c.clone(),
                            weight,
                        });
                    }
                    Ok(edges)
                })
            })
    }

    fn subgraph(&self, reader: &ReaderFilter) -> Result<Subgraph, StoreError> {
        umbel_store::blocking::check()?;
        if reader.token_list().is_some_and(<[String]>::is_empty) {
            let _ = self.ctx.read_head_hint()?;
            return Ok(Subgraph::default());
        }

        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        let is_derivation = reader.token_list().is_none();

        self.ctx
            .with_read_snapshot(reader, move |tx, _head, tx_access, keys| {
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                Box::pin(async move {
                    let node_rows = match tx_access {
                        TxAccess::Read(reader_tokens) => {
                            tx.query(
                                &format!(
                                    "SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes \
                                 WHERE access OPERATOR(pg_catalog.&&) $1"
                                ),
                                &[reader_tokens],
                            )
                            .await
                        }
                        _ => {
                            tx.query(
                                &format!("SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes"),
                                &[],
                            )
                            .await
                        }
                    }
                    .map_err(|e| map_pg_error(&e))?;

                    let mut node_agg: BTreeMap<String, (String, String)> = BTreeMap::new();
                    for row in node_rows {
                        let opened = open_graph_node_row(&row, &space_c, keys)?;
                        node_agg
                            .entry(opened.node.id)
                            .and_modify(|(min_kind, min_label)| {
                                if opened.node.kind < *min_kind {
                                    min_kind.clone_from(&opened.node.kind);
                                }
                                if opened.node.label < *min_label {
                                    min_label.clone_from(&opened.node.label);
                                }
                            })
                            .or_insert((opened.node.kind, opened.node.label));
                    }

                    let edge_rows = match tx_access {
                        TxAccess::Read(reader_tokens) => {
                            tx.query(
                                &format!(
                                    "SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges \
                                 WHERE access OPERATOR(pg_catalog.&&) $1"
                                ),
                                &[reader_tokens],
                            )
                            .await
                        }
                        _ => {
                            tx.query(
                                &format!("SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges"),
                                &[],
                            )
                            .await
                        }
                    }
                    .map_err(|e| map_pg_error(&e))?;

                    let mut edge_agg: BTreeMap<(String, String, String), i64> = BTreeMap::new();
                    for row in edge_rows {
                        let opened = open_graph_edge_row(&row, &space_c, keys)?;
                        if !is_derivation
                            && (!node_agg.contains_key(&opened.edge.from)
                                || !node_agg.contains_key(&opened.edge.to))
                        {
                            continue;
                        }
                        let key = (opened.edge.from, opened.edge.to, opened.edge.kind);
                        let entry = edge_agg.entry(key).or_insert(0);
                        *entry = entry.checked_add(opened.weight_i64).ok_or_else(|| {
                            StoreError::Io("an edge's summed weight overflows".to_owned())
                        })?;
                    }

                    let nodes = node_agg
                        .into_iter()
                        .map(|(id, (kind, label))| Node { id, kind, label })
                        .collect();
                    let mut edges = Vec::with_capacity(edge_agg.len());
                    for ((from, to, kind), weight) in edge_agg {
                        let weight = u64::try_from(weight).map_err(|_| {
                            StoreError::Corrupt("negative aggregated weight".to_owned())
                        })?;
                        edges.push(Edge {
                            from,
                            to,
                            kind,
                            weight,
                        });
                    }
                    Ok(Subgraph { nodes, edges })
                })
            })
    }
}
