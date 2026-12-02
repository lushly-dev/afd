//! The committed split and the cutter.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use sha2::{Digest, Sha256};
use umbel_bench::pins::Pins;
use umbel_bench::split::{self, LONGMEMEVAL_S_V1, SPLITS, SplitFile, SplitSpec, assignment_key};

/// The SHA-256 of `splits/longmemeval-s.v1.json`. A split is never edited: a changed split is a
/// new version, and the figures recorded on the old one are marked superseded in STATUS.
const LONGMEMEVAL_S_V1_SHA256: &str =
    "4054b0df8a4568b90b744e90a3f08775f7a3cee4a4baa41d1bbbb1dc3568cbb9";

fn crate_dir() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[test]
fn the_committed_split_file_has_its_recorded_sha256() {
    let on_disk = std::fs::read(crate_dir().join(LONGMEMEVAL_S_V1.path)).unwrap();
    assert_eq!(sha256_hex(&on_disk), LONGMEMEVAL_S_V1_SHA256);
    assert_eq!(
        on_disk,
        LONGMEMEVAL_S_V1.committed.as_bytes(),
        "the binary carries the file on disk"
    );
}

#[test]
fn dev_and_held_out_are_disjoint_and_cover_the_pinned_dataset() {
    let pins = Pins::builtin().unwrap();
    for spec in SPLITS {
        let split = SplitFile::parse(spec.committed).unwrap();
        let pin = pins.dataset(spec.dataset).unwrap();
        assert_eq!(split.dataset, spec.dataset);
        assert_eq!(split.version, spec.version);
        // Cut from the pinned bytes, so it covers exactly the questions those bytes hold.
        assert_eq!(
            split.dataset_sha256,
            pin.single_file().unwrap().sha256,
            "{}",
            spec.path
        );

        let dev: HashSet<&str> = split.dev.iter().map(String::as_str).collect();
        let held_out: HashSet<&str> = split.held_out.iter().map(String::as_str).collect();
        assert_eq!(dev.len(), split.dev.len(), "dev repeats an id");
        assert_eq!(
            held_out.len(),
            split.held_out.len(),
            "held-out repeats an id"
        );
        assert!(dev.is_disjoint(&held_out), "an id is on both sides");
        assert_eq!(
            dev.len() + held_out.len(),
            pin.units,
            "together they hold every unit"
        );
        assert_eq!(dev.len(), spec.dev);
    }
    let v1 = SplitFile::parse(LONGMEMEVAL_S_V1.committed).unwrap();
    assert_eq!((v1.dev.len(), v1.held_out.len()), (100, 400));
}

#[test]
fn the_committed_split_holds_ids_and_its_method_only() {
    let split = SplitFile::parse(LONGMEMEVAL_S_V1.committed).unwrap();
    assert_eq!(split.method.stratify_by, "question_type");
    assert_eq!(
        split.method.key,
        "sha256(\"umbel-bench:longmemeval-s:v1:\" + id), as lowercase hex"
    );
    for id in split.dev.iter().chain(&split.held_out) {
        assert!(
            !id.is_empty()
                && id.len() <= 32
                && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
            "`{id}` does not look like a question id"
        );
    }
    let mut sorted = split.dev.clone();
    sorted.sort();
    assert_eq!(sorted, split.dev, "dev is listed in ascending order");
}

#[test]
fn every_split_file_is_listed_and_every_listed_split_is_a_file() {
    let mut on_disk: Vec<String> = std::fs::read_dir(crate_dir().join("splits"))
        .unwrap()
        .map(|entry| format!("splits/{}", entry.unwrap().file_name().to_string_lossy()))
        .collect();
    on_disk.sort();
    let mut listed: Vec<String> = SPLITS.iter().map(|spec| spec.path.to_owned()).collect();
    listed.sort();
    assert_eq!(on_disk, listed);
}

const INVENTED: SplitSpec = SplitSpec {
    dataset: "invented",
    version: 1,
    dev: 10,
    stratify_by: "question_type",
    path: "splits/invented.v1.json",
    committed: "",
};

const DIGEST: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// 25 `alpha`, 15 `beta` and 9 `gamma` units, 49 in all.
fn invented_units() -> Vec<(String, String)> {
    let mut units = Vec::new();
    for (stratum, count) in [("alpha", 25), ("beta", 15), ("gamma", 9)] {
        for n in 0..count {
            units.push((format!("{stratum}-{n}"), stratum.to_owned()));
        }
    }
    units
}

#[test]
fn the_key_is_the_documented_hash() {
    // python3 -c "import hashlib; print(hashlib.sha256(b'umbel-bench:invented:v1:q1').hexdigest())"
    assert_eq!(
        assignment_key("invented", 1, "q1"),
        "5752f8467f06c5fc94fd4ec73aa684c2109900cc65e9e3483ea38dc1a129a55b"
    );
}

#[test]
fn the_cut_is_stratified_by_largest_remainder() {
    let units = invented_units();
    let split = split::cut(&INVENTED, DIGEST, &units).unwrap();
    let stratum: BTreeMap<&str, &str> = units
        .iter()
        .map(|(id, s)| (id.as_str(), s.as_str()))
        .collect();
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for id in &split.dev {
        *counts.entry(stratum[id.as_str()]).or_default() += 1;
    }
    // 10 of 49: alpha 5.10, beta 3.06, gamma 1.84. Floors give 9; gamma's remainder is largest.
    assert_eq!(
        counts,
        BTreeMap::from([("alpha", 5), ("beta", 3), ("gamma", 2)])
    );
    assert_eq!((split.dev.len(), split.held_out.len()), (10, 39));
}

