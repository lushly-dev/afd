//! Checkpoint resolution and mount helpers for `machine-create` (M2 step 4, #4876).
//!
//! Validates a requested checkpoint (`"current"` or a `c-…` id) before any volume or container is
//! allocated on the runtime: stale image digests refuse with `CHECKPOINT_STALE`, and missing,
//! incomplete or foreign-repository checkpoints refuse with `NOT_FOUND`.

use std::collections::BTreeMap;

use serde_json::json;
use umbel_sdk::{Outcome, failure};

use crate::checkpoints::classify;
use crate::machines::records_unreadable;
use crate::records::{CheckpointRecord, CheckpointState, ImageRecord, Records, is_record_id};
use crate::runtime::{CheckpointMount, MOUNTS, Runtime};

/// Resolve a `machine-create` `checkpoint` input (`"current"` or an explicit checkpoint id)
/// against `repository`, the repository's pinned image (`repo_pinned_digest`), and the requested
/// pinned `wanted` image.
///
/// Checked before any volume is allocated or any broken machine is replaced:
/// - Unsupported runtime -> `CHECKPOINTS_UNSUPPORTED` (naming the runtime).
/// - Unknown id, non-`Ready` checkpoint, or a checkpoint belonging to another repository (even on
///   the same image) -> `NOT_FOUND` (suggestion naming `checkpoint-list`).
/// - `"current"` resolves against `repo_pinned_digest` (matching `checkpoint-list`), then verifies
///   that the selected checkpoint matches `wanted.digest`; a digest mismatch or `"current"` when
///   only stale checkpoints exist -> `CHECKPOINT_STALE` (suggestion naming `checkpoint-create`).
pub(super) fn resolve(
    records: &dyn Records,
    runtime: &dyn Runtime,
    repository: &str,
    repo_pinned_digest: Option<&str>,
    wanted: &ImageRecord,
    requested: &str,
) -> Result<CheckpointRecord, Outcome> {
    if !runtime.supports_checkpoints() {
        let kind = runtime.kind();
        return Err(failure(
            "CHECKPOINTS_UNSUPPORTED",
            &format!(
                "the {kind} runtime keeps no checkpoints; Loam OS checkpoints require Docker with XFS reflinks"
            ),
            &format!(
                "Omit checkpoint in machine-create to start a cold machine on {kind}, or move the host to Docker; call host-status to inspect the runtime."
            ),
        )
        .with_error_details(json!({ "runtime": kind })));
    }
    let all = records
        .checkpoints()
        .map_err(|error| records_unreadable(&error))?;
    if requested == "current" {
        let classified = classify(&all, repository, repo_pinned_digest);
        if let Some((cp, _, _)) = classified.iter().find(|(_, current, _)| *current) {
            if cp.image.digest != wanted.digest {
                return Err(checkpoint_stale(cp, wanted));
            }
            return verify_volumes(cp);
        }
        if let Some((stale, _, _)) = classified.first() {
            return Err(checkpoint_stale_current(
                repository,
                stale,
                repo_pinned_digest,
                wanted,
            ));
        }
        return Err(checkpoint_not_found(repository, requested));
    }
    if !is_record_id(requested) {
        return Err(checkpoint_not_found(repository, requested));
    }
    let Some(cp) = all.iter().find(|cp| {
        cp.id == requested && cp.state == CheckpointState::Ready && cp.repository == repository
    }) else {
        return Err(checkpoint_not_found(repository, requested));
    };
    if cp.image.digest != wanted.digest {
        return Err(checkpoint_stale(cp, wanted));
    }
    verify_volumes(cp)
}

fn verify_volumes(cp: &CheckpointRecord) -> Result<CheckpointRecord, Outcome> {
    if let Some(missing) = MOUNTS
        .iter()
        .find(|mount| !cp.volumes.contains_key(**mount))
    {
        return Err(failure(
            "RECORDS_UNREADABLE",
            &format!(
                "checkpoint `{}`'s record names no `{missing}` volume, so no machine can start from it",
                cp.id
            ),
            "Create a fresh checkpoint on the base branch with checkpoint-create, or omit checkpoint in machine-create for a cold machine.",
        )
        .with_error_details(json!({ "checkpoint": cp.id, "mount": missing })));
    }
    Ok(cp.clone())
}

fn checkpoint_not_found(repository: &str, requested: &str) -> Outcome {
    failure(
        "NOT_FOUND",
        &format!("repository `{repository}` has no checkpoint `{requested}`"),
        "Call checkpoint-list for the checkpoints available for this repository, or omit checkpoint in machine-create to start a cold machine.",
    )
    .with_error_details(json!({
        "repository": repository,
        "checkpoint": requested,
    }))
}

fn checkpoint_stale_current(
    repository: &str,
    cp: &CheckpointRecord,
    repo_pinned_digest: Option<&str>,
    wanted: &ImageRecord,
) -> Outcome {
    if cp.image.digest != wanted.digest {
        return checkpoint_stale(cp, wanted);
    }
    let pinned = repo_pinned_digest.unwrap_or("unpinned");
    failure(
        "CHECKPOINT_STALE",
        &format!(
            "repository `{repository}` has no current checkpoint on its pinned image ({pinned}); newest checkpoint `{}` was made on `{}` ({})",
            cp.id, cp.image.name, cp.image.digest
        ),
        "Build a new checkpoint on the current image with checkpoint-create (from a fresh cold machine on the base branch), or pass an explicit checkpoint id or omit checkpoint in machine-create.",
    )
    .with_error_details(json!({
        "checkpoint": cp.id,
        "checkpointImage": { "name": cp.image.name, "digest": cp.image.digest },
        "image": { "name": wanted.name, "digest": wanted.digest },
    }))
}

fn checkpoint_stale(cp: &CheckpointRecord, wanted: &ImageRecord) -> Outcome {
    failure(
        "CHECKPOINT_STALE",
        &format!(
            "checkpoint `{}` was made on image `{}` ({}), not `{}` ({})",
            cp.id, cp.image.name, cp.image.digest, wanted.name, wanted.digest
        ),
        "Build a new checkpoint on the current image with checkpoint-create (from a fresh cold machine on the base branch), or omit checkpoint in machine-create to start a cold machine.",
    )
    .with_error_details(json!({
        "checkpoint": cp.id,
        "checkpointImage": { "name": cp.image.name, "digest": cp.image.digest },
        "image": { "name": wanted.name, "digest": wanted.digest },
    }))
}

/// Mount copy pairs from `cp`'s volumes into `target_volumes`, in [`MOUNTS`] order.
pub(super) fn clone_mounts(
    cp: &CheckpointRecord,
    target_volumes: &BTreeMap<String, String>,
) -> Vec<CheckpointMount> {
    MOUNTS
        .iter()
        .filter_map(|mount| {
            Some(CheckpointMount {
                mount: (*mount).to_owned(),
                source: cp.volumes.get(*mount)?.clone(),
                target: target_volumes.get(*mount)?.clone(),
            })
        })
        .collect()
}

/// Per-mount disk baseline bytes for a machine created from `cp`.
pub(super) fn baselines(cp: &CheckpointRecord) -> BTreeMap<String, u64> {
    MOUNTS
        .iter()
        .filter_map(|mount| {
            let bytes = cp.mount_bytes.get(*mount).copied()?;
            Some(((*mount).to_owned(), bytes))
        })
        .collect()
}
