//! Engine-independent record-lane matching and ranking rules (records host specification,
//! sections 7, 8.2, 8.3 and 9.4; D165, D245).
//!
//! Every function here is pure and depends on no storage engine: both `umbel-store-embedded` and
//! `umbel-store-postgres` gather the statistics and candidate rows under their own access,
//! standing, locking and sealing boundaries, then call these helpers so pooling, tie-breaking,
//! bidirectional BM25 words scoring, fused ranking, gather selection and `FindOrder::Rank`
//! pagination agree identically on both backends.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use super::MATCH_POOL;
use super::query::{Cursor, MatchText};
use super::score::{Corpus, Posting, directed, fused, round4, score, words};
use crate::document::Rev;

/// Order by a four-decimal-place score descending, then record id in UTF-8 byte order ascending.
fn cmp_score_id(a_score: f64, a_id: &str, b_score: f64, b_id: &str) -> Ordering {
    b_score
        .total_cmp(&a_score)
        .then_with(|| a_id.as_bytes().cmp(b_id.as_bytes()))
}

/// Section 8.2 steps 2–3: which terms to gather under `bound`, and whether the rarest term alone
/// exceeds `bound`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GatherPlan<'a> {
    /// No query term has a positive stored count (`df0 > 0`).
    Empty,
    /// The rarest term alone exceeds `bound`: gather its postings in lane order up to `bound`
    /// eligible lanes, setting `cut = true` if one more eligible lane exists.
    Capped(&'a str),
    /// Gather all of these terms without a per-term limit (`cut = false`).
    Terms(Vec<&'a str>),
}

/// Choose the terms to gather for section 8.2 steps 2–3.
///
/// Terms with `df0 > 0` are ordered by `df0` ascending, then by UTF-8 byte order ascending.
/// When the rarest term alone exceeds `bound`, returns [`GatherPlan::Capped`]; otherwise
/// accumulates terms while the sum of their `df0` stays at or under `bound` (always taking at
/// least the rarest term).
#[must_use]
pub fn plan_gather<'a>(counts: &BTreeMap<&'a str, u64>, bound: u64) -> GatherPlan<'a> {
    let mut order: Vec<(&'a str, u64)> = counts
        .iter()
        .filter(|(_, df)| **df > 0)
        .map(|(term, df)| (*term, *df))
        .collect();
    order.sort_by(|(a, a_df), (b, b_df)| {
        a_df.cmp(b_df).then_with(|| a.as_bytes().cmp(b.as_bytes()))
    });
    let Some((rarest, rarest_df)) = order.first().copied() else {
        return GatherPlan::Empty;
    };
    if rarest_df > bound {
        return GatherPlan::Capped(rarest);
    }
    let mut taken = Vec::new();
    let mut sum = 0u64;
    for (term, df) in order {
        if !taken.is_empty() && sum.checked_add(df).is_none_or(|next| next > bound) {
            break;
        }
        sum += df;
        taken.push(term);
    }
    GatherPlan::Terms(taken)
}

/// One candidate of a `FindOrder::Rank` query (section 7), keyed by a backend-internal row handle.
#[derive(Debug, Clone, PartialEq)]
pub struct ScoredCandidate<K> {
    /// Backend-internal row key (e.g. `lane: i64`).
    pub key: K,
    /// Record id, used for tie-breaking and cursor encoding.
    pub id: String,
    /// First-put revision, used for tie-breaking and cursor encoding.
    pub created: Rev,
    /// Candidate BM25 score already rounded to four decimal places via [`round4`].
    pub score: f64,
}

fn cmp_ranked_candidate(
    a_score: f64,
    a_created: Rev,
    a_id: &str,
    b_score: f64,
    b_created: Rev,
    b_id: &str,
) -> Ordering {
    b_score
        .total_cmp(&a_score)
        .then_with(|| b_created.cmp(&a_created))
        .then_with(|| a_id.as_bytes().cmp(b_id.as_bytes()))
}

