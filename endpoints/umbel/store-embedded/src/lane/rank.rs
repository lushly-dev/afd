//! A find under order `rank` (records host specification, sections 7 and 8.2): the once-a-call
//! statistics, the gather under its bound, and the query direction's score, over the searched
//! fields, without counting the query as a record. A match ([`super::matching`]) runs the same
//! statements over its match field, with its excluded ids left out of each.
//!
//! Over several fields a record's frequency for a term is its sum over them, its length the sum
//! of their token counts, and a count is of the records that hold the term in any of them.
//!
//! A ranked find is refused, as a match is, when its kind as a whole holds more postings than
//! the bound ([`within_bound`], after step B4's focused review): its counts read every posting
//! of each query term, whoever may read it, so its work grows with the kind. The bound is the
//! same for every reader and every text, so no refusal depends on which records hold a word.
//! A find by id, by recency or by keys alone is never refused for its size.

use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension, params, params_from_iter};
use umbel_store::lane::score::{Corpus, Posting, round4, score};
use umbel_store::lane::{
    Cursor, FindPage, FindPlan, LaneLimits, RecordDecl, RecordFind, STAT_TERMS, StandingView,
    TextPlan,
};
use umbel_store::{ReaderFilter, Rev, StoreError};

use super::find::{records, select};
use super::{LANE_BATCH, RECORD_COLUMNS, and_keys, and_visible, limit_of, position};
use crate::error::{Fail, to_u64};
use crate::sql::Sql;

/// How step 4 of section 8.2 reads its candidates' frequencies and lengths (#4022). Both plans
/// return the same candidates with the same numbers; they differ in what they read.
///
/// - **By lane**: two statements a batch of [`LANE_BATCH`] candidates, each a lookup per lane
///   ([`Scope::frequencies_sql`] and [`Scope::lengths_sql`]). Its work follows the candidates.
/// - **By term**: one statement over the asked terms' postings, a range of `record_terms`'
///   primary key a term, joined to the candidate set ([`Scope::postings_sql`]). Its work follows
///   the asked terms' postings, which every gathered candidate holds at least one of.
///
/// A served store always chooses ([`QueryDirectionPlan::Chosen`], [`Step4::by_term`]). The other
/// two values force a plan, for tests that hold the two to one answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum QueryDirectionPlan {
    /// Chosen from the call's counts and candidates.
    #[default]
    Chosen,
    /// Always by lane.
    ByLane,
    /// Always by term.
    ByTerm,
}

/// Step 4 reads by term when the asked terms' postings it would read are at most this many a
/// candidate. Measured in the `records_scale` capture cases (release, Apple M4, #4022): by lane
/// costs about 6 µs a candidate at 25 000 records and 9 µs at 100 000; an instrumented run
/// timed each text, by term at about 0.15 µs a posting read and 2 µs a candidate at 100 000, so
/// the two cost the same near 50 postings a candidate, and a text with one rare and one common
/// term read by term cost 15 times by lane. The ratio sits below that break-even, so the choice
/// leans to by lane: at 100 000 records the chosen plan's step 4 took 1.8 s against 1.8 s all
/// by term and 5.4 s all by lane for 64 texts, and for a reader who sees 1% of the records it
/// kept by lane (567 ms) where by term took 367 ms.
pub(super) const BY_TERM_RATIO: u128 = 32;

/// What step 4's choice of plan reads: the store's forced plan, if any, and two numbers the
/// call has read before its first text.
#[derive(Debug, Clone, Copy)]
pub(super) struct Step4 {
    pub(super) plan: QueryDirectionPlan,
    /// The kind's postings over all its text fields and every reader, as [`within_bound`]
    /// read them.
    pub(super) kind_postings: u64,
    /// `L`: the tokens of the reader's admitted records in the searched fields
    /// ([`Scope::corpus`]).
    pub(super) tokens: u64,
}

