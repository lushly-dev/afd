//! The committed split and the cutter.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use sha2::{Digest, Sha256};
use umbel_bench::longmemeval::split_group;
use umbel_bench::pins::Pins;
use umbel_bench::split::{
    self, LONGMEMEVAL_S_V1, PAWS_WIKI_V1, PERSPECTRUM_V1, SPLITS, SplitFile, SplitSpec,
    TAPACO_EN_V1, TAPACO_EN_V2, Unit, Within, assignment_key,
};

/// The SHA-256 of `splits/longmemeval-s.v1.json`. A split is never edited: a changed split is a
/// new version, and the figures recorded on the old one are marked superseded in STATUS. The one
/// exception was decided before any figure was recorded on v1: slice 2 of #3697 re-cut it so an
/// abstention question and its base question share a side.
const LONGMEMEVAL_S_V1_SHA256: &str =
    "7f0012141e720467b597d7709949a21f51ce5ae963e1cad4ed113b452e1b0dc6";

/// The SHA-256 of `splits/paws-wiki.v1.json`: the authors' dev and test files.
const PAWS_WIKI_V1_SHA256: &str =
    "9c6ad0c1967b5758c56409aa0a0be9046fb30567014d7f5aca8550c2aaae197b";

/// The SHA-256 of `splits/tapaco-en.v1.json`: TaPaCo's sets in halves, by set. Superseded by
/// v2 and kept for the record.
const TAPACO_EN_V1_SHA256: &str =
    "5efab01e88ffe5394cbb56fc161aebe57ca8e91fbbb0b96af33febb303fa1eeb";

/// The SHA-256 of `splits/tapaco-en.v2.json`: 8,000 sets a side, cut inside v1.
const TAPACO_EN_V2_SHA256: &str =
    "a89fbe5df2377267f4edda2c933b3fedd1cce8559b8a7f9aa38834cc861de7bf";

/// The SHA-256 of `splits/perspectrum.v1.json`: Perspectrum's claims in halves, by claim.
const PERSPECTRUM_V1_SHA256: &str =
    "a2deeec5d6da09fb53b64c431ab0bdeb4d6e53f4900b5e2b7c89af2705df6e96";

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
    for (spec, sha256) in [
        (LONGMEMEVAL_S_V1, LONGMEMEVAL_S_V1_SHA256),
        (PAWS_WIKI_V1, PAWS_WIKI_V1_SHA256),
        (TAPACO_EN_V1, TAPACO_EN_V1_SHA256),
        (TAPACO_EN_V2, TAPACO_EN_V2_SHA256),
        (PERSPECTRUM_V1, PERSPECTRUM_V1_SHA256),
    ] {
        let on_disk = std::fs::read(crate_dir().join(spec.path)).unwrap();
        assert_eq!(sha256_hex(&on_disk), sha256, "{}", spec.path);
        assert_eq!(
            on_disk,
            spec.committed.as_bytes(),
            "the binary carries the file on disk"
        );
    }
    assert_eq!(SPLITS.len(), 5, "every split has its SHA-256 here");
}