#[test]
fn remainder_ties_go_to_the_larger_stratum_then_the_name() {
    let mut units = Vec::new();
    for (stratum, count) in [("a", 3), ("b", 3), ("c", 6)] {
        for n in 0..count {
            units.push((format!("{stratum}{n}"), stratum.to_owned()));
        }
    }
    let spec = SplitSpec { dev: 2, ..INVENTED };
    let split = split::cut(&spec, DIGEST, &units).unwrap();
    // 2 of 12: a 0.5, b 0.5, c 1.0. One left after the floors; a and b tie, a wins by name.
    let firsts: Vec<char> = split
        .dev
        .iter()
        .map(|id| id.chars().next().unwrap())
        .collect();
    let mut firsts_sorted = firsts.clone();
    firsts_sorted.sort_unstable();
    assert_eq!(firsts_sorted, ['a', 'c']);

    // 5 of 10: a 0.5, b 1.5, c 3.0. One left after the floors; a and b tie on the remainder, and
    // b, the larger, wins though a comes first by name.
    let mut units = Vec::new();
    for (stratum, count) in [("a", 1), ("b", 3), ("c", 6)] {
        for n in 0..count {
            units.push((format!("{stratum}{n}"), stratum.to_owned()));
        }
    }
    let spec = SplitSpec { dev: 5, ..INVENTED };
    let split = split::cut(&spec, DIGEST, &units).unwrap();
    let count = |prefix: char| split.dev.iter().filter(|id| id.starts_with(prefix)).count();
    assert_eq!((count('a'), count('b'), count('c')), (0, 2, 3));
}

#[test]
fn dev_takes_the_smallest_keys_of_each_stratum() {
    let units = invented_units();
    let split = split::cut(&INVENTED, DIGEST, &units).unwrap();
    let mut beta: Vec<(String, &str)> = units
        .iter()
        .filter(|(_, s)| s == "beta")
        .map(|(id, _)| (assignment_key("invented", 1, id), id.as_str()))
        .collect();
    beta.sort();
    for (index, (_, id)) in beta.iter().enumerate() {
        assert_eq!(
            split.dev.iter().any(|d| d == id),
            index < 3,
            "{id} at rank {index}"
        );
    }
}

#[test]
fn the_cut_is_deterministic_and_versioned() {
    let units = invented_units();
    let mut reversed = units.clone();
    reversed.reverse();
    let first = split::cut(&INVENTED, DIGEST, &units).unwrap();
    assert_eq!(
        first,
        split::cut(&INVENTED, DIGEST, &reversed).unwrap(),
        "input order does not matter"
    );
    let v2 = split::cut(
        &SplitSpec {
            version: 2,
            ..INVENTED
        },
        DIGEST,
        &units,
    )
    .unwrap();
    assert_ne!(first.dev, v2.dev, "a new version draws new keys");
    let text = first.to_json().unwrap();
    assert!(text.ends_with("}\n"));
    assert_eq!(SplitFile::parse(&text).unwrap(), first);
}

#[test]
fn the_cut_refuses_repeated_ids_and_too_few_units() {
    let mut units = invented_units();
    units.push(units[0].clone());
    assert_eq!(
        split::cut(&INVENTED, DIGEST, &units).unwrap_err().code,
        "SPLIT_UNITS_INVALID"
    );
    let few = vec![("q1".to_owned(), "alpha".to_owned())];
    assert_eq!(
        split::cut(&INVENTED, DIGEST, &few).unwrap_err().code,
        "SPLIT_UNITS_INVALID"
    );
}

#[test]
fn check_covers_refuses_a_split_that_is_not_the_datasets() {
    let units = invented_units();
    let split = split::cut(&INVENTED, DIGEST, &units).unwrap();
    let ids: Vec<&str> = units.iter().map(|(id, _)| id.as_str()).collect();
    split.check_covers(DIGEST, &ids).unwrap();

    let other = "1111111111111111111111111111111111111111111111111111111111111111";
    assert_eq!(
        split.check_covers(other, &ids).unwrap_err().code,
        "SPLIT_DIGEST_MISMATCH"
    );

    let missing = &ids[1..];
    assert_eq!(
        split.check_covers(DIGEST, missing).unwrap_err().code,
        "SPLIT_COVERAGE"
    );
    let mut extra = ids.clone();
    extra.push("invented-extra");
    assert_eq!(
        split.check_covers(DIGEST, &extra).unwrap_err().code,
        "SPLIT_COVERAGE"
    );
}

#[test]
fn a_split_with_an_id_on_both_sides_is_refused() {
    let units = invented_units();
    let mut split = split::cut(&INVENTED, DIGEST, &units).unwrap();
    let moved = split.dev[0].clone();
    split.held_out[0] = moved;
    let error = SplitFile::parse(&split.to_json().unwrap()).unwrap_err();
    assert_eq!(error.code, "SPLIT_OVERLAP");
}
