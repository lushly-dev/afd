//! A step's pass line: whether its own output printed it (#3475).

use std::path::Path;

use super::{Observed, RunState};
use crate::records::StepRecord;
use crate::runtime::RuntimeError;

/// Whether a line of the log between `start` and `end` (a step's own bytes) starts with `line`.
/// Read in pieces, so a log of any size, or a line of any length, costs no more memory.
pub(super) fn printed(log: &Path, start: u64, end: u64, line: &str) -> std::io::Result<bool> {
    use std::io::{BufRead as _, Read as _, Seek as _, SeekFrom};
    let needle = line.as_bytes();
    let mut file = std::fs::File::open(log)?;
    file.seek(SeekFrom::Start(start))?;
    let mut reader = std::io::BufReader::new(file.take(end.saturating_sub(start)));
    // How much of `needle` the current line has matched so far; `None` once it differs.
    let mut matched = Some(0);
    loop {
        let piece = reader.fill_buf()?;
        if piece.is_empty() {
            return Ok(false);
        }
        let length = piece.len();
        for &byte in piece {
            if byte == b'\n' {
                matched = Some(0);
            } else if let Some(at) = matched {
                matched = (needle.get(at) == Some(&byte)).then_some(at + 1);
                if matched == Some(needle.len()) {
                    return Ok(true);
                }
            }
        }
        reader.consume(length);
    }
}

/// Settle `observed` for `step`, which exited 0 without printing its pass line: the branch's,
/// unless the machine could not be reached after it (`unreached`), as for a non-zero exit.
pub(super) fn settle(observed: &mut Observed, step: &StepRecord, unreached: Option<RuntimeError>) {
    observed.state = RunState::Failed;
    observed.failed = Some(step.label.clone());
    if let Some(error) = unreached {
        observed.fault = Some("host");
        observed.reason = Some(format!(
            "the machine could not be reached after step `{}` ended without its pass line: {error}",
            step.label
        ));
    } else {
        observed.fault = Some("branch");
        observed.reason = Some(format!(
            "step `{}` exited 0 without printing its pass line `{}`, so it did not pass",
            step.label,
            step.pass_line.as_deref().unwrap_or_default()
        ));
    }
}
