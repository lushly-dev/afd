//! `host-recover` (M1 step 7, #2919): the host's rebuild of its records from what the runtime
//! has, when it starts over records an earlier host left with something in flight, and whenever a
//! run's end was not seen and the runtime answers again (the proposal's [The record]).
//!
//! The supervisor calls it as its `service` actor (it is on no surface), and the plugin refuses
//! it with `RUNTIME_UNAVAILABLE` while the runtime does not answer, so a run in flight stays
//! `running` until then and the supervisor calls again on its next beat. Once the runtime
//! answers, every run the records say is running and no supervisor of this host holds is
//! settled: from the exit codes the runtime kept of each of the steps its record names, marked
//! `recovered`, or else `lost` (the host's fault, never `passed`), so `run-wait` on it returns at
//! once. A machine whose container the runtime no longer has is `broken`; one left `busy` with no
//! run running is `ready` again. After a start it also reconciles the journal's report of intents
//! with no outcome (Umbel D224): a `machine-create` whose machine has no record left a container
//! and volumes that carry its dispatch id ([`crate::runtime::MADE_BY_LABEL`]), which are removed; a `run-start`
//! with no run started nothing.
//!
//! A step still running when the host restarted is taken up again where the machine can follow it
//! (#4464): its codes kept every step before it as 0 and the step wrapper says it still runs
//! ([`Runtime::step_running`]), so the run stays `running`, its machine `busy`, and it is handed
//! back to the supervisor, which follows that step and runs the rest. Elsewhere neither Docker nor
//! Podman keeps a way to wait for an `exec` another process started, so the rebuild stops what the
//! run left running and the run is lost unless the runtime kept its codes.
//!
//! [The record]: ../../docs/features/active/loam-os/loam-os.proposal.md#the-record

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::{Value, json};
use umbel::{JournalHealth, UnsettledIntent};
use umbel_sdk::{Cx, Outcome, failure, success};

use crate::config::Config;
use crate::disk::DiskGauge;
use crate::machines::{iso, now_ms, parse, records_unreadable, records_unwritable};
use crate::records::{
    CheckpointRecord, CheckpointState, MachineRecord, MachineState, Records, RunRecord, RunState,
};
use crate::runtime::Owner;
use crate::runtime::{
    MachineDisk, Runtime, RuntimeError, cache_volume_name, checkpoint_helper_name,
    is_legacy_cache_volume,
};
use crate::source::Source;
use crate::supervisor::{Dirs, Job, Resume, SUPERVISOR, Supervision};

/// A run's `reason` when the host's start found it in flight and the runtime kept no end of it.
pub const LOST_AT_START: &str = "host-restarted";

/// A run's `reason` when its end was seen only while the runtime could not be reached, and the
/// runtime, once it answered again, kept no end of it.
pub const LOST_TO_RUNTIME: &str = "runtime-unreachable";

/// A run's `reason` when its machine's container was found stopped after a step failed (the
/// runtime's engine restarted under it), and the runtime kept no end of it.
pub const LOST_TO_MACHINE: &str = "machine-stopped";

/// A run's `reason` when its checkout failed for a reason the host did not itself decide (only
/// a volume another workspace's is the host's own refusal), while the runtime still answered and
/// its container still ran: whatever failed, nothing of the branch ran.
pub const LOST_IN_CHECKOUT: &str = "checkout-failed";

/// A run's `reason` when the host's own record of its end was refused for a reason a repeat does
/// not change, so what the supervisor saw is not kept.
pub const LOST_TO_SETTLE: &str = "settle-refused";

/// How a run in flight came out, as the rebuild judges it from what the runtime kept and what it
/// measures of the machine now.
enum Verdict {
    /// Settled from the kept codes: the state and the step that failed, if one did.
    Kept(RunState, Option<String>),
    /// Every step's code was kept and the machine is over its size's disk: the branch's, as the
    /// supervisor would have judged it at the last step's end. The bytes it uses.
    OverDisk(u64),
    /// Its end cannot be told: lost.
    Lost,
    /// The host saw its end and kept it on the machine before it could write the run.
    Seen,
}

pub(crate) use crate::runtime::not_ours;
pub use crate::runtime::{CONTAINER_FOREIGN, CONTAINER_UNOWNED};

/// A broken machine's `reason` when its container is gone from the runtime.
pub(crate) const CONTAINER_GONE: &str = "the runtime no longer has its container; destroy it with machine-destroy and make the branch's machine again";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RecoverInput {
    /// `start`: the host's start; `runtime`: the runtime answers again.
    after: String,
}

/// What `host-recover` needs of the host.
pub(crate) struct Recover<'a> {
    pub(crate) config: &'a Config,
    pub(crate) runtime: &'a Arc<dyn Runtime>,
    pub(crate) records: &'a dyn Records,
    pub(crate) journal: Option<&'a JournalHealth>,
    pub(crate) supervision: Option<&'a Arc<Supervision>>,
    /// The lock `machine-create`, `machine-destroy` and the run commands hold.
    pub(crate) lock: &'a Mutex<()>,
    pub(crate) disk: &'a DiskGauge,
    /// The workspace's id: the rebuild reads, stops and removes only what carries it.
    pub(crate) host: &'a str,
    /// Checkpoint ids actively being created by this host process so `host-recover` never treats
    /// them as interrupted.
    pub(crate) in_flight_checkpoints: &'a Mutex<BTreeSet<String>>,
    /// What a run whose step still runs is handed back to the supervisor with; `None` for a host
    /// built with no state, whose runs are settled as before (#4464).
    pub(crate) resume: Option<Resuming<'a>>,
}

/// What the rebuild hands a run whose step still runs back to the supervisor with (#4464): what
/// `run-start` gives a run's job.
pub(crate) struct Resuming<'a> {
    pub(crate) records: Arc<dyn Records>,
    pub(crate) source: Arc<dyn Source>,
    pub(crate) dirs: Dirs,
    /// The host's shared lifecycle lock ([`Job::lifecycle`]).
    pub(crate) lifecycle: &'a Arc<Mutex<()>>,
}

