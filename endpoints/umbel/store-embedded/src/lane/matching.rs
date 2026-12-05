//! `match_records` (records host specification, section 8; D165): for each text, the records
//! whose match field is identical to it and the nearest ones by words, with their scores. The
//! host returns scores only: what to do with one is the calling plugin's.
//!
//! **Every statement is held to three clauses**: the reader may read the record, the view admits
//! its standing, and the call does not exclude it ([`Scope::and_counted`]). So the corpus's size,
//! its tokens, each term's count, the candidates and both lists are the reader's own: a record
//! the reader may not read changes no score, no order and no `cut`. The key filters narrow the
//! candidates and the identical records, never the statistics.
//!
//! **The one refusal for size is the kind's** (section 8.2, after step B4's review): when the
//! kind as a whole holds more postings than the bound, over all its text fields and whoever may
//! read them, every match of it, and every ranked find ([`super::rank`]), is refused and returns
//! nothing. It is checked once a call,
//! before anything else is read, from the count the put and the rebuild keep in
//! `record_postings`, so it is the same for every call and every reader: it says that the kind
//! is past its matching size, and nothing of which records hold which words.
//!
//! The words score is [`umbel_store::lane::score`]'s: BM25 over the lane's terms, scaled so that
//! a text scores 1 against itself, in both directions, the lower kept, with the incoming text
//! counted as one more record of its corpus. When `vectors` is given (section 8.3 and 9.4), if
//! every eligible record with a match value holds a vector for the model, the pool is the union
//! of the 64 highest in `directed(q, d)` and the 64 highest in `meaning(q, d)`, every pooled
//! record gets all three scores, and `nearest` is ordered by `fused` descending then id. When any
//! eligible record lacks a vector for the model, `meaning` is `Incomplete` and hits are scored by
//! words alone.

use std::collections::BTreeMap;

use rusqlite::{Connection, params_from_iter};
use serde_json::Value;
use umbel_store::lane::score::{Corpus, Posting, cosine, directed, fused, round4, score, words};
use umbel_store::lane::{
    LaneRecord, MATCH_POOL, MAX_IDENTICAL, MatchHit, MatchPage, MatchPlan, MatchResult, MatchText,
    MatchVectors, MeaningState, RecordDecl, RecordMatch, StandingView,
};
use umbel_store::{ReaderFilter, StoreError, unit_vector};

use super::find::{records, select};
use super::rank::{Counts, Scope, Step4, candidates, within_bound};
use super::{RECORD_COLUMNS, and_keys, decode_vector, limit_of, refuse_derivation, require_ready};
use crate::SqliteStore;
use crate::error::Fail;
use crate::sql::Sql;

/// Wall-clock breakdown of one [`SqliteStore::lane_match_timed`] call (records host
/// specification, sections 8.2 and 16). Compiled in only with the `testkit` feature.
#[cfg(feature = "testkit")]
#[derive(Debug, Clone, Default)]
pub struct MatchTimings {
    /// `require_ready`, `within_bound`, and the once-a-call corpus (`N`, `L`).
    pub once_a_call: std::time::Duration,
    /// Identical-digest lookups across all texts.
    pub identical: std::time::Duration,
    /// Term document-frequency counts (`Counts::need`) across step 1 and step 6.
    pub counts: std::time::Duration,
    /// Gather (`candidates`, steps 2 and 3) across all texts.
    pub gather: std::time::Duration,
    /// Query direction (`Scope::held`, `directed(q, d)`, `keep_pool`, steps 4 and 5).
    pub query_direction: std::time::Duration,
    /// Vector scan (`has_missing_vector` + `scan_vectors_into_pools`, section 8.3).
    pub vector_scan: std::time::Duration,
    /// Both directions (`terms_of` + step 6 scoring, excluding `counts`) across all texts.
    pub both_directions: std::time::Duration,
    /// Loading the final hit records and standing labels.
    pub hits: std::time::Duration,
    /// Whole `lane_match` call wall time.
    pub total: std::time::Duration,
    /// Distinct terms counted in `Counts` across the call.
    pub distinct_terms_counted: usize,
    /// Total candidate lanes gathered across all texts.
    pub total_candidates: usize,
}

/// Optional timer threaded through [`page`]; zero-sized when `testkit` is not enabled.
#[cfg(feature = "testkit")]
struct MatchProbe<'a>(Option<&'a mut MatchTimings>);

#[cfg(not(feature = "testkit"))]
struct MatchProbe;

#[cfg(not(feature = "testkit"))]
struct TimeMark;

