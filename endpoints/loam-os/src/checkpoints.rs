//! `checkpoint-list` and checkpoint classification (`current`, `stale`, newest-first ordering;
//! M2 step 2, #4874).
//!
//! `checkpoint-create` arrives in step 3 (#4875). A checkpoint is `stale` when its image digest
//! differs from the repository's currently pinned image digest, and `current` when it is the
//! newest non-stale ready checkpoint for its repository.

use serde::Deserialize;
use serde_json::{Value, json};
use umbel_sdk::{Outcome, failure, success};

use crate::config::Config;
use crate::machines::{gb, parse, records_unreadable};
use crate::records::{CheckpointRecord, CheckpointState, Records};

/// What `REPOSITORY_NOT_ALLOWED` tells the caller.
const SEE_HOST_STATUS: &str =
    "Call host-status for the repositories this host offers, and ask for one of those names.";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListInput {
    repository: String,
}

/// What checkpoint commands need of the host.
pub(crate) struct Checkpoints<'a> {
    pub(crate) config: &'a Config,
    pub(crate) records: &'a dyn Records,
}

fn created_ms(record: &CheckpointRecord) -> Option<i64> {
    record
        .created_at
        .as_deref()
        .and_then(|text| afd::ClockInstant::parse(text).ok())
        .map(afd::ClockInstant::as_millis)
}

/// Ready checkpoints of `repository`, sorted newest-first, each paired with `(current, stale)`.
///
/// A checkpoint is `stale` when `pinned_digest` is `None` or differs from the checkpoint's image
/// digest. `current` is `true` for the newest non-stale checkpoint alone.
pub(crate) fn classify<'a>(
    checkpoints: &'a [CheckpointRecord],
    repository: &str,
    pinned_digest: Option<&str>,
) -> Vec<(&'a CheckpointRecord, bool, bool)> {
    let mut matching: Vec<&CheckpointRecord> = checkpoints
        .iter()
        .filter(|cp| cp.repository == repository && cp.state == CheckpointState::Ready)
        .collect();
    matching.sort_by(|a, b| {
        (created_ms(b), b.created_at.as_deref(), b.id.as_str()).cmp(&(
            created_ms(a),
            a.created_at.as_deref(),
            a.id.as_str(),
        ))
    });
    let mut found_current = false;
    matching
        .into_iter()
        .map(|cp| {
            let stale = pinned_digest != Some(cp.image.digest.as_str());
            let current = !stale && !found_current;
            if current {
                found_current = true;
            }
            (cp, current, stale)
        })
        .collect()
}

/// A checkpoint as `checkpoint-list` (and later `checkpoint-create`) returns it.
pub(crate) fn view(checkpoint: &CheckpointRecord, current: bool, stale: bool) -> Value {
    let mut value = json!({
        "id": checkpoint.id,
        "repository": checkpoint.repository,
        "head": checkpoint.head,
        "base": checkpoint.base,
        "image": {
            "name": checkpoint.image.name,
            "digest": checkpoint.image.digest,
        },
        "digest": checkpoint.digest,
        "sizeGb": checkpoint.size_bytes.map(gb),
        "current": current,
        "stale": stale,
    });
    if let Some(machine) = &checkpoint.machine {
        value["machine"] = json!(machine);
    }
    if let Some(run) = &checkpoint.run {
        value["run"] = json!(run);
    }
    if let Some(created_at) = &checkpoint.created_at {
        value["createdAt"] = json!(created_at);
    }
    value
}

impl Checkpoints<'_> {
    /// `checkpoint-list`.
    pub(crate) fn list(&self, input: Value) -> Outcome {
        match self.try_list(input) {
            Ok(outcome) | Err(outcome) => outcome,
        }
    }

    fn try_list(&self, input: Value) -> Result<Outcome, Outcome> {
        let input: ListInput = parse(input)?;
        let Some(repository) = self.config.repositories.get(&input.repository) else {
            return Err(failure(
                "REPOSITORY_NOT_ALLOWED",
                &format!(
                    "the host is not set up for repository `{}`",
                    input.repository
                ),
                SEE_HOST_STATUS,
            )
            .with_error_details(json!({
                "repository": input.repository,
                "repositories": self.config.repositories.keys().collect::<Vec<_>>(),
            })));
        };
        let pinned_digest = self
            .config
            .images
            .get(&repository.image)
            .and_then(|image| image.digest());
        let all = self
            .records
            .checkpoints()
            .map_err(|error| records_unreadable(&error))?;
        let listed: Vec<Value> = classify(&all, &input.repository, pinned_digest)
            .into_iter()
            .map(|(cp, current, stale)| view(cp, current, stale))
            .collect();
        Ok(success(json!({ "checkpoints": listed })))
    }
}
