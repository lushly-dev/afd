//! `umbel-bench run`: one split side of a dataset through the served commands, and its report.
//!
//! Dev is the default. Held-out (`--split held-out`) refuses a dirty tree, appends its stamp to
//! `held-out-runs.jsonl` before it starts ([`crate::heldout`]), and reports only aggregate counts
//! unless `--show-failures` asks for per-question results, which stamps the report and every later
//! held-out report on that split version.
//!
//! The report is written to the dataset's cache directory, under `reports/`. It holds counts,
//! rates, question ids and ranks, and none of the dataset's text.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{Value, json};

use crate::BenchError;
use crate::driver::QuestionOutcome;
use crate::longmemeval::Question;
use crate::mapping::{PART_BYTES, QUERY_TERMS, RECALL_BUDGET_BYTES, RECALL_LIMIT};
use crate::score::{HostCounts, Recall};

/// The `format` of a report.
pub const REPORT_FORMAT: &str = "umbel-bench/report/1";
/// The command this run measures.
pub const COMMAND: &str = "memory-recall";
/// The lane `memory-recall` serves: words alone.
pub const LANE: &str = "words";

/// A side of the split.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    /// Where changes are developed; the default.
    Dev,
    /// Run once for a change and recorded.
    HeldOut,
}

impl Side {
    /// `dev` or `held-out`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Dev => "dev",
            Self::HeldOut => "held-out",
        }
    }
}

/// What a run was asked for, besides its files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunOptions {
    /// The side to run.
    pub side: Side,
    /// Show per-question results on held-out.
    pub show_failures: bool,
    /// Run only the first this many questions of dev, for a quick look.
    pub max_questions: Option<usize>,
}

/// Refuses options that do not go together, before anything is read or started.
pub fn check_options(options: &RunOptions) -> Result<(), BenchError> {
    match options.side {
        Side::Dev if options.show_failures => Err(BenchError::new(
            "FLAG_NOT_APPLICABLE",
            "--show-failures applies to held-out: a dev report always lists each question's rank",
            "Leave out --show-failures on dev",
        )),
        Side::HeldOut if options.max_questions.is_some() => Err(BenchError::new(
            "FLAG_NOT_APPLICABLE",
            "--max-questions applies to dev: a held-out run covers every held-out question",
            "Leave out --max-questions with --split held-out",
        )),
        _ if options.max_questions == Some(0) => Err(BenchError::new(
            "FLAG_NOT_APPLICABLE",
            "--max-questions is at least 1",
            "Pass a positive count, or leave it out to run every dev question",
        )),
        _ => Ok(()),
    }
}

/// Which of a side's questions a run scores.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan<'a> {
    /// The questions on the side.
    pub on_side: usize,
    /// The abstention questions, counted and never run or scored.
    pub abstentions: usize,
    /// The questions to run and score, in the order given.
    pub scored: Vec<&'a Question>,
    /// The questions `--max-questions` left out.
    pub not_run: usize,
}

/// The plan for a side's questions: abstention questions counted and left out, and at most
/// `max_questions` of the rest, in order.
pub fn plan<'a>(side: &[&'a Question], max_questions: Option<usize>) -> Plan<'a> {
    let abstentions = side.iter().filter(|q| q.is_abstention()).count();
    let mut scored: Vec<&Question> = side
        .iter()
        .copied()
        .filter(|q| !q.is_abstention())
        .collect();
    let keep = max_questions.unwrap_or(scored.len()).min(scored.len());
    let not_run = scored.len() - keep;
    scored.truncate(keep);
    Plan {
        on_side: side.len(),
        abstentions,
        scored,
        not_run,
    }
}

/// The checkout the benchmark was built in, as git reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checkout {
    /// `HEAD`'s commit.
    pub commit: String,
    /// Whether `git status --porcelain` lists anything: a change, staged or not, or an untracked
    /// file.
    pub dirty: bool,
}

/// Reads [`Checkout`] for the directory `dir` with git.
pub fn checkout(dir: &Path) -> Result<Checkout, BenchError> {
    let git = |args: &[&str]| -> Result<String, BenchError> {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .map_err(|error| no_checkout(dir, &error.to_string()))?;
        if !output.status.success() {
            return Err(no_checkout(dir, &String::from_utf8_lossy(&output.stderr)));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    };
    let commit = git(&["rev-parse", "HEAD"])?.trim().to_owned();
    let status = git(&["status", "--porcelain"])?;
    Ok(Checkout {
        commit,
        dirty: !status.trim().is_empty(),
    })
}

fn no_checkout(dir: &Path, detail: &str) -> BenchError {
    BenchError::new(
        "CHECKOUT_UNREADABLE",
        format!(
            "git could not read the checkout at {}: {}",
            dir.display(),
            detail.trim()
        ),
        "Run umbel-bench as built in its checkout, with git on PATH",
    )
}

/// Refuses a dirty checkout for held-out.
pub fn require_clean(checkout: &Checkout) -> Result<(), BenchError> {
    if checkout.dirty {
        return Err(BenchError::new(
            "TREE_DIRTY",
            "the checkout has uncommitted changes or untracked files",
            "Commit or remove them first: a held-out report is stamped with the harness's commit, \
             so the harness must be that commit's. If held-out-runs.jsonl gained a line, commit it \
             with its SHA-256 in RECORDED",
        ));
    }
    Ok(())
}

/// One scored question in a report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    /// The question's id.
    pub id: String,
    /// Its `question_type`.
    pub question_type: String,
    /// How many evidence sessions it names.
    pub evidence: usize,
    /// The rank of its first evidence session, from 1, or `null`.
    pub rank: Option<usize>,
    /// How many sessions recall returned.
    pub sessions_returned: usize,
}

