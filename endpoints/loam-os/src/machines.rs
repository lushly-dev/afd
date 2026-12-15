//! `machine-create`, `machine-get`, `machine-list` and `machine-destroy` (M1 step 3, #2915): a
//! machine is a labelled container and its volumes on the runtime, and a record the host keeps
//! (the proposal's [A machine]).
//!
//! A caller names a repository, a branch and, at most, one of the operator's images and sizes and
//! a time to live. Nothing else reaches the runtime from a caller: the container's settings, its
//! mounts and its user are the host's and the operator's ([`crate::runtime::ContainerSpec`]).
//!
//! [A machine]: ../../docs/features/active/loam-os/loam-os.proposal.md#a-machine

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};
use umbel_sdk::{Cx, Outcome, failure, success};

use crate::config::{Config, Size};
use crate::disk::{DiskGauge, Trimmer};
use crate::records::{
    ActorRecord, CheckpointRecord, FromRecord, ImageRecord, LimitsRecord, MachineRecord,
    MachineState, RECORD_VERSION, Records, RunRecord, RunState, UsageRecord, is_record_id,
};
use crate::runtime::{
    CloneCheckpointSpec, ContainerSpec, Mount, Runtime, RuntimeError, checkpoint_helper_name,
    container_name, is_legacy_cache_volume, machine_volumes, volume_name,
};

mod checkpoint;
mod destroy;

/// What every refusal that points at the operator's offer tells the caller.
const SEE_HOST_STATUS: &str = "Call host-status for the repositories, images and sizes this host offers, and ask for one of those names.";

/// The code of a refusal or warning for a machine held for a stop that was not confirmed: only an
/// operator's `machine-destroy`, once it confirms the container gone, releases it (M1 step 8).
pub(crate) const MACHINE_HELD: &str = "MACHINE_HELD";

/// The code of the warning for a machine whose record names no container (#3675): nothing shows
/// where its processes are, so nothing proves them gone. It is held, and never released by a
/// destroy or the rebuild; only a record repaired by hand, naming its container, lets either
/// confirm it gone. Every machine `machine-create` makes names its container, so only a record
/// made or damaged by hand gets here.
pub(crate) const CONTAINER_UNRECORDED: &str = "CONTAINER_UNRECORDED";

/// What [`CONTAINER_UNRECORDED`] says of the machine `id`.
pub(crate) fn unrecorded(id: &str) -> String {
    format!(
        "machine `{id}`'s record names no container, so nothing can show its processes gone: it is held, broken, and no destroy or rebuild releases it; put its container's name (`{}`) back in its record, then destroy it with machine-destroy",
        container_name(id)
    )
}

/// Whether the machine `record` is held for a stop that was not confirmed: on its own record, or
/// on a run of it the active index names (records from before M1 step 8 may hold only there).
pub(crate) fn is_held(
    records: &dyn Records,
    record: &MachineRecord,
) -> Result<bool, crate::records::RecordsError> {
    Ok(record.stop_pending
        || records
            .active_machine_runs(&record.id)?
            .iter()
            .any(|run| run.stop_unconfirmed == Some(true)))
}

/// The refusal of a `machine-create` that would replace the held machine `id`.
fn held_refusal(id: &str) -> Outcome {
    failure(
        MACHINE_HELD,
        &format!(
            "machine `{id}` is held for a stop that was not confirmed, so it cannot be replaced"
        ),
        "Destroy it first with machine-destroy, which releases the hold once its container is gone, then call machine-create again.",
    )
    .with_error_details(json!({ "machineId": id }))
}

/// How many of a machine's runs `machine-get` lists, newest last.
const RECENT_RUNS: usize = 10;

/// The most machines one `machine-list` page holds, and the default.
const LIST_MAX: usize = 100;
const LIST_DEFAULT: usize = 50;

/// How often a new id is drawn again when it names a record that exists.
const ID_DRAWS: usize = 4;

