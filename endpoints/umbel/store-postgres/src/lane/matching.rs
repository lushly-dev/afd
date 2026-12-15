//! `match_records` (records host specification, sections 8 and 9.4; D165): identical lookup by
//! keyed `match_digest_lookup`, bidirectional BM25 words scoring over reader-admitted statistics,
//! and exact cosine vector similarity over sealed `record_vectors`.

use std::collections::{BTreeMap, HashMap, HashSet};

use umbel_store::lane::ranking::{
    MatchCandidate, MeaningCandidate, directed_query_to_record, insert_top_meaning, keep_pool,
    query_corpus, query_own_score, rank_match_pool, score_pool_words,
};
use umbel_store::lane::score::{Corpus, cosine};
use umbel_store::lane::{
    LaneLimits, MATCH_POOL, MAX_IDENTICAL, MatchHit, MatchPage, MatchResult, MatchText,
    MatchVectors, MeaningState, RecordDecl, RecordMatch, StandingLabel, StandingView,
};
use umbel_store::{ReaderFilter, StoreError};

use crate::error::map_pg_error;
use crate::lane::codec::{
    OpenedRecordLane, RECORD_LANE_SELECT, RECORD_VECTOR_SELECT, open_record_lane_row,
    open_record_vector_row,
};
use crate::lane::rank::{TermCounts, gather_candidates, lane_fields_length, lane_term_frequencies};
use crate::lane::read::{filter_lanes_by_keys, verify_lane_matches_key_filters};
use crate::lane::standing::evaluate_standing;
use crate::lane::{LANE_BATCH, decode_vector, refuse_derivation, require_ready, within_bound};
use crate::seal::LookupDomain;
use crate::space::{PgSpaceContext, all_epoch_lookups, parse_rev_i64};
use crate::tx::TxAccess;

struct TextPrep<'a> {
    text: &'a MatchText,
    same: Vec<i64>,
    corpus: Corpus,
    asked: Vec<&'a str>,
    own: f64,
    pool: Vec<MatchCandidate<i64>>,
    cut: bool,
}

fn make_hit(
    field_idx: usize,
    lane: &OpenedRecordLane,
    label: Option<StandingLabel>,
    scores: Option<(f64, Option<f64>, f64)>,
) -> Result<MatchHit, StoreError> {
    let text = lane
        .payload
        .texts
        .get(field_idx)
        .and_then(Option::as_deref)
        .unwrap_or_default()
        .to_owned();
    Ok(MatchHit {
        id: lane.mirror.id.clone(),
        rev: parse_rev_i64(lane.mirror.rev)?,
        text,
        flags: lane.payload.parsed_flags()?,
        label,
        words: scores.map(|(w, _, _)| w),
        meaning: scores.and_then(|(_, m, _)| m),
        fused: scores.map(|(_, _, f)| f),
    })
}