impl Step4 {
    /// Whether step 4 reads by term, for `candidates` lanes, `terms` asked terms, and `postings`,
    /// the sum of those terms' counts. The counts are the reader's (`df0`), but the statement by
    /// term reads every reader's postings of the terms, so the choice scales them by the kind's
    /// postings to the reader's tokens: about 1 for a reader of everything, about 100 for a
    /// reader of 1%. It reads only the call's own numbers, so every run of the same call over
    /// the same store makes the same choice, and each plan gives the same answer.
    pub(super) fn by_term(self, candidates: usize, terms: usize, postings: u64) -> bool {
        match self.plan {
            QueryDirectionPlan::ByLane => false,
            QueryDirectionPlan::ByTerm => terms > 0,
            QueryDirectionPlan::Chosen => {
                terms > 0
                    && candidates > 0
                    && u128::from(postings).saturating_mul(u128::from(self.kind_postings))
                        <= BY_TERM_RATIO
                            .saturating_mul(candidates as u128)
                            .saturating_mul(u128::from(self.tokens))
            }
        }
    }
}

/// What the statements of one ranked find, or of one match, share.
pub(super) struct Scope<'a> {
    pub(super) conn: &'a Connection,
    pub(super) ns: &'a str,
    pub(super) decl: &'a RecordDecl,
    /// The searched text pointers' positions: a find's fields, or a match's one match field.
    pub(super) fields: &'a [u8],
    /// The ids a match leaves out of both lists and out of the statistics; none for a find.
    pub(super) exclude: &'a [String],
    pub(super) view: &'a StandingView,
    pub(super) reader: &'a ReaderFilter,
    /// How step 4 reads its candidates.
    pub(super) step4: Step4,
}

/// One candidate as the query direction needs it.
pub(super) struct Held {
    pub(super) lane: i64,
    pub(super) id: String,
    /// The revision of the record's first put.
    pub(super) created: Rev,
    /// Its tokens in the searched fields.
    pub(super) length: u32,
    /// Its frequency for each of the asked terms it holds.
    pub(super) terms: BTreeMap<String, u32>,
}

