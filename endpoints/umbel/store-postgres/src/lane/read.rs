//! `read_record`, `find_records` (`Id` and `Recent` orders), and shared reader-filtered SQL
//! helpers for `record_keys`, `record_terms`, `record_lane`, and `records` (records host
//! specification, section 7; phase 6 specification, sections 4.5 and 4.6).

use std::collections::{BTreeMap, HashMap, HashSet};

use tokio_postgres::Transaction;
use umbel_store::lane::{
    Cursor, FindOrder, FindPage, FindPlan, LaneLimits, LaneRecord, RecordDecl, RecordFind,
    StandingLabel, StandingView,
};
use umbel_store::{ReaderFilter, Record, StoreError};

use crate::documents_codec::{RECORD_FULL_SELECT, open_record_full};
use crate::error::map_pg_error;
use crate::lane::codec::{OpenedRecordLane, RECORD_LANE_SELECT, open_record_lane_row};
use crate::lane::rank::find_ranked_tx;
use crate::lane::standing::evaluate_standing;
use crate::lane::{LANE_BATCH, refuse_derivation, require_ready};
use crate::schema::SchemaName;
use crate::seal::LookupDomain;
use crate::space::{
    EpochKeyMap, PgSpaceContext, all_epoch_lookups, many_epoch_lookups, parse_rev_i64,
};
use crate::tx::{HeadRow, TxAccess};

