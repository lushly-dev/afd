//! The dev and held-out split: cut once, before any tuning, and committed under `splits/`.
//!
//! Units that must stay on one side form a group, named by a group id: a LongMemEval abstention
//! question (`<base>_abs`) and its base question share the group `<base>`, since the two are worded
//! almost alike and tuning on one would inform the other. Each group's key is
//! `sha256("umbel-bench:<dataset>:v<version>:" + group)` as lowercase hex. The units are grouped by
//! a stratum, LongMemEval's `question_type`. Dev's total is shared among the strata in proportion
//! to their sizes by the largest-remainder method (ties to the larger stratum, then the stratum
//! name in ascending order), and each stratum gives dev its groups in ascending key order while
//! they fit in its share; a group that would overflow the share is held out, and the next is
//! tried. Every other unit is held out.
//!
//! A dataset whose authors publish their own dev and test files (PAWS-Wiki) is split by file
//! instead ([`by_files`]): every unit of the dev file is dev, and every unit of the test file is
//! held out.
//!
//! A smaller split can be cut inside an earlier version ([`Within`]): dev takes its units from the
//! earlier dev side only and held-out from the earlier held-out side only, each by the same rule
//! with the new version's keys, and every other unit is left out (the method's `leftOut`). A unit
//! never changes sides between versions, so tuning done on the earlier dev side cannot reach the
//! new held-out side. TaPaCo's version 2 is cut this way inside version 1.
//!
//! No sentence lies on both sides ([`check_no_shared_sentence`]): PAWS reuses source sentences
//! across pairs, and TaPaCo's sets that share a sentence form one group, as Perspectrum's claims
//! that share a text do.
//!
//! A split file holds unit ids, the SHA-256 of the dataset it was cut from and the method, and
//! nothing of the dataset's text. Changing it means a new version, never an edit: a test holds
//! each committed file's SHA-256.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::BenchError;

/// The `format` of a split file.
pub const SPLIT_FORMAT: &str = "umbel-bench/split/1";

/// A committed split: how it is cut and the file that was cut.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SplitSpec {
    /// The dataset's id in `datasets.toml`.
    pub dataset: &'static str,
    /// The split's version, the `v<n>` in its key and its file name.
    pub version: u32,
    /// How many units dev takes; the rest are held out.
    pub dev: usize,
    /// The field the split is stratified by, or `none`.
    pub stratify_by: &'static str,
    /// What a unit's group is, completing "where ..." in the method's `key`.
    pub group_rule: &'static str,
    /// For a split by file, the dev file and the held-out file; `None` for a cut by hash.
    pub by_files: Option<[&'static str; 2]>,
    /// For a split cut inside an earlier version, that version and how many units held-out
    /// takes; `None` for a split whose two sides cover the dataset.
    pub within: Option<Within>,
    /// The committed file's path, relative to the crate.
    pub path: &'static str,
    /// The committed file's text.
    pub committed: &'static str,
}

/// A split cut inside an earlier version of the same dataset's split: dev takes its units from
/// that version's dev side only, and held-out from its held-out side only, so a unit never moves
/// across sides between versions, and every unit left in neither side is left out of the
/// benchmark.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Within {
    /// The earlier version, which stays committed.
    pub earlier: &'static SplitSpec,
    /// How many units held-out takes.
    pub held_out: usize,
}

/// LongMemEval `longmemeval_s`, version 1: 100 dev and 400 held-out questions, stratified by
/// `question_type`.
pub const LONGMEMEVAL_S_V1: SplitSpec = SplitSpec {
    dataset: "longmemeval-s",
    version: 1,
    dev: 100,
    stratify_by: "question_type",
    group_rule: "a question's group is its id without the suffix `_abs`, so an abstention \
                 question and its base question share one key",
    by_files: None,
    within: None,
    path: "splits/longmemeval-s.v1.json",
    committed: include_str!("../splits/longmemeval-s.v1.json"),
};

/// PAWS-Wiki, labelled final, version 1: the authors' 8,000 dev pairs and 8,000 test pairs, the
/// test pairs held out.
pub const PAWS_WIKI_V1: SplitSpec = SplitSpec {
    dataset: "paws-wiki",
    version: 1,
    dev: 8000,
    stratify_by: "none",
    group_rule: "",
    by_files: Some(["dev.tsv", "test.tsv"]),
    within: None,
    path: "splits/paws-wiki.v1.json",
    committed: include_str!("../splits/paws-wiki.v1.json"),
};

