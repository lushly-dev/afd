//! Scoring and the report, on invented outcomes: hits at 1, 5 and 10 as counts over n with
//! rates, the host's counts, and a report that holds no dataset text.

use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

use serde_json::json;
use umbel_bench::driver::QuestionOutcome;
use umbel_bench::longmemeval::parse;
use umbel_bench::run::{self, Row, Side, Stamp, Tally, plan};
use umbel_bench::score::{HostCounts, Recall, first_evidence_rank, has_warning};

fn ids(list: &[&str]) -> Vec<String> {
    list.iter().map(|id| (*id).to_owned()).collect()
}

#[test]
fn the_first_evidence_session_gives_the_rank() {
    let returned = ids(&["s1", "s2", "s3"]);
    assert_eq!(first_evidence_rank(&returned, &ids(&["s3", "s2"])), Some(2));
    assert_eq!(first_evidence_rank(&returned, &ids(&["s1"])), Some(1));
    assert_eq!(first_evidence_rank(&returned, &ids(&["s9"])), None);
    assert_eq!(first_evidence_rank(&[], &ids(&["s1"])), None);
}

#[test]
fn recall_counts_hits_at_one_five_and_ten_over_n() {
    let mut recall = Recall::default();
    for rank in [Some(1), Some(3), Some(5), Some(6), Some(10), Some(11), None] {
        recall.add(rank);
    }
    let rates = recall.rates();
    assert_eq!(recall.n(), 7);
    assert_eq!(
        json!(rates),
        json!({
            "at1": { "hits": 1, "n": 7, "rate": 0.1429 },
            "at5": { "hits": 3, "n": 7, "rate": 0.4286 },
            "at10": { "hits": 5, "n": 7, "rate": 0.7143 },
        })
    );
    assert_eq!(
        json!(Recall::default().rates()["at1"]),
        json!({ "hits": 0, "n": 0, "rate": null })
    );
}

#[test]
fn receipts_add_up_flagged_redactions_and_refused() {
    let mut counts = HostCounts::default();
    counts.add_receipt(&json!({
        "created": 2, "observed": 1, "replayed": 0, "refused": 0, "flagged": 1,
        "redactions": [{ "kind": "credential-assignment", "count": 2 }],
        "records": ["m1", "m2", "m3"],
    }));
    counts.add_receipt(&json!({
        "created": 0, "refused": 3, "flagged": 0,
        "redactions": [{ "kind": "credential-assignment", "count": 1 }, { "kind": "jwt", "count": 1 }],
    }));
    assert_eq!(counts.capture_calls, 2);
    assert_eq!((counts.created, counts.observed), (2, 1));
    assert_eq!((counts.flagged, counts.refused), (1, 3));
    assert_eq!(counts.redactions["credential-assignment"], 3);
    assert_eq!(counts.redactions["jwt"], 1);

    let mut total = HostCounts::default();
    total.merge(&counts);
    total.merge(&counts);
    assert_eq!(total.redactions["jwt"], 2);
    assert_eq!(total.refused, 6);
}

#[test]
fn a_limited_recall_is_seen_by_its_warning() {
    let limited = json!({ "success": true, "warnings": [{ "code": "UNVERIFIED_CONTENT" }, { "code": "RESULTS_LIMITED" }] });
    assert!(has_warning(&limited, "RESULTS_LIMITED"));
    assert!(!has_warning(&json!({ "success": true }), "RESULTS_LIMITED"));
}

fn stamp(show_failures: bool) -> Stamp {
    Stamp {
        commit: Some("0123456789abcdef0123456789abcdef01234567".to_owned()),
        dirty: Some(false),
        binary_sha256: "b".repeat(64),
        dataset_sha256: "d".repeat(64),
        split_version: 1,
        started_at: "2001-02-03T04:05:06Z".to_owned(),
        finished_at: "2001-02-03T05:05:06Z".to_owned(),
        show_failures,
        after_failures_read: show_failures,
    }
}

fn tally(side: Side, show_failures: bool) -> (Tally<'static>, Vec<String>) {
    let file = json!([
        crate::question("q-one", "multi-session", 3),
        crate::question("q-two", "temporal-reasoning", 2),
    ]);
    let questions = parse(&serde_json::to_vec(&file).unwrap()).unwrap();
    let mut texts = Vec::new();
    for question in &questions {
        texts.push(question.question.clone());
        texts.push(question.answer.clone());
        for session in &question.haystack_sessions {
            texts.extend(session.iter().map(|turn| turn.content.clone()));
        }
    }
    let outcomes = [
        QuestionOutcome {
            rank: Some(1),
            sessions_returned: 3,
            counts: HostCounts::default(),
        },
        QuestionOutcome {
            rank: None,
            sessions_returned: 2,
            counts: HostCounts::default(),
        },
    ];
    let rows: Vec<Row> = questions
        .iter()
        .zip(&outcomes)
        .map(|(question, outcome)| Row::of(question, outcome))
        .collect();
    let tally = Tally {
        dataset: "longmemeval-s",
        side,
        stamp: stamp(show_failures),
        on_side: 3,
        abstentions: 1,
        not_run: 0,
        rows,
        counts: HostCounts::default(),
    };
    (tally, texts)
}

