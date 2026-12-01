//! `machine-inspect` (M1 step 9, #2921): what the runtime reports of a machine from outside, so a
//! caller can see a run that hangs or a machine that grows without the runtime's own tools and
//! without touching what a validation is judged on (the proposal's [A machine], job 15).
//!
//! It runs nothing in the machine: its processes come from the runtime's own listing (`top`,
//! which the engine answers from its host's `ps`), what each mount holds from the host's kept
//! measure of what carries its label (`system df`, [`DiskGauge::labelled`]), and the step in
//! progress from the supervisor. A process's command line was written by the code under
//! validation, so the answer is labelled `trust: "content"`, and the command is journaled in
//! digest mode, keeping only the machine's id: nothing it returns enters the journal.
//!
//! [A machine]: ../../docs/features/active/loam-os/loam-os.proposal.md#a-machine

use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};
use umbel_sdk::{Outcome, failure, success};

use crate::disk::DiskGauge;
use crate::machines::{gb, parse, records_unreadable, round2, runtime_unavailable};
use crate::records::{MachineState, Records, RunState, is_record_id};
use crate::runs::cut;
use crate::runtime::{MOUNTS, Process, Runtime, container_name, machine_volumes};
use crate::supervisor::Supervision;

/// How many processes `machine-inspect` lists: the busiest.
pub const BUSIEST: usize = 20;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct InspectInput {
    id: String,
}

/// What `machine-inspect` needs of the host.
pub(crate) struct Inspect<'a> {
    pub(crate) runtime: &'a Arc<dyn Runtime>,
    pub(crate) records: &'a dyn Records,
    pub(crate) disk: &'a DiskGauge,
    pub(crate) disk_wait: Duration,
    pub(crate) supervision: Option<&'a Arc<Supervision>>,
    /// The workspace's id, in the name of its repositories' shared caches.
    pub(crate) host: &'a str,
}

fn not_found(id: &str) -> Outcome {
    failure(
        "NOT_FOUND",
        &format!("the host has no machine `{id}`"),
        "Call machine-list for the host's machines.",
    )
    .with_error_details(json!({ "id": id }))
}

/// The busiest first: by processor use, then memory, then id, so the order is stable.
fn busiest_first(a: &Process, b: &Process) -> std::cmp::Ordering {
    b.cpu_percent
        .total_cmp(&a.cpu_percent)
        .then(b.memory_bytes.cmp(&a.memory_bytes))
        .then(a.pid.cmp(&b.pid))
}

impl Inspect<'_> {
    /// `machine-inspect`.
    pub(crate) fn inspect(&self, input: Value) -> Outcome {
        let input: InspectInput = match parse(input) {
            Ok(input) => input,
            Err(refusal) => return refusal,
        };
        if !is_record_id(&input.id) {
            return not_found(&input.id);
        }
        let record = match self.records.machine(&input.id) {
            Ok(Some(record)) => record,
            Ok(None) => return not_found(&input.id),
            Err(error) => return records_unreadable(&error),
        };
        if matches!(record.state, MachineState::Destroyed | MachineState::Broken) {
            let state = if record.state == MachineState::Destroyed {
                "destroyed"
            } else {
                "broken"
            };
            return failure(
                "MACHINE_NOT_READY",
                &format!("machine `{}` is {state}, so the runtime has nothing of it to report", record.id),
                "Call machine-get for its record and its runs' records, which stay; a broken machine is replaced by machine-create for the same branch.",
            )
            .with_error_details(json!({ "machineId": record.id, "state": state }));
        }
        let runs = match self.records.machine_runs(&record.id) {
            Ok(runs) => runs,
            Err(error) => return records_unreadable(&error),
        };
        let container = record
            .container
            .clone()
            .unwrap_or_else(|| container_name(&record.id));
        let mut processes = match self.runtime.processes(&container) {
            Ok(processes) => processes,
            Err(error) if error.is_missing() => {
                return failure(
                    "MACHINE_NOT_READY",
                    &format!("the runtime no longer has machine `{}`'s container, so it has nothing of it to report", record.id),
                    "Destroy it with machine-destroy and make it again with machine-create for the same branch; its record and its runs' records stay.",
                )
                .with_error_details(json!({ "machineId": record.id, "state": record.state, "container": "missing" }));
            }
            // A container that is there and not running, or a runtime that does not answer.
            Err(error) => return runtime_unavailable(self.runtime.as_ref(), &error),
        };
        processes.sort_by(busiest_first);
        let total = processes.len();
        let listed: Vec<Value> = processes
            .iter()
            .take(BUSIEST)
            .map(|process| {
                #[allow(clippy::cast_precision_loss)]
                let memory_mb = round2(process.memory_bytes as f64 / 1e6);
                json!({
                    "pid": process.pid,
                    "command": cut(&process.command),
                    "cpuPercent": round2(process.cpu_percent),
                    "memoryMb": memory_mb,
                    "elapsedSeconds": process.elapsed_seconds,
                })
            })
            .collect();

        // The run in progress, newest first should there be more than one in the record.
        let run = runs
            .iter()
            .filter(|run| run.machine == record.id && run.state == RunState::Running)
            .max_by(|a, b| (&a.started_at, &a.id).cmp(&(&b.started_at, &b.id)))
            .map(|run| {
                let step = self
                    .supervision
                    .and_then(|supervision| supervision.step(&run.id));
                json!({
                    "id": run.id,
                    "step": step.as_ref().map(|(label, _)| label),
                    "elapsedSeconds": step.map(|(_, elapsed)| elapsed.as_secs()),
                })
            });

        let volumes = if record.volumes.is_empty() {
            machine_volumes(&record.id, &record.repository, self.host)
        } else {
            record.volumes.clone()
        };
        let measured = self.disk.labelled(Arc::clone(self.runtime), self.disk_wait);
        let mounts: Vec<Value> = MOUNTS
            .iter()
            .filter_map(|mount| volumes.get(*mount).map(|volume| (*mount, volume)))
            .map(|(mount, volume)| {
                let used = measured
                    .as_ref()
                    .and_then(|(disk, _)| disk.volumes.get(volume))
                    .copied()
                    .map(gb);
                json!({ "name": mount, "usedGb": used })
            })
            .collect();

        let outcome = success(json!({
            "trust": "content",
            "machine": record.id,
            "run": run,
            "processes": listed,
            "processesTotal": total,
            "mounts": mounts,
        }));
        match measured {
            None => outcome.with_warning(
                "DISK_UNMEASURED",
                "the runtime had not answered what the machine's volumes hold within the host's wait, so each mount's usedGb is null; the measure goes on, and the next call uses it",
            ),
            Some((_, true)) => outcome.with_warning(
                "DISK_STALE",
                "each mount's usedGb is from the host's last measure, older than a minute or than the host's last change; a new measure goes on, and the next call uses it",
            ),
            Some((_, false)) => outcome,
        }
    }
}
