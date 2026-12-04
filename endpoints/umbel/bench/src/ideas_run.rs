//! The `ideas-match` run: one throwaway workspace per split side, so the haystack is every side A
//! of the side's pairs, and its report.
//!
//! The report holds counts, rates, pair ids, ranks and bands, and none of the dataset's text.

use std::collections::BTreeMap;
use std::path::Path;

use serde::Serialize;
use serde_json::{Value, json};

use crate::BenchError;
use crate::dev_probes::dev_probes;
use crate::driver::{Instance, Plugin, SPACE, command_failed};
use crate::gate::{GateSource, Meaning};
use crate::ideas::{
    self, CAPTURE_BATCH, Captured, MATCH_BATCH, MATCH_BUDGET_BYTES, MATCH_K, STATEMENT_CHARS,
    Unfit, capture_input, capture_outcomes, match_input, match_results, place, too_large, unfit,
};
use crate::models::ModelPin;
use crate::pairs::{Kind, Pair};
use crate::probes::Target;
use crate::run::{Side, Stamp};
use crate::score::{Recall, has_warning};

/// The `format` of an `ideas-match` report.
/// Version 2 scores a pair whose side A was a sighting (version 1 counted it and did not score it).
/// Version 3 names the lane the host served rather than the one asked for, and the model.
pub const REPORT_FORMAT: &str = "umbel-bench/report/ideas-match/3";
/// The command this run measures.
pub const COMMAND: &str = "ideas-match";
/// The plugin instance a run enables, and the record kind its matches are scored on.
const PLUGIN: &str = "ideas";
const KIND: &str = "wording";
/// Where a probes file is written in the throwaway workspace.
const PROBES: &str = "evals/probes.json";
/// Where the host reads the lane's gate report (records host specification, section 10).
const GATE_REPORT: &str = "evals/records/main/ideas.wording.json";

/// Why a pair was counted and not scored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Excluded {
    /// A side is longer than the pack's 600 characters.
    OverLimit,
    /// A side holds a control character.
    NotOneLine,
    /// A side holds no word.
    NoWord,
    /// Side B is identical to its partner.
    IdenticalPair,
}

impl From<Unfit> for Excluded {
    fn from(unfit: Unfit) -> Self {
        match unfit {
            Unfit::OverLimit => Self::OverLimit,
            Unfit::NotOneLine => Self::NotOneLine,
            Unfit::NoWord => Self::NoWord,
        }
    }
}

/// One pair's result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRow {
    /// The pair's id.
    pub id: String,
    /// `paraphrase` or `distinct`.
    pub kind: &'static str,
    /// Why it was not scored, if it was not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excluded: Option<Excluded>,
    /// The partner's rank among the nearest candidates, from 1, or `null`.
    pub rank: Option<usize>,
    /// The partner's band when it was found.
    pub band: Option<String>,
    /// Side B's text is held as another idea.
    pub other_identical: bool,
    /// Side A's text was already held, so its capture was a sighting and the partner is the idea
    /// captured at that text's first sighting.
    pub sighting: bool,
}

/// What the host did over a run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeasCounts {
    /// `ideas-capture` calls made.
    pub capture_calls: usize,
    /// `ideas-match` calls made, the halves of a call sent again included.
    pub match_calls: usize,
    /// Match calls sent again in halves to fit the output budget.
    pub match_calls_split: usize,
    /// Matches whose answer still left candidates out at one statement a call.
    pub results_limited: usize,
    /// Warnings by code, over every call.
    pub warnings: BTreeMap<String, usize>,
    /// Which score the bands read (`bandsOn`), by match call.
    pub bands_on: BTreeMap<String, usize>,
    /// Whether the scores held meaning (`meaning`), by match call.
    pub meaning: BTreeMap<String, usize>,
}

/// Adds `result`'s warnings to `warnings`, by code.
pub(crate) fn count_warnings(warnings: &mut BTreeMap<String, usize>, result: &Value) {
    for warning in result
        .get("warnings")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(code) = warning.get("code").and_then(Value::as_str) {
            *warnings.entry(code.to_owned()).or_default() += 1;
        }
    }
}

/// Captures `statements` with `ideas-capture`, [`CAPTURE_BATCH`] a call, and returns each one's
/// outcome in order. `what` names them in what `progress` is told.
pub(crate) fn capture_all(
    instance: &mut Instance,
    statements: &[&str],
    what: &str,
    warnings: &mut BTreeMap<String, usize>,
    progress: &mut dyn FnMut(&str),
) -> Result<Vec<Captured>, BenchError> {
    let mut captured = Vec::with_capacity(statements.len());
    for (batch, chunk) in statements.chunks(CAPTURE_BATCH).enumerate() {
        let input = capture_input(chunk, &format!("umbel-bench:a:{batch}"));
        let result = instance.data("ideas-capture", &input, None)?;
        count_warnings(warnings, &result);
        let outcomes = capture_outcomes(result.get("data").unwrap_or(&Value::Null));
        if outcomes.len() != chunk.len() {
            return Err(unexpected("ideas-capture", "an outcome for every idea"));
        }
        for outcome in outcomes {
            captured.push(
                outcome.ok_or_else(|| unexpected("ideas-capture", "an id and outcome for each"))?,
            );
        }
        progress(&format!(
            "captured {} of {} {what}",
            captured.len(),
            statements.len()
        ));
    }
    Ok(captured)
}