#[test]
fn a_dev_report_holds_counts_rates_ids_and_ranks_and_no_dataset_text() {
    let (tally, texts) = tally(Side::Dev, false);
    let report = run::report(&tally);
    assert_eq!(report["split"], "dev");
    assert_eq!(report["command"], "memory-recall");
    assert_eq!(report["questions"]["scored"], 2);
    assert_eq!(report["questions"]["abstentionsCounted"], 1);
    assert_eq!(
        report["recall"]["at1"],
        json!({ "hits": 1, "n": 2, "rate": 0.5 })
    );
    assert_eq!(report["byType"]["multi-session"]["at1"]["hits"], 1);
    assert_eq!(report["perQuestion"][0]["id"], "q-one");
    assert_eq!(report["perQuestion"][1]["rank"], json!(null));
    let text = report.to_string();
    for dataset_text in &texts {
        assert!(
            !text.contains(dataset_text.as_str()),
            "the report holds `{dataset_text}`"
        );
    }
}

#[test]
fn a_held_out_report_lists_no_question_without_show_failures() {
    let (quiet, _) = tally(Side::HeldOut, false);
    let report = run::report(&quiet);
    assert!(report.get("perQuestion").is_none());
    assert_eq!(report["recall"]["at1"]["hits"], 1, "the aggregate is there");
    assert!(!report.to_string().contains("q-one"));

    let (shown, _) = tally(Side::HeldOut, true);
    let report = run::report(&shown);
    assert_eq!(report["perQuestion"][0]["id"], "q-one");
    assert_eq!(report["stamp"]["showFailures"], true);
    assert_eq!(report["stamp"]["afterFailuresRead"], true);

    let summary = run::summary(&report, Path::new("/invented/report.json"));
    assert!(
        summary.get("perQuestion").is_none(),
        "stdout never lists questions"
    );
    assert_eq!(summary["report"], "/invented/report.json");
}

#[test]
fn the_report_is_written_under_the_cache_directory() {
    let dir = tempfile::tempdir().unwrap();
    let (tally, _) = tally(Side::Dev, false);
    let report = run::report(&tally);
    let path = run::write_report(dir.path(), Side::Dev, &report).unwrap();
    assert_eq!(path, dir.path().join("reports/dev-20010203T040506Z.json"));
    let read: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(read, report);

    // Two models' runs that start in one second are two files.
    let mut with_model = report;
    with_model["model"] = serde_json::json!({ "id": "potion-base-8m" });
    assert_eq!(
        run::write_report(dir.path(), Side::Dev, &with_model).unwrap(),
        dir.path()
            .join("reports/dev-20010203T040506Z-potion-base-8m.json")
    );
}

#[test]
fn times_are_rfc_3339_in_utc() {
    assert_eq!(run::rfc3339(UNIX_EPOCH), "1970-01-01T00:00:00Z");
    let leap_day = UNIX_EPOCH + Duration::from_secs(951_782_400 + 3_661);
    assert_eq!(run::rfc3339(leap_day), "2000-02-29T01:01:01Z");
    let later = UNIX_EPOCH + Duration::from_secs(1_796_256_000);
    assert_eq!(run::rfc3339(later), "2026-12-03T00:00:00Z");
}

#[test]
fn a_plan_counts_abstentions_and_never_runs_them() {
    let file = json!([
        crate::question("q1", "multi-session", 1),
        crate::question("q1_abs", "multi-session", 1),
        crate::question("q2", "temporal-reasoning", 1),
        crate::question("q3", "temporal-reasoning", 1),
    ]);
    let questions = parse(&serde_json::to_vec(&file).unwrap()).unwrap();
    let side: Vec<&umbel_bench::longmemeval::Question> = questions.iter().collect();

    let all = plan(&side, None);
    assert_eq!((all.on_side, all.abstentions, all.not_run), (4, 1, 0));
    let ids: Vec<&str> = all.scored.iter().map(|q| q.question_id.as_str()).collect();
    assert_eq!(ids, ["q1", "q2", "q3"]);

    let two = plan(&side, Some(2));
    let ids: Vec<&str> = two.scored.iter().map(|q| q.question_id.as_str()).collect();
    assert_eq!(ids, ["q1", "q2"]);
    assert_eq!((two.abstentions, two.not_run), (1, 1));
    assert_eq!(plan(&side, Some(99)).scored.len(), 3);
}
