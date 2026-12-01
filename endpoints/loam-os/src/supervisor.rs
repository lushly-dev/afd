//! The supervisor: the work of a run that outlives the call that started it (the proposal's
//! [The host]). It is long-lived work the binary's `main` runs beside the server
//! ([`Supervisor::run`]), not a plugin handler: `run-start` records the run and hands it here,
//! and the supervisor checks it out, starts each step, enforces its timeout, records its exit
//! code and duration, copies its outputs and calls `run-settle` as the host's own `service`
//! actor through `registry.execute`, so the settling call has a dispatch id of its own and is in
//! the journal and the event log beside its callers' (Umbel D221, the proposal's job 11).
//!
//! While a step runs, the supervisor measures its machine's disk and memory (M1 step 5,
//! [`Meter`]): a machine past its size's `diskGb` is stopped as `over-limit` on disk, the branch's
//! fault; a host whose data disk runs out while the machine is within its quota is stopped as
//! `over-limit` on disk, the host's fault (`host-disk-full`); and a step that failed after the
//! kernel killed a process at the machine's memory limit is `over-limit` on memory.
//!
//! Each run is worked on a thread of its own, one run at a time in a machine. The runtime's calls
//! block, so no run holds the async runtime; the thread hands each `run-settle` to the loop,
//! which holds the host.
//!
//! The loop also tends what a run's thread could not finish (M1 step 7): when the host starts
//! over records an earlier host left with something in flight, and whenever a run's end was seen
//! only while the runtime could not be reached, it calls `host-recover` as the same `service`
//! actor until the runtime answers, so the records are rebuilt from the runtime
//! ([`crate::recover`]); and a `run-settle` that did not take is called again on each beat, so an
//! end or a stop whose record could not be written is written once the disk takes it.
//!
//! [The host]: ../../docs/features/active/loam-os/loam-os.proposal.md#the-host

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::config::Config;
use crate::network::{Connections, Proxy};
use crate::records::{MachineRecord, OutputRecord, Records, RunRecord, RunState, UsageRecord};
use crate::runtime::{
    CHECKOUT_LABEL, Copied, DiskUsage, MachineDisk, Memory, Runtime, RuntimeError, StepSpec,
};
use crate::source::{Source, checkout_commands};

mod pass_line;
mod rebuild;

use pass_line::printed;

use rebuild::retryable;

/// The supervisor's actor id, as the journal and the event log name it.
pub const SUPERVISOR: &str = "supervisor";

/// Where a run's bundle is copied in a machine before the checkout: outside every volume, in the
/// container's own layer, which a later run replaces with the container.
pub const BUNDLE_IN_MACHINE: &str = "/tmp/loam-os-checkout.bundle";

/// How long each checkout command may take.
const CHECKOUT_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// How often a step's watcher looks for a stop, and past its timeout by how much it stops the
/// step itself when the runtime's own kill did not end it.
const WATCH: Duration = Duration::from_millis(200);
const TIMEOUT_GRACE: Duration = Duration::from_secs(60);

/// How often the supervisor measures a running step's machine by default: a measure through the
/// engine (`system df`) took 6.3 s warm on the Windows machine, and one is in flight at a time.
pub const DEFAULT_MEASURE_EVERY: Duration = Duration::from_secs(15);

/// The free space below which the runtime's data disk counts as full while a run goes on: what a
/// build's next write needs to fail with "no space", whatever the machine's own quota.
pub const HOST_DISK_RESERVE_BYTES: u64 = 1_000_000_000;

/// How many unreachable hosts a network fault's reason names: each is at most 253 characters
/// and a port, so the reason stays well inside `run-settle`'s 2,000.
const NAMED_UNREACHABLE: usize = 3;

/// How often a `run-settle` that failed is tried again, and how long apart.
const SETTLE_TRIES: u32 = 5;
const SETTLE_BACKOFF: Duration = Duration::from_secs(2);

/// How often the supervisor's loop tends what is left to do by default: a rebuild that waits for
/// the runtime to answer, and a `run-settle` that did not take.
pub const DEFAULT_RECOVER_EVERY: Duration = Duration::from_secs(5);

