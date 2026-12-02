//! Scoring: retrieval recall at 1, 5 and 10, as counts over `n` with the rate beside each, and
//! what the host did to the text it was given.
//!
//! A question scores a hit at k when any of its evidence sessions is among the first k sessions
//! its recall returned (hits collapsed to sessions, [`crate::mapping::collapse`]). Abstention
//! questions (`_abs`) are counted and never scored or run: each refers to an event its haystack
//! does not hold, so it has no answer location, and LongMemEval's authors skip all of them in
//! their own retrieval evaluation.

use std::collections::{BTreeMap, HashSet};

use serde::Serialize;
use serde_json::Value;

/// The cut-offs recall is reported at.
pub const KS: [usize; 3] = [1, 5, 10];

/// The rank of the first evidence session among `sessions`, from 1, or `None` when none is there.
pub fn first_evidence_rank(sessions: &[String], evidence: &[String]) -> Option<usize> {
    let evidence: HashSet<&str> = evidence.iter().map(String::as_str).collect();
    sessions
        .iter()
        .position(|session| evidence.contains(session.as_str()))
        .map(|index| index + 1)
}

/// A count over `n` and its rate.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Rate {
    /// Questions with a hit at this cut-off.
    pub hits: usize,
    /// Questions scored.
    pub n: usize,
    /// `hits / n`, rounded to four places; `None` when `n` is 0.
    pub rate: Option<f64>,
}

impl Rate {
    fn of(hits: usize, n: usize) -> Self {
        let rate = (n > 0).then(|| {
            #[allow(clippy::cast_precision_loss)]
            let exact = hits as f64 / n as f64;
            (exact * 10_000.0).round() / 10_000.0
        });
        Self { hits, n, rate }
    }
}

/// Recall at 1, 5 and 10 over a set of questions.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Recall {
    n: usize,
    hits: [usize; KS.len()],
}

impl Recall {
    /// Adds one scored question whose first evidence session came at `rank`.
    pub fn add(&mut self, rank: Option<usize>) {
        self.n += 1;
        for (slot, k) in self.hits.iter_mut().zip(KS) {
            if rank.is_some_and(|rank| rank <= k) {
                *slot += 1;
            }
        }
    }

    /// Questions scored.
    pub fn n(&self) -> usize {
        self.n
    }

    /// The count and rate at each cut-off, keyed `at1`, `at5` and `at10`.
    pub fn rates(&self) -> BTreeMap<String, Rate> {
        KS.iter()
            .zip(self.hits)
            .map(|(k, hits)| (format!("at{k}"), Rate::of(hits, self.n)))
            .collect()
    }
}

/// What the host did to the text it was given, summed over a run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCounts {
    /// `memory-capture` calls made.
    pub capture_calls: usize,
    /// Sessions captured.
    pub sessions: usize,
    /// Sessions with no turn, which nothing was captured for.
    pub empty_sessions: usize,
    /// Parts captured, one entry each.
    pub parts: usize,
    /// Turns longer than a part, cut inside the turn.
    pub turns_cut: usize,
    /// Entries the host created.
    pub created: u64,
    /// Entries the host stored as an observation of a record it already held.
    pub observed: u64,
    /// Entries the host replayed from an earlier call's receipt.
    pub replayed: u64,
    /// Entries an erased prefix stopped (the receipt's `refused`).
    pub refused: u64,
    /// Entries that matched the injection or hidden-text scan (the receipt's `flagged`).
    pub flagged: u64,
    /// Masked secrets, by kind (the receipts' `redactions`).
    pub redactions: BTreeMap<String, u64>,
    /// Recalls that dropped hits to fit the output budget (`RESULTS_LIMITED`).
    pub results_limited: usize,
    /// Recalls whose query left out words for the 32-term cap.
    pub queries_truncated: usize,
    /// Hits whose record id no capture returned.
    pub unmapped_hits: usize,
}

impl HostCounts {
    /// Adds one capture receipt's `data`.
    pub fn add_receipt(&mut self, data: &Value) {
        let count = |key: &str| data.get(key).and_then(Value::as_u64).unwrap_or(0);
        self.capture_calls += 1;
        self.created += count("created");
        self.observed += count("observed");
        self.replayed += count("replayed");
        self.refused += count("refused");
        self.flagged += count("flagged");
        for redaction in data
            .get("redactions")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if let (Some(kind), Some(n)) = (
                redaction.get("kind").and_then(Value::as_str),
                redaction.get("count").and_then(Value::as_u64),
            ) {
                *self.redactions.entry(kind.to_owned()).or_default() += n;
            }
        }
    }

    /// Adds another run's counts.
    pub fn merge(&mut self, other: &Self) {
        self.capture_calls += other.capture_calls;
        self.sessions += other.sessions;
        self.empty_sessions += other.empty_sessions;
        self.parts += other.parts;
        self.turns_cut += other.turns_cut;
        self.created += other.created;
        self.observed += other.observed;
        self.replayed += other.replayed;
        self.refused += other.refused;
        self.flagged += other.flagged;
        for (kind, n) in &other.redactions {
            *self.redactions.entry(kind.clone()).or_default() += n;
        }
        self.results_limited += other.results_limited;
        self.queries_truncated += other.queries_truncated;
        self.unmapped_hits += other.unmapped_hits;
    }
}

/// Whether a command result carries the warning `code`.
pub fn has_warning(result: &Value, code: &str) -> bool {
    result
        .get("warnings")
        .and_then(Value::as_array)
        .is_some_and(|warnings| {
            warnings
                .iter()
                .any(|warning| warning.get("code").and_then(Value::as_str) == Some(code))
        })
}