/// What one side's run gave.
#[derive(Debug, Clone, PartialEq)]
pub struct SideOutcome {
    /// One row per pair, in the order given.
    pub rows: Vec<PairRow>,
    /// The ideas captured: the haystack every side B is matched against.
    pub haystack: usize,
    /// What the host did.
    pub counts: IdeasCounts,
    /// The gate, in a run with a model.
    pub gate: Option<GateOutcome>,
}

/// The gate a run with a model was served by, or not.
#[derive(Debug, Clone, PartialEq)]
pub struct GateOutcome {
    /// The host's report: this run's own on dev, dev's on held-out.
    pub report: Value,
    /// Whether it was measured in this run's workspace.
    pub measured_here: bool,
}

/// The lane the host served over a run's matches, from how each answered `meaning`: `words`,
/// `fused`, or `mixed` when a match was served without the meaning others were served with.
pub fn lane_served(counts: &IdeasCounts) -> &'static str {
    // A served match answers with the model's id, `<id>@<16 hex>`.
    let served = counts
        .meaning
        .keys()
        .filter(|key| key.contains('@'))
        .count();
    match (served, counts.meaning.len()) {
        (0, _) => "words",
        (1, 1) => "fused",
        _ => "mixed",
    }
}

/// Puts the gate in `instance`, restarts its server on it and returns it: measured here from dev
/// pairs, or dev's copied in. The host decides from it whether the matches that follow are served
/// meaning.
fn pass_gate(
    instance: &mut Instance,
    source: GateSource<'_>,
    captured: &[(&Pair, &str)],
    progress: &mut dyn FnMut(&str),
) -> Result<GateOutcome, BenchError> {
    let outcome = match source {
        GateSource::Copied(record) => {
            instance.stop();
            instance.write_json(GATE_REPORT, &record.report)?;
            GateOutcome {
                report: record.report.clone(),
                measured_here: false,
            }
        }
        GateSource::Measure(split) => {
            let target = Target {
                space: SPACE.to_owned(),
                plugin: PLUGIN.to_owned(),
                kind: KIND.to_owned(),
            };
            let probes = dev_probes(split, captured, &target, instance.reader())?;
            instance.stop();
            instance.write_json(PROBES, &probes.file)?;
            progress(&format!(
                "measuring the gate with {} probes",
                probes.counts.probes
            ));
            let result = instance.cli(&[
                "store",
                "records-eval",
                &format!("space={SPACE}"),
                &format!("plugin={PLUGIN}"),
                &format!("kind={KIND}"),
                &format!("probes={PROBES}"),
            ])?;
            if result.get("success") != Some(&Value::Bool(true)) {
                return Err(command_failed("store-records-eval", &result));
            }
            if has_warning(&result, "RECORD_MODEL_UNAVAILABLE") {
                return Err(BenchError::new(
                    "GATE_INCOMPLETE",
                    "store-records-eval scored some probes by words alone, so its counts are not \
                     the model's",
                    "Run again on a machine with less load",
                ));
            }
            GateOutcome {
                report: result.get("data").cloned().unwrap_or(Value::Null),
                measured_here: true,
            }
        }
    };
    instance.start()?;
    Ok(outcome)
}

/// Checks, in a workspace of its own, that `binary` loads the run's model and, for a copied gate,
/// that the host accepts the gate. A held-out run is recorded before it starts, so this comes
/// before the record.
pub fn check_meaning(binary: &Path, meaning: &Meaning<'_>) -> Result<(), BenchError> {
    let mut instance = Instance::create_with(binary, Plugin::Ideas, Some(meaning.model))?;
    instance.stop();
    if let GateSource::Copied(record) = meaning.gate {
        instance.write_json(GATE_REPORT, &record.report)?;
    }
    let (status, message) = instance.meaning_check()?;
    match (meaning.gate, status.as_str()) {
        (_, "fail") => Err(BenchError::new(
            "MODEL_NOT_LOADED",
            format!("the host did not load the model: {message}"),
            "Build the binary with the model's provider: cargo build --release --locked -p \
             umbel-first-party --features embed-static",
        )),
        (GateSource::Measure(_), _) | (GateSource::Copied(_), "pass") => Ok(()),
        (GateSource::Copied(_), _) => Err(BenchError::new(
            "MEANING_NOT_SERVED",
            format!("the host does not serve meaning on dev's gate: {message}"),
            "Held-out would run on words alone, which a run without --model records. When the \
             gate is bound to another build, run dev again with this one",
        )),
    }
}

