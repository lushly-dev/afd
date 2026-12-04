//! The `ideas-ask` run (issue #4039): one throwaway workspace per split side, which holds every
//! perspective the side's claims are labelled with, and each claim asked once.
//!
//! - Every labelled perspective is captured once with `ideas-capture`, 64 a call, in ascending id,
//!   as the pair datasets' side A is ([`crate::ideas`]). A text the store already holds comes back
//!   as a sighting, and the idea captured at its first sighting stands for both.
//! - Each claim is asked as it stands with `ideas-ask`, limit 10. A hit at k is any of its labelled
//!   perspectives, for or against, among the first k ideas: the command finds what the person
//!   holds that bears on a question, not what agrees with it.
//! - A claim one of whose own perspectives is the same letters and digits is scored like any other
//!   and counted (`heldAsItself`), since it is found by its own text.
//! - A claim none of whose perspectives the pack would take is counted and not scored.
//!
//! The report holds counts, rates, claim ids and ranks, and none of the dataset's text.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde::Serialize;
use serde_json::{Value, json};

use crate::BenchError;
use crate::driver::{Instance, Plugin};
use crate::ideas::{self, CAPTURE_BATCH, Captured, STATEMENT_CHARS, unfit};
use crate::ideas_run::{capture_all, count_warnings, unexpected};
use crate::pairs::sentence_digest;
use crate::perspectrum::{Claim, Perspectrum};
use crate::run::{Side, Stamp};
use crate::score::{Recall, has_warning};

/// The `format` of an `ideas-ask` report.
pub const REPORT_FORMAT: &str = "umbel-bench/report/ideas-ask/1";
/// The command this run measures.
pub const COMMAND: &str = "ideas-ask";
/// The ideas each question asks for: the largest k recall is read at.
pub const ASK_LIMIT: usize = 10;

/// One claim's result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimRow {
    /// The claim's id.
    pub id: String,
    /// The distinct ideas that are its labelled perspectives. With none, it is not asked or scored.
    pub labelled: usize,
    /// Whether one of those perspectives is the claim's own text.
    pub held_as_itself: bool,
    /// The rank of the first labelled perspective among the ideas answered, from 1, or `null`.
    pub rank: Option<usize>,
}

/// What the host did over a run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AskCounts {
    /// `ideas-capture` calls made.
    pub capture_calls: usize,
    /// `ideas-ask` calls made.
    pub ask_calls: usize,
    /// Answers the output budget cut ideas from.
    pub results_limited: usize,
    /// Questions answered with no idea at all.
    pub nothing_found: usize,
    /// Warnings by code, over every call.
    pub warnings: BTreeMap<String, usize>,
}

/// What one side's run gave.
#[derive(Debug, Clone, PartialEq)]
pub struct AskOutcome {
    /// One row per claim, in the order given.
    pub rows: Vec<ClaimRow>,
    /// The ideas captured: the haystack every claim is asked against.
    pub haystack: usize,
    /// Perspectives whose text was already held.
    pub sightings: usize,
    /// Perspectives the pack would refuse, left out of the haystack.
    pub unfit: usize,
    /// What the host did.
    pub counts: AskCounts,
}

/// The `ideas-ask` input for `question`.
pub fn ask_input(question: &str) -> Value {
    json!({ "question": question, "limit": ASK_LIMIT })
}

/// The ids of the ideas an answer's `data` holds, in order, or `None` when it is not that shape.
pub fn answered(data: &Value) -> Option<Vec<&str>> {
    data.get("ideas")?
        .as_array()?
        .iter()
        .map(|idea| idea.get("id")?.as_str())
        .collect()
}

/// The rank, from 1, of the first of `answered` that is one of `labelled`.
pub fn first_labelled(answered: &[&str], labelled: &BTreeSet<&str>) -> Option<usize> {
    answered
        .iter()
        .position(|id| labelled.contains(id))
        .map(|at| at + 1)
}

/// Whether one of `claim`'s own perspectives, among those captured, is the claim's text.
pub fn held_as_itself(dataset: &Perspectrum, claim: &Claim) -> bool {
    let own = sentence_digest(&claim.text);
    dataset
        .texts(claim)
        .skip(1)
        .any(|text| unfit(text).is_none() && sentence_digest(text) == own)
}

