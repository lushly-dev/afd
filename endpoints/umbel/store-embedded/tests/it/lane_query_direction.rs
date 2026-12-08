//! Step 4 of a match and of a ranked find (records host specification, section 8.2) read by
//! lane and by term give one answer (#4022). The store chooses a plan from each call's counts;
//! these tests force each plan, and the chosen one, and hold them to the same pages: through the
//! conformance suite's `lane` and `matching` groups, and over a seeded store with several
//! readers, a standing view, key filters, exclusions, a two-field ranked find, a cut gather and
//! a meaning pool whose lanes may hold none of the asked terms.

use std::path::Path;
use std::sync::Arc;

use serde_json::json;
use umbel_store::conformance::{Stores, samples};
use umbel_store::lane::{
    FindOrder, KeyFilter, LaneLimits, LaneWrite, MatchVectors, Pointer, RecordDecl, RecordFind,
    RecordMatch, Standing, StandingView, TextQuery, match_digest,
};
use umbel_store::{DocumentStore, Expect, ModelId, ReaderFilter, StoreError};
use umbel_store_embedded::{
    QueryDirectionPlan, QueryDirectionReads, SqliteStore, take_query_direction_reads,
};

use crate::support;

const PLANS: [QueryDirectionPlan; 3] = [
    QueryDirectionPlan::ByLane,
    QueryDirectionPlan::ByTerm,
    QueryDirectionPlan::Chosen,
];

fn open_lane_with(
    dir: &Path,
    space: &str,
    limits: LaneLimits,
    plan: QueryDirectionPlan,
) -> Result<Arc<dyn DocumentStore>, StoreError> {
    let store = SqliteStore::open(dir, space, support::child_options())?
        .with_lane_limits(limits)
        .with_query_direction(plan);
    Ok(Arc::new(store))
}

fn open_lane_by_lane(
    dir: &Path,
    space: &str,
    limits: LaneLimits,
) -> Result<Arc<dyn DocumentStore>, StoreError> {
    open_lane_with(dir, space, limits, QueryDirectionPlan::ByLane)
}

fn open_lane_by_term(
    dir: &Path,
    space: &str,
    limits: LaneLimits,
) -> Result<Arc<dyn DocumentStore>, StoreError> {
    open_lane_with(dir, space, limits, QueryDirectionPlan::ByTerm)
}

/// The embedded stores of `space`, with the document store's step 4 forced to `plan`.
fn open_forced(dir: &Path, space: &str, plan: QueryDirectionPlan) -> Result<Stores, StoreError> {
    let mut stores = support::open(dir, space)?;
    stores.documents = Arc::new(
        SqliteStore::open(dir, space, support::child_options())?.with_query_direction(plan),
    );
    stores.lane = Some(match plan {
        QueryDirectionPlan::ByTerm => open_lane_by_term,
        _ => open_lane_by_lane,
    });
    Ok(stores)
}

#[test]
fn the_lane_and_matching_groups_pass_with_either_plan() {
    for plan in [QueryDirectionPlan::ByLane, QueryDirectionPlan::ByTerm] {
        let factory = move |dir: &Path, space: &str| open_forced(dir, space, plan);
        for (group, cases) in [("lane", 20), ("matching", 18)] {
            let report = umbel_store::conformance::run_groups(
                &factory,
                Some(support::spawn_writer),
                &[group],
            );
            println!("{plan:?} {group}: {report}");
            report.assert_passed();
            assert!(report.skipped().is_empty(), "{plan:?} {group}: skipped");
            assert_eq!(report.passed(), cases, "{plan:?} {group}: {report}");
        }
    }
}

const NS: &str = "notes";
const AT: &str = "2026-12-05T00:00:00.000Z";
const RECORDS: usize = 240;

fn decl() -> RecordDecl {
    RecordDecl {
        kind: "note".to_owned(),
        standing: true,
        text: vec![
            Pointer::parse("/statement").unwrap(),
            Pointer::parse("/detail").unwrap(),
        ],
        keys: vec![Pointer::parse("/bed").unwrap()],
        matched: Some(0),
    }
}