#[cfg(feature = "testkit")]
impl MatchProbe<'_> {
    fn mark(&self) -> Option<std::time::Instant> {
        self.0.as_ref().map(|_| std::time::Instant::now())
    }
    fn add_once_a_call(&mut self, start: Option<std::time::Instant>) {
        if let (Some(t), Some(dst)) = (start, self.0.as_deref_mut()) {
            dst.once_a_call += t.elapsed();
        }
    }
    fn add_identical(&mut self, start: Option<std::time::Instant>) {
        if let (Some(t), Some(dst)) = (start, self.0.as_deref_mut()) {
            dst.identical += t.elapsed();
        }
    }
    fn add_counts(&mut self, start: Option<std::time::Instant>) {
        if let (Some(t), Some(dst)) = (start, self.0.as_deref_mut()) {
            dst.counts += t.elapsed();
        }
    }
    fn add_gather(&mut self, start: Option<std::time::Instant>) {
        if let (Some(t), Some(dst)) = (start, self.0.as_deref_mut()) {
            dst.gather += t.elapsed();
        }
    }
    fn add_query_direction(&mut self, start: Option<std::time::Instant>) {
        if let (Some(t), Some(dst)) = (start, self.0.as_deref_mut()) {
            dst.query_direction += t.elapsed();
        }
    }
    fn add_vector_scan(&mut self, start: Option<std::time::Instant>) {
        if let (Some(t), Some(dst)) = (start, self.0.as_deref_mut()) {
            dst.vector_scan += t.elapsed();
        }
    }
    fn add_both_directions(&mut self, start: Option<std::time::Instant>) {
        if let (Some(t), Some(dst)) = (start, self.0.as_deref_mut()) {
            dst.both_directions += t.elapsed();
        }
    }
    fn add_hits(&mut self, start: Option<std::time::Instant>) {
        if let (Some(t), Some(dst)) = (start, self.0.as_deref_mut()) {
            dst.hits += t.elapsed();
        }
    }
    fn add_candidates(&mut self, n: usize) {
        if let Some(dst) = self.0.as_deref_mut() {
            dst.total_candidates += n;
        }
    }
    fn set_distinct_terms(&mut self, n: usize) {
        if let Some(dst) = self.0.as_deref_mut() {
            dst.distinct_terms_counted = n;
        }
    }
}

#[cfg(not(feature = "testkit"))]
impl MatchProbe {
    fn mark(&self) -> TimeMark {
        TimeMark
    }
    fn add_once_a_call(&mut self, _: TimeMark) {}
    fn add_identical(&mut self, _: TimeMark) {}
    fn add_counts(&mut self, _: TimeMark) {}
    fn add_gather(&mut self, _: TimeMark) {}
    fn add_query_direction(&mut self, _: TimeMark) {}
    fn add_vector_scan(&mut self, _: TimeMark) {}
    fn add_both_directions(&mut self, _: TimeMark) {}
    fn add_hits(&mut self, _: TimeMark) {}
    fn add_candidates(&mut self, _: usize) {}
    fn set_distinct_terms(&mut self, _: usize) {}
}

/// One pooled record with its two directed scores, unrounded, and its meaning score when served.
struct Pooled {
    lane: i64,
    id: String,
    /// `directed(q, d)`.
    to_record: f64,
    /// `words(q, d)`: the lower of the two directions.
    words: f64,
    /// `meaning(q, d)` when meaning is served.
    meaning: Option<f64>,
}

/// One text's words-pool preparation before the optional streaming vector scan and step 6.
struct TextPrep<'a> {
    text: &'a MatchText,
    same: Vec<i64>,
    corpus: Corpus,
    asked: Vec<&'a str>,
    own: f64,
    pool: Vec<Pooled>,
    cut: bool,
}

/// The statement of a text's identical records: the lanes whose match digest is `digest`, by
/// id, at most [`MAX_IDENTICAL`], with the key filters, the reader, the view and the
/// exclusions. One lookup in `record_lane_by_digest`, and a sort of what it finds.
pub(super) fn identical_sql(
    scope: &Scope<'_>,
    keys: &[(u8, Vec<String>)],
    digest: &[u8; 32],
) -> Result<Sql, StoreError> {
    let mut sql = Sql::new("SELECT l.lane FROM record_lane l WHERE l.ns = ");
    sql.bind(scope.ns)
        .push(" AND l.kind = ")
        .bind(scope.decl.kind.as_str())
        .push(" AND l.match_digest = ")
        .bind(digest.as_slice());
    and_keys(&mut sql, keys);
    scope.and_counted(&mut sql);
    // `+l.id`, and not `l.id`: given an order an index could give, the planner reads the kind
    // in id order to save the sort, which is every lane row of the kind for a text that is
    // identical to nothing. The unary plus keeps the column's value and its byte order.
    sql.push(" ORDER BY +l.id LIMIT ")
        .bind(limit_of(MAX_IDENTICAL as u64)?);
    Ok(sql)
}