/// The group rule of TaPaCo's splits.
const TAPACO_GROUP_RULE: &str = "a set's group is the smallest set id among the sets it shares a \
                                 sentence with, directly or through others (a sentence's letters \
                                 and digits, lowercased), so no sentence lies on both sides";

/// TaPaCo English, version 1: its 62,045 paraphrase sets in two halves, assigned by set, so a
/// split's haystack is about the size of the other's. Superseded by [`TAPACO_EN_V2`]: a whole
/// side does not run as mapped, and it stays committed for the record.
pub const TAPACO_EN_V1: SplitSpec = SplitSpec {
    dataset: "tapaco-en",
    version: 1,
    dev: 31022,
    stratify_by: "none",
    group_rule: TAPACO_GROUP_RULE,
    by_files: None,
    within: None,
    path: "splits/tapaco-en.v1.json",
    committed: include_str!("../splits/tapaco-en.v1.json"),
};

/// TaPaCo English, version 2: 8,000 sets a side, cut inside version 1, so that a side's
/// haystack is a third of the 23,680 ideas at which a capture of 64 passed the host's deadline
/// (the owner's decision on #3697, 2026-12-03; the slowdown is #4022).
pub const TAPACO_EN_V2: SplitSpec = SplitSpec {
    dataset: "tapaco-en",
    version: 2,
    dev: 8000,
    stratify_by: "none",
    group_rule: TAPACO_GROUP_RULE,
    by_files: None,
    within: Some(Within {
        earlier: &TAPACO_EN_V1,
        held_out: 8000,
    }),
    path: "splits/tapaco-en.v2.json",
    committed: include_str!("../splits/tapaco-en.v2.json"),
};

/// Perspectrum 1.0, version 1: its 907 claims in two halves. The authors' own split is not used:
/// 851 of the perspectives their test claims are labelled with are labelled on a train or dev claim
/// too (issue #4039).
pub const PERSPECTRUM_V1: SplitSpec = SplitSpec {
    dataset: "perspectrum",
    version: 1,
    dev: 453,
    stratify_by: "none",
    group_rule: "a claim's group is the smallest claim id among the claims it shares a text with, \
                 its own or a labelled perspective's, directly or through others (a text's \
                 letters and digits, lowercased), so no text lies on both sides",
    by_files: None,
    within: None,
    path: "splits/perspectrum.v1.json",
    committed: include_str!("../splits/perspectrum.v1.json"),
};

/// Every committed split.
pub const SPLITS: &[SplitSpec] = &[
    LONGMEMEVAL_S_V1,
    PAWS_WIKI_V1,
    TAPACO_EN_V1,
    TAPACO_EN_V2,
    PERSPECTRUM_V1,
];

/// The current split of `dataset`: its highest version.
pub fn current(dataset: &str) -> Result<&'static SplitSpec, BenchError> {
    SPLITS
        .iter()
        .filter(|spec| spec.dataset == dataset)
        .max_by_key(|spec| spec.version)
        .ok_or_else(|| {
            BenchError::new(
                "SPLIT_UNKNOWN",
                format!("no split is committed for dataset `{dataset}`"),
                "Add a SplitSpec for it to SPLITS in src/split.rs, with an empty file at its path, then \
                 run `umbel-bench split-cut --out <its path>`",
            )
        })
}

/// The committed split `spec` names, parsed, and checked against the earlier version it was cut
/// inside, if any ([`SplitFile::check_within`]).
pub fn committed(spec: &SplitSpec) -> Result<SplitFile, BenchError> {
    let split = SplitFile::parse(spec.committed)?;
    if let Some(within) = spec.within {
        split.check_within(
            &SplitFile::parse(within.earlier.committed)?,
            within.earlier.path,
        )?;
    } else if split.method.within.is_some() || split.method.left_out.is_some() {
        return Err(BenchError::new(
            "SPLIT_INVALID",
            format!("{} names an earlier version its spec does not", spec.path),
            "Restore the committed split file; a changed split is a new version",
        ));
    }
    Ok(split)
}