/// Evaluate key filters via `record_keys` with explicit `access && $reader`, returning `None`
/// when `keys` is empty (no filter) or `Some(allowed_lanes)` as the intersection of all filters.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn filter_lanes_by_keys(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    head: &HeadRow,
    keys_map: &EpochKeyMap,
    reader_tokens: &[Vec<u8>],
    ns: &str,
    kind: &str,
    key_filters: &[(u8, Vec<String>)],
) -> Result<Option<HashSet<i64>>, StoreError> {
    if key_filters.is_empty() {
        return Ok(None);
    }
    let s = schema.as_str();
    let mut allowed: Option<HashSet<i64>> = None;
    for (pos, values) in key_filters {
        if values.is_empty() {
            return Ok(Some(HashSet::new()));
        }
        let pos_i16 = i16::from(*pos);
        let value_lookups = many_epoch_lookups(
            LookupDomain::LaneKeyValue,
            values.iter().map(String::as_bytes),
            &head.live_epochs,
            keys_map,
        )?;
        let rows = tx
            .query(
                &format!(
                    "SELECT DISTINCT lane FROM {s}.record_keys \
                     WHERE ns OPERATOR(pg_catalog.=) $1 \
                       AND kind OPERATOR(pg_catalog.=) $2 \
                       AND key_pos OPERATOR(pg_catalog.=) $3 \
                       AND value_lookup OPERATOR(pg_catalog.=) ANY($4) \
                       AND access OPERATOR(pg_catalog.&&) $5"
                ),
                &[&ns, &kind, &pos_i16, &value_lookups, &reader_tokens],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let set: HashSet<i64> = rows.into_iter().map(|r| r.get::<_, i64>(0)).collect();
        allowed = Some(match allowed {
            None => set,
            Some(prev) => prev.intersection(&set).copied().collect(),
        });
        if allowed.as_ref().is_some_and(HashSet::is_empty) {
            return Ok(allowed);
        }
    }
    Ok(allowed)
}

/// Verify that an opened `record_lane`'s authenticated `keys` actually satisfy `key_filters`
/// (fail-closed tamper defense against modified `record_keys.value_lookup`).
pub(crate) fn verify_lane_matches_key_filters(
    lane: &OpenedRecordLane,
    key_filters: &[(u8, Vec<String>)],
) -> Result<(), StoreError> {
    for (pos, wanted) in key_filters {
        let matched = lane
            .payload
            .keys
            .iter()
            .any(|(k, v)| k == pos && wanted.iter().any(|w| w == v));
        if !matched {
            return Err(StoreError::Corrupt(format!(
                "record_keys row for lane {} disagrees with authenticated record_lane keys",
                lane.mirror.lane
            )));
        }
    }
    Ok(())
}

pub(crate) type LaneTermPostings = HashMap<i64, Vec<(i16, String, i32)>>;

/// Fetch every contributing `(field, term, tf)` posting for lanes holding any of `terms` in any of
/// `fields` via `record_terms` with explicit `access && $reader`, keyed by `lane` so callers can
/// verify each posting against its authenticated `sealed_lane.texts` before deduplicating.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn filter_lanes_by_terms(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    head: &HeadRow,
    keys_map: &EpochKeyMap,
    reader_tokens: &[Vec<u8>],
    ns: &str,
    kind: &str,
    fields: &[u8],
    terms: &[String],
) -> Result<LaneTermPostings, StoreError> {
    if fields.is_empty() || terms.is_empty() {
        return Ok(HashMap::new());
    }
    let s = schema.as_str();
    let fields_i16: Vec<i16> = fields.iter().map(|&f| i16::from(f)).collect();
    let mut lookup_to_term: HashMap<Vec<u8>, &str> =
        HashMap::with_capacity(terms.len() * head.live_epochs.len().max(1));
    let mut term_lookups = Vec::with_capacity(terms.len() * head.live_epochs.len().max(1));
    for &ep in &head.live_epochs {
        let (_, lk) = keys_map
            .get(&ep)
            .ok_or(StoreError::EpochMissing { epoch: ep })?;
        for term in terms {
            let digest = crate::seal::lookup_value(lk, LookupDomain::LaneTerm, term.as_bytes());
            lookup_to_term.insert(digest.clone(), term.as_str());
            term_lookups.push(digest);
        }
    }
    term_lookups.sort();
    term_lookups.dedup();
    let rows = tx
        .query(
            &format!(
                "SELECT field, term_lookup, lane, tf FROM {s}.record_terms \
                 WHERE ns OPERATOR(pg_catalog.=) $1 \
                   AND kind OPERATOR(pg_catalog.=) $2 \
                   AND field OPERATOR(pg_catalog.=) ANY($3) \
                   AND term_lookup OPERATOR(pg_catalog.=) ANY($4) \
                   AND access OPERATOR(pg_catalog.&&) $5"
            ),
            &[&ns, &kind, &fields_i16, &term_lookups, &reader_tokens],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut by_lane: HashMap<i64, Vec<(i16, String, i32)>> = HashMap::new();
    for r in rows {
        let field_i16: i16 = r.get(0);
        let lk_bytes: Vec<u8> = r.get(1);
        let lane: i64 = r.get(2);
        let tf: i32 = r.get(3);
        if let Some(&term) = lookup_to_term.get(&lk_bytes) {
            by_lane
                .entry(lane)
                .or_default()
                .push((field_i16, term.to_owned(), tf));
        }
    }
    Ok(by_lane)
}

/// Load the underlying `records` rows for `lanes` under explicit `access && $reader` and assemble
/// [`LaneRecord`]s keyed by `lane`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn load_lane_records(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    keys_map: &EpochKeyMap,
    reader_tokens: &[Vec<u8>],
    ns: &str,
    kind: &str,
    items: &[(&OpenedRecordLane, Option<StandingLabel>)],
) -> Result<BTreeMap<i64, LaneRecord>, StoreError> {
    let mut out = BTreeMap::new();
    if items.is_empty() {
        return Ok(out);
    }
    let s = schema.as_str();
    for chunk in items.chunks(LANE_BATCH) {
        let id_lookups = many_epoch_lookups(
            LookupDomain::RecordId,
            chunk.iter().map(|(l, _)| l.mirror.id.as_bytes()),
            &head.live_epochs,
            keys_map,
        )?;
        let rows = tx
            .query(
                &format!(
                    "SELECT {RECORD_FULL_SELECT} FROM {s}.records \
                     WHERE ns OPERATOR(pg_catalog.=) $1 \
                       AND kind OPERATOR(pg_catalog.=) $2 \
                       AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                       AND access OPERATOR(pg_catalog.&&) $4"
                ),
                &[&ns, &kind, &id_lookups, &reader_tokens],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

        let mut recs_by_id: HashMap<String, Record> = HashMap::with_capacity(rows.len());
        for row in rows {
            let (rec, _, _, _, _) = open_record_full(&row, space_id, keys_map)?;
            recs_by_id.insert(rec.id.clone(), rec);
        }

        for (lane, label) in chunk {
            let Some(record) = recs_by_id.remove(&lane.mirror.id) else {
                return Err(StoreError::Corrupt(format!(
                    "record_lane {} has no matching readable records row",
                    lane.mirror.lane
                )));
            };
            out.insert(
                lane.mirror.lane,
                LaneRecord {
                    record,
                    created_at: lane.payload.created_at.clone(),
                    flags: lane.payload.parsed_flags()?,
                    label: label.clone(),
                },
            );
        }
    }
    Ok(out)
}

/// `DocumentStore::read_record` (section 7).
pub(crate) fn read_record_impl(
    ctx: &PgSpaceContext,
    ns: &str,
    decl: &RecordDecl,
    id: &str,
    view: &StandingView,
    reader: &ReaderFilter,
) -> Result<Option<LaneRecord>, StoreError> {
    umbel_store::blocking::check()?;
    refuse_derivation(reader)?;
    decl.check()?;

    let ns_owned = ns.to_owned();
    let decl_owned = decl.clone();
    let id_owned = id.to_owned();
    let view_owned = view.clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    ctx.with_read_snapshot(reader, move |tx, head, tx_access, keys| {
        let ns_c = ns_owned.clone();
        let decl_c = decl_owned.clone();
        let id_c = id_owned.clone();
        let view_c = view_owned.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        Box::pin(async move {
            let TxAccess::Read(reader_tokens) = tx_access else {
                return Err(StoreError::invalid(
                    "the record lane refuses a derivation reader",
                ));
            };
            require_ready(tx, &schema_c, &ns_c, &decl_c).await?;
            if reader_tokens.is_empty() {
                return Ok(None);
            }

            let id_lookups = all_epoch_lookups(
                LookupDomain::RecordId,
                id_c.as_bytes(),
                &head.live_epochs,
                keys,
            )?;
            let s = schema_c.as_str();
            let rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                         WHERE ns OPERATOR(pg_catalog.=) $1 \
                           AND kind OPERATOR(pg_catalog.=) $2 \
                           AND id_lookup OPERATOR(pg_catalog.=) ANY($3) \
                           AND access OPERATOR(pg_catalog.&&) $4"
                    ),
                    &[&ns_c, &decl_c.kind, &id_lookups, reader_tokens],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut found = None;
            for row in rows {
                let opened = open_record_lane_row(&row, &space_c, keys)?;
                if opened.mirror.id == id_c {
                    found = Some(opened);
                    break;
                }
            }
            let Some(lane) = found else {
                return Ok(None);
            };

            let standing = evaluate_standing(
                tx,
                &schema_c,
                &space_c,
                head,
                reader_tokens,
                keys,
                &decl_c,
                &view_c,
                std::slice::from_ref(&lane),
            )
            .await?;
            let Some(eval) = standing.get(&lane.mirror.lane) else {
                return Ok(None);
            };
            if !eval.admitted {
                return Ok(None);
            }

            let mut loaded = load_lane_records(
                tx,
                &schema_c,
                &space_c,
                head,
                keys,
                reader_tokens,
                &ns_c,
                &decl_c.kind,
                &[(&lane, eval.label.clone())],
            )
            .await?;
            Ok(loaded.remove(&lane.mirror.lane))
        })
    })
}

