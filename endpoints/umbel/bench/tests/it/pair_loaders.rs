//! The PAWS-Wiki and TaPaCo loaders, and the rule that no sentence lies on both sides of a split,
//! on invented files.

use std::path::PathBuf;

use umbel_bench::dataset::{self, Loaded, Units};
use umbel_bench::pairs::{Kind, Pair, sentence_digest};
use umbel_bench::run::Side;
use umbel_bench::split::{self, SplitFile, SplitSpec, check_no_shared_sentence};
use umbel_bench::{paws, tapaco};

const DIGEST: &str = "0000000000000000000000000000000000000000000000000000000000000000";

fn tsv(rows: &[(&str, &str, &str, &str)]) -> Vec<u8> {
    let mut text = format!("{}\n", paws::HEADER);
    for (id, a, b, label) in rows {
        text.push_str(&format!("{id}\t{a}\t{b}\t{label}\n"));
    }
    text.into_bytes()
}

#[test]
fn paws_reads_pairs_with_their_file_in_the_id() {
    let pairs = paws::parse(
        &tsv(&[
            ("1", "The kettle is teal .", "Teal is the kettle .", "1"),
            ("2", "Ann met Bo in Rome .", "Bo met Ann in Rome .", "0"),
        ]),
        "dev",
    )
    .unwrap();
    assert_eq!(
        pairs,
        vec![
            Pair {
                id: "dev-1".into(),
                a: "The kettle is teal .".into(),
                b: "Teal is the kettle .".into(),
                kind: Kind::Paraphrase,
            },
            Pair {
                id: "dev-2".into(),
                a: "Ann met Bo in Rome .".into(),
                b: "Bo met Ann in Rome .".into(),
                kind: Kind::Distinct,
            },
        ]
    );
}

#[test]
fn paws_refuses_a_file_of_another_layout() {
    let good = tsv(&[("1", "a b", "b a", "1")]);
    paws::parse(&good, "dev").unwrap();
    let cases: Vec<Vec<u8>> = vec![
        b"id\tsentence1\tsentence2\n1\ta\tb\n".to_vec(),
        tsv(&[("1", "a b", "b a", "2")]),
        tsv(&[("0", "a b", "b a", "1")]),
        tsv(&[("x", "a b", "b a", "1")]),
        tsv(&[("1", "a b", "b a", "1"), ("1", "c d", "d c", "0")]),
        tsv(&[("1", " ", "b a", "1")]),
        format!("{}\n1\ta\tb\t1\textra\n", paws::HEADER).into_bytes(),
        good[..good.len() - 1].to_vec(),
        vec![0xff, 0xfe],
    ];
    for case in cases {
        assert_eq!(
            paws::parse(&case, "dev").unwrap_err().code,
            "DATASET_INVALID",
            "{}",
            String::from_utf8_lossy(&case)
        );
    }
}

fn en(lines: &[(u64, u64, &str)]) -> Vec<u8> {
    lines
        .iter()
        .map(|(set, sentence, text)| format!("{set}\t{sentence}\t{text}\t1;2\t\n"))
        .collect::<String>()
        .into_bytes()
}

#[test]
fn tapaco_reads_sets_and_pairs_their_two_lowest_sentence_ids() {
    let sets = tapaco::parse(&en(&[
        (7, 30, "I'm eating cheese."),
        (2, 12, "Hello there."),
        (7, 10, "I ate the cheese."),
        (2, 11, "Hi there."),
        (7, 20, "I eat cheese."),
    ]))
    .unwrap();
    let ids: Vec<&str> = sets.iter().map(|set| set.id.as_str()).collect();
    assert_eq!(ids, ["2", "7"], "ascending set id");
    assert_eq!(
        sets[1].pair(),
        Pair {
            id: "7".into(),
            a: "I ate the cheese.".into(),
            b: "I eat cheese.".into(),
            kind: Kind::Paraphrase,
        }
    );
}

#[test]
fn tapaco_refuses_a_file_of_another_layout() {
    let cases: Vec<Vec<u8>> = vec![
        en(&[(1, 1, "Hi.")]),
        en(&[(1, 1, "Hi."), (1, 1, "Hello.")]),
        en(&[(1, 1, "Hi."), (1, 2, "  ")]),
        en(&[(0, 1, "Hi."), (0, 2, "Hello.")]),
        b"1\t1\tHi.\n1\t2\tHello.\n".to_vec(),
        b"1\t1\tHi.\t\t\n1\t2\tHello.\t\t".to_vec(),
    ];
    for case in cases {
        assert_eq!(
            tapaco::parse(&case).unwrap_err().code,
            "DATASET_INVALID",
            "{}",
            String::from_utf8_lossy(&case)
        );
    }
}

#[test]
fn the_sentence_digest_ignores_case_spacing_and_punctuation() {
    assert_eq!(sentence_digest("Hi, there!"), sentence_digest("hi there ."));
    assert_eq!(sentence_digest("ÉCOLE"), sentence_digest("école"));
    assert_ne!(sentence_digest("Hi there"), sentence_digest("Hi their"));
}