/// The lanes of the records whose match field is identical to a text of this digest.
fn identical(
    scope: &Scope<'_>,
    keys: &[(u8, Vec<String>)],
    digest: &[u8; 32],
) -> Result<Vec<i64>, Fail> {
    let sql = identical_sql(scope, keys, digest)?;
    let mut statement = scope.conn.prepare_cached(&sql.text)?;
    let lanes = statement
        .query_map(params_from_iter(&sql.params), |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(lanes)
}

/// The statement of the pooled records' whole term lists in the match field, by lane and then
/// by term, under the reader, the view and the exclusions again.
pub(super) fn terms_sql(scope: &Scope<'_>, lanes: &[i64]) -> Sql {
    let mut sql = Sql::new(
        "SELECT t.lane, t.term, t.tf FROM record_terms t JOIN record_lane l ON l.lane = t.lane WHERE t.lane IN ",
    );
    sql.bind_list(lanes.iter().copied())
        .push(" AND t.field IN ")
        .bind_list(scope.fields.iter().map(|field| i64::from(*field)));
    scope.and_counted(&mut sql);
    sql.push(" ORDER BY t.lane, t.term");
    sql
}

/// The statement of the hits' records, by lane, under the reader, the view and the exclusions
/// once more, with what a label needs.
pub(super) fn hits_sql(scope: &Scope<'_>, lanes: &[i64]) -> Sql {
    let mut sql = select(RECORD_COLUMNS, scope.ns, &scope.decl.kind);
    sql.push(" AND l.lane IN ").bind_list(lanes.iter().copied());
    scope.and_counted(&mut sql);
    sql
}

/// Each pooled record's whole term list in the match field, by lane, in the terms' byte order:
/// one statement ([`terms_sql`]).
fn terms_of(scope: &Scope<'_>, pool: &[Pooled]) -> Result<BTreeMap<i64, Vec<(String, u32)>>, Fail> {
    let mut held: BTreeMap<i64, Vec<(String, u32)>> = BTreeMap::new();
    if pool.is_empty() {
        return Ok(held);
    }
    let lanes: Vec<i64> = pool.iter().map(|pooled| pooled.lane).collect();
    let sql = terms_sql(scope, &lanes);
    let mut statement = scope.conn.prepare_cached(&sql.text)?;
    let mut rows = statement.query(params_from_iter(&sql.params))?;
    while let Some(row) = rows.next()? {
        held.entry(row.get(0)?)
            .or_default()
            .push((row.get(1)?, row.get(2)?));
    }
    Ok(held)
}

/// Section 8.2's step 5: keep the [`MATCH_POOL`] candidates with the highest `directed(q, d)`
/// at four places, ties by id in the byte order of its UTF-8. The digits past the fourth place
/// never decide, so every backend pools the same records.
fn keep_pool(pool: &mut Vec<Pooled>) {
    pool.sort_by(|a, b| {
        round4(b.to_record)
            .total_cmp(&round4(a.to_record))
            .then_with(|| a.id.as_bytes().cmp(b.id.as_bytes()))
    });
    pool.truncate(MATCH_POOL);
}

/// Whether any eligible record with a match value lacks a vector of `model` (section 9.4).
/// Held to the exact set of records eligible for the vector scan: the reader, the view, the
/// exclusions and the key filters, with `match_digest IS NOT NULL`.
pub(super) fn missing_vector_sql(
    scope: &Scope<'_>,
    keys: &[(u8, Vec<String>)],
    model: &str,
) -> Sql {
    let mut sql = Sql::new("SELECT EXISTS (SELECT 1 FROM record_lane l WHERE l.ns = ");
    sql.bind(scope.ns)
        .push(" AND l.kind = ")
        .bind(scope.decl.kind.as_str())
        .push(" AND l.match_digest IS NOT NULL");
    and_keys(&mut sql, keys);
    scope.and_counted(&mut sql);
    sql.push(
        " AND NOT EXISTS (SELECT 1 FROM record_vectors v WHERE v.lane = l.lane AND v.model = ",
    )
    .bind(model)
    .push("))");
    sql
}

/// All stored vectors of `model` for records eligible for this call (section 9.4): reader, view,
/// exclusions, key filters and non-null match digest.
pub(super) fn vectors_sql(scope: &Scope<'_>, keys: &[(u8, Vec<String>)], model: &str) -> Sql {
    let mut sql = Sql::new(
        "SELECT l.lane, l.id, v.vector FROM record_vectors v JOIN record_lane l ON l.lane = v.lane WHERE l.ns = ",
    );
    sql.bind(scope.ns)
        .push(" AND l.kind = ")
        .bind(scope.decl.kind.as_str())
        .push(" AND l.match_digest IS NOT NULL AND v.model = ")
        .bind(model);
    and_keys(&mut sql, keys);
    scope.and_counted(&mut sql);
    sql
}

fn has_missing_vector(
    scope: &Scope<'_>,
    keys: &[(u8, Vec<String>)],
    model: &str,
) -> Result<bool, Fail> {
    let sql = missing_vector_sql(scope, keys, model);
    let mut statement = scope.conn.prepare_cached(&sql.text)?;
    let missing: bool = statement.query_row(params_from_iter(&sql.params), |row| row.get(0))?;
    Ok(missing)
}

/// Maintain the top-[`MATCH_POOL`] meaning candidates for one query text, ordered by
/// `round4(meaning)` descending then `id` UTF-8 byte order ascending.
fn insert_top_meaning(top: &mut Vec<(i64, String, f64)>, lane: i64, id: &str, m: f64) {
    let m4 = round4(m);
    if top.len() == MATCH_POOL
        && let Some((_, last_id, last_m)) = top.last()
    {
        let ord = m4
            .total_cmp(&round4(*last_m))
            .reverse()
            .then_with(|| id.as_bytes().cmp(last_id.as_bytes()));
        if !ord.is_lt() {
            return;
        }
    }
    let pos = top.partition_point(|(_, cur_id, cur_m)| {
        let ord = round4(*cur_m)
            .total_cmp(&m4)
            .reverse()
            .then_with(|| cur_id.as_bytes().cmp(id.as_bytes()));
        ord.is_lt()
    });
    top.insert(pos, (lane, id.to_owned(), m));
    if top.len() > MATCH_POOL {
        top.pop();
    }
}

/// Section 8.2's steps 1 to 5 for one text: identical lookup, term counts, gather, query
/// direction and the top-[`MATCH_POOL`] words pool.
#[allow(clippy::too_many_arguments)]
fn prepare_words<'a>(
    scope: &Scope<'_>,
    plan: &MatchPlan,
    text: &'a MatchText,
    stored: &Corpus,
    counts: &mut Counts,
    gather_postings: u64,
    #[cfg(feature = "testkit")] probe: &mut MatchProbe<'_>,
    #[cfg(not(feature = "testkit"))] probe: &mut MatchProbe,
) -> Result<TextPrep<'a>, Fail> {
    // A text whose normalised form is empty has no digest and is identical to nothing.
    let t_id = probe.mark();
    let same = match &text.digest {
        Some(digest) => identical(scope, &plan.keys, digest)?,
        None => Vec::new(),
    };
    probe.add_identical(t_id);
    // 1. Counts for the text's distinct terms, from the call's table.
    let t_counts = probe.mark();
    counts.need(scope, text.terms.iter().map(|(term, _)| term.as_str()))?;
    probe.add_counts(t_counts);
    // The text's corpus is the stored one plus the text itself, as one more record: one more
    // record, its tokens, and one more holder of each of its terms.
    let corpus = Corpus {
        records: stored.records + 1,
        tokens: stored.tokens + u64::from(text.length),
    };
    let asked: Vec<&str> = text.terms.iter().map(|(term, _)| term.as_str()).collect();
    let stored_counts: BTreeMap<&str, u64> =
        asked.iter().map(|term| (*term, counts.df0(term))).collect();
    // 2 and 3. The gather order and the gather, over the stored counts, which no key filter
    // narrows.
    let t_gather = probe.mark();
    let (lanes, cut) = candidates(scope, &plan.keys, &stored_counts, gather_postings)?;
    probe.add_gather(t_gather);
    probe.add_candidates(lanes.len());
    // 4. The query direction, for every candidate. The text's terms are in byte order, so
    // every backend adds in one order.
    let t_qdir = probe.mark();
    let own = score(
        &corpus,
        text.length,
        text.terms.iter().map(|(term, tf)| Posting {
            df: counts.df0(term) + 1,
            tf: *tf,
        }),
    );
    let postings: u64 = asked.iter().map(|term| counts.df0(term)).sum();
    let mut pool: Vec<Pooled> = scope
        .held(&lanes, &asked, postings)?
        .into_iter()
        .map(|held| {
            // A candidate's terms are asked terms, distinct and in byte order, as the text's
            // are: the same additions in the same order as over the text's terms.
            let postings = held.terms.iter().map(|(term, tf)| Posting {
                df: counts.df0(term) + 1,
                tf: *tf,
            });
            Pooled {
                lane: held.lane,
                to_record: directed(score(&corpus, held.length, postings), own),
                words: 0.0,
                meaning: None,
                id: held.id,
            }
        })
        .collect();
    // 5. The words pool.
    keep_pool(&mut pool);
    probe.add_query_direction(t_qdir);
    Ok(TextPrep {
        text,
        same,
        corpus,
        asked,
        own,
        pool,
        cut,
    })
}