impl Scope<'_> {
    /// `(?, ...)` of the searched fields' positions.
    fn bind_fields(&self, sql: &mut Sql) {
        sql.bind_list(self.fields.iter().map(|field| position(*field)));
    }

    /// `l.n<a> + l.n<b>`: a record's tokens in the searched fields.
    fn lengths(&self) -> String {
        self.fields
            .iter()
            .map(|field| format!("l.n{field}"))
            .collect::<Vec<_>>()
            .join(" + ")
    }

    /// ` AND <the reader may read the record> <the view admits it> <the call does not exclude
    /// it>` over `record_lane l`: the three clauses every statistic, every candidate and every
    /// hit is held to (sections 5.3, 6.6 and 8.2).
    pub(super) fn and_counted(&self, sql: &mut Sql) {
        and_visible(sql, self.decl, self.view, self.reader);
        if !self.exclude.is_empty() {
            sql.push(" AND l.id NOT IN ").bind_list(self.exclude.iter());
        }
    }

    /// The statement of `N` and `L` of the reader's admitted records.
    pub(super) fn corpus_sql(&self) -> Sql {
        let mut sql = Sql::new("SELECT COUNT(*), COALESCE(SUM(");
        sql.push(&self.lengths())
            .push("), 0) FROM record_lane l WHERE l.ns = ")
            .bind(self.ns)
            .push(" AND l.kind = ")
            .bind(self.decl.kind.as_str());
        self.and_counted(&mut sql);
        sql
    }

    /// `N` and `L` of the reader's admitted records: how many there are, and their tokens in
    /// the searched fields. One statement over `record_lane`, with the reader, standing and
    /// exclude clauses and no key filter.
    pub(super) fn corpus(&self) -> Result<Corpus, Fail> {
        let sql = self.corpus_sql();
        let (records, tokens): (i64, i64) =
            self.conn
                .query_row(&sql.text, params_from_iter(&sql.params), |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?;
        Ok(Corpus {
            records: to_u64(records)?,
            tokens: to_u64(tokens)?,
        })
    }

    /// The gather statement: lanes that hold one of `terms` in a searched field and pass every
    /// clause, in lane order, optionally limited.
    pub(super) fn gather_sql(
        &self,
        keys: &[(u8, Vec<String>)],
        terms: &[&str],
        limit: Option<u64>,
    ) -> Result<Sql, StoreError> {
        let mut sql = Sql::new(
            "SELECT DISTINCT t.lane FROM record_terms t JOIN record_lane l ON l.lane = t.lane WHERE t.ns = ",
        );
        sql.bind(self.ns)
            .push(" AND t.kind = ")
            .bind(self.decl.kind.as_str())
            .push(" AND t.field IN ");
        self.bind_fields(&mut sql);
        sql.push(" AND t.term IN ").bind_list(terms.iter().copied());
        and_keys(&mut sql, keys);
        self.and_counted(&mut sql);
        sql.push(" ORDER BY t.lane");
        if let Some(limit) = limit {
            sql.push(" LIMIT ").bind(limit_of(limit)?);
        }
        Ok(sql)
    }

    /// The lanes that hold one of `terms` in a searched field and pass every clause (the key
    /// filters, the reader, the view and the exclusions), in lane order, at most `limit` of
    /// them.
    fn gather(
        &self,
        keys: &[(u8, Vec<String>)],
        terms: &[&str],
        limit: Option<u64>,
    ) -> Result<Vec<i64>, Fail> {
        let sql = self.gather_sql(keys, terms, limit)?;
        let mut statement = self.conn.prepare_cached(&sql.text)?;
        let lanes = statement
            .query_map(params_from_iter(&sql.params), |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        Ok(lanes)
    }

    /// Step 4's frequencies for a batch of candidate lanes: each lane's frequency for each of
    /// `terms` it holds, summed over the searched fields, under the reader, the view and the
    /// exclusions again.
    pub(super) fn frequencies_sql(&self, lanes: &[i64], terms: &[&str]) -> Sql {
        let mut sql = Sql::new(
            "SELECT t.lane, t.term, SUM(t.tf) FROM record_terms t JOIN record_lane l ON l.lane = t.lane WHERE t.lane IN ",
        );
        sql.bind_list(lanes.iter().copied())
            .push(" AND t.field IN ");
        self.bind_fields(&mut sql);
        sql.push(" AND t.term IN ").bind_list(terms.iter().copied());
        self.and_counted(&mut sql);
        sql.push(" GROUP BY t.lane, t.term");
        sql
    }

    /// Step 4's lengths for a batch of candidate lanes: each one's id, first revision and
    /// tokens in the searched fields, under the reader, the view and the exclusions again.
    pub(super) fn lengths_sql(&self, lanes: &[i64]) -> Sql {
        let mut sql = Sql::new("SELECT l.lane, l.id, l.created_rev, ");
        sql.push(&self.lengths())
            .push(" FROM record_lane l WHERE l.lane IN ")
            .bind_list(lanes.iter().copied());
        self.and_counted(&mut sql);
        sql
    }

    /// Step 4 by term: each posting of `terms` in a searched field whose lane is one of the
    /// candidates, with the lane's id, first revision and tokens in the searched fields, under
    /// the reader, the view and the exclusions again. The candidates are one JSON array, so the
    /// statement names any number of them; `+t.lane` keeps the planner reading by term, the
    /// primary key's order, and probing the candidate set, rather than looking each lane up.
    pub(super) fn postings_sql(&self, terms: &[&str], candidates: &str) -> Sql {
        let mut sql = Sql::new("SELECT t.lane, t.term, t.tf, l.id, l.created_rev, ");
        sql.push(&self.lengths())
            .push(" FROM record_terms t JOIN record_lane l ON l.lane = t.lane WHERE t.ns = ")
            .bind(self.ns)
            .push(" AND t.kind = ")
            .bind(self.decl.kind.as_str())
            .push(" AND t.field IN ");
        self.bind_fields(&mut sql);
        sql.push(" AND t.term IN ")
            .bind_list(terms.iter().copied())
            .push(" AND +t.lane IN (SELECT value FROM json_each(")
            .bind(candidates)
            .push("))");
        self.and_counted(&mut sql);
        sql
    }

    /// Each candidate with its id, its first revision, its length in the searched fields and
    /// its frequencies for `terms`: section 8.2's step 4. `postings` is the sum of `terms'`
    /// counts, `df0`, from which [`Step4::by_term`] chooses how to read: by lane
    /// ([`Self::held_by_lane`]) or by term ([`Self::held_by_term`]). Every statement of either
    /// carries the reader, the view and the exclusions again, as every statement over the lane
    /// does (section 5.3), though it names only lanes a statement with them returned.
    ///
    /// A term no record the reader may count holds (`df0` 0) is in no candidate, so it is left
    /// out of both reads: by term it would scan postings the reader cannot see for none, and its
    /// count of 0 would make the plan by term look free.
    pub(super) fn held(
        &self,
        candidates: &[i64],
        terms: &[&str],
        df0: impl Fn(&str) -> u64,
    ) -> Result<Vec<Held>, Fail> {
        let terms: Vec<&str> = terms.iter().copied().filter(|term| df0(term) > 0).collect();
        let postings: u64 = terms.iter().map(|term| df0(term)).sum();
        let by_term = self.step4.by_term(candidates.len(), terms.len(), postings);
        #[cfg(feature = "testkit")]
        if !candidates.is_empty() {
            reads::count(by_term);
        }
        if by_term {
            self.held_by_term(candidates, &terms)
        } else {
            self.held_by_lane(candidates, &terms)
        }
    }

    /// Step 4 by term: one statement a [`STAT_TERMS`] of the asked terms ([`Self::postings_sql`]),
    /// each posting summed into its lane's frequency for its term. A gathered candidate holds one
    /// of the terms the gather took, which are asked terms, so it has a row; a lane that holds
    /// none (the meaning pool's, section 8.3) is read by lane, for its id and length alone.
    fn held_by_term(&self, candidates: &[i64], terms: &[&str]) -> Result<Vec<Held>, Fail> {
        let mut by_lane: BTreeMap<i64, Held> = BTreeMap::new();
        if candidates.is_empty() {
            return Ok(Vec::new());
        }
        let set = serde_json::Value::from(candidates.to_vec()).to_string();
        for terms in terms.chunks(STAT_TERMS) {
            let sql = self.postings_sql(terms, &set);
            let mut statement = self.conn.prepare_cached(&sql.text)?;
            let mut rows = statement.query(params_from_iter(&sql.params))?;
            while let Some(row) = rows.next()? {
                let lane: i64 = row.get(0)?;
                let held = match by_lane.entry(lane) {
                    std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::btree_map::Entry::Vacant(entry) => entry.insert(Held {
                        lane,
                        id: row.get(3)?,
                        created: to_u64(row.get(4)?)?,
                        length: row.get(5)?,
                        terms: BTreeMap::new(),
                    }),
                };
                let tf: u32 = row.get(2)?;
                *held.terms.entry(row.get(1)?).or_insert(0) += tf;
            }
        }
        let rest: Vec<i64> = candidates
            .iter()
            .copied()
            .filter(|lane| !by_lane.contains_key(lane))
            .collect();
        for held in self.held_by_lane(&rest, &[])? {
            by_lane.insert(held.lane, held);
        }
        Ok(by_lane.into_values().collect())
    }

    /// Step 4 by lane: two statements a batch of lanes ([`Self::frequencies_sql`] and
    /// [`Self::lengths_sql`]).
    fn held_by_lane(&self, candidates: &[i64], terms: &[&str]) -> Result<Vec<Held>, Fail> {
        let mut held = Vec::with_capacity(candidates.len());
        for lanes in candidates.chunks(LANE_BATCH) {
            // Each candidate's frequencies, by lane and then by term.
            let mut frequencies: BTreeMap<i64, BTreeMap<String, u32>> = BTreeMap::new();
            if !terms.is_empty() {
                let sql = self.frequencies_sql(lanes, terms);
                let mut statement = self.conn.prepare_cached(&sql.text)?;
                let mut rows = statement.query(params_from_iter(&sql.params))?;
                while let Some(row) = rows.next()? {
                    frequencies
                        .entry(row.get(0)?)
                        .or_default()
                        .insert(row.get(1)?, row.get(2)?);
                }
            }
            let sql = self.lengths_sql(lanes);
            let mut statement = self.conn.prepare_cached(&sql.text)?;
            let mut rows = statement.query(params_from_iter(&sql.params))?;
            while let Some(row) = rows.next()? {
                let lane: i64 = row.get(0)?;
                held.push(Held {
                    lane,
                    id: row.get(1)?,
                    created: to_u64(row.get(2)?)?,
                    length: row.get(3)?,
                    terms: frequencies.remove(&lane).unwrap_or_default(),
                });
            }
        }
        Ok(held)
    }
}

/// The stored counts of one call (section 8.2): `df0` of each term the call has needed, how
/// many of the reader's admitted and not excluded records hold it in a searched field. A term
/// is counted at most once a call, whichever text or pooled record first needs it.
///
/// **Nothing here refuses.** A count is of the records that pass the reader, standing and
/// exclude clauses, and no number of records the reader may not read is taken: after step B4's
/// review a refusal never depends on what a term's postings hold. A match and a ranked find are
/// refused for their kind's size alone, before any count ([`within_bound`]). The statement still
/// reads every posting of each term to find the ones that pass, so its work grows with the
/// term's postings, readable or not: the bound on the kind is what bounds it.
pub(super) struct Counts {
    df0: BTreeMap<String, u64>,
}

impl Counts {
    /// No term counted yet.
    pub(super) fn new() -> Self {
        Self {
            df0: BTreeMap::new(),
        }
    }

    /// `df0` of a term this call has counted; 0 for one it has not, or that no record holds.
    pub(super) fn df0(&self, term: &str) -> u64 {
        self.df0.get(term).copied().unwrap_or(0)
    }

    /// Distinct terms counted so far in this call.
    #[cfg(feature = "testkit")]
    pub(super) fn counted_len(&self) -> usize {
        self.df0.len()
    }

    /// Count each of `terms` this call has not counted yet: one statement for at most
    /// [`STAT_TERMS`] terms, over their postings in the kind and the searched fields whose
    /// record passes the reader, standing and exclude clauses.
    pub(super) fn need<'t>(
        &mut self,
        scope: &Scope<'_>,
        terms: impl IntoIterator<Item = &'t str>,
    ) -> Result<(), Fail> {
        let mut wanted: Vec<&str> = terms
            .into_iter()
            .filter(|term| !self.df0.contains_key(*term))
            .collect();
        wanted.sort_unstable();
        wanted.dedup();
        for terms in wanted.chunks(STAT_TERMS) {
            let sql = counts_sql(scope, terms);
            let mut statement = scope.conn.prepare_cached(&sql.text)?;
            let mut rows = statement.query(params_from_iter(&sql.params))?;
            while let Some(row) = rows.next()? {
                let term: String = row.get(0)?;
                self.df0.insert(term, to_u64(row.get(1)?)?);
            }
            // A term no record holds is counted too: it is not asked for again.
            for term in terms {
                self.df0.entry((*term).to_owned()).or_insert(0);
            }
        }
        Ok(())
    }
}

