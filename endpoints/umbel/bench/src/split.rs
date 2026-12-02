//! The dev and held-out split: cut once, before any tuning, and committed under `splits/`.
//!
//! Each unit's key is `sha256("umbel-bench:<dataset>:v<version>:" + id)` as lowercase hex. The
//! units are grouped by a stratum, LongMemEval's `question_type`. Dev's total is shared among the
//! strata in proportion to their sizes by the largest-remainder method (ties to the larger
//! stratum, then the stratum name in ascending order), and each stratum gives dev the units with
//! the smallest keys. Every other unit is held out.
//!
//! A split file holds unit ids, the SHA-256 of the dataset file it was cut from and the method,
//! and nothing of the dataset's text. Changing it means a new version, never an edit: a test
//! holds each committed file's SHA-256.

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
    /// The field the split is stratified by.
    pub stratify_by: &'static str,
    /// The committed file's path, relative to the crate.
    pub path: &'static str,
    /// The committed file's text.
    pub committed: &'static str,
}

/// LongMemEval `longmemeval_s`, version 1: 100 dev and 400 held-out questions, stratified by
/// `question_type`.
pub const LONGMEMEVAL_S_V1: SplitSpec = SplitSpec {
    dataset: "longmemeval-s",
    version: 1,
    dev: 100,
    stratify_by: "question_type",
    path: "splits/longmemeval-s.v1.json",
    committed: include_str!("../splits/longmemeval-s.v1.json"),
};

/// Every committed split.
pub const SPLITS: &[SplitSpec] = &[LONGMEMEVAL_S_V1];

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
}

/// `sha256("umbel-bench:<dataset>:v<version>:" + id)`, as lowercase hex.
pub fn assignment_key(dataset: &str, version: u32, id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("umbel-bench:{dataset}:v{version}:").as_bytes());
    hasher.update(id.as_bytes());
    crate::hex(&hasher.finalize())
}

fn method(spec: &SplitSpec, held_out: usize) -> Method {
    Method {
        key: format!(
            "sha256(\"umbel-bench:{}:v{}:\" + id), as lowercase hex",
            spec.dataset, spec.version
        ),
        stratify_by: spec.stratify_by.to_owned(),
        allocation: "dev's total shared among the strata in proportion to their sizes by the \
                     largest-remainder method; ties go to the larger stratum, then to the \
                     stratum name in ascending order"
            .to_owned(),
        selection: "in each stratum, the units with the smallest keys go to dev and the rest are \
                    held out; ids are listed in ascending order"
            .to_owned(),
        dev: spec.dev,
        held_out,
    }
}

/// Cuts the split `spec` names from `units`, each an id and its stratum, of the dataset file
/// whose SHA-256 is `dataset_sha256`.
pub fn cut(
    spec: &SplitSpec,
    dataset_sha256: &str,
    units: &[(String, String)],
) -> Result<SplitFile, BenchError> {
    let mut seen = HashSet::new();
    let mut strata: BTreeMap<&str, Vec<(String, &str)>> = BTreeMap::new();
    for (id, stratum) in units {
        if !seen.insert(id.as_str()) {
            return Err(BenchError::new(
                "SPLIT_UNITS_INVALID",
                format!("unit id `{id}` repeats"),
                "Cut the split from the pinned dataset file",
            ));
        }
        let key = assignment_key(spec.dataset, spec.version, id);
        strata
            .entry(stratum.as_str())
            .or_default()
            .push((key, id.as_str()));
    }
    let total = units.len();
    if spec.dev > total {
        return Err(BenchError::new(
            "SPLIT_UNITS_INVALID",
            format!("dev takes {} units and the dataset has {total}", spec.dev),
            "Cut the split from the pinned dataset file",
        ));
    }

    // Largest remainder: each stratum's floor, then one more to the largest remainders.
    let mut shares: Vec<(&str, usize, usize, usize)> = strata
        .iter()
        .map(|(name, members)| {
            let exact = spec.dev * members.len();
            (*name, members.len(), exact / total, exact % total)
        })
        .collect();
    let given: usize = shares.iter().map(|share| share.2).sum();
    shares.sort_by(|a, b| b.3.cmp(&a.3).then(b.1.cmp(&a.1)).then(a.0.cmp(b.0)));
    for share in shares.iter_mut().take(spec.dev - given) {
        share.2 += 1;
    }

    let mut dev = Vec::with_capacity(spec.dev);
    let mut held_out = Vec::with_capacity(total - spec.dev);
    for (name, _, take, _) in &shares {
        let mut members = strata.get(name).cloned().unwrap_or_default();
        members.sort();
        for (index, (_, id)) in members.into_iter().enumerate() {
            if index < *take {
                dev.push(id.to_owned());
            } else {
                held_out.push(id.to_owned());
            }
        }
    }
    dev.sort();
    held_out.sort();
    Ok(SplitFile {
        format: SPLIT_FORMAT.to_owned(),
        dataset: spec.dataset.to_owned(),
        version: spec.version,
        dataset_sha256: dataset_sha256.to_owned(),
        method: method(spec, held_out.len()),
        dev,
        held_out,
    })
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
    /// and held-out together hold exactly `ids`.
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
        if missing > 0 || extra > 0 || dataset.len() != ids.len() {
            return Err(BenchError::new(
                "SPLIT_COVERAGE",
                format!(
                    "{missing} of the dataset's ids are in neither side, {extra} of the split's \
                     ids are not in the dataset, and the dataset has {} repeated ids",
                    ids.len() - dataset.len()
                ),
                "Cut a new split version from the pinned dataset file",
            ));
        }
        Ok(())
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
