//! Labelled pairs to a probes file, on invented pairs only.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{Value, json};
use umbel_bench::probes::{
    LabelledPair, ProbeCounts, Target, probes_file, read_phase0_pairs, read_record_map,
    write_phase0,
};

fn pair(probe: &str, text: &str, candidate: &str, same: bool) -> LabelledPair {
    LabelledPair {
        probe: probe.to_owned(),
        text: text.to_owned(),
        candidate: candidate.to_owned(),
        same,
    }
}

fn target() -> Target {
    Target {
        space: "garden".to_owned(),
        plugin: "ideas".to_owned(),
        kind: "wording".to_owned(),
    }
}

fn map(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
    entries
        .iter()
        .map(|(own, record)| ((*own).to_owned(), (*record).to_owned()))
        .collect()
}

const ROSES: &str = "Cut the roses back before spring growth starts.";
const BEDS: &str = "Raised beds warm earlier in spring.";

#[test]
fn pairs_become_one_probe_each_in_first_seen_order() {
    let pairs = [
        pair("i-9", ROSES, "i-3", true),
        pair("i-9", ROSES, "i-2", false),
        pair("i-1", BEDS, "i-4", false),
        pair("i-9", ROSES, "i-1", true),
        pair("i-9", ROSES, "i-3", true),
    ];
    let records = map(&[
        ("i-9", "idea-9.1"),
        ("i-3", "idea-3.1"),
        ("i-1", "idea-1.1"),
        ("i-2", "idea-2.1"),
    ]);
    let converted = probes_file(&pairs, &records, &target()).unwrap();
    assert_eq!(
        converted.file,
        json!({
            "version": 1, "space": "garden", "plugin": "ideas", "kind": "wording",
            "probes": [
                { "id": "i-9", "text": ROSES, "duplicates": ["idea-1.1", "idea-3.1"],
                  "self": "idea-9.1", "reader": null },
                { "id": "i-1", "text": BEDS, "duplicates": [], "self": "idea-1.1", "reader": null },
            ],
        })
    );
    assert_eq!(
        converted.counts,
        ProbeCounts {
            pairs: 5,
            probes: 2,
            with_duplicate: 1,
            with_self: 2,
            ..ProbeCounts::default()
        }
    );
}

#[test]
fn a_duplicate_that_cannot_be_found_is_dropped_and_counted() {
    // `i-5` was never stored; `i-6` was captured as a sighting of the probe's own idea, so it maps
    // to the probe's own record, which the eval excludes.
    let pairs = [
        pair("i-9", ROSES, "i-5", true),
        pair("i-9", ROSES, "i-6", true),
        pair("i-8", BEDS, "i-3", true),
    ];
    let records = map(&[
        ("i-9", "idea-9.1"),
        ("i-6", "idea-9.1"),
        ("i-3", "idea-3.1"),
    ]);
    let converted = probes_file(&pairs, &records, &target()).unwrap();
    let probes = converted.file["probes"].as_array().unwrap();
    assert_eq!(probes[0]["duplicates"], json!([]));
    assert_eq!(probes[1]["duplicates"], json!(["idea-3.1"]));
    assert_eq!(
        probes[1]["self"],
        Value::Null,
        "an unstored probe has no self"
    );
    assert_eq!(
        converted.counts,
        ProbeCounts {
            pairs: 3,
            probes: 2,
            with_duplicate: 1,
            with_self: 1,
            duplicates_unmapped: 1,
            duplicates_self: 1,
            probes_lost_duplicates: 1,
        }
    );
}

fn probes_schema() -> Value {
    serde_json::from_str(
        &std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../schemas/record-probes.v1.json"),
        )
        .unwrap(),
    )
    .unwrap()
}

