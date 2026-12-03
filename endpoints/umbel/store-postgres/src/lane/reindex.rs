//! `reindex_records` (records host specification, section 12.1): chunked, generation-fenced lane
//! rebuild from `records`, followed by optional batch-64 vector embedding outside long write
//! transactions.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value as Json;
use umbel_store::lane::{LaneLimits, MAX_MATCH_TEXTS, RecordDecl, ReindexReport, extract};
use umbel_store::{
    EmbedError, Embedder, MemoryFlag, Rev, StoreError, canonical_json, record_target, unit_vector,
};

use crate::documents_codec::{
    CHANGE_FULL_SELECT, RECORD_FULL_SELECT, open_change_full, open_record_full,
};
use crate::error::{map_pg_error, map_pool_error};
use crate::lane::archive::{
    materialize_legacy_standing, preserve_legacy_decisions_and_clear_standing,
};
use crate::lane::codec::{
    RECORD_LANE_SELECT, RecordLaneInput, insert_record_lane, open_record_lane_row,
    update_record_lane, write_lane_charge, write_lane_keys, write_lane_terms, write_lane_vector,
};
use crate::lane::rotation::{
    move_lane_unit_to_epoch, resync_lane_dependents_access, resync_record_decisions_access,
};
use crate::lane::status::lane_status_impl;
use crate::lane::write::find_lane_row;
use crate::lane::{encode_vector, next_lane_id, require_ready};
use crate::seal::{LookupDomain, canonical_access_tokens};
use crate::space::{MAX_EPOCH_RETRIES, PgSpaceContext, many_epoch_lookups, sorted_epochs};
use crate::tx::{TxAccess, TxMode, begin_read_tx};

const CHUNK_YIELD: Duration = Duration::from_millis(5);

#[derive(Default)]
struct RebuildCounts {
    records: u64,
    unindexed: u64,
    wordings_changed: u64,
}

enum ChunkOutcome {
    Done,
    Superseded,
}

/// `DocumentStore::reindex_records` (section 12.1).
pub(crate) fn reindex_records_impl(
    ctx: &PgSpaceContext,
    limits: LaneLimits,
    ns: &str,
    decl: &RecordDecl,
    scan: &dyn Fn(&str) -> Vec<MemoryFlag>,
    embedder: Option<&dyn Embedder>,
    vectors_only: bool,
) -> Result<ReindexReport, StoreError> {
    umbel_store::blocking::check()?;
    decl.check()?;

    if vectors_only {
        let status = lane_status_impl(ctx, ns, decl)?;
        let (vectors_written, vectors_removed, superseded) =
            reindex_vectors(ctx, ns, decl, embedder, None)?;
        return Ok(ReindexReport {
            records: status.records,
            unindexed: status.unindexed,
            wordings_changed: 0,
            superseded,
            vectors_written,
            vectors_removed,
        });
    }

    // Step 1.1: mark kind stale and bump generation.
    let generation = begin_rebuild(ctx, ns, decl)?;

    // Step 1.2: read all record ids of `(ns, kind)` in UTF-8 byte order and recover first-put
    // `(rev, at)` from `changes` if any record lacks a lane row.
    let (all_ids, first_puts) = collect_records_and_first_puts(ctx, ns, &decl.kind)?;

    // Step 1.3: rebuild in chunks of `limits.reindex_chunk.max(1)`.
    let chunk_size = limits.reindex_chunk.max(1);
    let mut counts = RebuildCounts::default();
    let mut superseded = false;
    let total_chunks = all_ids.chunks(chunk_size).len();
    for (idx, id_chunk) in all_ids.chunks(chunk_size).enumerate() {
        match rebuild_chunk(
            ctx,
            ns,
            decl,
            scan,
            &first_puts,
            generation,
            id_chunk,
            &mut counts,
        )? {
            ChunkOutcome::Done => {
                if idx + 1 < total_chunks {
                    std::thread::sleep(CHUNK_YIELD);
                }
            }
            ChunkOutcome::Superseded => {
                superseded = true;
                break;
            }
        }
    }

    // Step 1.4: clear stale mark and recompute `record_kinds.postings` only if generation holds.
    let cleared = !superseded && end_rebuild(ctx, ns, decl, generation)?;

    // Step 2: optional vector embedding outside long write transactions.
    let (vectors_written, vectors_removed, vec_superseded) = if cleared {
        reindex_vectors(ctx, ns, decl, embedder, Some(generation))?
    } else {
        (0, 0, false)
    };

    Ok(ReindexReport {
        records: counts.records,
        unindexed: counts.unindexed,
        wordings_changed: counts.wordings_changed,
        superseded: !cleared || vec_superseded,
        vectors_written,
        vectors_removed,
    })
}