/// Runs `claims` through a fresh instance: every fit perspective they are labelled with captured,
/// then every claim that is scored asked. `progress` is told what is done.
pub fn run_side(
    binary: &Path,
    dataset: &Perspectrum,
    claims: &[&Claim],
    progress: &mut dyn FnMut(&str),
) -> Result<AskOutcome, BenchError> {
    let labelled: BTreeSet<u64> = claims
        .iter()
        .flat_map(|claim| claim.perspectives.iter().copied())
        .collect();
    let fit: Vec<(u64, &str)> = labelled
        .iter()
        .filter_map(|id| Some((*id, dataset.pool.get(id)?.as_str())))
        .filter(|(_, text)| unfit(text).is_none())
        .collect();
    let statements: Vec<&str> = fit.iter().map(|(_, text)| *text).collect();

    let mut instance = Instance::create(binary, Plugin::Ideas)?;
    let mut counts = AskCounts::default();
    let captured = capture_all(
        &mut instance,
        &statements,
        "perspectives",
        &mut counts.warnings,
        progress,
    )?;
    counts.capture_calls = statements.len().div_ceil(CAPTURE_BATCH);
    let sightings = captured
        .iter()
        .filter(|outcome| matches!(outcome, Captured::Sighting(_)))
        .count();
    let idea_of: BTreeMap<u64, &str> = fit
        .iter()
        .zip(&captured)
        .map(|((id, _), outcome)| {
            let (Captured::New(idea) | Captured::Sighting(idea)) = outcome;
            (*id, idea.as_str())
        })
        .collect();

    let mut rows = Vec::with_capacity(claims.len());
    for (done, claim) in claims.iter().enumerate() {
        let own: BTreeSet<&str> = claim
            .perspectives
            .iter()
            .filter_map(|id| idea_of.get(id).copied())
            .collect();
        let mut row = ClaimRow {
            id: claim.id.clone(),
            labelled: own.len(),
            held_as_itself: held_as_itself(dataset, claim),
            rank: None,
        };
        if !own.is_empty() {
            let result = instance.data(COMMAND, &ask_input(&claim.text), None)?;
            counts.ask_calls += 1;
            count_warnings(&mut counts.warnings, &result);
            counts.results_limited += usize::from(has_warning(&result, "RESULTS_LIMITED"));
            let ids = answered(result.get("data").unwrap_or(&Value::Null))
                .ok_or_else(|| unexpected(COMMAND, "ideas with an id"))?;
            counts.nothing_found += usize::from(ids.is_empty());
            row.rank = first_labelled(&ids, &own);
        }
        rows.push(row);
        if (done + 1) % 50 == 0 || done + 1 == claims.len() {
            progress(&format!("asked {} of {} claims", done + 1, claims.len()));
        }
    }
    Ok(AskOutcome {
        rows,
        haystack: captured.len() - sightings,
        sightings,
        unfit: labelled.len() - fit.len(),
        counts,
    })
}

/// Everything an `ideas-ask` report says, before it is written.
#[derive(Debug, Clone)]
pub struct AskTally<'a> {
    /// The dataset's id.
    pub dataset: &'a str,
    /// The side run.
    pub side: Side,
    /// The stamp.
    pub stamp: Stamp,
    /// The claims on the side.
    pub on_side: usize,
    /// The claims `--max-questions` left out.
    pub not_run: usize,
    /// The run.
    pub outcome: AskOutcome,
}

/// The median of `sorted`, the mean of the middle two when there are two.
fn median(sorted: &[usize]) -> Option<f64> {
    let upper = *sorted.get(sorted.len() / 2)?;
    let lower = sorted[(sorted.len() - 1) / 2];
    Some((lower + upper) as f64 / 2.0)
}

/// The report's JSON. Per-claim rows are included on dev, and on held-out only with
/// `--show-failures`.
pub fn report(tally: &AskTally<'_>) -> Value {
    let mut recall = Recall::default();
    let mut none_captured = 0;
    let mut held_as_itself = 0;
    let mut labelled = Vec::new();
    let mut not_found = 0;
    for row in &tally.outcome.rows {
        if row.labelled == 0 {
            none_captured += 1;
            continue;
        }
        held_as_itself += usize::from(row.held_as_itself);
        recall.add(row.rank);
        labelled.push(row.labelled);
        not_found += usize::from(row.rank.is_none());
    }
    labelled.sort_unstable();
    let mut report = json!({
        "format": REPORT_FORMAT,
        "dataset": tally.dataset,
        "split": tally.side.as_str(),
        "splitVersion": tally.stamp.split_version,
        "command": COMMAND,
        // `ideas-ask` ranks by words alone: the meaning lane does not reach it (ideas spec, 6.4).
        "lane": "words",
        "stamp": tally.stamp,
        "mapping": {
            "workspace": "one fresh workspace per split side; every perspective its claims are \
                          labelled with is the haystack",
            "capture": "each perspective once with ideas-capture, 64 a call",
            "type": ideas::TYPE,
            "said": ideas::SAID,
            "statementChars": STATEMENT_CHARS,
            "ask": "each claim as it stands with ideas-ask; a hit is any of its labelled \
                    perspectives, for or against",
            "limit": ASK_LIMIT,
            "notScored": "a claim with no perspective captured",
        },
        "haystack": {
            "ideas": tally.outcome.haystack,
            "sightings": tally.outcome.sightings,
            "unfit": tally.outcome.unfit,
        },
        "claims": {
            "onSide": tally.on_side,
            "notRun": tally.not_run,
            "scored": recall.n(),
            "noneCaptured": none_captured,
            "heldAsItself": held_as_itself,
        },
        // A claim with more labelled perspectives is easier to hit.
        "labelledPerspectives": {
            "least": labelled.first(),
            "median": median(&labelled),
            "most": labelled.last(),
        },
        "recall": recall.rates(),
        "notFound": not_found,
        "host": tally.outcome.counts,
    });
    if tally.side == Side::Dev || tally.stamp.show_failures {
        report["perClaim"] = json!(tally.outcome.rows);
    }
    report
}