#[cfg(test)]
thread_local! {
    /// How many run log paths this thread has made: what a unit test reads to see that a call
    /// made none.
    pub(crate) static LOG_PATHS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Where the host keeps what its runs leave on its computer, under the workspace's state.
#[derive(Debug, Clone)]
pub struct Dirs {
    root: PathBuf,
}

impl Dirs {
    /// The directories under `<state>/loamos`.
    pub fn in_state(state: &Path) -> Self {
        Self {
            root: state.join("loamos"),
        }
    }

    /// The run `id`'s log: every step's standard output and standard error, in order.
    pub fn log(&self, id: &str) -> PathBuf {
        #[cfg(test)]
        LOG_PATHS.with(|made| made.set(made.get() + 1));
        self.root.join("logs").join(format!("{id}.log"))
    }

    /// The run `id`'s output `name`.
    pub fn output(&self, id: &str, name: &str) -> PathBuf {
        self.root.join("outputs").join(id).join(name)
    }

    /// The run `id`'s bundle, while it is being copied into its machine.
    pub fn bundle(&self, id: &str) -> PathBuf {
        self.root.join("bundles").join(format!("{id}.bundle"))
    }

    /// The repositories' mirrors.
    pub fn mirrors(&self) -> PathBuf {
        self.root.join("mirrors")
    }
}

/// A run handed from `run-start` to the supervisor, with everything it needs from the call.
pub(crate) struct Job {
    pub(crate) run: RunRecord,
    pub(crate) machine: MachineRecord,
    pub(crate) config: Config,
    pub(crate) runtime: Arc<dyn Runtime>,
    pub(crate) source: Arc<dyn Source>,
    pub(crate) records: Arc<dyn Records>,
    pub(crate) dirs: Dirs,
    /// Whether the machine has run before, so its `work` volume and container are replaced.
    pub(crate) replace_work: bool,
    /// The container a replaced machine gets, as `machine-create` made it.
    pub(crate) spec: crate::runtime::ContainerSpec,
    /// The lock `machine-create` and `machine-destroy` hold, held while the machine's container
    /// and `work` volume are replaced, so a destroy never runs in the middle of a remake.
    pub(crate) lifecycle: Arc<Mutex<()>>,
}

/// A `run-settle` for the loop to call, and where its answer goes.
struct Settle {
    input: Value,
    reply: std::sync::mpsc::Sender<afd::CommandResult<Value>>,
}

#[derive(Default)]
struct Shared {
    cancelled: BTreeSet<String>,
    machines: BTreeMap<String, Arc<Mutex<()>>>,
    generation: u64,
    /// What each machine used at the supervisor's last measure of it.
    usage: BTreeMap<String, UsageRecord>,
    /// The step each run is in now, by run, and when it started: what `machine-inspect` shows
    /// of a run in progress, which its record does not hold until it ends.
    steps: BTreeMap<String, (String, Instant)>,
    /// Where each step of a run in progress starts in its log, and where it ends once it has, by
    /// run and label: what `run-log` reads of a step before the run's record holds it.
    logs: BTreeMap<String, BTreeMap<String, (u64, Option<u64>)>>,
    /// The runs whose `run-settle` did not take, oldest first, whose places in `logs` are kept
    /// for `run-log` until [`UNSETTLED_KEPT`] newer ones push them out.
    unsettled: VecDeque<String>,
    /// The runs this host's supervisor holds: handed over by `run-start` and not yet settled. A
    /// rebuild leaves them alone; any other run its records say is running, nothing here works.
    in_flight: BTreeSet<String>,
    /// The `run-settle`s that did not take, by run, oldest first, called again on each beat until
    /// they do. Each is a run this supervisor still holds, so there are at most as many as runs in
    /// flight, one a machine.
    retries: VecDeque<(String, Value)>,
    /// Why each run this supervisor let go of unsettled was let go, for the rebuild's `reason`.
    deferred: BTreeMap<String, &'static str>,
    /// Whether a rebuild from the records and the runtime is due.
    pending: bool,
    /// How many times one was asked for, so a rebuild clears only the requests it answered.
    requests: u64,
    /// Whether the supervisor has looked, at its start, for a rebuild to do.
    begun: bool,
    /// Whether the rebuild at the host's start is done, or had nothing to do.
    started: bool,
    /// How many rebuilds have been tried, whatever they answered.
    attempts: u64,
    /// The wait after the last refused rebuild, and when the next may be tried.
    rebuild_wait: Option<Duration>,
    rebuild_after: Option<Instant>,
    /// What the last rebuild was refused for, so a line is printed only when it changes.
    rebuild_error: Option<String>,
    /// When this host started over records an earlier host left with something in flight.
    restarted_at: Option<String>,
    /// The runs a `run-stop` stopped from outside without the runtime's confirmation: their
    /// settles say so (`unstopped`), so their machines are held for the rebuild's stop.
    unconfirmed: BTreeSet<String>,
    /// How many settles runs have handed to the loop.
    settles_begun: u64,
}

/// How many runs that could not be settled keep their steps' places in the log, so a host whose
/// settles keep failing does not grow without bound. An older one's steps read as empty.
pub(crate) const UNSETTLED_KEPT: usize = 16;

/// What `run-start`, `run-stop`, `run-wait` and `run-settle` share with the supervisor: the
/// queue of runs to work, the runs stopped from outside, and a signal each time a run ends.
pub struct Supervision {
    jobs: mpsc::UnboundedSender<Job>,
    shared: Mutex<Shared>,
    ended: Condvar,
    /// How often a running step's machine is measured.
    measure_every: Duration,
    /// Run once by the next [`Self::step_log`], after it has read the place it answers: what a
    /// unit test uses to move a run on between that read and the caller's next.
    #[cfg(test)]
    pub(crate) after_step_log: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// The host's network proxy, through which each step gets its network.
    proxy: Arc<Proxy>,
    /// How often the loop tends what is left to do.
    recover_every: Mutex<Duration>,
    /// The host's records and the journal's health, which the plugin hands over when the host is
    /// built ([`crate::install`]): what says, when the host starts, whether a rebuild is due.
    records: OnceLock<Arc<dyn Records>>,
    journal: OnceLock<umbel::JournalHealth>,
}

impl std::fmt::Debug for Supervision {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Supervision").finish_non_exhaustive()
    }
}

/// The supervisor's half: the runs `run-start` hands over, which [`Supervisor::run`] works.
pub struct Supervisor {
    jobs: mpsc::UnboundedReceiver<Job>,
    supervision: Arc<Supervision>,
}

impl std::fmt::Debug for Supervisor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Supervisor").finish_non_exhaustive()
    }
}

/// A supervision for the plugin ([`crate::LoamOs::with_supervision`]) and the supervisor that
/// works its runs through `proxy`, which the binary's `main` runs beside the server.
pub fn supervision(proxy: Arc<Proxy>) -> (Arc<Supervision>, Supervisor) {
    supervision_with(DEFAULT_MEASURE_EVERY, proxy)
}

/// [`supervision`] with the host's own proxy, measuring a running step's machine every `every`
/// instead of [`DEFAULT_MEASURE_EVERY`].
pub fn supervision_measuring_every(every: Duration) -> (Arc<Supervision>, Supervisor) {
    supervision_with(every, Arc::new(Proxy::default()))
}