/// Whether the records hold something a rebuild must account for, given the runs this host's
/// supervisor holds (`in_flight`) and the journal's intents with no outcome: a run in flight that
/// no supervisor holds, a machine left `busy` with no run running, or a `machine-create` intent
/// whose machine has no record. Records that cannot be read say yes, so the rebuild reports them.
///
/// A `run-start` intent with no run is not one: it stopped before it changed anything, or left
/// its machine `busy`, which is. Nor is a `ready` machine whose container is gone: `run-start` and
/// `machine-inspect` find that before anything runs in it, so a host with nothing in flight
/// starts with no rebuild and no journal entry for one.
///
/// Umbel reports an intent with no outcome at every start, so a `machine-create` intent whose
/// machine has no record asks for a rebuild at each start, which finds nothing left once the
/// first has removed what it made, and changes nothing then (a buffered entry each start, and no
/// `restartedAt`).
pub(crate) fn due(
    records: &dyn Records,
    unsettled: &[UnsettledIntent],
    in_flight: &BTreeSet<String>,
) -> bool {
    let (Ok(machines), Ok(checkpoints)) = (records.machines(), records.checkpoints()) else {
        return true;
    };
    let unmade = unsettled
        .iter()
        .any(|intent| match intent.command.as_str() {
            "machine-create" => !machines
                .iter()
                .any(|machine| machine.dispatch_id.as_deref() == Some(&intent.dispatch_id)),
            "checkpoint-create" => !checkpoints.iter().any(|checkpoint| {
                checkpoint.state == CheckpointState::Ready
                    && checkpoint.dispatch_id.as_deref() == Some(&intent.dispatch_id)
            }),
            _ => false,
        });
    unmade || left_in_flight(records, in_flight)
}

/// Whether the records hold a run in flight that no supervisor of this host holds, a machine left
/// `busy` with no run running, an interrupted checkpoint creation (`creating`), or a machine still
/// reserved for one: what a host that stopped during a run or checkpoint create leaves, so a start
/// over it is a restart. Records that cannot be read say yes.
fn left_in_flight(records: &dyn Records, in_flight: &BTreeSet<String>) -> bool {
    let (Ok(machines), Ok(runs), Ok(checkpoints)) =
        (records.machines(), records.runs(), records.checkpoints())
    else {
        return true;
    };
    let orphan = runs
        .iter()
        .any(|run| run.state == RunState::Running && !in_flight.contains(&run.id));
    let idle_busy = machines.iter().any(|machine| {
        machine.state == MachineState::Busy
            && !runs
                .iter()
                .any(|run| run.machine == machine.id && run.state == RunState::Running)
    });
    let interrupted_checkpoint = checkpoints
        .iter()
        .any(|checkpoint| checkpoint.state == CheckpointState::Creating)
        || machines
            .iter()
            .any(|machine| machine.state.is_active() && machine.checkpointing.is_some());
    orphan || idle_busy || interrupted_checkpoint
}

/// How a run in flight is settled from the exit codes the runtime kept of its steps: `None` when
/// its record names no step (nothing says which steps it had), or the runtime kept no code for one
/// of them (that step had not ended); otherwise `failed` at the first step that exited non-zero,
/// in the record's order, or `passed`, except that a step with a pass line proves no pass
/// (`None`), since a kept code does not say it printed the line.
fn from_kept(run: &RunRecord, kept: &BTreeMap<String, i32>) -> Option<(RunState, Option<String>)> {
    if run.steps.is_empty() || run.steps.iter().any(|step| !kept.contains_key(&step.label)) {
        return None;
    }
    let failed = run
        .steps
        .iter()
        .find(|step| kept.get(&step.label).is_some_and(|code| *code != 0));
    match failed {
        Some(step) => Some((RunState::Failed, Some(step.label.clone()))),
        // A kept 0 says a step exited 0, not that it printed its pass line: no pass (#3475).
        None if run.steps.iter().any(|step| step.pass_line.is_some()) => None,
        None => Some((RunState::Passed, None)),
    }
}

fn unavailable(runtime: &dyn Runtime, error: &RuntimeError) -> Outcome {
    failure(
        "RUNTIME_UNAVAILABLE",
        &format!(
            "the {} runtime does not answer, so the host's records are not rebuilt from it yet: {error}",
            runtime.kind()
        ),
        "The supervisor calls again on its next beat; until the runtime answers, a run in flight stays running. Call host-status to see the runtime.",
    )
    .with_retryable(true)
}

fn unfinished(error: &impl std::fmt::Display) -> Outcome {
    records_unwritable(
        error,
        "the rebuild is not finished; the supervisor calls it again",
    )
}

/// Why a stop from outside did not take.
enum StopFailed {
    /// The runtime went away: nothing is settled on it, and the rebuild is tried again.
    Gone(RuntimeError),
    /// The engine refused it twice while it answered, or once because the container is still
    /// being removed past the wait (#4321).
    Refused(RuntimeError),
    /// The hold its first failed try sets could not be written: the rebuild's answer.
    Unwritten(Outcome),
}