/// Sort `scored` in `FindOrder::Rank` order (`score` descending, `created` descending, `id` UTF-8
/// byte order ascending), compute `total` (before cursor filtering), drop entries at or before
/// `after` (when `after` is [`Cursor::Rank`]; non-`Rank` cursor variants are ignored, as
/// [`crate::lane::RecordFind::plan`] already rejects mismatched cursor orders), truncate to
/// `limit`, and encode the `next` cursor when more candidates remain.
///
/// Returns `(total, next)`.
#[must_use]
pub fn rank_find_page<K>(
    scored: &mut Vec<ScoredCandidate<K>>,
    after: Option<&Cursor>,
    limit: usize,
    want_total: bool,
) -> (Option<u64>, Option<String>) {
    scored
        .sort_by(|a, b| cmp_ranked_candidate(a.score, a.created, &a.id, b.score, b.created, &b.id));
    let total = want_total.then_some(scored.len() as u64);
    if let Some(Cursor::Rank(cursor_score, cursor_created, cursor_id)) = after {
        scored.retain(|candidate| {
            cmp_ranked_candidate(
                candidate.score,
                candidate.created,
                &candidate.id,
                *cursor_score,
                *cursor_created,
                cursor_id,
            )
            .is_gt()
        });
    }
    let more = scored.len() > limit;
    scored.truncate(limit);
    let next = more
        .then(|| scored.last())
        .flatten()
        .map(|last| Cursor::Rank(last.score, last.created, last.id.clone()).encode());
    (total, next)
}

/// One pooled candidate in `match_records` (section 8.2 step 5 and section 8.3), carrying
/// unrounded intermediate scores until final rounding in [`rank_match_pool`].
#[derive(Debug, Clone, PartialEq)]
pub struct MatchCandidate<K> {
    /// Backend-internal row key (e.g. `lane: i64`).
    pub key: K,
    /// Record id, used for UTF-8 byte-order tie-breaking.
    pub id: String,
    /// Unrounded `directed(q, d)`.
    pub to_record: f64,
    /// Unrounded `words(q, d)`, filled in by [`score_pool_words`].
    pub words: f64,
    /// Unrounded `meaning(q, d)`, `Some` when meaning is served.
    pub meaning: Option<f64>,
}

/// One candidate in a bounded top-[`MATCH_POOL`] streaming meaning pool (section 8.3).
#[derive(Debug, Clone, PartialEq)]
pub struct MeaningCandidate<K> {
    /// Backend-internal row key (e.g. `lane: i64`).
    pub key: K,
    /// Record id, used for UTF-8 byte-order tie-breaking.
    pub id: String,
    /// Unrounded cosine similarity `meaning(q, d)`.
    pub meaning: f64,
}

/// One ranked nearest hit ready for record hydration (scores rounded to four decimal places).
#[derive(Debug, Clone, PartialEq)]
pub struct RankedMatch<K> {
    /// Backend-internal row key (e.g. `lane: i64`).
    pub key: K,
    /// Rounded `words(q, d)`.
    pub words: f64,
    /// Rounded `meaning(q, d)`, `Some` when meaning is served.
    pub meaning: Option<f64>,
    /// Rounded `fused(q, d)`, computed from unrounded `words` and `meaning`.
    pub fused: f64,
}

/// The corpus of one match text: the stored corpus plus the incoming text as one more record
/// (section 8.2).
#[must_use]
pub fn query_corpus(stored: Corpus, text: &MatchText) -> Corpus {
    Corpus {
        records: stored.records + 1,
        tokens: stored.tokens + u64::from(text.length),
    }
}

/// `score(q, q)` for one match text over `corpus` (section 8.2 step 4), where each term's
/// document frequency is `df0(term) + 1`.
#[must_use]
pub fn query_own_score(corpus: &Corpus, text: &MatchText, df0: impl Fn(&str) -> u64) -> f64 {
    score(
        corpus,
        text.length,
        text.terms.iter().map(|(term, tf)| Posting {
            df: df0(term) + 1,
            tf: *tf,
        }),
    )
}