fn begin_rebuild(ctx: &PgSpaceContext, ns: &str, decl: &RecordDecl) -> Result<i64, StoreError> {
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let ns_owned = ns.to_owned();
    let kind_owned = decl.kind.clone();
    let hash_owned = decl.hash().as_str().to_owned();
    let decl_json = canonical_json(&decl.to_json());

    let ctx_c = ctx.clone();
    ctx.pool.runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let (tx, _head) = ctx_c
            .begin_space_write_tx(&mut client, TxMode::Derivation)
            .await?;
        let s = schema.as_str();
        let gen_id: i64 = tx
            .query_one(
                &format!(
                    "INSERT INTO {s}.record_kinds \
                     (ns, kind, decl_hash, decl_json, stale, generation, postings, updated_rev) \
                     VALUES ($1, $2, $3, $4, true, 1, 0, 0) \
                     ON CONFLICT (ns, kind) DO UPDATE SET \
                      decl_hash = CASE WHEN {s}.record_kinds.decl_json OPERATOR(pg_catalog.=) '' \
                                       THEN EXCLUDED.decl_hash \
                                       ELSE {s}.record_kinds.decl_hash END, \
                      decl_json = CASE WHEN {s}.record_kinds.decl_json OPERATOR(pg_catalog.=) '' \
                                       THEN EXCLUDED.decl_json \
                                       ELSE {s}.record_kinds.decl_json END, \
                      stale = true, \
                      generation = {s}.record_kinds.generation OPERATOR(pg_catalog.+) 1 \
                     RETURNING generation"
                ),
                &[&ns_owned, &kind_owned, &hash_owned, &decl_json],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(gen_id)
    })
}

type FirstPutsMap = BTreeMap<String, (Rev, String)>;
type EmbedBatchItem = (i64, [u8; 32], String, Vec<String>);

fn collect_records_and_first_puts(
    ctx: &PgSpaceContext,
    ns: &str,
    kind: &str,
) -> Result<(Vec<String>, FirstPutsMap), StoreError> {
    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let ns_owned = ns.to_owned();
    let kind_owned = kind.to_owned();
    let prefix = record_target(ns, kind, "");

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let ns_c = ns_owned.clone();
        let kind_c = kind_owned.clone();
        let prefix_c = prefix.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let ctx_c = ctx.clone();

        type Output = (Vec<String>, BTreeMap<String, (Rev, String)>);
        let outcome: Result<Output, Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Derivation, true).await?;
            let head = ctx_c.check_readable_head_auth(&tx).await?;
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
            let rec_rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                         WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                    ),
                    &[&ns_c, &kind_c],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut ids = Vec::with_capacity(rec_rows.len());
            for row in rec_rows {
                let (rec, _, _, _, _) = open_record_full(&row, &space_c, &keys_c)?;
                ids.push(rec.id);
            }
            ids.sort();

            let lane_rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                         WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                    ),
                    &[&ns_c, &kind_c],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut existing_lanes = HashSet::with_capacity(lane_rows.len());
            for row in lane_rows {
                let opened = open_record_lane_row(&row, &space_c, &keys_c)?;
                existing_lanes.insert(opened.mirror.id);
            }

            let needs_first = ids.iter().any(|id| !existing_lanes.contains(id));
            let mut first = BTreeMap::new();
            if needs_first {
                let ch_rows = tx
                    .query(
                        &format!(
                            "SELECT {CHANGE_FULL_SELECT} FROM {s}.changes \
                             WHERE kind OPERATOR(pg_catalog.=) 'record' \
                             ORDER BY rev ASC"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                for row in ch_rows {
                    let (change, _) = open_change_full(&row, &space_c, &keys_c)?;
                    if let Some(id) = change.target.strip_prefix(&prefix_c) {
                        first
                            .entry(id.to_owned())
                            .or_insert_with(|| (change.rev, change.at));
                    }
                }
            }

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok((ids, first)))
        })?;

        match outcome {
            Ok(out) => return Ok(out),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded = keys.keys().copied().collect();
                preloaded.sort_unstable();
            }
        }
    }
    Err(StoreError::Busy)
}

