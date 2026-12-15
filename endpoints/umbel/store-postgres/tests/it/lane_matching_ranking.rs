//! Cross-backend behavior and edge-case fixture for record-lane matching and ranked find
//! across both `umbel-store-embedded` and `umbel-store-postgres` (#4540, D245).
//!
//! Pins the pure matching and ranking rules shared in `umbel_store::lane::ranking`:
//! - `keep_pool` truncation at `MATCH_POOL` (64) and four-decimal-place tie-breaking in UTF-8
//!   byte order;
//! - `insert_top_meaning` streaming top-`MATCH_POOL` selection, four-decimal-place tie-breaking,
//!   weighted `fused` scoring across words + meaning pool union, tokenless queries with vectors,
//!   and `MeaningState::Incomplete` fallback (unrounded-vs-rounded `fused` rounding boundary is
//!   pinned directly in `umbel_store::lane::ranking` unit tests);
//! - bidirectional `words(q, d) = min(directed(q, d), directed(d, q))` scoring in both directions
//!   plus `k` truncation and `MAX_IDENTICAL` cap;
//! - `plan_gather` term selection and `cut` boundaries under `LaneLimits::gather_postings`;
//! - `FindOrder::Rank` ordering (`score` desc, `created` desc, `id` bytes asc), `total`, and
//!   cursor pagination across pages;
//! - `MatchVectors::unit_queries` validation refusals.

use serde_json::{Value, json};
use umbel_store::conformance::samples;
use umbel_store::lane::{
    FindOrder, FindPage, KeyFilter, LaneLimits, LaneWrite, MATCH_POOL, MAX_IDENTICAL, MatchPage,
    MatchVectors, MeaningState, Pointer, RecordDecl, RecordFind, RecordMatch, StandingView,
    TextQuery, extract,
};
use umbel_store::{DocumentStore, Expect, ModelId, ReaderFilter, StoreError};
use umbel_store_embedded::{SqliteStore, StoreOptions};
use umbel_store_postgres::PgDocumentStore;

use crate::pair::PgTestEnv;

const NS: &str = "notes";
const MODEL: &str = "test-model@0123456789abcdef";

fn note_decl() -> RecordDecl {
    RecordDecl {
        kind: "note".to_owned(),
        standing: false,
        text: vec![
            Pointer::parse("/statement").expect("statement pointer"),
            Pointer::parse("/extra").expect("extra pointer"),
        ],
        keys: vec![Pointer::parse("/group").expect("group pointer")],
        matched: Some(0),
    }
}

fn reader_all() -> ReaderFilter {
    ReaderFilter::tokens(["space"]).expect("reader")
}

fn empty_view() -> StandingView {
    StandingView {
        own: Vec::new(),
        command_writable: Vec::new(),
        person: Vec::new(),
        admit: Vec::new(),
        levels: Vec::new(),
    }
}

struct BothSpaces {
    _dir: tempfile::TempDir,
    space_id: String,
    embedded: SqliteStore,
    pg: PgDocumentStore,
}

