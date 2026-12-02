//! The one error type: a stable code, what happened and what to do about it.

use std::fmt;

use serde::Serialize;

/// A refusal or failure, shaped like an AFD `CommandResult` error: every one carries a
/// `suggestion`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BenchError {
    /// A stable `UPPER_SNAKE` code, such as `DATASET_DIGEST_MISMATCH`.
    pub code: &'static str,
    /// What happened.
    pub message: String,
    /// What the person running the benchmark can do next.
    pub suggestion: String,
}

impl BenchError {
    /// An error with `code`, `message` and `suggestion`.
    pub fn new(
        code: &'static str,
        message: impl Into<String>,
        suggestion: impl Into<String>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            suggestion: suggestion.into(),
        }
    }
}

impl fmt::Display for BenchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {} ({})", self.code, self.message, self.suggestion)
    }
}

impl std::error::Error for BenchError {}