/// A deterministic xorshift64* stream.
struct Stream(u64);

impl Stream {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    /// A skewed word: low ranks often, high ranks rarely, out of 80.
    fn word(&mut self) -> String {
        let a = self.next() % 80;
        let b = self.next() % 80;
        let rank = (a * b) / 80;
        let names = [
            "rose", "mulch", "frost", "basil", "clay", "loam", "prune", "shade", "seed", "root",
        ];
        format!("{}{}", names[(rank % 10) as usize], rank / 10)
    }

    fn text(&mut self, words: u64) -> String {
        let length = 1 + self.next() % words;
        (0..length)
            .map(|_| self.word())
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// A unit-free vector of 16 numbers; the store scales it.
    fn vector(&mut self) -> Vec<f32> {
        (0..16)
            .map(|_| (self.next() % 2001) as f32 / 1000.0 - 1.0 + 0.0005)
            .collect()
    }
}

/// Three stores over one seeded directory, one a plan, and the inputs every test asks of them.
fn seeded(dir: &Path, limits: LaneLimits) -> (Vec<SqliteStore>, ModelId) {
    let decl = decl();
    let model = ModelId::parse("stub16@0123456789abcdef").unwrap();
    let writer = SqliteStore::open(dir, "main", support::child_options())
        .unwrap()
        .with_lane_limits(limits);
    let mut stream = Stream(0x4022);
    for i in 0..RECORDS {
        let statement = stream.text(6);
        let detail = stream.text(4);
        let access: Vec<&str> = if i % 3 == 0 {
            vec!["space", "group:a"]
        } else {
            vec!["space"]
        };
        let bed = if i % 2 == 0 { "north" } else { "south" };
        let id = format!("n{i:03}");
        writer
            .put_declared_record(
                NS,
                &decl,
                &id,
                json!({ "statement": statement, "detail": detail, "bed": bed }),
                samples::envelope(&access, "seed", AT),
                Expect::Absent,
                LaneWrite {
                    model: Some(model.clone()),
                    ..LaneWrite::default()
                },
                &ReaderFilter::tokens(access.iter().copied()).unwrap(),
            )
            .unwrap();
        let digest = match_digest(&statement).unwrap();
        writer
            .put_record_vector(NS, &decl, &id, &digest, &model, stream.vector())
            .unwrap();
    }
    let stores = PLANS
        .iter()
        .map(|plan| {
            SqliteStore::open(dir, "main", support::child_options())
                .unwrap()
                .with_lane_limits(limits)
                .with_query_direction(*plan)
        })
        .collect();
    (stores, model)
}

fn views() -> Vec<StandingView> {
    let view = |admit: Vec<Standing>| StandingView {
        own: Vec::new(),
        command_writable: Vec::new(),
        person: vec!["human:local".to_owned()],
        admit,
        levels: Vec::new(),
    };
    vec![
        view(vec![
            Standing::Unverified,
            Standing::Attested,
            Standing::Affirmed,
        ]),
        // A standing clause in every statement.
        view(vec![Standing::Unverified, Standing::Affirmed]),
    ]
}

fn readers() -> Vec<ReaderFilter> {
    vec![
        ReaderFilter::tokens(["space"]).unwrap(),
        ReaderFilter::tokens(["group:a"]).unwrap(),
    ]
}

/// Every match of the seeded store, words alone and with vectors, under each reader, view, key
/// filter and exclusion, gives one page whichever plan reads step 4.
fn matches_agree(limits: LaneLimits) {
    let dir = tempfile::tempdir().unwrap();
    let (stores, model) = seeded(dir.path(), limits);
    let decl = decl();
    let mut stream = Stream(0x5ca1e);
    let mut texts: Vec<String> = (0..12).map(|_| stream.text(8)).collect();
    // A text of a word no record holds, and one of a rare word and a common one.
    texts.push("zucchini".to_owned());
    texts.push("rose0 seed7".to_owned());
    let vectors = MatchVectors {
        model,
        weight: 0.5,
        vectors: (0..texts.len()).map(|_| stream.vector()).collect(),
    };
    let mut asked = 0;
    for view in views() {
        for reader in readers() {
            for keys in [
                Vec::new(),
                vec![KeyFilter {
                    key: Pointer::parse("/bed").unwrap(),
                    any: vec!["north".to_owned()],
                }],
            ] {
                for exclude in [Vec::new(), vec!["n000".to_owned(), "n007".to_owned()]] {
                    let query = RecordMatch {
                        kind: "note".to_owned(),
                        texts: texts.clone(),
                        k: 6,
                        keys: keys.clone(),
                        standings: Vec::new(),
                        verified_only: false,
                        exclude,
                    };
                    for with in [None, Some(&vectors)] {
                        let pages: Vec<_> = stores
                            .iter()
                            .map(|store| {
                                store
                                    .match_records(NS, &decl, &query, with, &view, &reader)
                                    .unwrap()
                            })
                            .collect();
                        assert!(
                            pages[0]
                                .results
                                .iter()
                                .any(|result| !result.nearest.is_empty()),
                            "the case matches something"
                        );
                        assert_eq!(pages[0], pages[1], "by lane and by term: {query:?}");
                        assert_eq!(pages[0], pages[2], "by lane and chosen: {query:?}");
                        asked += 1;
                    }
                }
            }
        }
    }
    assert_eq!(asked, 32);
}

#[test]
fn a_match_gives_one_answer_whichever_plan_reads_step_4() {
    matches_agree(LaneLimits::default());
}

/// With the gather's bound lowered, common terms pass it: the gather is cut, or takes some of
/// the asked terms and not others, so the asked terms hold postings of lanes that are not
/// candidates, which the plan by term must leave out.
#[test]
fn a_match_whose_gather_is_bounded_gives_one_answer_whichever_plan_reads_step_4() {
    matches_agree(LaneLimits {
        gather_postings: 12,
        ..LaneLimits::default()
    });
}

/// A ranked find over both text fields, each page of it, gives one answer whichever plan reads
/// step 4, with the gather's bound at its default and lowered.
#[test]
fn a_ranked_find_gives_one_answer_whichever_plan_reads_step_4() {
    for limits in [
        LaneLimits::default(),
        LaneLimits {
            gather_postings: 12,
            ..LaneLimits::default()
        },
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (stores, _) = seeded(dir.path(), limits);
        let decl = decl();
        let mut stream = Stream(0xf1d);
        let mut queries: Vec<String> = (0..6).map(|_| stream.text(4)).collect();
        queries.push("rose0 seed7".to_owned());
        // What the pages compared: how many records, and how many of them hold one of the
        // query's words in both fields, whose frequencies the plan by term sums over two rows.
        let (mut compared, mut in_both) = (0, 0);
        for view in views() {
            for reader in readers() {
                for query in &queries {
                    let mut after: Option<String> = None;
                    for _page in 0..3 {
                        let find = RecordFind {
                            kind: "note".to_owned(),
                            keys: Vec::new(),
                            standings: Vec::new(),
                            verified_only: false,
                            text: Some(TextQuery {
                                query: query.clone(),
                                fields: Vec::new(),
                            }),
                            order: FindOrder::Rank,
                            after: after.clone(),
                            limit: 7,
                            total: true,
                        };
                        let pages: Vec<_> = stores
                            .iter()
                            .map(|store| {
                                store
                                    .find_records(NS, &decl, &find, &view, &reader)
                                    .unwrap()
                            })
                            .collect();
                        assert_eq!(pages[0], pages[1], "by lane and by term: {find:?}");
                        assert_eq!(pages[0], pages[2], "by lane and chosen: {find:?}");
                        let words: Vec<&str> = query.split(' ').collect();
                        let holds =
                            |item: &umbel_store::lane::LaneRecord, field: &str, word: &str| {
                                item.record.body[field]
                                    .as_str()
                                    .unwrap_or("")
                                    .split(' ')
                                    .any(|held| held == word)
                            };
                        compared += pages[0].items.len();
                        in_both += pages[0]
                            .items
                            .iter()
                            .filter(|item| {
                                words.iter().any(|word| {
                                    holds(item, "statement", word) && holds(item, "detail", word)
                                })
                            })
                            .count();
                        after = pages[0].next.clone();
                        if after.is_none() {
                            break;
                        }
                    }
                }
            }
        }
        assert!(compared > 0, "the finds compared some records");
        assert!(
            in_both > 0,
            "some record held one query word in both fields"
        );
    }
}

/// A text of more distinct terms than one statement takes ([`umbel_store::lane::STAT_TERMS`])
/// is read by term in several statements; a lane's frequencies gathered across them, and a lane
/// whose only asked terms fall in a later statement, give the page by lane gives.
#[test]
fn a_match_of_more_terms_than_one_statement_takes_gives_one_answer() {
    const WORDS: usize = umbel_store::lane::STAT_TERMS + 100;
    let word = |i: usize| format!("w{i:04}");
    let dir = tempfile::tempdir().unwrap();
    let decl = decl();
    let writer = SqliteStore::open(dir.path(), "main", support::child_options()).unwrap();
    let mut stream = Stream(0x0500);
    for i in 0..60 {
        // Twenty records hold words of the first statement only, twenty of the later one only,
        // and twenty of both, with a word in both fields now and then.
        let pick = |stream: &mut Stream, from: usize, to: usize| {
            word(from + (stream.next() as usize) % (to - from))
        };
        let (low, high) = (umbel_store::lane::STAT_TERMS, WORDS);
        let mut statement: Vec<String> = Vec::new();
        for _ in 0..1 + stream.next() % 5 {
            statement.push(match i % 3 {
                0 => pick(&mut stream, 0, low),
                1 => pick(&mut stream, low, high),
                _ if stream.next().is_multiple_of(2) => pick(&mut stream, 0, low),
                _ => pick(&mut stream, low, high),
            });
        }
        let detail = if i % 4 == 0 {
            statement[0].clone()
        } else {
            String::new()
        };
        let access = ["space"];
        writer
            .put_declared_record(
                NS,
                &decl,
                &format!("m{i:03}"),
                json!({ "statement": statement.join(" "), "detail": detail, "bed": "north" }),
                samples::envelope(&access, "seed", AT),
                Expect::Absent,
                LaneWrite::default(),
                &ReaderFilter::tokens(access).unwrap(),
            )
            .unwrap();
    }
    let stores: Vec<SqliteStore> = PLANS
        .iter()
        .map(|plan| {
            SqliteStore::open(dir.path(), "main", support::child_options())
                .unwrap()
                .with_query_direction(*plan)
        })
        .collect();
    let every: Vec<String> = (0..WORDS).map(word).collect();
    let later: Vec<String> = (umbel_store::lane::STAT_TERMS - 20..WORDS)
        .map(word)
        .collect();
    let query = RecordMatch {
        kind: "note".to_owned(),
        texts: vec![every.join(" "), later.join(" ")],
        k: 20,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    for view in views() {
        let reader = ReaderFilter::tokens(["space"]).unwrap();
        let pages: Vec<_> = stores
            .iter()
            .map(|store| {
                store
                    .match_records(NS, &decl, &query, None, &view, &reader)
                    .unwrap()
            })
            .collect();
        assert!(
            pages[0]
                .results
                .iter()
                .all(|result| result.nearest.len() == 20),
            "every text matches a full page"
        );
        assert_eq!(pages[0], pages[1], "by lane and by term");
        assert_eq!(pages[0], pages[2], "by lane and chosen");
    }
}

/// The chosen plan does read by term where it should (#4022): a text or query of one word the
/// reader's records hold reads at most one posting a candidate, which is by term, in a match
/// and in a ranked find. The pages of the two plans are the same, so only the store's count of
/// its reads shows that the chosen plan has not fallen back to by lane.
#[test]
fn the_chosen_plan_reads_by_term_for_a_word_its_candidates_hold() {
    let dir = tempfile::tempdir().unwrap();
    let (stores, _) = seeded(dir.path(), LaneLimits::default());
    let chosen = &stores[2];
    let decl = decl();
    let view = views().remove(0);
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let query = RecordMatch {
        kind: "note".to_owned(),
        texts: vec!["rose0".to_owned()],
        k: 6,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    let _ = take_query_direction_reads();
    let page = chosen
        .match_records(NS, &decl, &query, None, &view, &reader)
        .unwrap();
    assert!(!page.results[0].nearest.is_empty(), "the word is held");
    assert_eq!(
        take_query_direction_reads(),
        QueryDirectionReads {
            by_lane: 0,
            by_term: 1
        },
        "a match"
    );
    let find = RecordFind {
        kind: "note".to_owned(),
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        text: Some(TextQuery {
            query: "rose0".to_owned(),
            fields: Vec::new(),
        }),
        order: FindOrder::Rank,
        after: None,
        limit: 7,
        total: false,
    };
    let page = chosen
        .find_records(NS, &decl, &find, &view, &reader)
        .unwrap();
    assert!(!page.items.is_empty(), "the word is held");
    assert_eq!(
        take_query_direction_reads(),
        QueryDirectionReads {
            by_lane: 0,
            by_term: 1
        },
        "a ranked find"
    );
}

/// A word held only by records the reader may not read has no count for that reader, so step 4
/// leaves it out (#4022): a match of it with vectors reads its meaning pool's lanes by lane,
/// rather than reading every posting of the word by term to find none of them.
#[test]
fn a_word_only_unreadable_records_hold_is_not_read_by_term() {
    let dir = tempfile::tempdir().unwrap();
    let (stores, model) = seeded(dir.path(), LaneLimits::default());
    let decl = decl();
    let mut stream = Stream(0x0c4a);
    // Records outside `group:a` that hold a word no seeded record holds.
    for i in 0..30 {
        let id = format!("o{i:03}");
        let access = ["space"];
        stores[0]
            .put_declared_record(
                NS,
                &decl,
                &id,
                json!({ "statement": "okra okra rose0", "detail": "okra", "bed": "north" }),
                samples::envelope(&access, "seed", AT),
                Expect::Absent,
                LaneWrite {
                    model: Some(model.clone()),
                    ..LaneWrite::default()
                },
                &ReaderFilter::tokens(access).unwrap(),
            )
            .unwrap();
        let digest = match_digest("okra okra rose0").unwrap();
        stores[0]
            .put_record_vector(NS, &decl, &id, &digest, &model, stream.vector())
            .unwrap();
    }
    let query = RecordMatch {
        kind: "note".to_owned(),
        texts: vec!["okra".to_owned()],
        k: 6,
        keys: Vec::new(),
        standings: Vec::new(),
        verified_only: false,
        exclude: Vec::new(),
    };
    let vectors = MatchVectors {
        model,
        weight: 0.5,
        vectors: vec![stream.vector()],
    };
    let view = views().remove(0);
    let reader = ReaderFilter::tokens(["group:a"]).unwrap();
    let pages: Vec<_> = stores
        .iter()
        .map(|store| {
            let _ = take_query_direction_reads();
            let page = store
                .match_records(NS, &decl, &query, Some(&vectors), &view, &reader)
                .unwrap();
            (page, take_query_direction_reads())
        })
        .collect();
    assert!(
        !pages[0].0.results[0].nearest.is_empty(),
        "the meaning pool finds records"
    );
    assert_eq!(pages[0].0, pages[1].0, "by lane and by term");
    assert_eq!(pages[0].0, pages[2].0, "by lane and chosen");
    for (plan, (_, reads)) in PLANS.iter().zip(&pages) {
        assert_eq!(reads.by_term, 0, "{plan:?}: no term to read by");
        assert!(
            reads.by_lane > 0,
            "{plan:?}: the meaning pool is read by lane"
        );
    }
}