#[test]
fn dev_and_held_out_are_disjoint_and_cover_the_pinned_dataset() {
    let pins = Pins::builtin().unwrap();
    for spec in SPLITS {
        let split = split::committed(spec).unwrap();
        let pin = pins.dataset(spec.dataset).unwrap();
        assert_eq!(split.dataset, spec.dataset);
        assert_eq!(split.version, spec.version);
        // Cut from the pinned bytes, so it covers exactly the questions those bytes hold.
        assert_eq!(split.dataset_sha256, pin.digest(), "{}", spec.path);

        let dev: HashSet<&str> = split.dev.iter().map(String::as_str).collect();
        let held_out: HashSet<&str> = split.held_out.iter().map(String::as_str).collect();
        assert_eq!(dev.len(), split.dev.len(), "dev repeats an id");
        assert_eq!(
            held_out.len(),
            split.held_out.len(),
            "held-out repeats an id"
        );
        assert!(dev.is_disjoint(&held_out), "an id is on both sides");
        // A split cut inside an earlier version leaves the rest out, and says how many.
        assert_eq!(
            dev.len() + held_out.len() + split.method.left_out.unwrap_or(0),
            pin.units,
            "together they hold every unit, or every unit but those left out"
        );
        assert_eq!(dev.len(), spec.dev);
        assert_eq!(
            split.method.left_out.is_some(),
            spec.within.is_some(),
            "{}",
            spec.path
        );
    }
    let v1 = SplitFile::parse(LONGMEMEVAL_S_V1.committed).unwrap();
    assert_eq!((v1.dev.len(), v1.held_out.len()), (100, 400));
    let paws = SplitFile::parse(PAWS_WIKI_V1.committed).unwrap();
    assert_eq!((paws.dev.len(), paws.held_out.len()), (8000, 8000));
    let tapaco = SplitFile::parse(TAPACO_EN_V1.committed).unwrap();
    assert_eq!((tapaco.dev.len(), tapaco.held_out.len()), (31_022, 31_023));
    let tapaco = SplitFile::parse(TAPACO_EN_V2.committed).unwrap();
    assert_eq!((tapaco.dev.len(), tapaco.held_out.len()), (8000, 8000));
    assert_eq!(tapaco.method.left_out, Some(62_045 - 16_000));
    let claims = SplitFile::parse(PERSPECTRUM_V1.committed).unwrap();
    assert_eq!((claims.dev.len(), claims.held_out.len()), (453, 454));
}

/// TaPaCo's v2 is cut inside v1: every v2 dev set is a v1 dev set and every v2 held-out set a v1
/// held-out set, so no set changes sides between the versions, and v1's guarantee that no
/// sentence lies on both sides carries to v2. TaPaCo is the dataset of the split.
#[test]
fn the_tapaco_v2_split_is_cut_inside_v1() {
    assert_eq!(split::current("tapaco-en").unwrap(), &TAPACO_EN_V2);
    let v1 = SplitFile::parse(TAPACO_EN_V1.committed).unwrap();
    let v2 = split::committed(&TAPACO_EN_V2).unwrap();
    assert_eq!(v2.dataset_sha256, v1.dataset_sha256);
    assert_eq!(v2.method.within.as_deref(), Some(TAPACO_EN_V1.path));
    for (side, earlier) in [(&v2.dev, &v1.dev), (&v2.held_out, &v1.held_out)] {
        let earlier: HashSet<&str> = earlier.iter().map(String::as_str).collect();
        assert!(side.iter().all(|id| earlier.contains(id.as_str())));
    }
    assert!(
        v2.method
            .key
            .starts_with("sha256(\"umbel-bench:tapaco-en:v2:\" + group)"),
        "{}",
        v2.method.key
    );
}

/// PAWS-Wiki's sides are the authors' files: every dev id names dev.tsv and every held-out id
/// test.tsv, and each file's ids run 1 to 8,000.
#[test]
fn the_paws_split_is_the_authors_dev_and_test_files() {
    let split = SplitFile::parse(PAWS_WIKI_V1.committed).unwrap();
    assert!(
        split
            .method
            .key
            .starts_with("none: each unit's side is its file")
    );
    for (side, prefix) in [(&split.dev, "dev-"), (&split.held_out, "test-")] {
        let mut ids: Vec<u32> = side
            .iter()
            .map(|id| id.strip_prefix(prefix).unwrap().parse().unwrap())
            .collect();
        ids.sort_unstable();
        assert_eq!(ids, (1..=8000).collect::<Vec<_>>(), "{prefix}");
    }
}