/// `DocumentStore::find_records` (section 7).
pub(crate) fn find_records_impl(
    ctx: &PgSpaceContext,
    limits: LaneLimits,
    ns: &str,
    decl: &RecordDecl,
    query: &RecordFind,
    view: &StandingView,
    reader: &ReaderFilter,
) -> Result<FindPage, StoreError> {
    umbel_store::blocking::check()?;
    refuse_derivation(reader)?;
    let plan = query.plan(decl)?;

    let ns_owned = ns.to_owned();
    let decl_owned = decl.clone();
    let query_owned = query.clone();
    let plan_owned = plan;
    let view_owned = view.clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    ctx.with_read_snapshot(reader, move |tx, head, tx_access, keys| {
        let ns_c = ns_owned.clone();
        let decl_c = decl_owned.clone();
        let query_c = query_owned.clone();
        let plan_c = plan_owned.clone();
        let view_c = view_owned.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        Box::pin(async move {
            let TxAccess::Read(reader_tokens) = tx_access else {
                return Err(StoreError::invalid(
                    "the record lane refuses a derivation reader",
                ));
            };
            require_ready(tx, &schema_c, &ns_c, &decl_c).await?;

            match (&plan_c.text, query_c.order) {
                (Some(text_plan), FindOrder::Rank) => {
                    find_ranked_tx(
                        tx,
                        &schema_c,
                        &space_c,
                        head,
                        reader_tokens,
                        keys,
                        &ns_c,
                        &decl_c,
                        &query_c,
                        &plan_c,
                        text_plan,
                        &view_c,
                        limits,
                    )
                    .await
                }
                _ => {
                    find_listed_tx(
                        tx,
                        &schema_c,
                        &space_c,
                        head,
                        reader_tokens,
                        keys,
                        &ns_c,
                        &decl_c,
                        &query_c,
                        &plan_c,
                        &view_c,
                    )
                    .await
                }
            }
        })
    })
}