#[allow(clippy::too_many_arguments)]
fn rebuild_chunk(
    ctx: &PgSpaceContext,
    ns: &str,
    decl: &RecordDecl,
    scan: &dyn Fn(&str) -> Vec<MemoryFlag>,
    first_puts: &BTreeMap<String, (Rev, String)>,
    generation: i64,
    id_chunk: &[String],
    counts: &mut RebuildCounts,
) -> Result<ChunkOutcome, StoreError> {
    // 1. Read the chunk's current `records` rows and run `extract` + `scan` BEFORE starting the
    //    write transaction so an unwinding `scan` panic leaves this chunk completely unwritten
    //    and leaves the kind stale.
    let hint = ctx.read_head_hint()?;
    let mut needed = hint.live_epochs;
    if !needed.contains(&hint.current_epoch) {
        needed.push(hint.current_epoch);
    }
    let mut keys = ctx.preload_epochs(&needed)?;

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let ns_owned = ns.to_owned();
    let decl_owned = decl.clone();
    let chunk_vec: Vec<String> = id_chunk.to_vec();

    // Load records in a short read snapshot to run `scan` cleanly on the caller thread.
    struct LoadedRec {
        rec_uid: i64,
        id: String,
        rev: Rev,
        body: Json,
        observed_at: String,
        principal: Option<String>,
        access: Vec<String>,
        legacy_standing: Option<Json>,
    }

    let mut loaded_recs: Option<Vec<LoadedRec>> = None;
    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let ns_c = ns_owned.clone();
        let kind_c = decl_owned.kind.clone();
        let ids_c = chunk_vec.clone();
        let keys_c = keys.clone();
        let ctx_c = ctx.clone();

        let outcome: Result<Option<Vec<LoadedRec>>, Vec<u64>> =
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Derivation, true).await?;
                let head = ctx_c.check_readable_head_auth(&tx).await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !keys_c.contains_key(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }

                let s = schema_c.as_str();
                let current_gen: Option<i64> = tx
                    .query_opt(
                        &format!(
                            "SELECT generation FROM {s}.record_kinds \
                             WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                        ),
                        &[&ns_c, &kind_c],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .map(|r| r.get(0));
                if current_gen != Some(generation) {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(Ok(None));
                }

                let lookups = many_epoch_lookups(
                    LookupDomain::RecordId,
                    ids_c.iter().map(String::as_bytes),
                    &head.live_epochs,
                    &keys_c,
                )?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT {RECORD_FULL_SELECT}, rec_uid FROM {s}.records \
                             WHERE ns OPERATOR(pg_catalog.=) $1 \
                               AND kind OPERATOR(pg_catalog.=) $2 \
                               AND id_lookup OPERATOR(pg_catalog.=) ANY($3)"
                        ),
                        &[&ns_c, &kind_c, &lookups],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let wanted: HashSet<&str> = ids_c.iter().map(String::as_str).collect();
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    let (rec, mirror, meta, _, _) = open_record_full(&row, &space_c, &keys_c)?;
                    let rec_uid: i64 = row.get(13);
                    if wanted.contains(rec.id.as_str()) {
                        out.push(LoadedRec {
                            rec_uid,
                            id: rec.id,
                            rev: rec.rev,
                            body: rec.body,
                            observed_at: rec.envelope.observed_at,
                            principal: rec.envelope.principal,
                            access: mirror.access,
                            legacy_standing: meta.standing,
                        });
                    }
                }
                out.sort_by(|a, b| a.id.cmp(&b.id));
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Ok(Some(out)))
            })?;

        match outcome {
            Ok(Some(recs)) => {
                loaded_recs = Some(recs);
                break;
            }
            Ok(None) => return Ok(ChunkOutcome::Superseded),
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    let Some(recs) = loaded_recs else {
        return Err(StoreError::Busy);
    };

    // Run `extract` and `scan` synchronously (panics unwind before any DB write happens).
    struct PreparedRec {
        rec_uid: i64,
        id: String,
        rev: Rev,
        body: Option<Json>,
        observed_at: String,
        principal: Option<String>,
        access: Vec<String>,
        legacy_standing: Option<Json>,
        extracted: Option<(umbel_store::lane::Extracted, Vec<MemoryFlag>)>,
    }
    let mut prepared = Vec::with_capacity(recs.len());
    for rec in recs {
        let extracted = match extract(decl, &rec.body) {
            Ok(found) => {
                let mut flags: Vec<MemoryFlag> =
                    found.texts.iter().flatten().flat_map(|t| scan(t)).collect();
                flags.sort();
                flags.dedup();
                Some((found, flags))
            }
            Err(_) => None,
        };
        let keep_body = rec.legacy_standing.is_some().then_some(rec.body);
        prepared.push(PreparedRec {
            rec_uid: rec.rec_uid,
            id: rec.id,
            rev: rec.rev,
            body: keep_body,
            observed_at: rec.observed_at,
            principal: rec.principal,
            access: rec.access,
            legacy_standing: rec.legacy_standing,
            extracted,
        });
    }

    let prepared = Arc::new(prepared);

    // 2. Write the prepared chunk inside one `head`-locked write transaction, checking generation.
    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let ns_c = ns_owned.clone();
        let decl_c = decl_owned.clone();
        let kind_c = decl_owned.kind.clone();
        let first_c = first_puts.clone();
        let keys_c = keys.clone();
        let prep_c = Arc::clone(&prepared);

        let ctx_c = ctx.clone();
        let outcome: Result<(ChunkOutcome, RebuildCounts), Vec<u64>> =
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let (tx, head) =
                    ctx_c.begin_space_write_tx(&mut client, TxMode::Derivation).await?;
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

                let s = schema_c.as_str();
                let current_gen: Option<i64> = tx
                    .query_opt(
                        &format!(
                            "SELECT generation FROM {s}.record_kinds \
                             WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2 \
                             FOR UPDATE"
                        ),
                        &[&ns_c, &kind_c],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .map(|r| r.get(0));
                if current_gen != Some(generation) {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(Ok((ChunkOutcome::Superseded, RebuildCounts::default())));
                }

                let (cur_ek, cur_lk) =
                    keys_c
                        .get(&head.current_epoch)
                        .ok_or(StoreError::EpochMissing {
                            epoch: head.current_epoch,
                        })?;

                let mut chunk_counts = RebuildCounts::default();
                for rec in prep_c.as_slice() {
                    chunk_counts.records += 1;
                    let existing_lane = find_lane_row(
                        &tx,
                        &schema_c,
                        &space_c,
                        &head,
                        &keys_c,
                        &ns_c,
                        &kind_c,
                        &rec.id,
                    )
                    .await?;

                    let Some((found, flags)) = &rec.extracted else {
                        if let Some(old) = existing_lane {
                            let old_lane = old.mirror.lane;
                            let removed = tx
                                .execute(
                                    &format!(
                                        "DELETE FROM {s}.record_terms WHERE lane OPERATOR(pg_catalog.=) $1"
                                    ),
                                    &[&old_lane],
                                )
                                .await
                                .map_err(|e| map_pg_error(&e))?;
                            for tbl in [
                                "record_keys",
                                "record_vectors",
                                "record_evidence",
                                "record_charges",
                                "record_lane",
                            ] {
                                tx.execute(
                                    &format!(
                                        "DELETE FROM {s}.{tbl} WHERE lane OPERATOR(pg_catalog.=) $1"
                                    ),
                                    &[&old_lane],
                                )
                                .await
                                .map_err(|e| map_pg_error(&e))?;
                            }
                            let removed_i64 = i64::try_from(removed).unwrap_or(0);
                            if removed_i64 > 0 {
                                tx.execute(
                                    &format!(
                                        "UPDATE {s}.record_kinds \
                                         SET postings = GREATEST(0::bigint, postings OPERATOR(pg_catalog.-) $1) \
                                         WHERE ns OPERATOR(pg_catalog.=) $2 AND kind OPERATOR(pg_catalog.=) $3"
                                    ),
                                    &[&removed_i64, &ns_c, &kind_c],
                                )
                                .await
                                .map_err(|e| map_pg_error(&e))?;
                            }
                        }
                        if let Some(legacy_standing) = &rec.legacy_standing {
                            preserve_legacy_decisions_and_clear_standing(
                                &tx,
                                &schema_c,
                                &space_c,
                                &head,
                                &keys_c,
                                cur_ek,
                                cur_lk,
                                rec.rec_uid,
                                &ns_c,
                                &kind_c,
                                &rec.id,
                                &rec.access,
                                legacy_standing,
                            )
                            .await?;
                        }
                        // Resync retained `record_decisions` access even when the body is
                        // unindexable so decision history stays aligned with `records.access`.
                        resync_record_decisions_access(
                            &tx,
                            &schema_c,
                            &space_c,
                            &head,
                            &keys_c,
                            &ns_c,
                            &kind_c,
                            &rec.id,
                            &rec.access,
                        )
                        .await?;
                        chunk_counts.unindexed += 1;
                        continue;
                    };

                    let new_wording = found.wording_hash.as_ref().map(|h| h.as_str());
                    let lane_id = match existing_lane {
                        Some(old) => {
                            let lane_id = old.mirror.lane;
                            if old.epoch != head.current_epoch {
                                let _ = move_lane_unit_to_epoch(
                                    &tx,
                                    &schema_c,
                                    &space_c,
                                    &keys_c,
                                    head.current_epoch,
                                    lane_id,
                                )
                                .await?;
                            }
                            let wording_changed =
                                old.payload.wording_hash.as_deref() != new_wording;
                            let new_affirmed = if wording_changed {
                                chunk_counts.wordings_changed += 1;
                                tx.execute(
                                    &format!(
                                        "DELETE FROM {s}.record_evidence \
                                         WHERE lane OPERATOR(pg_catalog.=) $1"
                                    ),
                                    &[&lane_id],
                                )
                                .await
                                .map_err(|e| map_pg_error(&e))?;
                                None
                            } else {
                                old.mirror.affirmed_seq
                            };
                            if old.mirror.match_digest != found.match_digest {
                                tx.execute(
                                    &format!(
                                        "DELETE FROM {s}.record_vectors \
                                         WHERE lane OPERATOR(pg_catalog.=) $1"
                                    ),
                                    &[&lane_id],
                                )
                                .await
                                .map_err(|e| map_pg_error(&e))?;
                            }
                            let created_rev = u64::try_from(old.mirror.created_rev).map_err(|_| {
                                StoreError::Corrupt("negative created_rev".to_owned())
                            })?;
                            let access_changed = canonical_access_tokens(&old.mirror.access)
                                != canonical_access_tokens(&rec.access);
                            update_record_lane(
                                &tx,
                                &schema_c,
                                &space_c,
                                head.current_epoch,
                                cur_ek,
                                cur_lk,
                                &RecordLaneInput {
                                    lane: lane_id,
                                    rec_uid: rec.rec_uid,
                                    ns: &ns_c,
                                    kind: &kind_c,
                                    id: &rec.id,
                                    rev: rec.rev,
                                    created_rev,
                                    created_at: &old.payload.created_at,
                                    updated_at: &rec.observed_at,
                                    extracted: found,
                                    flags,
                                    affirmed_seq: new_affirmed,
                                    access: &rec.access,
                                },
                            )
                            .await?;
                            if access_changed {
                                // Resync retained `record_evidence`, `record_vectors`, and
                                // `record_decisions` so newly authorized readers see consistent
                                // standing and matching state.
                                resync_lane_dependents_access(
                                    &tx,
                                    &schema_c,
                                    &space_c,
                                    &head,
                                    &keys_c,
                                    &ns_c,
                                    &kind_c,
                                    &rec.id,
                                    lane_id,
                                    &rec.access,
                                )
                                .await?;
                            }
                            lane_id
                        }
                        None => {
                            if let (Some(legacy_standing), Some(body)) =
                                (&rec.legacy_standing, &rec.body)
                            {
                                let (lane_id, legacy_wording_changed) =
                                    materialize_legacy_standing(
                                        &tx,
                                        &schema_c,
                                        &space_c,
                                        &head,
                                        &keys_c,
                                        cur_ek,
                                        cur_lk,
                                        rec.rec_uid,
                                        &ns_c,
                                        &decl_c,
                                        &rec.id,
                                        rec.rev,
                                        body,
                                        &rec.observed_at,
                                        &rec.access,
                                        found,
                                        flags,
                                        legacy_standing,
                                    )
                                    .await?;
                                if legacy_wording_changed {
                                    chunk_counts.wordings_changed += 1;
                                }
                                resync_record_decisions_access(
                                    &tx,
                                    &schema_c,
                                    &space_c,
                                    &head,
                                    &keys_c,
                                    &ns_c,
                                    &kind_c,
                                    &rec.id,
                                    &rec.access,
                                )
                                .await?;
                                lane_id
                            } else {
                                let (created_rev, created_at) = match first_c.get(&rec.id) {
                                    Some((r, at)) => (*r, at.clone()),
                                    None => (rec.rev, rec.observed_at.clone()),
                                };
                                let lane_id = next_lane_id(&tx, &schema_c).await?;
                                insert_record_lane(
                                    &tx,
                                    &schema_c,
                                    &space_c,
                                    head.current_epoch,
                                    cur_ek,
                                    cur_lk,
                                    &RecordLaneInput {
                                        lane: lane_id,
                                        rec_uid: rec.rec_uid,
                                        ns: &ns_c,
                                        kind: &kind_c,
                                        id: &rec.id,
                                        rev: rec.rev,
                                        created_rev,
                                        created_at: &created_at,
                                        updated_at: &rec.observed_at,
                                        extracted: found,
                                        flags,
                                        affirmed_seq: None,
                                        access: &rec.access,
                                    },
                                )
                                .await?;
                                resync_record_decisions_access(
                                    &tx,
                                    &schema_c,
                                    &space_c,
                                    &head,
                                    &keys_c,
                                    &ns_c,
                                    &kind_c,
                                    &rec.id,
                                    &rec.access,
                                )
                                .await?;
                                lane_id
                            }
                        }
                    };

                    let postings = write_lane_terms(
                        &tx,
                        &schema_c,
                        &ns_c,
                        &kind_c,
                        lane_id,
                        head.current_epoch,
                        cur_lk,
                        &rec.access,
                        &found.terms,
                        true,
                    )
                    .await?;
                    write_lane_keys(
                        &tx,
                        &schema_c,
                        &ns_c,
                        &kind_c,
                        lane_id,
                        head.current_epoch,
                        cur_lk,
                        &rec.access,
                        &found.keys,
                    )
                    .await?;
                    write_lane_charge(
                        &tx,
                        &schema_c,
                        &space_c,
                        head.current_epoch,
                        cur_ek,
                        cur_lk,
                        lane_id,
                        &ns_c,
                        &kind_c,
                        rec.principal.as_deref(),
                        postings,
                    )
                    .await?;
                }

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Ok((ChunkOutcome::Done, chunk_counts)))
            })?;

        match outcome {
            Ok((chunk_res, cc)) => {
                counts.records += cc.records;
                counts.unindexed += cc.unindexed;
                counts.wordings_changed += cc.wordings_changed;
                return Ok(chunk_res);
            }
            Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
        }
    }
    Err(StoreError::Busy)
}

