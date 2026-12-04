//! The gate a `fused` run passes first (records host specification, section 10), and how a
//! held-out run gets it: measured on dev with `store-records-eval`, kept in the cache directory,
//! and copied into the held-out workspace, where the host's own binding checks decide whether
//! `fused` is served.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::BenchError;
use crate::models::{CheckedModel, ModelPin};
use crate::run::{Side, Stamp};
use crate::split::{SplitFile, SplitSpec};

/// The `format` of a kept gate.
pub const GATE_FORMAT: &str = "umbel-bench/gate/1";

/// A dev side's gate: the host's own report and what it was measured on. Counts only.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GateRecord {
    /// [`GATE_FORMAT`].
    pub format: String,
    /// The dataset's id.
    pub dataset: String,
    /// The dataset's SHA-256.
    pub dataset_sha256: String,
    /// The split's version.
    pub split_version: u32,
    /// The model's id in `models.toml`.
    pub model: String,
    /// The model's digest.
    pub model_sha256: String,
    /// The commit the harness ran at, when it ran in a checkout.
    pub commit: Option<String>,
    /// The SHA-256 of the Umbel binary that measured it.
    pub binary_sha256: String,
    /// `store-records-eval`'s report, as the host wrote it.
    pub report: Value,
}

impl GateRecord {
    /// The record of a dev run on `spec` with `model`.
    pub fn new(spec: &SplitSpec, model: &ModelPin, stamp: &Stamp, report: Value) -> Self {
        Self {
            format: GATE_FORMAT.to_owned(),
            dataset: spec.dataset.to_owned(),
            dataset_sha256: stamp.dataset_sha256.clone(),
            split_version: spec.version,
            model: model.id.clone(),
            model_sha256: model.digest(),
            commit: stamp.commit.clone(),
            binary_sha256: stamp.binary_sha256.clone(),
            report,
        }
    }

    /// Refuses a record measured on another dataset, split version, model or Umbel binary. The host
    /// binds a report to the declaration and the lane's settings and not to its own ranking code, so
    /// a gate another build passed says nothing of this one.
    pub fn check(
        &self,
        spec: &SplitSpec,
        dataset_sha256: &str,
        model: &ModelPin,
        binary_sha256: &str,
    ) -> Result<(), BenchError> {
        let same = self.format == GATE_FORMAT
            && self.dataset == spec.dataset
            && self.dataset_sha256 == dataset_sha256
            && self.split_version == spec.version
            && self.model == model.id
            && self.model_sha256 == model.digest();
        if same && self.binary_sha256 == binary_sha256 {
            return Ok(());
        }
        if same {
            return Err(BenchError::new(
                "GATE_MISMATCH",
                "the kept gate was measured by another umbel-first-party binary",
                "Run the whole dev side again with this --umbel and --model, then held-out",
            ));
        }
        Err(BenchError::new(
            "GATE_MISMATCH",
            format!(
                "the kept gate is for {} v{} with {}, not this run's dataset, split and model",
                self.dataset, self.split_version, self.model
            ),
            "Run dev again with the same --dataset and --model, which measures the gate afresh",
        ))
    }
}

/// Where a split version's gate for `model` is kept.
pub fn gate_path(cache: &Path, version: u32, model: &ModelPin) -> PathBuf {
    cache
        .join("gates")
        .join(format!("v{version}-{}.json", model.id))
}

/// Writes `record` to `path`.
pub fn write(path: &Path, record: &GateRecord) -> Result<(), BenchError> {
    let unwritable = |error: String| {
        BenchError::new(
            "REPORT_UNWRITABLE",
            format!("{} could not be written: {error}", path.display()),
            "Make the cache directory writable, or set XDG_CACHE_HOME",
        )
    };
    let text = serde_json::to_string_pretty(record).map_err(|e| unwritable(e.to_string()))?;
    path.parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| std::fs::write(path, text + "\n"))
        .map_err(|error| unwritable(error.to_string()))
}

/// Reads the gate kept at `path`.
pub fn read(path: &Path) -> Result<GateRecord, BenchError> {
    let missing = |error: String| {
        BenchError::new(
            "GATE_NOT_MEASURED",
            format!("{} could not be read: {error}", path.display()),
            "Run the whole dev side with the same --dataset and --model first: it measures the \
             gate held-out is run with",
        )
    };
    let text = std::fs::read_to_string(path).map_err(|error| missing(error.to_string()))?;
    serde_json::from_str(&text).map_err(|error| missing(error.to_string()))
}

/// Where a run's gate comes from.
#[derive(Debug, Clone, Copy)]
pub enum GateSource<'a> {
    /// Measured in this run's workspace, with probes from the split's dev pairs.
    Measure(&'a SplitFile),
    /// The dev run's, copied into this run's workspace.
    Copied(&'a GateRecord),
}

impl<'a> GateSource<'a> {
    /// The gate for `side`: dev measures its own and held-out takes dev's, so held-out never makes
    /// a probes file.
    pub fn for_side(
        side: Side,
        split: &'a SplitFile,
        dev: Option<&'a GateRecord>,
    ) -> Result<Self, BenchError> {
        match (side, dev) {
            (Side::Dev, _) => Ok(Self::Measure(split)),
            (Side::HeldOut, Some(record)) => Ok(Self::Copied(record)),
            (Side::HeldOut, None) => Err(BenchError::new(
                "GATE_NOT_MEASURED",
                "a held-out run with --model needs the gate dev measured",
                "Run the whole dev side with the same --dataset and --model first",
            )),
        }
    }
}

/// The model a run is asked to serve `fused` with, and its gate.
#[derive(Debug, Clone, Copy)]
pub struct Meaning<'a> {
    /// The model.
    pub model: &'a CheckedModel,
    /// Its gate.
    pub gate: GateSource<'a>,
}