/// [`supervision`], measuring a running step's machine every `every`, its steps' networks
/// through `proxy`.
pub fn supervision_with(every: Duration, proxy: Arc<Proxy>) -> (Arc<Supervision>, Supervisor) {
    let (jobs, receiver) = mpsc::unbounded_channel();
    let supervision = Arc::new(Supervision {
        jobs,
        shared: Mutex::new(Shared::default()),
        ended: Condvar::new(),
        measure_every: every,
        #[cfg(test)]
        after_step_log: Mutex::new(None),
        proxy,
        recover_every: Mutex::new(DEFAULT_RECOVER_EVERY),
        records: OnceLock::new(),
        journal: OnceLock::new(),
    });
    (
        Arc::clone(&supervision),
        Supervisor {
            jobs: receiver,
            supervision,
        },
    )
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Supervision {
    /// Hand `job` to the supervisor. `false` when no supervisor takes runs any more.
    pub(crate) fn submit(&self, job: Job) -> bool {
        let id = job.run.id.clone();
        locked(&self.shared).in_flight.insert(id.clone());
        let sent = self.jobs.send(job).is_ok();
        if !sent {
            locked(&self.shared).in_flight.remove(&id);
        }
        sent
    }

    /// Whether a supervisor still takes runs.
    pub(crate) fn is_open(&self) -> bool {
        !self.jobs.is_closed()
    }

    /// Mark the run `id` stopped from outside, so its supervisor runs nothing more of it.
    pub(crate) fn cancel(&self, id: &str) {
        locked(&self.shared).cancelled.insert(id.to_owned());
        self.ended();
    }

    fn is_cancelled(&self, id: &str) -> bool {
        locked(&self.shared).cancelled.contains(id)
    }

    /// Say that a run has ended, waking every `run-wait`.
    pub(crate) fn ended(&self) {
        locked(&self.shared).generation += 1;
        self.ended.notify_all();
    }

    /// How many runs have ended so far; read before a run's record, so an end between the read
    /// and [`Self::wait_for_an_end`] is not missed.
    pub(crate) fn generation(&self) -> u64 {
        locked(&self.shared).generation
    }

    /// Wait until a run ends after `seen` ([`Self::generation`]) or `until` passes, whichever is
    /// first.
    pub(crate) fn wait_for_an_end(&self, seen: u64, until: Instant) {
        let shared = locked(&self.shared);
        let Some(left) = until.checked_duration_since(Instant::now()) else {
            return;
        };
        // Woken early by any run's end; the caller reads its own run again.
        let _ = self
            .ended
            .wait_timeout_while(shared, left, |shared| shared.generation == seen);
    }

    /// What `machine` used at the supervisor's last measure of it, since the host started.
    pub(crate) fn usage(&self, machine: &str) -> Option<UsageRecord> {
        locked(&self.shared).usage.get(machine).copied()
    }

    /// The step the run `id` is in now, and how long it has run, while the supervisor runs it.
    pub(crate) fn step(&self, id: &str) -> Option<(String, Duration)> {
        locked(&self.shared)
            .steps
            .get(id)
            .map(|(label, started)| (label.clone(), started.elapsed()))
    }

    fn set_step(&self, id: &str, label: Option<&str>) {
        let mut shared = locked(&self.shared);
        match label {
            Some(label) => {
                shared
                    .steps
                    .insert(id.to_owned(), (label.to_owned(), Instant::now()));
            }
            None => {
                shared.steps.remove(id);
            }
        }
    }

    /// Where the step `label` of the run `id` starts in its log, and where it ends once it has,
    /// while the supervisor holds the run (until its `run-settle` has been answered).
    pub(crate) fn step_log(&self, id: &str, label: &str) -> Option<(u64, Option<u64>)> {
        let place = locked(&self.shared)
            .logs
            .get(id)
            .and_then(|steps| steps.get(label))
            .copied();
        #[cfg(test)]
        if let Some(after) = locked(&self.after_step_log).take() {
            after();
        }
        place
    }

    pub(crate) fn set_step_log(&self, id: &str, label: &str, start: u64, end: Option<u64>) {
        locked(&self.shared)
            .logs
            .entry(id.to_owned())
            .or_default()
            .insert(label.to_owned(), (start, end));
    }

    fn forget_logs(&self, id: &str) {
        locked(&self.shared).logs.remove(id);
    }

    /// Keep the run `id`'s places, whose settle did not take, among the newest
    /// [`UNSETTLED_KEPT`], forgetting the oldest beyond them.
    fn keep_unsettled(&self, id: &str) {
        let mut shared = locked(&self.shared);
        shared.unsettled.push_back(id.to_owned());
        while shared.unsettled.len() > UNSETTLED_KEPT {
            if let Some(old) = shared.unsettled.pop_front() {
                shared.logs.remove(&old);
            }
        }
    }

    fn set_usage(&self, machine: &str, usage: UsageRecord) {
        locked(&self.shared).usage.insert(machine.to_owned(), usage);
    }

    fn machine_lock(&self, machine: &str) -> Arc<Mutex<()>> {
        Arc::clone(
            locked(&self.shared)
                .machines
                .entry(machine.to_owned())
                .or_default(),
        )
    }
}

impl Supervisor {
    /// Work every run handed over, each on a thread of its own, and call `run-settle` for each
    /// as the `service` actor [`SUPERVISOR`] through `host`'s registry. It runs as long as the
    /// server beside it: the binary's `main` ends both together.
    pub async fn run(mut self, host: &umbel::Host) {
        let (settles, mut settling) = mpsc::unbounded_channel::<Settle>();
        // The rebuild at the host's start comes first, before any run is taken.
        self.start(host).await;
        let every = *locked(&self.supervision.recover_every);
        let mut beat = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
        beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = beat.tick() => self.tend(host).await,
                job = self.jobs.recv() => {
                    let Some(job) = job else { break };
                    let supervision = Arc::clone(&self.supervision);
                    let settles = settles.clone();
                    let id = job.run.id.clone();
                    let spawned = std::thread::Builder::new()
                        .name(format!("loam-os-run-{id}"))
                        .spawn(move || work(job, &supervision, &settles));
                    if let Err(error) = spawned {
                        // Accepted and never begun: the host's failure, settled at once.
                        let input = json!({
                            "id": id,
                            "state": RunState::Failed,
                            "fault": "host",
                            "reason": format!("the host could not start the run's supervisor thread: {error}"),
                        });
                        let result =
                            crate::call_as_service(host, SUPERVISOR, "run-settle", input.clone())
                                .await;
                        if result.success {
                            self.supervision.finish(&id);
                        } else if retryable(&result) {
                            self.supervision.retry_later(&id, input);
                        } else {
                            self.supervision
                                .defer(&id, crate::recover::LOST_TO_SETTLE);
                        }
                    }
                }
                settle = settling.recv() => {
                    let Some(settle) = settle else { continue };
                    let result =
                        crate::call_as_service(host, SUPERVISOR, "run-settle", settle.input).await;
                    let _ = settle.reply.send(result);
                }
            }
        }
    }
}

/// What the supervisor saw of a run, as `run-settle` takes it.
struct Observed {
    state: RunState,
    fault: Option<&'static str>,
    failed: Option<String>,
    limit: Option<&'static str>,
    usage: Option<UsageRecord>,
    reason: Option<String>,
    stop_unconfirmed: bool,
    tree: Option<String>,
    steps: Vec<Value>,
    outputs: Vec<OutputRecord>,
    log: PathBuf,
}

impl Observed {
    fn host_fault(&mut self, reason: String) {
        self.state = RunState::Failed;
        self.fault = Some("host");
        self.reason = Some(reason);
    }

    fn into_input(self, id: &str) -> Value {
        let mut input = json!({
            "id": id,
            "state": self.state,
            "steps": self.steps,
            "log": self.log.to_string_lossy(),
            "outputs": self.outputs.iter().map(|output| {
                let mut value = json!({ "name": output.name });
                if let Some(bytes) = output.bytes { value["bytes"] = json!(bytes); }
                if let Some(sha) = &output.sha256 { value["sha256"] = json!(sha); }
                if let Some(location) = &output.location { value["location"] = json!(location); }
                if let Some(omitted) = &output.omitted { value["omitted"] = json!(omitted); }
                value
            }).collect::<Vec<_>>(),
        });
        if let Some(fault) = self.fault {
            input["fault"] = json!(fault);
        }
        if let Some(failed) = self.failed {
            input["failed"] = json!(failed);
        }
        if let Some(limit) = self.limit {
            input["limit"] = json!(limit);
        }
        if let Some(usage) = self.usage {
            input["usage"] = json!(usage);
        }
        if let Some(reason) = self.reason {
            // Within `run-settle`'s bound, whatever an error said: a refusal for its length would
            // lose what the supervisor saw.
            input["reason"] = json!(bounded(&reason, REASON_MAX));
        }
        if self.stop_unconfirmed {
            input["stopUnconfirmed"] = json!(true);
        }
        if let Some(tree) = self.tree {
            input["tree"] = json!(tree);
        }
        input
    }
}