/// The statement of `df0` for `terms`: how many records that pass the reader, standing and
/// exclude clauses hold each in a searched field.
pub(super) fn counts_sql(scope: &Scope<'_>, terms: &[&str]) -> Sql {
    let mut sql = Sql::new(
        "SELECT t.term, COUNT(DISTINCT t.lane) FROM record_terms t JOIN record_lane l ON l.lane = t.lane WHERE t.ns = ",
    );
    sql.bind(scope.ns)
        .push(" AND t.kind = ")
        .bind(scope.decl.kind.as_str())
        .push(" AND t.field IN ");
    scope.bind_fields(&mut sql);
    sql.push(" AND t.term IN ").bind_list(terms.iter().copied());
    scope.and_counted(&mut sql);
    sql.push(" GROUP BY t.term");
    sql
}

/// One candidate with what the order compares.
struct Scored {
    lane: i64,
    id: String,
    created: Rev,
    score: f64,
}

impl Scored {
    /// This candidate's place against `(score, created, id)` in the order of a ranked page:
    /// the score at four places descending, then the first revision descending, then the id in
    /// the byte order of its UTF-8. `Less` when this candidate comes first.
    fn against(&self, score: f64, created: Rev, id: &str) -> std::cmp::Ordering {
        score
            .total_cmp(&self.score)
            .then_with(|| created.cmp(&self.created))
            .then_with(|| self.id.as_bytes().cmp(id.as_bytes()))
    }
}