/// [`run_side_with`] on words alone.
pub fn run_side(
    binary: &Path,
    pairs: &[&Pair],
    progress: &mut dyn FnMut(&str),
) -> Result<SideOutcome, BenchError> {
    run_side_with(binary, pairs, None, progress)
}

/// Runs `pairs` through a fresh instance: every fit side A captured, then every scorable side B
/// matched. With `meaning`, its gate comes between the two, so every capture is the same as in a
/// run on words alone. `progress` is told what is done.
pub fn run_side_with(
    binary: &Path,
    pairs: &[&Pair],
    meaning: Option<&Meaning<'_>>,
    progress: &mut dyn FnMut(&str),
) -> Result<SideOutcome, BenchError> {
    let mut instance =
        Instance::create_with(binary, Plugin::Ideas, meaning.map(|meaning| meaning.model))?;
    let mut counts = IdeasCounts::default();
    let mut rows: Vec<PairRow> = pairs
        .iter()
        .map(|pair| PairRow {
            id: pair.id.clone(),
            kind: pair.kind.as_str(),
            excluded: unfit(&pair.a)
                .or_else(|| unfit(&pair.b))
                .map(Excluded::from),
            rank: None,
            band: None,
            other_identical: false,
            sighting: false,
        })
        .collect();

    // Side A, 64 a call.
    let fit: Vec<usize> = (0..pairs.len())
        .filter(|index| rows[*index].excluded.is_none())
        .collect();
    let statements: Vec<&str> = fit.iter().map(|index| pairs[*index].a.as_str()).collect();
    let captured = capture_all(
        &mut instance,
        &statements,
        "side A statements",
        &mut counts.warnings,
        progress,
    )?;
    counts.capture_calls = statements.len().div_ceil(CAPTURE_BATCH);
    let haystack = captured
        .iter()
        .filter(|c| matches!(c, Captured::New(_)))
        .count();
    let mut partner: BTreeMap<usize, String> = BTreeMap::new();
    for (index, outcome) in fit.iter().zip(captured) {
        // A sighting's id is the idea captured at the text's first sighting, earlier in the same
        // call or in an earlier one: that idea is the pair's partner.
        rows[*index].sighting = matches!(outcome, Captured::Sighting(_));
        let (Captured::New(id) | Captured::Sighting(id)) = outcome;
        partner.insert(*index, id);
    }

    let gate = match meaning {
        None => None,
        Some(meaning) => {
            let captured: Vec<(&Pair, &str)> = partner
                .iter()
                .map(|(index, idea)| (pairs[*index], idea.as_str()))
                .collect();
            Some(pass_gate(&mut instance, meaning.gate, &captured, progress)?)
        }
    };

    // Side B, in batches that fit the output budget.
    let scorable: Vec<usize> = partner.keys().copied().collect();
    let mut done = 0;
    let mut pending: Vec<&[usize]> = scorable.chunks(MATCH_BATCH).rev().collect();
    while let Some(chunk) = pending.pop() {
        let statements: Vec<&str> = chunk.iter().map(|index| pairs[*index].b.as_str()).collect();
        let result = instance.call(
            "ideas-match",
            &match_input(&statements),
            Some(MATCH_BUDGET_BYTES),
        )?;
        counts.match_calls += 1;
        if too_large(&result) && chunk.len() > 1 {
            counts.match_calls_split += 1;
            let (first, second) = chunk.split_at(chunk.len() / 2);
            pending.push(second);
            pending.push(first);
            continue;
        }
        if result.get("success") != Some(&Value::Bool(true)) {
            return Err(command_failed("ideas-match", &result));
        }
        if too_large(&result) {
            counts.results_limited += 1;
        }
        count_warnings(&mut counts.warnings, &result);
        let data = result.get("data").unwrap_or(&Value::Null);
        for (key, map) in [
            ("bandsOn", &mut counts.bands_on),
            ("meaning", &mut counts.meaning),
        ] {
            let value = data.get(key).and_then(Value::as_str).unwrap_or("unknown");
            *map.entry(value.to_owned()).or_default() += 1;
        }
        let results = match_results(data).ok_or_else(|| {
            unexpected("ideas-match", "candidates with an id, identical and band")
        })?;
        if results.len() != chunk.len() {
            return Err(unexpected("ideas-match", "a result for every statement"));
        }
        for (index, candidates) in chunk.iter().zip(results) {
            let placement = place(&candidates, &partner[index]);
            let row = &mut rows[*index];
            row.other_identical = placement.other_identical;
            if placement.identical {
                row.excluded = Some(Excluded::IdenticalPair);
            } else {
                row.rank = placement.rank;
                row.band = placement.band;
            }
        }
        done += chunk.len();
        progress(&format!(
            "matched {done} of {} side B statements",
            scorable.len()
        ));
    }
    Ok(SideOutcome {
        rows,
        haystack,
        counts,
        gate,
    })
}