/// A split file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SplitFile {
    /// [`SPLIT_FORMAT`].
    pub format: String,
    /// The dataset's id.
    pub dataset: String,
    /// The split's version.
    pub version: u32,
    /// The SHA-256 of the dataset file the split was cut from.
    pub dataset_sha256: String,
    /// How the split was cut, in words a reader can redo.
    pub method: Method,
    /// Dev's unit ids, in ascending order.
    pub dev: Vec<String>,
    /// The held-out unit ids, in ascending order.
    pub held_out: Vec<String>,
}

/// How a split was cut.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Method {
    /// Each unit's key.
    pub key: String,
    /// The field the units are grouped by.
    pub stratify_by: String,
    /// How dev's total is shared among the strata.
    pub allocation: String,
    /// Which units of a stratum go to dev.
    pub selection: String,
    /// How many units dev holds.
    pub dev: usize,
    /// How many units are held out.
    pub held_out: usize,
    /// For a split cut inside an earlier version, that version's file; absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub within: Option<String>,
    /// For a split cut inside an earlier version, how many of the dataset's units lie in neither
    /// side; absent for a split whose sides cover the dataset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_out: Option<usize>,
}

/// One unit of a split: its id, its stratum and its group, the id its key is drawn from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unit {
    /// The unit's id, unique in the dataset.
    pub id: String,
    /// The value of the field the split is stratified by.
    pub stratum: String,
    /// The group the unit is assigned with; every unit of a group lands on one side.
    pub group: String,
}

impl Unit {
    /// A unit that is a group of its own.
    pub fn alone(id: impl Into<String>, stratum: impl Into<String>) -> Self {
        let id = id.into();
        Self {
            group: id.clone(),
            id,
            stratum: stratum.into(),
        }
    }
}

/// `sha256("umbel-bench:<dataset>:v<version>:" + id)`, as lowercase hex: the key of the group `id`.
pub fn assignment_key(dataset: &str, version: u32, id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("umbel-bench:{dataset}:v{version}:").as_bytes());
    hasher.update(id.as_bytes());
    crate::hex(&hasher.finalize())
}

fn method(spec: &SplitSpec, held_out: usize, left_out: usize) -> Method {
    if let Some([dev_file, held_out_file]) = spec.by_files {
        return Method {
            key: format!(
                "none: each unit's side is its file, the authors' {dev_file} or {held_out_file}"
            ),
            stratify_by: spec.stratify_by.to_owned(),
            allocation: format!(
                "every unit of {dev_file} is dev, and every unit of {held_out_file} is held out"
            ),
            selection: "a unit's id is its file's name without `.tsv`, a hyphen and the \
                        authors' id, such as `dev-1`; ids are listed in ascending order"
                .to_owned(),
            dev: spec.dev,
            held_out,
            within: None,
            left_out: None,
        };
    }
    if let Some(within) = spec.within {
        return Method {
            key: format!(
                "sha256(\"umbel-bench:{}:v{}:\" + group), as lowercase hex, where {}",
                spec.dataset, spec.version, spec.group_rule
            ),
            stratify_by: spec.stratify_by.to_owned(),
            allocation: format!(
                "cut inside version {} ({}): dev takes {} units from its dev side only and \
                 held-out {} units from its held-out side only, each side's total shared among \
                 the strata in proportion to their sizes by the largest-remainder method (ties \
                 go to the larger stratum, then to the stratum name in ascending order); every \
                 other unit of the dataset is left out",
                within.earlier.version, within.earlier.path, spec.dev, within.held_out
            ),
            selection: "on each side of the earlier version, in each stratum, groups are taken \
                        in ascending order of key, then group id, while they fit in its share; \
                        a group that would overflow the share is left out and the next is \
                        tried; ids are listed in ascending order"
                .to_owned(),
            dev: spec.dev,
            held_out,
            within: Some(within.earlier.path.to_owned()),
            left_out: Some(left_out),
        };
    }
    Method {
        key: format!(
            "sha256(\"umbel-bench:{}:v{}:\" + group), as lowercase hex, where {}",
            spec.dataset, spec.version, spec.group_rule
        ),
        stratify_by: spec.stratify_by.to_owned(),
        allocation: "dev's total shared among the strata in proportion to their sizes by the \
                     largest-remainder method; ties go to the larger stratum, then to the \
                     stratum name in ascending order"
            .to_owned(),
        selection: "in each stratum, groups go to dev in ascending order of key, then group id, \
                    while they fit in its share; a group that would overflow the share is held \
                    out and the next is tried; every other unit is held out; ids are listed in \
                    ascending order"
            .to_owned(),
        dev: spec.dev,
        held_out,
        within: None,
        left_out: None,
    }
}

