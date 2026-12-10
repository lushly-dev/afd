//! What a `fused` run adds: the probes file, made from dev pairs alone, the pinned models, the gate
//! dev keeps for held-out, and the lane a report names. Every pair here is invented.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::json;
use umbel_bench::dev_probes::{GATE_PROBES, dev_probes};
use umbel_bench::gate::{self, GateRecord, GateSource};
use umbel_bench::ideas_run::{IdeasCounts, lane_served};
use umbel_bench::models::ModelPins;
use umbel_bench::pairs::{Kind, Pair};
use umbel_bench::probes::{LabelledPair, MAX_PROBES, Target, probes_file};
use umbel_bench::run::{Side, Stamp};
use umbel_bench::split::{self, SplitFile};

const READER: &str = "human:local";

fn target() -> Target {
    Target {
        space: "main".into(),
        plugin: "ideas".into(),
        kind: "wording".into(),
    }
}

fn pair(id: &str, a: &str, b: &str, kind: Kind) -> Pair {
    Pair {
        id: id.into(),
        a: a.into(),
        b: b.into(),
        kind,
    }
}

fn split_of(dev: &[&str], held_out: &[&str]) -> SplitFile {
    let mut split = split::committed(split::current("tapaco-en").unwrap()).unwrap();
    split.dev = dev.iter().map(|id| (*id).to_owned()).collect();
    split.held_out = held_out.iter().map(|id| (*id).to_owned()).collect();
    split
}

#[test]
fn a_captured_paraphrase_becomes_a_probe_for_its_partners_first_wording() {
    let pairs = [
        pair(
            "1",
            "Prune roses late.",
            "Cut roses back late.",
            Kind::Paraphrase,
        ),
        pair("2", "Ann paid Bo.", "Bo paid Ann.", Kind::Distinct),
        pair("3", "Beds warm early.", "beds warm early", Kind::Paraphrase),
    ];
    let captured: Vec<(&Pair, &str)> = pairs.iter().zip(["idea-a", "idea-b", "idea-c"]).collect();
    let probes = dev_probes(
        &split_of(&["1", "2", "3"], &["4"]),
        &captured,
        &target(),
        READER,
    )
    .unwrap();
    assert_eq!(
        probes.file,
        json!({
            "version": 1, "space": "main", "plugin": "ideas", "kind": "wording",
            "probes": [{
                "id": "1", "text": "Cut roses back late.",
                "duplicates": ["idea-a.1"], "self": null, "reader": READER,
            }],
        }),
        "a distinct pair and a pair identical but for punctuation give none"
    );
    assert_eq!(probes.counts.with_duplicate, 1);
    assert!(probes_schema().is_valid(&probes.file), "with its reader");
}

/// The host's schema for a probes file.
fn probes_schema() -> jsonschema::Validator {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../schemas/record-probes.v1.json");
    let schema = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    jsonschema::validator_for(&schema).unwrap()
}

/// The converter takes the schema's limit, not the benchmark's own lower cap.
#[test]
fn the_converter_takes_as_many_probes_as_the_schema() {
    let pairs: Vec<LabelledPair> = (0..MAX_PROBES)
        .map(|n| LabelledPair {
            probe: n.to_string(),
            text: "Cut roses back late.".into(),
            candidate: "a".into(),
            same: true,
        })
        .collect();
    let records = BTreeMap::from([("a".to_owned(), "idea-a.1".to_owned())]);
    let mut file = probes_file(&pairs, &records, &target()).unwrap().file;
    let schema = probes_schema();
    assert!(schema.is_valid(&file));
    let probes = file["probes"].as_array_mut().unwrap();
    assert_eq!(probes.len(), MAX_PROBES);
    probes.push(probes[0].clone());
    assert!(!schema.is_valid(&file), "one more is past the schema");
}

#[test]
fn captured_pairs_without_a_paraphrase_are_refused_by_what_to_change() {
    let distinct = pair("1", "Ann paid Bo.", "Bo paid Ann.", Kind::Distinct);
    let error = dev_probes(
        &split_of(&["1"], &["2"]),
        &[(&distinct, "idea-a")],
        &target(),
        READER,
    )
    .unwrap_err();
    assert_eq!(error.code, "PROBES_NONE");
    assert!(error.suggestion.contains("--max-pairs"));
}

