//! The loader for LongMemEval's `longmemeval_s` (the authors' cleaned release).
//!
//! The file is one JSON array of questions. Each question carries its own haystack of chat
//! sessions, with their ids and dates, and the ids of the sessions that hold the evidence for its
//! answer. A question whose id ends in `_abs` is an abstention question: the answer is not in the
//! haystack.

use std::collections::HashSet;
use std::path::Path;

use serde::{Deserialize, Deserializer};

use crate::BenchError;
use crate::pins::{FilePin, VerifiedFile, read_verified};

/// The suffix of an abstention question's id.
pub const ABSTENTION_SUFFIX: &str = "_abs";

/// One question and its haystack.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Question {
    /// The question's id, unique in the file.
    pub question_id: String,
    /// The question's type, such as `multi-session`; the split is stratified by it.
    pub question_type: String,
    /// The question's text.
    pub question: String,
    /// The question's date, as the dataset writes it.
    pub question_date: String,
    /// The labelled answer. The dataset writes a few as numbers; they are read as text.
    #[serde(deserialize_with = "text_or_number")]
    pub answer: String,
    /// The ids of the haystack sessions that hold the evidence for the answer.
    pub answer_session_ids: Vec<String>,
    /// Each haystack session's date, in the order of `haystack_sessions`.
    pub haystack_dates: Vec<String>,
    /// Each haystack session's id, in the order of `haystack_sessions`. An id can repeat.
    pub haystack_session_ids: Vec<String>,
    /// The haystack's sessions, each a list of turns.
    pub haystack_sessions: Vec<Vec<Turn>>,
}

/// One turn of a haystack session.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Turn {
    /// `user` or `assistant`.
    pub role: String,
    /// The turn's text.
    pub content: String,
    /// Set on the turns that hold the evidence, where the dataset marks them.
    #[serde(default)]
    pub has_answer: Option<bool>,
}

impl Question {
    /// Whether this is an abstention question, whose id ends in `_abs`.
    pub fn is_abstention(&self) -> bool {
        self.question_id.ends_with(ABSTENTION_SUFFIX)
    }
}

/// The group a question is assigned to a split side with: its id without the suffix `_abs`. An
/// abstention question is its base question reworded so the haystack no longer answers it, so the
/// two share a group and land on one side (the owner's decision of 2026-12-02 on #3697).
pub fn split_group(question_id: &str) -> &str {
    question_id
        .strip_suffix(ABSTENTION_SUFFIX)
        .filter(|base| !base.is_empty())
        .unwrap_or(question_id)
}

fn text_or_number<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum TextOrNumber {
        Text(String),
        Number(serde_json::Number),
    }
    Ok(match TextOrNumber::deserialize(deserializer)? {
        TextOrNumber::Text(text) => text,
        TextOrNumber::Number(number) => number.to_string(),
    })
}

/// Parses and checks a `longmemeval_s` file's bytes.
///
/// It refuses a file that is not the dataset's shape: a question id that repeats, haystack ids,
/// dates and sessions of different lengths, or an evidence session that is not in the haystack.
pub fn parse(bytes: &[u8]) -> Result<Vec<Question>, BenchError> {
    let questions: Vec<Question> = serde_json::from_slice(bytes).map_err(|error| {
        BenchError::new(
            "DATASET_INVALID",
            format!("the file is not LongMemEval's shape: {error}"),
            "Check that the file is the pinned longmemeval_s_cleaned.json",
        )
    })?;
    let mut ids = HashSet::new();
    for question in &questions {
        let id = &question.question_id;
        if id.is_empty() || !ids.insert(id.as_str()) {
            return Err(shape(format!("question id `{id}` is empty or repeats")));
        }
        let sessions = question.haystack_sessions.len();
        if question.haystack_session_ids.len() != sessions
            || question.haystack_dates.len() != sessions
        {
            return Err(shape(format!(
                "question `{id}` has {} session ids, {} dates and {sessions} sessions",
                question.haystack_session_ids.len(),
                question.haystack_dates.len()
            )));
        }
        let haystack: HashSet<&str> = question
            .haystack_session_ids
            .iter()
            .map(String::as_str)
            .collect();
        if let Some(missing) = question
            .answer_session_ids
            .iter()
            .find(|session| !haystack.contains(session.as_str()))
        {
            return Err(shape(format!(
                "question `{id}` names evidence session `{missing}`, which is not in its haystack"
            )));
        }
    }
    Ok(questions)
}

fn shape(message: String) -> BenchError {
    BenchError::new(
        "DATASET_INVALID",
        message,
        "Check that the file is the pinned longmemeval_s_cleaned.json",
    )
}

/// Checks the file at `path` against `pin` ([`read_verified`]), then parses it.
pub fn load(path: &Path, pin: &FilePin) -> Result<(VerifiedFile, Vec<Question>), BenchError> {
    let (verified, bytes) = read_verified(path, pin)?;
    let questions = parse(&bytes)?;
    Ok((verified, questions))
}