/// TaPaCo sets that share a sentence, directly or through a third, form one group named by the
/// smallest set id, so the cut puts them on one side.
#[test]
fn tapaco_sets_that_share_a_sentence_share_a_group_and_a_side() {
    let sets = tapaco::parse(&en(&[
        (1, 1, "Hi there."),
        (1, 2, "Hello there."),
        (5, 3, "hello there!"),
        (5, 4, "Good day."),
        (9, 5, "Good  day"),
        (9, 6, "Greetings."),
        (12, 7, "I am tired."),
        (12, 8, "I'm tired."),
    ]))
    .unwrap();
    let groups = tapaco::groups(&sets);
    assert_eq!(groups["1"], "1");
    assert_eq!(groups["5"], "1");
    assert_eq!(groups["9"], "1", "joined through set 5");
    assert_eq!(groups["12"], "12");

    let spec = SplitSpec {
        dataset: "invented",
        version: 1,
        dev: 1,
        stratify_by: "none",
        group_rule: "",
        by_files: None,
        within: None,
        path: "splits/invented.v1.json",
        committed: "",
    };
    let loaded = Loaded {
        files: Vec::new(),
        digest: DIGEST.into(),
        units: Units::Tapaco(sets),
    };
    let split = loaded.cut(&spec).unwrap();
    assert_eq!(
        split.dev,
        ["12"],
        "the group of three cannot fit a share of 1"
    );
    loaded.check_no_leak(&split).unwrap();
}

fn paws_loaded(dev: Vec<Pair>, test: Vec<Pair>) -> Loaded {
    Loaded {
        files: Vec::new(),
        digest: DIGEST.into(),
        units: Units::Paws { dev, test },
    }
}

fn pair(id: &str, a: &str, b: &str) -> Pair {
    Pair {
        id: id.into(),
        a: a.into(),
        b: b.into(),
        kind: Kind::Paraphrase,
    }
}

const PAWS_INVENTED: SplitSpec = SplitSpec {
    dataset: "invented",
    version: 1,
    dev: 2,
    stratify_by: "none",
    group_rule: "",
    by_files: Some(["dev.tsv", "test.tsv"]),
    within: None,
    path: "splits/invented.v1.json",
    committed: "",
};

/// PAWS reuses source sentences across pairs: a sentence of a dev pair that is also a sentence of
/// a test pair, in either position and in any case or punctuation, is refused, and a cut that
/// holds none is accepted.
#[test]
fn no_sentence_digest_appears_on_both_sides() {
    let clean = paws_loaded(
        vec![
            pair("dev-1", "A b c.", "C b a."),
            pair("dev-2", "D e.", "E d."),
        ],
        vec![pair("test-1", "F g.", "G f.")],
    );
    let split = clean.cut(&PAWS_INVENTED).unwrap();
    assert_eq!(split.dev, ["dev-1", "dev-2"]);
    assert_eq!(split.held_out, ["test-1"]);
    clean.check(&split).unwrap();

    for (a, b) in [("a B c", "x"), ("x", "c, b, a!"), ("e d", "y")] {
        let leaking = paws_loaded(
            vec![
                pair("dev-1", "A b c.", "C b a."),
                pair("dev-2", "D e.", "E d."),
            ],
            vec![pair("test-1", a, b)],
        );
        assert_eq!(
            leaking.cut(&PAWS_INVENTED).unwrap_err().code,
            "SPLIT_LEAK",
            "{a} / {b}"
        );
        assert_eq!(
            leaking.check_no_leak(&split).unwrap_err().code,
            "SPLIT_LEAK"
        );
    }
}

#[test]
fn the_leak_check_compares_sides_not_units() {
    check_no_shared_sentence(["one", "two"], ["three"]).unwrap();
    // A sentence repeated within a side is no leak.
    check_no_shared_sentence(["one", "One."], ["three"]).unwrap();
    let error = check_no_shared_sentence(["one", "two"], ["Two!", "three", "TWO"]).unwrap_err();
    assert_eq!(error.code, "SPLIT_LEAK");
    assert!(error.message.starts_with("2 held-out"), "{}", error.message);
}

#[test]
fn a_split_by_file_refuses_a_repeated_id_and_a_dev_file_of_another_size() {
    let split: SplitFile =
        split::by_files(&PAWS_INVENTED, DIGEST, &["dev-2", "dev-1"], &["test-1"]).unwrap();
    assert_eq!(split.dev, ["dev-1", "dev-2"], "ascending");
    assert_eq!(split.method.dev, 2);
    assert_eq!(split.method.held_out, 1);
    SplitFile::parse(&split.to_json().unwrap()).unwrap();
    assert_eq!(
        split::by_files(&PAWS_INVENTED, DIGEST, &["dev-1", "dev-1"], &["test-1"])
            .unwrap_err()
            .code,
        "SPLIT_UNITS_INVALID"
    );
    assert_eq!(
        split::by_files(&PAWS_INVENTED, DIGEST, &["dev-1"], &["test-1"])
            .unwrap_err()
            .code,
        "SPLIT_UNITS_INVALID"
    );
}

