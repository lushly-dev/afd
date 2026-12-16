//! Testkit-only cross-schema key-carrying helper for conformance `Hooks::carry_keys`.
//!
//! In production `store-restore`, restoring into the same space uses the same schema name and
//! keyring epochs so `import()` unwraps `ArchiveMemoryKey::Wrapped` directly. In the conformance
//! harness (`tests/it/conformance.rs`), each temporary space directory gets a distinct random
//! schema name to isolate parallel cases in one shared PostgreSQL cluster; `carry_keys` copies the
//! source schema's epoch keys into the target schema, rewraps the target's non-memory-unit rows
//! from its fresh epoch key to the copied epoch key, and binds any pending memory rows preserving
//! exact wrapped keys and sealed blobs. The hook now runs before `import()` on an empty target
//! (#4539 row 26, D251: an import without its keys is refused), so it finds pending rows only in
//! tests that seed them through `PgSpaceAdmin::import_allowing_pending`.

use std::collections::HashMap;

use tokio_postgres::Transaction;
use umbel_store::StoreError;

use crate::documents::insert_sealed_change;
use crate::documents_codec::{
    CHANGE_FULL_SELECT, DOC_FULL_SELECT, RECORD_FULL_SELECT, open_change_full, open_document_full,
    open_record_full, seal_change_row, seal_document_row, seal_record_row,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::graph::{
    GRAPH_EDGE_SELECT, GRAPH_NODE_SELECT, insert_sealed_graph_edge, insert_sealed_graph_node,
    open_graph_edge_row, open_graph_node_row, seal_graph_edge_row, seal_graph_node_row,
};
use crate::index::codec::{
    INDEX_ATOMIC_SELECT, INDEX_FILES_SELECT, open_index_atomic_row, open_index_file_row,
    seal_index_atomic_row,
};
#[cfg(feature = "testkit")]
use crate::keyring::PostgresKeyring;
use crate::lane::codec::{
    DOC_STANDING_SELECT, RECORD_CHARGE_SELECT, RECORD_DECISION_SELECT, RECORD_EVIDENCE_SELECT,
    RECORD_LANE_SELECT, RECORD_VECTOR_SELECT, insert_record_decision, open_doc_standing_row,
    open_record_charge_row, open_record_decision_row, open_record_evidence_row,
    open_record_lane_row, open_record_vector_row, upsert_doc_standing, write_lane_charge,
    write_lane_evidence, write_lane_keys, write_lane_terms, write_lane_vector,
};
use crate::lane::rotation::retokenize_texts;
use crate::seal::{
    EpochKey, LookupDomain, LookupKey, access_lookups, derive_space_lookup_key, lookup_value,
    wrap_data_key,
};
use crate::space::{EpochKeyMap, PgSpaceContext};
use crate::tx::{TxMode, begin_space_write_tx};

use super::archive::bind_pending_memory_rows;
use super::codec::{
    CHANGE_SELECT, MARKER_SELECT, OUTBOX_SELECT, epoch_to_i64, open_marker_row,
    open_memory_change_row, open_outbox_row, seal_marker_row, seal_memory_change_row,
    seal_outbox_row,
};
use super::write::{insert_sealed_marker, insert_sealed_memory_change};

/// Test-only alias accepting an explicit [`PostgresKeyring`] reference (for existing
/// `store-postgres` conformance tests).
#[cfg(feature = "testkit")]
pub fn carry_memory_keys_after_import(
    _pg_keyring: &PostgresKeyring,
    source_ctx: &PgSpaceContext,
    target_ctx: &PgSpaceContext,
) -> Result<(), StoreError> {
    carry_memory_keys_between_schemas(source_ctx, target_ctx)
}

/// Copy `source_ctx`'s live epoch keys to `target_ctx` via the keyring backend (`postgres` or
/// `files`), rewrap `target_ctx`'s non-memory-unit rows under `source_ctx`'s current epoch key,
/// and bind pending memory rows.
///
/// Used by conformance `Hooks::carry_keys` in `store-certify` and `store-postgres` tests.
///
/// # Errors
/// Keyring, database, or sealing errors.
pub fn carry_memory_keys_between_schemas(
    source_ctx: &PgSpaceContext,
    target_ctx: &PgSpaceContext,
) -> Result<(), StoreError> {
    let src_head = source_ctx.read_head_hint()?;
    let tgt_head = target_ctx.read_head_hint()?;

    let old_epoch = tgt_head.current_epoch;
    let old_ek = target_ctx.keyring().epoch_key(
        target_ctx.backend_id(),
        target_ctx.schema().as_str(),
        old_epoch,
    )?;
    let old_lk = derive_space_lookup_key(&old_ek, target_ctx.space_id(), old_epoch);
    let mut old_keys: EpochKeyMap = HashMap::new();
    old_keys.insert(old_epoch, (old_ek.clone(), old_lk));

    // Retire and remove the target scratch schema's initial epochs before copying source's live
    // epoch keys so `epoch_copy_batch` never needs overwrite privileges on existing rows (#4010).
    for &ep in &tgt_head.live_epochs {
        target_ctx.keyring().backend().mark_epoch_retired(
            target_ctx.backend_id(),
            target_ctx.schema().as_str(),
            ep,
        )?;
        match target_ctx.keyring().destroy_epoch_key(
            target_ctx.backend_id(),
            target_ctx.schema().as_str(),
            ep,
        ) {
            Ok(_) | Err(StoreError::EpochMissing { .. }) => {}
            Err(err) => return Err(err),
        }
    }

    // Copy source's live epoch keys into target's schema via the shared keyring backend.
    source_ctx.keyring().copy_epoch_keys(
        source_ctx.backend_id(),
        source_ctx.schema().as_str(),
        target_ctx.schema().as_str(),
        &src_head.live_epochs,
    )?;
    target_ctx.keyring().evict_epochs(
        target_ctx.backend_id(),
        target_ctx.schema().as_str(),
        &src_head.live_epochs,
    );
    let _ = target_ctx.keyring().force_refresh();

    // Build target's new EpochKeyMap from the copied keys.
    let mut new_keys: EpochKeyMap = HashMap::with_capacity(src_head.live_epochs.len());
    for &ep in &src_head.live_epochs {
        let ek = source_ctx.keyring().epoch_key(
            source_ctx.backend_id(),
            source_ctx.schema().as_str(),
            ep,
        )?;
        let lk = derive_space_lookup_key(&ek, target_ctx.space_id(), ep);
        new_keys.insert(ep, (ek, lk));
    }

    let new_cur_ep = src_head.current_epoch;
    let new_live_epochs = src_head.live_epochs.clone();
    let pool = target_ctx.pool().inner().clone();
    let schema = target_ctx.schema().clone();
    let space_id = target_ctx.space_id().to_owned();

    target_ctx.pool().runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let (tx, _) = begin_space_write_tx(&mut client, &schema, TxMode::Admin).await?;
        let s = schema.as_str();
        let (new_ek, new_lk) = new_keys
            .get(&new_cur_ep)
            .ok_or(StoreError::EpochMissing { epoch: new_cur_ep })?;

        rewrap_imported_non_memory_tables(
            &tx, &schema, &space_id, &old_keys, new_cur_ep, new_ek, new_lk,
        )
        .await?;

        // Drop old-epoch temporary `memory_partitions` rows before binding memory rows.
        tx.execute(&format!("DELETE FROM {s}.memory_partitions"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;

        bind_pending_memory_rows(
            &tx, s, &space_id, &old_keys, old_epoch, new_cur_ep, new_ek, new_lk, &new_keys,
        )
        .await?;

        let cur_i64 = epoch_to_i64(new_cur_ep)?;
        let live_i64: Vec<i64> = new_live_epochs
            .iter()
            .map(|&e| epoch_to_i64(e))
            .collect::<Result<_, _>>()?;
        tx.execute(
            &format!(
                "UPDATE {s}.head SET current_epoch = $1, live_epochs = $2 \
                 WHERE id OPERATOR(pg_catalog.=) 1"
            ),
            &[&cur_i64, &live_i64],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(())
    })?;
    target_ctx.id_cache().clear();
    Ok(())
}

async fn rewrap_imported_non_memory_tables(
    tx: &Transaction<'_>,
    schema: &crate::schema::SchemaName,
    space_id: &str,
    old_keys: &EpochKeyMap,
    new_ep: u64,
    new_ek: &EpochKey,
    new_lk: &LookupKey,
) -> Result<(), StoreError> {
    let s = schema.as_str();

    // 1. documents
    let doc_rows = tx
        .query(&format!("SELECT {DOC_FULL_SELECT} FROM {s}.documents"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !doc_rows.is_empty() {
        let mut rebuilt = Vec::with_capacity(doc_rows.len());
        for row in doc_rows {
            let (doc, opened) = open_document_full(&row, space_id, old_keys)?;
            rebuilt.push(seal_document_row(
                space_id,
                new_ep,
                new_ek,
                new_lk,
                &doc.write,
                doc.rev,
                opened.meta.held_hash,
                opened.meta.own,
            )?);
        }
        tx.execute(&format!("DELETE FROM {s}.documents"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rebuilt {
            tx.execute(
                &format!(
                    "INSERT INTO {s}.documents \
                     (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, flags, \
                      padded_size, updated_at, trace_id, access, wrapped_key, sealed_id, \
                      sealed_body, sealed_meta, sealed_mirror) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)"
                ),
                &[
                    &r.id_lookup,
                    &r.rev_i64,
                    &r.epoch_i64,
                    &r.collection,
                    &r.doc_type,
                    &r.status,
                    &r.sensitivity,
                    &r.flags,
                    &r.padded_size,
                    &r.updated_at,
                    &r.trace_id,
                    &r.access,
                    &r.wrapped_key,
                    &r.sealed_id,
                    &r.sealed_body,
                    &r.sealed_meta,
                    &r.sealed_mirror,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
    }

    // 2. records — update IN PLACE by `rec_uid` so `record_lane.rec_uid` FK never cascades.
    let rec_rows = tx
        .query(
            &format!("SELECT {RECORD_FULL_SELECT}, rec_uid FROM {s}.records"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in rec_rows {
        let (rec, _, meta, _, _) = open_record_full(&row, space_id, old_keys)?;
        let rec_uid: i64 = row.get(13);
        let r = seal_record_row(
            space_id,
            new_ep,
            new_ek,
            new_lk,
            &rec.ns,
            &rec.kind,
            &rec.id,
            rec.rev,
            &rec.content_hash,
            &rec.body,
            &rec.envelope,
            meta.standing,
        )?;
        tx.execute(
            &format!(
                "UPDATE {s}.records \
                 SET id_lookup = $1, rev = $2, epoch = $3, updated_at = $4, trace_id = $5, \
                     access = $6, wrapped_key = $7, sealed_id = $8, sealed_body = $9, \
                     sealed_meta = $10, sealed_mirror = $11 \
                 WHERE rec_uid OPERATOR(pg_catalog.=) $12"
            ),
            &[
                &r.id_lookup,
                &r.rev_i64,
                &r.epoch_i64,
                &r.updated_at,
                &r.trace_id,
                &r.access,
                &r.wrapped_key,
                &r.sealed_id,
                &r.sealed_body,
                &r.sealed_meta,
                &r.sealed_mirror,
                &rec_uid,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    // 3. changes
    let ch_rows = tx
        .query(
            &format!("SELECT {CHANGE_FULL_SELECT} FROM {s}.changes ORDER BY rev ASC"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !ch_rows.is_empty() {
        let mut rebuilt = Vec::with_capacity(ch_rows.len());
        for row in ch_rows {
            let (ch, mirror) = open_change_full(&row, space_id, old_keys)?;
            rebuilt.push(seal_change_row(
                space_id,
                new_ep,
                new_ek,
                new_lk,
                ch.rev,
                &mirror.kind,
                &ch.target,
                ch.content_hash,
                ch.trace_id,
                ch.principal,
                &umbel_store::memory::format_instant(mirror.at),
                &mirror.access,
            )?);
        }
        tx.execute(&format!("DELETE FROM {s}.changes"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rebuilt {
            insert_sealed_change(tx, schema, &r).await?;
        }
    }

    // 4. graph_nodes & graph_edges
    let node_rows = tx
        .query(
            &format!("SELECT {GRAPH_NODE_SELECT} FROM {s}.graph_nodes"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !node_rows.is_empty() {
        let mut rebuilt = Vec::with_capacity(node_rows.len());
        for row in node_rows {
            let opened = open_graph_node_row(&row, space_id, old_keys)?;
            rebuilt.push(seal_graph_node_row(
                space_id,
                new_ep,
                new_ek,
                new_lk,
                &opened.origin,
                &opened.node,
                &opened.access,
            )?);
        }
        tx.execute(&format!("DELETE FROM {s}.graph_nodes"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rebuilt {
            insert_sealed_graph_node(tx, schema, &r).await?;
        }
    }

    let edge_rows = tx
        .query(
            &format!("SELECT {GRAPH_EDGE_SELECT} FROM {s}.graph_edges"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !edge_rows.is_empty() {
        let mut rebuilt = Vec::with_capacity(edge_rows.len());
        for row in edge_rows {
            let opened = open_graph_edge_row(&row, space_id, old_keys)?;
            rebuilt.push(seal_graph_edge_row(
                space_id,
                new_ep,
                new_ek,
                new_lk,
                &opened.origin,
                &opened.edge,
                &opened.access,
            )?);
        }
        tx.execute(&format!("DELETE FROM {s}.graph_edges"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rebuilt {
            insert_sealed_graph_edge(tx, schema, &r).await?;
        }
    }

    // 5. memory_changes, memory_markers, memory_erasure_outbox
    let mch_rows = tx
        .query(
            &format!("SELECT {CHANGE_SELECT} FROM {s}.memory_changes ORDER BY rev ASC"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !mch_rows.is_empty() {
        let mut rebuilt = Vec::with_capacity(mch_rows.len());
        for row in mch_rows {
            let (ch, mirror, payload) = open_memory_change_row(&row, space_id, old_keys)?;
            rebuilt.push(seal_memory_change_row(
                space_id,
                new_ep,
                new_ek,
                new_lk,
                ch.rev,
                ch.kind,
                &ch.id,
                ch.record_version,
                &mirror.owner,
                ch.trace_id,
                ch.at,
                u64::try_from(mirror.bytes).unwrap_or(0),
                &mirror.access,
                &payload,
            )?);
        }
        tx.execute(&format!("DELETE FROM {s}.memory_changes"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rebuilt {
            insert_sealed_memory_change(tx, s, &r).await?;
        }
    }

    let mk_rows = tx
        .query(
            &format!("SELECT {MARKER_SELECT} FROM {s}.memory_markers"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !mk_rows.is_empty() {
        let mut rebuilt = Vec::with_capacity(mk_rows.len());
        for row in mk_rows {
            let (mirror, payload) = open_marker_row(&row, space_id, old_keys)?;
            rebuilt.push(seal_marker_row(
                space_id,
                new_ep,
                new_ek,
                new_lk,
                &mirror.record_id,
                &mirror.kind,
                mirror.created_at,
                mirror.trace_id,
                &payload,
            )?);
        }
        tx.execute(&format!("DELETE FROM {s}.memory_markers"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rebuilt {
            insert_sealed_marker(tx, s, &r).await?;
        }
    }

    let ob_rows = tx
        .query(
            &format!("SELECT {OUTBOX_SELECT} FROM {s}.memory_erasure_outbox"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !ob_rows.is_empty() {
        let mut rebuilt = Vec::with_capacity(ob_rows.len());
        for row in ob_rows {
            let (mirror, payload) = open_outbox_row(&row, space_id, old_keys)?;
            rebuilt.push(seal_outbox_row(
                space_id,
                new_ep,
                new_ek,
                mirror.seq,
                &mirror.instance_id,
                mirror.created_at,
                mirror.swept_at,
                &payload,
            )?);
        }
        tx.execute(&format!("DELETE FROM {s}.memory_erasure_outbox"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for r in rebuilt {
            tx.execute(
                &format!(
                    "INSERT INTO {s}.memory_erasure_outbox \
                     (seq, instance_id, epoch, created_at, swept_at, wrapped_key, sealed_notice, sealed_mirror) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)"
                ),
                &[
                    &r.seq,
                    &r.instance_id,
                    &r.epoch_i64,
                    &r.created_at,
                    &r.swept_at,
                    &r.wrapped_key,
                    &r.sealed_notice,
                    &r.sealed_mirror,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
    }

    let new_ep_i64 = epoch_to_i64(new_ep)?;
    let ia_rows = tx
        .query(
            &format!("SELECT {INDEX_ATOMIC_SELECT} FROM {s}.index_atomic"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !ia_rows.is_empty() {
        let mut rebuilt = Vec::with_capacity(ia_rows.len());
        for row in ia_rows {
            let generation: i64 = row.get(2);
            let opened = open_index_atomic_row(&row, space_id, old_keys)?;
            let sealed = seal_index_atomic_row(
                new_ek,
                new_lk,
                space_id,
                new_ep,
                &opened.name,
                generation,
                &opened.bytes,
            )?;
            rebuilt.push((generation, sealed));
        }
        tx.execute(&format!("DELETE FROM {s}.index_atomic"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for (generation, r) in rebuilt {
            tx.execute(
                &format!(
                    "INSERT INTO {s}.index_atomic \
                     (name_lookup, epoch, generation, wrapped_key, sealed_name, sealed_bytes, sealed_mirror) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7)"
                ),
                &[
                    &r.name_lookup,
                    &new_ep_i64,
                    &generation,
                    &r.wrapped_key,
                    &r.sealed_name,
                    &r.sealed_bytes,
                    &r.sealed_mirror,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
    }

    let if_rows = tx
        .query(
            &format!("SELECT {INDEX_FILES_SELECT} FROM {s}.index_files"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in if_rows {
        let opened = open_index_file_row(&row, space_id, old_keys)?;
        let new_lookup = lookup_value(new_lk, LookupDomain::IndexFile, opened.name.as_bytes());
        let new_wk = wrap_data_key(
            new_ek,
            space_id,
            new_ep,
            "index_files",
            &new_lookup,
            &opened.data_key,
        )?;
        tx.execute(
            &format!(
                "UPDATE {s}.index_files \
                 SET name_lookup = $1, epoch = $2, wrapped_key = $3 \
                 WHERE name_lookup OPERATOR(pg_catalog.=) $4"
            ),
            &[&new_lookup, &new_ep_i64, &new_wk, &opened.name_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        tx.execute(
            &format!(
                "UPDATE {s}.index_chunks \
                 SET name_lookup = $1, epoch = $2 \
                 WHERE name_lookup OPERATOR(pg_catalog.=) $3"
            ),
            &[&new_lookup, &new_ep_i64, &opened.name_lookup],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    // 7. doc_standing
    let ds_rows = tx
        .query(
            &format!("SELECT {DOC_STANDING_SELECT} FROM {s}.doc_standing"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !ds_rows.is_empty() {
        let mut attests = Vec::with_capacity(ds_rows.len());
        for row in ds_rows {
            attests.push(open_doc_standing_row(&row, space_id, old_keys)?.attest);
        }
        tx.execute(&format!("DELETE FROM {s}.doc_standing"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        let empty_keys = HashMap::new();
        for attest in attests {
            upsert_doc_standing(
                tx,
                schema,
                space_id,
                new_ep,
                new_ek,
                new_lk,
                &[],
                &empty_keys,
                &attest,
            )
            .await?;
        }
    }

    // 8. record_lane + record_terms + record_keys
    let lane_rows = tx
        .query(
            &format!("SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane ORDER BY lane ASC"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in lane_rows {
        let opened = open_record_lane_row(&row, space_id, old_keys)?;
        let lane = opened.mirror.lane;
        let new_id_lookup =
            lookup_value(new_lk, LookupDomain::RecordId, opened.mirror.id.as_bytes());
        let new_digest_lookup = opened
            .mirror
            .match_digest
            .as_ref()
            .map(|d| lookup_value(new_lk, LookupDomain::LaneMatchDigest, d));
        let new_access = access_lookups(new_lk, &opened.mirror.access);
        let pk_bytes = lane.to_be_bytes();
        let new_wrapped = wrap_data_key(
            new_ek,
            space_id,
            new_ep,
            "record_lane",
            &pk_bytes,
            &opened.dk,
        )?;
        tx.execute(
            &format!(
                "UPDATE {s}.record_lane \
                 SET id_lookup = $1, epoch = $2, match_digest_lookup = $3, \
                     access = $4, wrapped_key = $5 \
                 WHERE lane OPERATOR(pg_catalog.=) $6"
            ),
            &[
                &new_id_lookup,
                &new_ep_i64,
                &new_digest_lookup,
                &new_access,
                &new_wrapped,
                &lane,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

        let terms = retokenize_texts(&opened.payload.texts);
        let _ = write_lane_terms(
            tx,
            schema,
            &opened.mirror.ns,
            &opened.mirror.kind,
            lane,
            new_ep,
            new_lk,
            &opened.mirror.access,
            &terms,
            false,
        )
        .await?;
        write_lane_keys(
            tx,
            schema,
            &opened.mirror.ns,
            &opened.mirror.kind,
            lane,
            new_ep,
            new_lk,
            &opened.mirror.access,
            &opened.payload.keys,
        )
        .await?;
    }

    // 9. record_vectors
    let vec_rows = tx
        .query(
            &format!("SELECT {RECORD_VECTOR_SELECT} FROM {s}.record_vectors"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in vec_rows {
        let opened = open_record_vector_row(&row, space_id, old_keys)?;
        write_lane_vector(
            tx,
            schema,
            space_id,
            new_ep,
            new_ek,
            new_lk,
            opened.mirror.lane,
            &opened.mirror.model,
            &opened.vector_bytes,
            &opened.mirror.access,
        )
        .await?;
    }

    // 10. record_evidence
    let ev_rows = tx
        .query(
            &format!("SELECT {RECORD_EVIDENCE_SELECT} FROM {s}.record_evidence"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in ev_rows {
        let opened = open_record_evidence_row(&row, space_id, old_keys)?;
        write_lane_evidence(
            tx,
            schema,
            space_id,
            new_ep,
            new_ek,
            new_lk,
            opened.mirror.lane,
            &opened.mirror.access,
            &opened.payload,
        )
        .await?;
    }

    // 11. record_charges
    let charge_rows = tx
        .query(
            &format!("SELECT {RECORD_CHARGE_SELECT} FROM {s}.record_charges"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in charge_rows {
        let opened = open_record_charge_row(&row, space_id, old_keys)?;
        write_lane_charge(
            tx,
            schema,
            space_id,
            new_ep,
            new_ek,
            new_lk,
            opened.mirror.lane,
            &opened.mirror.ns,
            &opened.mirror.kind,
            Some(&opened.mirror.principal),
            opened.mirror.postings,
        )
        .await?;
    }

    // 12. record_decisions
    let dec_rows = tx
        .query(
            &format!("SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions ORDER BY seq ASC"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !dec_rows.is_empty() {
        let mut rebuilt = Vec::with_capacity(dec_rows.len());
        for row in dec_rows {
            rebuilt.push(open_record_decision_row(&row, space_id, old_keys)?);
        }
        tx.execute(&format!("DELETE FROM {s}.record_decisions"), &[])
            .await
            .map_err(|e| map_pg_error(&e))?;
        for opened in rebuilt {
            insert_record_decision(
                tx,
                schema,
                space_id,
                new_ep,
                new_ek,
                new_lk,
                opened.mirror.seq,
                &opened.mirror.ns,
                &opened.mirror.kind,
                &opened.mirror.access,
                &opened.payload,
            )
            .await?;
        }
    }

    Ok(())
}
