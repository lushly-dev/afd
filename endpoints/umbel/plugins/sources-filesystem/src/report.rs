//! What a result may say: totals for everything, ids only for what the caller can read, paths
//! only to a person at the command line.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use umbel_sdk::{Cx, HostError};
use umbel_store::MAX_DOC_EXISTS_LOOKUP;

/// The most ids a result lists per collection; the rest are counted.
pub(crate) const LISTED: usize = 100;
/// The most paths a result lists to a person at the command line.
pub(crate) const LISTED_PATHS: usize = 100;

/// A person at the command line: the one caller who can read the files anyway.
pub(crate) fn is_person_at_cli(cx: &Cx) -> bool {
    let call = cx.call();
    call.interface == "cli" && call.actor_kind == "human"
}

/// Keep the caller's reader filter on every batch, including the last partial one.
pub(crate) fn readable(
    cx: &Cx,
    space: &str,
    ids: impl Iterator<Item = String>,
) -> Result<BTreeSet<String>, HostError> {
    let mut result = BTreeSet::new();
    let mut batch = Vec::new();
    for id in ids {
        batch.push(id);
        if batch.len() == MAX_DOC_EXISTS_LOOKUP {
            result.extend(cx.doc_exists(space, &batch)?);
            batch.clear();
        }
    }
    if !batch.is_empty() {
        result.extend(cx.doc_exists(space, &batch)?);
    }
    Ok(result)
}

/// The ids of changed documents the caller can read, and how many more there are.
#[derive(Debug, Default)]
pub(crate) struct Changes {
    listed: Vec<(String, &'static str)>,
    more: usize,
}

impl Changes {
    pub(crate) fn add(&mut self, id: &str, change: &'static str) {
        if self.listed.len() < LISTED {
            self.listed.push((id.to_owned(), change));
        } else {
            self.more += 1;
        }
    }

    pub(crate) fn json(&self) -> (Value, usize) {
        let listed = self
            .listed
            .iter()
            .map(|(id, change)| json!({ "id": id, "change": change }))
            .collect();
        (Value::Array(listed), self.more)
    }
}

/// Files that were not turned into documents, by the warning code that says why.
#[derive(Debug, Default)]
pub(crate) struct Skips {
    reasons: BTreeMap<String, usize>,
    paths: Vec<String>,
}

impl Skips {
    pub(crate) fn add(&mut self, code: &str, path: &str) {
        *self.reasons.entry(code.to_owned()).or_default() += 1;
        if self.paths.len() < LISTED_PATHS {
            self.paths.push(path.to_owned());
        }
    }

    pub(crate) fn total(&self) -> usize {
        self.reasons.values().sum()
    }

    pub(crate) fn reasons(&self) -> &BTreeMap<String, usize> {
        &self.reasons
    }

    pub(crate) fn paths(&self) -> &[String] {
        &self.paths
    }
}

/// Counts of the flags the documents of a run got, and the readable ids of the ones to warn about.
#[derive(Debug, Default)]
pub(crate) struct Flagged {
    pub(crate) counts: BTreeMap<&'static str, usize>,
    pub(crate) ids: BTreeMap<&'static str, Vec<String>>,
}

impl Flagged {
    pub(crate) fn count(&mut self, flag: &'static str) {
        *self.counts.entry(flag).or_default() += 1;
    }

    /// Note a readable document for the warning `code`, up to a few ids.
    pub(crate) fn note_readable(&mut self, code: &'static str, id: &str) {
        let list = self.ids.entry(code).or_default();
        if list.len() < 20 {
            list.push(id.to_owned());
        }
    }
}
