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

use crate::config::Config;
use crate::disk::DiskGauge;
use crate::machines::gb;
use crate::records::Records;
use crate::runtime::{Runtime, cache_volume_name};
use crate::{HOST_NAME, HOST_VERSION};

/// What the records say: how many machines are active, and the containers and volumes they
/// account for, apart, so an object of one kind named like one of the other is not accounted for.
struct Listed {
    active: usize,
    containers: BTreeSet<String>,
    volumes: BTreeSet<String>,
}

/// What the records and the configuration account for. A configured repository's shared cache
/// is the host's own whether or not a machine of it is active, so it is never unlisted.
fn listed(config: &Config, records: Option<&dyn Records>) -> Result<Listed, String> {
    let caches = config
        .repositories
        .keys()
        .map(|repository| cache_volume_name(repository));
    let Some(records) = records else {
        return Ok(Listed {
            active: 0,
            containers: BTreeSet::new(),
            volumes: caches.collect(),
        });
    };
    let machines = records
        .machines()
        .map_err(|error| format!("the host's records cannot be read: {error}"))?;
    let active: Vec<_> = machines
        .iter()
        .filter(|machine| machine.state.is_active())
        .collect();
    Ok(Listed {
        active: active.len(),
        // A destroyed machine's record keeps no names; one that still did would be accounting
        // for something its destruction should have removed, so only active ones count.
        containers: active
            .iter()
            .filter_map(|machine| machine.container.clone())
            .collect(),
        volumes: active
            .iter()
            .flat_map(|machine| machine.volumes.values().cloned())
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
    let listed = listed(config, records);
    let labelled = if reachable {
        Some(runtime.labelled())
    } else {
        None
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
    match listed {
        Ok(_) => outcome,
        Err(error) => outcome.with_warning("RECORDS_UNREADABLE", &error),
    }
}
