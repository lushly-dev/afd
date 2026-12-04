//! How pairs become `ideas-capture` and `ideas-match` calls, how a match places a partner, and the
//! `ideas-match` report, on invented results.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use umbel_bench::ideas::{
    CAPTURE_K, Candidate, Captured, MATCH_K, STATEMENT_CHARS, Unfit, capture_input,
    capture_outcomes, match_input, match_results, place, too_large, unfit,
};
use umbel_bench::ideas_run::{
    Excluded, GateOutcome, IdeasCounts, IdeasTally, PairRow, SideOutcome, report,
};
use umbel_bench::models::ModelPins;
use umbel_bench::run::{Side, Stamp, summary};

#[test]
fn a_statement_the_pack_would_refuse_is_unfit() {
    assert_eq!(unfit("A short claim."), None);
    assert_eq!(
        unfit(&"é".repeat(STATEMENT_CHARS)),
        None,
        "characters, not bytes"
    );
    assert_eq!(
        unfit(&"a".repeat(STATEMENT_CHARS + 1)),
        Some(Unfit::OverLimit)
    );
    assert_eq!(unfit("two\tparts"), Some(Unfit::NotOneLine));
    assert_eq!(unfit("two\nlines"), Some(Unfit::NotOneLine));
    assert_eq!(unfit(" \u{3000} "), Some(Unfit::NoWord));
}

#[test]
fn the_capture_sends_each_statement_with_one_type_and_said_unknown() {
    let input = capture_input(&["One.", "Two."], "umbel-bench:a:0");
    assert_eq!(
        input,
        json!({
            "ideas": [
                { "statement": "One.", "type": "position", "said": "unknown" },
                { "statement": "Two.", "type": "position", "said": "unknown" },
            ],
            "k": CAPTURE_K,
            "idempotencyKey": "umbel-bench:a:0",
        })
    );
}

#[test]
fn capture_outcomes_read_new_ideas_and_sightings_in_order() {
    let data = json!({ "ideas": [
        { "id": "idea_a", "outcome": "captured" },
        { "id": "idea_b", "outcome": "sighting" },
        { "id": "idea_c", "outcome": "replayed" },
        { "id": "idea_d", "outcome": "other" },
        { "outcome": "captured" },
    ]});
    assert_eq!(
        capture_outcomes(&data),
        vec![
            Some(Captured::New("idea_a".into())),
            Some(Captured::Sighting("idea_b".into())),
            Some(Captured::New("idea_c".into())),
            None,
            None,
        ]
    );
    assert!(capture_outcomes(&json!({})).is_empty());
}

#[test]
fn the_match_asks_for_k_ten() {
    assert_eq!(
        match_input(&["B side."]),
        json!({ "statements": ["B side."], "k": MATCH_K })
    );
    assert_eq!(MATCH_K, 10);
}

fn candidate(id: &str, identical: bool, band: &str) -> Candidate {
    Candidate {
        id: id.into(),
        identical,
        band: band.into(),
    }
}

#[test]
fn match_results_read_each_statements_candidates() {
    let data = json!({ "results": [
        { "statement": "x", "candidates": [
            { "id": "idea_a", "identical": true, "band": "identical" },
            { "id": "idea_b", "identical": false, "band": "related" },
        ]},
        { "statement": "y", "candidates": [] },
    ]});
    assert_eq!(
        match_results(&data),
        Some(vec![
            vec![
                candidate("idea_a", true, "identical"),
                candidate("idea_b", false, "related")
            ],
            vec![],
        ])
    );
}

/// An answer of another shape fails the run, where defaults would shift ranks or hide a partner.
#[test]
fn match_results_refuse_an_answer_of_another_shape() {
    let full = json!({ "id": "idea_a", "identical": false, "band": "related" });
    for field in ["id", "identical", "band"] {
        let mut partial = full.clone();
        partial.as_object_mut().unwrap().remove(field);
        let data = json!({ "results": [{ "candidates": [full, partial] }] });
        assert_eq!(match_results(&data), None, "a candidate without `{field}`");
    }
    assert_eq!(
        match_results(&json!({ "results": [{ "statement": "x" }] })),
        None
    );
    assert_eq!(match_results(&json!({})), None);
}