/// TaPaCo's units are set ids, assigned by key over each set's group.
#[test]
fn the_tapaco_split_holds_set_ids_and_its_method() {
    let split = SplitFile::parse(TAPACO_EN_V1.committed).unwrap();
    assert_eq!(split.method.stratify_by, "none");
    assert!(
        split
            .method
            .key
            .starts_with("sha256(\"umbel-bench:tapaco-en:v1:\" + group)"),
        "{}",
        split.method.key
    );
    for id in split.dev.iter().chain(&split.held_out) {
        assert!(
            id.parse::<u64>().is_ok_and(|n| n > 0),
            "`{id}` is not a set id"
        );
    }
}

#[test]
fn the_committed_split_holds_ids_and_its_method_only() {
    let split = SplitFile::parse(LONGMEMEVAL_S_V1.committed).unwrap();
    assert_eq!(split.method.stratify_by, "question_type");
    assert_eq!(
        split.method.key,
        "sha256(\"umbel-bench:longmemeval-s:v1:\" + group), as lowercase hex, where a question's \
         group is its id without the suffix `_abs`, so an abstention question and its base \
         question share one key"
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

/// An abstention question is its base question reworded, so tuning on one would inform the other:
/// the two share a side (the owner's decision on #3697, 2026-12-02).
#[test]
fn no_abstention_question_is_split_from_its_base_question() {
    let split = SplitFile::parse(LONGMEMEVAL_S_V1.committed).unwrap();
    assert_no_pair_split(&split);
    let abstentions = split
        .dev
        .iter()
        .chain(&split.held_out)
        .filter(|id| id.ends_with("_abs"))
        .count();
    assert_eq!(
        abstentions, 30,
        "longmemeval_s holds 30 abstention questions"
    );
}

fn assert_no_pair_split(split: &SplitFile) {
    let dev: HashSet<&str> = split.dev.iter().map(String::as_str).collect();
    let held_out: HashSet<&str> = split.held_out.iter().map(String::as_str).collect();
    for (side, other) in [(&dev, &held_out), (&held_out, &dev)] {
        for id in side {
            let base = split_group(id);
            assert!(
                base == *id || !other.contains(base),
                "`{id}` and its base question `{base}` are on different sides"
            );
        }
    }
}

#[test]
fn the_pair_check_finds_a_split_pair() {
    let mut split = SplitFile::parse(LONGMEMEVAL_S_V1.committed).unwrap();
    let abs = split
        .dev
        .iter()
        .position(|id| id.ends_with("_abs") && split.dev.contains(&split_group(id).to_owned()))
        .unwrap();
    let moved = split.dev.remove(abs);
    split.held_out.push(moved);
    let caught = std::panic::catch_unwind(|| assert_no_pair_split(&split));
    assert!(caught.is_err(), "a pair moved apart is caught");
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
    group_rule: "a question's group is its id without the suffix `_abs`, so an abstention \
                 question and its base question share one key",
    by_files: None,
    within: None,
    path: "splits/invented.v1.json",
    committed: "",
};

const DIGEST: &str = "0000000000000000000000000000000000000000000000000000000000000000";

/// 25 `alpha`, 15 `beta` and 9 `gamma` units, 49 in all, each a group of its own.
fn invented_units() -> Vec<Unit> {
    let mut units = Vec::new();
    for (stratum, count) in [("alpha", 25), ("beta", 15), ("gamma", 9)] {
        for n in 0..count {
            units.push(Unit::alone(format!("{stratum}-{n}"), stratum));
        }
    }
    units
}

fn units_of(strata: &[(&str, usize)]) -> Vec<Unit> {
    let mut units = Vec::new();
    for (stratum, count) in strata {
        for n in 0..*count {
            units.push(Unit::alone(format!("{stratum}{n}"), *stratum));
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
        .map(|unit| (unit.id.as_str(), unit.stratum.as_str()))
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
    let units = units_of(&[("a", 3), ("b", 3), ("c", 6)]);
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
    let units = units_of(&[("a", 1), ("b", 3), ("c", 6)]);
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
        .filter(|unit| unit.stratum == "beta")
        .map(|unit| (assignment_key("invented", 1, &unit.id), unit.id.as_str()))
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
    let few = vec![Unit::alone("q1", "alpha")];
    assert_eq!(
        split::cut(&INVENTED, DIGEST, &few).unwrap_err().code,
        "SPLIT_UNITS_INVALID"
    );
}

#[test]
fn check_covers_refuses_a_split_that_is_not_the_datasets() {
    let units = invented_units();
    let split = split::cut(&INVENTED, DIGEST, &units).unwrap();
    let ids: Vec<&str> = units.iter().map(|unit| unit.id.as_str()).collect();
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

/// Each beta unit `beta-<n>` gets an abstention twin `beta-<n>_abs` in the same group.
fn units_with_pairs() -> Vec<Unit> {
    let mut units = invented_units();
    let twins: Vec<Unit> = units
        .iter()
        .filter(|unit| unit.stratum == "beta")
        .map(|unit| Unit {
            id: format!("{}_abs", unit.id),
            stratum: unit.stratum.clone(),
            group: unit.id.clone(),
        })
        .collect();
    units.extend(twins);
    units
}

#[test]
fn a_group_lands_on_one_side_and_dev_still_takes_its_share() {
    let units = units_with_pairs();
    // 64 units: alpha 25, beta 30 (15 pairs), gamma 9. Dev 11: alpha 4.30, beta 5.16, gamma
    // 1.55; floors give 10, and gamma's remainder is largest. Beta's share of 5 is odd, so a pair
    // that would overflow it is held out and a later group cannot fill it: the cut refuses.
    let spec = SplitSpec {
        dev: 11,
        ..INVENTED
    };
    let error = split::cut(&spec, DIGEST, &units).unwrap_err();
    assert_eq!(error.code, "SPLIT_UNITS_INVALID");
    assert!(error.message.contains("`beta`"), "{}", error.message);

    // Dev 13: alpha 5.08, beta 6.09, gamma 1.83; floors give 12, and gamma's remainder is
    // largest. Beta's share of 6 is three pairs.
    let spec = SplitSpec {
        dev: 13,
        ..INVENTED
    };
    let split = split::cut(&spec, DIGEST, &units).unwrap();
    assert_eq!(split.dev.len(), 13);
    assert_no_pair_split(&split);
    let beta_dev: Vec<&String> = split
        .dev
        .iter()
        .filter(|id| id.starts_with("beta"))
        .collect();
    assert_eq!(beta_dev.len(), 6, "{beta_dev:?}");
    // The pairs are the beta groups with the smallest keys.
    let mut keys: Vec<(String, String)> = (0..15)
        .map(|n| {
            let id = format!("beta-{n}");
            (assignment_key("invented", 1, &id), id)
        })
        .collect();
    keys.sort();
    for (_, id) in &keys[..3] {
        assert!(
            split.dev.contains(id) && split.dev.contains(&format!("{id}_abs")),
            "{id}"
        );
    }
}

#[test]
fn a_group_that_would_overflow_the_share_is_held_out_and_the_next_is_tried() {
    // One stratum: the first group by key is a pair, then singles. A share of 1 skips the pair.
    let mut units: Vec<Unit> = (0..6)
        .map(|n| Unit::alone(format!("q{n}"), "only"))
        .collect();
    let mut keyed: Vec<(String, usize)> = units
        .iter()
        .enumerate()
        .map(|(index, unit)| (assignment_key("invented", 1, &unit.id), index))
        .collect();
    keyed.sort();
    let first = units[keyed[0].1].id.clone();
    units.push(Unit {
        id: format!("{first}_abs"),
        stratum: "only".to_owned(),
        group: first.clone(),
    });
    let spec = SplitSpec { dev: 1, ..INVENTED };
    let split = split::cut(&spec, DIGEST, &units).unwrap();
    assert_eq!(split.dev, vec![units[keyed[1].1].id.clone()]);
    assert!(split.held_out.contains(&first));
    assert_no_pair_split(&split);
}

#[test]
fn a_group_across_strata_is_refused() {
    let units = vec![
        Unit::alone("q1", "alpha"),
        Unit {
            id: "q1_abs".to_owned(),
            stratum: "beta".to_owned(),
            group: "q1".to_owned(),
        },
    ];
    let spec = SplitSpec { dev: 1, ..INVENTED };
    assert_eq!(
        split::cut(&spec, DIGEST, &units).unwrap_err().code,
        "SPLIT_UNITS_INVALID"
    );
}

#[test]
fn the_group_is_the_id_without_the_abstention_suffix() {
    assert_eq!(split_group("0a1b2c3d_abs"), "0a1b2c3d");
    assert_eq!(split_group("0a1b2c3d"), "0a1b2c3d");
    assert_eq!(split_group("_abs"), "_abs");
    assert_eq!(split_group("x_abs_abs"), "x_abs");
}

/// An earlier split of `units` (dev `earlier_dev`) committed under a leaked spec, and a later
/// spec cut inside it.
fn nested(
    units: &[Unit],
    earlier_dev: usize,
    dev: usize,
    held_out: usize,
) -> (SplitFile, SplitSpec) {
    let earlier_spec = SplitSpec {
        dev: earlier_dev,
        ..INVENTED
    };
    let earlier = split::cut(&earlier_spec, DIGEST, units).unwrap();
    let text: &'static str = Box::leak(earlier.to_json().unwrap().into_boxed_str());
    let earlier_spec: &'static SplitSpec = Box::leak(Box::new(SplitSpec {
        committed: text,
        ..earlier_spec
    }));
    let later = SplitSpec {
        version: 2,
        dev,
        path: "splits/invented.v2.json",
        within: Some(Within {
            earlier: earlier_spec,
            held_out,
        }),
        ..INVENTED
    };
    (earlier, later)
}

#[test]
fn a_split_cut_inside_an_earlier_version_keeps_each_unit_on_its_side() {
    let units = units_with_pairs();
    // The earlier split puts 13 of the 64 units on dev and 51 on held-out. The later takes 4 of
    // those 13 (alpha 1, beta 2, gamma 1) and 21 of those 51 (alpha 8, beta 10, gamma 3), so
    // beta's shares are whole pairs, and leaves the other 39 out.
    let (earlier, later) = nested(&units, 13, 4, 21);
    let split = split::cut(&later, DIGEST, &units).unwrap();
    assert_eq!((split.dev.len(), split.held_out.len()), (4, 21));
    assert_eq!(split.method.left_out, Some(39));
    assert_eq!(split.method.within.as_deref(), Some(INVENTED.path));
    split.check_within(&earlier, INVENTED.path).unwrap();
    assert_no_pair_split(&split);
    let ids: Vec<&str> = units.iter().map(|unit| unit.id.as_str()).collect();
    split.check_covers(DIGEST, &ids).unwrap();
    assert_eq!(
        SplitFile::parse(&split.to_json().unwrap()).unwrap(),
        split,
        "leftOut and within read back"
    );

    // The later version draws its own keys: on the earlier dev side, beta gives the pair whose
    // version-2 key is smallest.
    assert!(split.method.key.contains(":v2:"), "{}", split.method.key);
    let mut beta: Vec<(String, &String)> = earlier
        .dev
        .iter()
        .filter(|id| id.starts_with("beta") && !id.ends_with("_abs"))
        .map(|id| (assignment_key("invented", 2, id), id))
        .collect();
    beta.sort();
    assert!(split.dev.contains(beta[0].1), "{beta:?}");
    assert!(split.dev.contains(&format!("{}_abs", beta[0].1)));
}

#[test]
fn a_split_whose_sides_cover_the_dataset_writes_no_left_out() {
    let units = invented_units();
    let split = split::cut(&INVENTED, DIGEST, &units).unwrap();
    let text = split.to_json().unwrap();
    assert!(
        !text.contains("leftOut") && !text.contains("within"),
        "{text}"
    );
}

#[test]
fn check_within_refuses_a_unit_that_changed_sides() {
    let units = invented_units();
    let (earlier, later) = nested(&units, 10, 4, 20);
    let mut split = split::cut(&later, DIGEST, &units).unwrap();
    split.check_within(&earlier, INVENTED.path).unwrap();
    // A held-out unit of the earlier version moved to dev.
    let moved = earlier
        .held_out
        .iter()
        .find(|id| !split.held_out.contains(id))
        .unwrap()
        .clone();
    split.dev[0] = moved;
    let error = split.check_within(&earlier, INVENTED.path).unwrap_err();
    assert_eq!(error.code, "SPLIT_NOT_WITHIN");
    assert!(
        error
            .message
            .contains("1 dev and 0 held-out ids are not on the same side of"),
        "{}",
        error.message
    );

    // It names the version it was cut inside, as plain text.
    let fresh = split::cut(&later, DIGEST, &units).unwrap();
    let error = fresh
        .check_within(&earlier, "splits/other.v1.json")
        .unwrap_err();
    assert_eq!(error.code, "SPLIT_NOT_WITHIN");
    assert!(
        error.message.contains(&format!(
            "names {} as the version it was cut inside, not splits/other.v1.json",
            INVENTED.path
        )) && !error.message.contains("Some("),
        "{}",
        error.message
    );

    // It was cut from the same bytes as the earlier version.
    let other_bytes = SplitFile {
        dataset_sha256: "1".repeat(64),
        ..fresh
    };
    let error = other_bytes
        .check_within(&earlier, INVENTED.path)
        .unwrap_err();
    assert_eq!(error.code, "SPLIT_NOT_WITHIN");
    assert!(error.message.contains("SHA-256"), "{}", error.message);
}

#[test]
fn check_covers_holds_a_split_to_its_left_out_count() {
    let units = invented_units();
    let (_, later) = nested(&units, 10, 4, 20);
    let mut split = split::cut(&later, DIGEST, &units).unwrap();
    let ids: Vec<&str> = units.iter().map(|unit| unit.id.as_str()).collect();
    split.check_covers(DIGEST, &ids).unwrap();
    split.method.left_out = Some(24);
    assert_eq!(
        split.check_covers(DIGEST, &ids).unwrap_err().code,
        "SPLIT_COVERAGE",
        "one unit more is missing than the split says"
    );
}

#[test]
fn a_nested_cut_refuses_more_than_the_earlier_side_holds() {
    let units = invented_units();
    // The earlier dev side holds 10 units.
    let (_, later) = nested(&units, 10, 11, 20);
    assert_eq!(
        split::cut(&later, DIGEST, &units).unwrap_err().code,
        "SPLIT_UNITS_INVALID"
    );
    // An earlier version cut from other bytes is refused.
    let (_, later) = nested(&units, 10, 4, 20);
    let other = "1111111111111111111111111111111111111111111111111111111111111111";
    assert_eq!(
        split::cut(&later, other, &units).unwrap_err().code,
        "SPLIT_DIGEST_MISMATCH"
    );
}

#[test]
fn a_committed_split_must_name_the_version_its_spec_cuts_inside() {
    let units = invented_units();
    let (_, later) = nested(&units, 10, 4, 20);
    let text: &'static str = Box::leak(
        split::cut(&later, DIGEST, &units)
            .unwrap()
            .to_json()
            .unwrap()
            .into_boxed_str(),
    );
    split::committed(&SplitSpec {
        committed: text,
        ..later
    })
    .unwrap();
    // The same file under a spec that cuts inside nothing is refused.
    assert_eq!(
        split::committed(&SplitSpec {
            committed: text,
            within: None,
            ..later
        })
        .unwrap_err()
        .code,
        "SPLIT_INVALID"
    );
}
