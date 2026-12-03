//! `lane_state` and `lane_status`: readiness and diagnostic summary for one declared kind
//! (records host specification, sections 11.1 and 12.3; phase 6 specification, section 4.5).

use std::collections::{BTreeMap, HashMap};

use umbel_store::StoreError;
use umbel_store::lane::{LaneState, LaneStatus, RecordDecl};

use crate::error::{map_pg_error, map_pool_error};
use crate::lane::codec::{RECORD_CHARGE_SELECT, open_record_charge_row};
use crate::lane::{kind_row, lane_state};
use crate::space::{MAX_EPOCH_RETRIES, PgSpaceContext, sorted_epochs};
use crate::tx::{TxAccess, begin_read_tx};

fn to_u64(raw: i64) -> Result<u64, StoreError> {
    u64::try_from(raw).map_err(|_| StoreError::Corrupt(format!("negative count {raw}")))
}

/// `DocumentStore::lane_state`: lightweight readiness check over `record_kinds` in `read` mode
/// (never opens `derivation`/`admin`, never reads or decrypts `records`, `record_lane`, or
/// `record_charges`).
pub(crate) fn lane_state_only_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    decl: &RecordDecl,
) -> Result<LaneState, StoreError> {
    umbel_store::blocking::check()?;
    decl.check()?;

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let ctx_c = ctx.clone();
    let ns_owned = ns.to_owned();
    let decl_owned = decl.clone();

    ctx.pool.runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
        let _head = ctx_c.check_readable_head_auth(&tx).await?;
        let state = lane_state(&tx, &schema, &ns_owned, &decl_owned).await?;
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok(state)
    })
}

/// `DocumentStore::lane_status` (sections 11.1 and 12.3).
///
/// Runs as a read-only `admin` diagnostic transaction using SQL aggregate counts over plain
/// columns — never decrypting `records` or `record_lane` rows so a corrupt hidden record cannot
/// fail unrelated callers. Only during an active multi-epoch rotation are `record_charges` mirrors
/// opened to merge split-epoch `principal_lookup`s for `most_records` and `most_postings`.
pub(crate) fn lane_status_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    decl: &RecordDecl,
) -> Result<LaneStatus, StoreError> {
    umbel_store::blocking::check()?;
    decl.check()?;

    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);

    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let ns_owned = ns.to_owned();
    let decl_owned = decl.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let ns_c = ns_owned.clone();
        let decl_c = decl_owned.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let ctx_c = ctx.clone();

        let outcome: Result<LaneStatus, Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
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
            let kind = decl_c.kind.as_str();
            let state = lane_state(&tx, &schema_c, &ns_c, &decl_c).await?;
            let kr = kind_row(&tx, &schema_c, &ns_c, kind).await?;
            let stored = kr.as_ref().and_then(|r| r.decl_json.clone());
            let postings = to_u64(kr.as_ref().map_or(0, |r| r.postings))?;

            let records_i64: i64 = tx
                .query_one(
                    &format!(
                        "SELECT pg_catalog.count(*)::bigint FROM {s}.records \
                         WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                    ),
                    &[&ns_c, &kind],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let records = to_u64(records_i64)?;

            let lane_agg = tx
                .query_one(
                    &format!(
                        "SELECT pg_catalog.count(*)::bigint, \
                                pg_catalog.count(*) FILTER (WHERE affirmed_seq IS NOT NULL)::bigint, \
                                pg_catalog.count(*) FILTER (WHERE match_digest_lookup IS NOT NULL)::bigint \
                         FROM {s}.record_lane \
                         WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                    ),
                    &[&ns_c, &kind],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let indexed = to_u64(lane_agg.get(0))?;
            let affirmed = to_u64(lane_agg.get(1))?;
            let with_match = to_u64(lane_agg.get(2))?;
            let unindexed = records.saturating_sub(indexed);

            let evidence_i64: i64 = tx
                .query_one(
                    &format!(
                        "SELECT pg_catalog.count(*)::bigint \
                         FROM {s}.record_evidence e \
                         JOIN {s}.record_lane l ON l.lane OPERATOR(pg_catalog.=) e.lane \
                         WHERE l.ns OPERATOR(pg_catalog.=) $1 AND l.kind OPERATOR(pg_catalog.=) $2"
                    ),
                    &[&ns_c, &kind],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            let evidence = to_u64(evidence_i64)?;

            let (most_records, most_postings) = if head.live_epochs.len() <= 1 {
                let charge_agg = tx
                    .query_opt(
                        &format!(
                            "SELECT pg_catalog.max(rec_cnt)::bigint, pg_catalog.max(post_sum)::bigint \
                             FROM ( \
                                 SELECT pg_catalog.count(*)::bigint AS rec_cnt, \
                                        COALESCE(pg_catalog.sum(postings), 0)::bigint AS post_sum \
                                 FROM {s}.record_charges \
                                 WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2 \
                                 GROUP BY principal_lookup \
                             ) AS grouped"
                        ),
                        &[&ns_c, &kind],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                match charge_agg {
                    Some(row) => (
                        to_u64(row.get::<_, Option<i64>>(0).unwrap_or(0))?,
                        to_u64(row.get::<_, Option<i64>>(1).unwrap_or(0))?,
                    ),
                    None => (0, 0),
                }
            } else {
                // Active rotation: open `record_charges` mirrors to merge split-epoch principals.
                let charge_rows = tx
                    .query(
                        &format!(
                            "SELECT {RECORD_CHARGE_SELECT} FROM {s}.record_charges \
                             WHERE ns OPERATOR(pg_catalog.=) $1 AND kind OPERATOR(pg_catalog.=) $2"
                        ),
                        &[&ns_c, &kind],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut by_principal: HashMap<String, (u64, u64)> = HashMap::new();
                for row in charge_rows {
                    let opened = open_record_charge_row(&row, &space_c, &keys_c)?;
                    let entry = by_principal.entry(opened.mirror.principal).or_default();
                    entry.0 = entry.0.saturating_add(1);
                    entry.1 = entry.1.saturating_add(to_u64(opened.mirror.postings)?);
                }
                let mut mr = 0u64;
                let mut mp = 0u64;
                for (r, p) in by_principal.values() {
                    mr = mr.max(*r);
                    mp = mp.max(*p);
                }
                (mr, mp)
            };

            let vec_rows = tx
                .query(
                    &format!(
                        "SELECT v.model, pg_catalog.count(*)::bigint \
                         FROM {s}.record_vectors v \
                         JOIN {s}.record_lane l ON l.lane OPERATOR(pg_catalog.=) v.lane \
                         WHERE l.ns OPERATOR(pg_catalog.=) $1 AND l.kind OPERATOR(pg_catalog.=) $2 \
                         GROUP BY v.model \
                         ORDER BY v.model COLLATE \"C\""
                    ),
                    &[&ns_c, &kind],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let mut vectors = BTreeMap::new();
            for row in vec_rows {
                let model: String = row.get(0);
                let cnt = to_u64(row.get(1))?;
                vectors.insert(model, cnt);
            }

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(LaneStatus {
                state,
                stored,
                affirmed,
                evidence,
                records,
                unindexed,
                with_match,
                postings,
                most_records,
                most_postings,
                vectors,
            }))
        })?;

        match outcome {
            Ok(status) => return Ok(status),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded = keys.keys().copied().collect();
                preloaded.sort_unstable();
            }
        }
    }
    Err(StoreError::Busy)
}
