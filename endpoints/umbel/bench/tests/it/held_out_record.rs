//! `held-out-runs.jsonl`: committed and append-only. Each committed line's SHA-256 is held below,
//! in order, so an earlier line cannot change without a change to this list, which a reviewer
//! sees. A held-out run appends a line and prints its SHA-256: add it to [`RECORDED`] in the
//! commit that adds the line.

use sha2::{Digest, Sha256};
use umbel_bench::heldout::{self, HeldOutRun, RUN_FORMAT};

/// The SHA-256 of each line of `held-out-runs.jsonl`, its newline left out, in order. Append only.
const RECORDED: &[&str] = &[
    // memory-recall on longmemeval-s v1, at 8446911c5 (slice 4 of #3697).
    "a397bac25b911a89f65689be535c1ba7eaa8ef1f76e70cc2c2a102f3b61a5198",
    // ideas-match on paws-wiki v1, at 2976346a3 (slice 4 of #3697).
    "25e209f11811d2633bdfa26872222dc3aa717aa639517c911b97ecc3e04e8c8a",
    // ideas-match on tapaco-en v2, from `main` at 76d67b52d (#3697's held-out follow-up).
    "e229104a97ff12e2b690ced4dcf234ceb6cc0c1dc59724300a404ba9704d90f1",
    // ideas-match on paws-wiki v1, from `main` at 76d67b52d; supersedes the 2976346a3 line.
    "5caaaf9b3e851d0375add18514756d89903e937dad0a57d945f670d4a10c403d",
    // ideas-match on tapaco-en v2 with potion-base-32m, from `main` at d920709d7 (#4038).
    "29f5d4dac02f52997dae29dd4c0b14845de3597c85ab107a89a8e1187958c462",
    // ideas-ask on perspectrum v1, from `main` at 03741674c (#4039).
    "3e24333089f1bc7e5d999ea22bb05b92646d607817f1b9ce021932dd6f6d33c3",
];

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Checks `text` against `recorded`: every line in place and unchanged, and none unrecorded.
fn check_append_only(text: &str, recorded: &[&str]) -> Result<(), String> {
    heldout::parse(text).map_err(|error| error.to_string())?;
    let lines: Vec<&str> = text.lines().collect();
    for (index, line) in lines.iter().enumerate() {
        let digest = sha256_hex(line.as_bytes());
        match recorded.get(index) {
            Some(expected) if *expected == digest => {}
            Some(expected) => {
                return Err(format!(
                    "line {} changed: its SHA-256 is {digest}, recorded {expected}",
                    index + 1
                ));
            }
            None => {
                return Err(format!(
                    "line {} is not recorded: add \"{digest}\" to RECORDED",
                    index + 1
                ));
            }
        }
    }
    if lines.len() < recorded.len() {
        return Err(format!(
            "{} recorded lines are gone",
            recorded.len() - lines.len()
        ));
    }
    Ok(())
}

#[test]
fn earlier_held_out_lines_never_change() {
    let text = std::fs::read_to_string(heldout::runs_path()).unwrap();
    check_append_only(&text, RECORDED).unwrap();
}

fn run(commit: &str, show_failures: bool) -> HeldOutRun {
    HeldOutRun {
        format: RUN_FORMAT.to_owned(),
        dataset: "longmemeval-s".to_owned(),
        split_version: 1,
        command: "memory-recall".to_owned(),
        commit: commit.to_owned(),
        binary_sha256: "b".repeat(64),
        dataset_sha256: "d".repeat(64),
        model: None,
        show_failures,
        started_at: "2001-02-03T04:05:06Z".to_owned(),
    }
}