/// The candidates of section 8.2's steps 1 to 3 and whether the gather was cut. Terms are taken
/// by `df0` ascending, then by their bytes, while the sum of their `df0` stays at or under the
/// bound, and at least one is taken; the bound is compared with `df0`, which no key filter
/// narrows. When the first term alone passes the bound, its postings are read with every clause
/// in lane order with `LIMIT bound + 1`: more than the bound sets `cut` and drops the last.
/// Nothing else sets `cut`.
pub(super) fn candidates(
    scope: &Scope<'_>,
    keys: &[(u8, Vec<String>)],
    counts: &BTreeMap<&str, u64>,
    bound: u64,
) -> Result<(Vec<i64>, bool), Fail> {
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
    if rarest_df > bound {
        let mut lanes = scope.gather(keys, &[rarest], Some(bound + 1))?;
        let cut = lanes.len() as u64 > bound;
        if cut {
            lanes.pop();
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
    Ok((scope.gather(keys, &taken, None)?, false))
}

/// Section 8.2's bound, checked once a call before anything else is read, by a match and by a
/// ranked find: refused when the kind as a whole holds more than `bound` postings. The count is `record_postings`', which the
/// put and the rebuild keep in their own transactions; nothing here depends on the call's
/// texts or its reader, so every such call of the kind is answered or refused alike. Returns the
/// count, which step 4's choice of plan reads ([`Step4`]).
pub(super) fn within_bound(
    conn: &Connection,
    ns: &str,
    kind: &str,
    bound: u64,
) -> Result<u64, Fail> {
    let postings: i64 = conn
        .query_row(
            "SELECT postings FROM record_postings WHERE ns = ?1 AND kind = ?2",
            params![ns, kind],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let postings = to_u64(postings)?;
    if postings > bound {
        return Err(StoreError::LaneTooBroad { limit: bound }.into());
    }
    Ok(postings)
}

/// A page of a find under order `rank`.
#[allow(clippy::too_many_arguments)]
pub(super) fn ranked(
    conn: &Connection,
    ns: &str,
    decl: &RecordDecl,
    query: &RecordFind,
    plan: &FindPlan,
    text: &TextPlan,
    view: &StandingView,
    reader: &ReaderFilter,
    limits: LaneLimits,
    step4: QueryDirectionPlan,
) -> Result<FindPage, Fail> {
    // The kind's size first: its counts read every posting of each query term, whoever may
    // read it, so a ranked find of a kind past the bound is refused as a match is.
    let kind_postings = within_bound(conn, ns, &decl.kind, limits.match_postings)?;
    let mut scope = Scope {
        conn,
        ns,
        decl,
        fields: &text.fields,
        exclude: &[],
        view,
        reader,
        step4: Step4 {
            plan: step4,
            kind_postings,
            tokens: 0,
        },
    };
    let corpus = scope.corpus()?;
    scope.step4.tokens = corpus.tokens;
    let mut stored = Counts::new();
    stored.need(&scope, text.terms.iter().map(String::as_str))?;
    // The query's terms are in byte order, so every backend adds in one order.
    let terms: Vec<&str> = text.terms.iter().map(String::as_str).collect();
    let counts: BTreeMap<&str, u64> = terms.iter().map(|term| (*term, stored.df0(term))).collect();
    let (lanes, cut) = candidates(&scope, &plan.keys, &counts, limits.gather_postings)?;
    // Each candidate's score: `score(q, d)` from its frequencies for all of the query's terms
    // and its length in the searched fields.
    let mut scored: Vec<Scored> = scope
        .held(&lanes, &terms, |term| {
            counts.get(term).copied().unwrap_or(0)
        })?
        .into_iter()
        .map(|held| {
            // A candidate's terms are asked terms, distinct and in byte order, as the query's
            // are: the same additions in the same order as over the query's terms.
            let postings = held.terms.iter().filter_map(|(term, tf)| {
                let df = counts.get(term.as_str()).copied()?;
                Some(Posting { df, tf: *tf })
            });
            Scored {
                lane: held.lane,
                score: round4(score(&corpus, held.length, postings)),
                id: held.id,
                created: held.created,
            }
        })
        .collect();
    scored.sort_by(|a, b| a.against(b.score, b.created, &b.id));
    let total = query.total.then_some(scored.len() as u64);
    if let Some(Cursor::Rank(score, created, id)) = &plan.after {
        scored.retain(|candidate| candidate.against(*score, *created, id).is_gt());
    }
    let limit = query.limit as usize;
    let more = scored.len() > limit;
    scored.truncate(limit);
    let next = more
        .then(|| scored.last())
        .flatten()
        .map(|last| Cursor::Rank(last.score, last.created, last.id.clone()).encode());
    // The page's records, by lane, under the reader and the view once more.
    let mut by_lane = BTreeMap::new();
    for page in scored.chunks(LANE_BATCH) {
        let mut sql = select(RECORD_COLUMNS, ns, &decl.kind);
        sql.push(" AND l.lane IN ")
            .bind_list(page.iter().map(|candidate| candidate.lane));
        and_visible(&mut sql, decl, view, reader);
        by_lane.extend(
            records(conn, &sql, decl, view, reader)?
                .into_iter()
                .map(|read| (read.lane, read.record)),
        );
    }
    Ok(FindPage {
        items: scored
            .iter()
            .filter_map(|candidate| by_lane.remove(&candidate.lane))
            .collect(),
        next,
        total,
        admitted: view.admit.clone(),
        cut,
    })
}

/// How many times step 4 read by lane and by term on this thread (#4022), for tests that check
/// which plan a call chose: the two plans give one answer, so only this tells them apart.
#[cfg(feature = "testkit")]
pub(super) mod reads {
    use std::cell::Cell;

    thread_local! {
        static READS: Cell<QueryDirectionReads> = const { Cell::new(QueryDirectionReads { by_lane: 0, by_term: 0 }) };
    }

    /// Step 4's reads of at least one candidate, by plan.
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
    pub struct QueryDirectionReads {
        /// Reads by lane.
        pub by_lane: usize,
        /// Reads by term.
        pub by_term: usize,
    }

    pub(super) fn count(by_term: bool) {
        READS.with(|reads| {
            let mut now = reads.get();
            if by_term {
                now.by_term += 1;
            } else {
                now.by_lane += 1;
            }
            reads.set(now);
        });
    }

    /// This thread's reads since the last call, which starts the count again. The store runs a
    /// call's statements on the calling thread.
    #[must_use]
    pub fn take_query_direction_reads() -> QueryDirectionReads {
        READS.with(|reads| reads.replace(QueryDirectionReads::default()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step4(plan: QueryDirectionPlan, kind_postings: u64, tokens: u64) -> Step4 {
        Step4 {
            plan,
            kind_postings,
            tokens,
        }
    }

    /// The choice reads the counts, the candidates and the two once-a-call numbers alone: at
    /// [`BY_TERM_RATIO`] postings a candidate it reads by term, one past it by lane, and a
    /// reader of a hundredth of the kind's postings needs a hundredth of the counts.
    #[test]
    fn step_4_reads_by_term_up_to_the_ratio() {
        let all = step4(QueryDirectionPlan::Chosen, 1_000, 1_000);
        assert!(all.by_term(10, 3, 320));
        assert!(!all.by_term(10, 3, 321));
        let narrow = step4(QueryDirectionPlan::Chosen, 100_000, 1_000);
        assert!(narrow.by_term(10, 3, 3));
        assert!(!narrow.by_term(10, 3, 4));
        // Nothing to read by term, or no candidate: by lane, which reads nothing then.
        assert!(!all.by_term(10, 0, 0));
        assert!(!all.by_term(0, 3, 0));
        // A reader who may read nothing has no tokens and no candidates.
        assert!(!step4(QueryDirectionPlan::Chosen, 1_000, 0).by_term(0, 3, 0));
        // Forced plans ignore the numbers, but by term needs a term.
        let forced = step4(QueryDirectionPlan::ByTerm, 1_000, 1_000);
        assert!(forced.by_term(1, 3, u64::MAX));
        assert!(!forced.by_term(1, 0, 0));
        assert!(!step4(QueryDirectionPlan::ByLane, 1_000, 1_000).by_term(10, 3, 1));
        // No overflow at the largest numbers.
        let huge = step4(QueryDirectionPlan::Chosen, u64::MAX, u64::MAX);
        assert!(huge.by_term(usize::MAX, 1, u64::MAX));
    }
}
