//! Labelled pairs to a `store-records-eval` probes file (`schemas/record-probes.v1.json`, records
//! host specification, section 10).
//!
//! Shared by the deployer's run over their own labelled pairs (issue #3698) and the benchmark's
//! `fused` slice (issue #4038). Everything here is pure: it reads pairs and a map from each pair
//! member's own id to the record the store holds for it, and builds the file. The caller captures
//! the records and keeps the file where it belongs.
//!
//! - A probe is one labelled probe statement: the pairs that share a probe id, in the order the
//!   probe first appears. Its `id` is that probe id and its `text` the probe's statement.
//! - `duplicates` are the records of the candidates labelled `same`, sorted and without repeats.
//!   A probe with none is still a probe: it counts for leaks, not for `n`.
//! - `self` is the probe's own record when the store holds one (the map names it), else `null`.
//!   It is passed as `exclude`, so a duplicate that is the probe's own record could never be
//!   found; such a duplicate is dropped and counted ([`ProbeCounts::duplicates_self`]).
//! - A candidate labelled `same` that the map does not name was never stored (the capture refused
//!   it, say), so it cannot be found either: it is dropped and counted
//!   ([`ProbeCounts::duplicates_unmapped`]).
//! - `reader` is `null`, the space's person.
//!
//! The counts carry no text and no id, so they can be printed.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::{Value, json};

use crate::BenchError;
use crate::pins::refuse_inside_git_checkout;

/// The most probes a file holds (section 10).
pub const MAX_PROBES: usize = 5000;
/// The most duplicates a probe holds.
pub const MAX_DUPLICATES: usize = 64;
/// The most characters a probe's id holds.
pub const MAX_PROBE_ID_CHARS: usize = 128;
/// The most bytes a record id holds: the schema counts characters and `store-records-eval`
/// bytes, and bytes are never fewer.
pub const MAX_RECORD_ID_BYTES: usize = 512;
/// The most bytes a probe's text holds, counted as `MAX_RECORD_ID_BYTES` is.
pub const MAX_TEXT_BYTES: usize = 16_384;

/// The labels a pair may carry, as phase 0 of the Ideas plan labelled them.
pub const LABELS: [&str; 3] = ["same", "related", "distinct"];

/// One labelled pair: a probe statement, one candidate it was set against, and whether the two are
/// the same statement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LabelledPair {
    /// The probe's own id, before capture.
    pub probe: String,
    /// The probe's statement.
    pub text: String,
    /// The candidate's own id, before capture.
    pub candidate: String,
    /// Whether the pair is labelled `same`.
    pub same: bool,
}

/// Where the probes are scored: `store-records-eval`'s `space`, `plugin` and `kind`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    /// The space.
    pub space: String,
    /// The plugin instance.
    pub plugin: String,
    /// The declared record kind.
    pub kind: String,
}

/// What the conversion did, in counts only.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeCounts {
    /// Labelled pairs read.
    pub pairs: usize,
    /// Probes written.
    pub probes: usize,
    /// Probes written with at least one duplicate: the report's `n`.
    pub with_duplicate: usize,
    /// Probes whose own record the map names, written with `self`.
    pub with_self: usize,
    /// Candidates labelled `same` that the map does not name, dropped.
    pub duplicates_unmapped: usize,
    /// Candidates labelled `same` whose record is the probe's own, dropped.
    pub duplicates_self: usize,
    /// Probes that had a candidate labelled `same` and lost every one to the two drops above.
    pub probes_lost_duplicates: usize,
}

/// The probes file and its counts.
#[derive(Debug, Clone, PartialEq)]
pub struct Converted {
    /// The file, valid against `schemas/record-probes.v1.json`.
    pub file: Value,
    /// What the conversion did.
    pub counts: ProbeCounts,
}

fn invalid(message: impl Into<String>) -> BenchError {
    BenchError::new(
        "PAIRS_INVALID",
        message,
        "Fix the pairs file or the record map so every probe and record id is 1 to its limit of \
         characters with no control character, and run again",
    )
}

/// `^[a-z][a-z0-9-]{0,62}$`, the probes schema's pattern for a space, plugin or kind.
fn schema_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && name.len() <= 63
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// A probe id is counted in characters, as the schema and `store-records-eval` both count it.
fn check_probe_id(id: &str) -> Result<(), BenchError> {
    let chars = id.chars().count();
    if chars == 0 || chars > MAX_PROBE_ID_CHARS || id.chars().any(char::is_control) {
        return Err(invalid(format!(
            "a probe id is empty, longer than {MAX_PROBE_ID_CHARS} characters or holds a control \
             character"
        )));
    }
    Ok(())
}

/// A record id is counted in bytes, as `store-records-eval` counts it.
fn check_record_id(id: &str) -> Result<(), BenchError> {
    if id.is_empty() || id.len() > MAX_RECORD_ID_BYTES || id.chars().any(char::is_control) {
        return Err(invalid(format!(
            "a record id is empty, longer than {MAX_RECORD_ID_BYTES} bytes or holds a control \
             character"
        )));
    }
    Ok(())
}