/// The kind `machine-get` gives each mount.
fn mount_kind(mount: &str) -> &'static str {
    match mount {
        "work" => "work",
        "build" => "build",
        _ => "cache",
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateInput {
    repository: String,
    #[serde(rename = "for")]
    branch: String,
    image: Option<String>,
    size: Option<String>,
    ttl_minutes: Option<u32>,
    checkpoint: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct GetInput {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListInput {
    repository: Option<String>,
    #[serde(rename = "for")]
    branch: Option<String>,
    state: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct DestroyInput {
    id: String,
    reason: Option<String>,
    #[serde(default)]
    force: bool,
}

/// What a command needs of the host: its configuration, runtime and records, the disk gauge,
/// and the lock a make or a destroy holds.
pub(crate) struct Machines<'a> {
    pub(crate) config: &'a Config,
    pub(crate) runtime: &'a Arc<dyn Runtime>,
    pub(crate) records: &'a dyn Records,
    pub(crate) disk: &'a DiskGauge,
    pub(crate) disk_wait: Duration,
    /// Trims the runtime's data disk after a destroy.
    pub(crate) trimmer: &'a Trimmer,
    /// Held while a machine is made or destroyed, so two calls never both take the last seat or
    /// both make a machine for one branch.
    pub(crate) lock: &'a Mutex<()>,
    /// What the run commands share with the supervisor: a destroy that cuts runs short stops
    /// their supervisor and wakes their waiters.
    pub(crate) supervision: Option<&'a std::sync::Arc<crate::supervisor::Supervision>>,
    /// The workspace's id, on everything it makes and checked on everything it removes.
    pub(crate) host: &'a str,
    /// Ids a test gives the host to draw first, in order ([`crate::LoamOs::with_drawn_ids`]).
    pub(crate) drawn: &'a Mutex<std::collections::VecDeque<String>>,
}

/// What the records hold for a branch that asks for a machine.
enum Existing {
    /// No active machine.
    None,
    /// A `broken` machine, destroyed and replaced, not returned.
    Broken(String),
    /// The machine it asked for: the answer.
    Repeat(Outcome),
}

pub(crate) fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

pub(crate) fn parse<T: serde::de::DeserializeOwned>(input: Value) -> Result<T, Outcome> {
    // Umbel has checked the input against the command's schema; this only meets a schema and
    // this type disagreeing.
    serde_json::from_value(input).map_err(|error| {
        failure(
            "VALIDATION_ERROR",
            &format!("the input does not have the expected shape: {error}"),
            "Call afd-detail for the command's input schema; every input object is closed.",
        )
    })
}

pub(crate) fn records_unreadable(error: &impl std::fmt::Display) -> Outcome {
    failure(
        "RECORDS_UNREADABLE",
        &format!("the host's records cannot be read: {error}"),
        "Call host-status to see the host's state, and fix the disk or the permissions under state/loamos/records; then call again.",
    )
    .with_retryable(true)
}

pub(crate) fn records_unwritable(error: &impl std::fmt::Display, what: &str) -> Outcome {
    failure(
        "RECORDS_UNWRITABLE",
        &format!("the host's record could not be written: {error}; {what}"),
        "Call host-status to see the host's state, free the disk under state/loamos/records, then call again: a repeat finishes the work.",
    )
    .with_retryable(true)
}

pub(crate) fn runtime_unavailable(runtime: &dyn Runtime, error: &RuntimeError) -> Outcome {
    failure(
        "RUNTIME_UNAVAILABLE",
        &format!("the {} runtime did not do what the host asked: {error}", runtime.kind()),
        "This is the host's trouble, not the branch's: call host-status to see the runtime, start it or free it, then call again.",
    )
    .with_retryable(true)
}

/// `outcome`, naming the record it was about for the event the host projects of it: a machine
/// (`m-…`) or a run (`r-…`), by id, so the event log says what each change was about (job 11).
pub(crate) fn naming(outcome: Outcome, kind: &str, id: &str) -> Outcome {
    outcome.with_metadata("dev.umbel/record", json!({ "kind": kind, "id": id }))
}

fn not_found(id: &str) -> Outcome {
    failure(
        "NOT_FOUND",
        &format!("the host has no machine `{id}`"),
        "Call machine-list for the host's machines, or machine-create for a new one.",
    )
    .with_error_details(json!({ "id": id }))
}

/// `2030-02-03T10:00:00Z` for epoch milliseconds, to the second.
pub(crate) fn iso(ms: i64) -> String {
    let seconds = ms.div_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let rest = seconds.rem_euclid(86_400);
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

pub(crate) fn now_ms(cx: &Cx) -> Result<i64, Outcome> {
    cx.now_ms().map_err(|error| {
        failure(
            "HOST_CONFIG_UNREADABLE",
            &format!("the host's clock cannot be read: {error}"),
            "Enable the loamos plugin with its clock grant, and do not deny it.",
        )
    })
}

/// A fresh `m-` id of ten base-36 characters from the call's random source.
fn draw_id(cx: &Cx) -> Result<String, Outcome> {
    draw(cx, "m-")
}

/// A fresh id of `prefix` and ten base-36 characters from the call's random source.
pub(crate) fn draw(cx: &Cx, prefix: &str) -> Result<String, Outcome> {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut id = String::from(prefix);
    for _ in 0..2 {
        let draw = cx.random().map_err(|error| {
            failure(
                "HOST_CONFIG_UNREADABLE",
                &format!("the host's random source cannot be read: {error}"),
                "Enable the loamos plugin with its random grant, and do not deny it.",
            )
        })?;
        // 52 bits of the draw, five characters of 36 (about 26 bits) from each half.
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let mut bits = (draw.clamp(0.0, 1.0) * 4_503_599_627_370_496.0) as u64;
        for _ in 0..5 {
            id.push(char::from(DIGITS[(bits % 36) as usize]));
            bits /= 36;
        }
    }
    Ok(id)
}

/// The actor of the call, as a record names it.
pub(crate) fn actor(cx: &Cx) -> ActorRecord {
    ActorRecord {
        kind: cx.call().actor_kind.clone(),
        id: cx.call().actor_id.clone(),
    }
}

fn limits_of(size: &Size) -> LimitsRecord {
    LimitsRecord {
        cpus: size.cpus,
        memory_gb: size.memory_gb,
        disk_gb: size.disk_gb,
    }
}

pub(crate) fn gb(bytes: u64) -> f64 {
    #[allow(clippy::cast_precision_loss)]
    let gb = bytes as f64 / 1e9;
    round2(gb)
}

impl Machines<'_> {
    /// A machine as the commands return it. Its limits are the ones it was made with, or, for a
    /// record that kept none, its size's now.
    fn view(&self, record: &MachineRecord) -> Value {
        let limits = record.limits.or_else(|| {
            record
                .size
                .as_ref()
                .and_then(|size| self.config.sizes.get(size))
                .map(limits_of)
        });
        let active = record.state.is_active();
        let mounts: Vec<Value> = if active {
            record
                .volumes
                .iter()
                .map(|(name, volume)| {
                    let access = if is_legacy_cache_volume(volume) {
                        "shared"
                    } else {
                        "private"
                    };
                    json!({ "name": name, "kind": mount_kind(name), "access": access })
                })
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        // In the order the host makes them, not the map's.
        let mut mounts = mounts;
        mounts.sort_by_key(|mount| {
            crate::runtime::MOUNTS
                .iter()
                .position(|name| mount["name"] == *name)
        });
        let mut machine = json!({
            "id": record.id,
            "state": record.state,
            "repository": record.repository,
            "for": record.branch,
            "image": record.image.as_ref().map(|image| json!({ "name": image.name, "digest": image.digest })),
            "size": record.size,
            "limits": limits.map(|limits| json!({
                "cpus": limits.cpus,
                "memoryGb": limits.memory_gb,
                "diskGb": limits.disk_gb,
            })),
            // No step reaches a network but through its own named policy (step 6).
            "network": { "default": "none" },
            "mounts": mounts,
            // The host passes none of its own into a machine, and no input can (job 02).
            "credentials": [],
            "createdAt": record.created_at,
            "expiresAt": record.expires_at,
        });
        if let Some(from) = &record.from {
            machine["from"] = json!({
                "checkpoint": from.checkpoint,
                "head": from.head,
            });
        }
        if !active {
            machine["destroyedAt"] = json!(record.destroyed_at);
            machine["destroyedBy"] = json!(record.destroyed_by);
            machine["reason"] = json!(record.reason);
        } else {
            if let Some(reason) = &record.reason {
                machine["reason"] = json!(reason);
            }
            // Held for a stop that was not confirmed: only an operator's `machine-destroy`, once
            // it confirms the container gone, releases it (M1 step 8). A records error here is
            // the next call's to report.
            if is_held(self.records, record).unwrap_or(record.stop_pending) {
                machine["held"] = json!(true);
            }
        }
        machine
    }

    /// `machine-create`.
    pub(crate) fn create(&self, input: Value, cx: &Cx) -> Outcome {
        match self.try_create(input, cx) {
            Ok(outcome) | Err(outcome) => outcome,
        }
    }

    fn try_create(&self, input: Value, cx: &Cx) -> Result<Outcome, Outcome> {
        let input: CreateInput = parse(input)?;
        let config = self.config;
        let Some(repository) = config.repositories.get(&input.repository) else {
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
                "repositories": config.repositories.keys().collect::<Vec<_>>(),
            })));
        };
        let image_name = input.image.as_deref().unwrap_or(&repository.image);
        let Some(image) = config.images.get(image_name) else {
            return Err(failure(
                "IMAGE_UNKNOWN",
                &format!("the host has no image `{image_name}`"),
                SEE_HOST_STATUS,
            )
            .with_error_details(json!({
                "image": image_name,
                "images": config.images.keys().collect::<Vec<_>>(),
            })));
        };
        let Some(digest) = image.digest() else {
            return Err(failure(
                "HOST_CONFIG_INVALID",
                &format!(
                    "image `{image_name}` is `{}`, which is not pinned by digest, so nothing runs on it",
                    image.reference
                ),
                "The operator pins the image by digest in [plugins.loamos.config.images] and runs workspace-doctor; until then call host-status and ask for another image.",
            ));
        };
        let size_name = input.size.as_deref().unwrap_or(&repository.size);
        let Some(size) = config.sizes.get(size_name) else {
            return Err(failure(
                "SIZE_UNKNOWN",
                &format!("the host has no size `{size_name}`"),
                SEE_HOST_STATUS,
            )
            .with_error_details(json!({
                "size": size_name,
                "sizes": config.sizes.keys().collect::<Vec<_>>(),
            })));
        };
        let ttl = input.ttl_minutes.unwrap_or(config.ttl_minutes.default);
        if ttl > config.ttl_minutes.max {
            return Err(failure(
                "VALIDATION_ERROR",
                &format!(
                    "ttlMinutes is {ttl}, more than this host's most, {}",
                    config.ttl_minutes.max
                ),
                &format!(
                    "Ask for ttlMinutes of at most {}, or leave it out for {}.",
                    config.ttl_minutes.max, config.ttl_minutes.default
                ),
            )
            .with_error_details(json!({ "ttlMinutes": ttl, "max": config.ttl_minutes.max })));
        }

        let wanted = ImageRecord {
            name: image_name.to_owned(),
            digest: digest.to_owned(),
        };
        let repo_pinned_digest = config
            .images
            .get(&repository.image)
            .and_then(|image| image.digest());
        // Validate any requested checkpoint before measuring, locking or allocating volumes.
        let requested_cp = match input.checkpoint.as_deref() {
            Some(requested) => Some(checkpoint::resolve(
                self.records,
                self.runtime.as_ref(),
                &input.repository,
                repo_pinned_digest,
                &wanted,
                requested,
            )?),
            None => None,
        };
        // A repeat is answered at once, before anything is measured or held.
        let machines = self
            .records
            .machines()
            .map_err(|error| records_unreadable(&error))?;
        if let Existing::Repeat(outcome) =
            self.existing(&machines, &input, &wanted, size_name, requested_cp.as_ref())?
        {
            return Ok(outcome);
        }
        // Measured before the lock, so no call waits behind another's measure, and for at most
        // the gauge's wait (src/disk.rs).
        let measured = config
            .capacity
            .disk_gb
            .map(|_| self.disk.measure(Arc::clone(self.runtime), self.disk_wait));

        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Read again under the lock: another call may have made or destroyed one meanwhile.
        let requested_cp = match input.checkpoint.as_deref() {
            Some(requested) => Some(checkpoint::resolve(
                self.records,
                self.runtime.as_ref(),
                &input.repository,
                repo_pinned_digest,
                &wanted,
                requested,
            )?),
            None => None,
        };
        let machines = self
            .records
            .machines()
            .map_err(|error| records_unreadable(&error))?;
        let replaced =
            match self.existing(&machines, &input, &wanted, size_name, requested_cp.as_ref())? {
                Existing::Repeat(outcome) => return Ok(outcome),
                Existing::Broken(id) => Some(id),
                Existing::None => None,
            };
        // A held machine is refused first, before the seat, runtime and disk checks: whatever
        // else is wrong, the caller has to destroy it before anything can replace it (M1 step 8).
        if let Some(broken) = &replaced
            && let Some(record) = machines.iter().find(|machine| &machine.id == broken)
            && is_held(self.records, record).map_err(|error| records_unreadable(&error))?
        {
            return Err(held_refusal(&record.id));
        }

        let active = machines
            .iter()
            .filter(|machine| machine.state.is_active() && Some(&machine.id) != replaced.as_ref())
            .count();
        let max = usize::try_from(config.capacity.machines).unwrap_or(usize::MAX);
        if active >= max {
            return Err(failure(
                "HOST_FULL",
                &format!("the host has {active} of its {max} machines; no seat is free"),
                "Hold the branch and ask again later: call machine-list to see the active machines, and machine-destroy one you are done with.",
            )
            .with_retryable(true)
            .with_error_details(json!({ "reason": "machines", "active": active, "max": max })));
        }

        if let Err(error) = self.runtime.version() {
            return Err(runtime_unavailable(self.runtime.as_ref(), &error));
        }
        // The runtime's whole data disk, the host's objects and everything else on it, measured
        // where its containers write (step 5).
        let mut unmeasured = false;
        let mut partial = None;
        if let (Some(disk_gb), Some(measured)) = (config.capacity.disk_gb, measured) {
            match measured {
                Err(error) => return Err(runtime_unavailable(self.runtime.as_ref(), &error)),
                // The first measure has not answered within the wait: go on, and say so.
                Ok(None) => unmeasured = true,
                Ok(Some(measured)) => {
                    let usage = &measured.disk.usage;
                    // A kind the runtime gave no size for is left out (#4447): the check still
                    // runs on what was measured, and the answer says what it left out.
                    if !usage.unmeasured.is_empty() {
                        partial = Some(usage.unmeasured.join(", "));
                    }
                    let used = gb(usage.used_bytes);
                    // Compared as measured; clamped and rounded only where it is reported, so a
                    // minimum of 0 still refuses a disk used past its size. A data disk smaller
                    // than the operator's figure is as full as it says.
                    let free_raw = usage.available_bytes.map_or(disk_gb - used, |available| {
                        (disk_gb - used).min(gb(available))
                    });
                    let free = round2(free_raw.max(0.0));
                    if free_raw < config.capacity.min_free_disk_gb {
                        // Measured without some kind of object, the free space is an upper
                        // bound, and the refusal says so.
                        let (bound, left_out) = match &partial {
                            Some(kinds) => (
                                "at most ",
                                format!(
                                    " (the runtime gave no size for {kinds}, so they are not counted)"
                                ),
                            ),
                            None => ("", String::new()),
                        };
                        return Err(failure(
                            "HOST_FULL",
                            &format!(
                                "the host's disk has {bound}{free} GB free of {disk_gb} GB, below its minimum of {} GB{left_out}",
                                config.capacity.min_free_disk_gb
                            ),
                            "Hold the branch and ask again later: call host-status to see the disk and what the host does not account for, and machine-destroy a machine you are done with; host-prune (dryRun first) removes what the host does not account for and what is past its keeping time.",
                        )
                        .with_retryable(true)
                        .with_error_details(json!({
                            "reason": "disk",
                            "usedGb": used,
                            "diskGb": disk_gb,
                            "freeGb": free,
                            "minFreeDiskGb": config.capacity.min_free_disk_gb,
                            "measureStale": measured.stale,
                            "unmeasured": usage.unmeasured,
                        })));
                    }
                }
            }
        }

        let actor = actor(cx);
        let now = now_ms(cx)?;
        if let Some(broken) = &replaced
            && let Some(record) = machines.iter().find(|machine| &machine.id == broken)
        {
            let runs = self
                .records
                .machine_runs(&record.id)
                .map_err(|error| records_unreadable(&error))?;
            let running: Vec<&RunRecord> = runs
                .iter()
                .filter(|run| run.machine == record.id && run.state == RunState::Running)
                .collect();
            // A held machine is released only by an operator's `machine-destroy` (M1 step 8):
            // replacing it would be a release by another way, so it is refused before anything
            // of it is touched.
            if is_held(self.records, record).map_err(|error| records_unreadable(&error))? {
                return Err(held_refusal(&record.id));
            }
            let removed = self.remove(
                record,
                &running,
                &actor,
                now,
                Some("broken; replaced by machine-create"),
            )?;
            if let Some((_, message)) = removed.held {
                return Err(failure(
                    "RUN_ACTIVE",
                    &format!("machine `{}` is broken and cannot be replaced yet: {message}", record.id),
                    "Resolve the machine's container as the message says, then call machine-create again.",
                )
                .with_error_details(json!({ "machineId": record.id })));
            }
        }

        // An id is taken when this workspace's records hold it, or the runtime already has an
        // object of its names: another workspace's host on the same runtime draws its own, and
        // `volume create` would quietly hand this machine that host's volume. Every labelled
        // object counts, this workspace's or not.
        let on_runtime = self
            .runtime
            .labelled(self.host)
            .map_err(|error| runtime_unavailable(self.runtime.as_ref(), &error))?;
        let has_container = |name: &String| {
            on_runtime.containers.contains(name) || on_runtime.other_containers.contains(name)
        };
        let has_volume = |name: &String| {
            on_runtime.volumes.contains(name) || on_runtime.other_volumes.contains(name)
        };
        let taken = |id: &str| {
            machines.iter().any(|machine| machine.id == id)
                || has_container(&container_name(id))
                || has_container(&checkpoint_helper_name("clone", id))
                || crate::runtime::MOUNTS
                    .iter()
                    .any(|mount| has_volume(&volume_name(id, mount)))
        };
        let mut id = self.draw_id(cx)?;
        for _ in 1..ID_DRAWS {
            if !taken(&id) {
                break;
            }
            id = self.draw_id(cx)?;
        }
        if taken(&id) {
            return Err(failure(
                "INTERNAL_ERROR",
                "the host drew only ids its records or its runtime already hold",
                "Call machine-create again; a new draw is almost certain to differ.",
            )
            .with_retryable(true));
        }

        let volumes = machine_volumes(&id, &input.repository, self.host);
        let container = container_name(&id);
        let made = self.make(
            &id,
            &volumes,
            &container,
            (&wanted, size),
            requested_cp.as_ref(),
            cx.call().dispatch_id.as_deref(),
        );
        self.disk.invalidate();
        let made_by = cx.call().dispatch_id.clone();
        if let Err(error) = made {
            let left = self.unmake(&volumes, &container, made_by.as_deref());
            let mut refusal = runtime_unavailable(self.runtime.as_ref(), &error);
            if !left.is_empty() {
                refusal = refusal.with_warning(
                    "MACHINE_LEFT_ON_RUNTIME",
                    &format!(
                        "these could not be removed again and carry the host's label, so host-status counts them as unlisted: {}",
                        left.join(", ")
                    ),
                );
            }
            return Err(refusal);
        }
        let expires = now.saturating_add(i64::from(ttl).saturating_mul(60_000));
        let from = requested_cp.as_ref().map(|cp| FromRecord {
            checkpoint: cp.id.clone(),
            head: cp.head.clone(),
        });
        let baseline_bytes = requested_cp
            .as_ref()
            .map(checkpoint::baselines)
            .unwrap_or_default();
        let record = MachineRecord {
            v: RECORD_VERSION,
            id: id.clone(),
            repository: input.repository,
            branch: input.branch,
            size: Some(size_name.to_owned()),
            limits: Some(limits_of(size)),
            image: Some(wanted),
            state: MachineState::Ready,
            created_at: Some(iso(now)),
            expires_at: Some(iso(expires)),
            destroyed_at: None,
            destroyed_by: None,
            reason: None,
            container: Some(container.clone()),
            volumes: volumes.clone(),
            dispatch_id: cx.call().dispatch_id.clone(),
            stop_pending: false,
            last_run: None,
            settling: None,
            from,
            baseline_bytes,
            checkpointing: None,
        };
        if let Err(error) = self.records.put_machine(&record) {
            let left = self.unmake(&volumes, &container, made_by.as_deref());
            let what = if left.is_empty() {
                "the machine's container and volumes were removed again".to_owned()
            } else {
                format!(
                    "and these could not be removed again, so host-status counts them as unlisted: {}",
                    left.join(", ")
                )
            };
            return Err(records_unwritable(&error, &what));
        }
        let outcome = naming(
            success(json!({ "machine": self.view(&record), "created": true })),
            "machine",
            &record.id,
        );
        let outcome = if unmeasured {
            outcome.with_warning(
                "DISK_UNMEASURED",
                "the runtime had not answered how much disk the host uses within the host's wait, so this machine was made without the disk check; the measure goes on, and the next call uses it",
            )
        } else {
            outcome
        };
        Ok(match partial {
            Some(kinds) => outcome.with_warning(
                "DISK_PARTIAL",
                &format!("the runtime gave no size for {kinds}, so the disk check counted the host's disk without them"),
            ),
            None => outcome,
        })
    }

    /// Make a machine's private volumes (fresh when cold, or cloned from `from_cp`) and its
    /// container, idle.
    fn make(
        &self,
        id: &str,
        volumes: &BTreeMap<String, String>,
        container: &str,
        (image, size): (&ImageRecord, &Size),
        from_cp: Option<&CheckpointRecord>,
        made_by: Option<&str>,
    ) -> Result<(), RuntimeError> {
        let image_ref = reference_of(self.config, image);
        if let Some(cp) = from_cp {
            self.runtime.clone_checkpoint(&CloneCheckpointSpec {
                machine: id.to_owned(),
                host: self.host.to_owned(),
                made_by: made_by.map(str::to_owned),
                image: image_ref.clone(),
                mounts: checkpoint::clone_mounts(cp, volumes),
            })?;
        } else {
            for mount in crate::runtime::MOUNTS {
                let Some(volume) = volumes.get(mount) else {
                    continue;
                };
                self.runtime.create_volume(volume, id, self.host, made_by)?;
            }
        }
        let mounts: Vec<Mount> = crate::runtime::MOUNTS
            .iter()
            .filter_map(|mount| {
                Some(Mount {
                    volume: volumes.get(*mount)?.clone(),
                    target: self
                        .config
                        .machine
                        .mounts
                        .path(mount)
                        .unwrap_or_default()
                        .to_owned(),
                })
            })
            .collect();
        // `volume create` keeps a volume that exists, whoever made it: another workspace's host
        // can have made one of these names since the draw looked. Only volumes this call made are
        // mounted as the machine's own.
        if let Some(dispatch) = made_by {
            let made = self.runtime.made_by(dispatch, self.host)?;
            if let Some(foreign) = volumes
                .values()
                .find(|volume| !made.volumes.contains(*volume))
            {
                return Err(RuntimeError::new(format!(
                    "volume `{foreign}` was already on the runtime, made by another call, so it is not this machine's"
                )));
            }
        }
        self.runtime.create_container(&ContainerSpec {
            name: container.to_owned(),
            machine: id.to_owned(),
            host: self.host.to_owned(),
            image: image_ref,
            cpus: size.cpus,
            memory_gb: size.memory_gb,
            mounts,
            user: self.config.machine.user.clone(),
            made_by: made_by.map(str::to_owned),
        })
    }

    /// Remove what a create made before it failed, best effort. The names it could not remove.
    ///
    /// Only what carries this call's dispatch id (`made_by`, [`crate::runtime::MADE_BY_LABEL`]) is
    /// removed: a name is not enough, since an object of that name may be another workspace's
    /// host's. When the runtime cannot say what this call made, nothing is removed and every
    /// name is listed as left.
    fn unmake(
        &self,
        volumes: &BTreeMap<String, String>,
        container: &str,
        made_by: Option<&str>,
    ) -> Vec<String> {
        let own: Vec<&String> = volumes
            .values()
            .filter(|volume| !is_legacy_cache_volume(volume))
            .collect();
        let everything = || {
            std::iter::once(container.to_owned())
                .chain(own.iter().map(|volume| (*volume).clone()))
                .collect()
        };
        let Some(made) =
            made_by.and_then(|dispatch| self.runtime.made_by(dispatch, self.host).ok())
        else {
            return everything();
        };
        let mut left = Vec::new();
        for name in &made.containers {
            if self.runtime.remove_container(name, self.host).is_err() {
                left.push(name.clone());
            }
        }
        for volume in own {
            if made.volumes.contains(volume)
                && self.runtime.remove_volume(volume, self.host).is_err()
            {
                left.push(volume.clone());
            }
        }
        left
    }

    /// The next id a test gave the host ([`crate::LoamOs::with_drawn_ids`]), else a fresh draw.
    fn draw_id(&self, cx: &Cx) -> Result<String, Outcome> {
        if let Some(id) = self
            .drawn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pop_front()
        {
            return Ok(id);
        }
        draw_id(cx)
    }

    /// `machine-get`.
    pub(crate) fn get(&self, input: Value) -> Outcome {
        let input: GetInput = match parse(input) {
            Ok(input) => input,
            Err(refusal) => return refusal,
        };
        // An id that cannot be a record's names no machine.
        if !is_record_id(&input.id) {
            return not_found(&input.id);
        }
        let record = match self.records.machine(&input.id) {
            Ok(Some(record)) => record,
            Ok(None) => return not_found(&input.id),
            Err(error) => return records_unreadable(&error),
        };
        let runs = match self.records.machine_runs(&record.id) {
            Ok(runs) => runs,
            Err(error) => return records_unreadable(&error),
        };
        let mut runs: Vec<&RunRecord> =
            runs.iter().filter(|run| run.machine == record.id).collect();
        runs.sort_by(|a, b| (&a.started_at, &a.id).cmp(&(&b.started_at, &b.id)));
        let total = runs.len();
        let recent: Vec<Value> = runs
            .iter()
            .skip(total.saturating_sub(RECENT_RUNS))
            .map(|run| json!({ "id": run.id, "state": run.state }))
            .collect();
        let mut machine = self.view(&record);
        machine["runs"] = json!(recent);
        machine["runsTotal"] = json!(total);
        if record.state.is_active() {
            // Counted from outside; `null` when the runtime does not answer.
            let container = record
                .container
                .clone()
                .unwrap_or_else(|| container_name(&record.id));
            machine["processCount"] = json!(self.runtime.process_count(&container).ok());
            // What the host measured during its runs: the last disk measure, the most memory with and
            // without the page cache, and the kernel's kills at the memory limit.
            let recorded = runs
                .iter()
                .filter_map(|run| run.usage)
                .fold(UsageRecord::default(), UsageRecord::then);
            let live = self
                .supervision
                .and_then(|supervision| supervision.usage(&record.id));
            let usage = live.map_or(recorded, |live| recorded.then(live));
            machine["usage"] = json!({
                "diskGb": usage.disk_bytes.map(gb),
                "peakMemoryGb": usage.peak_memory_bytes.map(gb),
                "peakAnonGb": usage.peak_anon_bytes.map(gb),
                "oomKills": usage.oom_kills,
            });
        }
        success(json!({ "machine": machine }))
    }

    /// `machine-list`: by id, a page at a time.
    pub(crate) fn list(&self, input: Value) -> Outcome {
        let input: ListInput = match parse(input) {
            Ok(input) => input,
            Err(refusal) => return refusal,
        };
        let machines = match self.records.machines() {
            Ok(machines) => machines,
            Err(error) => return records_unreadable(&error),
        };
        let limit = input.limit.unwrap_or(LIST_DEFAULT).clamp(1, LIST_MAX);
        let mut matching: Vec<&MachineRecord> = machines
            .iter()
            .filter(|machine| {
                input
                    .repository
                    .as_ref()
                    .is_none_or(|repository| &machine.repository == repository)
                    && input
                        .branch
                        .as_ref()
                        .is_none_or(|branch| &machine.branch == branch)
                    && match input.state.as_deref() {
                        None => true,
                        Some("active") => machine.state.is_active(),
                        Some(state) => {
                            serde_json::to_value(machine.state).ok() == Some(json!(state))
                        }
                    }
                    && input
                        .cursor
                        .as_ref()
                        .is_none_or(|cursor| machine.id.as_str() > cursor.as_str())
            })
            .collect();
        matching.sort_by(|a, b| a.id.cmp(&b.id));
        let more = matching.len() > limit;
        matching.truncate(limit);
        let next = if more {
            matching.last().map(|machine| machine.id.clone())
        } else {
            None
        };
        let page: Vec<Value> = matching.iter().map(|machine| self.view(machine)).collect();
        let mut data = json!({ "machines": page });
        if let Some(next) = next {
            data["nextCursor"] = json!(next);
        }
        success(data)
    }

    /// What the records hold for the branch `input` names, against the image, size and checkpoint
    /// it asks for.
    fn existing(
        &self,
        machines: &[MachineRecord],
        input: &CreateInput,
        wanted: &ImageRecord,
        size_name: &str,
        checkpoint: Option<&CheckpointRecord>,
    ) -> Result<Existing, Outcome> {
        let Some(existing) = machines.iter().find(|machine| {
            machine.state.is_active()
                && machine.repository == input.repository
                && machine.branch == input.branch
        }) else {
            return Ok(Existing::None);
        };
        if existing.state == MachineState::Broken {
            // Not returned: destroyed and replaced (the proposal's A machine).
            return Ok(Existing::Broken(existing.id.clone()));
        }
        let same_checkpoint = existing.from.as_ref().map(|from| from.checkpoint.as_str())
            == checkpoint.map(|cp| cp.id.as_str());
        let same_image = existing
            .image
            .as_ref()
            .is_some_and(|image| image.digest == wanted.digest);
        if same_image && existing.size.as_deref() == Some(size_name) && same_checkpoint {
            return Ok(Existing::Repeat(
                success(json!({ "machine": self.view(existing), "created": false }))
                    .with_no_change(),
            ));
        }
        let has = existing.image.as_ref().map_or_else(
            || "an unrecorded image".to_owned(),
            |image| format!("image `{}` ({})", image.name, image.digest),
        );
        let existing_from = existing.from.as_ref().map_or_else(
            || "cold".to_owned(),
            |from| format!("checkpoint `{}`", from.checkpoint),
        );
        let wanted_from =
            checkpoint.map_or_else(|| "cold".to_owned(), |cp| format!("checkpoint `{}`", cp.id));
        Err(failure(
            "ALREADY_EXISTS",
            &format!(
                "branch `{}` of `{}` has machine `{}` on {has} in size `{}` ({existing_from}), not image `{}` ({}) in size `{size_name}` ({wanted_from})",
                input.branch,
                input.repository,
                existing.id,
                existing.size.as_deref().unwrap_or("unrecorded"),
                wanted.name,
                wanted.digest,
            ),
            &format!(
                "Use machine `{}` as it is (machine-get), or machine-destroy it first and then ask again for the image, size and checkpoint you want.",
                existing.id
            ),
        )
        .with_error_details(json!({
            "machineId": existing.id,
            "image": existing.image.as_ref().map(|image| &image.name),
            "size": existing.size,
            "checkpoint": existing.from.as_ref().map(|from| &from.checkpoint),
        })))
    }
}

