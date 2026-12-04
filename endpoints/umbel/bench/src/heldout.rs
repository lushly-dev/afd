//! The durable record of held-out runs: `held-out-runs.jsonl`, committed and append-only (the
//! owner's decision 4 on #3697).
//!
//! A held-out run appends one line before it starts, so a run that stops part-way is recorded too.
//! The line holds the stamp and no figure: the commit, the binary's and the dataset's SHA-256, the
//! split version and whether per-question results were shown. Since the run refuses a dirty tree,
//! the next held-out run waits until that line is committed. A test holds each committed line's
//! SHA-256, so an earlier line cannot change without a visible change to the test.
//!
//! When any earlier run on a split version showed per-question results, every later report on that
//! version says it came after failures were read (the issue's rule 2). A marker in the cache
//! directory says the same before the line is committed.

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::Digest;

use crate::BenchError;

/// The `format` of a line.
pub const RUN_FORMAT: &str = "umbel-bench/held-out-run/1";

/// The file's path in the checkout this build came from.
pub fn runs_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("held-out-runs.jsonl")
}

/// One held-out run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeldOutRun {
    /// [`RUN_FORMAT`].
    pub format: String,
    /// The dataset's id.
    pub dataset: String,
    /// The split's version.
    pub split_version: u32,
    /// The command measured, such as `memory-recall`.
    pub command: String,
    /// The commit the benchmark ran at, with a clean tree.
    pub commit: String,
    /// The SHA-256 of the Umbel binary.
    pub binary_sha256: String,
    /// The SHA-256 of the dataset file.
    pub dataset_sha256: String,
    /// The model `fused` was asked of, by its id in `models.toml`. Absent for words alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Whether the run showed per-question results (`--show-failures`).
    pub show_failures: bool,
    /// When the run started, RFC 3339 in UTC.
    pub started_at: String,
}

/// Parses the file's text: one [`HeldOutRun`] a line, each ending in a newline.
pub fn parse(text: &str) -> Result<Vec<HeldOutRun>, BenchError> {
    if !text.is_empty() && !text.ends_with('\n') {
        return Err(invalid("the last line has no newline".to_owned()));
    }
    text.lines()
        .enumerate()
        .map(|(index, line)| {
            let run: HeldOutRun = serde_json::from_str(line)
                .map_err(|error| invalid(format!("line {}: {error}", index + 1)))?;
            if run.format != RUN_FORMAT {
                return Err(invalid(format!(
                    "line {}: format is not {RUN_FORMAT}",
                    index + 1
                )));
            }
            Ok(run)
        })
        .collect()
}

fn invalid(message: String) -> BenchError {
    BenchError::new(
        "HELD_OUT_RECORD_INVALID",
        format!("held-out-runs.jsonl: {message}"),
        "Restore the committed file: it is append-only, one line a run",
    )
}

/// Whether an earlier run on `dataset`'s split `version` showed per-question results.
pub fn failures_read(runs: &[HeldOutRun], dataset: &str, version: u32) -> bool {
    runs.iter()
        .any(|run| run.dataset == dataset && run.split_version == version && run.show_failures)
}

/// The line for `run`: its JSON and a newline.
pub fn line(run: &HeldOutRun) -> Result<String, BenchError> {
    let mut text = serde_json::to_string(run)
        .map_err(|error| invalid(format!("the line could not be written: {error}")))?;
    text.push('\n');
    Ok(text)
}

/// The SHA-256 of a line, its newline left out, as the record's test holds it.
pub fn line_sha256(line: &str) -> String {
    crate::hex(&sha2::Sha256::digest(
        line.trim_end_matches('\n').as_bytes(),
    ))
}

/// Appends `run` to the file at `path`, which must exist.
pub fn append(path: &Path, run: &HeldOutRun) -> Result<(), BenchError> {
    let unwritable = |error: std::io::Error| {
        BenchError::new(
            "HELD_OUT_RECORD_UNWRITABLE",
            format!("{} could not be appended to: {error}", path.display()),
            "Run held-out from the checkout the benchmark was built in",
        )
    };
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(path)
        .map_err(unwritable)?;
    file.write_all(line(run)?.as_bytes()).map_err(unwritable)
}

/// What [`begin`] gives a held-out run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Begun {
    /// Whether this run, an earlier line or the cache marker shows per-question results on the
    /// split version.
    pub after_failures_read: bool,
    /// The appended line's SHA-256, for the record's test.
    pub line_sha256: String,
}

/// Starts a held-out run: reads the committed runs from `text` (the file at `path`), appends
/// `run`'s line to that file and, when it shows failures, writes the cache marker at `marker`.
pub fn begin(
    text: &str,
    path: &Path,
    marker: &Path,
    run: &HeldOutRun,
) -> Result<Begun, BenchError> {
    begin_within(text, path, marker, &[], run)
}

/// [`begin`] for a split cut inside earlier versions: `earlier` names each of them, by version
/// and cache marker. Their held-out units hold this split's, so failures read on any of them
/// were read on this one too, and mark the run.
pub fn begin_within(
    text: &str,
    path: &Path,
    marker: &Path,
    earlier: &[(u32, PathBuf)],
    run: &HeldOutRun,
) -> Result<Begun, BenchError> {
    let runs = parse(text)?;
    let after_failures_read = run.show_failures
        || failures_read(&runs, &run.dataset, run.split_version)
        || marker.exists()
        || earlier.iter().any(|(version, marker)| {
            failures_read(&runs, &run.dataset, *version) || marker.exists()
        });
    append(path, run)?;
    let line = line(run)?;
    if run.show_failures {
        marker
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(marker, &line))
            .map_err(|error| {
                BenchError::new(
                    "REPORT_UNWRITABLE",
                    format!("{} could not be written: {error}", marker.display()),
                    "Make the cache directory writable",
                )
            })?;
    }
    Ok(Begun {
        after_failures_read,
        line_sha256: line_sha256(&line),
    })
}

/// The cache marker that says per-question results were shown on a split version.
pub fn marker_path(cache: &Path, version: u32) -> PathBuf {
    cache.join(format!("held-out-failures-read.v{version}"))
}