/// Builds the probes file for `target` from `pairs`, with `records` mapping each probe's and
/// candidate's own id to its stored record id.
///
/// Refused (`PAIRS_INVALID`, naming no text and no id) when there are no pairs, more than
/// [`MAX_PROBES`] probes, a probe whose pairs give it two texts, or an id or text outside the
/// probes schema's limits.
pub fn probes_file(
    pairs: &[LabelledPair],
    records: &BTreeMap<String, String>,
    target: &Target,
) -> Result<Converted, BenchError> {
    struct Probe<'a> {
        text: &'a str,
        same: Vec<&'a str>,
    }
    for (what, name) in [
        ("space", &target.space),
        ("plugin", &target.plugin),
        ("kind", &target.kind),
    ] {
        if !schema_name(name) {
            return Err(BenchError::new(
                "PAIRS_INVALID",
                format!("the {what} `{name}` is not a lowercase name"),
                "Pass a name of 1 to 63 characters: a lowercase letter, then lowercase letters, \
                 digits and hyphens",
            ));
        }
    }
    if pairs.is_empty() {
        return Err(invalid("the pairs file holds no labelled pair"));
    }
    let mut order: Vec<&str> = Vec::new();
    let mut by_probe: BTreeMap<&str, Probe<'_>> = BTreeMap::new();
    for pair in pairs {
        check_probe_id(&pair.probe)?;
        if pair.text.is_empty() || pair.text.len() > MAX_TEXT_BYTES {
            return Err(invalid(format!(
                "a probe's text is empty or longer than {MAX_TEXT_BYTES} bytes"
            )));
        }
        let probe = by_probe.entry(pair.probe.as_str()).or_insert_with(|| {
            order.push(pair.probe.as_str());
            Probe {
                text: pair.text.as_str(),
                same: Vec::new(),
            }
        });
        if probe.text != pair.text {
            return Err(invalid(
                "two pairs of one probe give it different texts; a probe id names one statement",
            ));
        }
        if pair.same {
            probe.same.push(pair.candidate.as_str());
        }
    }
    if order.len() > MAX_PROBES {
        return Err(invalid(format!(
            "the pairs name {} probes; a probes file holds at most {MAX_PROBES}",
            order.len()
        )));
    }
    let mut counts = ProbeCounts {
        pairs: pairs.len(),
        probes: order.len(),
        ..ProbeCounts::default()
    };
    let mut out = Vec::with_capacity(order.len());
    for id in order {
        let probe = &by_probe[id];
        let own = records.get(id);
        if let Some(own) = own {
            check_record_id(own)?;
            counts.with_self += 1;
        }
        let mut duplicates = BTreeSet::new();
        for candidate in &probe.same {
            match records.get(*candidate) {
                None => counts.duplicates_unmapped += 1,
                Some(record) if Some(record) == own => counts.duplicates_self += 1,
                Some(record) => {
                    check_record_id(record)?;
                    duplicates.insert(record.as_str());
                }
            }
        }
        if duplicates.len() > MAX_DUPLICATES {
            return Err(invalid(format!(
                "a probe has {} duplicates; a probe holds at most {MAX_DUPLICATES}",
                duplicates.len()
            )));
        }
        if duplicates.is_empty() {
            if !probe.same.is_empty() {
                counts.probes_lost_duplicates += 1;
            }
        } else {
            counts.with_duplicate += 1;
        }
        out.push(json!({
            "id": id,
            "text": probe.text,
            "duplicates": duplicates.into_iter().collect::<Vec<_>>(),
            "self": own,
            "reader": null,
        }));
    }
    Ok(Converted {
        file: json!({
            "version": 1,
            "space": target.space,
            "plugin": target.plugin,
            "kind": target.kind,
            "probes": out,
        }),
        counts,
    })
}

/// Reads labelled pairs in the format of phase 0 of the Ideas plan
/// (`docs/features/complete/ideas/prototype/match.py`): one JSON object a line, with `pair` as
/// `<probe id>:<candidate id>`, `a` the probe's statement, `label` one of [`LABELS`] or `null`,
/// and `stratum`. Every line needs `pair` and `a`; a pair with a `null` or absent label was not
/// labelled and is skipped. With `stratum`, only
/// the pairs of that stratum are read.
///
/// Returns the pairs and how many unlabelled ones were skipped. Refused (`PAIRS_INVALID`, naming
/// the line, never its text) on a line that is not that shape.
pub fn read_phase0_pairs(
    text: &str,
    stratum: Option<&str>,
) -> Result<(Vec<LabelledPair>, usize), BenchError> {
    let mut pairs = Vec::new();
    let mut unlabelled = 0;
    for (index, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let line_no = index + 1;
        let bad = |what: &str| invalid(format!("line {line_no} of the pairs file {what}"));
        let row: Value = serde_json::from_str(line).map_err(|_| bad("is not one JSON object"))?;
        if !row.is_object() {
            return Err(bad("is not one JSON object"));
        }
        let pair = row
            .get("pair")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("has no `pair` string"))?;
        let (probe, candidate) = pair
            .split_once(':')
            .filter(|(probe, candidate)| !probe.is_empty() && !candidate.is_empty())
            .ok_or_else(|| bad("has a `pair` that is not `<probe id>:<candidate id>`"))?;
        let statement = row
            .get("a")
            .and_then(Value::as_str)
            .ok_or_else(|| bad("has no `a` string, the probe's statement"))?;
        if let Some(wanted) = stratum {
            let got = row
                .get("stratum")
                .and_then(Value::as_str)
                .ok_or_else(|| bad("has no `stratum` string"))?;
            if got != wanted {
                continue;
            }
        }
        let label = match row.get("label") {
            None | Some(Value::Null) => {
                unlabelled += 1;
                continue;
            }
            Some(Value::String(label)) if LABELS.contains(&label.as_str()) => label.as_str(),
            Some(_) => {
                return Err(bad(
                    "has a `label` other than same, related, distinct or null",
                ));
            }
        };
        pairs.push(LabelledPair {
            probe: probe.to_owned(),
            text: statement.to_owned(),
            candidate: candidate.to_owned(),
            same: label == "same",
        });
    }
    Ok((pairs, unlabelled))
}

