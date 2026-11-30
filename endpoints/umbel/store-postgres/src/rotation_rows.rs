//! Per-table row rewrapping and epoch-reference counting for [`crate::rotation::PgKeyAdmin`]
//! (phase 6 specification, section 4.7).
//!
//! Every rotated row has its data key unwrapped under its old epoch, its canonical JSON mirror
//! opened and verified against every plain and lookup column (failing closed with
//! [`StoreError::Corrupt`] on tamper), its lookup columns recomputed under the new epoch, and its
//! data key rewrapped under the new epoch bound to its new primary-key lookup identity.

use std::collections::HashMap;

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::mirrors::{
    ChangeMirror, ChangeRowColumns, DocumentMirror, DocumentRowColumns, GraphEdgeMirror,
    GraphNodeMirror, IndexAtomicMirror, IndexFileMirror, MemoryChangeMirror,
    MemoryEraseRequestMirror, MemoryErasureOutboxMirror, MemoryKeyMirror, MemoryMarkerMirror,
    MemoryPartitionMirror, RecordMirror, RecordRowColumns, composite_row_pk,
};
use crate::schema::SchemaName;
use crate::seal::{
    AAD_VERSION_V2, EpochKey, LookupDomain, LookupKey, access_lookups, lookup_value, open_mirror,
    partition_id_lookup, unwrap_data_key, wrap_data_key,
};

/// All 17 space tables carrying an `epoch` column (counted by `remaining_rows` and
/// `destroy_epoch`'s `EpochInUse` reference check, section 4.7).
pub const EPOCH_BEARING_TABLES: &[&str] = &[
    "documents",
    "records",
    "changes",
    "graph_nodes",
    "graph_edges",
    "index_atomic",
    "index_files",
    "index_chunks",
    "memory_partitions",
    "memory_keys",
    "memory_records",
    "memory_versions",
    "memory_terms",
    "memory_changes",
    "memory_markers",
    "memory_erase_requests",
    "memory_erasure_outbox",
];

/// Count every row across all 17 epoch-bearing tables in `schema` with `epoch = target_epoch`.
pub(crate) async fn count_rows_on_epoch(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    target_epoch: u64,
) -> Result<u64, StoreError> {
    let ep = i64::try_from(target_epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
    let s = schema.as_str();
    let mut sum_parts = Vec::with_capacity(EPOCH_BEARING_TABLES.len());
    for table in EPOCH_BEARING_TABLES {
        sum_parts.push(format!(
            "(SELECT pg_catalog.count(*) FROM {s}.{table} WHERE epoch OPERATOR(pg_catalog.=) $1)"
        ));
    }
    let sql = format!(
        "SELECT ({})::bigint",
        sum_parts.join(" OPERATOR(pg_catalog.+) ")
    );
    let count: i64 = tx
        .query_one(&sql, &[&ep])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?
        .get(0);
    u64::try_from(count).map_err(|_| StoreError::Corrupt("negative row count on epoch".to_owned()))
}

/// Count every row across all 17 epoch-bearing tables in `schema` with `epoch < current_epoch`.
pub(crate) async fn count_rows_below_epoch(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    current_epoch: u64,
) -> Result<u64, StoreError> {
    let ep = i64::try_from(current_epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
    let s = schema.as_str();
    let mut sum_parts = Vec::with_capacity(EPOCH_BEARING_TABLES.len());
    for table in EPOCH_BEARING_TABLES {
        sum_parts.push(format!(
            "(SELECT pg_catalog.count(*) FROM {s}.{table} WHERE epoch OPERATOR(pg_catalog.<) $1)"
        ));
    }
    let sql = format!(
        "SELECT ({})::bigint",
        sum_parts.join(" OPERATOR(pg_catalog.+) ")
    );
    let count: i64 = tx
        .query_one(&sql, &[&ep])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?
        .get(0);
    u64::try_from(count).map_err(|_| StoreError::Corrupt("negative remaining row count".to_owned()))
}

/// List every epoch-bearing table in `schema` that still contains at least one row with
/// `epoch < current_epoch`.
pub(crate) async fn tables_with_rows_below_epoch(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    current_epoch: u64,
) -> Result<Vec<&'static str>, StoreError> {
    let ep = i64::try_from(current_epoch).map_err(|_| StoreError::invalid("epoch exceeds i64"))?;
    let s = schema.as_str();
    let mut found = Vec::new();
    for &table in EPOCH_BEARING_TABLES {
        let has_any: bool = tx
            .query_one(
                &format!(
                    "SELECT EXISTS (SELECT 1 FROM {s}.{table} WHERE epoch OPERATOR(pg_catalog.<) $1)"
                ),
                &[&ep],
            )
            .await
            .map_err(|e| crate::error::map_pg_error(&e))?
            .get(0);
        if has_any {
            found.push(table);
        }
    }
    Ok(found)
}

/// Context needed to rewrap rows from older epochs into `current_epoch`.
/// the `head FOR UPDATE` lock is never held across keyring or HSM I/O.
pub(crate) struct RewrapCtx<'a> {
    pub(crate) space_id: &'a str,
    pub(crate) schema: &'a SchemaName,
    pub(crate) current_epoch: u64,
    pub(crate) current_key: &'a EpochKey,
    pub(crate) current_lk: &'a LookupKey,
    pub(crate) epoch_keys: &'a HashMap<u64, (EpochKey, LookupKey)>,
}