#[test]
fn every_file_it_writes_is_valid_against_the_schema() {
    let validator = jsonschema::validator_for(&probes_schema()).unwrap();
    let longest_id = "i".repeat(128);
    let longest_record = format!("idea-{}", "r".repeat(507));
    // 64 duplicates, the most a probe holds; the longest ids; an unstored probe; a probe with none.
    let mut pairs: Vec<LabelledPair> = (0..64)
        .map(|n| pair(&longest_id, &"x".repeat(16_384), &format!("c-{n}"), true))
        .collect();
    pairs.push(pair("i-1", BEDS, "c-0", false));
    pairs.push(pair(
        "i-2",
        "\u{9f}A text may hold a control character.",
        "c-1",
        true,
    ));
    let mut records: BTreeMap<String, String> = (0..64)
        .map(|n| (format!("c-{n}"), format!("idea-{n}.1")))
        .collect();
    records.insert(longest_id.clone(), longest_record);
    let converted = probes_file(&pairs, &records, &target()).unwrap();
    assert_eq!(converted.counts.with_duplicate, 2);
    assert!(
        validator.is_valid(&converted.file),
        "{:?}",
        validator
            .iter_errors(&converted.file)
            .map(|e| e.to_string())
            .collect::<Vec<_>>()
    );
}

#[test]
fn a_probe_or_record_id_past_the_schema_is_refused() {
    let many: Vec<LabelledPair> = (0..65)
        .map(|n| pair("i-9", ROSES, &format!("c-{n}"), true))
        .collect();
    let records: BTreeMap<String, String> = (0..65)
        .map(|n| (format!("c-{n}"), format!("idea-{n}.1")))
        .collect();
    let error = probes_file(&many, &records, &target()).unwrap_err();
    assert!(error.message.contains("at most 64"), "{}", error.message);
    // `store-records-eval` counts a text and a record id in bytes: 8 193 two-byte letters are
    // 16 386 bytes, and 257 are 514.
    let error = probes_file(
        &[pair("i-9", &"é".repeat(8_193), "i-3", true)],
        &BTreeMap::new(),
        &target(),
    )
    .unwrap_err();
    assert!(error.message.contains("16384 bytes"), "{}", error.message);
    for record in [
        "r".repeat(513),
        "é".repeat(257),
        "idea-1\u{85}.1".to_owned(),
        String::new(),
    ] {
        for (own, candidate) in [("i-9", "i-3"), ("i-3", "i-9")] {
            let error = probes_file(
                &[pair(own, ROSES, candidate, true)],
                &map(&[("i-9", "idea-9.1"), ("i-3", record.as_str())]),
                &target(),
            )
            .unwrap_err();
            assert_eq!(error.code, "PAIRS_INVALID");
            assert!(error.message.contains("record id"), "{}", error.message);
        }
    }
}

#[test]
fn the_file_uses_only_the_schema_members() {
    let schema = probes_schema();
    let converted = probes_file(
        &[pair("i-9", ROSES, "i-3", true)],
        &map(&[("i-3", "idea-3.1")]),
        &target(),
    )
    .unwrap();
    let keys = |value: &Value| -> Vec<String> {
        let mut keys: Vec<String> = value.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        keys
    };
    assert_eq!(keys(&converted.file), keys(&schema["properties"]));
    assert_eq!(
        keys(&converted.file["probes"][0]),
        keys(&schema["properties"]["probes"]["items"]["properties"])
    );
}