/// The longest `reason` `run-settle` takes (`schemas/run-settle.input.json`).
const REASON_MAX: usize = 2_000;

/// `text`, cut to at most `max` characters with an ellipsis when it was longer.
fn bounded(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut kept: String = text.chars().take(max.saturating_sub(1)).collect();
    kept.push('…');
    kept
}

/// Why a run that did not pass was not seen to end, if it was not: the runtime does not answer,
/// or the machine's container is no longer running (its engine restarted under the step, which
/// ended the step's `exec` whatever the step did). Read before the supervisor's own stop, which
/// starts the container again.
fn unseen(
    job: &Job,
    supervision: &Supervision,
    container: &str,
    observed: &Observed,
) -> Option<&'static str> {
    // A run over a limit was ended by the host itself, on what it measured: that end was seen.
    // A step the host timed out at its own deadline ended by the host's word too: that verdict
    // stands (no automatic run again on a timeout, the owner's decision), and what it left
    // running, if the stop was not confirmed, is the rebuild's to stop.
    if observed.state == RunState::Passed
        || observed.state == RunState::TimedOut
        || observed.limit.is_some()
        || stopped(job, supervision)
    {
        return None;
    }
    if job.runtime.version().is_err() {
        return Some(crate::recover::LOST_TO_RUNTIME);
    }
    match job.runtime.running(container) {
        Ok(false) => Some(crate::recover::LOST_TO_MACHINE),
        Ok(true) => None,
        // Removed while the runtime answers: the machine, not the runtime, went away.
        Err(error) if error.is_missing() => Some(crate::recover::LOST_TO_MACHINE),
        Err(_) => Some(crate::recover::LOST_TO_RUNTIME),
    }
}

fn length(path: &Path) -> u64 {
    std::fs::metadata(path).map_or(0, |meta| meta.len())
}

/// Whether the run has been stopped from outside: marked so, or its record already final (a
/// `run-stop`, or a forced `machine-destroy`).
fn stopped(job: &Job, supervision: &Supervision) -> bool {
    supervision.is_cancelled(&job.run.id)
        || job
            .records
            .run(&job.run.id)
            .ok()
            .flatten()
            .is_some_and(|run| run.state.is_final())
}

/// What a step's machine went over, as its measures found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Breach {
    /// The machine used more disk than its size gives it, this many bytes: the branch's fault.
    Disk(u64),
    /// The runtime's data disk ran out while the machine stayed within its own quota: the host's.
    HostDisk,
}

/// One measure of a machine: its disk and the runtime's, and its memory control group.
struct Sample {
    disk: Result<DiskUsage, RuntimeError>,
    memory: Result<Memory, RuntimeError>,
}

/// The measures of a run's machine, and what they have found.
struct Meter {
    runtime: Arc<dyn Runtime>,
    id: String,
    machine: MachineDisk,
    /// The machine's `diskGb`, in bytes, when its record or its size says.
    disk_limit: Option<u64>,
    every: Duration,
    usage: UsageRecord,
    /// Whether any measure of the machine's own disk answered, and the latest one's error when
    /// it did not (cleared by the next that answers).
    measured: bool,
    error: Option<String>,
    /// The control group's kills at the memory limit at the last measure that read them.
    oom_kills: Option<u64>,
}

pub(crate) fn bytes_of(gb: f64) -> u64 {
    // The configuration bounds sizes far below u64's range, and a negative one is refused there.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let bytes = (gb * 1e9).round().max(0.0) as u64;
    bytes
}

impl Meter {
    fn new(job: &Job, container: &str, every: Duration) -> Self {
        let disk_gb = job.machine.limits.map(|limits| limits.disk_gb).or_else(|| {
            job.machine
                .size
                .as_ref()
                .and_then(|size| job.config.sizes.get(size))
                .map(|size| size.disk_gb)
        });
        Self {
            runtime: Arc::clone(&job.runtime),
            id: job.machine.id.clone(),
            machine: MachineDisk {
                container: container.to_owned(),
                // Its own `work` and `build`, not the repository's shared cache, which every
                // machine of the repository writes and a destroy keeps: counting it would put one
                // branch's fault on what others wrote (the cache's growth falls to the host's
                // disk reserve instead).
                volumes: job
                    .machine
                    .volumes
                    .iter()
                    .filter(|(mount, _)| mount.as_str() != crate::runtime::SHARED_MOUNT)
                    .map(|(_, volume)| volume.clone())
                    .collect(),
                probe: job.config.machine.mounts.work.clone(),
            },
            disk_limit: disk_gb.map(bytes_of),
            every,
            usage: UsageRecord::default(),
            measured: false,
            error: None,
            oom_kills: None,
        }
    }

    fn sample(runtime: &dyn Runtime, machine: &MachineDisk) -> Sample {
        Sample {
            disk: runtime.disk_usage(Some(machine)),
            memory: runtime.memory(&machine.container),
        }
    }

    /// Measure now, on this thread.
    fn sample_now(&self) -> Sample {
        Self::sample(self.runtime.as_ref(), &self.machine)
    }

    /// Measure on a thread of its own, so a slow measure never delays a stop.
    fn sample_later(&self) -> std::sync::mpsc::Receiver<Sample> {
        let (sender, receiver) = std::sync::mpsc::channel();
        let runtime = Arc::clone(&self.runtime);
        let machine = self.machine.clone();
        std::thread::spawn(move || {
            let _ = sender.send(Self::sample(runtime.as_ref(), &machine));
        });
        receiver
    }

    /// Take `sample` in: what the machine used, and the breach it shows, if any. The machine's
    /// own quota is judged first, so a machine past it is the branch's even on a full disk.
    fn take(&mut self, sample: &Sample, supervision: &Supervision) -> Option<Breach> {
        let mut breach = None;
        match &sample.disk {
            Ok(disk) => {
                match &disk.machine_error {
                    Some(error) => self.error = Some(error.clone()),
                    None => {
                        self.measured = true;
                        self.error = None;
                    }
                }
                self.usage = self.usage.then(UsageRecord {
                    disk_bytes: disk.machine_bytes,
                    peak_memory_bytes: None,
                });
                if let (Some(limit), Some(bytes)) = (self.disk_limit, disk.machine_bytes)
                    && bytes > limit
                {
                    breach = Some(Breach::Disk(bytes));
                } else if disk
                    .available_bytes
                    .is_some_and(|available| available < HOST_DISK_RESERVE_BYTES)
                {
                    breach = Some(Breach::HostDisk);
                }
            }
            Err(error) => self.error = Some(error.message.clone()),
        }
        if let Ok(memory) = &sample.memory {
            self.oom_kills = Some(memory.oom_kills);
            self.usage = self.usage.then(UsageRecord {
                disk_bytes: None,
                peak_memory_bytes: memory.peak_bytes,
            });
        }
        supervision.set_usage(&self.id, self.usage);
        breach
    }
}