impl Row {
    /// The row for `question` and its outcome.
    pub fn of(question: &Question, outcome: &QuestionOutcome) -> Self {
        Self {
            id: question.question_id.clone(),
            question_type: question.question_type.clone(),
            evidence: question.answer_session_ids.len(),
            rank: outcome.rank,
            sessions_returned: outcome.sessions_returned,
        }
    }
}

/// What a report is stamped with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stamp {
    /// The commit of the checkout the benchmark was built in, when git could read it. It names the
    /// harness; the Umbel binary is named only by `binarySha256`.
    pub commit: Option<String>,
    /// Whether the checkout had changes; always `false` on held-out, which refuses them.
    pub dirty: Option<bool>,
    /// The SHA-256 of the Umbel binary.
    pub binary_sha256: String,
    /// The SHA-256 of the dataset file.
    pub dataset_sha256: String,
    /// The split's version.
    pub split_version: u32,
    /// When the run started, RFC 3339 in UTC.
    pub started_at: String,
    /// When it finished.
    pub finished_at: String,
    /// Whether per-question results were shown on held-out.
    pub show_failures: bool,
    /// Whether this or an earlier held-out run on this split version showed per-question
    /// results; always `false` on dev.
    pub after_failures_read: bool,
}

/// Everything a report says, before it is written.
#[derive(Debug, Clone)]
pub struct Tally<'a> {
    /// The dataset's id.
    pub dataset: &'a str,
    /// The side run.
    pub side: Side,
    /// The stamp.
    pub stamp: Stamp,
    /// The questions on the side.
    pub on_side: usize,
    /// The abstention questions counted and not run.
    pub abstentions: usize,
    /// The questions left out by `--max-questions`.
    pub not_run: usize,
    /// One row per scored question.
    pub rows: Vec<Row>,
    /// What the host did.
    pub counts: HostCounts,
}

/// The report's JSON. Per-question rows are included on dev, and on held-out only with
/// `--show-failures`.
pub fn report(tally: &Tally<'_>) -> Value {
    let mut recall = Recall::default();
    let mut by_type: BTreeMap<&str, Recall> = BTreeMap::new();
    for row in &tally.rows {
        recall.add(row.rank);
        by_type
            .entry(row.question_type.as_str())
            .or_default()
            .add(row.rank);
    }
    let by_type: BTreeMap<&str, Value> = by_type
        .iter()
        .map(|(name, recall)| (*name, json!(recall.rates())))
        .collect();
    let mut report = json!({
        "format": REPORT_FORMAT,
        "dataset": tally.dataset,
        "split": tally.side.as_str(),
        "splitVersion": tally.stamp.split_version,
        "command": COMMAND,
        "lane": LANE,
        "stamp": tally.stamp,
        "mapping": {
            "workspace": "one fresh workspace per question",
            "capture": "one window per haystack session, split into parts at turn boundaries",
            "partBytes": PART_BYTES,
            "query": "the question's distinct words, as plain terms",
            "queryTerms": QUERY_TERMS,
            "recallLimit": RECALL_LIMIT,
            "outputBudgetBytes": RECALL_BUDGET_BYTES,
            "abstention": "counted, never run or scored",
        },
        "questions": {
            "onSide": tally.on_side,
            "scored": recall.n(),
            "abstentionsCounted": tally.abstentions,
            "notRun": tally.not_run,
        },
        "recall": recall.rates(),
        "byType": by_type,
        "host": tally.counts,
    });
    if tally.side == Side::Dev || tally.stamp.show_failures {
        report["perQuestion"] = json!(tally.rows);
    }
    report
}

/// The summary printed on stdout: the report less its per-question, per-pair or per-claim rows and
/// its `mapping`, with the report's path as `report`.
pub fn summary(report: &Value, path: &Path) -> Value {
    let mut summary = report.clone();
    if let Some(map) = summary.as_object_mut() {
        map.remove("perQuestion");
        map.remove("perPair");
        map.remove("perClaim");
        map.remove("mapping");
    }
    summary["report"] = json!(path);
    summary
}

/// Writes `report` under `cache/reports/` and returns its path, which names the side, the start and
/// the model of a run that had one.
pub fn write_report(cache: &Path, side: Side, report: &Value) -> Result<PathBuf, BenchError> {
    let dir = cache.join("reports");
    let unwritable = |error: std::io::Error| {
        BenchError::new(
            "REPORT_UNWRITABLE",
            format!(
                "the report could not be written under {}: {error}",
                dir.display()
            ),
            "Make the cache directory writable, or set XDG_CACHE_HOME",
        )
    };
    std::fs::create_dir_all(&dir).map_err(unwritable)?;
    let stamp = report
        .pointer("/stamp/startedAt")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .replace([':', '-'], "");
    let model = report
        .pointer("/model/id")
        .and_then(Value::as_str)
        .map_or_else(String::new, |id| format!("-{id}"));
    let path = dir.join(format!("{}-{stamp}{model}.json", side.as_str()));
    let text = serde_json::to_string_pretty(report)
        .map_err(|error| BenchError::new("REPORT_UNWRITABLE", error.to_string(), "Report this"))?;
    std::fs::write(&path, text + "\n").map_err(unwritable)?;
    Ok(path)
}

/// `time` as RFC 3339 in UTC, to the second: `2026-12-02T09:30:00Z`.
pub fn rfc3339(time: SystemTime) -> String {
    let seconds = time
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs());
    let days = i64::try_from(seconds / 86_400).unwrap_or(0);
    let rest = seconds % 86_400;
    // Howard Hinnant's civil-from-days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60
    )
}