impl BothSpaces {
    fn open(pg_env: &PgTestEnv, space_id: &str, limits: LaneLimits) -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        let embedded = SqliteStore::open(
            &dir.path().join("embedded"),
            space_id,
            StoreOptions::default(),
        )
        .expect("open embedded")
        .with_lane_limits(limits);
        let ctx = pg_env.provision_space(space_id, &dir.path().join("pg-cache"));
        let pg = PgDocumentStore::new(ctx).with_lane_limits(limits);
        Self {
            _dir: dir,
            space_id: space_id.to_owned(),
            embedded,
            pg,
        }
    }

    fn put_with_vector(
        &self,
        decl: &RecordDecl,
        id: &str,
        statement: &str,
        extra: Option<&str>,
        group: &str,
        vector: Option<(&ModelId, &[f32])>,
    ) {
        let mut obj = serde_json::Map::new();
        obj.insert("statement".to_owned(), json!(statement));
        obj.insert("group".to_owned(), json!(group));
        if let Some(ex) = extra {
            obj.insert("extra".to_owned(), json!(ex));
        }
        let body = Value::Object(obj);
        let mut env = samples::envelope(&["space"], "tr", "2026-12-14T10:00:00.000Z");
        env.space = self.space_id.clone();
        let extracted = extract(decl, &body).expect("extract");

        self.embedded
            .put_declared_record(
                NS,
                decl,
                id,
                body.clone(),
                env.clone(),
                Expect::Absent,
                LaneWrite::default(),
                &reader_all(),
            )
            .expect("embedded put_declared_record");
        self.pg
            .put_declared_record(
                NS,
                decl,
                id,
                body,
                env,
                Expect::Absent,
                LaneWrite::default(),
                &reader_all(),
            )
            .expect("pg put_declared_record");

        if let Some((model, vec)) = vector {
            let digest = extracted.match_digest.expect("match_digest for vector");
            let e_wrote = self
                .embedded
                .put_record_vector(NS, decl, id, &digest, model, vec.to_vec())
                .expect("embedded put_record_vector");
            let p_wrote = self
                .pg
                .put_record_vector(NS, decl, id, &digest, model, vec.to_vec())
                .expect("pg put_record_vector");
            assert!(e_wrote && p_wrote, "vector must write for {id}");
        }
    }

    fn match_both(
        &self,
        decl: &RecordDecl,
        query: &RecordMatch,
        vectors: Option<&MatchVectors>,
    ) -> MatchPage {
        let e = self
            .embedded
            .match_records(NS, decl, query, vectors, &empty_view(), &reader_all())
            .expect("embedded match_records");
        let p = self
            .pg
            .match_records(NS, decl, query, vectors, &empty_view(), &reader_all())
            .expect("pg match_records");
        assert_eq!(e, p, "match_records diverged between embedded and postgres");
        e
    }

    fn match_both_err(
        &self,
        decl: &RecordDecl,
        query: &RecordMatch,
        vectors: Option<&MatchVectors>,
    ) -> (StoreError, StoreError) {
        let e = self
            .embedded
            .match_records(NS, decl, query, vectors, &empty_view(), &reader_all())
            .expect_err("embedded must refuse");
        let p = self
            .pg
            .match_records(NS, decl, query, vectors, &empty_view(), &reader_all())
            .expect_err("pg must refuse");
        (e, p)
    }

    fn find_both(&self, decl: &RecordDecl, query: &RecordFind) -> FindPage {
        let e = self
            .embedded
            .find_records(NS, decl, query, &empty_view(), &reader_all())
            .expect("embedded find_records");
        let p = self
            .pg
            .find_records(NS, decl, query, &empty_view(), &reader_all())
            .expect("pg find_records");
        assert_eq!(e, p, "find_records diverged between embedded and postgres");
        e
    }
}

/// Build a 2D unit vector `[cos(theta), sin(theta)]` whose cosine with `[1.0, 0.0]` is `cos(theta)`.
fn unit_2d(cos_val: f64) -> Vec<f32> {
    let x = cos_val as f32;
    let y = (1.0f64 - f64::from(x) * f64::from(x)).max(0.0).sqrt() as f32;
    vec![x, y]
}