#[test]
fn refusals_name_no_text_and_no_id() {
    let cases: Vec<(Vec<LabelledPair>, &str)> = vec![
        (vec![], "no labelled pair"),
        (
            vec![
                pair("i-9", ROSES, "i-3", true),
                pair("i-9", BEDS, "i-4", false),
            ],
            "different texts",
        ),
        (vec![pair("i\n9", ROSES, "i-3", true)], "control character"),
        (
            vec![pair(&"i".repeat(129), ROSES, "i-3", true)],
            "longer than 128",
        ),
        (vec![pair("i-9", "", "i-3", true)], "text is empty"),
    ];
    for (pairs, expected) in cases {
        let error = probes_file(&pairs, &map(&[("i-3", "idea-3.1")]), &target()).unwrap_err();
        assert_eq!(error.code, "PAIRS_INVALID");
        assert!(error.message.contains(expected), "{}", error.message);
        for secret in [ROSES, BEDS, "i-9", "i-3", "idea-3.1"] {
            assert!(!error.message.contains(secret), "{}", error.message);
        }
    }
    let mut bad_space = target();
    bad_space.space = "Garden".to_owned();
    let error = probes_file(
        &[pair("i-9", ROSES, "i-3", true)],
        &BTreeMap::new(),
        &bad_space,
    )
    .unwrap_err();
    assert!(error.message.contains("space"), "{}", error.message);
    let too_many: Vec<LabelledPair> = (0..5001)
        .map(|n| pair(&format!("i-{n}"), ROSES, "i-x", false))
        .collect();
    let error = probes_file(&too_many, &BTreeMap::new(), &target()).unwrap_err();
    assert!(error.message.contains("at most 5000"), "{}", error.message);
}

#[test]
fn phase_0_pairs_are_read_by_stratum_and_unlabelled_ones_skipped() {
    let lines = [
        json!({ "pair": "i-9:i-3", "stratum": "cross-source", "a": ROSES, "b": "x", "label": "same" }),
        json!({ "pair": "i-9:i-2", "stratum": "cross-source", "a": ROSES, "b": "x", "label": "distinct" }),
        json!({ "pair": "i-7:i-1", "stratum": "cross-extractor", "a": BEDS, "b": "x", "label": "same" }),
        json!({ "pair": "i-9:i-4", "stratum": "cross-source", "a": ROSES, "b": "x", "label": null }),
    ];
    let text: String = lines.iter().map(|line| format!("{line}\n\n")).collect();
    let (all, unlabelled) = read_phase0_pairs(&text, None).unwrap();
    assert_eq!(all.len(), 3);
    assert_eq!(unlabelled, 1);
    assert_eq!(all[2], pair("i-7", BEDS, "i-1", true));
    let (cross, _) = read_phase0_pairs(&text, Some("cross-source")).unwrap();
    assert_eq!(
        cross,
        vec![
            pair("i-9", ROSES, "i-3", true),
            pair("i-9", ROSES, "i-2", false)
        ]
    );
}

#[test]
fn a_malformed_phase_0_line_is_refused_by_its_number() {
    for (line, expected) in [
        (
            "not json".to_owned(),
            "line 2 of the pairs file is not one JSON object",
        ),
        (
            json!({ "pair": "i-9:i-3", "a": ROSES, "label": "maybe" }).to_string(),
            "line 2 of the pairs file has a `label`",
        ),
        (
            json!({ "pair": "i-9", "a": ROSES, "label": "same" }).to_string(),
            "line 2 of the pairs file has a `pair`",
        ),
        (
            json!({ "pair": "i-9:i-3", "label": "same" }).to_string(),
            "line 2 of the pairs file has no `a`",
        ),
        (
            "123".to_owned(),
            "line 2 of the pairs file is not one JSON object",
        ),
        (
            "[]".to_owned(),
            "line 2 of the pairs file is not one JSON object",
        ),
        (
            "null".to_owned(),
            "line 2 of the pairs file is not one JSON object",
        ),
        (
            json!({ "label": null }).to_string(),
            "line 2 of the pairs file has no `pair`",
        ),
    ] {
        let first = json!({ "pair": "i-1:i-2", "a": BEDS, "label": "related" });
        let error = read_phase0_pairs(&format!("{first}\n{line}\n"), None).unwrap_err();
        assert_eq!(error.code, "PAIRS_INVALID");
        assert!(error.message.starts_with(expected), "{}", error.message);
        assert!(!error.message.contains(ROSES), "{}", error.message);
    }
    assert_eq!(
        read_record_map("[1]").unwrap_err().code,
        "PAIRS_INVALID",
        "a record map is one object"
    );
}