/// `DocumentStore::match_records` (sections 8 and 9.4).
#[allow(clippy::too_many_arguments)]
pub(crate) fn match_records_impl(
    ctx: &PgSpaceContext,
    limits: LaneLimits,
    ns: &str,
    decl: &RecordDecl,
    query: &RecordMatch,
    vectors: Option<&MatchVectors>,
    view: &StandingView,
    reader: &ReaderFilter,
) -> Result<MatchPage, StoreError> {
    umbel_store::blocking::check()?;
    refuse_derivation(reader)?;
    let plan = query.plan(decl)?;
    let unit_queries: Option<Vec<Vec<f32>>> = vectors
        .map(|mv| mv.unit_queries(plan.texts.len()))
        .transpose()?;

    let ns_owned = ns.to_owned();
    let decl_owned = decl.clone();
    let k = query.k as usize;
    let plan_owned = plan;
    let vectors_owned = vectors.cloned();
    let unit_queries_owned = unit_queries;
    let view_owned = view.clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    ctx.with_read_snapshot(reader, move |tx, head, tx_access, keys_map| {
        let ns_c = ns_owned.clone();
        let decl_c = decl_owned.clone();
        let plan_c = plan_owned.clone();
        let vectors_c = vectors_owned.clone();
        let unit_queries_c = unit_queries_owned.clone();
        let view_c = view_owned.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        Box::pin(async move {
            let TxAccess::Read(reader_tokens) = tx_access else {
                return Err(umbel_store::lane::derivation_refused());
            };

            // 1. Check readiness and kind-level posting bound before reading any records or terms.
            require_ready(tx, &schema_c, &ns_c, &decl_c).await?;
            within_bound(tx, &schema_c, &ns_c, &decl_c.kind, limits.match_postings).await?;

            if reader_tokens.is_empty() {
                let meaning = match &vectors_c {
                    None => MeaningState::Off,
                    Some(mv) => MeaningState::Served(mv.model.clone()),
                };
                return Ok(MatchPage {
                    results: plan_c
                        .texts
                        .iter()
                        .map(|_| MatchResult {
                            identical: Vec::new(),
                            nearest: Vec::new(),
                            cut: false,
                        })
                        .collect(),
                    admitted: view_c.admit.clone(),
                    meaning,
                });
            }

            let fields = [plan_c.field];
            let field_idx = usize::from(plan_c.field);
            let excluded: HashSet<&str> = plan_c.exclude.iter().map(String::as_str).collect();

            // 2. Load all reader-readable `record_lane` rows with explicit `access && $reader`,
            //    evaluate standing, and exclude `plan.exclude`.
            let s = schema_c.as_str();
            let lane_rows = tx
                .query(
                    &format!(
                        "SELECT {RECORD_LANE_SELECT} FROM {s}.record_lane \
                         WHERE ns OPERATOR(pg_catalog.=) $1 \
                           AND kind OPERATOR(pg_catalog.=) $2 \
                           AND access OPERATOR(pg_catalog.&&) $3"
                    ),
                    &[&ns_c, &decl_c.kind, &reader_tokens],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;

            let mut opened_lanes = Vec::with_capacity(lane_rows.len());
            for row in lane_rows {
                let opened = open_record_lane_row(&row, &space_c, keys_map)?;
                if !excluded.contains(opened.mirror.id.as_str()) {
                    opened_lanes.push(opened);
                }
            }

            let standing = evaluate_standing(
                tx,
                &schema_c,
                &space_c,
                head,
                reader_tokens,
                keys_map,
                &decl_c,
                &view_c,
                &opened_lanes,
            )
            .await?;

            let mut counted_lanes: HashMap<i64, (OpenedRecordLane, Option<StandingLabel>)> =
                HashMap::new();
            let mut stored_tokens = 0u64;
            for lane in opened_lanes {
                if let Some(eval) = standing.get(&lane.mirror.lane)
                    && eval.admitted
                {
                    stored_tokens =
                        stored_tokens.saturating_add(u64::from(lane_fields_length(&lane, &fields)));
                    counted_lanes.insert(lane.mirror.lane, (lane, eval.label.clone()));
                }
            }
            let stored = Corpus {
                records: counted_lanes.len() as u64,
                tokens: stored_tokens,
            };

            // 3. Apply key filters via `record_keys` with explicit `access && $reader` (narrowing
            //    identical, candidates, and vectors — NEVER corpus statistics or `df0`).
            let key_narrowed = filter_lanes_by_keys(
                tx,
                &schema_c,
                head,
                keys_map,
                reader_tokens,
                &ns_c,
                &decl_c.kind,
                &plan_c.keys,
            )
            .await?;
            let eligible_lanes: HashSet<i64> = match key_narrowed {
                None => counted_lanes.keys().copied().collect(),
                Some(allowed) => {
                    let mut set = HashSet::new();
                    for lane_id in allowed {
                        if let Some((lane, _)) = counted_lanes.get(&lane_id) {
                            verify_lane_matches_key_filters(lane, &plan_c.keys)?;
                            set.insert(lane_id);
                        }
                    }
                    set
                }
            };

            // 4. Prepare words pools for every text in `plan.texts`.
            let mut counts = TermCounts::new();
            let mut preps = Vec::with_capacity(plan_c.texts.len());
            for text in &plan_c.texts {
                // Identical lookup by `match_digest_lookup` across all live epochs + `access && $reader`.
                let same = match &text.digest {
                    None => Vec::new(),
                    Some(digest) => {
                        let digest_lookups = all_epoch_lookups(
                            LookupDomain::LaneMatchDigest,
                            digest,
                            &head.live_epochs,
                            keys_map,
                        )?;
                        let id_rows = tx
                            .query(
                                &format!(
                                    "SELECT lane FROM {s}.record_lane \
                                     WHERE ns OPERATOR(pg_catalog.=) $1 \
                                       AND kind OPERATOR(pg_catalog.=) $2 \
                                       AND match_digest_lookup OPERATOR(pg_catalog.=) ANY($3) \
                                       AND access OPERATOR(pg_catalog.&&) $4"
                                ),
                                &[&ns_c, &decl_c.kind, &digest_lookups, &reader_tokens],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        let mut matched: Vec<(i64, &str)> = id_rows
                            .into_iter()
                            .filter_map(|r| {
                                let lane_id: i64 = r.get(0);
                                if !eligible_lanes.contains(&lane_id) {
                                    return None;
                                }
                                let (lane, _) = counted_lanes.get(&lane_id)?;
                                (lane.mirror.match_digest.as_ref() == Some(digest))
                                    .then_some((lane_id, lane.mirror.id.as_str()))
                            })
                            .collect();
                        matched.sort_by(|a, b| a.1.as_bytes().cmp(b.1.as_bytes()));
                        matched.truncate(MAX_IDENTICAL);
                        matched.into_iter().map(|(l, _)| l).collect()
                    }
                };

                counts
                    .need(
                        tx,
                        &schema_c,
                        head,
                        keys_map,
                        reader_tokens,
                        &ns_c,
                        &decl_c.kind,
                        &fields,
                        &counted_lanes,
                        text.terms.iter().map(|(t, _)| t.as_str()),
                    )
                    .await?;

                let corpus = query_corpus(stored, text);
                let asked: Vec<&str> = text.terms.iter().map(|(t, _)| t.as_str()).collect();
                let stored_counts: BTreeMap<&str, u64> =
                    asked.iter().map(|t| (*t, counts.df0(t))).collect();

                let (candidate_lanes, cut) = gather_candidates(
                    tx,
                    &schema_c,
                    head,
                    keys_map,
                    reader_tokens,
                    &ns_c,
                    &decl_c.kind,
                    &fields,
                    &counted_lanes,
                    &eligible_lanes,
                    &stored_counts,
                    limits.gather_postings,
                )
                .await?;

                let own = query_own_score(&corpus, text, |term| counts.df0(term));

                let mut pool = Vec::with_capacity(candidate_lanes.len());
                for lane_id in candidate_lanes {
                    let Some((lane, _)) = counted_lanes.get(&lane_id) else {
                        continue;
                    };
                    let freqs = lane_term_frequencies(lane, &fields);
                    let length = lane_fields_length(lane, &fields);
                    let to_record = directed_query_to_record(
                        &corpus,
                        own,
                        length,
                        asked
                            .iter()
                            .filter_map(|term| freqs.get(*term).copied().map(|tf| (*term, tf))),
                        |term| counts.df0(term),
                    );
                    pool.push(MatchCandidate {
                        key: lane_id,
                        id: lane.mirror.id.clone(),
                        to_record,
                        words: 0.0,
                        meaning: None,
                    });
                }
                keep_pool(&mut pool);
                preps.push(TextPrep {
                    text,
                    same,
                    corpus,
                    asked,
                    own,
                    pool,
                    cut,
                });
            }

            // 5. Optional vector scan over eligible lanes with a match digest (`access && $reader`).
            let (meaning_state, meaning_weight) = match (&vectors_c, &unit_queries_c) {
                (None, _) | (_, None) => (MeaningState::Off, None),
                (Some(mv), Some(unit_queries)) => {
                    let mut eligible_with_match: Vec<i64> = eligible_lanes
                        .iter()
                        .copied()
                        .filter(|lane_id| {
                            counted_lanes
                                .get(lane_id)
                                .is_some_and(|(l, _)| l.mirror.match_digest.is_some())
                        })
                        .collect();
                    eligible_with_match.sort_unstable();

                    // Score each batch of vectors as it arrives and retain only the bounded
                    // `MATCH_POOL` top candidates per text so memory stays O(batch + pool), never
                    // accumulating all decoded vectors across up to 100,000 records (R47).
                    let words_indices: Vec<HashMap<i64, usize>> = preps
                        .iter()
                        .map(|prep| {
                            prep.pool
                                .iter()
                                .enumerate()
                                .map(|(idx, p)| (p.key, idx))
                                .collect()
                        })
                        .collect();
                    let mut top_meaning: Vec<Vec<MeaningCandidate<i64>>> = preps
                        .iter()
                        .map(|_| Vec::with_capacity(MATCH_POOL + 1))
                        .collect();

                    let model_str = mv.model.as_str();
                    let mut scored_vectors = 0usize;
                    for chunk in eligible_with_match.chunks(LANE_BATCH) {
                        let vrows = tx
                            .query(
                                &format!(
                                    "SELECT {RECORD_VECTOR_SELECT} FROM {s}.record_vectors \
                                     WHERE lane OPERATOR(pg_catalog.=) ANY($1) \
                                       AND model OPERATOR(pg_catalog.=) $2 \
                                       AND access OPERATOR(pg_catalog.&&) $3"
                                ),
                                &[&chunk, &model_str, &reader_tokens],
                            )
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        for vrow in vrows {
                            let opened_v = open_record_vector_row(&vrow, &space_c, keys_map)?;
                            let lane_id = opened_v.mirror.lane;
                            let Some((lane, _)) = counted_lanes.get(&lane_id) else {
                                continue;
                            };
                            let vec = decode_vector(&opened_v.vector_bytes)?;
                            scored_vectors += 1;
                            for (t, qvec) in unit_queries.iter().enumerate() {
                                let m = cosine(qvec, &vec);
                                if let Some(&idx) = words_indices[t].get(&lane_id) {
                                    preps[t].pool[idx].meaning = Some(m);
                                }
                                insert_top_meaning(
                                    &mut top_meaning[t],
                                    lane_id,
                                    &lane.mirror.id,
                                    m,
                                );
                            }
                        }
                    }

                    if scored_vectors < eligible_with_match.len() {
                        for prep in &mut preps {
                            for pooled in &mut prep.pool {
                                pooled.meaning = None;
                            }
                        }
                        (MeaningState::Incomplete, None)
                    } else {
                        for (t, prep) in preps.iter_mut().enumerate() {
                            for cand in top_meaning[t].drain(..) {
                                if words_indices[t].contains_key(&cand.key) {
                                    continue;
                                }
                                let Some((lane, _)) = counted_lanes.get(&cand.key) else {
                                    continue;
                                };
                                let freqs = lane_term_frequencies(lane, &fields);
                                let length = lane_fields_length(lane, &fields);
                                let to_record = directed_query_to_record(
                                    &prep.corpus,
                                    prep.own,
                                    length,
                                    prep.asked.iter().filter_map(|term| {
                                        freqs.get(*term).copied().map(|tf| (*term, tf))
                                    }),
                                    |term| counts.df0(term),
                                );
                                prep.pool.push(MatchCandidate {
                                    key: cand.key,
                                    id: lane.mirror.id.clone(),
                                    to_record,
                                    words: 0.0,
                                    meaning: Some(cand.meaning),
                                });
                            }
                            for pooled in &mut prep.pool {
                                if pooled.meaning.is_none() {
                                    pooled.meaning = Some(0.0);
                                }
                            }
                        }

                        (MeaningState::Served(mv.model.clone()), Some(mv.weight))
                    }
                }
            };

            // 6. Bidirectional scoring and final hit assembly for every text.
            let mut results = Vec::with_capacity(preps.len());
            for mut prep in preps {
                let mut pooled_terms: HashMap<i64, Vec<(String, u32)>> =
                    HashMap::with_capacity(prep.pool.len());
                for pooled in &prep.pool {
                    if let Some((lane, _)) = counted_lanes.get(&pooled.key) {
                        let freqs: Vec<(String, u32)> =
                            lane_term_frequencies(lane, &fields).into_iter().collect();
                        pooled_terms.insert(pooled.key, freqs);
                    }
                }
                counts
                    .need(
                        tx,
                        &schema_c,
                        head,
                        keys_map,
                        reader_tokens,
                        &ns_c,
                        &decl_c.kind,
                        &fields,
                        &counted_lanes,
                        pooled_terms
                            .values()
                            .flatten()
                            .map(|(term, _)| term.as_str()),
                    )
                    .await?;

                score_pool_words(
                    &prep.corpus,
                    prep.text,
                    &mut prep.pool,
                    |lane| pooled_terms.get(lane).map_or(&[][..], Vec::as_slice),
                    |term| counts.df0(term),
                );
                let ranked = rank_match_pool(&prep.pool, meaning_weight, k);

                let mut identical_hits = Vec::with_capacity(prep.same.len());
                for lane_id in &prep.same {
                    if let Some((lane, label)) = counted_lanes.get(lane_id) {
                        identical_hits.push(make_hit(field_idx, lane, label.clone(), None)?);
                    }
                }
                let mut nearest_hits = Vec::with_capacity(ranked.len());
                for ranked_hit in ranked {
                    if let Some((lane, label)) = counted_lanes.get(&ranked_hit.key) {
                        nearest_hits.push(make_hit(
                            field_idx,
                            lane,
                            label.clone(),
                            Some((ranked_hit.words, ranked_hit.meaning, ranked_hit.fused)),
                        )?);
                    }
                }
                results.push(MatchResult {
                    identical: identical_hits,
                    nearest: nearest_hits,
                    cut: prep.cut,
                });
            }

            Ok(MatchPage {
                results,
                admitted: view_c.admit.clone(),
                meaning: meaning_state,
            })
        })
    })
}
