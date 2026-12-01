//! Ranked find (`FindOrder::Rank`) and shared multi-epoch BM25 term-count / candidate-gather
//! helpers for `find_records` and `match_records` (records host specification, sections 7 and
//! 8.2; phase 6 specification, sections 4.5 and 4.6).

use std::collections::{BTreeMap, HashMap, HashSet};

use tokio_postgres::Transaction;
use umbel_store::lane::score::{Corpus, Posting, round4, score};
use umbel_store::lane::{
    Cursor, FindPage, FindPlan, LaneLimits, RecordDecl, RecordFind, STAT_TERMS, StandingLabel,
    StandingView, TextPlan,
};
use umbel_store::memory::tokenizer::tokens;
use umbel_store::{Rev, StoreError};

use crate::error::map_pg_error;
use crate::lane::codec::{OpenedRecordLane, RECORD_LANE_SELECT, open_record_lane_row};
use crate::lane::read::{filter_lanes_by_keys, load_lane_records, verify_lane_matches_key_filters};
use crate::lane::standing::evaluate_standing;
use crate::lane::within_bound;
use crate::schema::SchemaName;
use crate::seal::{LookupDomain, lookup_value};
use crate::space::{EpochKeyMap, parse_rev_i64};
use crate::tx::HeadRow;

/// Compute the authenticated per-field `(field, term) -> tf` map of `lane` from its sealed
/// `texts` payload for exact posting verification (`field`, `term`, and `tf`).
pub(crate) fn lane_field_term_frequencies(lane: &OpenedRecordLane) -> HashMap<(u8, String), i32> {
    let mut map = HashMap::new();
    for (field, term, tf) in crate::lane::rotation::retokenize_texts(&lane.payload.texts) {
        map.insert((field, term), i32::try_from(tf).unwrap_or(i32::MAX));
    }
    map
}

/// Verify that one `(field_i16, term, tf)` row from `record_terms` exactly matches `lane`'s
/// authenticated per-field term frequencies.
pub(crate) fn verify_term_posting(
    lane: i64,
    field_i16: i16,
    term: &str,
    tf: i32,
    field_freqs: &HashMap<(u8, String), i32>,
) -> Result<(), StoreError> {
    let field = u8::try_from(field_i16).map_err(|_| {
        StoreError::Corrupt(format!(
            "record_terms posting for lane {lane} has invalid field {field_i16}"
        ))
    })?;
    if field_freqs.get(&(field, term.to_owned())).copied() != Some(tf) {
        return Err(StoreError::Corrupt(format!(
            "record_terms posting (field={field}, tf={tf}) for lane {lane} disagrees with authenticated record_lane texts"
        )));
    }
    Ok(())
}

/// Compute the authenticated term frequencies of `lane` summed across `fields` from its sealed
/// `texts` payload (immune to `record_terms.tf` tampering).
pub(crate) fn lane_term_frequencies(
    lane: &OpenedRecordLane,
    fields: &[u8],
) -> BTreeMap<String, u32> {
    let mut freqs = BTreeMap::new();
    for &field in fields {
        if let Some(text) = lane
            .payload
            .texts
            .get(usize::from(field))
            .and_then(Option::as_deref)
        {
            for tok in tokens(text) {
                *freqs.entry(tok).or_default() += 1;
            }
        }
    }
    freqs
}

/// Token count of `lane` summed across `fields` (from mirror-verified `n0..n3`).
pub(crate) fn lane_fields_length(lane: &OpenedRecordLane, fields: &[u8]) -> u32 {
    let mut sum = 0u32;
    for &field in fields {
        let n = match field {
            0 => lane.mirror.n0,
            1 => lane.mirror.n1,
            2 => lane.mirror.n2,
            3 => lane.mirror.n3,
            _ => 0,
        };
        sum = sum.saturating_add(u32::try_from(n).unwrap_or(0));
    }
    sum
}

/// Multi-epoch term document-frequency (`df0`) cache over `counted_lanes` (reader-readable,
/// view-admitted, non-excluded lanes of one kind, NEVER narrowed by key filters).
pub(crate) struct TermCounts {
    df0: BTreeMap<String, u64>,
}

impl TermCounts {
    pub(crate) fn new() -> Self {
        Self {
            df0: BTreeMap::new(),
        }
    }

    pub(crate) fn df0(&self, term: &str) -> u64 {
        self.df0.get(term).copied().unwrap_or(0)
    }

