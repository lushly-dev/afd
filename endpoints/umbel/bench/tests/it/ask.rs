//! Perspectrum's loader, its split groups and the `ideas-ask` report, on invented claims.

use std::collections::{BTreeSet, HashSet};
use std::path::Path;

use serde_json::{Value, json};
use umbel_bench::ask_run::{
    AskCounts, AskOutcome, AskTally, ClaimRow, answered, ask_input, first_labelled, held_as_itself,
    report,
};
use umbel_bench::dataset::{Loaded, Units};
use umbel_bench::perspectrum::{self, Perspectrum};
use umbel_bench::run::{Side, Stamp, summary};
use umbel_bench::split::{self, PERSPECTRUM_V1, SplitSpec};

fn claims_file(claims: &[(u64, &str, &[u64])]) -> Vec<u8> {
    let claims: Vec<Value> = claims
        .iter()
        .map(|(id, text, pids)| {
            // One cluster for and one against, as the published file has them.
            let (pro, con) = pids.split_at(pids.len() / 2);
            json!({
                "cId": id, "text": text, "source": "invented", "topics": [],
                "perspectives": [
                    { "pids": pro, "stance_label_3": "SUPPORT", "evidence": [] },
                    { "pids": con, "stance_label_3": "UNDERMINE", "evidence": [] },
                ],
            })
        })
        .collect();
    serde_json::to_vec(&claims).unwrap()
}

fn pool_file(pool: &[(u64, &str)]) -> Vec<u8> {
    let pool: Vec<Value> = pool
        .iter()
        .map(|(id, text)| json!({ "pId": id, "text": text, "source": "invented" }))
        .collect();
    serde_json::to_vec(&pool).unwrap()
}

/// An invented dataset, read as the published files are.
pub(crate) fn dataset(claims: &[(u64, &str, &[u64])], pool: &[(u64, &str)]) -> Perspectrum {
    perspectrum::parse(&claims_file(claims), &pool_file(pool)).unwrap()
}

#[test]
fn claims_take_every_cluster_and_texts_are_trimmed() {
    let data = dataset(
        &[
            (12, " Ferries should be free\t", &[7, 3, 7]),
            (9, "Kites are art", &[3]),
        ],
        &[(3, "Boats cost money\t"), (7, "Trips rise"), (8, "Unused")],
    );
    let ids: Vec<&str> = data.claims.iter().map(|claim| claim.id.as_str()).collect();
    assert_eq!(ids, ["9", "12"], "in ascending id, as numbers");
    assert_eq!(data.claims[1].text, "Ferries should be free");
    assert_eq!(data.claims[1].perspectives, [3, 7], "both stances, once");
    let texts: Vec<&str> = data.texts(&data.claims[1]).collect();
    assert_eq!(
        texts,
        ["Ferries should be free", "Boats cost money", "Trips rise"]
    );
}

#[test]
fn a_file_of_another_layout_is_refused() {
    let pool = pool_file(&[(1, "Trips rise")]);
    let good = claims_file(&[(1, "Ferries should be free", &[1])]);
    perspectrum::parse(&good, &pool).unwrap();
    for (what, claims, pool) in [
        ("not JSON", b"secret text".to_vec(), pool.clone()),
        ("another shape", good.clone(), b"[{\"id\":1}]".to_vec()),
        (
            "an unknown perspective",
            claims_file(&[(1, "Ferries", &[2])]),
            pool.clone(),
        ),
        (
            "no perspective",
            claims_file(&[(1, "Ferries", &[])]),
            pool.clone(),
        ),
        (
            "an empty claim",
            claims_file(&[(1, " ", &[1])]),
            pool.clone(),
        ),
        (
            "a repeated claim",
            claims_file(&[(1, "Ferries", &[1]), (1, "Kites", &[1])]),
            pool.clone(),
        ),
        (
            "a repeated perspective",
            good.clone(),
            pool_file(&[(1, "Trips rise"), (1, "Trips fall")]),
        ),
        (
            "an empty perspective",
            good.clone(),
            pool_file(&[(1, "\t")]),
        ),
    ] {
        let error = perspectrum::parse(&claims, &pool).unwrap_err();
        assert_eq!(error.code, "DATASET_INVALID", "{what}");
        assert!(!error.message.contains("secret"), "{what}: {error}");
    }
}

/// Four claims joined in three ways: a perspective in common, the same perspective text under two
/// ids, and a claim whose text is another's perspective.
fn joined() -> Perspectrum {
    dataset(
        &[
            (100, "Ferries should be free", &[1, 2]),
            (20, "Boats need funding", &[2, 3]),
            (9, "Harbours need care", &[4]),
            (30, "Quays matter", &[5]),
            (40, "Kites are art", &[6]),
        ],
        &[
            (1, "Trips rise"),
            (2, "Boats cost money"),
            (3, "Crews deserve pay"),
            (4, "crews deserve pay!"),
            (5, "Harbours need care."),
            (6, "Colour lifts a beach"),
        ],
    )
}

#[test]
fn claims_that_share_a_text_share_a_group() {
    let groups = joined().groups();
    for id in ["100", "20", "9", "30"] {
        assert_eq!(groups[id], "9", "claim {id}");
    }
    assert_eq!(groups["40"], "40");
}

