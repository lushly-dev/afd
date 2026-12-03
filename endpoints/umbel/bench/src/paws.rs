//! The loader for PAWS-Wiki, labelled final: the authors' `dev.tsv` and `test.tsv`.
//!
//! Each file is the authors' TSV layout: the header `id`, `sentence1`, `sentence2`, `label`, then
//! one tab-separated line a pair, with `label` 1 for a paraphrase and 0 for a distinct pair. The
//! ids count from 1 in each file, so a pair's unit id names its file: `dev-<id>` or `test-<id>`.
//! `sentence1` is side A, captured; `sentence2` is side B, matched.

use std::collections::HashSet;

use crate::BenchError;
use crate::pairs::{Kind, Pair};

/// The header line both files open with.
pub const HEADER: &str = "id\tsentence1\tsentence2\tlabel";

/// The pinned files, in `datasets.toml`'s order, with each one's id prefix and its side: the
/// authors' dev file is dev, and their test file is held out.
pub const FILES: [(&str, &str); 2] = [("dev.tsv", "dev"), ("test.tsv", "test")];

/// Parses one file's bytes, its pair ids prefixed with `prefix` (`dev` or `test`).
///
/// It refuses a file that is not the layout: another header, a line without four fields, an id
/// that is not a positive integer or repeats, a label other than 0 or 1, or an empty sentence.
pub fn parse(bytes: &[u8], prefix: &str) -> Result<Vec<Pair>, BenchError> {
    let text = std::str::from_utf8(bytes)
        .map_err(|error| shape(format!("the file is not UTF-8: {error}")))?;
    let Some(body) = text.strip_suffix('\n') else {
        return Err(shape("the last line has no newline".to_owned()));
    };
    let mut lines = body.split('\n');
    if lines.next() != Some(HEADER) {
        return Err(shape(format!(
            "the first line is not the header `{HEADER}`"
        )));
    }
    let mut ids = HashSet::new();
    let mut pairs = Vec::new();
    for (index, line) in lines.enumerate() {
        let at = index + 2;
        let fields: Vec<&str> = line.split('\t').collect();
        let [id, a, b, label] = fields.as_slice() else {
            return Err(shape(format!(
                "line {at} has {} fields, not 4",
                fields.len()
            )));
        };
        let numeric = id.parse::<u64>().ok().filter(|n| *n > 0);
        if numeric.is_none() || !ids.insert(*id) {
            return Err(shape(format!(
                "line {at}: id `{id}` is not a positive integer, or repeats"
            )));
        }
        let kind = match *label {
            "1" => Kind::Paraphrase,
            "0" => Kind::Distinct,
            other => {
                return Err(shape(format!("line {at}: label `{other}` is not 0 or 1")));
            }
        };
        if a.trim().is_empty() || b.trim().is_empty() {
            return Err(shape(format!("line {at}: a sentence is empty")));
        }
        pairs.push(Pair {
            id: format!("{prefix}-{id}"),
            a: (*a).to_owned(),
            b: (*b).to_owned(),
            kind,
        });
    }
    Ok(pairs)
}

fn shape(message: String) -> BenchError {
    BenchError::new(
        "DATASET_INVALID",
        format!("PAWS-Wiki: {message}"),
        "Make dev.tsv and test.tsv from the pinned Parquet files with the README's lines",
    )
}