/// Cuts the split `spec` names from `units` of the dataset file whose SHA-256 is
/// `dataset_sha256`.
///
/// It refuses an id that repeats, more dev units than the dataset holds, and a group whose units
/// lie in different strata, which no stratified cut could keep on one side. A split cut inside an
/// earlier version ([`Within`]) takes dev from that version's dev side and held-out from its
/// held-out side, and refuses an earlier version cut from other bytes or not covering `units`.
pub fn cut(
    spec: &SplitSpec,
    dataset_sha256: &str,
    units: &[Unit],
) -> Result<SplitFile, BenchError> {
    let mut seen = HashSet::new();
    let mut group_stratum: BTreeMap<&str, &str> = BTreeMap::new();
    for unit in units {
        if !seen.insert(unit.id.as_str()) {
            return Err(units_invalid(format!("unit id `{}` repeats", unit.id)));
        }
        let stratum = *group_stratum
            .entry(unit.group.as_str())
            .or_insert(unit.stratum.as_str());
        if stratum != unit.stratum {
            return Err(units_invalid(format!(
                "group `{}` holds units of the strata `{stratum}` and `{}`",
                unit.group, unit.stratum
            )));
        }
    }
    let all: Vec<&Unit> = units.iter().collect();
    let (mut dev, mut held_out, left_out) = match spec.within {
        None => {
            let (dev, held_out) = take(spec, &all, spec.dev)?;
            (dev, held_out, 0)
        }
        Some(within) => {
            let earlier = SplitFile::parse(within.earlier.committed)?;
            earlier.check_covers(
                dataset_sha256,
                &all.iter().map(|u| u.id.as_str()).collect::<Vec<_>>(),
            )?;
            let on = |side: &[String]| -> Vec<&Unit> {
                let side: HashSet<&str> = side.iter().map(String::as_str).collect();
                all.iter()
                    .copied()
                    .filter(|unit| side.contains(unit.id.as_str()))
                    .collect()
            };
            let (dev, _) = take(spec, &on(&earlier.dev), spec.dev)?;
            let (held_out, _) = take(spec, &on(&earlier.held_out), within.held_out)?;
            let left_out = units.len() - dev.len() - held_out.len();
            (dev, held_out, left_out)
        }
    };
    dev.sort();
    held_out.sort();
    Ok(SplitFile {
        format: SPLIT_FORMAT.to_owned(),
        dataset: spec.dataset.to_owned(),
        version: spec.version,
        dataset_sha256: dataset_sha256.to_owned(),
        method: method(spec, held_out.len(), left_out),
        dev,
        held_out,
    })
}

/// Takes `count` of `units` by the stratified rule: the total shared among the strata by the
/// largest-remainder method, and each stratum's groups taken in ascending order of key, then
/// group id, while they fit in its share. Returns the units taken and the rest.
fn take(
    spec: &SplitSpec,
    units: &[&Unit],
    count: usize,
) -> Result<(Vec<String>, Vec<String>), BenchError> {
    // Each stratum's groups: key, group id, member ids.
    let mut strata: BTreeMap<&str, BTreeMap<(String, &str), Vec<&str>>> = BTreeMap::new();
    for unit in units {
        let key = assignment_key(spec.dataset, spec.version, &unit.group);
        strata
            .entry(unit.stratum.as_str())
            .or_default()
            .entry((key, unit.group.as_str()))
            .or_default()
            .push(unit.id.as_str());
    }
    let total = units.len();
    if count > total {
        return Err(units_invalid(format!(
            "a side takes {count} units and {total} are there to take"
        )));
    }

    // Largest remainder: each stratum's floor, then one more to the largest remainders.
    let mut shares: Vec<(&str, usize, usize, usize)> = strata
        .iter()
        .map(|(name, groups)| {
            let size: usize = groups.values().map(Vec::len).sum();
            let exact = count * size;
            (*name, size, exact / total, exact % total)
        })
        .collect();
    let given: usize = shares.iter().map(|share| share.2).sum();
    shares.sort_by(|a, b| b.3.cmp(&a.3).then(b.1.cmp(&a.1)).then(a.0.cmp(b.0)));
    for share in shares.iter_mut().take(count - given) {
        share.2 += 1;
    }

    let mut taken_ids = Vec::with_capacity(count);
    let mut rest = Vec::with_capacity(total - count);
    for (name, _, share, _) in &shares {
        let mut taken = 0;
        for members in strata.get(name).map(BTreeMap::values).into_iter().flatten() {
            let side = if taken + members.len() <= *share {
                taken += members.len();
                &mut taken_ids
            } else {
                &mut rest
            };
            side.extend(members.iter().map(|id| (*id).to_owned()));
        }
        if taken != *share {
            return Err(units_invalid(format!(
                "stratum `{name}` gives {taken} units, not its share of {share}: its groups do \
                 not fit the share"
            )));
        }
    }
    Ok((taken_ids, rest))
}