#[test]
fn write_phase0_writes_outside_a_checkout_only() {
    let dir = tempfile::tempdir().unwrap();
    let pairs = dir.path().join("pairs.jsonl");
    let records = dir.path().join("records.json");
    let out = dir.path().join("probes.json");
    std::fs::write(
        &pairs,
        format!(
            "{}\n",
            json!({ "pair": "i-9:i-3", "stratum": "cross-source", "a": ROSES, "label": "same" })
        ),
    )
    .unwrap();
    std::fs::write(
        &records,
        json!({ "i-9": "idea-9.1", "i-3": "idea-3.1" }).to_string(),
    )
    .unwrap();
    let printed = write_phase0(&pairs, &records, &out, &target(), None).unwrap();
    assert_eq!(printed["counts"]["withDuplicate"], 1);
    assert_eq!(printed["unlabelled"], 0);
    let printed_text = printed.to_string();
    for secret in [ROSES, "i-9", "idea-3.1"] {
        assert!(!printed_text.contains(secret), "{printed_text}");
    }
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
    assert_eq!(written["probes"][0]["self"], "idea-9.1");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&out).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[cfg(unix)]
    {
        let link = dir.path().join("link.json");
        std::os::unix::fs::symlink(&out, &link).unwrap();
        let error = write_phase0(&pairs, &records, &link, &target(), None).unwrap_err();
        assert_eq!(error.code, "PROBES_UNWRITABLE");
    }

    // A directory that is itself a checkout's root.
    let root = dir.path().join("checkout");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    let error =
        write_phase0(&pairs, &records, &root.join("probes.json"), &target(), None).unwrap_err();
    assert_eq!(error.code, "PRIVATE_INSIDE_CHECKOUT");
    assert!(!root.join("probes.json").exists());

    // This crate's own directory lies inside the repository's checkout.
    let inside = Path::new(env!("CARGO_MANIFEST_DIR"));
    let error = write_phase0(
        &pairs,
        &records,
        &inside.join("probes.json"),
        &target(),
        None,
    )
    .unwrap_err();
    assert_eq!(error.code, "PRIVATE_INSIDE_CHECKOUT");
    assert!(!inside.join("probes.json").exists());
    let error =
        write_phase0(&inside.join("Cargo.toml"), &records, &out, &target(), None).unwrap_err();
    assert_eq!(error.code, "PRIVATE_INSIDE_CHECKOUT");
}

#[test]
fn the_command_writes_the_file_and_prints_counts_only() {
    let dir = tempfile::tempdir().unwrap();
    let pairs = dir.path().join("pairs.jsonl");
    let records = dir.path().join("records.json");
    let out = dir.path().join("probes.json");
    let lines = [
        json!({ "pair": "i-9:i-3", "stratum": "cross-source", "a": ROSES, "label": "same" }),
        json!({ "pair": "i-1:i-4", "stratum": "cross-extractor", "a": BEDS, "label": "same" }),
    ];
    std::fs::write(&pairs, lines.map(|line| format!("{line}\n")).concat()).unwrap();
    std::fs::write(
        &records,
        json!({ "i-9": "idea-9.1", "i-3": "idea-3.1" }).to_string(),
    )
    .unwrap();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_umbel-bench"))
        .arg("probes-write")
        .arg("--pairs")
        .arg(&pairs)
        .arg("--records")
        .arg(&records)
        .arg("--out")
        .arg(&out)
        .args(["--space", "garden", "--stratum", "cross-source"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8(output.stdout).unwrap();
    let printed: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(printed["success"], true);
    assert_eq!(printed["data"]["counts"]["probes"], 1);
    assert_eq!(printed["data"]["counts"]["withDuplicate"], 1);
    for secret in [ROSES, BEDS, "i-9", "idea-3.1"] {
        assert!(!stdout.contains(secret), "{stdout}");
    }
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
    assert_eq!(
        (&written["space"], &written["plugin"], &written["kind"]),
        (&json!("garden"), &json!("ideas"), &json!("wording"))
    );
}