/// The image `image` names, by the digest it was recorded with: the configuration's name for it
/// and that digest, so a machine made again runs what it was made on.
pub(crate) fn reference_of(config: &Config, image: &ImageRecord) -> String {
    let name = config
        .images
        .get(&image.name)
        .and_then(|found| {
            found
                .reference
                .split_once('@')
                .map(|(name, _)| name.to_owned())
        })
        .unwrap_or_else(|| image.name.clone());
    format!("{name}@{}", image.digest)
}

/// The container `record`'s machine is made with, as `machine-create` made it: its own `work`
/// and `build` and its repository's cache, at the operator's paths, as the operator's user, with
/// the limits it was made with. `None` when the record keeps no image or volumes.
pub(crate) fn container_spec(
    config: &Config,
    record: &MachineRecord,
    host: &str,
) -> Option<ContainerSpec> {
    let image = record.image.as_ref()?;
    let limits = record.limits.or_else(|| {
        record
            .size
            .as_ref()
            .and_then(|size| config.sizes.get(size))
            .map(limits_of)
    })?;
    let mounts = crate::runtime::MOUNTS
        .iter()
        .filter_map(|mount| {
            Some(Mount {
                volume: record.volumes.get(*mount)?.clone(),
                target: config.machine.mounts.path(mount)?.to_owned(),
            })
        })
        .collect();
    Some(ContainerSpec {
        name: record
            .container
            .clone()
            .unwrap_or_else(|| container_name(&record.id)),
        machine: record.id.clone(),
        host: host.to_owned(),
        image: reference_of(config, image),
        cpus: limits.cpus,
        memory_gb: limits.memory_gb,
        mounts,
        user: config.machine.user.clone(),
        made_by: record.dispatch_id.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instants_read_as_utc_to_the_second() {
        assert_eq!(iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso(1_896_343_200_000), "2030-02-03T10:00:00Z");
        assert_eq!(iso(951_782_400_999), "2000-02-29T00:00:00Z");
        assert_eq!(iso(-1000), "1969-12-31T23:59:59Z");
    }

    #[test]
    fn rounding_keeps_two_places() {
        assert!((round2(1.234_9) - 1.23).abs() < f64::EPSILON);
        assert!((gb(1_500_000_000) - 1.5).abs() < f64::EPSILON);
    }
}