/// The split `spec` names when the authors' files decide each unit's side: `dev` from the dev
/// file and `held_out` from the test file. It refuses an id that repeats, and a dev file whose
/// size is not the spec's.
pub fn by_files(
    spec: &SplitSpec,
    dataset_sha256: &str,
    dev: &[&str],
    held_out: &[&str],
) -> Result<SplitFile, BenchError> {
    let mut seen = HashSet::new();
    if let Some(id) = dev.iter().chain(held_out).find(|id| !seen.insert(**id)) {
        return Err(units_invalid(format!("unit id `{id}` repeats")));
    }
    if dev.len() != spec.dev {
        return Err(units_invalid(format!(
            "the dev file holds {} units, and the split says {}",
            dev.len(),
            spec.dev
        )));
    }
    let mut dev: Vec<String> = dev.iter().map(|id| (*id).to_owned()).collect();
    let mut held_out: Vec<String> = held_out.iter().map(|id| (*id).to_owned()).collect();
    dev.sort();
    held_out.sort();
    Ok(SplitFile {
        format: SPLIT_FORMAT.to_owned(),
        dataset: spec.dataset.to_owned(),
        version: spec.version,
        dataset_sha256: dataset_sha256.to_owned(),
        method: method(spec, held_out.len(), 0),
        dev,
        held_out,
    })
}

/// Refuses a split where one sentence lies on both sides: `dev` and `held_out` are the sentences
/// of each side's units, compared by [`crate::pairs::sentence_digest`].
pub fn check_no_shared_sentence<'a>(
    dev: impl IntoIterator<Item = &'a str>,
    held_out: impl IntoIterator<Item = &'a str>,
) -> Result<(), BenchError> {
    let dev: HashSet<[u8; 32]> = dev.into_iter().map(crate::pairs::sentence_digest).collect();
    let shared = held_out
        .into_iter()
        .filter(|text| dev.contains(&crate::pairs::sentence_digest(text)))
        .count();
    if shared > 0 {
        return Err(BenchError::new(
            "SPLIT_LEAK",
            format!("{shared} held-out sentences also appear on dev"),
            "Tuning on dev would inform held-out: cut a new split version that keeps every \
             sentence on one side",
        ));
    }
    Ok(())
}

fn units_invalid(message: String) -> BenchError {
    BenchError::new(
        "SPLIT_UNITS_INVALID",
        message,
        "Cut the split from the pinned dataset file",
    )
}

impl SplitFile {
    /// Parses a split file and checks its own shape ([`SplitFile::check_shape`]).
    pub fn parse(text: &str) -> Result<Self, BenchError> {
        let split: Self = serde_json::from_str(text).map_err(|error| {
            BenchError::new(
                "SPLIT_INVALID",
                format!("the split file could not be read: {error}"),
                "Restore the committed split file; a changed split is a new version",
            )
        })?;
        split.check_shape()?;
        Ok(split)
    }

    /// Checks what a split file holds by itself: its format, ids that repeat on neither side and
    /// appear on only one, and counts that match its method.
    pub fn check_shape(&self) -> Result<(), BenchError> {
        if self.format != SPLIT_FORMAT {
            return Err(split_invalid(format!(
                "format is `{}`, not `{SPLIT_FORMAT}`",
                self.format
            )));
        }
        let mut seen = HashSet::new();
        for id in self.dev.iter().chain(&self.held_out) {
            if !seen.insert(id.as_str()) {
                return Err(BenchError::new(
                    "SPLIT_OVERLAP",
                    format!("id `{id}` appears twice, on one side or on both"),
                    "Dev and held-out must be disjoint: cut a new split version",
                ));
            }
        }
        if self.dev.len() != self.method.dev || self.held_out.len() != self.method.held_out {
            return Err(split_invalid(format!(
                "it lists {} dev and {} held-out ids, and its method says {} and {}",
                self.dev.len(),
                self.held_out.len(),
                self.method.dev,
                self.method.held_out
            )));
        }
        Ok(())
    }