#[test]
fn a_cut_keeps_groups_whole_and_a_shared_text_is_a_leak() {
    let spec = SplitSpec {
        dev: 1,
        ..PERSPECTRUM_V1
    };
    let loaded = Loaded {
        files: Vec::new(),
        digest: "0".repeat(64),
        units: Units::Perspectrum(joined()),
    };
    let mut cut = loaded.cut(&spec).unwrap();
    assert_eq!(cut.dev, ["40"], "the group of four does not fit");
    assert_eq!(cut.held_out.len(), 4);
    loaded.check_no_leak(&cut).unwrap();

    // Claim 30 moved apart: its perspective is claim 9's own text.
    cut.held_out.retain(|id| id != "30");
    cut.dev.push("30".into());
    assert_eq!(loaded.check_no_leak(&cut).unwrap_err().code, "SPLIT_LEAK");
}

#[test]
fn the_dataset_runs_on_its_own_split() {
    assert_eq!(split::current("perspectrum").unwrap(), &PERSPECTRUM_V1);
    let data = joined();
    let side: Vec<&str> = data
        .side(&HashSet::from(["40", "9"]))
        .iter()
        .map(|claim| claim.id.as_str())
        .collect();
    assert_eq!(side, ["9", "40"]);
}

#[test]
fn a_question_is_the_claim_and_a_hit_is_the_first_labelled_idea() {
    assert_eq!(
        ask_input("Ferries should be free"),
        json!({ "question": "Ferries should be free", "limit": 10 })
    );
    let data = json!({ "found": 3, "ideas": [{ "id": "a" }, { "id": "b" }, { "id": "c" }] });
    let ids = answered(&data).unwrap();
    assert_eq!(first_labelled(&ids, &BTreeSet::from(["c", "b"])), Some(2));
    assert_eq!(first_labelled(&ids, &BTreeSet::from(["z"])), None);
    assert_eq!(answered(&json!({ "ideas": [] })), Some(Vec::new()));
    assert_eq!(answered(&json!({ "ideas": [{ "statement": "x" }] })), None);
    assert_eq!(answered(&json!({})), None);

    let own = dataset(
        &[(1, "Kites are art", &[1]), (2, "Quays matter", &[1])],
        &[(1, "kites are art.")],
    );
    assert!(held_as_itself(&own, &own.claims[0]));
    assert!(!held_as_itself(&own, &own.claims[1]));

    // The same text, over the pack's limit: it is never captured, so it is not held.
    let long = "kite ".repeat(130);
    let unheld = dataset(&[(1, &long, &[1, 2])], &[(1, &long), (2, "Colour")]);
    assert!(!held_as_itself(&unheld, &unheld.claims[0]));
}

fn tally(side: Side, show_failures: bool) -> AskTally<'static> {
    let row = |id: &str, labelled, held_as_itself, rank| ClaimRow {
        id: id.into(),
        labelled,
        held_as_itself,
        rank,
    };
    AskTally {
        dataset: "perspectrum",
        side,
        stamp: Stamp {
            commit: None,
            dirty: Some(false),
            binary_sha256: "b".repeat(64),
            dataset_sha256: "d".repeat(64),
            split_version: 1,
            started_at: "2001-02-03T04:05:06Z".into(),
            finished_at: "2001-02-03T05:05:06Z".into(),
            show_failures,
            after_failures_read: show_failures,
        },
        on_side: 7,
        not_run: 2,
        outcome: AskOutcome {
            rows: vec![
                row("claim-a", 2, true, Some(1)),
                row("claim-b", 9, false, Some(4)),
                row("claim-c", 5, false, Some(10)),
                row("claim-d", 3, false, None),
                row("claim-e", 0, false, None),
            ],
            haystack: 18,
            sightings: 1,
            unfit: 1,
            counts: AskCounts::default(),
        },
    }
}

#[test]
fn the_report_counts_over_the_scored_claims() {
    let report = report(&tally(Side::Dev, false));
    assert_eq!(report["command"], "ideas-ask");
    assert_eq!(report["lane"], "words");
    assert_eq!(
        report["claims"],
        json!({ "onSide": 7, "notRun": 2, "scored": 4, "noneCaptured": 1, "heldAsItself": 1 })
    );
    assert_eq!(
        report["labelledPerspectives"],
        json!({ "least": 2, "median": 4.0, "most": 9 })
    );
    let recall = &report["recall"];
    assert_eq!(recall["at1"], json!({ "hits": 1, "n": 4, "rate": 0.25 }));
    assert_eq!(recall["at5"]["hits"], 2);
    assert_eq!(recall["at10"]["hits"], 3);
    assert_eq!(report["notFound"], 1);
    assert_eq!(report["perClaim"].as_array().unwrap().len(), 5);
}

#[test]
fn held_out_rows_are_reported_only_with_show_failures() {
    let quiet = report(&tally(Side::HeldOut, false)).to_string();
    assert!(!quiet.contains("claim-"), "{quiet}");
    let shown = report(&tally(Side::HeldOut, true));
    assert!(shown["perClaim"].is_array());
    assert!(
        !summary(&shown, Path::new("/invented"))
            .to_string()
            .contains("claim-")
    );
}