/// Section 8.3: stream eligible vectors one row at a time, updating each text's words-pool
/// meaning scores and bounded top-[`MATCH_POOL`] meaning pool, then union the extra lanes.
fn scan_vectors_into_pools(
    scope: &Scope<'_>,
    keys: &[(u8, Vec<String>)],
    model: &str,
    unit_queries: &[Vec<f32>],
    preps: &mut [TextPrep<'_>],
    counts: &Counts,
) -> Result<(), Fail> {
    let words_indices: Vec<BTreeMap<i64, usize>> = preps
        .iter()
        .map(|prep| {
            prep.pool
                .iter()
                .enumerate()
                .map(|(index, pooled)| (pooled.lane, index))
                .collect()
        })
        .collect();
    let mut top_meaning: Vec<Vec<(i64, String, f64)>> = preps
        .iter()
        .map(|_| Vec::with_capacity(MATCH_POOL + 1))
        .collect();

    let sql = vectors_sql(scope, keys, model);
    let mut statement = scope.conn.prepare_cached(&sql.text)?;
    let mut rows = statement.query(params_from_iter(&sql.params))?;
    while let Some(row) = rows.next()? {
        let lane: i64 = row.get(0)?;
        let id: String = row.get(1)?;
        let bytes: Vec<u8> = row.get(2)?;
        let vector = decode_vector(&bytes)?;
        for (t, qvec) in unit_queries.iter().enumerate() {
            let m = cosine(qvec, &vector);
            if let Some(&idx) = words_indices[t].get(&lane) {
                preps[t].pool[idx].meaning = Some(m);
            }
            insert_top_meaning(&mut top_meaning[t], lane, &id, m);
        }
    }

    for (t, prep) in preps.iter_mut().enumerate() {
        let mut extra_lanes = Vec::new();
        let mut extra_meaning: BTreeMap<i64, f64> = BTreeMap::new();
        for (lane, _, m) in top_meaning[t].drain(..) {
            if !words_indices[t].contains_key(&lane) {
                extra_lanes.push(lane);
                extra_meaning.insert(lane, m);
            }
        }
        if !extra_lanes.is_empty() {
            let postings: u64 = prep.asked.iter().map(|term| counts.df0(term)).sum();
            for held in scope.held(&extra_lanes, &prep.asked, postings)? {
                let postings = held.terms.iter().map(|(term, tf)| Posting {
                    df: counts.df0(term) + 1,
                    tf: *tf,
                });
                let to_record = if prep.asked.is_empty() {
                    0.0
                } else {
                    directed(score(&prep.corpus, held.length, postings), prep.own)
                };
                let m = extra_meaning.get(&held.lane).copied().unwrap_or(0.0);
                prep.pool.push(Pooled {
                    lane: held.lane,
                    to_record,
                    words: 0.0,
                    meaning: Some(m),
                    id: held.id,
                });
            }
        }
        for pooled in &mut prep.pool {
            if pooled.meaning.is_none() {
                pooled.meaning = Some(0.0);
            }
        }
    }
    Ok(())
}

/// Section 8.2 step 6 and hit assembly for one text after pooling (and optional vector scan).
fn finish_text(
    scope: &Scope<'_>,
    mut prep: TextPrep<'_>,
    counts: &mut Counts,
    k: usize,
    meaning_weight: Option<f64>,
    #[cfg(feature = "testkit")] probe: &mut MatchProbe<'_>,
    #[cfg(not(feature = "testkit"))] probe: &mut MatchProbe,
) -> Result<MatchResult, Fail> {
    // 6. Both directions: each pooled record's whole term list, and counts for those terms.
    let t_terms = probe.mark();
    let held = terms_of(scope, &prep.pool)?;
    probe.add_both_directions(t_terms);
    let t_counts = probe.mark();
    counts.need(
        scope,
        held.values().flatten().map(|(term, _)| term.as_str()),
    )?;
    probe.add_counts(t_counts);
    let t_score = probe.mark();
    let in_text: BTreeMap<&str, u32> = prep
        .text
        .terms
        .iter()
        .map(|(term, tf)| (term.as_str(), *tf))
        .collect();
    for pooled in &mut prep.pool {
        let terms = held.get(&pooled.lane).map_or(&[][..], Vec::as_slice);
        let length: u32 = terms.iter().map(|(_, tf)| *tf).sum();
        // A term the text holds too has one more holder in this text's corpus.
        let df = |term: &str| counts.df0(term) + u64::from(in_text.contains_key(term));
        let own = score(
            &prep.corpus,
            length,
            terms.iter().map(|(term, tf)| Posting {
                df: df(term),
                tf: *tf,
            }),
        );
        let to_text = score(
            &prep.corpus,
            prep.text.length,
            terms.iter().filter_map(|(term, _)| {
                let tf = in_text.get(term.as_str()).copied()?;
                Some(Posting { df: df(term), tf })
            }),
        );
        pooled.words = words(pooled.to_record, directed(to_text, own));
    }
    // `fused` is computed from the unrounded scores, then every score is rounded to four decimal
    // places. Ordering is by rounded `fused` descending, then by id in UTF-8 byte order.
    let mut ranked: Vec<(&Pooled, f64, Option<f64>, f64)> = prep
        .pool
        .iter()
        .map(|pooled| match meaning_weight {
            Some(weight) => {
                let m = pooled.meaning.unwrap_or(0.0);
                (
                    pooled,
                    round4(pooled.words),
                    Some(round4(m)),
                    round4(fused(weight, m, pooled.words)),
                )
            }
            None => (
                pooled,
                round4(pooled.words),
                None,
                round4(fused(0.0, 0.0, pooled.words)),
            ),
        })
        .collect();
    ranked.sort_by(|a, b| {
        b.3.total_cmp(&a.3)
            .then_with(|| a.0.id.as_bytes().cmp(b.0.id.as_bytes()))
    });
    ranked.truncate(k);
    probe.add_both_directions(t_score);
    // The hits' records, by lane, under the reader, the view and the exclusions once more,
    // each with the label a read gives it.
    let t_hits = probe.mark();
    let mut lanes: Vec<i64> = prep.same.clone();
    lanes.extend(ranked.iter().map(|(pooled, ..)| pooled.lane));
    lanes.sort_unstable();
    lanes.dedup();
    let mut by_lane: BTreeMap<i64, LaneRecord> = BTreeMap::new();
    if !lanes.is_empty() {
        let sql = hits_sql(scope, &lanes);
        by_lane.extend(
            records(scope.conn, &sql, scope.decl, scope.view, scope.reader)?
                .into_iter()
                .map(|read| (read.lane, read.record)),
        );
    }
    let out = MatchResult {
        identical: prep
            .same
            .iter()
            .filter_map(|lane| by_lane.get(lane))
            .map(|record| hit(scope.decl, record, None))
            .collect(),
        nearest: ranked
            .iter()
            .filter_map(|(pooled, words, meaning, fused)| {
                by_lane
                    .get(&pooled.lane)
                    .map(|record| hit(scope.decl, record, Some((*words, *meaning, *fused))))
            })
            .collect(),
        cut: prep.cut,
    };
    probe.add_hits(t_hits);
    Ok(out)
}

/// The value at the match pointer of a record's body.
fn match_text(decl: &RecordDecl, body: &Value) -> String {
    decl.match_pointer()
        .and_then(|pointer| pointer.get(body))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

/// A hit of `record`, with `(words, meaning, fused)` in `nearest` and none in `identical`.
fn hit(
    decl: &RecordDecl,
    record: &LaneRecord,
    scores: Option<(f64, Option<f64>, f64)>,
) -> MatchHit {
    MatchHit {
        id: record.record.id.clone(),
        rev: record.record.rev,
        text: match_text(decl, &record.record.body),
        flags: record.flags.clone(),
        label: record.label.clone(),
        words: scores.map(|(words, _, _)| words),
        meaning: scores.and_then(|(_, meaning, _)| meaning),
        fused: scores.map(|(_, _, fused)| fused),
    }
}

/// Every text of a match, inside one snapshot.
#[allow(clippy::too_many_arguments)]
fn page(
    conn: &Connection,
    ns: &str,
    decl: &RecordDecl,
    query: &RecordMatch,
    plan: &MatchPlan,
    vectors: Option<(&MatchVectors, &[Vec<f32>])>,
    view: &StandingView,
    reader: &ReaderFilter,
    limits: umbel_store::lane::LaneLimits,
    step4: Step4,
    #[cfg(feature = "testkit")] probe: &mut MatchProbe<'_>,
    #[cfg(not(feature = "testkit"))] probe: &mut MatchProbe,
) -> Result<MatchPage, Fail> {
    let fields = [plan.field];
    let mut scope = Scope {
        conn,
        ns,
        decl,
        fields: &fields,
        exclude: &plan.exclude,
        view,
        reader,
        step4,
    };
    // Once a call: the stored part of `N` and `L`, and an empty table of stored counts.
    let t_once = probe.mark();
    let stored = scope.corpus()?;
    scope.step4.tokens = stored.tokens;
    probe.add_once_a_call(t_once);
    let mut counts = Counts::new();
    let mut preps = Vec::with_capacity(plan.texts.len());
    for text in &plan.texts {
        preps.push(prepare_words(
            &scope,
            plan,
            text,
            &stored,
            &mut counts,
            limits.gather_postings,
            probe,
        )?);
    }
    let (meaning_state, meaning_weight) = match vectors {
        None => (MeaningState::Off, None),
        Some((mv, unit_queries)) => {
            let t_vec = probe.mark();
            let res = if has_missing_vector(&scope, &plan.keys, mv.model.as_str())? {
                (MeaningState::Incomplete, None)
            } else {
                scan_vectors_into_pools(
                    &scope,
                    &plan.keys,
                    mv.model.as_str(),
                    unit_queries,
                    &mut preps,
                    &counts,
                )?;
                (MeaningState::Served(mv.model.clone()), Some(mv.weight))
            };
            probe.add_vector_scan(t_vec);
            res
        }
    };
    let k = query.k as usize;
    let mut results = Vec::with_capacity(preps.len());
    for prep in preps {
        results.push(finish_text(
            &scope,
            prep,
            &mut counts,
            k,
            meaning_weight,
            probe,
        )?);
    }
    #[cfg(feature = "testkit")]
    probe.set_distinct_terms(counts.counted_len());
    #[cfg(not(feature = "testkit"))]
    probe.set_distinct_terms(0);
    Ok(MatchPage {
        results,
        admitted: view.admit.clone(),
        meaning: meaning_state,
    })
}

impl SqliteStore {
    pub(crate) fn lane_match(
        &self,
        ns: &str,
        decl: &RecordDecl,
        query: &RecordMatch,
        vectors: Option<&MatchVectors>,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<MatchPage, StoreError> {
        #[cfg(feature = "testkit")]
        let mut probe = MatchProbe(None);
        #[cfg(not(feature = "testkit"))]
        let mut probe = MatchProbe;
        self.lane_match_inner(ns, decl, query, vectors, view, reader, &mut probe)
    }

    /// Match records and return the wall-clock breakdown of each phase (records host
    /// specification, sections 8.2 and 16). Compiled in only with the `testkit` feature.
    ///
    /// # Errors
    /// Same as [`umbel_store::DocumentStore::match_records`].
    #[cfg(feature = "testkit")]
    pub fn lane_match_timed(
        &self,
        ns: &str,
        decl: &RecordDecl,
        query: &RecordMatch,
        vectors: Option<&MatchVectors>,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<(MatchPage, MatchTimings), StoreError> {
        let started = std::time::Instant::now();
        let mut timings = MatchTimings::default();
        let mut probe = MatchProbe(Some(&mut timings));
        let page = self.lane_match_inner(ns, decl, query, vectors, view, reader, &mut probe)?;
        timings.total = started.elapsed();
        Ok((page, timings))
    }

    #[allow(clippy::too_many_arguments)]
    fn lane_match_inner(
        &self,
        ns: &str,
        decl: &RecordDecl,
        query: &RecordMatch,
        vectors: Option<&MatchVectors>,
        view: &StandingView,
        reader: &ReaderFilter,
        #[cfg(feature = "testkit")] probe: &mut MatchProbe<'_>,
        #[cfg(not(feature = "testkit"))] probe: &mut MatchProbe,
    ) -> Result<MatchPage, StoreError> {
        refuse_derivation(reader)?;
        let plan = query.plan(decl)?;
        let unit_queries: Option<Vec<Vec<f32>>> = match vectors {
            Some(mv) => {
                mv.check(plan.texts.len())?;
                let mut scaled = Vec::with_capacity(mv.vectors.len());
                for raw in &mv.vectors {
                    let unit = unit_vector(raw).ok_or_else(|| {
                        StoreError::invalid("a query vector must be finite and non-zero")
                    })?;
                    scaled.push(unit);
                }
                Some(scaled)
            }
            None => None,
        };
        let limits = self.lane_limits();
        let step4 = self.query_direction();
        self.pool().with(|conn| {
            // One snapshot for the kind's state, its size, the statistics, the vectors and every text.
            let tx = conn.transaction()?;
            let t_once = probe.mark();
            require_ready(&tx, ns, decl)?;
            let kind_postings = within_bound(&tx, ns, &decl.kind, limits.match_postings)?;
            probe.add_once_a_call(t_once);
            let vec_arg = vectors.zip(unit_queries.as_deref());
            let step4 = Step4 {
                plan: step4,
                kind_postings,
                tokens: 0,
            };
            page(
                &tx, ns, decl, query, &plan, vec_arg, view, reader, limits, step4, probe,
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;
    use umbel_store::lane::{Pointer, Standing};

    use super::super::rank::{QueryDirectionPlan, counts_sql};
    use super::*;
    use crate::schema::{LANE_SCHEMA, POSTINGS_SCHEMA, SCHEMA};

    /// A database with the lane's tables and nothing in them.
    fn database() -> Connection {
        let conn = Connection::open_in_memory().expect("a database");
        conn.execute_batch(SCHEMA).expect("the schema");
        conn.execute_batch(LANE_SCHEMA).expect("the lane's schema");
        conn.execute_batch(POSTINGS_SCHEMA)
            .expect("the postings' schema");
        conn
    }

    fn decl() -> RecordDecl {
        let pointer = |text: &str| Pointer::parse(text).expect("a pointer");
        RecordDecl {
            kind: "note".to_owned(),
            standing: true,
            text: vec![pointer("/statement")],
            keys: vec![pointer("/bed")],
            matched: Some(0),
        }
    }

    /// A view that admits affirmed records alone, so its standing clause is in every statement.
    fn view() -> StandingView {
        StandingView {
            own: Vec::new(),
            command_writable: Vec::new(),
            person: vec!["human:local".to_owned()],
            admit: vec![Standing::Affirmed],
            levels: Vec::new(),
        }
    }

    /// The marks of the reader clause, the standing clause and the exclusions.
    const COUNTED: [&str; 3] = ["record_access ax", "record_decisions c", "l.id NOT IN"];

    /// `sql` carries each of `clauses` and is a statement SQLite accepts over the lane.
    fn holds(conn: &Connection, what: &str, sql: &Sql, clauses: &[&str]) -> Vec<String> {
        for clause in clauses {
            assert!(sql.text.contains(clause), "{what}: {clause}: {}", sql.text);
        }
        conn.prepare(&format!("EXPLAIN QUERY PLAN {}", sql.text))
            .expect("prepare")
            .query_map(params_from_iter(&sql.params), |row| row.get(3))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    }

    #[test]
    fn identical_is_one_lookup_by_digest_under_the_reader_and_the_view() {
        let conn = database();
        let (decl, view) = (decl(), view());
        let reader = ReaderFilter::tokens(["space"]).expect("a reader");
        let exclude = ["n1".to_owned()];
        let scope = Scope {
            conn: &conn,
            ns: "notes",
            decl: &decl,
            fields: &[0],
            exclude: &exclude,
            view: &view,
            reader: &reader,
            step4: Step4 {
                plan: QueryDirectionPlan::Chosen,
                kind_postings: 0,
                tokens: 0,
            },
        };
        let keys = [(0, vec!["north".to_owned()])];
        let sql = identical_sql(&scope, &keys, &[7; 32]).expect("the statement");
        // The statement is held to every clause: the key filter, the reader, the view's
        // standing and the exclusions.
        let mut clauses = vec!["record_keys k"];
        clauses.extend(COUNTED);
        let plan = holds(&conn, "identical", &sql, &clauses);
        assert!(
            plan[0].contains(
                "SEARCH l USING INDEX record_lane_by_digest (ns=? AND kind=? AND match_digest=?)"
            ),
            "{plan:?}"
        );
    }

    /// The statements that name only lanes an earlier statement returned, and the counts'
    /// statement, each carry the reader, the standing and the exclusions themselves: the
    /// clauses through the trait would not show their absence, since the earlier statement had
    /// them.
    #[test]
    fn every_follow_on_statement_carries_the_reader_the_standing_and_the_exclusions() {
        let conn = database();
        let (decl, view) = (decl(), view());
        let reader = ReaderFilter::tokens(["space"]).expect("a reader");
        let exclude = ["n1".to_owned()];
        let scope = Scope {
            conn: &conn,
            ns: "notes",
            decl: &decl,
            fields: &[0],
            exclude: &exclude,
            view: &view,
            reader: &reader,
            step4: Step4 {
                plan: QueryDirectionPlan::Chosen,
                kind_postings: 0,
                tokens: 0,
            },
        };
        let lanes = [1, 2, 3];
        let terms = ["mulch", "rose"];
        let keys = [(0, vec!["north".to_owned()])];
        for (what, sql) in [
            ("a term's count", counts_sql(&scope, &terms)),
            (
                "a candidate's frequencies",
                scope.frequencies_sql(&lanes, &terms),
            ),
            ("a candidate's length", scope.lengths_sql(&lanes)),
            (
                "a candidate's frequencies by term",
                scope.postings_sql(&terms, "[1,2,3]"),
            ),
            ("a pooled record's terms", terms_sql(&scope, &lanes)),
            ("the hits' records", hits_sql(&scope, &lanes)),
        ] {
            holds(&conn, what, &sql, &COUNTED);
        }
        let mut with_keys = vec!["record_keys k"];
        with_keys.extend(COUNTED);
        for (what, sql) in [
            (
                "missing vector check",
                missing_vector_sql(&scope, &keys, "potion@0123456789abcdef"),
            ),
            (
                "vector scan",
                vectors_sql(&scope, &keys, "potion@0123456789abcdef"),
            ),
        ] {
            holds(&conn, what, &sql, &with_keys);
        }
    }

    fn pooled(id: &str, to_record: f64) -> Pooled {
        Pooled {
            lane: 0,
            id: id.to_owned(),
            to_record,
            words: 0.0,
            meaning: None,
        }
    }

    /// More candidates than the pool holds, all at one score to four places and apart past it:
    /// the pool is the first by id, and the digits past the fourth place decide nothing.
    #[test]
    fn the_pool_ties_at_four_places_and_keeps_the_first_by_id() {
        let count = MATCH_POOL + 6;
        // The higher the id, the higher the unrounded score: by the unrounded score the pool
        // would be the last ids, and by four places and then id it is the first.
        let mut pool: Vec<Pooled> = (0..count)
            .map(|i| pooled(&format!("n{i:03}"), 0.5 + 1e-7 * i as f64))
            .collect();
        pool.reverse();
        // One candidate past the tie by a whole place comes first whatever its id.
        pool.push(pooled("z", 0.5002));
        keep_pool(&mut pool);
        let kept: Vec<&str> = pool.iter().map(|pooled| pooled.id.as_str()).collect();
        let mut expected = vec!["z".to_owned()];
        expected.extend((0..MATCH_POOL - 1).map(|i| format!("n{i:03}")));
        assert_eq!(kept, expected);
    }

    #[test]
    fn a_kind_past_its_bound_is_refused_and_one_at_it_is_not() {
        let conn = database();
        conn.execute(
            "INSERT INTO record_kinds (ns, kind, decl_hash, decl) VALUES ('notes', 'note', 'h', '{}')",
            [],
        )
        .expect("a kind");
        // A kind with no row of postings holds none.
        assert!(
            within_bound(&conn, "notes", "note", 0).is_ok(),
            "an empty kind is within any bound"
        );
        conn.execute(
            "INSERT INTO record_postings (ns, kind, postings) VALUES ('notes', 'note', 10)",
            [],
        )
        .expect("a count");
        assert!(
            within_bound(&conn, "notes", "note", 10).is_ok(),
            "at the bound"
        );
        assert!(matches!(
            within_bound(&conn, "notes", "note", 9),
            Err(Fail::Store(StoreError::LaneTooBroad { limit: 9 }))
        ));
        // Another kind's count is its own.
        assert!(
            within_bound(&conn, "notes", "other", 0).is_ok(),
            "another kind"
        );
    }

    #[test]
    fn insert_top_meaning_matches_full_sort_and_truncate_with_ties_at_four_places() {
        let mut candidates: Vec<(i64, String, f64)> = (0..100usize)
            .map(|i| {
                // Scores tie at four decimal places (0.5000) and differ past the fourth.
                let score = 0.5000 + (i as f64) * 1e-7;
                (i as i64, format!("n{i:03}"), score)
            })
            .collect();
        candidates.push((999, "z".to_owned(), 0.5002));
        candidates.reverse();

        let mut streamed = Vec::with_capacity(MATCH_POOL + 1);
        for (lane, id, m) in &candidates {
            insert_top_meaning(&mut streamed, *lane, id, *m);
        }
        assert_eq!(streamed.len(), MATCH_POOL);

        let mut sorted = candidates;
        sorted.sort_by(|a, b| {
            round4(b.2)
                .total_cmp(&round4(a.2))
                .then_with(|| a.1.as_bytes().cmp(b.1.as_bytes()))
        });
        sorted.truncate(MATCH_POOL);

        let streamed_ids: Vec<&str> = streamed.iter().map(|(_, id, _)| id.as_str()).collect();
        let sorted_ids: Vec<&str> = sorted.iter().map(|(_, id, _)| id.as_str()).collect();
        assert_eq!(streamed_ids, sorted_ids);
    }
}