/// Reads a record map: one JSON object from each own id to its record id.
pub fn read_record_map(text: &str) -> Result<BTreeMap<String, String>, BenchError> {
    serde_json::from_str(text).map_err(|_| {
        invalid("the record map is not one JSON object of own ids to record id strings")
    })
}

/// The refusal for a `what` that lies inside a git checkout.
fn checkout_refusal(what: &str) -> BenchError {
    BenchError::new(
        "PRIVATE_INSIDE_CHECKOUT",
        format!("the {what} is inside a git checkout, where it could be committed"),
        "Keep labelled pairs, record maps and probes files in a private directory outside \
         every git checkout, and pass their paths",
    )
}

/// Refuses a path inside a git checkout, where a deployer's pairs or probes could be committed.
/// `path` must exist.
fn outside_checkout(path: &Path, what: &str) -> Result<PathBuf, BenchError> {
    refuse_inside_git_checkout(path).map_err(|error| {
        if error.code == "DATASET_INSIDE_CHECKOUT" {
            checkout_refusal(what)
        } else {
            BenchError::new(
                "PRIVATE_NOT_FOUND",
                format!("the {what} could not be opened"),
                "Pass the path of an existing file or directory",
            )
        }
    })
}

fn read_text(path: &Path, what: &str) -> Result<String, BenchError> {
    let path = outside_checkout(path, what)?;
    std::fs::read_to_string(&path).map_err(|_| {
        BenchError::new(
            "PRIVATE_NOT_FOUND",
            format!("the {what} could not be read as UTF-8 text"),
            "Pass the path of a readable UTF-8 file",
        )
    })
}

/// `probes-write`: reads phase 0's labelled pairs (`pairs`) and a record map (`records`), and
/// writes the probes file to `out`, readable by its owner only on Unix. Every path must lie
/// outside a git checkout (`PRIVATE_INSIDE_CHECKOUT`), and `out`'s directory must exist. Returns
/// the counts, which hold no text and no id.
pub fn write_phase0(
    pairs: &Path,
    records: &Path,
    out: &Path,
    target: &Target,
    stratum: Option<&str>,
) -> Result<Value, BenchError> {
    let (read, unlabelled) = read_phase0_pairs(&read_text(pairs, "pairs file")?, stratum)?;
    let map = read_record_map(&read_text(records, "record map")?)?;
    let converted = probes_file(&read, &map, target)?;
    let parent = match out.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    // `refuse_inside_git_checkout` looks above the path it is given, which is right for a file;
    // the directory a file will be written into is checked itself too.
    let canonical = outside_checkout(parent, "probes file's directory")?;
    let given = std::path::absolute(parent).unwrap_or_else(|_| canonical.clone());
    if [&given, &canonical]
        .iter()
        .any(|dir| dir.join(".git").exists())
    {
        return Err(checkout_refusal("probes file's directory"));
    }
    if out
        .symlink_metadata()
        .is_ok_and(|meta| meta.file_type().is_symlink())
    {
        return Err(BenchError::new(
            "PROBES_UNWRITABLE",
            "the probes file's path is a symbolic link, which could lead into a git checkout",
            "Pass the path of a regular file, or of one that does not exist yet",
        ));
    }
    let mut text = serde_json::to_string_pretty(&converted.file).map_err(|_| {
        BenchError::new(
            "PROBES_UNWRITABLE",
            "the probes file could not be serialised",
            "Report this as a bug",
        )
    })?;
    text.push('\n');
    write_private(out, text.as_bytes()).map_err(|_| {
        BenchError::new(
            "PROBES_UNWRITABLE",
            "the probes file could not be written",
            "Choose a writable path for --out",
        )
    })?;
    Ok(json!({ "counts": converted.counts, "unlabelled": unlabelled }))
}

#[cfg(unix)]
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    file.write_all(bytes)
}

#[cfg(not(unix))]
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::write(path, bytes)
}
