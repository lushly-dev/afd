//! `checkpoint-list` (M2 step 2, #4874) and `checkpoint-create` (M2 step 3, #4875): listing,
//! classification (`current`, `stale`, newest-first ordering), eligibility refusal table, machine
//! reservation through copy, idempotence, and rollback.
//!
//! A checkpoint is `stale` when its image digest differs from the repository's currently pinned
//! image digest, and `current` when it is the newest non-stale ready checkpoint for its
//! repository.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::{Value, json};
use umbel_sdk::{Cx, Outcome, failure, success};

use crate::config::{CheckpointStep, Config};
use crate::disk::DiskGauge;
use crate::machines::{
    MACHINE_HELD, draw, gb, is_held, iso, naming, now_ms, parse, records_unreadable,
    records_unwritable, reference_of, runtime_unavailable,
};
use crate::records::{
    CheckpointRecord, CheckpointState, MachineRecord, MachineState, RECORD_VERSION, Records,
    RunRecord, RunState, StepRecord, is_record_id,
};
use crate::runtime::{
    CheckpointMount, CheckpointSpec, MOUNTS, Runtime, StopError, cache_volume_name,
    checkpoint_helper_name, checkpoint_volumes, halt_owned, not_ours,
};
use crate::supervisor::Supervision;

/// What `REPOSITORY_NOT_ALLOWED` tells the caller.
const SEE_HOST_STATUS: &str =
    "Call host-status for the repositories this host offers, and ask for one of those names.";

/// How often a new checkpoint id is drawn again when it collides with a record or runtime object.
const ID_DRAWS: usize = 4;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListInput {
    repository: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateInput {
    machine: String,
}

/// What checkpoint commands need of the host.
pub(crate) struct Checkpoints<'a> {
    pub(crate) config: &'a Config,
    pub(crate) runtime: &'a Arc<dyn Runtime>,
    pub(crate) records: &'a dyn Records,
    pub(crate) disk: &'a DiskGauge,
    /// Shared lifecycle lock held by machine and run state transitions; never held across the
    /// blocking runtime volume copy.
    pub(crate) lock: &'a Mutex<()>,
    pub(crate) supervision: Option<&'a Arc<Supervision>>,
    pub(crate) host: &'a str,
    /// Checkpoint ids actively being created by this host process so `host-recover` never treats
    /// them as interrupted.
    pub(crate) in_flight: &'a Mutex<BTreeSet<String>>,
}

/// Removes an in-flight checkpoint id when `checkpoint-create` returns or unwinds.
struct InFlightGuard<'a> {
    set: &'a Mutex<BTreeSet<String>>,
    id: String,
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.set
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.id);
    }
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

/// A checkpoint as `checkpoint-list` and `checkpoint-create` return it.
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

fn checkpoints_unsupported(kind: &str) -> Outcome {
    failure(
        "CHECKPOINTS_UNSUPPORTED",
        &format!(
            "the {kind} runtime keeps no checkpoints; Loam OS checkpoints require Docker with XFS reflinks"
        ),
        &format!(
            "Run machines cold on {kind} (omit checkpoint in machine-create), or move the host to Docker; call host-status to inspect the runtime."
        ),
    )
    .with_error_details(json!({ "runtime": kind }))
}

fn machine_not_found(id: &str) -> Outcome {
    failure(
        "NOT_FOUND",
        &format!("the host has no machine `{id}`"),
        "Call machine-list for the host's machines, or machine-create for the repository's base branch.",
    )
    .with_error_details(json!({ "machine": id }))
}

fn normalize_env(env: Option<&BTreeMap<String, String>>) -> Option<&BTreeMap<String, String>> {
    env.filter(|map| !map.is_empty())
}

/// Which field of `step` differs from `configured`, if any: every field must match and no extra
/// `env` may be added.
fn step_mismatch(step: &StepRecord, configured: &CheckpointStep) -> Option<&'static str> {
    if step.label != configured.label {
        return Some("label");
    }
    if step.args != configured.args {
        return Some("args");
    }
    if step.network != configured.network {
        return Some("network");
    }
    if step.timeout_seconds != configured.timeout_seconds {
        return Some("timeoutSeconds");
    }
    if normalize_env(step.env.as_ref()) != normalize_env(configured.env.as_ref()) {
        return Some("env");
    }
    if step.pass_line != configured.pass_line {
        return Some("passLine");
    }
    None
}