    /// Count any uncached terms in `terms` via `record_terms` with explicit `access && $reader`,
    /// deduplicated per `lane` and restricted to `counted_lanes`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn need<'t>(
        &mut self,
        tx: &Transaction<'_>,
        schema: &SchemaName,
        head: &HeadRow,
        keys_map: &EpochKeyMap,
        reader_tokens: &[Vec<u8>],
        ns: &str,
        kind: &str,
        fields: &[u8],
        counted_lanes: &HashMap<i64, (OpenedRecordLane, Option<StandingLabel>)>,
        terms: impl IntoIterator<Item = &'t str>,
    ) -> Result<(), StoreError> {
        let mut wanted: Vec<&str> = terms
            .into_iter()
            .filter(|t| !self.df0.contains_key(*t))
            .collect();
        wanted.sort_unstable();
        wanted.dedup();
        if wanted.is_empty() {
            return Ok(());
        }

        let s = schema.as_str();
        let fields_i16: Vec<i16> = fields.iter().map(|&f| i16::from(f)).collect();
        for chunk in wanted.chunks(STAT_TERMS) {
            let mut lookup_to_term: HashMap<Vec<u8>, &str> =
                HashMap::with_capacity(chunk.len() * head.live_epochs.len().max(1));
            let mut all_lookups = Vec::with_capacity(chunk.len() * head.live_epochs.len().max(1));
            for &ep in &head.live_epochs {
                let (_, lk) = keys_map
                    .get(&ep)
                    .ok_or(StoreError::EpochMissing { epoch: ep })?;
                for &term in chunk {
                    let digest = lookup_value(lk, LookupDomain::LaneTerm, term.as_bytes());
                    lookup_to_term.insert(digest.clone(), term);
                    all_lookups.push(digest);
                }
            }
            all_lookups.sort();
            all_lookups.dedup();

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
                    &[&ns, &kind, &fields_i16, &all_lookups, &reader_tokens],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut holders: HashMap<&str, HashSet<i64>> = HashMap::new();
            let mut lane_freqs: HashMap<i64, HashMap<(u8, String), i32>> = HashMap::new();
            for row in rows {
                let field_i16: i16 = row.get(0);
                let lk_bytes: Vec<u8> = row.get(1);
                let lane: i64 = row.get(2);
                let tf: i32 = row.get(3);
                let Some((opened_lane, _)) = counted_lanes.get(&lane) else {
                    continue;
                };
                if let Some(&term) = lookup_to_term.get(&lk_bytes) {
                    let freqs = lane_freqs
                        .entry(lane)
                        .or_insert_with(|| lane_field_term_frequencies(opened_lane));
                    verify_term_posting(lane, field_i16, term, tf, freqs)?;
                    holders.entry(term).or_default().insert(lane);
                }
            }
            for &term in chunk {
                let count = holders.get(term).map_or(0, |s| s.len() as u64);
                self.df0.insert(term.to_owned(), count);
            }
        }
        Ok(())
    }
}