/// How a watched step ended, and the first breach of its machine's limits its measures found.
type Watched = (
    Result<crate::runtime::StepExit, RuntimeError>,
    Option<Breach>,
);

/// Run one step and watch it: a stop from outside is carried out again once the step has started
/// (so a step that began just after a `run-stop` is stopped too), a step still running past its
/// timeout and a grace is stopped by the supervisor itself, and the machine is measured every
/// `meter.every`, one of these measures in flight at a time, and stopped at the first breach of
/// its limits. A measure that has answered when the step ends is taken in too.
fn watched(
    job: &Job,
    supervision: &Supervision,
    meter: &mut Meter,
    spec: StepSpec,
    log: &Path,
) -> Watched {
    let container = meter.machine.container.clone();
    let (sender, receiver) = std::sync::mpsc::channel();
    let runtime = Arc::clone(&job.runtime);
    let into = container.clone();
    let log_path = log.to_path_buf();
    let timeout = spec.timeout;
    let started = Instant::now();
    std::thread::spawn(move || {
        let _ = sender.send(runtime.run_step(&into, &spec, &log_path));
    });
    let mut restopped = false;
    let mut overdue = false;
    let mut breach = None;
    let mut in_flight: Option<std::sync::mpsc::Receiver<Sample>> = None;
    let mut next_measure = Instant::now();
    loop {
        match receiver.recv_timeout(WATCH) {
            Ok(result) => {
                let result = result.map(|mut exit| {
                    exit.timed_out |= overdue;
                    exit
                });
                if let Some(measuring) = &in_flight
                    && let Ok(sample) = measuring.try_recv()
                {
                    let found = meter.take(&sample, supervision);
                    breach = breach.or(found);
                }
                return (result, breach);
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return (
                    Err(RuntimeError::new(
                        "the step's runner ended without an answer",
                    )),
                    breach,
                );
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if !restopped && stopped(job, supervision) {
                    restopped = true;
                    let _ = job.runtime.stop_steps(&container);
                }
                if !overdue && started.elapsed() > timeout + TIMEOUT_GRACE {
                    overdue = true;
                    let _ = job.runtime.stop_steps(&container);
                }
                if let Some(measuring) = &in_flight {
                    match measuring.try_recv() {
                        Ok(sample) => {
                            in_flight = None;
                            let found = meter.take(&sample, supervision);
                            if breach.is_none() && found.is_some() {
                                breach = found;
                                // Stopped from outside, as at a timeout: the run ends over its
                                // limit.
                                let _ = job.runtime.stop_steps(&container);
                            }
                        }
                        Err(std::sync::mpsc::TryRecvError::Empty) => {}
                        Err(std::sync::mpsc::TryRecvError::Disconnected) => in_flight = None,
                    }
                }
                if in_flight.is_none() && breach.is_none() && Instant::now() >= next_measure {
                    in_flight = Some(meter.sample_later());
                    next_measure = Instant::now() + meter.every;
                }
            }
        }
    }
}

/// Replace the machine's `work` volume and its container: a later run starts from neither what
/// the last run's code left in its checkout's git directory nor what it left in the container's
/// own layer (its home directory's git settings among them). `build` and the shared cache stay.
fn replace_work(job: &Job, container: &str) -> Result<(), String> {
    let runtime = &job.runtime;
    let _held = locked(&job.lifecycle);
    // A machine destroyed while this run waited for the one before it is not made again.
    let active = job
        .records
        .machine(&job.machine.id)
        .map_err(|error| format!("its record cannot be read: {error}"))?
        .is_some_and(|machine| machine.state.is_active());
    if !active {
        return Err("the machine was destroyed before the run began".to_owned());
    }
    let work = job
        .machine
        .volumes
        .get("work")
        .ok_or_else(|| "the machine's record names no work volume".to_owned())?;
    runtime
        .remove_container(container)
        .map_err(|error| format!("its container was not removed: {error}"))?;
    runtime
        .remove_volume(work)
        .map_err(|error| format!("its work volume was not removed: {error}"))?;
    runtime
        .create_volume(work, &job.machine.id, job.machine.dispatch_id.as_deref())
        .map_err(|error| format!("its work volume was not made again: {error}"))?;
    runtime
        .create_container(&job.spec)
        .map_err(|error| format!("its container was not made again: {error}"))
}

/// Check the run out in its machine: a fresh `work` when the machine has run before, the mirror's
/// fetch and bundle, the bundle copied in, and the checkout commands. No step has started.
fn check_out(
    job: &Job,
    supervision: &Supervision,
    container: &str,
    observed: &mut Observed,
) -> Result<(), String> {
    if job.replace_work {
        replace_work(job, container)
            .map_err(|error| format!("the machine's work volume was not replaced: {error}"))?;
    }
    let base = job
        .run
        .base
        .clone()
        .ok_or_else(|| "the run has no base".to_owned())?;
    let repository = job.config.repositories.get(&job.machine.repository);
    let branch = repository.map_or("main", |repository| repository.base.as_str());
    let bundle = job.dirs.bundle(&job.run.id);
    if let Some(dir) = bundle.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|error| format!("cannot make {}: {error}", dir.display()))?;
    }
    let prepared = job
        .source
        .prepare(
            &job.machine.repository,
            &job.run.head,
            &base,
            branch,
            &bundle,
        )
        .map_err(|error| format!("the host's mirror did not fetch the run's commits: {error}"))?;
    observed.tree = Some(prepared.tree);
    let copied = job.runtime.copy_in(container, &bundle, BUNDLE_IN_MACHINE);
    let _ = std::fs::remove_file(&bundle);
    copied
        .map_err(|error| format!("the run's commits were not copied into the machine: {error}"))?;
    let work = job.config.machine.mounts.work.clone();
    let env = BTreeMap::from([
        ("GIT_CONFIG_GLOBAL".to_owned(), "/dev/null".to_owned()),
        ("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned()),
        // Only the image's system directories: `git` is the image's, whatever is on the user's.
        (
            "PATH".to_owned(),
            crate::runtime::HOST_PATH
                .trim_start_matches("PATH=")
                .to_owned(),
        ),
    ]);
    for args in checkout_commands(&work, BUNDLE_IN_MACHINE, &job.run.head, &base, branch) {
        if stopped(job, supervision) {
            return Ok(());
        }
        let spec = StepSpec {
            label: CHECKOUT_LABEL.to_owned(),
            args: args.clone(),
            env: env.clone(),
            workdir: None,
            timeout: CHECKOUT_TIMEOUT,
        };
        let exit = job
            .runtime
            .run_step(container, &spec, &observed.log)
            .map_err(|error| format!("the checkout did not run: {error}"))?;
        if exit.stop_error.is_some() {
            observed.stop_unconfirmed = true;
        }
        if exit.code != Some(0) {
            return Err(format!(
                "the checkout's `{}` exited with {}",
                args.get(3).map_or("git", String::as_str),
                exit.code
                    .map_or_else(|| "no code".to_owned(), |code| code.to_string())
            ));
        }
    }
    Ok(())
}