/// `directed(q, d)` for one candidate record over `corpus` (section 8.2 step 4), given the
/// candidate's asked-term `(term, tf)` pairs in UTF-8 byte order and the query's `own` score.
///
/// Returns `0.0` when `own <= 0.0` (e.g., a tokenless query text).
#[must_use]
pub fn directed_query_to_record<'a>(
    corpus: &Corpus,
    own: f64,
    record_length: u32,
    matched_terms: impl IntoIterator<Item = (&'a str, u32)>,
    df0: impl Fn(&str) -> u64,
) -> f64 {
    if own <= 0.0 {
        return 0.0;
    }
    let postings = matched_terms.into_iter().map(|(term, tf)| Posting {
        df: df0(term) + 1,
        tf,
    });
    directed(score(corpus, record_length, postings), own)
}

/// Section 8.2 step 5: keep at most [`MATCH_POOL`] candidates with the highest `directed(q, d)`
/// rounded to four decimal places, breaking ties by record id in UTF-8 byte order ascending.
///
/// Unrounded `to_record` values are preserved on the retained candidates for step 6.
pub fn keep_pool<K>(pool: &mut Vec<MatchCandidate<K>>) {
    pool.sort_by(|a, b| cmp_score_id(round4(a.to_record), &a.id, round4(b.to_record), &b.id));
    pool.truncate(MATCH_POOL);
}

/// Section 8.3: maintain the top-[`MATCH_POOL`] meaning candidates for one query text, ordered by
/// `round4(meaning)` descending then `id` UTF-8 byte order ascending, while preserving unrounded
/// `meaning` for fused scoring.
pub fn insert_top_meaning<K>(top: &mut Vec<MeaningCandidate<K>>, key: K, id: &str, meaning: f64) {
    let m4 = round4(meaning);
    if top.len() >= MATCH_POOL
        && let Some(last) = top.last()
        && !cmp_score_id(m4, id, round4(last.meaning), &last.id).is_lt()
    {
        return;
    }
    let pos = top.partition_point(|cur| cmp_score_id(round4(cur.meaning), &cur.id, m4, id).is_lt());
    top.insert(
        pos,
        MeaningCandidate {
            key,
            id: id.to_owned(),
            meaning,
        },
    );
    if top.len() > MATCH_POOL {
        top.truncate(MATCH_POOL);
    }
}

/// Section 8.2 step 6: compute bidirectional `words(q, d) = min(directed(q, d), directed(d, q))`
/// for every candidate in `pool`.
///
/// `terms_of` must return each candidate's full match-field term frequencies in UTF-8 byte order;
/// `df0` returns each term's stored document frequency (excluding the incoming text).
pub fn score_pool_words<'a, K>(
    corpus: &Corpus,
    text: &MatchText,
    pool: &mut [MatchCandidate<K>],
    terms_of: impl Fn(&K) -> &'a [(String, u32)],
    df0: impl Fn(&str) -> u64,
) {
    let in_text: BTreeMap<&str, u32> = text
        .terms
        .iter()
        .map(|(term, tf)| (term.as_str(), *tf))
        .collect();
    for pooled in pool {
        let terms = terms_of(&pooled.key);
        let length: u32 = terms.iter().map(|(_, tf)| *tf).sum();
        // A term the text holds too has one more holder in this text's corpus.
        let df = |term: &str| df0(term) + u64::from(in_text.contains_key(term));
        let own = score(
            corpus,
            length,
            terms.iter().map(|(term, tf)| Posting {
                df: df(term),
                tf: *tf,
            }),
        );
        let to_text = score(
            corpus,
            text.length,
            terms.iter().filter_map(|(term, _)| {
                let tf = in_text.get(term.as_str()).copied()?;
                Some(Posting { df: df(term), tf })
            }),
        );
        pooled.words = words(pooled.to_record, directed(to_text, own));
    }
}

