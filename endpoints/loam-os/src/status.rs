//! `host-status`: what the host is, what its runtime answers, its journal, its machines, and
//! everything a caller may ask for.
//!
//! It refuses nothing. An unreachable runtime is `reachable: false`, records that cannot be read
//! leave the counts they feed `null` with a warning, and a configuration that fails its semantic
//! checks is still shown as it is, so the operator sees what the host sees.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use umbel::JournalHealth;
use umbel_sdk::{Outcome, success};

use crate::config::{CheckpointStep, Config};
use crate::disk::DiskGauge;
use crate::machines::gb;
use crate::records::{CheckpointState, Records};
use crate::runtime::{Runtime, cache_volume_name, checkpoint_helper_name};
use crate::{HOST_NAME, HOST_VERSION};

/// What the records say: how many machines are active, which of them are held for a stop that was
/// not confirmed, and the containers and volumes they account for, apart, so an object of one kind
/// named like one of the other is not accounted for.
pub(crate) struct Listed {
    active: usize,
    held: Vec<String>,
    pub(crate) containers: BTreeSet<String>,
    pub(crate) volumes: BTreeSet<String>,
}

/// What the records and the configuration account for. A configured repository's shared cache
/// is the host's own whether or not a machine of it is active, so it is never unlisted.
pub(crate) fn listed(
    config: &Config,
    records: Option<&dyn Records>,
    host: Option<&str>,
) -> Result<Listed, String> {
    // A workspace whose id cannot be had names no cache; its records still count.
    let caches = config
        .repositories
        .keys()
        .filter_map(|repository| host.map(|host| cache_volume_name(repository, host)));
    let Some(records) = records else {
        return Ok(Listed {
            active: 0,
            held: Vec::new(),
            containers: BTreeSet::new(),
            volumes: caches.collect(),
        });
    };
    let machines = records
        .machines()
        .map_err(|error| format!("the host's records cannot be read: {error}"))?;
    let checkpoints = records
        .checkpoints()
        .map_err(|error| format!("the host's records cannot be read: {error}"))?;
    let active: Vec<_> = machines
        .iter()
        .filter(|machine| machine.state.is_active())
        .collect();
    Ok(Listed {
        active: active.len(),
        // Only an operator's `machine-destroy`, or recovery, once it confirms the container
        // gone, releases one (M1 step 8).
        held: active
            .iter()
            .filter(|machine| {
                crate::machines::is_held(records, machine).unwrap_or(machine.stop_pending)
            })
            .map(|machine| machine.id.clone())
            .collect(),
        // A destroyed machine's record keeps no names; one that still did would be accounting
        // for something its destruction should have removed, so only active ones count. An
        // in-progress checkpoint's short-lived helper container is accounted for while its record
        // stays `creating`, so `host-prune` never removes it mid-copy.
        containers: active
            .iter()
            .filter_map(|machine| machine.container.clone())
            .chain(
                checkpoints
                    .iter()
                    .filter(|checkpoint| checkpoint.state == CheckpointState::Creating)
                    .map(|checkpoint| checkpoint_helper_name("create", &checkpoint.id)),
            )
            .collect(),
        volumes: active
            .iter()
            .flat_map(|machine| machine.volumes.values().cloned())
            .chain(
                checkpoints
                    .iter()
                    .flat_map(|checkpoint| checkpoint.volumes.values().cloned()),
            )
            .chain(caches)
            .collect(),
    })
}

fn journal(health: Option<&JournalHealth>) -> Value {
    match health {
        Some(health) => json!({
            "mode": "required",
            "writable": health.writable(),
            "pending": health.pending(),
            "dropped": health.dropped(),
        }),
        // A host built without its policies keeps Umbel's default journal (D66), which cannot
        // say whether it is writable.
        None => json!({ "mode": "best-effort", "writable": null, "pending": 0, "dropped": 0 }),
    }
}