/// Gather candidate lanes for `counts` under section 8.2 steps 1–3 (`gather_postings` bound and
/// exact `cut` semantics), querying `record_terms` with explicit `access && $reader`, verifying
/// every contributing `(field, term, tf)` posting against its authenticated `sealed_lane.texts`,
/// and filtering to `eligible_lanes`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn gather_candidates(
    tx: &Transaction<'_>,
    schema: &SchemaName,
    head: &HeadRow,
    keys_map: &EpochKeyMap,
    reader_tokens: &[Vec<u8>],
    ns: &str,
    kind: &str,
    fields: &[u8],
    counted_lanes: &HashMap<i64, (OpenedRecordLane, Option<StandingLabel>)>,
    eligible_lanes: &HashSet<i64>,
    counts: &BTreeMap<&str, u64>,
    bound: u64,
) -> Result<(Vec<i64>, bool), StoreError> {
    let mut order: Vec<(&str, u64)> = counts
        .iter()
        .filter(|(_, df)| **df > 0)
        .map(|(term, df)| (*term, *df))
        .collect();
    order.sort_by(|(a, a_df), (b, b_df)| {
        a_df.cmp(b_df).then_with(|| a.as_bytes().cmp(b.as_bytes()))
    });
    let Some((rarest, rarest_df)) = order.first().copied() else {
        return Ok((Vec::new(), false));
    };

    let s = schema.as_str();
    let fields_i16: Vec<i16> = fields.iter().map(|&f| i16::from(f)).collect();

    if rarest_df > bound {
        let mut lookups = Vec::with_capacity(head.live_epochs.len());
        for &ep in &head.live_epochs {
            let (_, lk) = keys_map
                .get(&ep)
                .ok_or(StoreError::EpochMissing { epoch: ep })?;
            lookups.push(lookup_value(lk, LookupDomain::LaneTerm, rarest.as_bytes()));
        }
        // Stream through a server-side portal so oversized rarest-term posting lists stop as soon
        // as `bound` eligible lanes plus one overflow lane (`cut = true`) have been seen, while
        // verifying every contributing `(field, rarest, tf)` posting before deduplicating lanes.
        let stmt = tx
            .prepare(&format!(
                "SELECT field, lane, tf FROM {s}.record_terms \
                 WHERE ns OPERATOR(pg_catalog.=) $1 \
                   AND kind OPERATOR(pg_catalog.=) $2 \
                   AND field OPERATOR(pg_catalog.=) ANY($3) \
                   AND term_lookup OPERATOR(pg_catalog.=) ANY($4) \
                   AND access OPERATOR(pg_catalog.&&) $5 \
                 ORDER BY lane ASC, field ASC"
            ))
            .await
            .map_err(|e| map_pg_error(&e))?;
        let portal = tx
            .bind(&stmt, &[&ns, &kind, &fields_i16, &lookups, &reader_tokens])
            .await
            .map_err(|e| map_pg_error(&e))?;

        let mut lanes = Vec::new();
        let mut seen = HashSet::new();
        let mut lane_freqs: HashMap<i64, HashMap<(u8, String), i32>> = HashMap::new();
        let mut cut = false;
        const PORTAL_BATCH: i32 = 1024;
        loop {
            let batch = tx
                .query_portal(&portal, PORTAL_BATCH)
                .await
                .map_err(|e| map_pg_error(&e))?;
            if batch.is_empty() {
                break;
            }
            for row in batch {
                let field_i16: i16 = row.get(0);
                let lane: i64 = row.get(1);
                let tf: i32 = row.get(2);
                if !eligible_lanes.contains(&lane) {
                    continue;
                }
                if let Some((opened_lane, _)) = counted_lanes.get(&lane) {
                    let freqs = lane_freqs
                        .entry(lane)
                        .or_insert_with(|| lane_field_term_frequencies(opened_lane));
                    verify_term_posting(lane, field_i16, rarest, tf, freqs)?;
                }
                if !seen.insert(lane) {
                    continue;
                }
                if lanes.len() as u64 == bound {
                    cut = true;
                    break;
                }
                lanes.push(lane);
            }
            if cut {
                break;
            }
        }
        return Ok((lanes, cut));
    }

    let mut taken = Vec::new();
    let mut sum = 0u64;
    for (term, df) in order {
        if !taken.is_empty() && sum + df > bound {
            break;
        }
        sum += df;
        taken.push(term);
    }

    let mut lookup_to_term: HashMap<Vec<u8>, &str> =
        HashMap::with_capacity(taken.len() * head.live_epochs.len().max(1));
    let mut lookups = Vec::with_capacity(taken.len() * head.live_epochs.len().max(1));
    for &ep in &head.live_epochs {
        let (_, lk) = keys_map
            .get(&ep)
            .ok_or(StoreError::EpochMissing { epoch: ep })?;
        for &term in &taken {
            let digest = lookup_value(lk, LookupDomain::LaneTerm, term.as_bytes());
            lookup_to_term.insert(digest.clone(), term);
            lookups.push(digest);
        }
    }
    lookups.sort();
    lookups.dedup();

    let rows = tx
        .query(
            &format!(
                "SELECT field, term_lookup, lane, tf FROM {s}.record_terms \
                 WHERE ns OPERATOR(pg_catalog.=) $1 \
                   AND kind OPERATOR(pg_catalog.=) $2 \
                   AND field OPERATOR(pg_catalog.=) ANY($3) \
                   AND term_lookup OPERATOR(pg_catalog.=) ANY($4) \
                   AND access OPERATOR(pg_catalog.&&) $5 \
                 ORDER BY lane ASC, field ASC"
            ),
            &[&ns, &kind, &fields_i16, &lookups, &reader_tokens],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut lanes = Vec::new();
    let mut seen = HashSet::new();
    let mut lane_freqs: HashMap<i64, HashMap<(u8, String), i32>> = HashMap::new();
    for r in rows {
        let field_i16: i16 = r.get(0);
        let lk_bytes: Vec<u8> = r.get(1);
        let lane: i64 = r.get(2);
        let tf: i32 = r.get(3);
        if !eligible_lanes.contains(&lane) {
            continue;
        }
        if let Some((opened_lane, _)) = counted_lanes.get(&lane)
            && let Some(&term) = lookup_to_term.get(&lk_bytes)
        {
            let freqs = lane_freqs
                .entry(lane)
                .or_insert_with(|| lane_field_term_frequencies(opened_lane));
            verify_term_posting(lane, field_i16, term, tf, freqs)?;
        }
        if seen.insert(lane) {
            lanes.push(lane);
        }
    }
    Ok((lanes, false))
}

struct Scored {
    lane: i64,
    id: String,
    created: Rev,
    score: f64,
}

impl Scored {
    fn against(&self, score: f64, created: Rev, id: &str) -> std::cmp::Ordering {
        score
            .total_cmp(&self.score)
            .then_with(|| created.cmp(&self.created))
            .then_with(|| self.id.as_bytes().cmp(id.as_bytes()))
    }
}

/// Execute `find_records` with `FindOrder::Rank` inside a `REPEATABLE READ READ ONLY` tx.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn find_ranked_tx(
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
    text: &TextPlan,
    view: &StandingView,
    limits: LaneLimits,
) -> Result<FindPage, StoreError> {
    // Check kind-level posting bound first (before reading any records or terms).
    within_bound(tx, schema, ns, &decl.kind, limits.match_postings).await?;

    if reader_tokens.is_empty() {
        return Ok(FindPage {
            items: Vec::new(),
            next: None,
            total: query.total.then_some(0),
            admitted: view.admit.clone(),
            cut: false,
        });
    }

    let s = schema.as_str();
    let lane_rows = tx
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
        .map_err(|e| map_pg_error(&e))?;

    let mut opened_lanes = Vec::with_capacity(lane_rows.len());
    for row in lane_rows {
        opened_lanes.push(open_record_lane_row(&row, space_id, keys_map)?);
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

    let mut counted_lanes: HashMap<i64, (OpenedRecordLane, Option<StandingLabel>)> = HashMap::new();
    let mut total_tokens = 0u64;
    for lane in opened_lanes {
        if let Some(eval) = standing.get(&lane.mirror.lane)
            && eval.admitted
        {
            total_tokens =
                total_tokens.saturating_add(u64::from(lane_fields_length(&lane, &text.fields)));
            counted_lanes.insert(lane.mirror.lane, (lane, eval.label.clone()));
        }
    }

    let corpus = Corpus {
        records: counted_lanes.len() as u64,
        tokens: total_tokens,
    };

    let key_narrowed = filter_lanes_by_keys(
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
    let eligible_lanes: HashSet<i64> = match key_narrowed {
        None => counted_lanes.keys().copied().collect(),
        Some(allowed) => {
            let mut set = HashSet::new();
            for lane_id in allowed {
                if let Some((lane, _)) = counted_lanes.get(&lane_id) {
                    verify_lane_matches_key_filters(lane, &plan.keys)?;
                    set.insert(lane_id);
                }
            }
            set
        }
    };

    let mut stored_counts = TermCounts::new();
    stored_counts
        .need(
            tx,
            schema,
            head,
            keys_map,
            reader_tokens,
            ns,
            &decl.kind,
            &text.fields,
            &counted_lanes,
            text.terms.iter().map(String::as_str),
        )
        .await?;

    let terms: Vec<&str> = text.terms.iter().map(String::as_str).collect();
    let counts_map: BTreeMap<&str, u64> = terms
        .iter()
        .map(|term| (*term, stored_counts.df0(term)))
        .collect();

    let (candidate_lanes, cut) = gather_candidates(
        tx,
        schema,
        head,
        keys_map,
        reader_tokens,
        ns,
        &decl.kind,
        &text.fields,
        &counted_lanes,
        &eligible_lanes,
        &counts_map,
        limits.gather_postings,
    )
    .await?;

    let mut scored = Vec::with_capacity(candidate_lanes.len());
    for lane_id in candidate_lanes {
        let Some((lane, _)) = counted_lanes.get(&lane_id) else {
            continue;
        };
        let freqs = lane_term_frequencies(lane, &text.fields);
        let postings = terms.iter().filter_map(|term| {
            let tf = freqs.get(*term).copied()?;
            let df = counts_map.get(term).copied()?;
            Some(Posting { df, tf })
        });
        let length = lane_fields_length(lane, &text.fields);
        scored.push(Scored {
            lane: lane_id,
            score: round4(score(&corpus, length, postings)),
            id: lane.mirror.id.clone(),
            created: parse_rev_i64(lane.mirror.created_rev)?,
        });
    }

    scored.sort_by(|a, b| a.against(b.score, b.created, &b.id));
    let total = query.total.then_some(scored.len() as u64);
    if let Some(Cursor::Rank(cursor_score, cursor_created, cursor_id)) = &plan.after {
        scored.retain(|c| c.against(*cursor_score, *cursor_created, cursor_id).is_gt());
    }

    let limit = query.limit as usize;
    let more = scored.len() > limit;
    scored.truncate(limit);
    let next = more
        .then(|| scored.last())
        .flatten()
        .map(|last| Cursor::Rank(last.score, last.created, last.id.clone()).encode());

    let refs: Vec<(&OpenedRecordLane, Option<StandingLabel>)> = scored
        .iter()
        .filter_map(|c| counted_lanes.get(&c.lane).map(|(l, lbl)| (l, lbl.clone())))
        .collect();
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

    let items = scored
        .iter()
        .filter_map(|c| loaded.remove(&c.lane))
        .collect();

    Ok(FindPage {
        items,
        next,
        total,
        admitted: view.admit.clone(),
        cut,
    })
}