#[test]
fn lane_matching_and_ranking_match_across_backends() {
    let pg_env = PgTestEnv::start();
    let decl = note_decl();
    let model = ModelId::parse(MODEL).expect("model id");

    // -------------------------------------------------------------------------
    // 1. Words pool truncation (> MATCH_POOL), 4-decimal ties in UTF-8 byte order,
    //    bidirectional scoring in both directions, k truncation, and MAX_IDENTICAL.
    // -------------------------------------------------------------------------
    {
        let both = BothSpaces::open(&pg_env, "match-words-pool", LaneLimits::default());

        // 10 identical records (exceeding MAX_IDENTICAL = 8) with mixed-case and non-ASCII ids
        // to pin UTF-8 byte ordering: "A-..." < "Z-..." < "a-..." < "é-...".
        let identical_ids = [
            "é-id-09", "a-id-08", "a-id-07", "a-id-06", "a-id-05", "Z-id-04", "A-id-03", "A-id-02",
            "A-id-01", "A-id-00",
        ];
        for id in identical_ids {
            both.put_with_vector(&decl, id, "Exact Mulch Note", None, "ident", None);
        }

        // 70 records exceeding MATCH_POOL (64) that all tie on `directed(q, d)` for query
        // "orchard prune" (each has exact length 3 and holds both "orchard" and "prune" once).
        // Insert out of UTF-8 byte order (reversed list with uppercase and non-ASCII ids) so
        // insertion order and lane ids do not coincide with UTF-8 byte order.
        let mut tied_ids: Vec<String> = (0..66).map(|i| format!("m-{i:03}")).collect();
        tied_ids.push("M-000".to_owned());
        tied_ids.push("Z-999".to_owned());
        tied_ids.push("z-000".to_owned());
        tied_ids.push("é-000".to_owned());
        for (idx, id) in tied_ids.iter().rev().enumerate() {
            // `z-000` and `é-000` sit past the 64th UTF-8 byte-order slot (`M-000`, `Z-999`,
            // `m-000..=m-061`). Every record gets a unique 3rd token `tok{idx:03}` (df = 1)
            // except `z-000`, which shares `"common"` with extra records in another group so
            // it has the same `directed(q, d)` (length 3) but a strictly higher step-6
            // `directed(d, q)` words score. Because `keep_pool` truncates at `MATCH_POOL = 64`
            // by `(round4(to_record) desc, id bytes asc)`, `z-000` is dropped in step 5 and
            // never appears in `nearest`.
            let third = if id == "z-000" {
                "common".to_owned()
            } else {
                format!("tok{idx:03}")
            };
            both.put_with_vector(
                &decl,
                id,
                &format!("orchard prune {third}"),
                None,
                "pool",
                None,
            );
        }
        // Populate `"common"` in another group so df("common") is high (low IDF), making
        // `z-000`'s step-6 `words` score strictly higher than every `tokNNN` record IF it
        // survived `keep_pool` (which it must not!).
        for i in 0..10 {
            both.put_with_vector(
                &decl,
                &format!("filler-common-{i:02}"),
                "common",
                None,
                "common-df",
                None,
            );
        }

        // Bidirectional asymmetry tests in group "bidir":
        // - `short-exact`: matches query "lavender soil" tightly in both directions.
        // - `long-superset`: contains "lavender soil" plus 14 extra words, so
        //   `directed(q, d)` is high (it matches the whole query), but `directed(d, q)` is
        //   much lower because the query covers only a tiny fraction of the record.
        // - `short-subset`: contains only "lavender", so for a long query
        //   "lavender soil compost watering sunlight trellis", `directed(d, q)` is high (1.0),
        //   but `directed(q, d)` is low.
        both.put_with_vector(&decl, "short-exact", "lavender soil", None, "bidir", None);
        both.put_with_vector(
            &decl,
            "long-superset",
            "lavender soil alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi",
            None,
            "bidir",
            None,
        );
        both.put_with_vector(&decl, "short-subset", "lavender", None, "bidir", None);

        // Identical cap (MAX_IDENTICAL = 8) in UTF-8 byte order.
        let ident_page = both.match_both(
            &decl,
            &RecordMatch {
                kind: "note".to_owned(),
                texts: vec!["  exact   MULCH   note ".to_owned()],
                k: 5,
                keys: vec![KeyFilter {
                    key: Pointer::parse("/group").unwrap(),
                    any: vec!["ident".to_owned()],
                }],
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            },
            None,
        );
        assert_eq!(ident_page.meaning, MeaningState::Off);
        assert_eq!(ident_page.results[0].identical.len(), MAX_IDENTICAL);
        let got_ident: Vec<&str> = ident_page.results[0]
            .identical
            .iter()
            .map(|h| h.id.as_str())
            .collect();
        assert_eq!(
            got_ident,
            vec![
                "A-id-00", "A-id-01", "A-id-02", "A-id-03", "Z-id-04", "a-id-05", "a-id-06",
                "a-id-07",
            ]
        );
        // `k = 5` truncates nearest hits and keeps first 5 in UTF-8 byte order.
        assert_eq!(ident_page.results[0].nearest.len(), 5);
        let got_nearest_ident: Vec<&str> = ident_page.results[0]
            .nearest
            .iter()
            .map(|h| h.id.as_str())
            .collect();
        assert_eq!(
            got_nearest_ident,
            vec!["A-id-00", "A-id-01", "A-id-02", "A-id-03", "Z-id-04"]
        );

        // Words pool > MATCH_POOL: verify UTF-8 byte order tie-breaking and truncation to k = 20.
        let pool_page = both.match_both(
            &decl,
            &RecordMatch {
                kind: "note".to_owned(),
                texts: vec!["orchard prune".to_owned()],
                k: 20,
                keys: vec![KeyFilter {
                    key: Pointer::parse("/group").unwrap(),
                    any: vec!["pool".to_owned()],
                }],
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            },
            None,
        );
        let pool_ids: Vec<&str> = pool_page.results[0]
            .nearest
            .iter()
            .map(|h| h.id.as_str())
            .collect();
        let mut expected_pool_prefix = vec!["M-000".to_owned(), "Z-999".to_owned()];
        expected_pool_prefix.extend((0..18).map(|i| format!("m-{i:03}")));
        assert_eq!(pool_ids, expected_pool_prefix);

        // Bidirectional scoring: short-exact beats long-superset on short query, and
        // short-exact beats short-subset on long query.
        let bidir_page = both.match_both(
            &decl,
            &RecordMatch {
                kind: "note".to_owned(),
                texts: vec![
                    "lavender soil".to_owned(),
                    "lavender soil compost watering sunlight trellis".to_owned(),
                ],
                k: 5,
                keys: vec![KeyFilter {
                    key: Pointer::parse("/group").unwrap(),
                    any: vec!["bidir".to_owned()],
                }],
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            },
            None,
        );
        let short_q_ids: Vec<&str> = bidir_page.results[0]
            .nearest
            .iter()
            .map(|h| h.id.as_str())
            .collect();
        assert_eq!(short_q_ids[0], "short-exact");
        assert_eq!(bidir_page.results[0].nearest[0].words, Some(1.0));
        // Long superset has strictly lower bidirectional words score than short-exact.
        let long_superset_score = bidir_page.results[0]
            .nearest
            .iter()
            .find(|h| h.id == "long-superset")
            .and_then(|h| h.words)
            .expect("long-superset hit");
        assert!(
            long_superset_score < 0.5,
            "long-superset must be penalized by reverse direction, got {long_superset_score}"
        );
        let long_q_ids: Vec<&str> = bidir_page.results[1]
            .nearest
            .iter()
            .map(|h| h.id.as_str())
            .collect();
        assert_eq!(long_q_ids[0], "short-exact");
        assert!(
            bidir_page.results[1].nearest[0].words.unwrap()
                > bidir_page.results[1]
                    .nearest
                    .iter()
                    .find(|h| h.id == "short-subset")
                    .unwrap()
                    .words
                    .unwrap()
        );
    }

    // -------------------------------------------------------------------------
    // 2. Meaning pool (`insert_top_meaning` > MATCH_POOL), 4-decimal tie-breaking,
    //    words + meaning union, unrounded `fused`, tokenless query with vectors,
    //    `MeaningState::Incomplete`, and invalid query vector refusals.
    // -------------------------------------------------------------------------
    {
        let both = BothSpaces::open(&pg_env, "match-meaning-pool", LaneLimits::default());

        // 70 records (> MATCH_POOL = 64) with zero word overlap with query "camellia graft"
        // whose cosine scores with `[1.0, 0.0]` all round to `0.5000` at 4 decimal places,
        // while HIGHER ids have slightly HIGHER unrounded cosines (within 1e-6).
        // Under `round4` + UTF-8 byte order, the lowest 64 ids must win `insert_top_meaning`.
        let total_tied = MATCH_POOL + 6;
        for i in (0..total_tied).rev() {
            let id = format!("v-{i:03}");
            let cos = 0.5000 + (i as f64) * 5e-7; // stays in [0.500000, 0.500035] -> round4 == 0.5
            let vec = unit_2d(cos);
            both.put_with_vector(
                &decl,
                &id,
                &format!("unrelated pebble_{i:03}"),
                None,
                "vec",
                Some((&model, &vec)),
            );
        }

        // One high-meaning record with no word overlap that beats the 0.5000 tie group.
        both.put_with_vector(
            &decl,
            "z-meaning-top",
            "totally disjoint basalt",
            None,
            "vec",
            Some((&model, &unit_2d(0.95))),
        );

        // One strong-words record with NEGATIVE meaning score (`cos = -0.3`), so it enters
        // via the words pool and gets unioned with the meaning pool.
        both.put_with_vector(
            &decl,
            "w-words-only",
            "camellia graft",
            None,
            "vec",
            Some((&model, &unit_2d(-0.30))),
        );

        // One record combining both non-zero words and high meaning to exercise weighted fusion.
        both.put_with_vector(
            &decl,
            "u-blend",
            "camellia graft cedar",
            None,
            "vec",
            Some((&model, &unit_2d(0.80004))),
        );

        let vectors = MatchVectors {
            model: model.clone(),
            weight: 0.5,
            vectors: vec![
                vec![2.0, 0.0], // non-unit input: must normalize to [1.0, 0.0]
                vec![3.0, 0.0], // for tokenless query "!!!"
            ],
        };
        let query = RecordMatch {
            kind: "note".to_owned(),
            texts: vec!["camellia graft".to_owned(), "!!!".to_owned()],
            k: 10,
            keys: vec![KeyFilter {
                key: Pointer::parse("/group").unwrap(),
                any: vec!["vec".to_owned()],
            }],
            standings: Vec::new(),
            verified_only: false,
            exclude: Vec::new(),
        };
        let page = both.match_both(&decl, &query, Some(&vectors));
        assert_eq!(page.meaning, MeaningState::Served(model.clone()));

        // Text 0 ("camellia graft"): u-blend (high words + high meaning), z-meaning-top
        // (words=0, meaning=0.95 -> fused=0.475), w-words-only (words=1.0, meaning=-0.3 ->
        // fused=0.35), then the first tied `v-000..` records (words=0, meaning=0.5 -> fused=0.25)
        // in ascending UTF-8 byte order despite higher `v-069` having larger unrounded cosine!
        let hits0 = &page.results[0].nearest;
        assert_eq!(hits0.len(), 10);
        assert_eq!(hits0[0].id, "u-blend");
        assert!(hits0[0].words.is_some_and(|w| w > 0.5 && w < 1.0));
        assert_eq!(hits0[0].meaning, Some(0.8));
        assert!(hits0[0].fused.is_some_and(|f| f > 0.65 && f < 0.9));
        assert_eq!(hits0[1].id, "z-meaning-top");
        assert_eq!(hits0[1].words, Some(0.0));
        assert_eq!(hits0[1].meaning, Some(0.95));
        assert_eq!(hits0[1].fused, Some(0.475));
        assert_eq!(hits0[2].id, "w-words-only");
        assert_eq!(hits0[2].words, Some(1.0));
        assert_eq!(hits0[2].meaning, Some(-0.3));
        assert_eq!(hits0[2].fused, Some(0.35));
        let tied_tail: Vec<&str> = hits0[3..].iter().map(|h| h.id.as_str()).collect();
        assert_eq!(
            tied_tail,
            vec![
                "v-000", "v-001", "v-002", "v-003", "v-004", "v-005", "v-006"
            ]
        );

        // Text 1 ("!!!", tokenless): words pool is empty, meaning pool supplies all hits.
        let hits1 = &page.results[1].nearest;
        assert_eq!(hits1.len(), 10);
        assert_eq!(hits1[0].id, "z-meaning-top");
        assert_eq!(hits1[0].words, Some(0.0));
        assert_eq!(hits1[1].id, "u-blend");
        let tied_tail1: Vec<&str> = hits1[2..].iter().map(|h| h.id.as_str()).collect();
        assert_eq!(
            tied_tail1,
            vec![
                "v-000", "v-001", "v-002", "v-003", "v-004", "v-005", "v-006", "v-007"
            ]
        );

        // Weight = 1.0 (pure meaning) and Weight = 0.0 (pure words, meaning still reported).
        for weight in [0.0, 1.0] {
            let v = MatchVectors {
                model: model.clone(),
                weight,
                vectors: vec![vec![1.0, 0.0]],
            };
            let q = RecordMatch {
                kind: "note".to_owned(),
                texts: vec!["camellia graft".to_owned()],
                k: 5,
                keys: vec![KeyFilter {
                    key: Pointer::parse("/group").unwrap(),
                    any: vec!["vec".to_owned()],
                }],
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            };
            let p = both.match_both(&decl, &q, Some(&v));
            assert_eq!(p.meaning, MeaningState::Served(model.clone()));
            if weight == 0.0 {
                assert_eq!(p.results[0].nearest[0].id, "w-words-only");
            } else {
                assert_eq!(p.results[0].nearest[0].id, "z-meaning-top");
            }
        }

        // Invalid query vector refusals must match across backends.
        let bad_vectors = [
            MatchVectors {
                model: model.clone(),
                weight: 1.5,
                vectors: vec![vec![1.0, 0.0]],
            },
            MatchVectors {
                model: model.clone(),
                weight: 0.5,
                vectors: vec![vec![0.0, 0.0]],
            },
            MatchVectors {
                model: model.clone(),
                weight: 0.5,
                vectors: vec![vec![f32::NAN, 1.0]],
            },
            MatchVectors {
                model: model.clone(),
                weight: 0.5,
                vectors: vec![vec![1.0, 0.0], vec![1.0, 0.0]],
            },
        ];
        let one_text = RecordMatch {
            kind: "note".to_owned(),
            texts: vec!["camellia graft".to_owned()],
            k: 5,
            keys: Vec::new(),
            standings: Vec::new(),
            verified_only: false,
            exclude: Vec::new(),
        };
        for bad in &bad_vectors {
            let (e, p) = both.match_both_err(&decl, &one_text, Some(bad));
            match (e, p) {
                (StoreError::Invalid(em), StoreError::Invalid(pm)) => assert_eq!(em, pm),
                (e, p) => panic!("expected matching StoreError::Invalid, got {e:?} vs {p:?}"),
            }
        }

        // Add one eligible record WITHOUT a vector -> MeaningState::Incomplete, fallback to words.
        both.put_with_vector(&decl, "missing-vec", "camellia graft", None, "vec", None);
        let incomplete = both.match_both(
            &decl,
            &RecordMatch {
                kind: "note".to_owned(),
                texts: vec!["camellia graft".to_owned()],
                k: 5,
                keys: vec![KeyFilter {
                    key: Pointer::parse("/group").unwrap(),
                    any: vec!["vec".to_owned()],
                }],
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            },
            Some(&MatchVectors {
                model: model.clone(),
                weight: 0.5,
                vectors: vec![vec![1.0, 0.0]],
            }),
        );
        assert_eq!(incomplete.meaning, MeaningState::Incomplete);
        assert!(
            incomplete.results[0]
                .nearest
                .iter()
                .all(|h| h.meaning.is_none())
        );
        assert_eq!(incomplete.results[0].nearest[0].id, "missing-vec");
        assert_eq!(incomplete.results[0].nearest[1].id, "w-words-only");
    }

    // -------------------------------------------------------------------------
    // 3. Gather plan (`plan_gather`), `cut` semantics under lowered `gather_postings`,
    //    and `FindOrder::Rank` ordering (`score desc`, `created desc`, `id asc`),
    //    `total`, and cursor pagination.
    // -------------------------------------------------------------------------
    {
        let limits = LaneLimits {
            gather_postings: 4,
            match_postings: 10_000,
            reindex_chunk: 100,
        };
        let both = BothSpaces::open(&pg_env, "rank-gather-cursor", limits);

        // 7 records holding common term "mulch":
        // - 3 in group "rare-g" also holding "quince" (df0("quince") = 3 <= 4, df0("mulch") = 7).
        // - 4 in group "common-g" holding only "mulch".
        // Inserted in a known order so `created_rev` strictly increases from r0 to r6.
        for i in 0..3 {
            both.put_with_vector(
                &decl,
                &format!("r-rare-{i}"),
                "quince mulch",
                Some("winter"),
                "rare-g",
                None,
            );
        }
        for i in 0..4 {
            both.put_with_vector(
                &decl,
                &format!("r-common-{i}"),
                "mulch",
                Some("winter"),
                "common-g",
                None,
            );
        }

        // Case 3a: rarest term "quince" has df0 = 3 <= 4, while "quince"+"mulch" = 10 > 4.
        // `plan_gather` picks only ["quince"] without cap -> cut == false.
        let rarest_fit = both.find_both(
            &decl,
            &RecordFind {
                kind: "note".to_owned(),
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                text: Some(TextQuery {
                    query: "quince mulch".to_owned(),
                    fields: vec![Pointer::parse("/statement").unwrap()],
                }),
                order: FindOrder::Rank,
                after: None,
                limit: 10,
                total: true,
            },
        );
        assert!(!rarest_fit.cut);
        assert_eq!(rarest_fit.total, Some(3));
        // All 3 records have identical BM25 score -> tie-break by `created_rev` descending!
        let rarest_ids: Vec<&str> = rarest_fit
            .items
            .iter()
            .map(|r| r.record.id.as_str())
            .collect();
        assert_eq!(rarest_ids, vec!["r-rare-2", "r-rare-1", "r-rare-0"]);

        // Case 3b: rarest term "mulch" alone has df0 = 7 > 4 -> `GatherPlan::Capped`, `cut == true`,
        // only 4 candidates gathered.
        let capped = both.find_both(
            &decl,
            &RecordFind {
                kind: "note".to_owned(),
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                text: Some(TextQuery {
                    query: "mulch".to_owned(),
                    fields: vec![Pointer::parse("/statement").unwrap()],
                }),
                order: FindOrder::Rank,
                after: None,
                limit: 10,
                total: true,
            },
        );
        assert!(capped.cut);
        assert_eq!(capped.total, Some(4));

        // Same capped query via `match_records`: `cut == true` on both backends.
        let capped_match = both.match_both(
            &decl,
            &RecordMatch {
                kind: "note".to_owned(),
                texts: vec!["mulch".to_owned()],
                k: 10,
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            },
            None,
        );
        assert!(capped_match.results[0].cut);

        // Case 3c: rarest term df0 = 7 > 4, BUT key filter narrows eligible lanes to 3 <= 4 ->
        // `cut == false` on both backends!
        let narrowed = both.find_both(
            &decl,
            &RecordFind {
                kind: "note".to_owned(),
                keys: vec![KeyFilter {
                    key: Pointer::parse("/group").unwrap(),
                    any: vec!["rare-g".to_owned()],
                }],
                standings: Vec::new(),
                verified_only: false,
                text: Some(TextQuery {
                    query: "mulch".to_owned(),
                    fields: vec![Pointer::parse("/statement").unwrap()],
                }),
                order: FindOrder::Rank,
                after: None,
                limit: 10,
                total: true,
            },
        );
        assert!(!narrowed.cut);
        assert_eq!(narrowed.total, Some(3));

        // Case 3d: Multi-page ranked find cursor pagination with mixed scores and tied scores.
        // Add 2 records with a higher-scoring term "saffron" and 1 with both "saffron" and "quince".
        let both_pg = BothSpaces::open(&pg_env, "rank-pagination", LaneLimits::default());
        for (id, stmt) in [
            ("p-1", "saffron"),
            ("p-2", "saffron"),
            ("p-3", "saffron quince"),
            ("p-4", "saffron quince"),
            ("p-5", "quince"),
        ] {
            both_pg.put_with_vector(&decl, id, stmt, None, "g", None);
        }
        let mut cursor = None;
        let mut collected = Vec::new();
        loop {
            let page = both_pg.find_both(
                &decl,
                &RecordFind {
                    kind: "note".to_owned(),
                    keys: Vec::new(),
                    standings: Vec::new(),
                    verified_only: false,
                    text: Some(TextQuery {
                        query: "saffron quince".to_owned(),
                        fields: Vec::new(),
                    }),
                    order: FindOrder::Rank,
                    after: cursor.clone(),
                    limit: 2,
                    total: true,
                },
            );
            assert_eq!(page.total, Some(5));
            assert!(!page.cut);
            collected.extend(page.items.into_iter().map(|r| r.record.id));
            if page.next.is_none() {
                break;
            }
            cursor = page.next;
        }
        // `p-4` and `p-3` hold both terms (`p-4` has newer `created_rev`); `quince` (df = 3)
        // has higher IDF than `saffron` (df = 4), so `p-5` outscores `p-2` and `p-1`, and `p-2`
        // beats `p-1` by `created_rev`.
        assert_eq!(collected, vec!["p-4", "p-3", "p-5", "p-2", "p-1"]);
    }
}