/// No probes file is ever written from a held-out id. `dev_probes` refuses any id that is not on the
/// dev side, whatever the pair's kind, and no held-out id of a current split of pairs is on it: the
/// second is checked for every id, and the first for one id in 400, alone and beside a dev pair.
#[test]
fn no_probes_are_made_from_a_held_out_id() {
    for dataset in ["paws-wiki", "tapaco-en"] {
        let committed = split::committed(split::current(dataset).unwrap()).unwrap();
        let dev = pair(&committed.dev[0], "a b", "b a", Kind::Paraphrase);
        let alone = dev_probes(&committed, &[(&dev, "idea")], &target(), READER).unwrap();
        assert_eq!(alone.counts.probes, 1);
        assert!(!committed.held_out.is_empty());
        for (at, id) in committed.held_out.iter().enumerate() {
            // Each refusal reads the whole dev side, so only some ids are tried.
            if at % 400 == 0 {
                for kind in [Kind::Paraphrase, Kind::Distinct] {
                    let held_out = pair(id, "c d", "d c", kind);
                    for captured in [
                        vec![(&held_out, "idea")],
                        vec![(&dev, "idea"), (&held_out, "idea")],
                    ] {
                        let error =
                            dev_probes(&committed, &captured, &target(), READER).unwrap_err();
                        assert_eq!(error.code, "PROBES_NOT_DEV", "{dataset} {id}");
                    }
                }
            }
        }
        let dev_ids: std::collections::HashSet<&String> = committed.dev.iter().collect();
        assert!(committed.held_out.iter().all(|id| !dev_ids.contains(id)));
    }
}

#[test]
fn above_the_cap_the_probes_are_a_fixed_sample_by_hash() {
    let ids: Vec<String> = (0..GATE_PROBES + 500).map(|n| n.to_string()).collect();
    let split = split_of(&ids.iter().map(String::as_str).collect::<Vec<_>>(), &["h"]);
    let pairs: Vec<Pair> = ids
        .iter()
        .map(|id| pair(id, "a b", "b a", Kind::Paraphrase))
        .collect();
    let captured: Vec<(&Pair, &str)> = pairs.iter().map(|pair| (pair, "idea")).collect();
    let reversed: Vec<(&Pair, &str)> = captured.iter().rev().copied().collect();
    let probes = dev_probes(&split, &captured, &target(), READER).unwrap();
    assert_eq!(probes.counts.with_duplicate, GATE_PROBES);
    assert_eq!(
        probes,
        dev_probes(&split, &reversed, &target(), READER).unwrap(),
        "whatever the order"
    );
    let chosen = probes.file["probes"].as_array().unwrap();
    assert!(
        chosen
            .iter()
            .any(|probe| probe["id"].as_str().unwrap().parse::<usize>().unwrap() >= GATE_PROBES),
        "a sample, not the first pairs"
    );
}

fn stamp() -> Stamp {
    Stamp {
        commit: Some("0".repeat(40)),
        dirty: Some(false),
        binary_sha256: "1".repeat(64),
        dataset_sha256: "2".repeat(64),
        split_version: 2,
        started_at: "2001-01-01T00:00:00Z".into(),
        finished_at: "2001-01-01T00:01:00Z".into(),
        show_failures: false,
        after_failures_read: false,
    }
}

#[test]
fn held_out_takes_devs_gate_and_never_measures_its_own() {
    let spec = split::current("tapaco-en").unwrap();
    let committed = split::committed(spec).unwrap();
    let pins = ModelPins::builtin().unwrap();
    let model = pins.model("potion-base-8m").unwrap();
    let record = GateRecord::new(spec, model, &stamp(), json!({ "passed": true }));
    for dev_gate in [None, Some(&record)] {
        assert!(matches!(
            GateSource::for_side(Side::Dev, &committed, dev_gate).unwrap(),
            GateSource::Measure(_)
        ));
    }
    assert!(matches!(
        GateSource::for_side(Side::HeldOut, &committed, Some(&record)).unwrap(),
        GateSource::Copied(_)
    ));
    assert_eq!(
        GateSource::for_side(Side::HeldOut, &committed, None)
            .unwrap_err()
            .code,
        "GATE_NOT_MEASURED"
    );
}