#[allow(clippy::too_many_arguments)]
async fn find_listed_tx(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    space_id: &str,
    head: &HeadRow,
    reader_tokens: &[Vec<u8>],
    keys_map: &EpochKeyMap,
    ns: &str,
    decl: &RecordDecl,
    query: &RecordFind,
    plan: &FindPlan,
    view: &StandingView,
) -> Result<FindPage, StoreError> {
    if reader_tokens.is_empty() {
        return Ok(FindPage {
            items: Vec::new(),
            next: None,
            total: query.total.then_some(0),
            admitted: view.admit.clone(),
            cut: false,
        });
    }

    let mut narrowed = filter_lanes_by_keys(
        tx,
        schema,
        head,
        keys_map,
        reader_tokens,
        ns,
        &decl.kind,
        &plan.keys,
    )
    .await?;
    if narrowed.as_ref().is_some_and(HashSet::is_empty) {
        return Ok(FindPage {
            items: Vec::new(),
            next: None,
            total: query.total.then_some(0),
            admitted: view.admit.clone(),
            cut: false,
        });
    }

    let mut term_postings: Option<LaneTermPostings> = None;
    if let Some(text) = &plan.text {
        let postings = filter_lanes_by_terms(
            tx,
            schema,
            head,
            keys_map,
            reader_tokens,
            ns,
            &decl.kind,
            &text.fields,
            &text.terms,
        )
        .await?;
        let term_lanes: HashSet<i64> = postings.keys().copied().collect();
        term_postings = Some(postings);
        narrowed = Some(match narrowed {
            None => term_lanes,
            Some(prev) => prev.intersection(&term_lanes).copied().collect(),
        });
        if narrowed.as_ref().is_some_and(HashSet::is_empty) {
            return Ok(FindPage {
                items: Vec::new(),
                next: None,
                total: query.total.then_some(0),
                admitted: view.admit.clone(),
                cut: false,
            });
        }
    }

    let s = schema.as_str();
    let lane_rows = match &narrowed {
        Some(ids) => {
            let mut sorted_ids: Vec<i64> = ids.iter().copied().collect();
            sorted_ids.sort_unstable();
            let mut collected = Vec::with_capacity(sorted_ids.len());
            for chunk in sorted_ids.chunks(LANE_BATCH) {
                let rows = tx
                    .query(
                        &format!(
                            "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                             WHERE ns OPERATOR(pg_catalog.=) $1 \
                               AND kind OPERATOR(pg_catalog.=) $2 \
                               AND lane OPERATOR(pg_catalog.=) ANY($3) \
                               AND access OPERATOR(pg_catalog.&&) $4"
                        ),
                        &[&ns, &decl.kind, &chunk, &reader_tokens],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                collected.extend(rows);
            }
            collected
        }
        None => tx
            .query(
                &format!(
                    "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                     WHERE ns OPERATOR(pg_catalog.=) $1 \
                       AND kind OPERATOR(pg_catalog.=) $2 \
                       AND access OPERATOR(pg_catalog.&&) $3"
                ),
                &[&ns, &decl.kind, &reader_tokens],
            )
            .await
            .map_err(|e| map_pg_error(&e))?,
    };

    let mut opened_lanes = Vec::with_capacity(lane_rows.len());
    for row in lane_rows {
        let opened = open_record_lane_row(&row, space_id, keys_map)?;
        verify_lane_matches_key_filters(&opened, &plan.keys)?;
        if let Some(ref postings_map) = term_postings
            && let Some(postings) = postings_map.get(&opened.mirror.lane)
        {
            let field_freqs = crate::lane::rank::lane_field_term_frequencies(&opened);
            for (field_i16, term, tf) in postings {
                crate::lane::rank::verify_term_posting(
                    opened.mirror.lane,
                    *field_i16,
                    term,
                    *tf,
                    &field_freqs,
                )?;
            }
        }
        opened_lanes.push(opened);
    }

    let standing = evaluate_standing(
        tx,
        schema,
        space_id,
        head,
        reader_tokens,
        keys_map,
        decl,
        view,
        &opened_lanes,
    )
    .await?;

    let mut admitted: Vec<(OpenedRecordLane, Option<StandingLabel>)> = opened_lanes
        .into_iter()
        .filter_map(|lane| {
            let eval = standing.get(&lane.mirror.lane)?;
            eval.admitted.then(|| (lane, eval.label.clone()))
        })
        .collect();

    // Order in the host using decrypted ids (UTF-8 byte order) and `created_rev`.
    match query.order {
        FindOrder::Recent => {
            admitted.sort_by(|(a, _), (b, _)| {
                b.mirror
                    .created_rev
                    .cmp(&a.mirror.created_rev)
                    .then_with(|| a.mirror.id.as_bytes().cmp(b.mirror.id.as_bytes()))
            });
        }
        _ => {
            admitted.sort_by(|(a, _), (b, _)| a.mirror.id.as_bytes().cmp(b.mirror.id.as_bytes()));
        }
    }

    let total = query.total.then_some(admitted.len() as u64);

    // Apply exclusive cursor (`after`).
    if let Some(cursor) = &plan.after {
        admitted.retain(|(lane, _)| match cursor {
            Cursor::Id(after_id) => lane.mirror.id.as_bytes() > after_id.as_bytes(),
            Cursor::Recent(after_rev, after_id) => {
                let created = u64::try_from(lane.mirror.created_rev).unwrap_or(0);
                created < *after_rev
                    || (created == *after_rev && lane.mirror.id.as_bytes() > after_id.as_bytes())
            }
            Cursor::Rank(..) => true,
        });
    }

    let limit = query.limit as usize;
    let more = admitted.len() > limit;
    admitted.truncate(limit);

    let next = if more {
        admitted
            .last()
            .map(|(last, _)| -> Result<String, StoreError> {
                let cursor = match query.order {
                    FindOrder::Recent => Cursor::Recent(
                        parse_rev_i64(last.mirror.created_rev)?,
                        last.mirror.id.clone(),
                    ),
                    _ => Cursor::Id(last.mirror.id.clone()),
                };
                Ok(cursor.encode())
            })
            .transpose()?
    } else {
        None
    };

    let refs: Vec<(&OpenedRecordLane, Option<StandingLabel>)> =
        admitted.iter().map(|(l, lbl)| (l, lbl.clone())).collect();
    let mut loaded = load_lane_records(
        tx,
        schema,
        space_id,
        head,
        keys_map,
        reader_tokens,
        ns,
        &decl.kind,
        &refs,
    )
    .await?;

    let items = admitted
        .iter()
        .filter_map(|(l, _)| loaded.remove(&l.mirror.lane))
        .collect();

    Ok(FindPage {
        items,
        next,
        total,
        admitted: view.admit.clone(),
        cut: false,
    })
}