impl Recover<'_> {
    /// Stop what is left in `container` from outside. A failure is the engine's refusal only when
    /// the runtime still answers and a second try fails too, or the first found the container
    /// still being removed past its wait: one lost connection, the runtime
    /// answering again at once, is no refusal. Nor was the first try confirmed, though: `hold`
    /// writes the hold on the run and its machine as soon as a try fails, before the runtime is
    /// asked whether it went away and before any second try, so a host that stops in between
    /// keeps it; and a stop that took only at its second try says why the first did not
    /// (`Ok(Some(error))`) (#3675).
    fn stop(
        &self,
        container: &str,
        hold: &mut dyn FnMut(&RuntimeError) -> Result<(), Outcome>,
    ) -> Result<Option<RuntimeError>, StopFailed> {
        // Only a container that carries this workspace's id, by the id its inspection answered
        // ([`crate::runtime::stop_owned`]): one that is another's is a refusal, never stopped.
        // An inspection that failed says nothing of whose it is: the rebuild is the runtime's
        // to finish, tried again with the hold kept, never a refusal that breaks the machine.
        enum Try {
            Done,
            Theirs(RuntimeError),
            Unread(RuntimeError),
            Failed(RuntimeError),
        }
        let once = || match crate::runtime::stop_owned(self.runtime.as_ref(), container, self.host)
        {
            Ok(None) => Try::Done,
            Ok(Some(owner)) => Try::Theirs(RuntimeError::new(not_ours(container, &owner).1)),
            Err(crate::runtime::StopError::Inspect(error)) if !error.is_missing() => {
                Try::Unread(error)
            }
            Err(error) => Try::Failed(error.into_error()),
        };
        let first = match once() {
            Try::Done => return Ok(None),
            Try::Theirs(error) => return Err(StopFailed::Refused(error)),
            Try::Unread(error) => {
                hold(&error).map_err(StopFailed::Unwritten)?;
                return Err(StopFailed::Gone(error));
            }
            Try::Failed(error) => error,
        };
        hold(&first).map_err(StopFailed::Unwritten)?;
        // A removal that outlasted the first try's wait is not waited on again under the
        // rebuild's lock (#4321): the stop stays held, for a destroy, or a later rebuild that finds
        // the container gone, to release.
        if first.is_removing() {
            return Err(StopFailed::Refused(first));
        }
        if self.gone() {
            return Err(StopFailed::Gone(first));
        }
        match once() {
            Try::Done => Ok(Some(first)),
            Try::Theirs(error) => Err(StopFailed::Refused(error)),
            Try::Unread(error) => Err(StopFailed::Gone(error)),
            Try::Failed(error) if self.gone() => Err(StopFailed::Gone(error)),
            Try::Failed(error) => Err(StopFailed::Refused(error)),
        }
    }

    /// Whether the runtime has stopped answering: an error from it then is the runtime's going,
    /// not its answer, and nothing is settled on it.
    fn gone(&self) -> bool {
        self.runtime.version().is_err()
    }

    /// How a run whose steps' codes were all kept (`state`, `failed`) is judged once its machine
    /// is measured: a pass needs evidence that the host would have passed it, the machine within
    /// its size's disk and no process killed at its memory limit since its container started
    /// (`memory`'s count). A breach the supervisor saw at a step's end is never in a kept code, so
    /// without the measure a run over its limit could read as passed. `Err` when the runtime went
    /// away meanwhile.
    fn judged(
        &self,
        machine: &MachineRecord,
        container: &str,
        kept: (RunState, Option<String>),
    ) -> Result<Verdict, RuntimeError> {
        let mut volumes = Vec::new();
        let mut baselines = BTreeMap::new();
        for (mount, volume) in &machine.volumes {
            if is_legacy_cache_volume(volume) {
                continue;
            }
            volumes.push(volume.clone());
            if let Some(&bytes) = machine.baseline_bytes.get(mount)
                && bytes > 0
            {
                baselines.insert(volume.clone(), bytes);
            }
        }
        let disk = MachineDisk {
            container: container.to_owned(),
            volumes,
            probe: self.config.machine.mounts.work.clone(),
            baselines,
        };
        let limit = machine
            .limits
            .map(|limits| limits.disk_gb)
            .or_else(|| {
                machine
                    .size
                    .as_ref()
                    .and_then(|size| self.config.sizes.get(size))
                    .map(|size| size.disk_gb)
            })
            .map(crate::supervisor::bytes_of);
        let measured = self.runtime.disk_usage(Some(&disk));
        let memory = self.runtime.memory(container);
        if (measured.is_err() || memory.is_err()) && self.gone() {
            return Err(RuntimeError::new(
                "the runtime went away while the machine was measured",
            ));
        }
        let (Ok(measured), Ok(memory)) = (measured, memory) else {
            return Ok(Verdict::Lost);
        };
        let Some(bytes) = measured
            .machine_bytes
            .filter(|_| measured.machine_error.is_none())
        else {
            return Ok(Verdict::Lost);
        };
        // With no quota known (a record that kept no limits, of a size since removed), nothing
        // says the host would have passed it.
        let Some(limit) = limit else {
            return Ok(Verdict::Lost);
        };
        if bytes > limit {
            return Ok(Verdict::OverDisk(bytes));
        }
        if memory.oom_kills > 0 {
            // A process was killed at the limit; which step's, nothing kept says.
            return Ok(Verdict::Lost);
        }
        Ok(Verdict::Kept(kept.0, kept.1))
    }

    /// Hand the run in flight `run` back to the supervisor when one of its steps still runs in
    /// its machine's container `container` (#4464): `kept` holds a 0 for every step before it and
    /// nothing for it, the step wrapper says it still runs, and nothing holds the run or its
    /// machine for a stop. `Ok(false)` when it is to be settled as before. Only a run an earlier
    /// host process left: one this supervisor let go has a reason of its own.
    fn taken_up(
        &self,
        resuming: &Resuming<'_>,
        supervision: &Supervision,
        run: &RunRecord,
        machine: &MachineRecord,
        container: &str,
        kept: &BTreeMap<String, i32>,
    ) -> Result<Option<String>, RuntimeError> {
        if machine.state != MachineState::Busy
            || machine.stop_pending
            || machine
                .last_run
                .as_deref()
                .is_some_and(|last| last != run.id)
            || run.stop_unconfirmed == Some(true)
            || run.stop.is_some()
            || supervision.deferred_reason(&run.id).is_some()
            || supervision.deferred_stop(&run.id).is_some()
        {
            return Ok(None);
        }
        let Some(index) = run
            .steps
            .iter()
            .position(|step| !kept.contains_key(&step.label))
        else {
            return Ok(None);
        };
        if run.steps[..index]
            .iter()
            .any(|step| kept.get(&step.label) != Some(&0))
        {
            return Ok(None);
        }
        let label = run.steps[index].label.clone();
        let seen = std::time::Instant::now();
        let running = match self.runtime.step_running(container, &run.id, &label) {
            Ok(Some(running)) => running,
            Ok(None) => return Ok(None),
            Err(error) if error.is_missing() => return Ok(None),
            Err(error) => return Err(error),
        };
        let Some(spec) = crate::machines::container_spec(self.config, machine, self.host) else {
            return Ok(None);
        };
        let job = Job {
            run: run.clone(),
            machine: machine.clone(),
            config: self.config.clone(),
            runtime: Arc::clone(self.runtime),
            source: Arc::clone(&resuming.source),
            records: Arc::clone(&resuming.records),
            dirs: resuming.dirs.clone(),
            replace_work: false,
            spec,
            lifecycle: Arc::clone(resuming.lifecycle),
            resume: Some(Resume {
                index,
                running,
                kept: kept.clone(),
                seen,
            }),
        };
        Ok(supervision.submit(job).then_some(label))
    }

    /// `host-recover`.
    #[allow(clippy::too_many_lines)]
    pub(crate) fn recover(&self, input: Value, cx: &Cx) -> Outcome {
        let call = cx.call();
        if call.actor_kind != "service" || call.actor_id.as_deref() != Some(SUPERVISOR) {
            return failure(
                "FORBIDDEN",
                "only the host's supervisor rebuilds the host's records",
                "The supervisor does this when the host starts and when the runtime answers again; call host-status to see the host.",
            );
        }
        let input: RecoverInput = match parse(input) {
            Ok(input) => input,
            Err(refusal) => return refusal,
        };
        let Some(supervision) = self.supervision else {
            return failure(
                "SERVICE_UNAVAILABLE",
                "this process has no supervisor, so it has no runs in flight to account for",
                "The host's running server (loam-os serve --http) rebuilds its records itself.",
            );
        };
        let now = match now_ms(cx) {
            Ok(now) => now,
            Err(refusal) => return refusal,
        };
        let at_start = input.after == "start";
        if at_start && left_in_flight(self.records, &supervision.in_flight()) {
            // Said even while the runtime does not answer: the host restarted during a run.
            supervision.set_restarted(iso(now));
        }
        // Under the lock a make, a destroy and a run's start hold, so what the runtime lists and
        // what the records say are of one moment: a machine made in between is never taken as
        // one whose container is gone.
        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Err(error) = self.runtime.version() {
            return unavailable(self.runtime.as_ref(), &error);
        }
        let labelled = match self.runtime.labelled(self.host) {
            Ok(labelled) => labelled,
            Err(error) => return unavailable(self.runtime.as_ref(), &error),
        };
        let (machines, runs, checkpoints) = match (
            self.records.machines(),
            self.records.runs(),
            self.records.checkpoints(),
        ) {
            (Ok(machines), Ok(runs), Ok(checkpoints)) => (machines, runs, checkpoints),
            (Err(error), _, _) | (_, Err(error), _) | (_, _, Err(error)) => {
                return records_unreadable(&error);
            }
        };
        let active_checkpoints = self
            .in_flight_checkpoints
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let held = supervision.in_flight();
        let present: BTreeSet<&str> = labelled.containers.iter().map(String::as_str).collect();
        // A container a machine of these records names that carries no workspace's id: made by a
        // host from before the id (M1 step 8). It is not this host's to stop or remove, and it is
        // not gone either, so its machine is left as it is, held, with a warning.
        let unlabelled: BTreeSet<&str> = labelled
            .unlabelled_containers
            .iter()
            .map(String::as_str)
            .collect();
        // Each machine left held on a container that is not this workspace's, and whose it is.
        let mut unowned: BTreeMap<String, (String, Owner)> = BTreeMap::new();
        let mut machines: BTreeMap<String, MachineRecord> = machines
            .into_iter()
            .map(|machine| (machine.id.clone(), machine))
            .collect();
        let mut changed_machines: BTreeSet<String> = BTreeSet::new();
        // Each machine held because its record names no container.
        let mut unrecorded: BTreeSet<String> = BTreeSet::new();
        let mut settled = Vec::new();
        // The containers this rebuild has stopped already: one stop of each.
        let mut confirmed: BTreeSet<String> = BTreeSet::new();
        // The runs handed back to the supervisor, with the step each is in (#4464).
        let mut resumed: Vec<Value> = Vec::new();
        let mut resumed_machines: BTreeSet<String> = BTreeSet::new();

        for run in runs.iter().filter(|run| run.state == RunState::Running) {
            if held.contains(&run.id) {
                continue;
            }
            let container = machines
                .get(&run.machine)
                .and_then(|machine| machine.container.clone());
            if let Some(name) = container
                .as_deref()
                .filter(|name| unlabelled.contains(name))
            {
                // Still running, on a machine still held: neither settled nor lost.
                unowned.insert(run.machine.clone(), (name.to_owned(), Owner::Unlabelled));
                continue;
            }
            let here = container.as_deref().filter(|name| present.contains(name));
            let read_kept = || match here {
                Some(name) => match self.runtime.kept_exits(name, &run.id) {
                    Ok(kept) => Ok(kept),
                    Err(error) if error.is_missing() => Ok(BTreeMap::new()),
                    Err(error) => Err(error),
                },
                None => Ok(BTreeMap::new()),
            };
            let mut kept = match read_kept() {
                Ok(kept) => kept,
                Err(error) => return unavailable(self.runtime.as_ref(), &error),
            };
            let mut ended = run.clone();
            // How the host saw it end, kept on its machine in the write before the run's own:
            // that is its end, whatever the runtime kept.
            let seen = machines
                .get(&run.machine)
                .and_then(|machine| machine.settling.clone())
                .filter(|settling| settling.run == run.id);
            // A step that still runs is followed, not stopped: the run stays as it is.
            if seen.is_none()
                && let (Some(name), Some(machine), Some(resuming)) =
                    (here, machines.get(&run.machine), self.resume.as_ref())
            {
                match self.taken_up(resuming, supervision, run, machine, name, &kept) {
                    Ok(Some(step)) => {
                        resumed.push(json!({ "id": run.id, "machine": run.machine, "step": step }));
                        resumed_machines.insert(run.machine.clone());
                        continue;
                    }
                    // A step that ended since its codes were read kept its code just now: read
                    // them again, so the run is settled from it rather than lost.
                    Ok(None) => match read_kept() {
                        Ok(again) => kept = again,
                        Err(error) => return unavailable(self.runtime.as_ref(), &error),
                    },
                    Err(error) => return unavailable(self.runtime.as_ref(), &error),
                }
            }
            let verdict = match (from_kept(run, &kept), here, machines.get(&run.machine)) {
                _ if seen.is_some() => Verdict::Seen,
                (Some(codes), Some(name), Some(machine)) => {
                    match self.judged(machine, name, codes) {
                        Ok(verdict) => verdict,
                        Err(error) => return unavailable(self.runtime.as_ref(), &error),
                    }
                }
                _ => Verdict::Lost,
            };
            match verdict {
                Verdict::Seen => {
                    if let Some(seen) = &seen {
                        ended.state = seen.state;
                        ended.fault.clone_from(&seen.fault);
                        ended.failed.clone_from(&seen.failed);
                        ended.limit.clone_from(&seen.limit);
                        ended.reason.clone_from(&seen.reason);
                    }
                }
                Verdict::Kept(state, failed) => {
                    ended.state = state;
                    ended.fault = failed.as_ref().map(|_| "branch".to_owned());
                    ended.failed = failed;
                    ended.recovered = Some(true);
                    for step in &mut ended.steps {
                        step.code = kept.get(&step.label).copied();
                    }
                }
                Verdict::OverDisk(bytes) => {
                    ended.state = RunState::OverLimit;
                    ended.limit = Some("disk".to_owned());
                    ended.fault = Some("branch".to_owned());
                    ended.failed = run.steps.last().map(|step| step.label.clone());
                    ended.recovered = Some(true);
                    ended.reason = Some(format!(
                        "the machine uses {} GB of disk, more than its size allows; destroy it with machine-destroy to start again from empty volumes",
                        crate::machines::gb(bytes)
                    ));
                    for step in &mut ended.steps {
                        step.code = kept.get(&step.label).copied();
                    }
                }
                Verdict::Lost => {
                    ended.state = RunState::Lost;
                    ended.fault = Some("host".to_owned());
                    let reason = supervision.deferred_reason(&run.id).unwrap_or(if at_start {
                        LOST_AT_START
                    } else {
                        LOST_TO_RUNTIME
                    });
                    ended.reason = Some(reason.to_owned());
                }
            }
            ended.ended_at = seen
                .as_ref()
                .and_then(|seen| seen.ended_at.clone())
                .or_else(|| Some(iso(now)));
            // Why a stop did not go ahead, from the machine's record of the end the host saw, or
            // from the supervisor that let the run go: kept on the run whoever saw it first.
            ended.stop = ended
                .stop
                .clone()
                .or_else(|| seen.as_ref().and_then(|seen| seen.stop.clone()))
                .or_else(|| supervision.deferred_stop(&run.id));
            // Nothing of the run goes on in its machine. A stop from outside also starts a
            // container that a restart of the runtime's own computer left stopped. A stop that
            // fails leaves the machine broken, recorded before the run's end, so no later rebuild
            // can find it busy with nothing running and free it.
            let stopped = here.map_or(Ok(None), |name| {
                self.stop(name, &mut |error| {
                    self.hold_unconfirmed(&mut machines, run, error)
                })
            });
            if stopped.is_ok()
                && let Some(name) = here
            {
                confirmed.insert(name.to_owned());
            }
            match stopped {
                // A runtime that went away, or a container it could not inspect, has not refused
                // the stop: try again later, with the run still running. Nor has it confirmed
                // it, so the run and its machine were held at the failed try, and a later try
                // that takes releases nothing (#3675).
                Err(StopFailed::Gone(error)) => return unavailable(self.runtime.as_ref(), &error),
                Err(StopFailed::Unwritten(outcome)) => return outcome,
                _ => {}
            }
            // A machine whose record names no container: nothing was stopped, and nothing shows
            // its run's processes gone (#3675).
            let unrecorded = machines
                .get(&run.machine)
                .is_some_and(|machine| machine.container.is_none());
            if unrecorded {
                ended
                    .stop
                    .get_or_insert_with(|| crate::records::StopRecord {
                        code: "STOP_UNCONFIRMED".to_owned(),
                        message: crate::machines::unrecorded(&run.machine),
                    });
            }
            // A stop that took only at its second try: the first was not confirmed (#3675).
            if let Ok(Some(error)) = &stopped {
                ended
                    .stop
                    .get_or_insert_with(|| crate::records::StopRecord {
                        code: "STOP_UNCONFIRMED".to_owned(),
                        message: format!("the runtime did not confirm the stop: {error}"),
                    });
            }
            // A stop that did not go ahead holds the run and its machine, whoever tried it: this
            // rebuild (refused), or the supervisor that let the run go or saw its end (the reason
            // it handed over). A stop of it that takes now releases nothing (M1 step 8): only a
            // destroy, or a rebuild that finds the container gone, does.
            let refused = matches!(&stopped, Err(StopFailed::Refused(_)));
            // A hold on the machine for this run counts too, so a write of the two that stopped
            // half way is finished here (#3675).
            let machine_held = machines.get(&run.machine).is_some_and(|machine| {
                machine.stop_pending
                    && machine
                        .last_run
                        .as_deref()
                        .is_none_or(|last| last == run.id)
            });
            let carried = refused
                || unrecorded
                || machine_held
                || ended.stop.is_some()
                || run.stop_unconfirmed == Some(true);
            if carried
                && let Some(machine) = machines
                    .get_mut(&run.machine)
                    .filter(|machine| machine.state.is_active())
            {
                ended.stop_unconfirmed = Some(true);
                machine.stop_pending = true;
                if let Err(StopFailed::Refused(error)) = &stopped {
                    machine.state = MachineState::Broken;
                    machine.reason = Some(format!(
                        "what its run left running could not be stopped when the host rebuilt its records ({error}); destroy it with machine-destroy"
                    ));
                }
                if let Err(error) = self.records.put_machine(machine) {
                    return unfinished(&error);
                }
                changed_machines.insert(machine.id.clone());
            }
            if let Err(error) = self.records.put_run(&ended) {
                return unfinished(&error);
            }
            // Its waiters learn of it now, whatever the rest of the rebuild comes to.
            supervision.ended();
            supervision.forget_deferred(&run.id);
            settled.push(ended);
        }

        let still_running: BTreeSet<&str> = runs
            .iter()
            .filter(|run| run.state == RunState::Running && held.contains(&run.id))
            .map(|run| run.machine.as_str())
            .chain(resumed_machines.iter().map(String::as_str))
            .collect();
        for machine in machines.values_mut() {
            if !machine.state.is_active() {
                continue;
            }
            if let Some(name) = machine
                .container
                .as_deref()
                .filter(|name| unlabelled.contains(name))
            {
                // Its hold, a stop still to carry out among it, stays until the operator resolves
                // the warning: never broken nor freed on a container it cannot own.
                unowned.insert(machine.id.clone(), (name.to_owned(), Owner::Unlabelled));
                continue;
            }
            let before = machine.clone();
            if machine.container.is_none() {
                // Nothing to inspect it by, so nothing shows it gone: held, broken, and never
                // released, for an operator (#3675).
                machine.state = MachineState::Broken;
                machine.reason = Some(crate::machines::unrecorded(&machine.id));
                machine.stop_pending = true;
                unrecorded.insert(machine.id.clone());
                if *machine != before {
                    if let Err(error) = self.records.put_machine(machine) {
                        return unfinished(&error);
                    }
                    changed_machines.insert(machine.id.clone());
                }
                continue;
            }
            let gone = machine
                .container
                .as_deref()
                .is_none_or(|name| !present.contains(name));
            if gone {
                let active_runs = match self.records.active_machine_runs(&machine.id) {
                    Ok(runs) => runs,
                    Err(error) => return unfinished(&error),
                };
                // The one release the rebuild makes, on positive evidence only: the runtime
                // answers that it has no container at the name. Missing from the listing of this
                // workspace's is no such evidence (another workspace's, or one with no Loam OS
                // label, may be there), and a container it can stop is none either.
                let holds = machine.stop_pending
                    || active_runs
                        .iter()
                        .any(|run| run.stop_unconfirmed == Some(true));
                if holds && let Some(name) = machine.container.clone() {
                    match self.runtime.container_owner(&name) {
                        Err(error) if error.is_missing() => {}
                        Err(error) => return unavailable(self.runtime.as_ref(), &error),
                        Ok(found) => {
                            // Held, on a container that is there and not this workspace's:
                            // broken, its hold kept, for the operator.
                            let (_, message) = not_ours(&name, &found.owner);
                            machine.state = MachineState::Broken;
                            machine.reason = Some(message);
                            machine.stop_pending = true;
                            unowned.insert(machine.id.clone(), (name, found.owner));
                            if *machine != before {
                                if let Err(error) = self.records.put_machine(machine) {
                                    return unfinished(&error);
                                }
                                changed_machines.insert(machine.id.clone());
                            }
                            continue;
                        }
                    }
                }
                for mut active in active_runs {
                    if active.stop_unconfirmed == Some(true) {
                        active.stop_unconfirmed = None;
                        if let Err(error) = self.records.put_run(&active) {
                            return unfinished(&error);
                        }
                    }
                }
                if machine.state != MachineState::Broken {
                    machine.state = MachineState::Broken;
                    machine.reason = Some(CONTAINER_GONE.to_owned());
                }
                machine.stop_pending = false;
                machine.settling = None;
            } else if machine.state != MachineState::Busy {
                // Ready or broken, held on a run of it alone (a write of the two that stopped half
                // way): the machine is held too, a ready one busy, as any hold leaves it (#3675).
                if !machine.stop_pending {
                    match crate::machines::is_held(self.records, machine) {
                        Ok(true) => {
                            machine.stop_pending = true;
                            if machine.state == MachineState::Ready {
                                machine.state = MachineState::Busy;
                            }
                        }
                        Ok(false) => {}
                        Err(error) => return records_unreadable(&error),
                    }
                }
            } else if !still_running.contains(machine.id.as_str()) {
                // Busy with nothing running: a stop the runtime did not confirm (held), or a run
                // that ended while the host could not write its machine. Whatever is left in it
                // is stopped; one that was not held is ready again, and a held one stays held,
                // its container still there, until an operator's destroy (or a later rebuild
                // that finds the container gone) releases it.
                // Held on the machine, or on a run of it alone (a write of the two that stopped
                // half way, or a record from before the machine's own flag): either way both
                // records hold it before anything else (#3675).
                let held = match crate::machines::is_held(self.records, machine) {
                    Ok(held) => held,
                    Err(error) => return records_unreadable(&error),
                };
                if held {
                    if let Err(error) = self.hold_last_run(machine) {
                        return unfinished(&error);
                    }
                    // Written now, before any stop is tried: a try that finds the runtime gone
                    // returns before the write at the end (#3675).
                    if !machine.stop_pending {
                        machine.stop_pending = true;
                        if let Err(error) = self.records.put_machine(machine) {
                            return unfinished(&error);
                        }
                        changed_machines.insert(machine.id.clone());
                    }
                }
                let name = machine
                    .container
                    .clone()
                    .filter(|name| !confirmed.contains(name));
                let stopped = name.as_deref().map_or(Ok(None), |name| {
                    // Not refused, and not confirmed either: held at the try that failed, on the
                    // machine and on the run it was busy with, so a later try that takes, or a
                    // host that stops before it, finds it held (#3675).
                    self.stop(name, &mut |_| {
                        self.hold_last_run(machine)
                            .map_err(|error| unfinished(&error))?;
                        if !machine.stop_pending {
                            machine.stop_pending = true;
                            self.records
                                .put_machine(machine)
                                .map_err(|error| unfinished(&error))?;
                        }
                        Ok(())
                    })
                });
                match &stopped {
                    Err(StopFailed::Gone(error)) => {
                        return unavailable(self.runtime.as_ref(), error);
                    }
                    Err(StopFailed::Unwritten(outcome)) => return outcome.clone(),
                    _ => {}
                }
                if let Err(StopFailed::Refused(error)) = stopped {
                    // Carry any pre-upgrade machine hold (`stop_pending` / `settling.run` /
                    // `last_run`) onto its run record before clearing `stop_pending`, so the
                    // policy guard stays active while termination is still unconfirmed.
                    if let Err(error) = self.hold_last_run(machine) {
                        return unfinished(&error);
                    }
                    machine.state = MachineState::Broken;
                    machine.reason = Some(format!(
                        "what was left running in it could not be stopped when the host rebuilt its records ({error}); destroy it with machine-destroy"
                    ));
                    machine.stop_pending = true;
                } else if let Ok(Some(_)) = stopped {
                    // It took only at its second try: the first was not confirmed, so the
                    // machine is held, not freed (#3675).
                    if let Err(error) = self.hold_last_run(machine) {
                        return unfinished(&error);
                    }
                    machine.stop_pending = true;
                } else if !held {
                    // A stop confirmed by the container's going, its restart refused for a
                    // removal that then finished (#4321), leaves nothing to run in: broken, as
                    // any machine whose container is gone.
                    // Its own container, whether this pass stopped it here or for its run above.
                    let vanished = machine.container.as_deref().is_some_and(|name| {
                        matches!(self.runtime.running(name), Err(error) if error.is_missing())
                    });
                    if vanished {
                        machine.state = MachineState::Broken;
                        machine.reason = Some(CONTAINER_GONE.to_owned());
                    } else {
                        machine.state = MachineState::Ready;
                    }
                    machine.settling = None;
                }
            }
            if *machine != before {
                if let Err(error) = self.records.put_machine(machine) {
                    return unfinished(&error);
                }
                changed_machines.insert(machine.id.clone());
            }
        }

        // Clean up interrupted checkpoint creations (`state == creating` not actively held by this
        // host process): remove any helper container and backing volumes on the runtime, then drop
        // the incomplete checkpoint record (M2 step 3).
        let mut remaining_checkpoints: Vec<CheckpointRecord> =
            Vec::with_capacity(checkpoints.len());
        let mut removed_checkpoints: Vec<String> = Vec::new();
        let mut removed_checkpoint_objects: Vec<String> = Vec::new();
        for checkpoint in checkpoints {
            if checkpoint.state == CheckpointState::Creating
                && !active_checkpoints.contains(&checkpoint.id)
            {
                let helper = checkpoint_helper_name("create", &checkpoint.id);
                match self.runtime.remove_container(&helper, self.host) {
                    Ok(true) => removed_checkpoint_objects.push(helper),
                    Ok(false) => {}
                    Err(error) => return unavailable(self.runtime.as_ref(), &error),
                }
                for volume in crate::runtime::checkpoint_volumes(&checkpoint.id).into_values() {
                    match self.runtime.remove_volume(&volume, self.host) {
                        Ok(true) => removed_checkpoint_objects.push(volume),
                        Ok(false) => {}
                        Err(error) => return unavailable(self.runtime.as_ref(), &error),
                    }
                }
                match self.records.remove_checkpoint(&checkpoint.id) {
                    Ok(true) => removed_checkpoints.push(checkpoint.id),
                    Ok(false) => {}
                    Err(error) => return unfinished(&error),
                }
            } else {
                remaining_checkpoints.push(checkpoint);
            }
        }

        // Release any machine left reserved by an interrupted checkpoint creation (or a create
        // whose `Ready` record was written just before the host crashed).
        for machine in machines.values_mut() {
            if !machine.state.is_active() {
                continue;
            }
            if machine
                .checkpointing
                .as_deref()
                .is_some_and(|cp_id| !active_checkpoints.contains(cp_id))
            {
                machine.checkpointing = None;
                if let Err(error) = self.records.put_machine(machine) {
                    return unfinished(&error);
                }
                changed_machines.insert(machine.id.clone());
            }
        }

        let (intents, mut removed) = if at_start {
            match self.intents(&machines, &runs, &remaining_checkpoints) {
                Ok(found) => found,
                Err(outcome) => return outcome,
            }
        } else {
            (Vec::new(), Vec::new())
        };
        removed.extend(removed_checkpoint_objects);
        if !removed.is_empty() {
            self.disk.invalidate();
        }
        let changed = !settled.is_empty()
            || !changed_machines.is_empty()
            || !removed.is_empty()
            || !removed_checkpoints.is_empty()
            || !resumed.is_empty();
        if at_start && changed {
            // What a crashed create left was there to remove: the host did restart over it.
            supervision.set_restarted(iso(now));
        }
        let data = json!({
            "after": input.after,
            "restartedAt": supervision.restarted_at(),
            "runs": settled.iter().map(|run| {
                let mut value = json!({ "id": run.id, "machine": run.machine, "state": run.state });
                if run.recovered == Some(true) {
                    value["recovered"] = json!(true);
                }
                if let Some(reason) = &run.reason {
                    value["reason"] = json!(reason);
                }
                value
            }).collect::<Vec<_>>(),
            "resumed": resumed,
            "machines": changed_machines.iter().filter_map(|id| machines.get(id)).map(|machine| json!({
                "id": machine.id,
                "state": machine.state,
            })).collect::<Vec<_>>(),
            "checkpoints": removed_checkpoints,
            "removed": removed,
            "intents": intents,
            "unowned": unowned.iter().map(|(machine, (container, _))| json!({
                "machine": machine,
                "container": container,
            })).collect::<Vec<_>>(),
            "changed": changed,
        });
        let mut outcome = if changed {
            success(data)
        } else {
            success(data).with_no_change()
        };
        for (machine, (container, owner)) in &unowned {
            let (code, message) = not_ours(container, owner);
            outcome = outcome.with_warning(code, &format!("machine `{machine}`: {message}"));
        }
        for machine in &unrecorded {
            outcome = outcome.with_warning(
                crate::machines::CONTAINER_UNRECORDED,
                &crate::machines::unrecorded(machine),
            );
        }
        outcome
    }

    /// Hold the run in flight `run`, which stays `running`, and its machine, for a stop of its
    /// container that was neither confirmed nor refused (`error`): the runtime went away, or the
    /// container could not be inspected (#3675). The machine first, which is what holds.
    fn hold_unconfirmed(
        &self,
        machines: &mut BTreeMap<String, MachineRecord>,
        run: &RunRecord,
        error: &RuntimeError,
    ) -> Result<(), Outcome> {
        if let Some(machine) = machines
            .get_mut(&run.machine)
            .filter(|machine| machine.state.is_active() && !machine.stop_pending)
        {
            machine.stop_pending = true;
            self.records
                .put_machine(machine)
                .map_err(|error| unfinished(&error))?;
        }
        let mut held = run.clone();
        held.stop_unconfirmed = Some(true);
        held.stop.get_or_insert_with(|| crate::records::StopRecord {
            code: "STOP_UNCONFIRMED".to_owned(),
            message: format!("the runtime did not confirm the stop: {error}"),
        });
        if held != *run {
            self.records
                .put_run(&held)
                .map_err(|error| unfinished(&error))?;
        }
        Ok(())
    }

    /// Hold the run `machine` was last busy with (the end it is settling, or else its last run)
    /// on that run's own record, so the hold is on both (a record from before the machine's own
    /// flag may hold only on the machine).
    fn hold_last_run(&self, machine: &MachineRecord) -> Result<(), crate::records::RecordsError> {
        let Some(id) = machine
            .settling
            .as_ref()
            .map(|settling| settling.run.as_str())
            .or(machine.last_run.as_deref())
        else {
            return Ok(());
        };
        if let Some(mut run) = self.records.run(id)?
            && run.stop_unconfirmed != Some(true)
        {
            run.stop_unconfirmed = Some(true);
            self.records.put_run(&run)?;
        }
        Ok(())
    }

    /// The journal's intents with no outcome, each tied to what it made by its dispatch id, and
    /// what was removed for a `machine-create` whose machine has no record: the container and
    /// volumes that carry that call's dispatch id ([`crate::runtime::MADE_BY_LABEL`]), which only a create that
    /// stopped between the runtime and the record leaves. Another workspace's host on the same
    /// runtime drew its own dispatch ids, so nothing of its machines matches; the shared cache
    /// carries none; and a name a record lists is never removed. A removal that fails is the
    /// runtime's, and the rebuild is called again.
    fn intents(
        &self,
        machines: &BTreeMap<String, MachineRecord>,
        runs: &[RunRecord],
        checkpoints: &[CheckpointRecord],
    ) -> Result<(Vec<Value>, Vec<String>), Outcome> {
        let unsettled = self.journal.map_or(&[][..], JournalHealth::unsettled);
        let listed: BTreeSet<&str> = machines
            .values()
            .flat_map(MachineRecord::runtime_names)
            .chain(
                checkpoints
                    .iter()
                    .flat_map(|checkpoint| checkpoint.volumes.values().map(String::as_str)),
            )
            .collect();
        let mut report = Vec::new();
        let mut removed = Vec::new();
        for intent in unsettled {
            // From the snapshot read under the lock, as `records::machine_of_dispatch`,
            // `records::run_of_dispatch` and `records::checkpoint_of_dispatch` find them.
            let dispatch = Some(intent.dispatch_id.as_str());
            let made = match intent.command.as_str() {
                "machine-create" => machines
                    .values()
                    .find(|machine| machine.dispatch_id.as_deref() == dispatch)
                    .map(|machine| machine.id.clone()),
                "run-start" => runs
                    .iter()
                    .find(|run| run.dispatch_id.as_deref() == dispatch)
                    .map(|run| run.id.clone()),
                "checkpoint-create" => checkpoints
                    .iter()
                    .find(|checkpoint| checkpoint.dispatch_id.as_deref() == dispatch)
                    .map(|checkpoint| checkpoint.id.clone()),
                _ => continue,
            };
            let mut left = Vec::new();
            if matches!(
                intent.command.as_str(),
                "machine-create" | "checkpoint-create"
            ) && made.is_none()
            {
                let found = self
                    .runtime
                    .made_by(&intent.dispatch_id, self.host)
                    .map_err(|error| unavailable(self.runtime.as_ref(), &error))?;
                let ours = |name: &String| {
                    !listed.contains(name.as_str())
                        && !name.starts_with(&cache_volume_name("", self.host))
                };
                for name in found.containers.iter().filter(|name| ours(name)) {
                    match self.runtime.remove_container(name, self.host) {
                        Ok(true) => left.push(name.clone()),
                        Ok(false) => {}
                        Err(error) => return Err(unavailable(self.runtime.as_ref(), &error)),
                    }
                }
                for name in found.volumes.iter().filter(|name| ours(name)) {
                    match self.runtime.remove_volume(name, self.host) {
                        Ok(true) => left.push(name.clone()),
                        Ok(false) => {}
                        Err(error) => return Err(unavailable(self.runtime.as_ref(), &error)),
                    }
                }
            }
            report.push(json!({
                "command": intent.command,
                "dispatchId": intent.dispatch_id,
                "at": intent.at,
                "made": made,
                "removed": left,
            }));
            removed.extend(left);
        }
        Ok((report, removed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::records::{RECORD_VERSION, StepRecord};

    fn run(steps: &[&str]) -> RunRecord {
        RunRecord {
            v: RECORD_VERSION,
            id: "r-1".to_owned(),
            machine: "m-1".to_owned(),
            head: "a".repeat(40),
            base: None,
            tree: None,
            state: RunState::Running,
            fault: None,
            failed: None,
            limit: None,
            usage: None,
            reason: None,
            recovered: None,
            steps: steps
                .iter()
                .map(|label| StepRecord {
                    label: (*label).to_owned(),
                    args: vec!["true".to_owned()],
                    env: None,
                    timeout_seconds: None,
                    pass_line: None,
                    network: "none".to_owned(),
                    code: None,
                    timed_out: None,
                    duration_ms: None,
                    log_start: None,
                    log_end: None,
                    host_env: None,
                    connections: None,
                })
                .collect(),
            branch: None,
            size: None,
            image: None,
            outputs: Vec::new(),
            log: None,
            started_at: None,
            ended_at: None,
            dispatch_id: None,
            log_expired: None,
            stop_unconfirmed: None,
            stop: None,
            base_branch_head: None,
            from: None,
        }
    }

    fn kept(pairs: &[(&str, i32)]) -> BTreeMap<String, i32> {
        pairs
            .iter()
            .map(|(label, code)| ((*label).to_owned(), *code))
            .collect()
    }

    #[test]
    fn a_run_is_settled_from_kept_codes_only_when_every_step_it_names_has_one() {
        let both = run(&["install", "validate"]);
        assert_eq!(
            from_kept(&both, &kept(&[("install", 0), ("validate", 0)])),
            Some((RunState::Passed, None))
        );
        // The first step in the record's order that exited non-zero, not the map's.
        assert_eq!(
            from_kept(
                &run(&["validate", "install"]),
                &kept(&[("install", 2), ("validate", 1)])
            ),
            Some((RunState::Failed, Some("validate".to_owned())))
        );
        // A step whose end the runtime did not keep had not ended: never a pass.
        assert_eq!(from_kept(&both, &kept(&[("install", 0)])), None);
        assert_eq!(from_kept(&both, &kept(&[])), None);
        // A record that names no step says nothing of which steps there were: what was kept
        // proves no pass.
        assert_eq!(from_kept(&run(&[]), &kept(&[])), None);
        assert_eq!(from_kept(&run(&[]), &kept(&[("install", 0)])), None);
    }

    #[test]
    fn kept_codes_of_0_prove_no_pass_for_a_step_with_a_pass_line() {
        // A kept code says the step exited 0, not that it printed its pass line (#3475).
        let mut lined = run(&["install", "validate"]);
        lined.steps[1].pass_line = Some("[verify] summary".to_owned());
        assert_eq!(
            from_kept(&lined, &kept(&[("install", 0), ("validate", 0)])),
            None
        );
        // A non-zero code still settles it as failed.
        assert_eq!(
            from_kept(&lined, &kept(&[("install", 0), ("validate", 1)])),
            Some((RunState::Failed, Some("validate".to_owned())))
        );
    }
}