impl RewrapCtx<'_> {
    fn old_keys(&self, old_epoch: u64) -> Result<(&EpochKey, &LookupKey), StoreError> {
        let (ek, lk) = self
            .epoch_keys
            .get(&old_epoch)
            .ok_or(StoreError::EpochMissing { epoch: old_epoch })?;
        Ok((ek, lk))
    }
}

/// Rewrap up to `budget` rows across space tables in deterministic order (section 4.7 step 3).
/// Returns total rows rewrapped in this batch.
pub(crate) async fn rewrap_batch(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    budget: u32,
) -> Result<u64, StoreError> {
    let mut remaining = u64::from(budget);
    let mut rotated = 0u64;

    macro_rules! step_table {
        ($func:ident) => {
            if remaining > 0 {
                let n = $func(tx, ctx, remaining).await?;
                rotated += n;
                remaining = remaining.saturating_sub(n);
            }
        };
    }

    step_table!(rewrap_documents);
    step_table!(rewrap_records);
    step_table!(rewrap_changes);
    step_table!(rewrap_graph_nodes);
    step_table!(rewrap_graph_edges);
    step_table!(rewrap_index_atomic);
    step_table!(rewrap_index_files);
    step_table!(rewrap_memory_partitions);
    step_table!(rewrap_memory_keys);
    step_table!(rewrap_memory_changes);
    step_table!(rewrap_memory_markers);
    step_table!(rewrap_memory_erase_requests);
    if remaining > 0 {
        rotated += rewrap_memory_erasure_outbox(tx, ctx, remaining).await?;
    }

    Ok(rotated)
}

