//! The terminal's side of `mail-sender-screen-batch` (the app's amendment,
//! E3; step F7f): the preview the person reads before deciding on senders.

use std::io::Write;

use crate::PROGRAM;
use crate::cli::{DraftSendPrep, Runner, printable};

/// Reads the batch's preview before the person decides on senders at the
/// terminal (the app's amendment, E3): fills in `digest` when omitted,
/// refuses what the batch refuses before its hold, and shows each sender
/// with its decision, what changes, and its address and name as written in
/// its mail, made safe.
pub(crate) fn prepare_screen_batch(
    input: &mut serde_json::Value,
    runner: &(dyn Runner + Sync),
    runtime: &tokio::runtime::Runtime,
    err: &mut dyn Write,
) -> std::io::Result<DraftSendPrep> {
    let digest = input.get("digest").filter(|digest| !digest.is_null());
    if !input
        .get("decisions")
        .is_some_and(serde_json::Value::is_array)
        || digest.is_some_and(|digest| !digest.is_string())
    {
        // Let the registry return its standard validation error.
        return Ok(DraftSendPrep::Ready(Vec::new()));
    }
    let mut show_input = serde_json::json!({ "decisions": input["decisions"] });
    if let Some(digest) = digest {
        show_input["digest"] = digest.clone();
    }
    let shown = runtime.block_on(runner.run(crate::screen_batch::SHOW, show_input, true, None));
    let Some(data) = shown.data.filter(|_| shown.success) else {
        if let Some(error) = shown.error {
            return Ok(DraftSendPrep::Reject(error));
        }
        writeln!(
            err,
            "{PROGRAM}: the batch's preview could not be read; `mail-sender-screen-batch-show` says why. Nothing was decided."
        )?;
        return Ok(DraftSendPrep::Stop);
    };
    let Some(current) = data.get("digest").and_then(serde_json::Value::as_str) else {
        writeln!(
            err,
            "{PROGRAM}: the batch's preview carried no digest. Nothing was decided."
        )?;
        return Ok(DraftSendPrep::Stop);
    };
    if input.get("digest").is_none_or(serde_json::Value::is_null)
        && let Some(object) = input.as_object_mut()
    {
        object.insert("digest".to_string(), serde_json::json!(current));
    }
    let mut lines = Vec::new();
    for one in data["decisions"].as_array().into_iter().flatten() {
        let word = |field: &str| one[field].as_str().unwrap_or("undecided");
        let doing = match word("decision") {
            "in" => "screen it in, so its mail is known",
            "out" => "block it",
            _ => "take the decision on it back",
        };
        let changes = one["changes"].as_u64().unwrap_or(0);
        let held = if changes == 1 {
            "held message changes"
        } else {
            "held messages change"
        };
        let written = match one["written"].as_u64().unwrap_or(0) {
            0 => "You have never written to it.".to_string(),
            1 => "You have written to it once.".to_string(),
            n => format!("You have written to it {n} times."),
        };
        lines.push(format!(
            "Sender {}: {doing} (now {}); {changes} {held} class. {written}",
            one["sender"],
            word("current")
        ));
        let text = |field: &str| {
            one["content"][field]
                .as_str()
                .map(printable)
                .unwrap_or_default()
        };
        lines.push(format!(
            "  Its address, as written in its mail: {}",
            text("address")
        ));
        let name = text("name");
        if !name.is_empty() {
            lines.push(format!("  Its name, as written in its mail: {name}"));
        }
    }
    Ok(DraftSendPrep::Ready(lines))
}
