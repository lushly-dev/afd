//! How pairs become `ideas-capture` and `ideas-match` calls, and how a match's candidates place a
//! pair's partner (issue #3697, the approach's `ideas-match` section).
//!
//! Everything here is pure: it builds the calls' inputs and reads their results, and starts
//! nothing. [`crate::ideas_run`] sends the calls.
//!
//! - Side A of every pair is captured with `ideas-capture`, 64 a call, `said` = `unknown`, one
//!   fixed `type` ([`TYPE`]). A statement the pack would refuse ([`unfit`]) is counted and its pair
//!   is not scored. A side A whose text the store already holds comes back as a sighting of that
//!   idea, the one captured at the text's first sighting, and that idea is its pair's partner
//!   (the owner's decision on #3697, comment 7371835224).
//! - Side B is matched with `ideas-match` at k = 10, the pack's `max_candidates`.
//! - A candidate the host marks `identical` is B's own text held as an idea. When it is the
//!   partner, the pair is counted (`identicalPair`) and not scored, since words say nothing there.
//!   Otherwise it is another pair's side A, which PAWS often reuses as a side B, and it is no
//!   rival: the partner's rank counts the `nearest` candidates only ([`place`]).

use serde_json::{Value, json};

/// The `type` every captured idea has.
pub const TYPE: &str = "position";
/// Who said every captured idea.
pub const SAID: &str = "unknown";
/// The most ideas one `ideas-capture` takes, the pack's `capture_max`.
pub const CAPTURE_BATCH: usize = 64;
/// The candidates a capture asks for: the fewest, since the capture's own candidates are unused.
pub const CAPTURE_K: u64 = 1;
/// The candidates each match asks for, the pack's `max_candidates`.
pub const MATCH_K: usize = 10;
/// The statements one `ideas-match` starts with; a call whose answer would not fit its output
/// budget is sent again in halves.
pub const MATCH_BATCH: usize = 16;
/// The output budget each match asks for, in bytes: `ideas-match`'s declared maximum.
pub const MATCH_BUDGET_BYTES: u64 = 128_000;
/// The most characters a statement holds, the pack's `statement_chars`.
pub const STATEMENT_CHARS: usize = 600;

/// Why a statement cannot be captured or matched as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unfit {
    /// Longer than [`STATEMENT_CHARS`].
    OverLimit,
    /// Holds a control character, so it is not on one line.
    NotOneLine,
    /// Holds no character but whitespace.
    NoWord,
}

/// Whether the pack would refuse `statement`, and why.
pub fn unfit(statement: &str) -> Option<Unfit> {
    if statement.chars().count() > STATEMENT_CHARS {
        Some(Unfit::OverLimit)
    } else if statement.chars().any(char::is_control) {
        Some(Unfit::NotOneLine)
    } else if statement.trim().is_empty() {
        Some(Unfit::NoWord)
    } else {
        None
    }
}

/// The `ideas-capture` input for `statements`, sent once under `key`.
pub fn capture_input(statements: &[&str], key: &str) -> Value {
    let ideas: Vec<Value> = statements
        .iter()
        .map(|statement| json!({ "statement": statement, "type": TYPE, "said": SAID }))
        .collect();
    json!({ "ideas": ideas, "k": CAPTURE_K, "idempotencyKey": key })
}

/// How a captured statement ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Captured {
    /// A new idea, with its id.
    New(String),
    /// A sighting of an idea the store already held, with its id.
    Sighting(String),
}

/// Each item's outcome from a capture's `data.ideas`, in input order. `None` for an entry whose
/// id or outcome is missing or unknown.
pub fn capture_outcomes(data: &Value) -> Vec<Option<Captured>> {
    data.get("ideas")
        .and_then(Value::as_array)
        .map(|ideas| {
            ideas
                .iter()
                .map(|idea| {
                    let id = idea.get("id")?.as_str()?.to_owned();
                    match idea.get("outcome")?.as_str()? {
                        "captured" | "replayed" => Some(Captured::New(id)),
                        "sighting" => Some(Captured::Sighting(id)),
                        _ => None,
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The `ideas-match` input for `statements`.
pub fn match_input(statements: &[&str]) -> Value {
    json!({ "statements": statements, "k": MATCH_K })
}

/// One candidate of a match.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    /// The idea's id.
    pub id: String,
    /// Whether the host found it identical to the matched text.
    pub identical: bool,
    /// Its band: `identical`, `likely-same`, `related` or `distant`.
    pub band: String,
}

/// Each statement's candidates from a match's `data.results`, in input order, or `None` when the
/// answer is not that shape: no `results`, a result without `candidates`, or a candidate without
/// its `id`, `identical` or `band`.
pub fn match_results(data: &Value) -> Option<Vec<Vec<Candidate>>> {
    data.get("results")?
        .as_array()?
        .iter()
        .map(|result| {
            result
                .get("candidates")?
                .as_array()?
                .iter()
                .map(|candidate| {
                    Some(Candidate {
                        id: candidate.get("id")?.as_str()?.to_owned(),
                        identical: candidate.get("identical")?.as_bool()?,
                        band: candidate.get("band")?.as_str()?.to_owned(),
                    })
                })
                .collect()
        })
        .collect()
}

/// Where a pair's partner came among side B's candidates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placement {
    /// The partner was identical to side B: the pair is counted and not scored.
    pub identical: bool,
    /// The partner's rank among the `nearest` candidates, from 1, or `None` when it is not
    /// among them.
    pub rank: Option<usize>,
    /// The partner's band when it was found.
    pub band: Option<String>,
    /// Another idea was identical to side B: B's text is held as another pair's side A.
    pub other_identical: bool,
}

/// Places `partner` among `candidates`: identical candidates are set aside, and the rank counts
/// the rest in order.
pub fn place(candidates: &[Candidate], partner: &str) -> Placement {
    let mut placement = Placement {
        identical: false,
        rank: None,
        band: None,
        other_identical: false,
    };
    let mut nearest = 0;
    for candidate in candidates {
        if candidate.identical {
            if candidate.id == partner {
                placement.identical = true;
            } else {
                placement.other_identical = true;
            }
            continue;
        }
        nearest += 1;
        if placement.rank.is_none() && candidate.id == partner {
            placement.rank = Some(nearest);
            placement.band = Some(candidate.band.clone());
        }
    }
    placement
}

/// The output-budget refusal and warning a match is sent again in halves for.
pub fn too_large(result: &Value) -> bool {
    let refused = result.get("success") == Some(&Value::Bool(false))
        && result.pointer("/error/code").and_then(Value::as_str) == Some("OUTPUT_BUDGET_EXCEEDED");
    refused || crate::score::has_warning(result, "RESULTS_LIMITED")
}