/// Copy each output the run named, after stopping whatever its steps left running, so nothing
/// moves a path between the check and the copy.
fn collect(job: &Job, container: &str, observed: &mut Observed, quiet: bool) {
    let mut outputs = job.run.outputs.clone();
    for output in &mut outputs {
        if !quiet {
            output.omitted = Some("not-collected".to_owned());
            continue;
        }
        let target = job.dirs.output(&job.run.id, &output.name);
        if let Some(dir) = target.parent()
            && std::fs::create_dir_all(dir).is_err()
        {
            output.omitted = Some("not-collected".to_owned());
            continue;
        }
        let root = &job.config.machine.mounts.work;
        match job.runtime.copy_out(
            container,
            root,
            &output.path,
            &target,
            job.config.outputs.max_bytes,
        ) {
            Ok(Copied::File { bytes, sha256 }) => {
                output.bytes = Some(bytes);
                output.sha256 = Some(sha256);
                output.location = Some(target.to_string_lossy().into_owned());
            }
            Ok(Copied::Omitted { reason, bytes }) => {
                output.bytes = bytes;
                output.omitted = Some(reason.as_str().to_owned());
            }
            Err(_) => output.omitted = Some("not-collected".to_owned()),
        }
    }
    observed.outputs = outputs;
}

/// Work one run to its end and settle it.
fn work(job: Job, supervision: &Supervision, settles: &mpsc::UnboundedSender<Settle>) {
    let lock = supervision.machine_lock(&job.machine.id);
    let _held = locked(&lock);
    // Stopped, or its machine destroyed, while it waited for the run before it: nothing of it
    // runs.
    if stopped(&job, supervision) {
        let observed = Observed {
            state: RunState::Cancelled,
            fault: None,
            failed: None,
            limit: None,
            usage: None,
            reason: None,
            stop_unconfirmed: false,
            tree: None,
            steps: job.run.steps.iter().map(|_| json!({})).collect(),
            outputs: job.run.outputs.clone(),
            log: job.dirs.log(&job.run.id),
        };
        let input = observed.into_input(&job.run.id);
        supervision.note_settle();
        match settle(&job.run.id, &input, settles) {
            Settled::Took => supervision.finish(&job.run.id),
            Settled::Refused => supervision.defer(&job.run.id, crate::recover::LOST_TO_SETTLE),
            Settled::Failed => supervision.retry_later(&job.run.id, input),
        }
        return;
    }
    let container = job
        .machine
        .container
        .clone()
        .unwrap_or_else(|| crate::runtime::container_name(&job.machine.id));
    let log = job.dirs.log(&job.run.id);
    let mut observed = Observed {
        state: RunState::Passed,
        fault: None,
        failed: None,
        limit: None,
        usage: None,
        reason: None,
        stop_unconfirmed: false,
        tree: None,
        steps: job.run.steps.iter().map(|_| json!({})).collect(),
        outputs: job.run.outputs.clone(),
        log: log.clone(),
    };
    // Whether the stop of what the steps left running was not confirmed.
    let mut unstopped = false;
    // Whether the supervisor's cancellation retry explicitly confirmed termination on the runtime.
    let mut stop_confirmed = false;
    let opened = log
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| {
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log)
                .map(drop)
        });
    if let Err(error) = opened {
        observed.host_fault(format!(
            "the run's log {} could not be made: {error}",
            log.display()
        ));
    } else if let Err(reason) = check_out(&job, supervision, &container, &mut observed) {
        observed.host_fault(reason);
    } else {
        run_steps(&job, supervision, &container, &mut observed);
        if let Some(reason) = unseen(&job, supervision, &container, &observed) {
            let_go(&job, supervision, reason);
            return;
        }
        if !stopped(&job, supervision) {
            // Whatever the steps left running is stopped before the run ends, so nothing of the
            // branch runs on in a machine that says it is ready.
            let quiet = job.runtime.stop_steps(&container);
            unstopped = quiet.is_err();
            if let Err(error) = &quiet {
                observed.stop_unconfirmed = true;
                if observed.reason.is_none() {
                    observed.reason = Some(format!(
                        "what its steps left running may not have stopped: {error}"
                    ));
                }
            }
            if !job.run.outputs.is_empty() {
                collect(&job, &container, &mut observed, quiet.is_ok());
            }
        }
    }
    // An end seen only while the runtime could not be reached is not the run's: a step's `exec`
    // ends when its engine goes away, whatever the step did. The run stays running in its record
    // until the runtime answers again, and the rebuild then settles it from what the runtime
    // kept, or as lost.
    if let Some(reason) = unseen(&job, supervision, &container, &observed) {
        let_go(&job, supervision, reason);
        return;
    }
    if stopped(&job, supervision) {
        // Common path for every cancelled run (including checkout errors/timeouts): if `run-stop`
        // signalled cancellation in memory without persisting the final record, confirm
        // termination here or settle with `stop_unconfirmed = true` (#3240).
        let persisted_final = job
            .records
            .run(&job.run.id)
            .ok()
            .flatten()
            .is_some_and(|run| run.state.is_final());
        if !persisted_final {
            let retry_err = job.runtime.stop_steps(&container).is_err();
            observed.stop_unconfirmed = retry_err;
            unstopped = retry_err;
            stop_confirmed = !retry_err;
        }
        observed.state = RunState::Cancelled;
        observed.failed = None;
        // A cancelled run went over no limit and had no fault, whatever its measures or a step's
        // failure said before the stop, so a reason given for either goes with them.
        let limit = observed.limit.take();
        if observed.fault.take().is_some() || limit.is_some() {
            observed.reason = None;
        }
    }
    // Once settled, the record holds each step's place in the log; a run that could not be
    // settled keeps the supervisor's, so `run-log` still reads its steps, and its settle is
    // called again on each of the loop's beats until it takes.
    let mut input = observed.into_input(&job.run.id);
    if unstopped {
        input["unstopped"] = json!(true);
    } else if stop_confirmed {
        input["stopUnconfirmed"] = json!(false);
    }
    supervision.note_settle();
    match settle(&job.run.id, &input, settles) {
        Settled::Took => {
            supervision.forget_logs(&job.run.id);
            supervision.finish(&job.run.id);
        }
        Settled::Refused => {
            supervision.keep_unsettled(&job.run.id);
            supervision.defer(&job.run.id, crate::recover::LOST_TO_SETTLE);
        }
        Settled::Failed => {
            supervision.keep_unsettled(&job.run.id);
            supervision.retry_later(&job.run.id, input);
        }
    }
}