#[test]
fn the_partner_is_ranked_among_the_nearest_candidates() {
    let found = place(
        &[
            candidate("idea_twin", true, "identical"),
            candidate("idea_x", false, "likely-same"),
            candidate("idea_partner", false, "related"),
        ],
        "idea_partner",
    );
    assert_eq!(found.rank, Some(2), "the identical twin is no rival");
    assert_eq!(found.band.as_deref(), Some("related"));
    assert!(found.other_identical);
    assert!(!found.identical);

    let identical = place(
        &[candidate("idea_partner", true, "identical")],
        "idea_partner",
    );
    assert!(identical.identical);
    assert_eq!(identical.rank, None);

    let missing = place(&[candidate("idea_x", false, "related")], "idea_partner");
    assert_eq!((missing.rank, missing.band), (None, None));
    assert!(!missing.other_identical);
}

#[test]
fn a_match_too_large_for_its_budget_is_sent_again() {
    let limited = json!({ "success": true, "warnings": [{ "code": "RESULTS_LIMITED" }] });
    let refused = json!({ "success": false, "error": { "code": "OUTPUT_BUDGET_EXCEEDED" } });
    let other = json!({ "success": false, "error": { "code": "VALIDATION_ERROR" } });
    assert!(too_large(&limited));
    assert!(too_large(&refused));
    assert!(!too_large(&other));
    assert!(!too_large(&json!({ "success": true, "warnings": [] })));
}

fn row(
    id: &str,
    kind: &'static str,
    excluded: Option<Excluded>,
    rank: Option<usize>,
    band: Option<&str>,
) -> PairRow {
    PairRow {
        id: id.into(),
        kind,
        excluded,
        rank,
        band: band.map(str::to_owned),
        other_identical: false,
        sighting: false,
    }
}

fn stamp(show_failures: bool) -> Stamp {
    Stamp {
        commit: Some("0".repeat(40)),
        dirty: Some(false),
        binary_sha256: "1".repeat(64),
        dataset_sha256: "2".repeat(64),
        split_version: 1,
        started_at: "2001-01-01T00:00:00Z".into(),
        finished_at: "2001-01-01T00:01:00Z".into(),
        show_failures,
        after_failures_read: show_failures,
    }
}

fn outcome() -> SideOutcome {
    let counts = IdeasCounts {
        capture_calls: 1,
        match_calls: 2,
        bands_on: BTreeMap::from([("words".to_owned(), 2)]),
        ..IdeasCounts::default()
    };
    SideOutcome {
        rows: vec![
            row("dev-1", "paraphrase", None, Some(1), Some("likely-same")),
            row("dev-2", "paraphrase", None, Some(7), Some("related")),
            row("dev-3", "paraphrase", None, None, None),
            row("dev-4", "distinct", None, Some(1), Some("likely-same")),
            row("dev-5", "distinct", None, None, None),
            PairRow {
                sighting: true,
                ..row("dev-6", "paraphrase", None, Some(3), Some("related"))
            },
            PairRow {
                sighting: true,
                ..row(
                    "dev-9",
                    "paraphrase",
                    Some(Excluded::IdenticalPair),
                    None,
                    None,
                )
            },
            row(
                "dev-7",
                "distinct",
                Some(Excluded::IdenticalPair),
                None,
                None,
            ),
            row("dev-8", "paraphrase", Some(Excluded::OverLimit), None, None),
        ],
        haystack: 6,
        counts,
        gate: None,
    }
}