/// Compute rounded `(words, meaning, fused)` for every candidate in `pool`, order by rounded
/// `fused` descending then record id UTF-8 byte order ascending, and keep at most `k`.
///
/// `fused` is always computed from the unrounded `words` and `meaning` scores before rounding.
#[must_use]
pub fn rank_match_pool<K: Copy>(
    pool: &[MatchCandidate<K>],
    meaning_weight: Option<f64>,
    k: usize,
) -> Vec<RankedMatch<K>> {
    let mut ranked: Vec<(&str, RankedMatch<K>)> = pool
        .iter()
        .map(|pooled| {
            let (meaning_rounded, fused_raw) = match meaning_weight {
                Some(weight) => {
                    let m = pooled.meaning.unwrap_or(0.0);
                    (Some(round4(m)), fused(weight, m, pooled.words))
                }
                None => (None, fused(0.0, 0.0, pooled.words)),
            };
            (
                pooled.id.as_str(),
                RankedMatch {
                    key: pooled.key,
                    words: round4(pooled.words),
                    meaning: meaning_rounded,
                    fused: round4(fused_raw),
                },
            )
        })
        .collect();
    ranked.sort_by(|(a_id, a), (b_id, b)| cmp_score_id(a.fused, a_id, b.fused, b_id));
    ranked.truncate(k);
    ranked.into_iter().map(|(_, hit)| hit).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lane::FindOrder;

    fn candidate(key: i64, id: &str, to_record: f64) -> MatchCandidate<i64> {
        MatchCandidate {
            key,
            id: id.to_owned(),
            to_record,
            words: 0.0,
            meaning: None,
        }
    }

    #[test]
    fn keep_pool_breaks_four_place_ties_by_utf8_byte_order_and_preserves_unrounded_scores() {
        let count = MATCH_POOL + 6;
        let mut pool: Vec<MatchCandidate<i64>> = (0..count)
            .map(|i| candidate(i as i64, &format!("n{i:03}"), 0.5 + 1e-7 * i as f64))
            .collect();
        pool.reverse();
        pool.push(candidate(900, "z", 0.5002));
        pool.push(candidate(901, "A", 0.5 + 1e-9));
        pool.push(candidate(902, "é", 0.5 + 4e-5));

        keep_pool(&mut pool);
        assert_eq!(pool.len(), MATCH_POOL);
        let ids: Vec<&str> = pool.iter().map(|c| c.id.as_str()).collect();
        let mut expected = vec!["z".to_owned(), "A".to_owned()];
        expected.extend((0..MATCH_POOL - 2).map(|i| format!("n{i:03}")));
        assert_eq!(ids, expected);
        // Unrounded `to_record` is preserved, not overwritten with `round4`.
        assert_eq!(pool[1].to_record, 0.5 + 1e-9);
    }

    #[test]
    fn insert_top_meaning_matches_full_sort_and_truncate_with_ties_at_four_places() {
        let mut candidates: Vec<(i64, String, f64)> = (0..100usize)
            .map(|i| {
                let m = 0.5000 + (i as f64) * 1e-7;
                (i as i64, format!("n{i:03}"), m)
            })
            .collect();
        candidates.push((999, "z".to_owned(), 0.5002));
        candidates.push((998, "A".to_owned(), 0.5000 + 1e-9));
        candidates.push((997, "é".to_owned(), 0.5000 + 4e-5));
        candidates.reverse();

        let mut streamed = Vec::with_capacity(MATCH_POOL + 1);
        for (lane, id, m) in &candidates {
            insert_top_meaning(&mut streamed, *lane, id, *m);
        }
        assert_eq!(streamed.len(), MATCH_POOL);

        let mut sorted = candidates;
        sorted.sort_by(|a, b| cmp_score_id(round4(a.2), &a.1, round4(b.2), &b.1));
        sorted.truncate(MATCH_POOL);

        let streamed_ids: Vec<&str> = streamed.iter().map(|c| c.id.as_str()).collect();
        let sorted_ids: Vec<&str> = sorted.iter().map(|(_, id, _)| id.as_str()).collect();
        assert_eq!(streamed_ids, sorted_ids);
        // Unrounded meaning values are preserved.
        let streamed_raw: Vec<f64> = streamed.iter().map(|c| c.meaning).collect();
        let sorted_raw: Vec<f64> = sorted.iter().map(|(_, _, m)| *m).collect();
        assert_eq!(streamed_raw, sorted_raw);
    }

    #[test]
    fn plan_gather_handles_empty_capped_tie_order_and_greedy_budget() {
        let empty: BTreeMap<&str, u64> = BTreeMap::from([("a", 0), ("b", 0)]);
        assert_eq!(plan_gather(&empty, 10), GatherPlan::Empty);

        // Rarest exceeds bound: tie broken by UTF-8 byte order ("A" < "b").
        let capped = BTreeMap::from([("b", 12), ("A", 12), ("c", 20)]);
        assert_eq!(plan_gather(&capped, 10), GatherPlan::Capped("A"));

        // Exact boundary included (`3 + 4 + 3 == 10`), next term (`2`) pushes to 12 > 10.
        let budget = BTreeMap::from([("t4", 4), ("t3b", 3), ("t3a", 3), ("t5", 5)]);
        assert_eq!(
            plan_gather(&budget, 10),
            GatherPlan::Terms(vec!["t3a", "t3b", "t4"])
        );

        // Overflow safety when bound and df are near u64::MAX.
        let huge = BTreeMap::from([("a", u64::MAX - 1), ("b", u64::MAX - 1)]);
        assert_eq!(plan_gather(&huge, u64::MAX), GatherPlan::Terms(vec!["a"]));
    }

    #[test]
    fn bidirectional_scoring_penalizes_asymmetry_in_both_directions() {
        let stored = Corpus {
            records: 3,
            tokens: 15,
        };
        let text = MatchText::of("rose soil");
        let corpus = query_corpus(stored, &text);
        assert_eq!(
            corpus,
            Corpus {
                records: 4,
                tokens: 17
            }
        );
        assert_eq!(
            text.terms,
            vec![("rose".to_owned(), 1), ("soil".to_owned(), 1)]
        );

        let df_map: BTreeMap<&str, u64> = BTreeMap::from([
            ("rose", 3),
            ("soil", 2),
            ("extra1", 1),
            ("extra2", 1),
            ("extra3", 1),
            ("extra4", 1),
        ]);
        let df0 = |t: &str| df_map.get(t).copied().unwrap_or(0);
        let own = query_own_score(&corpus, &text, df0);

        let exact_terms = vec![("rose".to_owned(), 1), ("soil".to_owned(), 1)];
        let long_terms = vec![
            ("extra1".to_owned(), 1),
            ("extra2".to_owned(), 1),
            ("extra3".to_owned(), 1),
            ("extra4".to_owned(), 1),
            ("rose".to_owned(), 1),
            ("soil".to_owned(), 1),
        ];
        let sub_terms = vec![("rose".to_owned(), 1)];
        let by_key: BTreeMap<i64, Vec<(String, u32)>> =
            BTreeMap::from([(1, exact_terms), (2, long_terms), (3, sub_terms)]);

        let mut pool = vec![
            MatchCandidate {
                key: 1,
                id: "exact".to_owned(),
                to_record: directed_query_to_record(
                    &corpus,
                    own,
                    2,
                    [("rose", 1), ("soil", 1)],
                    df0,
                ),
                words: 0.0,
                meaning: None,
            },
            MatchCandidate {
                key: 2,
                id: "long".to_owned(),
                to_record: directed_query_to_record(
                    &corpus,
                    own,
                    6,
                    [("rose", 1), ("soil", 1)],
                    df0,
                ),
                words: 0.0,
                meaning: None,
            },
            MatchCandidate {
                key: 3,
                id: "sub".to_owned(),
                to_record: directed_query_to_record(&corpus, own, 1, [("rose", 1)], df0),
                words: 0.0,
                meaning: None,
            },
        ];
        score_pool_words(
            &corpus,
            &text,
            &mut pool,
            |k| by_key.get(k).map_or(&[][..], Vec::as_slice),
            df0,
        );

        assert_eq!(round4(pool[0].words), 1.0);
        // `long` had high `to_record`, but reverse direction lowers `words` strictly below `to_record`.
        assert!(pool[1].words < pool[1].to_record);
        // `sub` had `directed(d, q) == 1.0`, so `words` equals the lower forward direction `to_record`.
        assert!((pool[2].words - pool[2].to_record).abs() < 1e-12);
    }

    #[test]
    fn directed_query_to_record_returns_zero_when_query_is_empty() {
        let corpus = Corpus {
            records: 1,
            tokens: 0,
        };
        let empty_text = MatchText::of("!!!");
        let own = query_own_score(&corpus, &empty_text, |_| 0);
        assert_eq!(own, 0.0);
        assert_eq!(
            directed_query_to_record(&corpus, own, 5, [("rose", 1)], |_| 1),
            0.0
        );
    }

    #[test]
    fn rank_match_pool_computes_fused_before_rounding_and_breaks_ties_by_id() {
        // With words = 0.10004 (round4 = 0.1000), meaning = 0.10014 (round4 = 0.1001), and
        // weight = 0.1, fused from unrounded scores is 0.10005 -> round4 = 0.1001, whereas
        // fusing rounded scores would give 0.10001 -> round4 = 0.1000.
        let pool = vec![
            MatchCandidate {
                key: 1,
                id: "b".to_owned(),
                to_record: 0.0,
                words: 0.10004,
                meaning: Some(0.10014),
            },
            MatchCandidate {
                key: 2,
                id: "a".to_owned(),
                to_record: 0.0,
                words: 0.10004,
                meaning: Some(0.10014),
            },
            MatchCandidate {
                key: 3,
                id: "c".to_owned(),
                to_record: 0.0,
                words: 0.10001,
                meaning: Some(0.10001),
            },
        ];
        let ranked = rank_match_pool(&pool, Some(0.1), 2);
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].key, 2); // "a" beats "b" on equal rounded fused (0.1001)
        assert_eq!(ranked[0].words, 0.1);
        assert_eq!(ranked[0].meaning, Some(0.1001));
        assert_eq!(ranked[0].fused, 0.1001);
        assert_eq!(ranked[1].key, 1);

        // Words-only mode leaves `meaning` as `None`.
        let words_only = rank_match_pool(&pool, None, 2);
        assert!(words_only.iter().all(|h| h.meaning.is_none()));
        assert_eq!(words_only[0].key, 2);
        assert_eq!(words_only[0].fused, 0.1);
    }

    #[test]
    fn rank_find_page_orders_ties_and_paginates_with_cursors() {
        let initial = vec![
            ScoredCandidate {
                key: 1,
                id: "b".to_owned(),
                created: 5,
                score: 1.25,
            },
            ScoredCandidate {
                key: 2,
                id: "a".to_owned(),
                created: 5,
                score: 1.25,
            },
            ScoredCandidate {
                key: 3,
                id: "z".to_owned(),
                created: 8,
                score: 1.25,
            },
            ScoredCandidate {
                key: 4,
                id: "top".to_owned(),
                created: 1,
                score: 2.0,
            },
        ];

        // Page 1: limit 2, total requested.
        let mut p1 = initial.clone();
        let (total1, next1) = rank_find_page(&mut p1, None, 2, true);
        assert_eq!(total1, Some(4));
        assert_eq!(
            p1.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            vec!["top", "z"]
        );
        let cursor = Cursor::decode(FindOrder::Rank, next1.as_deref().unwrap()).unwrap();
        assert_eq!(cursor, Cursor::Rank(1.25, 8, "z".to_owned()));

        // Page 2: after cursor, total still reports full count (4), equal (score, created)
        // breaks tie by UTF-8 byte order ("a" < "b").
        let mut p2 = initial;
        let (total2, next2) = rank_find_page(&mut p2, Some(&cursor), 2, true);
        assert_eq!(total2, Some(4));
        assert_eq!(next2, None);
        assert_eq!(
            p2.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            vec!["a", "b"]
        );
    }
}