fn end_rebuild(
    ctx: &PgSpaceContext,
    ns: &str,
    decl: &RecordDecl,
    generation: i64,
) -> Result<bool, StoreError> {
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let ns_owned = ns.to_owned();
    let kind_owned = decl.kind.clone();
    let hash_owned = decl.hash().as_str().to_owned();
    let decl_json = canonical_json(&decl.to_json());

    let ctx_c = ctx.clone();
    ctx.pool.runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let (tx, _head) = ctx_c
            .begin_space_write_tx(&mut client, TxMode::Derivation)
            .await?;
        let s = schema.as_str();
        let updated = tx
            .execute(
                &format!(
                    "UPDATE {s}.record_kinds \
                     SET decl_hash = $1, decl_json = $2, stale = false \
                     WHERE ns OPERATOR(pg_catalog.=) $3 \
                       AND kind OPERATOR(pg_catalog.=) $4 \
                       AND generation OPERATOR(pg_catalog.=) $5"
                ),
                &[&hash_owned, &decl_json, &ns_owned, &kind_owned, &generation],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if updated == 1 {
            tx.execute(
                &format!(
                    "UPDATE {s}.record_kinds \
                     SET postings = ( \
                         SELECT pg_catalog.count(*)::bigint FROM {s}.record_terms \
                         WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2 \
                     ) \
                     WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                ),
                &[&ns_owned, &kind_owned],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(updated == 1)
    })
}

fn reindex_vectors(
    ctx: &PgSpaceContext,
    ns: &str,
    decl: &RecordDecl,
    embedder: Option<&dyn Embedder>,
    expected_generation: Option<i64>,
) -> Result<(u64, u64, bool), StoreError> {
    if expected_generation.is_none() && embedder.is_none() {
        return Ok((0, 0, false));
    }

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    let Some(match_idx) = decl.matched else {
        // Kind has no match field: remove any stale vectors for this kind.
        let ns_c = ns.to_owned();
        let decl_c = decl.clone();
        let ctx_c = ctx.clone();
        return ctx.pool.runtime().block_on(async move {
            let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
            let (tx, _head) = ctx_c
                .begin_space_write_tx(&mut client, TxMode::Derivation)
                .await?;
            let s = schema.as_str();
            if let Some(gen_id) = expected_generation {
                let current: Option<i64> = tx
                    .query_opt(
                        &format!(
                            "SELECT generation FROM {s}.record_kinds \
                             WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                        ),
                        &[&ns_c, &decl_c.kind],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .map(|r| r.get(0));
                if current != Some(gen_id) {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok((0, 0, true));
                }
            }
            require_ready(&tx, &schema, &ns_c, &decl_c).await?;
            let deleted = tx
                .execute(
                    &format!(
                        "DELETE FROM {s}.record_vectors \
                         WHERE lane IN ( \
                             SELECT lane FROM {s}.record_lane \
                             WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2 \
                         )"
                    ),
                    &[&ns_c, &decl_c.kind],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok((0, deleted, false))
        });
    };

    let Some(embedder) = embedder else {
        return Ok((0, 0, false));
    };
    let model = embedder.model().as_str().to_owned();
    let expected_dim = embedder.dimensions();

    enum VectorInit {
        Empty,
        Superseded,
        Active(i64, u64),
    }

    let init = {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let ns_c = ns.to_owned();
        let decl_c = decl.clone();
        let model_c = model.clone();
        let ctx_c = ctx.clone();
        ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let (tx, _head) =
                ctx_c.begin_space_write_tx(&mut client, TxMode::Derivation).await?;
            let s = schema_c.as_str();
            let gen_id = match expected_generation {
                Some(gen_id) => {
                    let current: Option<i64> = tx
                        .query_opt(
                            &format!(
                                "SELECT generation FROM {s}.record_kinds \
                                 WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                            ),
                            &[&ns_c, &decl_c.kind],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .map(|r| r.get(0));
                    if current != Some(gen_id) {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(VectorInit::Superseded);
                    }
                    require_ready(&tx, &schema_c, &ns_c, &decl_c).await?;
                    gen_id
                }
                None => {
                    require_ready(&tx, &schema_c, &ns_c, &decl_c).await?;
                    let bumped: Option<i64> = tx
                        .query_opt(
                            &format!(
                                "UPDATE {s}.record_kinds \
                                 SET generation = generation OPERATOR(pg_catalog.+) 1 \
                                 WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2 \
                                 RETURNING generation"
                            ),
                            &[&ns_c, &decl_c.kind],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .map(|r| r.get(0));
                    let Some(gen_id) = bumped else {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(VectorInit::Empty);
                    };
                    gen_id
                }
            };
            let deleted = tx
                .execute(
                    &format!(
                        "DELETE FROM {s}.record_vectors \
                         WHERE lane IN ( \
                             SELECT lane FROM {s}.record_lane \
                             WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2 \
                         ) AND model OPERATOR(pg_catalog.<>) $3"
                    ),
                    &[&ns_c, &decl_c.kind, &model_c],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(VectorInit::Active(gen_id, deleted))
        })?
    };

    let (gen_id, vectors_removed) = match init {
        VectorInit::Empty => return Ok((0, 0, false)),
        VectorInit::Superseded => return Ok((0, 0, true)),
        VectorInit::Active(g, d) => (g, d),
    };

    let mut vectors_written = 0u64;
    let mut zero_lanes: BTreeSet<(i64, [u8; 32])> = BTreeSet::new();
    const MAX_EMBED_SWEEPS: usize = 4;

    let hint = ctx.read_head_hint()?;
    let mut needed = hint.live_epochs;
    if !needed.contains(&hint.current_epoch) {
        needed.push(hint.current_epoch);
    }
    let mut keys = ctx.preload_epochs(&needed)?;

    for sweep in 0..=MAX_EMBED_SWEEPS {
        let mut after_lane = 0i64;
        let mut embedded_in_sweep = false;
        loop {
            // Read next batch of lanes missing a vector for `model`.
            let mut batch_res: Option<Option<Vec<EmbedBatchItem>>> = None;
            for _ in 0..MAX_EPOCH_RETRIES {
                let pool_c = pool.clone();
                let schema_c = schema.clone();
                let space_c = space_id.clone();
                let ns_c = ns.to_owned();
                let decl_c = decl.clone();
                let model_c = model.clone();
                let keys_c = keys.clone();
                let batch_lim = MAX_MATCH_TEXTS as i64;
                let ctx_c = ctx.clone();

                type BatchOut = Option<Vec<(i64, [u8; 32], String, Vec<String>)>>;
                let outcome: Result<BatchOut, Vec<u64>> =
                    ctx.pool.runtime().block_on(async move {
                        let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                        let tx = begin_read_tx(&mut client, &TxAccess::Derivation, true).await?;
                        let head = ctx_c.check_readable_head_auth(&tx).await?;
                        let missing: Vec<u64> = head
                            .live_epochs
                            .iter()
                            .copied()
                            .filter(|ep| !keys_c.contains_key(ep))
                            .collect();
                        if !missing.is_empty() {
                            return Ok(Err(missing));
                        }
                        let s = schema_c.as_str();
                        let current: Option<i64> = tx
                            .query_opt(
                                &format!(
                                    "SELECT generation FROM {s}.record_kinds \
                                     WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                                ),
                                &[&ns_c, &decl_c.kind],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .map(|r| r.get(0));
                        if current != Some(gen_id) {
                            tx.commit().await.map_err(|e| map_pg_error(&e))?;
                            return Ok(Ok(None));
                        }
                        require_ready(&tx, &schema_c, &ns_c, &decl_c).await?;
                        let rows = tx
                            .query(
                                &format!(
                                    "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane l \
                                     WHERE l.ns OPERATOR(pg_catalog.=) $1 \
                                       AND l.kind OPERATOR(pg_catalog.=) $2 \
                                       AND l.lane OPERATOR(pg_catalog.>) $3 \
                                       AND l.match_digest_lookup IS NOT NULL \
                                       AND NOT EXISTS ( \
                                           SELECT 1 FROM {s}.record_vectors v \
                                           WHERE v.lane OPERATOR(pg_catalog.=) l.lane \
                                             AND v.model OPERATOR(pg_catalog.=) $4 \
                                       ) \
                                     ORDER BY l.lane ASC LIMIT $5"
                                ),
                                &[&ns_c, &decl_c.kind, &after_lane, &model_c, &batch_lim],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        let mut items = Vec::with_capacity(rows.len());
                        for row in rows {
                            let opened = open_record_lane_row(&row, &space_c, &keys_c)?;
                            if let (Some(digest), Some(text)) = (
                                opened.mirror.match_digest,
                                opened.payload.texts.get(match_idx).and_then(Option::as_deref),
                            ) {
                                items.push((
                                    opened.mirror.lane,
                                    digest,
                                    text.to_owned(),
                                    opened.mirror.access,
                                ));
                            }
                        }
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        Ok(Ok(Some(items)))
                    })?;

                match outcome {
                    Ok(opt) => {
                        batch_res = Some(opt);
                        break;
                    }
                    Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
                }
            }
            let Some(batch_opt) = batch_res else {
                return Err(StoreError::Busy);
            };
            let Some(batch) = batch_opt else {
                return Ok((vectors_written, vectors_removed, true));
            };
            let Some(&(last_lane, ..)) = batch.last() else {
                break;
            };
            after_lane = last_lane;

            let pending: Vec<(i64, [u8; 32], String, Vec<String>)> = batch
                .into_iter()
                .filter(|(lane, digest, _, _)| !zero_lanes.contains(&(*lane, *digest)))
                .collect();
            if pending.is_empty() {
                continue;
            }
            if sweep == MAX_EMBED_SWEEPS {
                return Ok((vectors_written, vectors_removed, true));
            }
            embedded_in_sweep = true;

            let refs: Vec<&str> = pending.iter().map(|(_, _, t, _)| t.as_str()).collect();
            let raw_vectors = embedder.embed(&refs).map_err(|err| match err {
                EmbedError::Unavailable(reason) => StoreError::Io(reason),
                EmbedError::Invalid(reason) => StoreError::Invalid(reason),
            })?;
            if raw_vectors.len() != pending.len() {
                return Err(StoreError::Invalid(format!(
                    "embedding provider returned {} vectors for {} texts",
                    raw_vectors.len(),
                    pending.len()
                )));
            }
            let mut ready = Vec::with_capacity(pending.len());
            for ((lane, digest, _, access), raw) in pending.into_iter().zip(raw_vectors) {
                if raw.len() != expected_dim {
                    return Err(StoreError::Invalid(format!(
                        "embedding provider returned {} dimensions, expected {expected_dim}",
                        raw.len()
                    )));
                }
                if !raw.iter().all(|v| v.is_finite()) {
                    return Err(StoreError::Invalid(
                        "embedding provider returned a non-finite number".to_owned(),
                    ));
                }
                if let Some(unit) = unit_vector(&raw) {
                    ready.push((lane, digest, encode_vector(&unit), access));
                } else {
                    zero_lanes.insert((lane, digest));
                }
            }
            if ready.is_empty() {
                continue;
            }

            let ready = Arc::new(ready);
            let mut write_res: Option<Option<u64>> = None;
            for _ in 0..MAX_EPOCH_RETRIES {
                let pool_c = pool.clone();
                let schema_c = schema.clone();
                let space_c = space_id.clone();
                let ns_c = ns.to_owned();
                let decl_c = decl.clone();
                let model_c = model.clone();
                let keys_c = keys.clone();
                let ready_c = Arc::clone(&ready);

                let ctx_c = ctx.clone();
                let outcome: Result<Option<u64>, Vec<u64>> =
                    ctx.pool.runtime().block_on(async move {
                        let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                        let (tx, head) =
                            ctx_c.begin_space_write_tx(&mut client, TxMode::Derivation)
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
                        let s = schema_c.as_str();
                        let current: Option<i64> = tx
                            .query_opt(
                                &format!(
                                    "SELECT generation FROM {s}.record_kinds \
                                     WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                                ),
                                &[&ns_c, &decl_c.kind],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?
                            .map(|r| r.get(0));
                        if current != Some(gen_id) {
                            tx.commit().await.map_err(|e| map_pg_error(&e))?;
                            return Ok(Ok(None));
                        }
                        require_ready(&tx, &schema_c, &ns_c, &decl_c).await?;
                        let (cur_ek, cur_lk) = keys_c
                            .get(&head.current_epoch)
                            .ok_or(StoreError::EpochMissing {
                                epoch: head.current_epoch,
                            })?;

                        let mut lane_ids: Vec<i64> =
                            ready_c.iter().map(|(l, ..)| *l).collect();
                        lane_ids.sort_unstable();
                        let lane_rows = tx
                            .query(
                                &format!(
                                    "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                                     WHERE lane OPERATOR(pg_catalog.=) ANY($1)"
                                ),
                                &[&lane_ids],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        let mut current_lanes: HashMap<i64, (Option<[u8; 32]>, u64)> =
                            HashMap::with_capacity(lane_rows.len());
                        for row in lane_rows {
                            let opened = open_record_lane_row(&row, &space_c, &keys_c)?;
                            current_lanes.insert(
                                opened.mirror.lane,
                                (opened.mirror.match_digest, opened.epoch),
                            );
                        }

                        let mut written = 0u64;
                        for (lane, digest, encoded, access) in ready_c.as_slice() {
                            if let Some((cur_digest, cur_epoch)) = current_lanes.get(lane)
                                && cur_digest.as_ref() == Some(digest)
                            {
                                if *cur_epoch != head.current_epoch {
                                    // Move the entire lane unit onto `current_epoch` before
                                    // writing a new-epoch vector so the unit never straddles
                                    // two epochs (phase 6 §4.7).
                                    let _ = move_lane_unit_to_epoch(
                                        &tx,
                                        &schema_c,
                                        &space_c,
                                        &keys_c,
                                        head.current_epoch,
                                        *lane,
                                    )
                                    .await?;
                                }
                                write_lane_vector(
                                    &tx,
                                    &schema_c,
                                    &space_c,
                                    head.current_epoch,
                                    cur_ek,
                                    cur_lk,
                                    *lane,
                                    &model_c,
                                    encoded,
                                    access,
                                )
                                .await?;
                                written += 1;
                            }
                        }
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        Ok(Ok(Some(written)))
                    })?;

                match outcome {
                    Ok(opt) => {
                        write_res = Some(opt);
                        break;
                    }
                    Err(missing) => ctx.ensure_epochs_loaded(&mut keys, &missing)?,
                }
            }
            let Some(written_opt) = write_res else {
                return Err(StoreError::Busy);
            };
            let Some(written) = written_opt else {
                return Ok((vectors_written, vectors_removed, true));
            };
            vectors_written += written;
        }
        if !embedded_in_sweep {
            return Ok((vectors_written, vectors_removed, false));
        }
    }

    Ok((vectors_written, vectors_removed, true))
}
