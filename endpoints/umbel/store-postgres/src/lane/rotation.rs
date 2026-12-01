//! Batch rewrapping for schema v2 record-lane tables during epoch rotation (phase 6
//! specification, section 4.7; #3655).
//!
//! Each `record_lane` row rotates together with all of its dependent `record_terms`,
//! `record_keys`, `record_vectors`, `record_evidence`, and `record_charges` rows as one atomic
//! unit inside the same `rotate_step` transaction so concurrent reads during an active rotation
//! always see consistent `(lane, term_lookup, value_lookup, access)` joins. `doc_standing` and
//! `record_decisions` rotate independently per row.

use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::memory::tokenizer::tokens;

use crate::error::map_pg_error;
use crate::lane::codec::{
    DOC_STANDING_SELECT, RECORD_CHARGE_SELECT, RECORD_DECISION_SELECT, RECORD_EVIDENCE_SELECT,
    RECORD_LANE_SELECT, RECORD_VECTOR_SELECT, epoch_to_i64, open_doc_standing_row,
    open_record_charge_row, open_record_decision_row, open_record_evidence_row,
    open_record_lane_row, open_record_vector_row, write_lane_charge, write_lane_evidence,
    write_lane_keys, write_lane_terms, write_lane_vector,
};
use crate::lane::mirrors::{DocStandingMirror, RecordDecisionMirror};
use crate::rotation_rows::RewrapCtx;
use crate::schema::SchemaName;
use crate::seal::{
    AAD_VERSION_V2, DataKey, LookupDomain, ValueAad, access_lookups, canonical_access_tokens,
    lookup_value, open_mirror, seal_mirror, seal_value, unwrap_data_key, wrap_data_key,
};
use crate::space::{EpochKeyMap, all_epoch_lookups, parse_rev_i64};
use crate::tx::HeadRow;

/// Re-tokenize authenticated `texts` from `record_lane.sealed_lane` into `(field, term, tf)`.
pub(crate) fn retokenize_texts(texts: &[Option<String>]) -> Vec<(u8, String, u32)> {
    let mut out = Vec::new();
    for (field_idx, opt) in texts.iter().enumerate() {
        let Some(text) = opt.as_deref() else {
            continue;
        };
        let mut counts = std::collections::BTreeMap::<String, u32>::new();
        for tok in tokens(text) {
            *counts.entry(tok).or_default() += 1;
        }
        let field = u8::try_from(field_idx).unwrap_or(u8::MAX);
        for (term, tf) in counts {
            out.push((field, term, tf));
        }
    }
    out
}