#[test]
fn a_run_with_a_model_names_it_and_one_without_leaves_it_out() {
    let words = run(&"1".repeat(40), false);
    let fused = HeldOutRun {
        model: Some("potion-base-8m".to_owned()),
        ..words.clone()
    };
    let (words_line, fused_line) = (
        heldout::line(&words).unwrap(),
        heldout::line(&fused).unwrap(),
    );
    assert!(!words_line.contains("model"));
    assert!(fused_line.contains(r#""model":"potion-base-8m""#));
    assert_eq!(
        heldout::parse(&format!("{words_line}{fused_line}")).unwrap(),
        [words, fused]
    );
}

#[test]
fn the_check_catches_a_changed_removed_or_unrecorded_line() {
    let first = heldout::line(&run(&"1".repeat(40), false)).unwrap();
    let second = heldout::line(&run(&"2".repeat(40), true)).unwrap();
    let text = format!("{first}{second}");
    let digests: Vec<String> = text.lines().map(|l| sha256_hex(l.as_bytes())).collect();
    let recorded: Vec<&str> = digests.iter().map(String::as_str).collect();
    check_append_only(&text, &recorded).unwrap();

    let changed = text.replacen(&"1".repeat(40), &"3".repeat(40), 1);
    assert!(
        check_append_only(&changed, &recorded)
            .unwrap_err()
            .contains("line 1 changed")
    );
    assert!(
        check_append_only(&second, &recorded)
            .unwrap_err()
            .contains("changed")
    );
    assert!(
        check_append_only(&first, &recorded)
            .unwrap_err()
            .contains("gone")
    );
    let appended = format!("{text}{first}");
    assert!(
        check_append_only(&appended, &recorded)
            .unwrap_err()
            .contains("not recorded")
    );
}

#[test]
fn a_line_is_one_run_with_no_figure_and_parses_back() {
    let line = heldout::line(&run(&"1".repeat(40), false)).unwrap();
    assert!(line.ends_with('\n') && line.matches('\n').count() == 1);
    // The digest the run prints is the one this test holds.
    assert_eq!(
        heldout::line_sha256(&line),
        sha256_hex(line.trim_end().as_bytes())
    );
    assert_eq!(
        heldout::parse(&line).unwrap(),
        vec![run(&"1".repeat(40), false)]
    );
    // The stamp's fields and nothing else: no figure.
    let keys: Vec<String> =
        serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&line)
            .unwrap()
            .keys()
            .cloned()
            .collect();
    assert_eq!(
        keys,
        [
            "binarySha256",
            "command",
            "commit",
            "dataset",
            "datasetSha256",
            "format",
            "showFailures",
            "splitVersion",
            "startedAt"
        ]
    );
    assert_eq!(
        heldout::parse(line.trim_end()).unwrap_err().code,
        "HELD_OUT_RECORD_INVALID"
    );
    let unknown = line.replace("\"format\"", "\"recall\":1,\"format\"");
    assert_eq!(
        heldout::parse(&unknown).unwrap_err().code,
        "HELD_OUT_RECORD_INVALID"
    );
}

#[test]
fn a_run_that_showed_failures_marks_every_later_run_on_its_split_version() {
    let runs = vec![run(&"1".repeat(40), false)];
    assert!(!heldout::failures_read(&runs, "longmemeval-s", 1));
    let mut shown = runs.clone();
    shown.push(run(&"2".repeat(40), true));
    assert!(heldout::failures_read(&shown, "longmemeval-s", 1));
    assert!(!heldout::failures_read(&shown, "longmemeval-s", 2));
    assert!(!heldout::failures_read(&shown, "another", 1));
}

#[test]
fn append_adds_one_line_and_keeps_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("held-out-runs.jsonl");
    let first = heldout::line(&run(&"1".repeat(40), false)).unwrap();
    std::fs::write(&path, &first).unwrap();
    heldout::append(&path, &run(&"2".repeat(40), true)).unwrap();
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.starts_with(&first));
    assert_eq!(heldout::parse(&text).unwrap().len(), 2);
    assert_eq!(
        heldout::append(&dir.path().join("absent.jsonl"), &run("x", false))
            .unwrap_err()
            .code,
        "HELD_OUT_RECORD_UNWRITABLE"
    );
}

