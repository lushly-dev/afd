//! The supervisor: the work of a run that outlives the call that started it (the proposal's
//! [The host]). It is long-lived work the binary's `main` runs beside the server
//! ([`Supervisor::run`]), not a plugin handler: `run-start` records the run and hands it here,
//! and the supervisor checks it out, starts each step, enforces its timeout, records its exit
//! code and duration, copies its outputs and calls `run-settle` as the host's own `service`
//! actor through `registry.execute`, so the settling call has a dispatch id of its own and is in
//! the journal and the event log beside its callers' (Umbel D221, the proposal's job 11).
//!
//! Each run is worked on a thread of its own, one run at a time in a machine. The runtime's calls
//! block, so no run holds the async runtime; the thread hands each `run-settle` to the loop,
//! which holds the host.
//!
//! [The host]: ../../docs/features/active/loam-os/loam-os.proposal.md#the-host

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::config::Config;
use crate::records::{MachineRecord, OutputRecord, Records, RunRecord, RunState};
use crate::runtime::{CHECKOUT_LABEL, Copied, Runtime, StepSpec};
use crate::source::{Source, checkout_commands};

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

/// How often a `run-settle` that failed is tried again, and how long apart.
const SETTLE_TRIES: u32 = 5;
const SETTLE_BACKOFF: Duration = Duration::from_secs(2);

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
}