    /// Checks the split against a dataset file: cut from these bytes (`dataset_sha256`), and dev
    /// and held-out together hold exactly `ids`, or, for a split that leaves units out (its
    /// method's `leftOut`), only `ids` and every one but that many.
    pub fn check_covers(&self, dataset_sha256: &str, ids: &[&str]) -> Result<(), BenchError> {
        self.check_shape()?;
        if self.dataset_sha256 != dataset_sha256 {
            return Err(BenchError::new(
                "SPLIT_DIGEST_MISMATCH",
                format!(
                    "the split was cut from a dataset file with SHA-256 {}, not {dataset_sha256}",
                    self.dataset_sha256
                ),
                "Use the dataset file the split's pin names, or cut a new split version",
            ));
        }
        let split: HashSet<&str> = self
            .dev
            .iter()
            .chain(&self.held_out)
            .map(String::as_str)
            .collect();
        let dataset: HashSet<&str> = ids.iter().copied().collect();
        let missing = dataset.difference(&split).count();
        let extra = split.difference(&dataset).count();
        let left_out = self.method.left_out.unwrap_or(0);
        if missing != left_out || extra > 0 || dataset.len() != ids.len() {
            return Err(BenchError::new(
                "SPLIT_COVERAGE",
                format!(
                    "{missing} of the dataset's ids are in neither side where the split leaves \
                     out {left_out}, {extra} of the split's ids are not in the dataset, and the \
                     dataset has {} repeated ids",
                    ids.len() - dataset.len()
                ),
                "Cut a new split version from the pinned dataset file",
            ));
        }
        Ok(())
    }

    /// Checks a split cut inside `earlier` (its method's `within`): the same dataset bytes, every
    /// dev id on the earlier dev side and every held-out id on the earlier held-out side, so no
    /// unit has changed sides between the versions.
    pub fn check_within(&self, earlier: &SplitFile, earlier_path: &str) -> Result<(), BenchError> {
        let moved = |side: &[String], earlier_side: &[String]| {
            let earlier_side: HashSet<&str> = earlier_side.iter().map(String::as_str).collect();
            side.iter()
                .filter(|id| !earlier_side.contains(id.as_str()))
                .count()
        };
        let (dev, held_out) = (
            moved(&self.dev, &earlier.dev),
            moved(&self.held_out, &earlier.held_out),
        );
        let named = self.method.within.as_deref().unwrap_or("no version");
        let problem = if named != earlier_path {
            format!("the split names {named} as the version it was cut inside, not {earlier_path}")
        } else if self.dataset_sha256 != earlier.dataset_sha256 {
            format!(
                "the split was cut from a dataset file with SHA-256 {}, and {earlier_path} from {}",
                self.dataset_sha256, earlier.dataset_sha256
            )
        } else if dev > 0 || held_out > 0 {
            format!(
                "{dev} dev and {held_out} held-out ids are not on the same side of {earlier_path}"
            )
        } else {
            return Ok(());
        };
        Err(BenchError::new(
            "SPLIT_NOT_WITHIN",
            problem,
            "Restore the committed split file; a changed split is a new version",
        ))
    }

    /// The file's text: JSON indented with tabs, one id a line, and a final newline, as the
    /// repository's formatter leaves it.
    pub fn to_json(&self) -> Result<String, BenchError> {
        let mut out = Vec::new();
        let formatter = serde_json::ser::PrettyFormatter::with_indent(b"\t");
        let mut serializer = serde_json::Serializer::with_formatter(&mut out, formatter);
        self.serialize(&mut serializer)
            .map_err(|error| split_invalid(format!("the split could not be written: {error}")))?;
        let mut text = String::from_utf8(out)
            .map_err(|error| split_invalid(format!("the split could not be written: {error}")))?;
        text.push('\n');
        Ok(text)
    }
}

fn split_invalid(message: String) -> BenchError {
    BenchError::new(
        "SPLIT_INVALID",
        message,
        "Restore the committed split file; a changed split is a new version",
    )
}
