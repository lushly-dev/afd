//! A pinned dataset, loaded from its checked files, and its split: cut afresh, or checked.

use std::collections::HashSet;
use std::path::PathBuf;

use crate::BenchError;
use crate::longmemeval::{self, Question};
use crate::pairs::Pair;
use crate::perspectrum::{self, Perspectrum};
use crate::pins::{DatasetPin, VerifiedFile, dataset_digest, read_verified};
use crate::split::{self, SplitFile, SplitSpec, Unit};
use crate::tapaco::{self, Set};
use crate::{paws, run::Side};

/// A dataset's units, as its loader reads them.
#[derive(Debug, Clone)]
pub enum Units {
    /// LongMemEval: questions, each with its own haystack.
    LongMemEval(Vec<Question>),
    /// PAWS-Wiki: the pairs of the authors' dev file, then of their test file.
    Paws {
        /// The pairs of `dev.tsv`.
        dev: Vec<Pair>,
        /// The pairs of `test.tsv`.
        test: Vec<Pair>,
    },
    /// TaPaCo: paraphrase sets.
    Tapaco(Vec<Set>),
    /// Perspectrum: claims and the pool of perspectives they are labelled with.
    Perspectrum(Perspectrum),
}

/// A loaded dataset: its files, its digest and its units.
#[derive(Debug, Clone)]
pub struct Loaded {
    /// The files, checked against their pins, in `datasets.toml`'s order.
    pub files: Vec<VerifiedFile>,
    /// [`DatasetPin::digest`] of the files read.
    pub digest: String,
    /// The units.
    pub units: Units,
}

/// Checks each of `paths` against its pin (in `datasets.toml`'s order) and parses the dataset.
/// It refuses a number of paths other than the dataset's files, a dataset with no loader and a
/// file whose unit count is not its pin's.
pub fn load(dataset: &DatasetPin, paths: &[PathBuf]) -> Result<Loaded, BenchError> {
    if paths.len() != dataset.files.len() {
        let names: Vec<&str> = dataset
            .files
            .iter()
            .map(|file| file.name.as_str())
            .collect();
        return Err(BenchError::new(
            "DATASET_FILES_MISMATCH",
            format!(
                "{} files were given, and `{}` pins {}",
                paths.len(),
                dataset.id,
                dataset.files.len()
            ),
            format!(
                "Give one path for each file, in this order: {}",
                names.join(", ")
            ),
        ));
    }
    let mut files = Vec::with_capacity(paths.len());
    let mut bytes = Vec::with_capacity(paths.len());
    for (pin, path) in dataset.files.iter().zip(paths) {
        let (verified, read) = read_verified(path, pin)?;
        files.push(verified);
        bytes.push(read);
    }
    let units = match (dataset.id.as_str(), bytes.as_slice()) {
        ("longmemeval-s", [file]) => Units::LongMemEval(longmemeval::parse(file)?),
        ("paws-wiki", [dev, test]) => Units::Paws {
            dev: paws::parse(dev, paws::FILES[0].1)?,
            test: paws::parse(test, paws::FILES[1].1)?,
        },
        ("tapaco-en", [file]) => Units::Tapaco(tapaco::parse(file)?),
        ("perspectrum", [claims, pool]) => Units::Perspectrum(perspectrum::parse(claims, pool)?),
        (other, _) => {
            return Err(BenchError::new(
                "DATASET_NO_LOADER",
                format!("dataset `{other}` is pinned but has no loader"),
                "Use longmemeval-s, paws-wiki, tapaco-en or perspectrum",
            ));
        }
    };
    let loaded = Loaded {
        digest: dataset_digest(
            dataset
                .files
                .iter()
                .zip(&files)
                .map(|(pin, file)| (pin.name.as_str(), file.sha256.as_str())),
        ),
        files,
        units,
    };
    let count = loaded.ids().len();
    if count != dataset.units {
        return Err(BenchError::new(
            "DATASET_INVALID",
            format!(
                "the files hold {count} units, and the pin says {}",
                dataset.units
            ),
            "Fix `units` in datasets.toml together with the files' pins",
        ));
    }
    Ok(loaded)
}

impl Loaded {
    /// Every unit's id: a question's, a PAWS pair's, a TaPaCo set's or a Perspectrum claim's.
    pub fn ids(&self) -> Vec<&str> {
        match &self.units {
            Units::LongMemEval(questions) => questions
                .iter()
                .map(|question| question.question_id.as_str())
                .collect(),
            Units::Paws { dev, test } => dev.iter().chain(test).map(|p| p.id.as_str()).collect(),
            Units::Tapaco(sets) => sets.iter().map(|set| set.id.as_str()).collect(),
            Units::Perspectrum(data) => data.claims.iter().map(|c| c.id.as_str()).collect(),
        }
    }