/// What `run-start`, `run-stop`, `run-wait` and `run-settle` share with the supervisor: the
/// queue of runs to work, the runs stopped from outside, and a signal each time a run ends.
pub struct Supervision {
    jobs: mpsc::UnboundedSender<Job>,
    shared: Mutex<Shared>,
    ended: Condvar,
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
/// works its runs, which the binary's `main` runs beside the server.
pub fn supervision() -> (Arc<Supervision>, Supervisor) {
    let (jobs, receiver) = mpsc::unbounded_channel();
    let supervision = Arc::new(Supervision {
        jobs,
        shared: Mutex::new(Shared::default()),
        ended: Condvar::new(),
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
        self.jobs.send(job).is_ok()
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
        loop {
            tokio::select! {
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
                        let _ = crate::call_as_service(host, SUPERVISOR, "run-settle", input).await;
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
    reason: Option<String>,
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
        if let Some(reason) = self.reason {
            input["reason"] = json!(reason);
        }
        if let Some(tree) = self.tree {
            input["tree"] = json!(tree);
        }
        input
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

/// Run one step and watch it: a stop from outside is carried out again once the step has started
/// (so a step that began just after a `run-stop` is stopped too), and a step still running past
/// its timeout and a grace is stopped by the supervisor itself.
fn watched(
    job: &Job,
    supervision: &Supervision,
    container: &str,
    spec: StepSpec,
    log: &Path,
) -> Result<crate::runtime::StepExit, crate::runtime::RuntimeError> {
    let (sender, receiver) = std::sync::mpsc::channel();
    let runtime = Arc::clone(&job.runtime);
    let into = container.to_owned();
    let log_path = log.to_path_buf();
    let timeout = spec.timeout;
    let started = Instant::now();
    std::thread::spawn(move || {
        let _ = sender.send(runtime.run_step(&into, &spec, &log_path));
    });
    let mut restopped = false;
    let mut overdue = false;
    loop {
        match receiver.recv_timeout(WATCH) {
            Ok(result) => {
                return result.map(|mut exit| {
                    exit.timed_out |= overdue;
                    exit
                });
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(crate::runtime::RuntimeError::new(
                    "the step's runner ended without an answer",
                ));
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if !restopped && stopped(job, supervision) {
                    restopped = true;
                    let _ = job.runtime.stop_steps(container);
                }
                if !overdue && started.elapsed() > timeout + TIMEOUT_GRACE {
                    overdue = true;
                    let _ = job.runtime.stop_steps(container);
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
        .create_volume(work, &job.machine.id)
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
            reason: None,
            tree: None,
            steps: job.run.steps.iter().map(|_| json!({})).collect(),
            outputs: job.run.outputs.clone(),
            log: job.dirs.log(&job.run.id),
        };
        settle(&job.run.id, observed, settles);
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
        reason: None,
        tree: None,
        steps: job.run.steps.iter().map(|_| json!({})).collect(),
        outputs: job.run.outputs.clone(),
        log: log.clone(),
    };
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
        if !stopped(&job, supervision) {
            // Whatever the steps left running is stopped before the run ends, so nothing of the
            // branch runs on in a machine that says it is ready.
            let quiet = job.runtime.stop_steps(&container);
            if let Err(error) = &quiet
                && observed.reason.is_none()
            {
                observed.reason = Some(format!(
                    "what its steps left running may not have stopped: {error}"
                ));
            }
            if !job.run.outputs.is_empty() {
                collect(&job, &container, &mut observed, quiet.is_ok());
            }
        }
    }
    if stopped(&job, supervision) {
        observed.state = RunState::Cancelled;
        observed.fault = None;
    }
    settle(&job.run.id, observed, settles);
}

fn run_steps(job: &Job, supervision: &Supervision, container: &str, observed: &mut Observed) {
    let workdir = job.config.machine.mounts.work.clone();
    for (index, step) in job.run.steps.iter().enumerate() {
        if stopped(job, supervision) {
            return;
        }
        let timeout = step
            .timeout_seconds
            .unwrap_or(job.config.steps.max_timeout_seconds);
        let spec = StepSpec {
            label: step.label.clone(),
            args: step.args.clone(),
            env: step.env.clone().unwrap_or_default(),
            workdir: Some(workdir.clone()),
            timeout: Duration::from_secs(timeout),
        };
        let start = length(&observed.log);
        let exit = watched(job, supervision, container, spec, &observed.log);
        let end = length(&observed.log);
        let seen = &mut observed.steps[index];
        seen["logStart"] = json!(start);
        seen["logEnd"] = json!(end);
        match exit {
            Err(error) => {
                observed.failed = Some(step.label.clone());
                observed.host_fault(format!("step `{}` could not be run: {error}", step.label));
                return;
            }
            Ok(exit) => {
                seen["durationMs"] =
                    json!(u64::try_from(exit.duration.as_millis()).unwrap_or(u64::MAX));
                if let Some(code) = exit.code {
                    seen["code"] = json!(code);
                }
                if exit.timed_out {
                    seen["timedOut"] = json!(true);
                    observed.state = RunState::TimedOut;
                    observed.fault = Some("branch");
                    observed.failed = Some(step.label.clone());
                    if let Some(error) = exit.stop_error {
                        observed.reason =
                            Some(format!("its processes may not have stopped: {error}"));
                    }
                    return;
                }
                if exit.code != Some(0) {
                    observed.state = RunState::Failed;
                    observed.failed = Some(step.label.clone());
                    // The runtime's own command exits non-zero too when the container or the
                    // runtime went away: that is the host's trouble, not the branch's.
                    match job.runtime.usage(container) {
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
            }
        }
    }
}

/// Hand the run's end to the loop's `run-settle`, trying again when it does not take.
fn settle(id: &str, observed: Observed, settles: &mpsc::UnboundedSender<Settle>) {
    let input = observed.into_input(id);
    for attempt in 0..SETTLE_TRIES {
        let (reply, answer) = std::sync::mpsc::channel();
        if settles
            .send(Settle {
                input: input.clone(),
                reply,
            })
            .is_err()
        {
            return;
        }
        match answer.recv() {
            Ok(result) if result.success => return,
            Ok(result) => {
                let retry = result.error.as_ref().and_then(|error| error.retryable) == Some(true);
                if !retry {
                    eprintln!(
                        "loam-os: run-settle for `{id}` was refused: {:?}",
                        result.error.map(|error| error.message)
                    );
                    return;
                }
            }
            Err(_) => return,
        }
        if attempt + 1 < SETTLE_TRIES {
            std::thread::sleep(SETTLE_BACKOFF);
        }
    }
    eprintln!("loam-os: run-settle for `{id}` did not take after {SETTLE_TRIES} tries");
}