#[test]
fn a_kept_gate_is_read_back_and_refused_for_another_run() {
    let cache = tempfile::tempdir().unwrap();
    let spec = split::current("tapaco-en").unwrap();
    let pins = ModelPins::builtin().unwrap();
    let model = pins.model("potion-base-8m").unwrap();
    let path = gate::gate_path(cache.path(), spec.version, model);
    assert_eq!(gate::read(&path).unwrap_err().code, "GATE_NOT_MEASURED");
    let report = json!({ "k": 5, "weight": 0.5, "hits": { "words": { "k": 1 } } });
    let record = GateRecord::new(spec, model, &stamp(), report);
    gate::write(&path, &record).unwrap();
    let read = gate::read(&path).unwrap();
    assert_eq!(read, record);

    let dataset = "2".repeat(64);
    let binary = "1".repeat(64);
    read.check(spec, &dataset, model, &binary).unwrap();
    let other_model = pins.model("potion-base-32m").unwrap();
    let other_split = split::current("paws-wiki").unwrap();
    for refused in [
        read.check(spec, &"3".repeat(64), model, &binary),
        read.check(spec, &dataset, other_model, &binary),
        read.check(other_split, &dataset, model, &binary),
        read.check(spec, &dataset, model, &"4".repeat(64)),
    ] {
        assert_eq!(refused.unwrap_err().code, "GATE_MISMATCH");
    }
}

#[test]
fn a_model_is_configured_for_the_space_at_the_hosts_defaults() {
    let pins = ModelPins::builtin().unwrap();
    let model = pins.model("potion-base-8m").unwrap();
    let names: Vec<&str> = model.files.iter().map(|file| file.name.as_str()).collect();
    assert_eq!(
        names,
        ["model.safetensors", "tokenizer.json", "config.json"]
    );
    let config: toml::Table = toml::from_str(
        &model
            .configure("config_version = 10\n[spaces.main]\nname = \"x\"\n")
            .unwrap(),
    )
    .unwrap();
    assert_eq!(config["spaces"]["main"]["name"].as_str(), Some("x"));
    let meaning = config["spaces"]["main"]["meaning"].as_table().unwrap();
    assert_eq!(meaning["model"].as_str(), Some("potion-base-8m"));
    assert_eq!(meaning.len(), 1, "weight and k stay the host's defaults");
    let table = config["models"]["potion-base-8m"].as_table().unwrap();
    assert_eq!(table["provider"].as_str(), Some("static"));
    assert_eq!(table["dir"].as_str(), Some("models/potion-base-8m"));
    for file in &model.files {
        assert_eq!(
            table["files"][&file.name].as_str(),
            Some(format!("sha256:{}", file.sha256).as_str())
        );
    }
    assert_eq!(
        model.configure("[models.x]\n").unwrap_err().code,
        "WORKSPACE_UNEXPECTED"
    );
    assert_eq!(pins.model("other").unwrap_err().code, "MODEL_UNKNOWN");
}

#[test]
fn a_model_whose_files_are_missing_or_changed_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let pins = ModelPins::builtin().unwrap();
    let model = pins.model("potion-base-8m").unwrap();
    assert_eq!(
        model.check(dir.path()).unwrap_err().code,
        "MODEL_FILE_REFUSED"
    );
    for file in &model.files {
        std::fs::write(dir.path().join(&file.name), b"other").unwrap();
    }
    assert_eq!(
        model.check(dir.path()).unwrap_err().code,
        "MODEL_FILE_REFUSED"
    );
}

#[test]
fn the_report_names_the_lane_the_host_served() {
    let lane = |meaning: &[(&str, usize)]| {
        lane_served(&IdeasCounts {
            meaning: meaning
                .iter()
                .map(|(key, count)| ((*key).to_owned(), *count))
                .collect::<BTreeMap<_, _>>(),
            ..IdeasCounts::default()
        })
    };
    let served = "potion-base-8m@edc50cdc14ae741a";
    assert_eq!(lane(&[]), "words");
    assert_eq!(lane(&[("off", 4)]), "words");
    assert_eq!(lane(&[("incomplete", 4)]), "words");
    assert_eq!(lane(&[(served, 4)]), "fused");
    assert_eq!(lane(&[(served, 3), ("failed", 1)]), "mixed");
}