/// Leave the run to the rebuild, unsettled and still running in its record, for `reason`.
fn let_go(job: &Job, supervision: &Supervision, reason: &'static str) {
    supervision.set_step(&job.run.id, None);
    supervision.keep_unsettled(&job.run.id);
    supervision.defer(&job.run.id, reason);
}

fn run_steps(job: &Job, supervision: &Supervision, container: &str, observed: &mut Observed) {
    let mut meter = Meter::new(job, container, supervision.measure_every);
    run_metered(job, supervision, &mut meter, observed);
    supervision.set_step(&job.run.id, None);
    if meter.usage != UsageRecord::default() {
        observed.usage = Some(meter.usage);
    }
    if observed.reason.is_none()
        && let Some(error) = &meter.error
    {
        observed.reason = Some(if meter.measured {
            format!(
                "the host's last measure of the machine's disk failed, so its diskGb may not have been enforced after the measure before it: {error}"
            )
        } else {
            format!(
                "the host could not measure the machine's disk, so its diskGb was not enforced: {error}"
            )
        });
    }
}

/// The breach a step ends with, from the first one its measures found while it ran (`polled`)
/// and the one its end's measure found: the machine's own quota first, whichever measure found
/// it; then a full data disk found while it ran; then one found at its end, only for a step that
/// failed.
fn judge(polled: Option<Breach>, found: Option<Breach>, failed: bool) -> Option<Breach> {
    match (polled, found) {
        (Some(Breach::Disk(bytes)), _) | (_, Some(Breach::Disk(bytes))) => {
            Some(Breach::Disk(bytes))
        }
        (Some(Breach::HostDisk), _) => Some(Breach::HostDisk),
        (None, Some(Breach::HostDisk)) if failed => Some(Breach::HostDisk),
        (None, _) => None,
    }
}

/// Whether the kernel killed a process at the memory limit during a step: its control group's
/// count after the step is past the count before it. With either unknown, no kill is claimed.
fn killed_at_limit(before: Option<u64>, after: Option<&Memory>) -> bool {
    match (before, after) {
        (Some(before), Some(after)) => after.oom_kills > before,
        _ => false,
    }
}

/// Bytes as GB, to two places.
fn gb_text(bytes: u64) -> String {
    #[allow(clippy::cast_precision_loss)]
    let gb = bytes as f64 / 1e9;
    format!("{}", (gb * 100.0).round() / 100.0)
}

/// Settle `observed` as over its disk limit at `label`, whose fault `breach` says.
fn over_disk(observed: &mut Observed, meter: &Meter, label: &str, breach: Breach) {
    observed.state = RunState::OverLimit;
    observed.limit = Some("disk");
    observed.failed = Some(label.to_owned());
    match breach {
        Breach::Disk(bytes) => {
            observed.fault = Some("branch");
            // Its `build` keeps what it wrote, so its next run starts over the limit too.
            observed.reason = Some(format!(
                "the machine used {} GB of disk, more than its size's {} GB; destroy it with machine-destroy to start again from empty volumes",
                gb_text(bytes),
                meter.disk_limit.map_or_else(|| "?".to_owned(), gb_text),
            ));
        }
        Breach::HostDisk => {
            observed.fault = Some("host");
            // The lane's rule matches this reason (the proposal's How the lane uses it).
            observed.reason = Some("host-disk-full".to_owned());
        }
    }
}