async fn rewrap_documents(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT id_lookup, rev, epoch, collection, doc_type, status, sensitivity, flags, \
                padded_size, updated_at, trace_id, access, wrapped_key, sealed_mirror \
         FROM {s}.documents WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY id_lookup ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.documents \
         SET id_lookup = $1, epoch = $2, access = $3, wrapped_key = $4 \
         WHERE id_lookup OPERATOR(pg_catalog.=) $5"
    );
    let mut count = 0u64;
    for row in rows {
        let old_id_lookup: Vec<u8> = row.get(0);
        let rev: i64 = row.get(1);
        let old_epoch = parse_epoch(row.get(2))?;
        let collection: String = row.get(3);
        let doc_type: String = row.get(4);
        let status: String = row.get(5);
        let sensitivity: String = row.get(6);
        let flags: i32 = row.get(7);
        let padded_size: i64 = row.get(8);
        let updated_at: i64 = row.get(9);
        let trace_id: Option<String> = row.get(10);
        let access: Vec<Vec<u8>> = row.get(11);
        let wrapped_key: Vec<u8> = row.get(12);
        let sealed_mirror: Vec<u8> = row.get(13);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "documents",
            &old_id_lookup,
            &wrapped_key,
        )?;
        let (mirror, _): (DocumentMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "documents",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(
            old_lk,
            &DocumentRowColumns {
                id_lookup: &old_id_lookup,
                rev,
                collection: &collection,
                doc_type: &doc_type,
                status: &status,
                sensitivity: &sensitivity,
                flags,
                padded_size,
                updated_at,
                trace_id: trace_id.as_deref(),
                access: &access,
            },
        )?;

        let new_id_lookup = lookup_value(ctx.current_lk, LookupDomain::DocId, mirror.id.as_bytes());
        let new_access = access_lookups(ctx.current_lk, &mirror.access);
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "documents",
            &new_id_lookup,
            &dk,
        )?;
        tx.execute(
            &update_sql,
            &[
                &new_id_lookup,
                &cur,
                &new_access,
                &new_wrapped,
                &old_id_lookup,
            ],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_records(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT ns, kind, id_lookup, rev, epoch, updated_at, trace_id, access, \
                wrapped_key, sealed_mirror \
         FROM {s}.records WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY ns ASC, kind ASC, id_lookup ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.records \
         SET id_lookup = $1, epoch = $2, access = $3, wrapped_key = $4 \
         WHERE ns OPERATOR(pg_catalog.=) $5 \
           AND kind OPERATOR(pg_catalog.=) $6 \
           AND id_lookup OPERATOR(pg_catalog.=) $7"
    );
    let mut count = 0u64;
    for row in rows {
        let ns: String = row.get(0);
        let kind: String = row.get(1);
        let old_id_lookup: Vec<u8> = row.get(2);
        let rev: i64 = row.get(3);
        let old_epoch = parse_epoch(row.get(4))?;
        let updated_at: i64 = row.get(5);
        let trace_id: Option<String> = row.get(6);
        let access: Vec<Vec<u8>> = row.get(7);
        let wrapped_key: Vec<u8> = row.get(8);
        let sealed_mirror: Vec<u8> = row.get(9);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let old_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &old_id_lookup]);
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "records",
            &old_pk,
            &wrapped_key,
        )?;
        let (mirror, _): (RecordMirror, _) =
            open_mirror(&dk, ctx.space_id, "records", AAD_VERSION_V2, &sealed_mirror)?;
        mirror.verify(
            old_lk,
            &RecordRowColumns {
                ns: &ns,
                kind: &kind,
                id_lookup: &old_id_lookup,
                rev,
                updated_at,
                trace_id: trace_id.as_deref(),
                access: &access,
            },
        )?;

        let new_id_lookup =
            lookup_value(ctx.current_lk, LookupDomain::RecordId, mirror.id.as_bytes());
        let new_access = access_lookups(ctx.current_lk, &mirror.access);
        let new_pk = composite_row_pk(&[ns.as_bytes(), kind.as_bytes(), &new_id_lookup]);
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "records",
            &new_pk,
            &dk,
        )?;
        tx.execute(
            &update_sql,
            &[
                &new_id_lookup,
                &cur,
                &new_access,
                &new_wrapped,
                &ns,
                &kind,
                &old_id_lookup,
            ],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_changes(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT rev, kind, epoch, target_lookup, trace_id, at, access, wrapped_key, sealed_mirror \
         FROM {s}.changes WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY rev ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.changes \
         SET target_lookup = $1, epoch = $2, access = $3, wrapped_key = $4 \
         WHERE rev OPERATOR(pg_catalog.=) $5"
    );
    let mut count = 0u64;
    for row in rows {
        let rev: i64 = row.get(0);
        let kind: String = row.get(1);
        let old_epoch = parse_epoch(row.get(2))?;
        let old_target: Vec<u8> = row.get(3);
        let trace_id: Option<String> = row.get(4);
        let at: i64 = row.get(5);
        let access: Vec<Vec<u8>> = row.get(6);
        let wrapped_key: Vec<u8> = row.get(7);
        let sealed_mirror: Vec<u8> = row.get(8);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let pk = rev.to_be_bytes();
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "changes",
            &pk,
            &wrapped_key,
        )?;
        let (mirror, _): (ChangeMirror, _) =
            open_mirror(&dk, ctx.space_id, "changes", AAD_VERSION_V2, &sealed_mirror)?;
        mirror.verify(
            old_lk,
            &ChangeRowColumns {
                rev,
                kind: &kind,
                target_lookup: &old_target,
                trace_id: trace_id.as_deref(),
                at,
                access: &access,
            },
        )?;

        let new_target = lookup_value(
            ctx.current_lk,
            LookupDomain::ChangeTarget,
            mirror.target.as_bytes(),
        );
        let new_access = access_lookups(ctx.current_lk, &mirror.access);
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "changes",
            &pk,
            &dk,
        )?;
        tx.execute(
            &update_sql,
            &[&new_target, &cur, &new_access, &new_wrapped, &rev],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_graph_nodes(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT origin_lookup, node_lookup, kind, epoch, access, wrapped_key, sealed_mirror \
         FROM {s}.graph_nodes WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY origin_lookup ASC, node_lookup ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.graph_nodes \
         SET origin_lookup = $1, node_lookup = $2, epoch = $3, access = $4, wrapped_key = $5 \
         WHERE origin_lookup OPERATOR(pg_catalog.=) $6 AND node_lookup OPERATOR(pg_catalog.=) $7"
    );
    let mut count = 0u64;
    for row in rows {
        let old_origin: Vec<u8> = row.get(0);
        let old_node: Vec<u8> = row.get(1);
        let kind: String = row.get(2);
        let old_epoch = parse_epoch(row.get(3))?;
        let access: Vec<Vec<u8>> = row.get(4);
        let wrapped_key: Vec<u8> = row.get(5);
        let sealed_mirror: Vec<u8> = row.get(6);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let old_pk = composite_row_pk(&[&old_origin, &old_node]);
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "graph_nodes",
            &old_pk,
            &wrapped_key,
        )?;
        let (mirror, _): (GraphNodeMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "graph_nodes",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(old_lk, &old_origin, &old_node, &kind, &access)?;

        let new_origin = lookup_value(
            ctx.current_lk,
            LookupDomain::GraphOrigin,
            mirror.origin.as_bytes(),
        );
        let new_node = lookup_value(
            ctx.current_lk,
            LookupDomain::GraphNode,
            mirror.node.as_bytes(),
        );
        let new_access = access_lookups(ctx.current_lk, &mirror.access);
        let new_pk = composite_row_pk(&[&new_origin, &new_node]);
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "graph_nodes",
            &new_pk,
            &dk,
        )?;
        tx.execute(
            &update_sql,
            &[
                &new_origin,
                &new_node,
                &cur,
                &new_access,
                &new_wrapped,
                &old_origin,
                &old_node,
            ],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_graph_edges(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT origin_lookup, from_lookup, to_lookup, kind, weight, epoch, access, \
                wrapped_key, sealed_mirror \
         FROM {s}.graph_edges WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY origin_lookup ASC, from_lookup ASC, to_lookup ASC, kind ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.graph_edges \
         SET origin_lookup = $1, from_lookup = $2, to_lookup = $3, epoch = $4, \
             access = $5, wrapped_key = $6 \
         WHERE origin_lookup OPERATOR(pg_catalog.=) $7 \
           AND from_lookup OPERATOR(pg_catalog.=) $8 \
           AND to_lookup OPERATOR(pg_catalog.=) $9 \
           AND kind OPERATOR(pg_catalog.=) $10"
    );
    let mut count = 0u64;
    for row in rows {
        let old_origin: Vec<u8> = row.get(0);
        let old_from: Vec<u8> = row.get(1);
        let old_to: Vec<u8> = row.get(2);
        let kind: String = row.get(3);
        let weight: i64 = row.get(4);
        let old_epoch = parse_epoch(row.get(5))?;
        let access: Vec<Vec<u8>> = row.get(6);
        let wrapped_key: Vec<u8> = row.get(7);
        let sealed_mirror: Vec<u8> = row.get(8);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let old_pk = composite_row_pk(&[&old_origin, &old_from, &old_to, kind.as_bytes()]);
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "graph_edges",
            &old_pk,
            &wrapped_key,
        )?;
        let (mirror, _): (GraphEdgeMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "graph_edges",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(
            old_lk,
            &old_origin,
            &old_from,
            &old_to,
            &kind,
            weight,
            &access,
        )?;

        let new_origin = lookup_value(
            ctx.current_lk,
            LookupDomain::GraphOrigin,
            mirror.origin.as_bytes(),
        );
        let new_from = lookup_value(
            ctx.current_lk,
            LookupDomain::GraphNode,
            mirror.from.as_bytes(),
        );
        let new_to = lookup_value(
            ctx.current_lk,
            LookupDomain::GraphNode,
            mirror.to.as_bytes(),
        );
        let new_access = access_lookups(ctx.current_lk, &mirror.access);
        let new_pk = composite_row_pk(&[&new_origin, &new_from, &new_to, kind.as_bytes()]);
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "graph_edges",
            &new_pk,
            &dk,
        )?;
        tx.execute(
            &update_sql,
            &[
                &new_origin,
                &new_from,
                &new_to,
                &cur,
                &new_access,
                &new_wrapped,
                &old_origin,
                &old_from,
                &old_to,
                &kind,
            ],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_index_atomic(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT name_lookup, epoch, generation, wrapped_key, sealed_mirror \
         FROM {s}.index_atomic WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY name_lookup ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.index_atomic \
         SET name_lookup = $1, epoch = $2, wrapped_key = $3 \
         WHERE name_lookup OPERATOR(pg_catalog.=) $4"
    );
    let mut count = 0u64;
    for row in rows {
        let old_name: Vec<u8> = row.get(0);
        let old_epoch = parse_epoch(row.get(1))?;
        let generation: i64 = row.get(2);
        let wrapped_key: Vec<u8> = row.get(3);
        let sealed_mirror: Vec<u8> = row.get(4);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "index_atomic",
            &old_name,
            &wrapped_key,
        )?;
        let (mirror, _): (IndexAtomicMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "index_atomic",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(old_lk, &old_name, generation)?;

        let new_name = lookup_value(
            ctx.current_lk,
            LookupDomain::IndexFile,
            mirror.name.as_bytes(),
        );
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "index_atomic",
            &new_name,
            &dk,
        )?;
        tx.execute(&update_sql, &[&new_name, &cur, &new_wrapped, &old_name])
            .await
            .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_index_files(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT name_lookup, size_bytes, chunk_count, epoch, deleted_at, \
                wrapped_key, sealed_name, sealed_mirror \
         FROM {s}.index_files WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY name_lookup ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    // `index_chunks.name_lookup` references `index_files(name_lookup) ON DELETE CASCADE` (without
    // `ON UPDATE CASCADE`). To honor `batch_limit` strictly even for large multi-chunk segments,
    // we create the target `index_files` row (`ON CONFLICT DO NOTHING`), move at most `remaining`
    // chunks in `chunk_index` order (charging each chunk against the batch budget), and delete the
    // old `index_files` row + update `umbel_meta.index_files` only once zero chunks remain on the
    // old lookup (charging 1 row when budget remains).
    let insert_sql = format!(
        "INSERT INTO {s}.index_files \
         (name_lookup, size_bytes, chunk_count, epoch, deleted_at, wrapped_key, sealed_name, sealed_mirror) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
         ON CONFLICT (name_lookup) DO NOTHING"
    );
    let move_chunks_sql = format!(
        "UPDATE {s}.index_chunks SET name_lookup = $1, epoch = $2 \
         WHERE (name_lookup, chunk_index) IN ( \
             SELECT name_lookup, chunk_index FROM {s}.index_chunks \
             WHERE name_lookup OPERATOR(pg_catalog.=) $3 \
             ORDER BY chunk_index ASC LIMIT $4 FOR UPDATE \
         )"
    );
    let has_old_chunks_sql = format!(
        "SELECT EXISTS (SELECT 1 FROM {s}.index_chunks WHERE name_lookup OPERATOR(pg_catalog.=) $1)"
    );
    let delete_old_sql =
        format!("DELETE FROM {s}.index_files WHERE name_lookup OPERATOR(pg_catalog.=) $1");

    let mut count = 0u64;
    let mut remaining = limit;
    for row in rows {
        if remaining == 0 {
            break;
        }
        let old_name: Vec<u8> = row.get(0);
        let size_bytes: i64 = row.get(1);
        let chunk_count: i32 = row.get(2);
        let old_epoch = parse_epoch(row.get(3))?;
        let deleted_at: Option<i64> = row.get(4);
        let wrapped_key: Vec<u8> = row.get(5);
        let sealed_name: Vec<u8> = row.get(6);
        let sealed_mirror: Vec<u8> = row.get(7);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "index_files",
            &old_name,
            &wrapped_key,
        )?;
        let (mirror, _): (IndexFileMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "index_files",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(old_lk, &old_name, size_bytes, chunk_count, deleted_at)?;

        let new_name = lookup_value(
            ctx.current_lk,
            LookupDomain::IndexFile,
            mirror.name.as_bytes(),
        );
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "index_files",
            &new_name,
            &dk,
        )?;

        tx.execute(
            &insert_sql,
            &[
                &new_name,
                &size_bytes,
                &chunk_count,
                &cur,
                &deleted_at,
                &new_wrapped,
                &sealed_name,
                &sealed_mirror,
            ],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

        let chunk_budget = i64::try_from(remaining).unwrap_or(i64::MAX);
        let moved = tx
            .execute(
                &move_chunks_sql,
                &[&new_name, &cur, &old_name, &chunk_budget],
            )
            .await
            .map_err(|e| crate::error::map_pg_error(&e))?;
        count += moved;
        remaining = remaining.saturating_sub(moved);

        let still_has_chunks: bool = tx
            .query_one(&has_old_chunks_sql, &[&old_name])
            .await
            .map_err(|e| crate::error::map_pg_error(&e))?
            .get(0);
        if !still_has_chunks && remaining > 0 {
            tx.execute(&delete_old_sql, &[&old_name])
                .await
                .map_err(|e| crate::error::map_pg_error(&e))?;
            tx.execute(
                "UPDATE umbel_meta.index_files SET name_lookup = $1, epoch = $2 \
                 WHERE schema_name OPERATOR(pg_catalog.=) $3 AND name_lookup OPERATOR(pg_catalog.=) $4",
                &[&new_name, &cur, &s, &old_name],
            )
            .await
            .map_err(|e| crate::error::map_pg_error(&e))?;
            count += 1;
            remaining = remaining.saturating_sub(1);
        }
    }
    Ok(count)
}

async fn rewrap_memory_partitions(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT partition_id, epoch, access, wrapped_key, sealed_mirror \
         FROM {s}.memory_partitions WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY partition_id ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.memory_partitions \
         SET partition_id = $1, epoch = $2, access = $3, wrapped_key = $4 \
         WHERE partition_id OPERATOR(pg_catalog.=) $5"
    );
    let mut count = 0u64;
    for row in rows {
        let old_pid: Vec<u8> = row.get(0);
        let old_epoch = parse_epoch(row.get(1))?;
        let access: Vec<Vec<u8>> = row.get(2);
        let wrapped_key: Vec<u8> = row.get(3);
        let sealed_mirror: Vec<u8> = row.get(4);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "memory_partitions",
            &old_pid,
            &wrapped_key,
        )?;
        let (mirror, _): (MemoryPartitionMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "memory_partitions",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(old_lk, &old_pid, &access)?;

        let new_pid = partition_id_lookup(ctx.current_lk, &mirror.access);
        let new_access = access_lookups(ctx.current_lk, &mirror.access);
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "memory_partitions",
            &new_pid,
            &dk,
        )?;
        tx.execute(
            &update_sql,
            &[&new_pid, &cur, &new_access, &new_wrapped, &old_pid],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_memory_keys(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT record_lookup, partition_id, epoch, access, wrapped_key, sealed_mirror \
         FROM {s}.memory_keys WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY record_lookup ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.memory_keys \
         SET record_lookup = $1, partition_id = $2, epoch = $3, access = $4, wrapped_key = $5 \
         WHERE record_lookup OPERATOR(pg_catalog.=) $6"
    );
    let mut count = 0u64;
    for row in rows {
        let old_rec: Vec<u8> = row.get(0);
        let old_pid: Vec<u8> = row.get(1);
        let old_epoch = parse_epoch(row.get(2))?;
        let access: Vec<Vec<u8>> = row.get(3);
        let wrapped_key: Vec<u8> = row.get(4);
        let sealed_mirror: Vec<u8> = row.get(5);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "memory_keys",
            &old_rec,
            &wrapped_key,
        )?;
        let (mirror, _): (MemoryKeyMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "memory_keys",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(old_lk, &old_rec, &old_pid, &access)?;

        let new_rec = lookup_value(
            ctx.current_lk,
            LookupDomain::MemoryRecord,
            mirror.record_id.as_bytes(),
        );
        let new_pid = partition_id_lookup(ctx.current_lk, &mirror.access);
        let new_access = access_lookups(ctx.current_lk, &mirror.access);
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "memory_keys",
            &new_rec,
            &dk,
        )?;
        tx.execute(
            &update_sql,
            &[
                &new_rec,
                &new_pid,
                &cur,
                &new_access,
                &new_wrapped,
                &old_rec,
            ],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_memory_changes(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT rev, kind, epoch, record_lookup, record_version, owner_lookup, trace_id, \
                at, bytes, access, wrapped_key, sealed_mirror \
         FROM {s}.memory_changes WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY rev ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.memory_changes \
         SET record_lookup = $1, owner_lookup = $2, epoch = $3, access = $4, wrapped_key = $5 \
         WHERE rev OPERATOR(pg_catalog.=) $6"
    );
    let mut count = 0u64;
    for row in rows {
        let rev: i64 = row.get(0);
        let kind: String = row.get(1);
        let old_epoch = parse_epoch(row.get(2))?;
        let old_rec: Vec<u8> = row.get(3);
        let rec_ver: i64 = row.get(4);
        let old_owner: Vec<u8> = row.get(5);
        let trace_id: Option<String> = row.get(6);
        let at: i64 = row.get(7);
        let bytes: i64 = row.get(8);
        let access: Vec<Vec<u8>> = row.get(9);
        let wrapped_key: Vec<u8> = row.get(10);
        let sealed_mirror: Vec<u8> = row.get(11);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let pk = rev.to_be_bytes();
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "memory_changes",
            &pk,
            &wrapped_key,
        )?;
        let (mirror, _): (MemoryChangeMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "memory_changes",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(
            old_lk,
            rev,
            &kind,
            &old_rec,
            rec_ver,
            &old_owner,
            trace_id.as_deref(),
            at,
            bytes,
            &access,
        )?;

        let new_rec = lookup_value(
            ctx.current_lk,
            LookupDomain::MemoryRecord,
            mirror.record_id.as_bytes(),
        );
        let new_owner = lookup_value(ctx.current_lk, LookupDomain::Owner, mirror.owner.as_bytes());
        let new_access = access_lookups(ctx.current_lk, &mirror.access);
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "memory_changes",
            &pk,
            &dk,
        )?;
        tx.execute(
            &update_sql,
            &[&new_rec, &new_owner, &cur, &new_access, &new_wrapped, &rev],
        )
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_memory_markers(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT record_lookup, kind, epoch, created_at, trace_id, wrapped_key, sealed_mirror \
         FROM {s}.memory_markers WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY record_lookup ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.memory_markers \
         SET record_lookup = $1, epoch = $2, wrapped_key = $3 \
         WHERE record_lookup OPERATOR(pg_catalog.=) $4"
    );
    let mut count = 0u64;
    for row in rows {
        let old_rec: Vec<u8> = row.get(0);
        let kind: String = row.get(1);
        let old_epoch = parse_epoch(row.get(2))?;
        let created_at: i64 = row.get(3);
        let trace_id: Option<String> = row.get(4);
        let wrapped_key: Vec<u8> = row.get(5);
        let sealed_mirror: Vec<u8> = row.get(6);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "memory_markers",
            &old_rec,
            &wrapped_key,
        )?;
        let (mirror, _): (MemoryMarkerMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "memory_markers",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(old_lk, &old_rec, &kind, created_at, trace_id.as_deref())?;

        let new_rec = lookup_value(
            ctx.current_lk,
            LookupDomain::MemoryRecord,
            mirror.record_id.as_bytes(),
        );
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "memory_markers",
            &new_rec,
            &dk,
        )?;
        tx.execute(&update_sql, &[&new_rec, &cur, &new_wrapped, &old_rec])
            .await
            .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_memory_erase_requests(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT request_id, target_lookup, plan_hash, epoch, created_at, expires_at, \
                wrapped_key, sealed_mirror \
         FROM {s}.memory_erase_requests WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY request_id ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.memory_erase_requests \
         SET target_lookup = $1, epoch = $2, wrapped_key = $3 \
         WHERE request_id OPERATOR(pg_catalog.=) $4"
    );
    let mut count = 0u64;
    for row in rows {
        let request_id: String = row.get(0);
        let old_target: Vec<u8> = row.get(1);
        let plan_hash: Vec<u8> = row.get(2);
        let old_epoch = parse_epoch(row.get(3))?;
        let created_at: i64 = row.get(4);
        let expires_at: i64 = row.get(5);
        let wrapped_key: Vec<u8> = row.get(6);
        let sealed_mirror: Vec<u8> = row.get(7);

        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "memory_erase_requests",
            request_id.as_bytes(),
            &wrapped_key,
        )?;
        let (mirror, _): (MemoryEraseRequestMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "memory_erase_requests",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(
            old_lk,
            &request_id,
            &old_target,
            &plan_hash,
            created_at,
            expires_at,
        )?;

        let new_target = lookup_value(
            ctx.current_lk,
            LookupDomain::Owner,
            mirror.target.as_bytes(),
        );
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "memory_erase_requests",
            request_id.as_bytes(),
            &dk,
        )?;
        tx.execute(&update_sql, &[&new_target, &cur, &new_wrapped, &request_id])
            .await
            .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

async fn rewrap_memory_erasure_outbox(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    let s = ctx.schema.as_str();
    let cur =
        i64::try_from(ctx.current_epoch).map_err(|_| StoreError::invalid("epoch overflow"))?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "SELECT seq, instance_id, epoch, created_at, swept_at, wrapped_key, sealed_mirror \
         FROM {s}.memory_erasure_outbox WHERE epoch OPERATOR(pg_catalog.<) $1 \
         ORDER BY seq ASC LIMIT $2 FOR UPDATE"
    );
    let rows = tx
        .query(&sql, &[&cur, &lim])
        .await
        .map_err(|e| crate::error::map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.memory_erasure_outbox \
         SET epoch = $1, wrapped_key = $2 \
         WHERE seq OPERATOR(pg_catalog.=) $3"
    );
    let mut count = 0u64;
    for row in rows {
        let seq: i64 = row.get(0);
        let instance_id: String = row.get(1);
        let old_epoch = parse_epoch(row.get(2))?;
        let created_at: i64 = row.get(3);
        let swept_at: Option<i64> = row.get(4);
        let wrapped_key: Vec<u8> = row.get(5);
        let sealed_mirror: Vec<u8> = row.get(6);

        let (old_ek, _) = ctx.old_keys(old_epoch)?;
        let pk = seq.to_be_bytes();
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "memory_erasure_outbox",
            &pk,
            &wrapped_key,
        )?;
        let (mirror, _): (MemoryErasureOutboxMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "memory_erasure_outbox",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(seq, &instance_id, created_at, swept_at)?;

        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "memory_erasure_outbox",
            &pk,
            &dk,
        )?;
        tx.execute(&update_sql, &[&cur, &new_wrapped, &seq])
            .await
            .map_err(|e| crate::error::map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

fn parse_epoch(raw: i64) -> Result<u64, StoreError> {
    u64::try_from(raw).map_err(|_| StoreError::Corrupt(format!("negative row epoch {raw}")))
}