    /// A fresh cut of the split `spec` names, refused when a sentence lies on both sides.
    pub fn cut(&self, spec: &SplitSpec) -> Result<SplitFile, BenchError> {
        let split = match &self.units {
            Units::LongMemEval(questions) => {
                let units: Vec<Unit> = questions
                    .iter()
                    .map(|question| Unit {
                        group: longmemeval::split_group(&question.question_id).to_owned(),
                        id: question.question_id.clone(),
                        stratum: question.question_type.clone(),
                    })
                    .collect();
                split::cut(spec, &self.digest, &units)?
            }
            Units::Paws { dev, test } => {
                let ids = |pairs: &[Pair]| pairs.iter().map(|p| p.id.clone()).collect::<Vec<_>>();
                let (dev, test) = (ids(dev), ids(test));
                let dev: Vec<&str> = dev.iter().map(String::as_str).collect();
                let test: Vec<&str> = test.iter().map(String::as_str).collect();
                split::by_files(spec, &self.digest, &dev, &test)?
            }
            Units::Tapaco(sets) => {
                let groups = tapaco::groups(sets);
                let units: Vec<Unit> = sets
                    .iter()
                    .map(|set| Unit {
                        group: groups[&set.id].clone(),
                        id: set.id.clone(),
                        stratum: "all".to_owned(),
                    })
                    .collect();
                split::cut(spec, &self.digest, &units)?
            }
            Units::Perspectrum(data) => {
                let groups = data.groups();
                let units: Vec<Unit> = data
                    .claims
                    .iter()
                    .map(|claim| Unit {
                        group: groups[&claim.id].clone(),
                        id: claim.id.clone(),
                        stratum: "all".to_owned(),
                    })
                    .collect();
                split::cut(spec, &self.digest, &units)?
            }
        };
        self.check_no_leak(&split)?;
        Ok(split)
    }

    /// Checks `split` against this dataset: cut from these files, covering exactly their units,
    /// and with no sentence on both sides.
    pub fn check(&self, split: &SplitFile) -> Result<(), BenchError> {
        split.check_covers(&self.digest, &self.ids())?;
        self.check_no_leak(split)
    }

    /// Refuses `split` when a sentence of a dev unit is also a sentence of a held-out unit. A
    /// LongMemEval question's haystack is its own, so the others are checked:
    /// a pair's two sides, a set's sentences, and a claim with its perspectives.
    pub fn check_no_leak(&self, split: &SplitFile) -> Result<(), BenchError> {
        let dev: HashSet<&str> = split.dev.iter().map(String::as_str).collect();
        let held_out: HashSet<&str> = split.held_out.iter().map(String::as_str).collect();
        let sentences = |side: &HashSet<&str>| -> Vec<&str> {
            match &self.units {
                Units::LongMemEval(_) => Vec::new(),
                Units::Paws { dev, test } => dev
                    .iter()
                    .chain(test)
                    .filter(|pair| side.contains(pair.id.as_str()))
                    .flat_map(|pair| [pair.a.as_str(), pair.b.as_str()])
                    .collect(),
                Units::Tapaco(sets) => sets
                    .iter()
                    .filter(|set| side.contains(set.id.as_str()))
                    .flat_map(|set| set.sentences.iter().map(|(_, text)| text.as_str()))
                    .collect(),
                Units::Perspectrum(data) => data
                    .side(side)
                    .into_iter()
                    .flat_map(|claim| data.texts(claim))
                    .collect(),
            }
        };
        split::check_no_shared_sentence(sentences(&dev), sentences(&held_out))
    }

    /// The pairs of `side` for the pair datasets, in file order (PAWS-Wiki's dev file, then its
    /// test file; TaPaCo's sets in ascending id); `None` for the others.
    pub fn pairs(&self, split: &SplitFile, side: Side) -> Option<Vec<Pair>> {
        let chosen: HashSet<&str> = match side {
            Side::Dev => &split.dev,
            Side::HeldOut => &split.held_out,
        }
        .iter()
        .map(String::as_str)
        .collect();
        match &self.units {
            Units::LongMemEval(_) | Units::Perspectrum(_) => None,
            Units::Paws { dev, test } => Some(
                dev.iter()
                    .chain(test)
                    .filter(|pair| chosen.contains(pair.id.as_str()))
                    .cloned()
                    .collect(),
            ),
            Units::Tapaco(sets) => Some(
                sets.iter()
                    .filter(|set| chosen.contains(set.id.as_str()))
                    .map(Set::pair)
                    .collect(),
            ),
        }
    }
}