/// Atomically move one `record_lane` unit (`record_lane` + `record_terms` + `record_keys` +
/// `record_vectors` + `record_evidence` + `record_charges`) onto `target_epoch`, returning the
/// total number of rows updated across those 6 tables.
///
/// Used by both [`rewrap_lane_units`] during `rotate_step` and mid-rotation mutations
/// (`decide_record`, `put_declared_record`) so section 4.7's write-after-switch rule holds.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn move_lane_unit_to_epoch(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    target_epoch: u64,
    lane: i64,
) -> Result<u64, StoreError> {
    let s = schema.as_str();
    let cur = epoch_to_i64(target_epoch)?;
    let (target_ek, target_lk) = keys.get(&target_epoch).ok_or(StoreError::EpochMissing {
        epoch: target_epoch,
    })?;

    let row = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                 WHERE lane OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .ok_or_else(|| StoreError::Corrupt(format!("missing record_lane row {lane}")))?;
    let opened = open_record_lane_row(&row, space_id, keys)?;

    let mut total_rows = 0u64;

    // 1. Update `record_lane` (recompute lookups + rewrap existing DataKey under `target_epoch`).
    let new_id_lookup = lookup_value(
        target_lk,
        LookupDomain::RecordId,
        opened.mirror.id.as_bytes(),
    );
    let new_digest_lookup = opened
        .mirror
        .match_digest
        .as_ref()
        .map(|d| lookup_value(target_lk, LookupDomain::LaneMatchDigest, d));
    let new_access = access_lookups(target_lk, &opened.mirror.access);
    let pk_bytes = lane.to_be_bytes();
    let new_wrapped = wrap_data_key(
        target_ek,
        space_id,
        target_epoch,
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
            &cur,
            &new_digest_lookup,
            &new_access,
            &new_wrapped,
            &lane,
        ],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    total_rows += 1;

    // 2. Rewrite `record_terms` from authenticated `sealed_lane.texts` (does not alter postings).
    let existing_terms: i64 = tx
        .query_one(
            &format!(
                "SELECT pg_catalog.count(*) FROM {s}.record_terms \
                 WHERE lane OPERATOR(pg_catalog.=) $1"
            ),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if existing_terms > 0 {
        let terms = retokenize_texts(&opened.payload.texts);
        let written = write_lane_terms(
            tx,
            schema,
            &opened.mirror.ns,
            &opened.mirror.kind,
            lane,
            target_epoch,
            target_lk,
            &opened.mirror.access,
            &terms,
            false,
        )
        .await?;
        total_rows += u64::try_from(written.max(existing_terms)).unwrap_or(0);
    }

    // 3. Rewrite `record_keys` from authenticated `sealed_lane.keys`.
    let existing_keys: i64 = tx
        .query_one(
            &format!(
                "SELECT pg_catalog.count(*) FROM {s}.record_keys \
                 WHERE lane OPERATOR(pg_catalog.=) $1"
            ),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if existing_keys > 0 {
        write_lane_keys(
            tx,
            schema,
            &opened.mirror.ns,
            &opened.mirror.kind,
            lane,
            target_epoch,
            target_lk,
            &opened.mirror.access,
            &opened.payload.keys,
        )
        .await?;
        total_rows += u64::try_from(existing_keys).unwrap_or(0);
    }

    // 4. Rewrap all `record_vectors` rows belonging to this lane.
    let vec_rows = tx
        .query(
            &format!(
                "SELECT {RECORD_VECTOR_SELECT} FROM {s}.record_vectors \
                 WHERE lane OPERATOR(pg_catalog.=) $1 \
                 ORDER BY model ASC FOR UPDATE"
            ),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for vrow in vec_rows {
        let opened_v = open_record_vector_row(&vrow, space_id, keys)?;
        if opened_v.epoch != target_epoch {
            write_lane_vector(
                tx,
                schema,
                space_id,
                target_epoch,
                target_ek,
                target_lk,
                lane,
                &opened_v.mirror.model,
                &opened_v.vector_bytes,
                &opened_v.mirror.access,
            )
            .await?;
            total_rows += 1;
        }
    }

    // 5. Rewrap `record_evidence` row if present.
    if let Some(erow) = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_EVIDENCE_SELECT} FROM {s}.record_evidence \
                 WHERE lane OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    {
        let opened_e = open_record_evidence_row(&erow, space_id, keys)?;
        if opened_e.epoch != target_epoch {
            write_lane_evidence(
                tx,
                schema,
                space_id,
                target_epoch,
                target_ek,
                target_lk,
                lane,
                &opened_e.mirror.access,
                &opened_e.payload,
            )
            .await?;
            total_rows += 1;
        }
    }

    // 6. Rewrap `record_charges` row if present.
    if let Some(crow) = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_CHARGE_SELECT} FROM {s}.record_charges \
                 WHERE lane OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    {
        let opened_c = open_record_charge_row(&crow, space_id, keys)?;
        if opened_c.epoch != target_epoch {
            write_lane_charge(
                tx,
                schema,
                space_id,
                target_epoch,
                target_ek,
                target_lk,
                lane,
                &opened_c.mirror.ns,
                &opened_c.mirror.kind,
                Some(&opened_c.mirror.principal),
                opened_c.mirror.postings,
            )
            .await?;
            total_rows += 1;
        }
    }

    Ok(total_rows)
}

async fn count_lane_unit_rows(tx: &Transaction<'_>, s: &str, lane: i64) -> Result<u64, StoreError> {
    let row = tx
        .query_one(
            &format!(
                "SELECT (1::bigint \
                  OPERATOR(pg_catalog.+) (SELECT pg_catalog.count(*) FROM {s}.record_terms WHERE lane OPERATOR(pg_catalog.=) $1) \
                  OPERATOR(pg_catalog.+) (SELECT pg_catalog.count(*) FROM {s}.record_keys WHERE lane OPERATOR(pg_catalog.=) $1) \
                  OPERATOR(pg_catalog.+) (SELECT pg_catalog.count(*) FROM {s}.record_vectors WHERE lane OPERATOR(pg_catalog.=) $1) \
                  OPERATOR(pg_catalog.+) (SELECT pg_catalog.count(*) FROM {s}.record_evidence WHERE lane OPERATOR(pg_catalog.=) $1) \
                  OPERATOR(pg_catalog.+) (SELECT pg_catalog.count(*) FROM {s}.record_charges WHERE lane OPERATOR(pg_catalog.=) $1))::bigint"
            ),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let n: i64 = row.get(0);
    Ok(u64::try_from(n).unwrap_or(1))
}

/// Rotate declared record-lane units (each unit = 1 `record_lane` row plus its dependent
/// `record_terms`, `record_keys`, `record_vectors`, `record_evidence`, and `record_charges` rows)
/// from old epochs onto `ctx.current_epoch`.
pub(crate) async fn rewrap_lane_units(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
    allow_overshoot: bool,
) -> Result<u64, StoreError> {
    if limit == 0 {
        return Ok(0);
    }
    let s = ctx.schema.as_str();
    let cur = epoch_to_i64(ctx.current_epoch)?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);

    // Find lanes where either `record_lane` itself or any dependent table still holds an old epoch.
    let lane_rows = tx
        .query(
            &format!(
                "SELECT l.lane FROM {s}.record_lane l \
                 WHERE l.epoch OPERATOR(pg_catalog.<) $1 \
                    OR EXISTS (SELECT 1 FROM {s}.record_terms t WHERE t.lane OPERATOR(pg_catalog.=) l.lane AND t.epoch OPERATOR(pg_catalog.<) $1) \
                    OR EXISTS (SELECT 1 FROM {s}.record_keys k WHERE k.lane OPERATOR(pg_catalog.=) l.lane AND k.epoch OPERATOR(pg_catalog.<) $1) \
                    OR EXISTS (SELECT 1 FROM {s}.record_vectors v WHERE v.lane OPERATOR(pg_catalog.=) l.lane AND v.epoch OPERATOR(pg_catalog.<) $1) \
                    OR EXISTS (SELECT 1 FROM {s}.record_evidence e WHERE e.lane OPERATOR(pg_catalog.=) l.lane AND e.epoch OPERATOR(pg_catalog.<) $1) \
                    OR EXISTS (SELECT 1 FROM {s}.record_charges c WHERE c.lane OPERATOR(pg_catalog.=) l.lane AND c.epoch OPERATOR(pg_catalog.<) $1) \
                 ORDER BY l.lane ASC LIMIT $2"
            ),
            &[&cur, &lim],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let mut total_rows = 0u64;
    for row in lane_rows {
        let lane: i64 = row.get(0);
        if total_rows >= limit {
            break;
        }
        if total_rows > 0 || !allow_overshoot {
            let unit_rows = count_lane_unit_rows(tx, s, lane).await?;
            if total_rows.saturating_add(unit_rows) > limit {
                break;
            }
        }
        let updated = move_lane_unit_to_epoch(
            tx,
            ctx.schema,
            ctx.space_id,
            ctx.epoch_keys,
            ctx.current_epoch,
            lane,
        )
        .await?;
        total_rows += updated;
    }

    Ok(total_rows)
}

/// Rotate old-epoch `<schema>.doc_standing` rows onto `ctx.current_epoch`.
pub(crate) async fn rewrap_doc_standing(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    if limit == 0 {
        return Ok(0);
    }
    let s = ctx.schema.as_str();
    let cur = epoch_to_i64(ctx.current_epoch)?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);

    let rows = tx
        .query(
            &format!(
                "SELECT {DOC_STANDING_SELECT} FROM {s}.doc_standing \
                 WHERE epoch OPERATOR(pg_catalog.<) $1 \
                 ORDER BY id_lookup ASC LIMIT $2 FOR UPDATE"
            ),
            &[&cur, &lim],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.doc_standing \
         SET id_lookup = $1, epoch = $2, wrapped_key = $3 \
         WHERE id_lookup OPERATOR(pg_catalog.=) $4"
    );
    let mut count = 0u64;
    for row in rows {
        let opened = open_doc_standing_row(&row, ctx.space_id, ctx.epoch_keys)?;
        let old_lookup = opened.id_lookup;
        let old_epoch = opened.epoch;
        let wrapped_key: Vec<u8> = row.get(2);
        let sealed_mirror: Vec<u8> = row.get(4);
        let (old_ek, old_lk) = ctx.old_keys(old_epoch)?;
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "doc_standing",
            &old_lookup,
            &wrapped_key,
        )?;
        let (mirror, _): (DocStandingMirror, _) = open_mirror(
            &dk,
            ctx.space_id,
            "doc_standing",
            AAD_VERSION_V2,
            &sealed_mirror,
        )?;
        mirror.verify(old_lk, &old_lookup)?;

        let new_lookup = lookup_value(ctx.current_lk, LookupDomain::DocId, mirror.id.as_bytes());
        let target_exists: bool = tx
            .query_one(
                &format!(
                    "SELECT EXISTS ( \
                         SELECT 1 FROM {s}.doc_standing \
                         WHERE id_lookup OPERATOR(pg_catalog.=) $1 \
                     )"
                ),
                &[&new_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .get(0);
        if target_exists {
            tx.execute(
                &format!("DELETE FROM {s}.doc_standing WHERE id_lookup OPERATOR(pg_catalog.=) $1"),
                &[&old_lookup],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        } else {
            let new_wrapped = wrap_data_key(
                ctx.current_key,
                ctx.space_id,
                ctx.current_epoch,
                "doc_standing",
                &new_lookup,
                &dk,
            )?;
            tx.execute(&update_sql, &[&new_lookup, &cur, &new_wrapped, &old_lookup])
                .await
                .map_err(|e| map_pg_error(&e))?;
        }
        count += 1;
    }
    Ok(count)
}

/// Rotate old-epoch `<schema>.record_decisions` rows onto `ctx.current_epoch`.
pub(crate) async fn rewrap_record_decisions(
    tx: &Transaction<'_>,
    ctx: &RewrapCtx<'_>,
    limit: u64,
) -> Result<u64, StoreError> {
    if limit == 0 {
        return Ok(0);
    }
    let s = ctx.schema.as_str();
    let cur = epoch_to_i64(ctx.current_epoch)?;
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);

    let rows = tx
        .query(
            &format!(
                "SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions \
                 WHERE epoch OPERATOR(pg_catalog.<) $1 \
                 ORDER BY seq ASC LIMIT $2 FOR UPDATE"
            ),
            &[&cur, &lim],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;

    let update_sql = format!(
        "UPDATE {s}.record_decisions \
         SET id_lookup = $1, by_lookup = $2, epoch = $3, access = $4, wrapped_key = $5 \
         WHERE seq OPERATOR(pg_catalog.=) $6"
    );
    let mut count = 0u64;
    for row in rows {
        let opened = open_record_decision_row(&row, ctx.space_id, ctx.epoch_keys)?;
        let seq = opened.mirror.seq;
        let old_epoch = opened.epoch;
        let wrapped_key: Vec<u8> = row.get(10);
        let (old_ek, _) = ctx.old_keys(old_epoch)?;
        let pk_bytes = seq.to_be_bytes();
        let dk = unwrap_data_key(
            old_ek,
            ctx.space_id,
            old_epoch,
            "record_decisions",
            &pk_bytes,
            &wrapped_key,
        )?;
        let new_id = lookup_value(
            ctx.current_lk,
            LookupDomain::RecordId,
            opened.mirror.id.as_bytes(),
        );
        let new_by = lookup_value(
            ctx.current_lk,
            LookupDomain::Owner,
            opened.mirror.by.as_bytes(),
        );
        let new_access = access_lookups(ctx.current_lk, &opened.mirror.access);
        let new_wrapped = wrap_data_key(
            ctx.current_key,
            ctx.space_id,
            ctx.current_epoch,
            "record_decisions",
            &pk_bytes,
            &dk,
        )?;
        tx.execute(
            &update_sql,
            &[&new_id, &new_by, &cur, &new_access, &new_wrapped, &seq],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
        count += 1;
    }
    Ok(count)
}

/// Resynchronize `access` (and epoch) on every `record_decisions` row belonging to `(ns, kind, id)`
/// so all standing decisions follow the record's current access set after an undeclared
/// `put_record` changes access and `reindex_records` rebuilds the lane.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn resync_record_decisions_access(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
    ns: &str,
    kind: &str,
    id: &str,
    new_access: &[String],
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let cur = epoch_to_i64(head.current_epoch)?;
    let (cur_ek, cur_lk) = keys
        .get(&head.current_epoch)
        .ok_or(StoreError::EpochMissing {
            epoch: head.current_epoch,
        })?;
    let id_lookups = all_epoch_lookups(
        LookupDomain::RecordId,
        id.as_bytes(),
        &head.live_epochs,
        keys,
    )?;
    let rows = tx
        .query(
            &format!(
                "SELECT {RECORD_DECISION_SELECT} FROM {s}.record_decisions \
                 WHERE ns OPERATOR(pg_catalog.=) $1 \
                   AND kind OPERATOR(pg_catalog.=) $2 \
                   AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                 ORDER BY seq ASC FOR UPDATE"
            ),
            &[&ns, &kind, &id_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let access_plain = canonical_access_tokens(new_access);
    let access_lks = access_lookups(cur_lk, &access_plain);
    let new_id_lookup = lookup_value(cur_lk, LookupDomain::RecordId, id.as_bytes());

    for row in rows {
        let opened = open_record_decision_row(&row, space_id, keys)?;
        if opened.mirror.id != id {
            continue;
        }
        if opened.epoch == head.current_epoch
            && canonical_access_tokens(&opened.mirror.access) == access_plain
        {
            continue;
        }
        let seq = opened.mirror.seq;
        let pk_bytes = seq.to_be_bytes();
        let dk = DataKey::generate()?;
        let new_wrapped = wrap_data_key(
            cur_ek,
            space_id,
            head.current_epoch,
            "record_decisions",
            &pk_bytes,
            &dk,
        )?;
        let payload_bytes = serde_json::to_vec(&opened.payload)
            .map_err(|e| StoreError::Corrupt(format!("record_decisions json: {e}")))?;
        let seq_u64 = parse_rev_i64(seq)?;
        let new_sealed_decision = seal_value(
            &dk,
            &ValueAad {
                space_id,
                table: "record_decisions",
                row_id: &opened.payload.id,
                rev: seq_u64,
                column: "sealed_decision",
            },
            &payload_bytes,
            crate::seal::PaddingBucket::Content,
        )?;
        let new_mirror = RecordDecisionMirror {
            seq,
            ns: opened.mirror.ns,
            kind: opened.mirror.kind,
            id: opened.mirror.id,
            decision: opened.mirror.decision,
            by: opened.mirror.by.clone(),
            at: opened.mirror.at,
            trace_id: opened.mirror.trace_id,
            access: access_plain.clone(),
        };
        let (new_sealed_mirror, _) = seal_mirror(
            &dk,
            space_id,
            "record_decisions",
            AAD_VERSION_V2,
            &new_mirror,
        )?;
        let new_by_lookup = lookup_value(cur_lk, LookupDomain::Owner, opened.mirror.by.as_bytes());
        tx.execute(
            &format!(
                "UPDATE {s}.record_decisions \
                 SET id_lookup = $1, by_lookup = $2, epoch = $3, access = $4, \
                     wrapped_key = $5, sealed_decision = $6, sealed_mirror = $7 \
                 WHERE seq OPERATOR(pg_catalog.=) $8"
            ),
            &[
                &new_id_lookup,
                &new_by_lookup,
                &cur,
                &access_lks,
                &new_wrapped,
                &new_sealed_decision,
                &new_sealed_mirror,
                &seq,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }
    Ok(())
}

/// Resynchronize `access` (and epoch) on retained `record_evidence`, `record_vectors`, and
/// `record_decisions` rows for a lane after `reindex_records` observes an access-set change from
/// an undeclared `put_record`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn resync_lane_dependents_access(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
    ns: &str,
    kind: &str,
    id: &str,
    lane: i64,
    new_access: &[String],
) -> Result<(), StoreError> {
    let s = schema.as_str();
    let (cur_ek, cur_lk) = keys
        .get(&head.current_epoch)
        .ok_or(StoreError::EpochMissing {
            epoch: head.current_epoch,
        })?;
    let access_plain = canonical_access_tokens(new_access);

    if let Some(erow) = tx
        .query_opt(
            &format!(
                "SELECT {RECORD_EVIDENCE_SELECT} FROM {s}.record_evidence \
                 WHERE lane OPERATOR(pg_catalog.=) $1 FOR UPDATE"
            ),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    {
        let opened_e = open_record_evidence_row(&erow, space_id, keys)?;
        if opened_e.epoch != head.current_epoch
            || canonical_access_tokens(&opened_e.mirror.access) != access_plain
        {
            write_lane_evidence(
                tx,
                schema,
                space_id,
                head.current_epoch,
                cur_ek,
                cur_lk,
                lane,
                &access_plain,
                &opened_e.payload,
            )
            .await?;
        }
    }

    let vec_rows = tx
        .query(
            &format!(
                "SELECT {RECORD_VECTOR_SELECT} FROM {s}.record_vectors \
                 WHERE lane OPERATOR(pg_catalog.=) $1 \
                 ORDER BY model ASC FOR UPDATE"
            ),
            &[&lane],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for vrow in vec_rows {
        let opened_v = open_record_vector_row(&vrow, space_id, keys)?;
        if opened_v.epoch != head.current_epoch
            || canonical_access_tokens(&opened_v.mirror.access) != access_plain
        {
            write_lane_vector(
                tx,
                schema,
                space_id,
                head.current_epoch,
                cur_ek,
                cur_lk,
                lane,
                &opened_v.mirror.model,
                &opened_v.vector_bytes,
                &access_plain,
            )
            .await?;
        }
    }

    resync_record_decisions_access(
        tx,
        schema,
        space_id,
        head,
        keys,
        ns,
        kind,
        id,
        &access_plain,
    )
    .await
}