/// The mount name on `machine` that is backed by a shared volume (either a legacy repository
/// shared cache volume or a volume also listed on another active machine), if any.
pub(crate) fn shared_mount<'a>(
    machine: &'a MachineRecord,
    all_machines: &[MachineRecord],
    host: &str,
) -> Option<&'a str> {
    let cache = cache_volume_name(&machine.repository, host);
    for (mount, volume) in &machine.volumes {
        if volume == &cache || crate::runtime::is_legacy_cache_volume(volume) {
            return Some(mount.as_str());
        }
        if all_machines.iter().any(|other| {
            other.id != machine.id
                && other.state.is_active()
                && other.volumes.values().any(|v| v == volume)
        }) {
            return Some(mount.as_str());
        }
    }
    None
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

    /// `checkpoint-create`.
    pub(crate) fn create(&self, input: Value, cx: &Cx) -> Outcome {
        match self.try_create(input, cx) {
            Ok(outcome) | Err(outcome) => outcome,
        }
    }

    #[allow(clippy::too_many_lines)]
    fn try_create(&self, input: Value, cx: &Cx) -> Result<Outcome, Outcome> {
        let input: CreateInput = parse(input)?;
        if !self.runtime.supports_checkpoints() {
            return Err(checkpoints_unsupported(self.runtime.kind()));
        }
        if !is_record_id(&input.machine) {
            return Err(machine_not_found(&input.machine));
        }
        // Check clock availability before taking any reservation.
        let started_now = now_ms(cx)?;

        // Follow the host's lock order: machine step_guard before the shared lifecycle lock
        // (#3409). Only take a guard for a machine that exists.
        let guard = match self.supervision {
            Some(supervision) => match self.records.machine(&input.machine) {
                Ok(Some(_)) => Some(supervision.step_guard(&input.machine)),
                Ok(None) => return Err(machine_not_found(&input.machine)),
                Err(error) => return Err(records_unreadable(&error)),
            },
            None => None,
        };

        let (machine, run, image, container, cp_id, target_volumes, mounts, in_flight) = {
            let _guarded = guard.as_deref().map(|guard| {
                guard
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
            });
            let _held = self
                .lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);

            let machine = match self.records.machine(&input.machine) {
                Ok(Some(machine)) => machine,
                Ok(None) => return Err(machine_not_found(&input.machine)),
                Err(error) => return Err(records_unreadable(&error)),
            };

            if matches!(
                machine.state,
                MachineState::Broken | MachineState::Destroyed
            ) {
                let state_text = if machine.state == MachineState::Broken {
                    "broken"
                } else {
                    "destroyed"
                };
                return Err(failure(
                    "MACHINE_NOT_READY",
                    &format!(
                        "machine `{}` is {state_text}, so no checkpoint can be made from it",
                        machine.id
                    ),
                    if machine.state == MachineState::Broken {
                        "Destroy the broken machine with machine-destroy, make a fresh cold machine for the base branch with machine-create, run its checkpointSteps, and call checkpoint-create."
                    } else {
                        "Make a fresh cold machine for the base branch with machine-create, run its checkpointSteps, and call checkpoint-create."
                    },
                )
                .with_error_details(json!({ "machine": machine.id, "state": machine.state })));
            }

            if is_held(self.records, &machine).map_err(|error| records_unreadable(&error))? {
                return Err(failure(
                    MACHINE_HELD,
                    &format!(
                        "machine `{}` is held for a stop that was not confirmed, so no checkpoint can be made from it",
                        machine.id
                    ),
                    "Destroy it with machine-destroy (which releases the hold once its container is gone), then make a fresh cold machine for the base branch and run its checkpointSteps.",
                )
                .with_error_details(json!({ "machine": machine.id })));
            }

            let runs = self
                .records
                .machine_runs(&machine.id)
                .map_err(|error| records_unreadable(&error))?;
            let running: Vec<String> = runs
                .iter()
                .filter(|run| run.machine == machine.id && run.state == RunState::Running)
                .map(|run| run.id.clone())
                .collect();
            if !running.is_empty() || machine.state == MachineState::Busy {
                return Err(failure(
                    "RUN_ACTIVE",
                    &format!(
                        "machine `{}` has a run active, so no checkpoint can be made from it yet",
                        machine.id
                    ),
                    "Wait for the active run with run-wait or stop it with run-stop, then call checkpoint-create once the run has passed.",
                )
                .with_error_details(json!({ "machine": machine.id, "runs": running })));
            }

            if let Some(existing_cp) = &machine.checkpointing {
                return Err(failure(
                    "CHECKPOINT_IN_PROGRESS",
                    &format!(
                        "checkpoint `{existing_cp}` is already being created from machine `{}`",
                        machine.id
                    ),
                    "Wait for the in-progress checkpoint-create to finish, then call checkpoint-create again or checkpoint-list.",
                )
                .with_retryable(true)
                .with_error_details(json!({
                    "machine": machine.id,
                    "checkpoint": existing_cp,
                })));
            }

            let Some(repository) = self.config.repositories.get(&machine.repository) else {
                return Err(failure(
                    "REPOSITORY_NOT_ALLOWED",
                    &format!(
                        "the host is not set up for repository `{}`",
                        machine.repository
                    ),
                    SEE_HOST_STATUS,
                )
                .with_error_details(json!({
                    "repository": machine.repository,
                    "repositories": self.config.repositories.keys().collect::<Vec<_>>(),
                })));
            };

            if machine.branch != repository.base {
                return Err(failure(
                    "NOT_ON_BASE",
                    &format!(
                        "machine `{}` is for branch `{}`, not `{}`'s base branch `{}`",
                        machine.id, machine.branch, machine.repository, repository.base
                    ),
                    &format!(
                        "Checkpoints come only from the base branch: make a fresh cold machine for `{}` with machine-create, run its configured checkpointSteps, and call checkpoint-create.",
                        repository.base
                    ),
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "for": machine.branch,
                    "base": repository.base,
                })));
            }

            let machine_runs: Vec<&RunRecord> = runs
                .iter()
                .filter(|run| run.machine == machine.id)
                .collect();
            let run = match machine_runs.as_slice() {
                [] => {
                    return Err(failure(
                        "RUN_NOT_PASSED",
                        &format!(
                            "machine `{}` has no passing run yet, so no checkpoint can be made from it",
                            machine.id
                        ),
                        "Run the repository's configured checkpointSteps with run-start, check its outcome with run-get or run-wait, and call checkpoint-create once it passes.",
                    )
                    .with_error_details(json!({
                        "machine": machine.id,
                        "runs": 0,
                    })));
                }
                [only] => (*only).clone(),
                many => {
                    return Err(failure(
                        "RUN_NOT_CONFIGURED",
                        &format!(
                            "machine `{}` has {} runs; a checkpoint comes only from a fresh machine's single run of the repository's configured checkpointSteps",
                            machine.id,
                            many.len()
                        ),
                        "Call host-status for the repository's configured checkpointSteps, destroy this machine with machine-destroy, make a fresh cold machine for the base branch, and run those exact steps once.",
                    )
                    .with_error_details(json!({
                        "machine": machine.id,
                        "runs": many.len(),
                        "reason": "multiple-runs",
                    })));
                }
            };

            if run.state != RunState::Passed {
                return Err(failure(
                    "RUN_NOT_PASSED",
                    &format!(
                        "run `{}` on machine `{}` ended `{}` rather than `passed`, so no checkpoint can be made",
                        run.id,
                        machine.id,
                        serde_json::to_value(run.state)
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_owned))
                            .unwrap_or_default()
                    ),
                    "Call run-get to see why the run did not pass, fix the base branch, and build the checkpoint in a fresh machine.",
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "run": run.id,
                    "state": run.state,
                })));
            }

            // Host's own reading of the base branch head when the run started: both `head` and
            // `base` must match it so a `for: main` machine running another commit never makes a
            // checkpoint.
            let on_base_head = run.base_branch_head.as_deref().is_some_and(|branch_head| {
                run.head == branch_head && run.base.as_deref() == Some(branch_head)
            });
            if !on_base_head {
                return Err(failure(
                    "NOT_ON_BASE",
                    &format!(
                        "run `{}` on machine `{}` did not run with both head and base at `{}`'s base branch `{}` head when the run started",
                        run.id, machine.id, machine.repository, repository.base
                    ),
                    &format!(
                        "Start a fresh cold machine for base branch `{}` and run its configured checkpointSteps with head at the base branch's current head (and base omitted or matching it).",
                        repository.base
                    ),
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "run": run.id,
                    "head": run.head,
                    "base": run.base,
                    "baseBranchHead": run.base_branch_head,
                })));
            }

            let configured = match repository.checkpoint_steps.as_deref() {
                Some(steps) if !steps.is_empty() => steps,
                _ => {
                    return Err(failure(
                        "RUN_NOT_CONFIGURED",
                        &format!(
                            "repository `{}` has no configured checkpointSteps",
                            machine.repository
                        ),
                        "Call host-status to see configured checkpointSteps, and have the operator set checkpoint_steps for this repository before calling checkpoint-create.",
                    )
                    .with_error_details(json!({
                        "machine": machine.id,
                        "run": run.id,
                        "reason": "no-checkpoint-steps",
                    })));
                }
            };

            if run.steps.len() != configured.len() {
                return Err(failure(
                    "RUN_NOT_CONFIGURED",
                    &format!(
                        "run `{}` ran {} step(s), but repository `{}`'s configured checkpointSteps names {}",
                        run.id,
                        run.steps.len(),
                        machine.repository,
                        configured.len()
                    ),
                    "Call host-status for the repository's configured checkpointSteps, destroy this machine, make a fresh cold machine for the base branch, and run those exact steps.",
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "run": run.id,
                    "reason": "step-count",
                    "expected": configured.len(),
                    "actual": run.steps.len(),
                })));
            }

            for (index, (actual, expected)) in run.steps.iter().zip(configured.iter()).enumerate() {
                if let Some(field) = step_mismatch(actual, expected) {
                    return Err(failure(
                        "RUN_NOT_CONFIGURED",
                        &format!(
                            "run `{}` step {index} differs from repository `{}`'s configured checkpointSteps in `{field}`",
                            run.id, machine.repository
                        ),
                        "Call host-status for the repository's configured checkpointSteps, destroy this machine, make a fresh cold machine for the base branch, and run those exact steps with no added env.",
                    )
                    .with_error_details(json!({
                        "machine": machine.id,
                        "run": run.id,
                        "reason": "step-mismatch",
                        "step": index,
                        "field": field,
                    })));
                }
            }

            if let Some(from) = &machine.from {
                return Err(failure(
                    "MACHINE_NOT_READY",
                    &format!(
                        "machine `{}` was created from checkpoint `{}`, not cold; checkpoints come only from cold machines",
                        machine.id, from.checkpoint
                    ),
                    "Destroy this machine with machine-destroy, make a cold machine for the base branch with machine-create (without checkpoint), run its configured checkpointSteps, and call checkpoint-create.",
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "reason": "from-checkpoint",
                    "from": { "checkpoint": from.checkpoint, "head": from.head },
                })));
            }

            let all_machines = self
                .records
                .machines()
                .map_err(|error| records_unreadable(&error))?;
            if let Some(mount) = shared_mount(&machine, &all_machines, self.host) {
                return Err(failure(
                    "MACHINE_NOT_READY",
                    &format!(
                        "machine `{}` mounts a shared `{mount}` volume, so no checkpoint can be made from it",
                        machine.id
                    ),
                    "Checkpoints require private volumes on every mount so no other branch's writes can enter the checkpoint; destroy this machine and use one with private mounts.",
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "reason": "shared-mount",
                    "mount": mount,
                })));
            }

            let Some(image) = machine.image.clone() else {
                return Err(failure(
                    "MACHINE_NOT_READY",
                    &format!("machine `{}`'s record names no image", machine.id),
                    "Destroy this machine with machine-destroy and make a fresh cold machine for the base branch.",
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "reason": "incomplete-record",
                })));
            };
            let Some(container) = machine.container.clone() else {
                return Err(failure(
                    "MACHINE_NOT_READY",
                    &format!("machine `{}`'s record names no container", machine.id),
                    "Destroy this machine with machine-destroy and make a fresh cold machine for the base branch.",
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "reason": "incomplete-record",
                })));
            };
            let missing_mount = MOUNTS
                .iter()
                .find(|mount| !machine.volumes.contains_key(**mount));
            if let Some(mount) = missing_mount {
                return Err(failure(
                    "MACHINE_NOT_READY",
                    &format!(
                        "machine `{}`'s record names no `{mount}` volume",
                        machine.id
                    ),
                    "Destroy this machine with machine-destroy and make a fresh cold machine for the base branch.",
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "reason": "incomplete-record",
                    "mount": mount,
                })));
            }

            // Idempotence: a repeat for the same machine and run returns its existing ready
            // checkpoint with `created: false` and no event or runtime call.
            let checkpoints = self
                .records
                .checkpoints()
                .map_err(|error| records_unreadable(&error))?;
            if let Some(existing) = checkpoints.iter().find(|cp| {
                cp.state == CheckpointState::Ready
                    && cp.machine.as_deref() == Some(machine.id.as_str())
                    && cp.run.as_deref() == Some(run.id.as_str())
            }) {
                let pinned_digest = self
                    .config
                    .images
                    .get(&repository.image)
                    .and_then(|img| img.digest());
                let (current, stale) = classify(&checkpoints, &machine.repository, pinned_digest)
                    .into_iter()
                    .find(|(cp, _, _)| cp.id == existing.id)
                    .map_or((false, true), |(_, current, stale)| (current, stale));
                return Ok(success(json!({
                    "checkpoint": view(existing, current, stale),
                    "created": false,
                }))
                .with_no_change());
            }

            if let Err(error) = self.runtime.version() {
                return Err(runtime_unavailable(self.runtime.as_ref(), &error));
            }
            let on_runtime = self
                .runtime
                .labelled(self.host)
                .map_err(|error| runtime_unavailable(self.runtime.as_ref(), &error))?;
            let taken = |id: &str| {
                let vols = checkpoint_volumes(id);
                let helper = checkpoint_helper_name("create", id);
                checkpoints.iter().any(|cp| cp.id == id)
                    || on_runtime.containers.contains(&helper)
                    || on_runtime.other_containers.contains(&helper)
                    || vols.values().any(|vol| {
                        on_runtime.volumes.contains(vol) || on_runtime.other_volumes.contains(vol)
                    })
            };
            let mut cp_id = draw(cx, "c-")?;
            for _ in 1..ID_DRAWS {
                if !taken(&cp_id) {
                    break;
                }
                cp_id = draw(cx, "c-")?;
            }
            if taken(&cp_id) {
                return Err(failure(
                    "INTERNAL_ERROR",
                    "the host drew only checkpoint ids its records or its runtime already hold",
                    "Call checkpoint-create again; a new draw is almost certain to differ.",
                )
                .with_retryable(true));
            }

            let target_volumes = checkpoint_volumes(&cp_id);
            let mounts: Vec<CheckpointMount> = MOUNTS
                .iter()
                .filter_map(|mount| {
                    Some(CheckpointMount {
                        mount: (*mount).to_owned(),
                        source: machine.volumes.get(*mount)?.clone(),
                        target: target_volumes.get(*mount)?.clone(),
                    })
                })
                .collect();

            // Records first: persist `creating` before copying any volume, and reserve the machine
            // under the lifecycle lock so concurrent `run-start`, idle `machine-destroy`, reaper
            // and concurrent `checkpoint-create` leave it untouched.
            let creating = CheckpointRecord {
                v: RECORD_VERSION,
                id: cp_id.clone(),
                repository: machine.repository.clone(),
                head: run.head.clone(),
                base: run.base.clone().unwrap_or_else(|| run.head.clone()),
                image: image.clone(),
                digest: None,
                size_bytes: None,
                mount_bytes: BTreeMap::new(),
                volumes: target_volumes.clone(),
                machine: Some(machine.id.clone()),
                run: Some(run.id.clone()),
                dispatch_id: cx.call().dispatch_id.clone(),
                created_at: None,
                state: CheckpointState::Creating,
            };
            self.records
                .put_checkpoint(&creating)
                .map_err(|error| records_unwritable(&error, "no checkpoint was started"))?;

            self.in_flight
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(cp_id.clone());
            let in_flight = InFlightGuard {
                set: self.in_flight,
                id: cp_id.clone(),
            };

            let mut reserved = machine.clone();
            reserved.checkpointing = Some(cp_id.clone());
            if let Err(error) = self.records.put_machine(&reserved) {
                let remove_failed = self.records.remove_checkpoint(&cp_id).is_err();
                drop(in_flight);
                if remove_failed {
                    self.request_rebuild();
                }
                return Err(records_unwritable(
                    &error,
                    "the machine could not be reserved and no volumes were copied",
                ));
            }

            (
                machine,
                run,
                image,
                container,
                cp_id,
                target_volumes,
                mounts,
                in_flight,
            )
        };

        // Outside the lifecycle lock: stop the machine's container so nothing can write to its
        // volumes during the copy, then copy its volumes into the checkpoint's volumes.
        match halt_owned(self.runtime.as_ref(), &container, self.host) {
            Ok(None) => {}
            Ok(Some(owner)) => {
                let (code, message) = not_ours(&container, &owner);
                if let Some(state) =
                    self.release_and_drop_creating(&machine.id, &cp_id, None, in_flight)
                {
                    return Err(discarded_refusal(&machine.id, &cp_id, state, &[]));
                }
                return Err(failure(
                    MACHINE_HELD,
                    &format!("machine `{}` could not be stopped for checkpointing: {message}", machine.id),
                    "Resolve the container ownership as the message says, then destroy this machine and build the checkpoint in a fresh one.",
                )
                .with_error_details(json!({ "machine": machine.id, "ownerWarning": code })));
            }
            Err(error)
                if match &error {
                    StopError::Inspect(inner) => inner.is_missing(),
                    StopError::Restart(inner) => {
                        inner.is_missing()
                            && matches!(self.runtime.running(&container), Err(e) if e.is_missing())
                    }
                } =>
            {
                if let Some(state) = self.release_and_drop_creating(
                    &machine.id,
                    &cp_id,
                    Some(crate::recover::CONTAINER_GONE),
                    in_flight,
                ) {
                    return Err(discarded_refusal(&machine.id, &cp_id, state, &[]));
                }
                return Err(failure(
                    "MACHINE_NOT_READY",
                    &format!(
                        "machine `{}`'s container is gone from the runtime, so no checkpoint can be made from it",
                        machine.id
                    ),
                    "Destroy it with machine-destroy, then make a fresh cold machine for the base branch and run its configured checkpointSteps.",
                )
                .with_error_details(json!({
                    "machine": machine.id,
                    "state": MachineState::Broken,
                    "container": "missing",
                })));
            }
            Err(error) => {
                if let Some(state) =
                    self.release_and_drop_creating(&machine.id, &cp_id, None, in_flight)
                {
                    return Err(discarded_refusal(&machine.id, &cp_id, state, &[]));
                }
                return Err(runtime_unavailable(
                    self.runtime.as_ref(),
                    &error.into_error(),
                ));
            }
        }

        let spec = CheckpointSpec {
            checkpoint: cp_id.clone(),
            host: self.host.to_owned(),
            made_by: cx.call().dispatch_id.clone(),
            image: reference_of(self.config, &image),
            mounts,
        };
        let created = match self.runtime.create_checkpoint(&spec) {
            Ok(created) => created,
            Err(error) => {
                let left = self.cleanup_runtime_checkpoint(&cp_id, &target_volumes);
                let changed_state =
                    self.release_and_drop_creating(&machine.id, &cp_id, None, in_flight);
                self.disk.invalidate();
                if let Some(state) = changed_state {
                    return Err(discarded_refusal(&machine.id, &cp_id, state, &left));
                }
                if error.is_unsupported() {
                    return Err(checkpoints_unsupported(self.runtime.kind()));
                }
                return Err(with_left_warning(
                    runtime_unavailable(self.runtime.as_ref(), &error),
                    &left,
                ));
            }
        };

        // Commit phase under the lifecycle lock. `in_flight` is explicitly dropped while holding
        // `_held` (matching `recover.rs`'s `lock -> in_flight` order) before any `request_rebuild`
        // so `host-recover` never sees `cp_id` still in flight after a failed release.
        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let current_machine = match self.records.machine(&machine.id) {
            Ok(Some(found)) => found,
            Ok(None) => {
                let left = self.cleanup_runtime_checkpoint(&cp_id, &target_volumes);
                let remove_failed = self.records.remove_checkpoint(&cp_id).is_err();
                drop(in_flight);
                if remove_failed {
                    self.request_rebuild();
                }
                self.disk.invalidate();
                return Err(with_left_warning(machine_not_found(&machine.id), &left));
            }
            Err(error) => {
                let left = self.cleanup_runtime_checkpoint(&cp_id, &target_volumes);
                let _ = self.records.remove_checkpoint(&cp_id);
                drop(in_flight);
                self.request_rebuild();
                self.disk.invalidate();
                return Err(with_left_warning(records_unreadable(&error), &left));
            }
        };
        if !current_machine.state.is_active()
            || current_machine.state == MachineState::Broken
            || current_machine.checkpointing.as_deref() != Some(cp_id.as_str())
        {
            // E.g. `machine-destroy --force` ran or `host-recover` marked the machine `Broken`
            // while the volumes were being copied: discard the partial checkpoint and clear our
            // reservation if this active (e.g. `Broken`) machine still carries it.
            let state = current_machine.state;
            let left = self.cleanup_runtime_checkpoint(&cp_id, &target_volumes);
            let mut needs_rebuild = self.records.remove_checkpoint(&cp_id).is_err();
            if current_machine.state.is_active()
                && current_machine.checkpointing.as_deref() == Some(cp_id.as_str())
            {
                let mut released = current_machine;
                released.checkpointing = None;
                needs_rebuild |= self.records.put_machine(&released).is_err();
            }
            drop(in_flight);
            if needs_rebuild {
                self.request_rebuild();
            }
            self.disk.invalidate();
            return Err(discarded_refusal(&machine.id, &cp_id, state, &left));
        }

        let finished_now = now_ms(cx).unwrap_or(started_now);
        let ready = CheckpointRecord {
            v: RECORD_VERSION,
            id: cp_id.clone(),
            repository: machine.repository.clone(),
            head: run.head.clone(),
            base: run.base.clone().unwrap_or_else(|| run.head.clone()),
            image,
            digest: Some(created.digest),
            size_bytes: Some(created.size_bytes),
            mount_bytes: created.mount_bytes,
            volumes: target_volumes.clone(),
            machine: Some(machine.id.clone()),
            run: Some(run.id.clone()),
            dispatch_id: cx.call().dispatch_id.clone(),
            created_at: Some(iso(finished_now)),
            state: CheckpointState::Ready,
        };
        if let Err(error) = self.records.put_checkpoint(&ready) {
            let left = self.cleanup_runtime_checkpoint(&cp_id, &target_volumes);
            let mut needs_rebuild = self.records.remove_checkpoint(&cp_id).is_err();
            let mut released = current_machine;
            released.checkpointing = None;
            needs_rebuild |= self.records.put_machine(&released).is_err();
            drop(in_flight);
            if needs_rebuild {
                self.request_rebuild();
            }
            self.disk.invalidate();
            let what = if left.is_empty() {
                "the checkpoint's volumes were removed again".to_owned()
            } else {
                format!(
                    "and these checkpoint objects could not be removed again, so host-status counts them as unlisted: {}",
                    left.join(", ")
                )
            };
            return Err(with_left_warning(records_unwritable(&error, &what), &left));
        }

        let mut released = current_machine;
        released.checkpointing = None;
        if let Err(error) = self.records.put_machine(&released) {
            // The checkpoint record is already `Ready`; remove from `in_flight` first (while still
            // holding `_held`) and request a rebuild so `host-recover` clears the stale machine
            // reservation once records are writable again.
            drop(in_flight);
            self.request_rebuild();
            self.disk.invalidate();
            return Err(records_unwritable(
                &error,
                "the checkpoint is ready, but the machine's reservation could not be cleared",
            ));
        }
        drop(in_flight);

        self.disk.invalidate();
        let pinned_digest = self
            .config
            .repositories
            .get(&machine.repository)
            .and_then(|repo| self.config.images.get(&repo.image))
            .and_then(|img| img.digest());
        let all = self
            .records
            .checkpoints()
            .unwrap_or_else(|_| vec![ready.clone()]);
        let (current, stale) = classify(&all, &machine.repository, pinned_digest)
            .into_iter()
            .find(|(cp, _, _)| cp.id == ready.id)
            .map_or((false, true), |(_, current, stale)| (current, stale));
        Ok(naming(
            success(json!({
                "checkpoint": view(&ready, current, stale),
                "created": true,
            })),
            "checkpoint",
            &ready.id,
        ))
    }

    /// Best-effort cleanup of checkpoint volumes and helper container on the runtime; returns any
    /// object names that could not be removed.
    fn cleanup_runtime_checkpoint(
        &self,
        cp_id: &str,
        volumes: &BTreeMap<String, String>,
    ) -> Vec<String> {
        let mut left = Vec::new();
        let helper = checkpoint_helper_name("create", cp_id);
        if self.runtime.remove_container(&helper, self.host).is_err() {
            left.push(helper);
        }
        for volume in volumes.values() {
            if self.runtime.remove_volume(volume, self.host).is_err() {
                left.push(volume.clone());
            }
        }
        left
    }

    fn request_rebuild(&self) {
        if let Some(supervision) = self.supervision {
            supervision.request_rebuild();
        }
    }

    /// Under the lifecycle lock, clear the machine's reservation (optionally marking it broken if
    /// its container vanished), remove the `creating` checkpoint record, and request a supervisor
    /// rebuild if any cleanup read/write/remove fails.
    ///
    /// Returns `Some(state)` if the machine had already changed state or lost this checkpoint's
    /// reservation (for example, `machine-destroy --force` ran or `host-recover` marked it broken
    /// while we were outside the lock).
    fn release_and_drop_creating(
        &self,
        machine_id: &str,
        cp_id: &str,
        broken_reason: Option<&str>,
        in_flight: InFlightGuard<'_>,
    ) -> Option<MachineState> {
        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut changed_state = None;
        let mut needs_rebuild = false;
        match self.records.machine(machine_id) {
            Ok(Some(mut machine)) => {
                let held_by_us = machine.checkpointing.as_deref() == Some(cp_id);
                if !machine.state.is_active()
                    || machine.state == MachineState::Broken
                    || !held_by_us
                {
                    changed_state = Some(machine.state);
                }
                if machine.state.is_active() && held_by_us {
                    machine.checkpointing = None;
                    if machine.state != MachineState::Broken
                        && let Some(reason) = broken_reason
                    {
                        machine.state = MachineState::Broken;
                        machine.reason = Some(reason.to_owned());
                    }
                    needs_rebuild |= self.records.put_machine(&machine).is_err();
                }
            }
            Ok(None) => {}
            Err(_) => {
                needs_rebuild = true;
            }
        }
        needs_rebuild |= self.records.remove_checkpoint(cp_id).is_err();
        drop(in_flight);
        if needs_rebuild {
            self.request_rebuild();
        }
        changed_state
    }
}

fn with_left_warning(outcome: Outcome, left: &[String]) -> Outcome {
    if left.is_empty() {
        outcome
    } else {
        outcome.with_warning(
            "CHECKPOINT_LEFT_ON_RUNTIME",
            &format!(
                "these checkpoint objects could not be removed again and carry the host's label, so host-status counts them as unlisted: {}",
                left.join(", ")
            ),
        )
    }
}

fn discarded_refusal(
    machine_id: &str,
    cp_id: &str,
    state: MachineState,
    left: &[String],
) -> Outcome {
    with_left_warning(
        failure(
            "MACHINE_NOT_READY",
            &format!(
                "machine `{machine_id}` changed state or was destroyed while checkpoint `{cp_id}` was being created, so the checkpoint was discarded"
            ),
            "Make a fresh cold machine for the base branch with machine-create, run its configured checkpointSteps, and call checkpoint-create again.",
        )
        .with_error_details(json!({
            "machine": machine_id,
            "state": state,
        })),
        left,
    )
}