#[test]
fn the_report_scores_paraphrases_and_counts_where_distinct_partners_appear() {
    let tally = IdeasTally {
        dataset: "paws-wiki",
        side: Side::Dev,
        stamp: stamp(false),
        on_side: 10,
        not_run: 2,
        model: None,
        outcome: outcome(),
    };
    let report = report(&tally);
    assert_eq!(report["command"], "ideas-match");
    assert_eq!(report["lane"], "words");
    assert_eq!(report["haystack"]["ideas"], 6);
    assert_eq!(
        report["pairs"]["scored"],
        json!({ "paraphrase": 4, "distinct": 2 })
    );
    assert_eq!(
        report["pairs"]["excluded"],
        json!({ "overLimit": 1, "identicalPair": 2 })
    );
    assert_eq!(
        report["pairs"]["sightingsScored"], 1,
        "a sighting counted as an identical pair is not scored"
    );
    assert_eq!(report["format"], "umbel-bench/report/ideas-match/3");
    let recall = &report["paraphrase"]["recall"];
    assert_eq!(recall["at1"], json!({ "hits": 1, "n": 4, "rate": 0.25 }));
    assert_eq!(recall["at5"]["hits"], 2);
    assert_eq!(recall["at10"]["hits"], 3);
    assert_eq!(
        report["paraphrase"]["bands"],
        json!({ "likely-same": 1, "related": 2 })
    );
    assert_eq!(report["paraphrase"]["notFound"], 1);
    assert_eq!(report["distinct"]["appears"]["at1"]["hits"], 1);
    assert_eq!(report["distinct"]["bands"], json!({ "likely-same": 1 }));
    assert_eq!(report["distinct"]["notFound"], 1);
    let per_pair = report["perPair"].as_array().unwrap();
    assert_eq!(per_pair.len(), 9);
    assert_eq!(per_pair[5]["id"], "dev-6");
    assert_eq!(per_pair[5]["sighting"], true);
    assert_eq!(per_pair[0]["sighting"], false);
    assert!(
        !report.to_string().contains("statement\":\""),
        "no dataset text"
    );

    let shown = summary(&report, std::path::Path::new("/invented/report.json"));
    assert!(shown.get("perPair").is_none() && shown.get("mapping").is_none());
}

#[test]
fn held_out_lists_pairs_only_when_failures_are_shown() {
    let held_out = |show_failures| {
        report(&IdeasTally {
            dataset: "paws-wiki",
            side: Side::HeldOut,
            stamp: stamp(show_failures),
            on_side: 8,
            not_run: 0,
            model: None,
            outcome: outcome(),
        })
    };
    assert_eq!(held_out(false).get("perPair"), None::<&Value>);
    assert_eq!(held_out(true)["perPair"].as_array().unwrap().len(), 9);
}

#[test]
fn a_report_with_a_model_names_it_and_where_its_gate_was_measured() {
    let pins = ModelPins::builtin().unwrap();
    let model = pins.model("potion-base-8m").unwrap();
    for (side, measured_here, from) in [
        (Side::Dev, true, "this run's dev pairs"),
        (Side::HeldOut, false, "the dev run"),
    ] {
        let gate = json!({ "passed": true, "k": 5 });
        let mut outcome = outcome();
        outcome.counts.meaning = BTreeMap::from([("potion-base-8m@edc50cdc14ae741a".into(), 6)]);
        outcome.gate = Some(GateOutcome {
            report: gate.clone(),
            measured_here,
        });
        let report = report(&IdeasTally {
            dataset: "paws-wiki",
            side,
            stamp: stamp(false),
            on_side: 8,
            not_run: 0,
            model: Some(model),
            outcome,
        });
        assert_eq!(report["lane"], "fused");
        assert_eq!(
            report["model"],
            json!({ "id": "potion-base-8m", "provider": "static", "sha256": model.digest() })
        );
        assert_eq!(report["gate"], json!({ "from": from, "report": gate }));
    }
}