#[test]
fn begin_appends_first_and_says_when_failures_were_read() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("held-out-runs.jsonl");
    let marker = dir.path().join("cache/held-out-failures-read.v1");
    std::fs::write(&path, "").unwrap();

    // A first, quiet run: nothing read before it.
    let quiet = run(&"1".repeat(40), false);
    let begun = heldout::begin("", &path, &marker, &quiet).unwrap();
    assert!(!begun.after_failures_read);
    let text = std::fs::read_to_string(&path).unwrap();
    assert_eq!(
        text,
        heldout::line(&quiet).unwrap(),
        "the line is appended at once"
    );
    assert_eq!(begun.line_sha256, sha256_hex(text.trim_end().as_bytes()));
    assert!(!marker.exists());

    // A run that shows failures is stamped, and leaves the marker.
    let shown = run(&"2".repeat(40), true);
    assert!(
        heldout::begin(&text, &path, &marker, &shown)
            .unwrap()
            .after_failures_read
    );
    assert!(marker.exists());

    // Every later run on the split version is stamped: by the committed line...
    let text = std::fs::read_to_string(&path).unwrap();
    let other = tempfile::tempdir().unwrap();
    let no_marker = other.path().join("absent");
    let later = run(&"3".repeat(40), false);
    assert!(
        heldout::begin(&text, &path, &no_marker, &later)
            .unwrap()
            .after_failures_read
    );
    // ...or by the marker alone, before the line is committed.
    assert!(
        heldout::begin("", &path, &marker, &later)
            .unwrap()
            .after_failures_read
    );
    // A committed file that does not parse stops the run before anything is appended.
    let before = std::fs::read_to_string(&path).unwrap();
    assert!(heldout::begin("not json\n", &path, &no_marker, &later).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
}

/// A split cut inside an earlier version holds a subset of that version's held-out units, so
/// failures read on the earlier version mark every run on the later one, by the committed line
/// or by the earlier version's marker, and failures read on another dataset do not.
#[test]
fn failures_read_on_the_version_a_split_was_cut_inside_mark_its_runs() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("held-out-runs.jsonl");
    std::fs::write(&path, "").unwrap();
    let v1_marker = dir.path().join("cache/held-out-failures-read.v1");
    let v2_marker = dir.path().join("cache/held-out-failures-read.v2");
    let earlier = [(1, v1_marker.clone())];

    // Version 1's held-out side was run with its failures shown.
    let shown = run(&"1".repeat(40), true);
    heldout::begin("", &path, &v1_marker, &shown).unwrap();
    let text = std::fs::read_to_string(&path).unwrap();

    let v2 = HeldOutRun {
        split_version: 2,
        ..run(&"2".repeat(40), false)
    };
    // By the committed line, with no marker left in the cache.
    std::fs::remove_file(&v1_marker).unwrap();
    assert!(
        heldout::begin_within(&text, &path, &v2_marker, &earlier, &v2)
            .unwrap()
            .after_failures_read
    );
    // By version 1's marker alone, before its line is committed.
    std::fs::write(&v1_marker, "").unwrap();
    assert!(
        heldout::begin_within("", &path, &v2_marker, &earlier, &v2)
            .unwrap()
            .after_failures_read
    );
    // Without the earlier version named, the same run is not marked: `begin` checks only its own.
    std::fs::remove_file(&v1_marker).unwrap();
    assert!(
        !heldout::begin(&text, &path, &v2_marker, &v2)
            .unwrap()
            .after_failures_read
    );
    // Failures shown on another dataset's version 1 do not mark it.
    let other = HeldOutRun {
        dataset: "paws-wiki".to_owned(),
        ..run(&"3".repeat(40), true)
    };
    let other_text = heldout::line(&other).unwrap();
    assert!(
        !heldout::begin_within(&other_text, &path, &v2_marker, &earlier, &v2)
            .unwrap()
            .after_failures_read
    );
}