fn split_of(dev: &[&str], held_out: &[&str]) -> SplitFile {
    let mut split = split::by_files(
        &SplitSpec {
            dev: dev.len(),
            ..PAWS_INVENTED
        },
        DIGEST,
        dev,
        held_out,
    )
    .unwrap();
    // Only the sides matter here; the method's text is the PAWS one either way.
    split.dataset = "invented".into();
    split
}

/// The groups name each component's smallest set id as a number, whatever order the sets come in.
#[test]
fn tapaco_groups_do_not_depend_on_the_order_of_the_sets() {
    let set = |id: &str, text: &str| tapaco::Set {
        id: id.into(),
        sentences: vec![(1, text.into()), (2, format!("{id} alone."))],
    };
    let sets = [
        set("12", "Hello."),
        set("9", "Hi."),
        set("100", "Hello."),
        set("3", "Hi."),
    ];
    let groups = tapaco::groups(&sets);
    assert_eq!(groups["12"], "12");
    assert_eq!(groups["100"], "12");
    assert_eq!(groups["9"], "3");
    assert_eq!(groups["3"], "3");
}

/// Loading takes one path for each pinned file, before reading any.
#[test]
fn loading_refuses_a_number_of_paths_other_than_the_pinned_files() {
    let pins = umbel_bench::pins::Pins::builtin().unwrap();
    for (id, given) in [
        ("paws-wiki", 1),
        ("tapaco-en", 2),
        ("longmemeval-s", 0),
        ("perspectrum", 1),
    ] {
        let paths = vec![PathBuf::from("absent"); given];
        let error = dataset::load(pins.dataset(id).unwrap(), &paths).unwrap_err();
        assert_eq!(error.code, "DATASET_FILES_MISMATCH", "{id} with {given}");
        let first = &pins.dataset(id).unwrap().files[0].name;
        assert!(
            error.suggestion.contains(first.as_str()),
            "{}",
            error.suggestion
        );
    }
}

/// A run takes exactly its side's pairs: never a pair of the other side, whose sentences tuning
/// must not see.
#[test]
fn a_side_gives_exactly_its_own_pairs() {
    let paws = paws_loaded(
        vec![pair("dev-1", "A.", "B."), pair("dev-2", "C.", "D.")],
        vec![pair("test-1", "E.", "F.")],
    );
    let split = split_of(&["dev-1", "dev-2"], &["test-1"]);
    let ids = |pairs: Vec<Pair>| pairs.into_iter().map(|p| p.id).collect::<Vec<_>>();
    assert_eq!(
        ids(paws.pairs(&split, Side::Dev).unwrap()),
        ["dev-1", "dev-2"]
    );
    assert_eq!(ids(paws.pairs(&split, Side::HeldOut).unwrap()), ["test-1"]);

    let sets = tapaco::parse(&en(&[
        (3, 31, "Good day."),
        (3, 30, "Hello."),
        (3, 29, "Hi."),
        (8, 80, "I am tired."),
        (8, 81, "I'm tired."),
    ]))
    .unwrap();
    let tapaco = Loaded {
        files: Vec::new(),
        digest: DIGEST.into(),
        units: Units::Tapaco(sets),
    };
    let split = split_of(&["8"], &["3"]);
    let dev = tapaco.pairs(&split, Side::Dev).unwrap();
    assert_eq!(ids(dev), ["8"]);
    let held_out = tapaco.pairs(&split, Side::HeldOut).unwrap();
    assert_eq!(
        held_out,
        [Pair {
            id: "3".into(),
            a: "Hi.".into(),
            b: "Hello.".into(),
            kind: Kind::Paraphrase,
        }],
        "the set's two lowest sentence ids"
    );
}

/// A TaPaCo split that puts two sets sharing a sentence on different sides is refused, whatever
/// cut it: the check reads every sentence of every set, not only the pair's two.
#[test]
fn a_tapaco_split_with_a_sentence_on_both_sides_is_refused() {
    let sets = tapaco::parse(&en(&[
        (1, 1, "Hi there."),
        (1, 2, "Hello there."),
        (2, 3, "Good day."),
        (2, 4, "Greetings."),
        (2, 5, "hello, there"),
    ]))
    .unwrap();
    let loaded = Loaded {
        files: Vec::new(),
        digest: DIGEST.into(),
        units: Units::Tapaco(sets),
    };
    let error = loaded.check_no_leak(&split_of(&["1"], &["2"])).unwrap_err();
    assert_eq!(error.code, "SPLIT_LEAK");
    loaded.check_no_leak(&split_of(&["1", "2"], &[])).unwrap();
}