fn run_metered(job: &Job, supervision: &Supervision, meter: &mut Meter, observed: &mut Observed) {
    let container = meter.machine.container.clone();
    let workdir = job.config.machine.mounts.work.clone();
    for (index, step) in job.run.steps.iter().enumerate() {
        if stopped(job, supervision) {
            return;
        }
        // Nothing a step left running goes on into the next: a process started under one step's
        // policy would otherwise reach out under the next one's, counted as its. Stopping from
        // outside restarts the container, which ends every process in it; volumes stay.
        if index > 0
            && let Err(error) = job.runtime.stop_steps(&container)
        {
            observed.failed = Some(step.label.clone());
            observed.host_fault(format!(
                "what the step before `{}` left running could not be stopped, so it did not run: {error}",
                step.label
            ));
            return;
        }
        let timeout = step
            .timeout_seconds
            .unwrap_or(job.config.steps.max_timeout_seconds);
        // The step's network: its policy's hosts through the host's proxy, and no other way out.
        // `run-start` accepted the policy from this configuration, so it is there.
        let hosts = job
            .config
            .policies
            .get(&step.network)
            .map(|policy| policy.hosts.clone())
            .unwrap_or_default();
        let tunnel = match supervision
            .proxy
            .open(job.runtime.as_ref(), &container, &hosts)
        {
            Ok(tunnel) => tunnel,
            Err(error) => {
                observed.failed = Some(step.label.clone());
                observed.host_fault(format!(
                    "step `{}` was given no network through the host's proxy: {error}",
                    step.label
                ));
                return;
            }
        };
        let added = crate::network::host_env(tunnel.port(), hosts.is_empty());
        let mut env = step.env.clone().unwrap_or_default();
        // The host's variables win: a caller cannot point a step elsewhere, or put it online.
        env.extend(added.clone());
        observed.steps[index]["hostEnv"] = json!(added);
        let spec = StepSpec {
            label: step.label.clone(),
            args: step.args.clone(),
            env,
            workdir: Some(workdir.clone()),
            timeout: Duration::from_secs(timeout),
        };
        // The kernel's count of kills at the memory limit before the step, so a kill is the step's:
        // read now, or else as the last measure read it. With neither, no kill is claimed.
        let before = job
            .runtime
            .memory(&container)
            .ok()
            .map(|memory| memory.oom_kills)
            .or(meter.oom_kills);
        let start = length(&observed.log);
        supervision.set_step(&job.run.id, Some(&step.label));
        supervision.set_step_log(&job.run.id, &step.label, start, None);
        let (exit, polled) = watched(job, supervision, meter, spec, &observed.log);
        // Whether the step lost its network, as things stood when its end was seen: a relay that
        // ends after it is not the step's (#3285). Asked only for a step that failed, so a passing
        // step that hit queue backpressure never pays an extra process listing (#3374).
        let lost = if matches!(&exit, Ok(exit) if !exit.timed_out && exit.code != Some(0)) {
            tunnel.lost_at_step_end(Some((job.runtime.as_ref(), &container)))
        } else {
            None
        };
        // The step has ended: until the next one starts (after the container's restart and its
        // relay's start, which can take a while), a look finds the run in no step.
        supervision.set_step(&job.run.id, None);
        let closed = tunnel.close();
        let connections = closed.connections;
        let end = length(&observed.log);
        supervision.set_step_log(&job.run.id, &step.label, start, Some(end));
        let seen = &mut observed.steps[index];
        seen["connections"] = json!(connections);
        seen["logStart"] = json!(start);
        seen["logEnd"] = json!(end);
        let exit = match exit {
            Err(error) => {
                observed.failed = Some(step.label.clone());
                observed.host_fault(format!("step `{}` could not be run: {error}", step.label));
                return;
            }
            Ok(exit) => exit,
        };
        seen["durationMs"] = json!(u64::try_from(exit.duration.as_millis()).unwrap_or(u64::MAX));
        if let Some(code) = exit.code {
            seen["code"] = json!(code);
        }
        if exit.timed_out {
            seen["timedOut"] = json!(true);
        }
        // Measured once more at the step's end, so a step that wrote past the quota between two
        // measures is still found. A full data disk at the end counts only for a step that failed.
        // An exit of 0 is the step's pass only when it printed the pass line it names (#3475): read
        // before the disk's judgement, so a full disk at its end that cut its output is the host's.
        let read = match (&step.pass_line, exit.timed_out, exit.code) {
            (Some(line), false, Some(0)) => Some(printed(&observed.log, start, end, line)),
            _ => None,
        };
        // Not seen, or not readable: either way the step is not taken for a pass.
        let unprinted = read.as_ref().is_some_and(|seen| !matches!(seen, Ok(true)));
        let after = meter.sample_now();
        let found = meter.take(&after, supervision);
        let failed = exit.timed_out || exit.code != Some(0) || unprinted;
        if let Some(breach) = judge(polled, found, failed) {
            over_disk(observed, meter, &step.label, breach);
            return;
        }
        if let Some(Err(error)) = read {
            observed.failed = Some(step.label.clone());
            observed.host_fault(format!(
                "step `{}`'s log could not be read for its pass line: {error}",
                step.label
            ));
            return;
        }
        if exit.timed_out {
            observed.state = RunState::TimedOut;
            observed.fault = Some("branch");
            observed.failed = Some(step.label.clone());
            if let Some(error) = exit.stop_error {
                observed.reason = Some(format!("its processes may not have stopped: {error}"));
            }
            return;
        }
        if exit.code != Some(0) {
            observed.failed = Some(step.label.clone());
            // A step that failed after the kernel killed one of its processes at the machine's
            // memory limit went over that limit.
            let killed = killed_at_limit(before, after.memory.as_ref().ok());
            if killed {
                observed.state = RunState::OverLimit;
                observed.limit = Some("memory");
                observed.fault = Some("branch");
                observed.reason = Some(match job.machine.limits {
                    Some(limits) => format!(
                        "the kernel killed a process at the machine's memory limit of {} GB",
                        limits.memory_gb
                    ),
                    None => "the kernel killed a process at the machine's memory limit".to_owned(),
                });
                return;
            }
            observed.state = RunState::Failed;
            // The runtime's own command exits non-zero too when the container or the runtime
            // went away: that is the host's trouble, not the branch's.
            match job.runtime.usage(&container) {
                // The relay the host gave the step ended under it: the host's trouble. A stop
                // from outside ends the relay too, and that run is cancelled, not failed.
                Ok(_) if lost.is_some() && !stopped(job, supervision) => {
                    observed.fault = Some("host");
                    observed.reason = Some(format!(
                        "step `{}` lost its network through the host's proxy while it ran: {}",
                        step.label,
                        lost.unwrap_or_default()
                    ));
                }
                Ok(_) if !connections.unreachable.is_empty() => {
                    network_fault(observed, &step.label, &connections);
                }
                Ok(_) => observed.fault = Some("branch"),
                Err(error) => {
                    observed.fault = Some("host");
                    observed.reason = Some(format!(
                        "the machine could not be reached after step `{}` ended: {error}",
                        step.label
                    ));
                }
            }
            return;
        }
        // An exit of 0 without the pass line it names did not pass (#3475). Whether the machine
        // is still there decides whose fault that is, as for a non-zero exit.
        if unprinted {
            pass_line::settle(observed, step, job.runtime.usage(&container).err());
            return;
        }
    }
}

/// Settle a failed step as the network's fault: a host its policy allows could not be reached
/// while it ran. A step can fail to reach a host on purpose, so this is a hint the lane takes once
/// for each attempt, not a verdict (the proposal's How the lane uses it).
fn network_fault(observed: &mut Observed, label: &str, connections: &Connections) {
    observed.fault = Some("network");
    // A few names, well under `run-settle`'s 2,000 characters: the step's `connections` lists
    // the rest.
    let mut named: Vec<String> = connections
        .unreachable
        .iter()
        .take(NAMED_UNREACHABLE)
        .map(|reach| format!("{}:{}", reach.host, reach.port))
        .collect();
    let more = connections
        .unreachable
        .len()
        .saturating_sub(NAMED_UNREACHABLE);
    if more > 0 {
        named.push(format!("{more} more"));
    }
    observed.reason = Some(format!(
        "step `{label}` failed while the host could not reach {}, which its policy allows",
        named.join(", ")
    ));
}

/// How a run's `run-settle` came out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Settled {
    /// It took: the record holds what the supervisor saw.
    Took,
    /// It was refused for a reason a repeat does not change.
    Refused,
    /// It did not take for a reason a repeat may change (a record that could not be written), or
    /// the loop did not answer: the loop calls it again later.
    Failed,
}

/// Hand the run's end to the loop's `run-settle`, trying again when it does not take.
fn settle(id: &str, input: &Value, settles: &mpsc::UnboundedSender<Settle>) -> Settled {
    for attempt in 0..SETTLE_TRIES {
        let (reply, answer) = std::sync::mpsc::channel();
        if settles
            .send(Settle {
                input: input.clone(),
                reply,
            })
            .is_err()
        {
            return Settled::Failed;
        }
        match answer.recv() {
            Ok(result) if result.success => return Settled::Took,
            Ok(result) => {
                if !retryable(&result) {
                    eprintln!(
                        "loam-os: run-settle for `{id}` was refused: {:?}",
                        result.error.map(|error| error.message)
                    );
                    return Settled::Refused;
                }
            }
            Err(_) => return Settled::Failed,
        }
        if attempt + 1 < SETTLE_TRIES {
            std::thread::sleep(SETTLE_BACKOFF);
        }
    }
    eprintln!(
        "loam-os: run-settle for `{id}` did not take after {SETTLE_TRIES} tries; the supervisor calls it again on each beat"
    );
    Settled::Failed
}

#[cfg(test)]
mod tests;