pub(crate) fn unexpected(command: &str, missing: &str) -> BenchError {
    BenchError::new(
        "UMBEL_FAILED",
        format!("{command}'s answer did not hold {missing}"),
        "Check that --umbel names a umbel-first-party built from the same commit as the benchmark",
    )
}

/// Recall at 1, 5 and 10 over one kind of pair, the partner's bands, and how many pairs were not
/// found among the candidates.
#[derive(Debug, Clone, Default)]
struct KindTally {
    recall: Recall,
    bands: BTreeMap<String, usize>,
    not_found: usize,
}

impl KindTally {
    fn add(&mut self, row: &PairRow) {
        self.recall.add(row.rank);
        match &row.band {
            Some(band) => *self.bands.entry(band.clone()).or_default() += 1,
            None => self.not_found += 1,
        }
    }
}

/// Everything an `ideas-match` report says, before it is written.
#[derive(Debug, Clone)]
pub struct IdeasTally<'a> {
    /// The dataset's id.
    pub dataset: &'a str,
    /// The side run.
    pub side: Side,
    /// The stamp.
    pub stamp: Stamp,
    /// The pairs on the side.
    pub on_side: usize,
    /// The pairs `--max-questions` left out.
    pub not_run: usize,
    /// The model asked for, if one was.
    pub model: Option<&'a ModelPin>,
    /// The run.
    pub outcome: SideOutcome,
}

/// The report's JSON. Per-pair rows are included on dev, and on held-out only with
/// `--show-failures`.
pub fn report(tally: &IdeasTally<'_>) -> Value {
    let mut paraphrase = KindTally::default();
    let mut distinct = KindTally::default();
    let mut excluded: BTreeMap<Excluded, usize> = BTreeMap::new();
    let mut other_identical = 0;
    let mut sightings = 0;
    for row in &tally.outcome.rows {
        if let Some(reason) = row.excluded {
            *excluded.entry(reason).or_default() += 1;
            continue;
        }
        other_identical += usize::from(row.other_identical);
        sightings += usize::from(row.sighting);
        if row.kind == Kind::Paraphrase.as_str() {
            paraphrase.add(row);
        } else {
            distinct.add(row);
        }
    }
    let mut report = json!({
        "format": REPORT_FORMAT,
        "dataset": tally.dataset,
        "split": tally.side.as_str(),
        "splitVersion": tally.stamp.split_version,
        "command": COMMAND,
        "lane": lane_served(&tally.outcome.counts),
        "stamp": tally.stamp,
        "mapping": {
            "workspace": "one fresh workspace per split side; every captured side A is the haystack",
            "capture": "side A with ideas-capture, 64 a call",
            "type": ideas::TYPE,
            "said": ideas::SAID,
            "statementChars": STATEMENT_CHARS,
            "match": "side B with ideas-match; the partner's rank counts the nearest candidates, \
                      and an identical candidate that is not the partner is set aside",
            "k": MATCH_K,
            "outputBudgetBytes": MATCH_BUDGET_BYTES,
            "sighting": "a side A whose text was already held is a sighting: side B is matched, \
                         and the partner is the idea captured at that text's first sighting",
            "excluded": "a side over the pack's limit, and a side B identical to its partner, are \
                         counted, not scored",
        },
        "haystack": { "ideas": tally.outcome.haystack },
        "pairs": {
            "onSide": tally.on_side,
            "notRun": tally.not_run,
            "scored": {
                "paraphrase": paraphrase.recall.n(),
                "distinct": distinct.recall.n(),
            },
            "excluded": excluded,
            "sideBHeldAsAnotherIdea": other_identical,
            "sightingsScored": sightings,
        },
        "paraphrase": {
            "recall": paraphrase.recall.rates(),
            "bands": paraphrase.bands,
            "notFound": paraphrase.not_found,
        },
        "distinct": {
            "appears": distinct.recall.rates(),
            "bands": distinct.bands,
            "notFound": distinct.not_found,
        },
        "host": tally.outcome.counts,
    });
    if let Some(model) = tally.model {
        report["model"] = json!({
            "id": model.id,
            "provider": model.provider,
            "sha256": model.digest(),
        });
    }
    if let Some(gate) = &tally.outcome.gate {
        report["gate"] = json!({
            "from": if gate.measured_here { "this run's dev pairs" } else { "the dev run" },
            "report": gate.report,
        });
    }
    if tally.side == Side::Dev || tally.stamp.show_failures {
        report["perPair"] = json!(tally.outcome.rows);
    }
    report
}