pub(crate) fn host_status(
    config: &Config,
    runtime: &Arc<dyn Runtime>,
    records: Option<&dyn Records>,
    health: Option<&JournalHealth>,
    disk: (&DiskGauge, Duration),
    host: Result<String, Outcome>,
    restarted_at: Option<String>,
) -> Outcome {
    let version = runtime.version();
    let reachable = version.is_ok();
    // The runtime's whole data disk, as `machine-create`'s `HOST_FULL` counts it, waited for at
    // most the gauge's wait (src/disk.rs).
    let measured = reachable.then(|| disk.0.measure(Arc::clone(runtime), disk.1));
    let used_gb = match &measured {
        Some(Ok(Some(measured))) => Some(gb(measured.disk.usage.used_bytes)),
        _ => None,
    };
    // Kinds the runtime gave no size for, which `usedGb` leaves out (#4447).
    let unmeasured = match &measured {
        Some(Ok(Some(measured))) if !measured.disk.usage.unmeasured.is_empty() => {
            Some(measured.disk.usage.unmeasured.join(", "))
        }
        _ => None,
    };
    // The machines are counted from the records whether or not the workspace's id can be had;
    // what is unlisted cannot be told without it, and `unlisted.error` says so.
    let listed = listed(config, records, host.as_ref().ok().map(String::as_str));
    // What carries this workspace's id; another workspace's objects on a shared runtime are
    // neither listed nor unlisted here.
    let labelled = match (&host, reachable) {
        (Ok(host), true) => Some(runtime.labelled(host)),
        (Err(_), true) => Some(Err(crate::runtime::RuntimeError::new(
            "the workspace's id cannot be had, so what is the host's on the runtime cannot be told (state/loamos/host-id)",
        ))),
        (_, false) => None,
    };
    let unlisted = match (&labelled, &listed) {
        (Some(Ok(found)), Ok(listed)) => {
            let count = |names: &[String], known: &BTreeSet<String>| {
                names.iter().filter(|name| !known.contains(*name)).count()
            };
            json!({
                "containers": count(&found.containers, &listed.containers),
                "volumes": count(&found.volumes, &listed.volumes),
                "error": null,
            })
        }
        (Some(Err(error)), _) => {
            json!({ "containers": null, "volumes": null, "error": error.to_string() })
        }
        (Some(Ok(_)), Err(error)) => {
            json!({ "containers": null, "volumes": null, "error": error })
        }
        (None, _) => json!({ "containers": null, "volumes": null, "error": null }),
    };
    let repositories: Vec<Value> = config
        .repositories
        .iter()
        .map(|(name, repository)| {
            let mut entry = json!({
                "name": name,
                "base": repository.base,
                "image": repository.image,
                "size": repository.size,
            });
            if let Some(steps) = &repository.checkpoint_steps {
                let steps: Vec<Value> = steps.iter().map(CheckpointStep::to_value).collect();
                entry["checkpointSteps"] = json!(steps);
            }
            entry
        })
        .collect();
    let images: Vec<Value> = config
        .images
        .iter()
        .map(|(name, image)| {
            json!({
                "name": name,
                "reference": image.reference,
                "digest": image.digest(),
                "toolchain": image.toolchain,
            })
        })
        .collect();
    let sizes: Vec<Value> = config
        .sizes
        .iter()
        .map(|(name, size)| {
            json!({
                "name": name,
                "cpus": size.cpus,
                "memoryGb": size.memory_gb,
                "diskGb": size.disk_gb,
            })
        })
        .collect();
    let policies: Vec<Value> = config
        .policies
        .iter()
        .map(|(name, policy)| json!({ "name": name, "hosts": policy.hosts }))
        .collect();
    let mut host = json!({ "name": HOST_NAME, "version": HOST_VERSION });
    // When this host started over records an earlier host left with something in flight
    // (M1 step 7): the time of the rebuild at its start.
    if let Some(at) = restarted_at {
        host["restartedAt"] = json!(at);
    }
    let mut checkpoints = json!({ "keep": config.checkpoints.keep });
    if let Some(path) = &config.checkpoints.path {
        checkpoints["path"] = json!(path);
    }
    let outcome = success(json!({
        "host": host,
        "runtime": {
            "kind": runtime.kind(),
            "version": version.as_ref().ok(),
            "reachable": reachable,
            "error": version.as_ref().err().map(ToString::to_string),
        },
        "journal": journal(health),
        "repositories": repositories,
        "images": images,
        "sizes": sizes,
        "policies": policies,
        "capacity": {
            "machines": {
                "max": config.capacity.machines,
                "active": listed.as_ref().ok().map(|listed| listed.active),
                "held": listed.as_ref().ok().map(|listed| &listed.held),
            },
            "diskGb": config.capacity.disk_gb,
            "minFreeDiskGb": config.capacity.min_free_disk_gb,
            "usedGb": used_gb,
        },
        "unlisted": unlisted,
        "retention": {
            "recordsDays": config.retention.records_days,
            "logsDays": config.retention.logs_days,
        },
        "checkpoints": checkpoints,
    }));
    let outcome = match measured {
        Some(Ok(None)) => outcome.with_warning(
            "DISK_UNMEASURED",
            "the runtime had not answered how much of its disk is used within the host's wait, so capacity.usedGb is null; the measure goes on, and the next call uses it",
        ),
        Some(Err(error)) => outcome.with_warning(
            "DISK_UNMEASURED",
            &format!("the runtime did not say how much of its disk is used: {error}"),
        ),
        _ => outcome,
    };
    let outcome = match unmeasured {
        Some(kinds) => outcome.with_warning(
            "DISK_PARTIAL",
            &format!("the runtime gave no size for {kinds}, so capacity.usedGb leaves them out and is a lower bound"),
        ),
        None => outcome,
    };
    match listed {
        Ok(_) => outcome,
        Err(error) => outcome.with_warning("RECORDS_UNREADABLE", &error),
    }
}
