//! The fakes the host's tests drive, kept out of `src/` so the shipped binary has none: the
//! runtime (M0's `FakeRuntime`, extended), the git source, the records, and the storage under
//! Umbel's journal policies, which fails writes on demand. The journal itself stays Umbel's.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use loam_os_host::records::{CheckpointRecord, MachineRecord, Records, RecordsError, RunRecord};
use loam_os_host::runtime::{
    CHECKOUT_LABEL, CheckpointCreated, CheckpointSpec, CloneCheckpointSpec, ContainerOwner,
    ContainerSpec, Copied, Disk, DiskUsage, Labelled, MachineDisk, Memory, Omission,
    OwnedContainer, Owner, Process, RelayIo, RunningStep, Runtime, RuntimeError, StepExit,
    StepSpec, Usage,
};

use super::fixture::HOST_ID;
use super::network::{self, Relay};
use loam_os_host::source::{Prepared, Source, SourceError};
use umbel::JournalStorage;

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// How a step plays in the fake runtime.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct StepScript {
    /// Its exit code (0 when `None` and it does not hang).
    pub(crate) code: Option<i32>,
    /// How long it says it ran: the clock cannot move inside a scenario.
    pub(crate) duration_ms: u64,
    /// What it writes to its log.
    pub(crate) log: Vec<String>,
    /// Whether it never ends, so it is killed at its timeout.
    pub(crate) hangs: bool,
    /// The memory it uses while it runs.
    pub(crate) memory_bytes: Option<u64>,
    /// The page cache its reads and writes fill, which its control group's peak counts and the
    /// memory it needs does not (#4524).
    pub(crate) cache_bytes: Option<u64>,
    /// Whether it writes git hooks into the checkout's git directory and git settings into the
    /// user's home, as a branch's code can: a later checkout that ran where it wrote fails.
    pub(crate) plants: bool,
    /// Whether the kernel kills it at the machine's memory limit: it exits 137, and the
    /// machine's control group counts the kill.
    pub(crate) oom: bool,
    /// What it writes into its container's own layer once it runs, in bytes.
    pub(crate) writes: Option<u64>,
    /// Whether it runs until it is stopped from outside (or its timeout passes in real time).
    pub(crate) until_stopped: bool,
    /// The requests it makes to its relay's port once it runs, each a request's head
    /// ([`network::connect`] for a `CONNECT`), in order.
    pub(crate) requests: Vec<String>,
    /// Whether its relay ends while it runs, after its requests, as one that crashed would.
    pub(crate) ends_relay: bool,
    /// How long its `exec` takes to start its process in the container, as a slow runtime's
    /// does: a restart before then does not reach it.
    pub(crate) starts_late_ms: u64,
    /// Whether it leaves a process running when it exits, as a step that backgrounds one does:
    /// only a restart of the container ends it.
    pub(crate) leaves_process: bool,
    /// Open a connection for this `CONNECT` request and flood its queue while keeping the fake
    /// carrier alive on undrained output, as Docker/Podman `exec` do (#3374).
    pub(crate) stall_relay: Option<String>,
    /// The error the runtime's own `run_step` reports when it could not stop the step at its
    /// timeout (`StepExit::stop_error`); only a step that waits for its timeout reports one.
    pub(crate) timeout_stop_error: Option<String>,
}

#[derive(Debug, Clone)]
struct FakeContainer {
    /// Its own id, as the runtime answers an inspection: a new container at the same name has
    /// a new one.
    id: String,
    machine: String,
    memory_bytes: u64,
    /// The commit its checkout put in `work`.
    head: Option<String>,
    /// How many times its steps were stopped from outside.
    stops: u64,
    /// Whether a step wrote git settings into its home (its own layer).
    planted: bool,
    /// The volume mounted as its checkout.
    work: Option<String>,
    /// Its memory limit, its control group's kills at it, the most it used with the page cache
    /// and the most it used without it.
    memory_limit: u64,
    oom_kills: u64,
    peak_bytes: u64,
    anon_bytes: u64,
    /// How many caller's steps run in it now.
    running: u64,
    /// The command lines of the caller's steps running in it now, as its process listing shows.
    commands: Vec<String>,
    /// Whether it is stopped: its engine restarted and did not start it again.
    down: bool,
}

impl FakeContainer {
    fn new(machine: &str) -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        Self {
            id: format!(
                "cid-{}",
                NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            ),
            machine: machine.to_owned(),
            memory_bytes: 0,
            head: None,
            stops: 0,
            planted: false,
            work: None,
            memory_limit: 0,
            oom_kills: 0,
            peak_bytes: 0,
            anon_bytes: 0,
            running: 0,
            commands: Vec::new(),
            down: false,
        }
    }
}

/// Optional hook run when `RelayIo::stop` stops a relay (for tests holding dials open).
#[derive(Clone)]
struct RelayStopHook(Arc<dyn Fn() + Send + Sync>);

impl std::fmt::Debug for RelayStopHook {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RelayStopHook(..)")
    }
}

#[derive(Debug, Default)]
struct RuntimeState {
    version: Option<String>,
    unreachable: Option<String>,
    labelled_error: Option<String>,
    containers: BTreeMap<String, FakeContainer>,
    volumes: BTreeMap<String, String>,
    /// The workspace id each container and volume carries (`HOST_LABEL`); one held with none
    /// is any workspace's, as a fixture seeds it, and one with an empty id carries the host's
    /// label alone, as a host from before the workspace's id made it.
    container_owners: BTreeMap<String, Option<String>>,
    volume_owners: BTreeMap<String, Option<String>>,
    /// Removals of these names that take this long, then fail.
    slow_failures: BTreeMap<String, Duration>,
    /// How many removals of each name were asked for.
    removal_attempts: BTreeMap<String, usize>,
    sizes: BTreeMap<String, u64>,
    scripts: BTreeMap<String, VecDeque<StepScript>>,
    stopped: Vec<String>,
    container_error: Option<String>,
    inspect_error: Option<String>,
    /// How many of the next inspections fail, as ones that time out do.
    inspections_to_fail: u32,
    /// Containers that carry no Loam OS label at all: not listed as labelled.
    unrelated: BTreeSet<String>,
    copy_error: Option<String>,
    specs: Vec<ContainerSpec>,
    disk_delay: Option<Duration>,
    /// Whether each measure of what carries the host's label waits, after its delay, until
    /// [`FakeRuntime::release_disk`], how many are held now, how many were asked for, and how many
    /// have finished.
    hold_disk: bool,
    held_disk: usize,
    disk_calls: usize,
    disk_completed: usize,
    removal_error: Option<String>,
    stop_error: Option<String>,
    /// Whether the next stop from outside finds the runtime gone: it stops answering then.
    away_on_stop: bool,
    /// Whether the next stop from outside is held until a test lets it go, and whether one is
    /// held now.
    hold_next_stop: bool,
    next_stop_held: bool,
    /// How many stops from outside go on before the one [`FakeRuntime::hold_a_later_stop`] holds.
    stops_before_hold: usize,
    /// How many of the next stops from outside lose their connection while the runtime answers.
    stops_to_drop: usize,
    /// Whether the next stop from outside finds its container gone (removed since it was seen).
    vanish_on_stop: bool,
    /// Whether the next stop from outside is refused because the container is being removed,
    /// the removal then finishing (#4321).
    removed_on_stop: bool,
    /// An object, and the call it is made by, that another host makes just before this host's
    /// first volume create: a name taken between a draw's look and its make.
    planted_volume: Option<(String, String)>,
    /// How each head's steps play, by label, and the files its checkout holds, by path.
    heads: BTreeMap<String, BTreeMap<String, StepScript>>,
    files: BTreeMap<String, BTreeMap<String, u64>>,
    /// Whether a step waits until [`FakeRuntime::release_steps`] lets time move.
    hold: bool,
    released: bool,
    hold_checkouts: bool,
    held_checkouts: usize,
    checkout_exit: Option<StepExit>,
    /// Every checkout command run, by container, and every copy in.
    checkouts: Vec<(String, Vec<String>)>,
    copied_in: Vec<(String, String)>,
    /// How many times each volume was made.
    made: BTreeMap<String, usize>,
    /// Optional per-volume simulated file contents (`path -> bytes`), copied privately on
    /// checkpoint create and clone so fake-runtime tests can assert isolation and digests.
    volume_contents: BTreeMap<String, BTreeMap<String, Vec<u8>>>,
    /// Containers stopped without restarting via [`Runtime::halt`].
    halted: Vec<String>,
    /// Whether `create_checkpoint` waits until released so tests can exercise reservation mid-copy.
    hold_checkpoint_copies: bool,
    held_checkpoint_copies: usize,
    /// Optional error injected into `create_checkpoint`.
    checkpoint_copy_error: Option<String>,
    /// Recorded checkpoint copies as `(checkpoint_id, source_container_was_stopped)`.
    checkpoint_copies: Vec<(String, bool)>,
    /// Every caller's step run, as `(container, label, timeout)`.
    ran: Vec<(String, String, Duration)>,
    /// The volumes whose checkout's git directory a step wrote hooks into.
    planted: BTreeSet<String>,
    /// The data disk: its size, and what is on it besides the sizes held, both in bytes.
    disk_size: Option<u64>,
    disk_other: u64,
    /// Whether a hanging step reaches its timeout as soon as it may run, as a fixture's clock,
    /// which cannot move, has it.
    timeouts_at_once: bool,
    /// Whether a step that waits for its timeout keeps waiting past it until
    /// [`FakeRuntime::release_timeouts`], so a test decides what happens before it.
    timeouts_held: bool,
    /// How many steps have ended at their own timeout (not stopped from outside or lost with the
    /// engine).
    timed_out_steps: usize,
    /// Whether steps were let run only as far as a step that hangs, which then hangs until it is
    /// stopped ([`FakeRuntime::release_steps_to_hang`]).
    to_hang: bool,
    /// The containers in which a step that hangs is hanging now, let run.
    hanging: BTreeSet<String>,
    /// How many process listings were asked for.
    listings: usize,
    /// Processes each container lists beside its running steps, by container.
    processes: BTreeMap<String, Vec<Process>>,
    /// What an output file holds, by head and path, where it is not `x`s.
    texts: BTreeMap<(String, String), String>,
    /// How many trims have finished.
    trims: usize,
    /// Whether each whole-disk measure (`disk_usage`) waits, after its delay, until
    /// [`FakeRuntime::release_disk_usage`], how many are held now, how many were asked for, and
    /// how many have finished.
    hold_disk_usage: bool,
    held_disk_usage: usize,
    usage_calls: usize,
    usage_completed: usize,
    /// Whether every disk-usage measure fails.
    usage_error: Option<String>,
    /// Whether trims wait until released, how many single-trim permits are queued, how many trims
    /// are currently waiting or running, and the peak number of concurrent trims seen.
    hold_trims: bool,
    trim_permits: usize,
    held_trims: usize,
    active_trims: usize,
    max_concurrent_trims: usize,
    /// Why the machine's own part of a disk measure fails, when it does.
    machine_disk_error: Option<String>,
    /// The kinds of object a disk measure says it could not size (#4447).
    unmeasured_disk: Vec<String>,
    /// Each container's relay while one runs, and why starting one fails, when it does.
    relays: BTreeMap<String, Relay>,
    relay_error: Option<String>,
    /// Optional hook run when `RelayIo::stop` stops a relay (e.g. to release held test dials).
    relay_stop_hook: Option<RelayStopHook>,
    /// Optional hook run in `stall_relay` after sending CONNECT so tests can synchronize on `dial`.
    relay_stall_wait_hook: Option<RelayStopHook>,
    /// Whether stopping what a step left running waits until [`FakeRuntime::release_stops`],
    /// and how many stops are waiting: the gap between two steps, held open.
    hold_stops: bool,
    /// Whether a container's make waits until [`FakeRuntime::release_creates`], and how many
    /// are waiting.
    hold_creates: bool,
    held_creates: usize,
    held_stops: usize,
    /// Every caller's step's environment, as `(container, label, env)`, and every request a
    /// step made with the proxy's status, as `(label, request, status)`.
    envs: Vec<(String, String, BTreeMap<String, String>)>,
    /// The exit codes the runtime kept of a run's steps, by container and run, then label.
    kept: BTreeMap<(String, String), BTreeMap<String, i32>>,
    /// The steps still running in a container that a restarted host finds (#4464), by container,
    /// run and label: how the machine describes each, and the code it ends with once followed.
    still_running: BTreeMap<(String, String, String), (RunningStep, Option<i32>)>,
    /// Every step followed, as `(container, label, timeout)`, and every relay started on a given
    /// port, as `(container, port)`.
    followed: Vec<(String, String, Duration)>,
    relay_ports: Vec<(String, u16)>,
    /// The labels whose kept output the machine no longer has, so following them fails.
    lost_outputs: BTreeSet<String>,
    /// The `machine-create` dispatch id each object carries as its `made-by` label.
    made_by: BTreeMap<String, String>,
    answers: Vec<(String, String, Option<u16>)>,
}

/// A container runtime that answers what it is told, or that it cannot be reached.
pub(crate) struct FakeRuntime {
    kind: String,
    state: Mutex<RuntimeState>,
    /// Run once at the start of the next removal of anything.
    before_removal: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Woken when steps are released or stopped.
    wake: Condvar,
}

impl FakeRuntime {
    /// A reachable runtime of `kind` with server version `version`, holding nothing.
    pub(crate) fn reachable(kind: &str, version: &str) -> Self {
        Self {
            kind: kind.to_owned(),
            state: Mutex::new(RuntimeState {
                version: Some(version.to_owned()),
                ..RuntimeState::default()
            }),
            wake: Condvar::new(),
            before_removal: Mutex::new(None),
        }
    }

    /// A runtime of `kind` that cannot be reached, for `reason`.
    pub(crate) fn unreachable(kind: &str, reason: &str) -> Self {
        Self {
            kind: kind.to_owned(),
            state: Mutex::new(RuntimeState {
                unreachable: Some(reason.to_owned()),
                ..RuntimeState::default()
            }),
            wake: Condvar::new(),
            before_removal: Mutex::new(None),
        }
    }

    /// Play `steps` (by label) for every run that checks out `head`, whose checkout holds
    /// `files` (path to size).
    pub(crate) fn head(
        &self,
        head: &str,
        steps: BTreeMap<String, StepScript>,
        files: BTreeMap<String, u64>,
    ) {
        let mut state = locked(&self.state);
        state.heads.insert(head.to_owned(), steps);
        state.files.insert(head.to_owned(), files);
    }

    /// A data disk of `size` bytes holding `used` bytes now, counting the sizes held: what it
    /// holds beyond them is the runtime's own (its images, its build cache).
    pub(crate) fn set_disk(&self, size: Option<u64>, used: Option<u64>) {
        let mut state = locked(&self.state);
        state.disk_size = size;
        if let Some(used) = used {
            let held: u64 = state.sizes.values().sum();
            state.disk_other = used.saturating_sub(held);
        }
    }

    /// Make every disk-usage measure fail with `message`, or answer again with `None`.
    pub(crate) fn fail_disk_usage(&self, message: Option<&str>) {
        locked(&self.state).usage_error = message.map(str::to_owned);
    }

    /// Let a hanging step reach its timeout at once when it may run.
    pub(crate) fn reach_timeouts_at_once(&self) {
        locked(&self.state).timeouts_at_once = true;
    }

    /// Keep every step that waits for its timeout waiting past it until
    /// [`Self::release_timeouts`]: what the host does meanwhile is settled before the step ends,
    /// however slowly a loaded machine schedules it (#4196).
    pub(crate) fn hold_timeouts(&self) {
        locked(&self.state).timeouts_held = true;
    }

    /// Let held timeouts, and every later one, pass.
    pub(crate) fn release_timeouts(&self) {
        locked(&self.state).timeouts_held = false;
        self.wake.notify_all();
    }

    /// Wait until a step has ended at its own timeout, or `within` passes.
    pub(crate) fn wait_for_a_timeout(&self, within: Duration) -> bool {
        let state = locked(&self.state);
        let (state, _) = self
            .wake
            .wait_timeout_while(state, within, |state| state.timed_out_steps == 0)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.timed_out_steps > 0
    }

    /// Make the machine's own part of every disk measure fail with `message`, while the data
    /// disk is still read, or answer again with `None`.
    pub(crate) fn fail_machine_disk(&self, message: Option<&str>) {
        locked(&self.state).machine_disk_error = message.map(str::to_owned);
    }

    /// Make every disk measure say it could not size `kinds`, as Docker 29.10's `-1B` leaves
    /// one (#4447); its `used_bytes` is then what was measured of the rest.
    pub(crate) fn leave_disk_unmeasured(&self, kinds: &[&str]) {
        locked(&self.state).unmeasured_disk = kinds.iter().map(|kind| (*kind).to_owned()).collect();
    }

    /// Hold every trim until [`Self::release_one_trim`] lets one pass or [`Self::release_trims`]
    /// lets all pass.
    pub(crate) fn hold_trims(&self) {
        let mut state = locked(&self.state);
        state.hold_trims = true;
        state.trim_permits = 0;
    }

    /// Let one held (or upcoming) trim pass while keeping [`Self::hold_trims`] active.
    pub(crate) fn release_one_trim(&self) {
        let mut state = locked(&self.state);
        state.trim_permits += 1;
        drop(state);
        self.wake.notify_all();
    }

    /// Let every held trim, and every later one, run without waiting.
    pub(crate) fn release_trims(&self) {
        let mut state = locked(&self.state);
        state.hold_trims = false;
        state.trim_permits = 0;
        drop(state);
        self.wake.notify_all();
    }

    /// Wait at most `within` until a trim is held.
    pub(crate) fn wait_for_a_held_trim(&self, within: Duration) -> bool {
        let state = locked(&self.state);
        let (state, _) = self
            .wake
            .wait_timeout_while(state, within, |state| state.held_trims == 0)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.held_trims > 0
    }

    /// Wait at most `within` until at least `count` trims have finished.
    pub(crate) fn wait_for_trims(&self, count: usize, within: Duration) -> bool {
        let state = locked(&self.state);
        let (state, _) = self
            .wake
            .wait_timeout_while(state, within, |state| state.trims < count)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.trims >= count
    }

    /// The highest number of trims that ran at the same time.
    pub(crate) fn max_concurrent_trims(&self) -> usize {
        locked(&self.state).max_concurrent_trims
    }

    /// How many trims have finished.
    pub(crate) fn trims(&self) -> usize {
        locked(&self.state).trims
    }

    /// How many disk-usage measures were asked for.
    pub(crate) fn usage_calls(&self) -> usize {
        locked(&self.state).usage_calls
    }

    /// Hold every step until [`Self::release_steps`], as a clock that cannot move between a
    /// scenario's steps would: a run stays running until its caller waits for it.
    pub(crate) fn hold_steps(&self) {
        locked(&self.state).hold = true;
    }

    /// Let held steps, and every later one, run.
    pub(crate) fn release_steps(&self) {
        let mut state = locked(&self.state);
        state.released = true;
        state.to_hang = false;
        self.wake.notify_all();
    }

    /// Let held steps run as far as a step that hangs, which then hangs until it is stopped even
    /// where timeouts are reached at once: a run a caller looks at while it is still going.
    pub(crate) fn release_steps_to_hang(&self) {
        let mut state = locked(&self.state);
        state.released = true;
        state.to_hang = true;
        self.wake.notify_all();
    }

    /// Wait at most `within` until a step hangs, let run, in some container.
    pub(crate) fn wait_for_a_hang(&self, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        let mut state = locked(&self.state);
        while state.hanging.is_empty() {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            state = self
                .wake
                .wait_timeout(state, left.min(Duration::from_millis(20)))
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
        true
    }

    /// Hold every container's make, after its volumes are made, until
    /// [`Self::release_creates`].
    pub(crate) fn hold_creates(&self) {
        locked(&self.state).hold_creates = true;
    }

    /// Let held makes, and every later one, finish.
    pub(crate) fn release_creates(&self) {
        locked(&self.state).hold_creates = false;
        self.wake.notify_all();
    }

    /// Wait at most `within` until a container's make is held.
    pub(crate) fn wait_for_a_held_create(&self, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        let mut state = locked(&self.state);
        while state.held_creates == 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            state = self
                .wake
                .wait_timeout(state, left.min(Duration::from_millis(20)))
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
        true
    }

    /// Hold every stop of what a step left running, which the supervisor makes between two
    /// steps, until [`Self::release_stops`].
    pub(crate) fn hold_stops(&self) {
        locked(&self.state).hold_stops = true;
    }

    /// Let held stops, and every later one, finish.
    pub(crate) fn release_stops(&self) {
        locked(&self.state).hold_stops = false;
        self.wake.notify_all();
    }

    /// Wait at most `within` until a stop is held between two steps.
    pub(crate) fn wait_for_a_held_stop(&self, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        let mut state = locked(&self.state);
        while state.held_stops == 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return false;
            }
            state = self
                .wake
                .wait_timeout(state, left.min(Duration::from_millis(20)))
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
        true
    }

    /// How many process listings were asked for.
    pub(crate) fn listings(&self) -> usize {
        locked(&self.state).listings
    }

    /// List `processes` in `container` beside its running steps.
    pub(crate) fn set_processes(&self, container: &str, processes: Vec<Process>) {
        locked(&self.state)
            .processes
            .insert(container.to_owned(), processes);
    }

    /// Run `hook` whenever `RelayIo::stop` ends a relay.
    pub(crate) fn on_relay_stop(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        locked(&self.state).relay_stop_hook = Some(RelayStopHook(hook));
    }

    /// Run `hook` during `stall_relay` after sending `CONNECT` to wait for the worker to enter `dial`.
    pub(crate) fn on_relay_stall_wait(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        locked(&self.state).relay_stall_wait_hook = Some(RelayStopHook(hook));
    }

    /// Make the output file `path` of a checkout of `head` hold `text`.
    pub(crate) fn file_text(&self, head: &str, path: &str, text: &str) {
        let mut state = locked(&self.state);
        state
            .files
            .entry(head.to_owned())
            .or_default()
            .insert(path.to_owned(), text.len() as u64);
        state
            .texts
            .insert((head.to_owned(), path.to_owned()), text.to_owned());
    }

    /// Every checkout command run in `container`, in order.
    pub(crate) fn checkouts(&self, container: &str) -> Vec<Vec<String>> {
        locked(&self.state)
            .checkouts
            .iter()
            .filter(|(into, _)| into == container)
            .map(|(_, args)| args.clone())
            .collect()
    }

    /// Every file copied into a container, as `(container, target)`.
    pub(crate) fn copied_in(&self) -> Vec<(String, String)> {
        locked(&self.state).copied_in.clone()
    }

    /// Every caller's step run, as `(container, label, timeout)`.
    pub(crate) fn ran(&self) -> Vec<(String, String, Duration)> {
        locked(&self.state).ran.clone()
    }

    /// How many times the volume `name` was made.
    pub(crate) fn made(&self, name: &str) -> usize {
        locked(&self.state).made.get(name).copied().unwrap_or(0)
    }

    /// Make it reachable with `version`, or unreachable with `None`: a step running then ends as
    /// the runtime's own command does when its engine goes away, with a code that is not 0.
    pub(crate) fn set_version(&self, version: Option<&str>) {
        let mut state = locked(&self.state);
        state.version = version.map(str::to_owned);
        if version.is_some() {
            state.unreachable = None;
        } else if state.unreachable.is_none() {
            state.unreachable = Some("the fake runtime is unreachable".to_owned());
        }
        drop(state);
        self.wake.notify_all();
    }

    /// Restart the engine at once, as a daemon restart with no live restore does: every container
    /// stops, and every step running in one ends, while the runtime answers throughout.
    pub(crate) fn restart_engine(&self) {
        let mut state = locked(&self.state);
        for container in state.containers.values_mut() {
            container.down = true;
        }
        drop(state);
        self.wake.notify_all();
    }

    /// Keep `exits` (label and code) as the exit codes of the run `run`'s steps in `container`,
    /// as a runtime that recorded them would across the host's restart.
    pub(crate) fn keep_exits(&self, container: &str, run: &str, exits: BTreeMap<String, i32>) {
        locked(&self.state)
            .kept
            .insert((container.to_owned(), run.to_owned()), exits);
    }

    /// Have the step `label` of the run `run` still running in `container`, as a host that
    /// restarted finds it (#4464): `running` is how the machine describes it, and `code` what it
    /// ends with once followed, if the machine keeps one (none for a step that ended in its
    /// timeout's last 10 s).
    pub(crate) fn keep_running(
        &self,
        container: &str,
        run: &str,
        label: &str,
        running: RunningStep,
        code: Option<i32>,
    ) {
        locked(&self.state).still_running.insert(
            (container.to_owned(), run.to_owned(), label.to_owned()),
            (running, code),
        );
    }

    /// Every step followed, as `(container, label, timeout)`.
    pub(crate) fn followed(&self) -> Vec<(String, String, Duration)> {
        locked(&self.state).followed.clone()
    }

    /// Every relay started on a given port, as `(container, port)`.
    pub(crate) fn relay_ports(&self) -> Vec<(String, u16)> {
        locked(&self.state).relay_ports.clone()
    }

    /// Lose the kept output of every step labelled `label`, so following it fails.
    pub(crate) fn lose_output(&self, label: &str) {
        locked(&self.state).lost_outputs.insert(label.to_owned());
    }

    /// Make the label queries fail with `message` while the version still answers, or answer
    /// again with `None`.
    pub(crate) fn set_labelled_error(&self, message: Option<&str>) {
        locked(&self.state).labelled_error = message.map(str::to_owned);
    }

    /// Hold a labelled container for `machine` that the host may or may not have recorded,
    /// using `bytes` of disk, carrying the tests' workspace id ([`HOST_ID`]).
    pub(crate) fn hold_container(&self, name: &str, machine: &str, bytes: u64) {
        self.hold_container_of(name, machine, bytes, Some(HOST_ID));
    }

    /// [`Self::hold_container`], carrying `owner` as its workspace's id, or none at all: what a
    /// host from before the workspace's id made (M1 step 8).
    pub(crate) fn hold_container_of(
        &self,
        name: &str,
        machine: &str,
        bytes: u64,
        owner: Option<&str>,
    ) {
        let mut state = locked(&self.state);
        state
            .containers
            .insert(name.to_owned(), FakeContainer::new(machine));
        state
            .container_owners
            .insert(name.to_owned(), owner.map(str::to_owned));
        state.sizes.insert(name.to_owned(), bytes);
    }

    /// Hold a labelled volume for `machine`, using `bytes` of disk.
    /// Label the object `name` as made by the `machine-create` call `dispatch`.
    pub(crate) fn label_made_by(&self, name: &str, dispatch: &str) {
        locked(&self.state)
            .made_by
            .insert(name.to_owned(), dispatch.to_owned());
    }

    /// Put a container that is not Loam OS's (no label of it) at `name`, in place of whatever
    /// was there, as another client that removed one and made its own under the name leaves it.
    pub(crate) fn hold_unrelated_container(&self, name: &str) {
        let mut state = locked(&self.state);
        state
            .containers
            .insert(name.to_owned(), FakeContainer::new("unrelated"));
        state.container_owners.insert(name.to_owned(), None);
        state.unrelated.insert(name.to_owned());
    }

    /// Remove the container `name` from outside the host, as an operator's `docker rm` does.
    pub(crate) fn forget_container(&self, name: &str) {
        let mut state = locked(&self.state);
        state.containers.remove(name);
        state.container_owners.remove(name);
        state.unrelated.remove(name);
        state.sizes.remove(name);
    }

    /// Label the container or volume `name` as the workspace `owner`'s, or with no workspace's
    /// id at all.
    pub(crate) fn label_owner(&self, name: &str, owner: Option<&str>) {
        let mut state = locked(&self.state);
        let owner = owner.map(str::to_owned);
        if state.containers.contains_key(name) {
            state
                .container_owners
                .insert(name.to_owned(), owner.clone());
        }
        if state.volumes.contains_key(name) {
            state.volume_owners.insert(name.to_owned(), owner);
        }
    }

    /// Hold a labelled volume for `machine`, using `bytes` of disk, carrying the tests'
    /// workspace id ([`HOST_ID`]).
    pub(crate) fn hold_volume(&self, name: &str, machine: &str, bytes: u64) {
        let mut state = locked(&self.state);
        state.volumes.insert(name.to_owned(), machine.to_owned());
        state
            .volume_owners
            .insert(name.to_owned(), Some(HOST_ID.to_owned()));
        state.sizes.insert(name.to_owned(), bytes);
    }

    /// Write simulated file content into `volume` so checkpoint copy/clone tests can verify
    /// isolation and deterministic digests.
    pub(crate) fn write_volume_file(&self, volume: &str, path: &str, bytes: &[u8]) {
        let mut state = locked(&self.state);
        state
            .volume_contents
            .entry(volume.to_owned())
            .or_default()
            .insert(path.to_owned(), bytes.to_vec());
    }

    /// Read simulated file content from `volume`, if present.
    pub(crate) fn volume_file(&self, volume: &str, path: &str) -> Option<Vec<u8>> {
        locked(&self.state)
            .volume_contents
            .get(volume)
            .and_then(|files| files.get(path))
            .cloned()
    }

    /// Containers stopped via [`Runtime::halt`], in order.
    pub(crate) fn halted(&self) -> Vec<String> {
        locked(&self.state).halted.clone()
    }

    /// Checkpoint copies started, as `(checkpoint_id, source_container_was_stopped)`.
    pub(crate) fn checkpoint_copies(&self) -> Vec<(String, bool)> {
        locked(&self.state).checkpoint_copies.clone()
    }

    /// Hold `create_checkpoint` mid-copy until [`Self::release_checkpoint_copies`].
    pub(crate) fn hold_checkpoint_copies(&self) {
        locked(&self.state).hold_checkpoint_copies = true;
    }

    /// Wait until at least one `create_checkpoint` call is paused mid-copy.
    pub(crate) fn wait_for_checkpoint_copy_held(&self, timeout: Duration) -> bool {
        let mut state = locked(&self.state);
        let deadline = std::time::Instant::now() + timeout;
        while state.held_checkpoint_copies == 0 {
            let Some(left) = deadline.checked_duration_since(std::time::Instant::now()) else {
                return false;
            };
            let (guard, result) = self
                .wake
                .wait_timeout(state, left)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state = guard;
            if result.timed_out() && state.held_checkpoint_copies == 0 {
                return false;
            }
        }
        true
    }

    /// Release any held `create_checkpoint` calls.
    pub(crate) fn release_checkpoint_copies(&self) {
        locked(&self.state).hold_checkpoint_copies = false;
        self.wake.notify_all();
    }

    /// Fail `create_checkpoint` with `message`, or clear the injected failure.
    pub(crate) fn fail_checkpoint_copy(&self, message: Option<&str>) {
        locked(&self.state).checkpoint_copy_error = message.map(str::to_owned);
    }

    /// Hold a labelled container and volume of `owner`'s workspace (an empty `owner`: the host's
    /// label alone), using `bytes` of disk each.
    pub(crate) fn hold_owned(&self, container: &str, volume: &str, owner: &str, bytes: u64) {
        let mut state = locked(&self.state);
        state
            .containers
            .insert(container.to_owned(), FakeContainer::new("m-other"));
        state
            .container_owners
            .insert(container.to_owned(), Some(owner.to_owned()));
        state
            .volumes
            .insert(volume.to_owned(), "m-other".to_owned());
        state
            .volume_owners
            .insert(volume.to_owned(), Some(owner.to_owned()));
        state.sizes.insert(container.to_owned(), bytes);
        state.sizes.insert(volume.to_owned(), bytes);
    }

    /// Make the volume `name` another workspace's, as a client that removed it and made it
    /// again under its name would leave it.
    pub(crate) fn give_volume_to(&self, name: &str, owner: &str) {
        locked(&self.state)
            .volume_owners
            .insert(name.to_owned(), Some(owner.to_owned()));
    }

    /// Run `then` at the start of the next removal of anything: what happens between a prune's
    /// snapshot and its later steps.
    pub(crate) fn before_next_removal(&self, then: impl FnOnce() + Send + 'static) {
        *self
            .before_removal
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Box::new(then));
    }

    /// Let removals of `name` succeed again.
    pub(crate) fn succeed_removal_of(&self, name: &str) {
        locked(&self.state).slow_failures.remove(name);
    }

    /// How many times a removal of `name` was asked for.
    pub(crate) fn removal_attempts(&self, name: &str) -> usize {
        locked(&self.state)
            .removal_attempts
            .get(name)
            .copied()
            .unwrap_or(0)
    }

    /// Make every removal of `name` take `delay`, then fail, as an object the runtime is slow to
    /// refuse.
    pub(crate) fn fail_removal_of(&self, name: &str, delay: Duration) {
        locked(&self.state)
            .slow_failures
            .insert(name.to_owned(), delay);
    }

    /// Everything labelled, whichever workspace's: what a test looks at the runtime by.
    pub(crate) fn listed(&self) -> Labelled {
        let state = locked(&self.state);
        Labelled {
            containers: state.containers.keys().cloned().collect(),
            volumes: state.volumes.keys().cloned().collect(),
            other_containers: Vec::new(),
            other_volumes: Vec::new(),
            unlabelled_containers: Vec::new(),
        }
    }

    /// Play `steps`, in order, for the next steps run in `container`.
    pub(crate) fn script(&self, container: &str, steps: impl IntoIterator<Item = StepScript>) {
        locked(&self.state)
            .scripts
            .entry(container.to_owned())
            .or_default()
            .extend(steps);
    }

    /// The machine a labelled object was made for.
    pub(crate) fn machine_of(&self, name: &str) -> Option<String> {
        let state = locked(&self.state);
        state
            .containers
            .get(name)
            .map(|container| container.machine.clone())
            .or_else(|| state.volumes.get(name).cloned())
    }

    /// Make every container create fail with `message`, or succeed again with `None`.
    pub(crate) fn fail_containers(&self, message: Option<&str>) {
        locked(&self.state).container_error = message.map(str::to_owned);
    }

    /// How many processes still run in the container `name`: a step's, until it ends or the
    /// container is restarted.
    pub(crate) fn processes_in(&self, name: &str) -> u64 {
        locked(&self.state)
            .containers
            .get(name)
            .map_or(0, |found| found.running)
    }

    /// Make the next `count` inspections of a container's owner fail, as ones that time out do.
    pub(crate) fn fail_next_inspections(&self, count: u32) {
        locked(&self.state).inspections_to_fail = count;
    }

    /// Make every inspection of a container's owner fail with `message` while the runtime
    /// answers, as one that timed out does, or answer again with `None`.
    pub(crate) fn fail_inspections(&self, message: Option<&str>) {
        locked(&self.state).inspect_error = message.map(str::to_owned);
    }

    /// Make every copy into a machine fail with `message`, its container still running, or copy
    /// again with `None`.
    pub(crate) fn fail_copies(&self, message: Option<&str>) {
        locked(&self.state).copy_error = message.map(str::to_owned);
    }

    /// Make each disk measure take `delay` before it answers, as a cold `system df` does, or
    /// answer at once again with `None`.
    pub(crate) fn set_disk_delay(&self, delay: Option<Duration>) {
        locked(&self.state).disk_delay = delay;
    }

    /// Hold every measure of what carries the host's label (the one each mount's `usedGb` reads)
    /// until [`Self::release_disk`], so a test sees it unanswered however slowly a loaded machine
    /// runs what comes first (#4972). The whole disk is not held.
    pub(crate) fn hold_disk(&self) {
        locked(&self.state).hold_disk = true;
    }

    /// Let held disk measures, and every later one, answer.
    pub(crate) fn release_disk(&self) {
        locked(&self.state).hold_disk = false;
        self.wake.notify_all();
    }

    /// Wait at most `within` until a labelled disk measure is held.
    pub(crate) fn wait_for_held_disk(&self, within: Duration) -> bool {
        let state = locked(&self.state);
        let (state, _) = self
            .wake
            .wait_timeout_while(state, within, |state| state.held_disk == 0)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.held_disk > 0
    }

    /// Wait at most `within` until at least `count` labelled disk measures have finished.
    pub(crate) fn wait_for_disk_completed(&self, count: usize, within: Duration) -> bool {
        let state = locked(&self.state);
        let (state, _) = self
            .wake
            .wait_timeout_while(state, within, |state| state.disk_completed < count)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.disk_completed >= count
    }

    /// How many labelled disk measures have finished.
    pub(crate) fn disk_completed(&self) -> usize {
        locked(&self.state).disk_completed
    }

    /// Hold every whole-disk measure (`disk_usage`) until [`Self::release_disk_usage`], so a test
    /// can prove a call returns while the probe is still blocked regardless of runner load (#5181).
    pub(crate) fn hold_disk_usage(&self) {
        locked(&self.state).hold_disk_usage = true;
    }

    /// Let held whole-disk measures, and every later one, answer.
    pub(crate) fn release_disk_usage(&self) {
        locked(&self.state).hold_disk_usage = false;
        self.wake.notify_all();
    }

    /// Wait at most `within` until a whole-disk measure is held.
    pub(crate) fn wait_for_held_disk_usage(&self, within: Duration) -> bool {
        let state = locked(&self.state);
        let (state, _) = self
            .wake
            .wait_timeout_while(state, within, |state| state.held_disk_usage == 0)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.held_disk_usage > 0
    }

    /// How many whole-disk measures have finished.
    pub(crate) fn usage_completed(&self) -> usize {
        locked(&self.state).usage_completed
    }

    /// Hold every checkout command until [`Self::release_checkouts`] and optionally override its exit.
    pub(crate) fn hold_checkouts(&self, exit: Option<StepExit>) {
        let mut state = locked(&self.state);
        state.hold_checkouts = true;
        state.checkout_exit = exit;
    }

    /// Wait until at least `count` checkout commands are held.
    pub(crate) fn wait_for_held_checkouts(&self, count: usize) {
        let mut state = locked(&self.state);
        while state.held_checkouts < count {
            state = self
                .wake
                .wait(state)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
    }

    /// Release every held checkout command.
    pub(crate) fn release_checkouts(&self) {
        locked(&self.state).hold_checkouts = false;
        self.wake.notify_all();
    }

    /// Make every removal fail with `message`, or succeed again with `None`.
    /// Make every stop from outside fail with `message`, or work again with `None`.
    /// Make the runtime stop answering at the next stop from outside, which then fails as a
    /// lost connection does: what a runtime that goes away during a rebuild does.
    pub(crate) fn go_away_at_the_next_stop(&self) {
        locked(&self.state).away_on_stop = true;
    }

    /// Hold the next stop from outside, alone, until [`Self::let_the_held_stop_go`]: other stops
    /// meanwhile go on as usual.
    pub(crate) fn hold_the_next_stop(&self) {
        locked(&self.state).hold_next_stop = true;
    }

    /// Let the next `skip` stops from outside go on, and hold the one after them as
    /// [`Self::hold_the_next_stop`] does.
    pub(crate) fn hold_a_later_stop(&self, skip: usize) {
        let mut state = locked(&self.state);
        state.stops_before_hold = skip;
        state.hold_next_stop = true;
    }

    /// Wait until the stop [`Self::hold_the_next_stop`] holds has come, or `within` passes.
    pub(crate) fn wait_for_the_held_stop(&self, within: Duration) -> bool {
        let state = locked(&self.state);
        let (state, _) = self
            .wake
            .wait_timeout_while(state, within, |state| !state.next_stop_held)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.next_stop_held
    }

    /// Let the held stop go on, and disarm any pending hold that has not arrived yet.
    pub(crate) fn let_the_held_stop_go(&self) {
        let mut state = locked(&self.state);
        state.hold_next_stop = false;
        state.stops_before_hold = 0;
        state.next_stop_held = false;
        self.wake.notify_all();
    }

    /// Lose the connection on the next `count` stops from outside, the runtime answering
    /// throughout: what one dropped connection does.
    pub(crate) fn drop_the_next_stops(&self, count: usize) {
        locked(&self.state).stops_to_drop = count;
    }

    /// Remove the container at the next stop from outside, as if another removed it since it was
    /// seen: that stop finds no such container.
    pub(crate) fn vanish_at_the_next_stop(&self) {
        locked(&self.state).vanish_on_stop = true;
    }

    /// Refuse the next stop from outside as Docker refuses a restart of a container another call
    /// is removing ("marked for removal"), the removal finishing as it answers (#4321).
    pub(crate) fn remove_at_the_next_stop(&self) {
        locked(&self.state).removed_on_stop = true;
    }

    /// Have another host make the volume `name`, by its call `dispatch`, just before this host's
    /// next volume create.
    pub(crate) fn plant_a_volume_before_the_next_create(&self, name: &str, dispatch: &str) {
        locked(&self.state).planted_volume = Some((name.to_owned(), dispatch.to_owned()));
    }

    /// Set what the container `name`'s memory control group reports of kills at its limit.
    pub(crate) fn set_oom_kills(&self, name: &str, kills: u64) {
        if let Some(found) = locked(&self.state).containers.get_mut(name) {
            found.oom_kills = kills;
        }
    }

    pub(crate) fn fail_stops(&self, message: Option<&str>) {
        locked(&self.state).stop_error = message.map(str::to_owned);
    }

    pub(crate) fn fail_removals(&self, message: Option<&str>) {
        locked(&self.state).removal_error = message.map(str::to_owned);
    }

    /// How many disk measures were asked for.
    pub(crate) fn disk_calls(&self) -> usize {
        locked(&self.state).disk_calls
    }

    /// Every container the host asked for, in order, made or not.
    pub(crate) fn specs(&self) -> Vec<ContainerSpec> {
        locked(&self.state).specs.clone()
    }

    /// The containers whose steps were stopped from outside, in order.
    pub(crate) fn stopped(&self) -> Vec<String> {
        locked(&self.state).stopped.clone()
    }

    /// Make every relay fail to start with `message`, or start again with `None`.
    pub(crate) fn fail_relays(&self, message: Option<&str>) {
        locked(&self.state).relay_error = message.map(str::to_owned);
    }

    /// Every caller's step's environment, as `(container, label, env)`.
    pub(crate) fn envs(&self) -> Vec<(String, String, BTreeMap<String, String>)> {
        locked(&self.state).envs.clone()
    }

    /// Every request a step made through its relay, with the proxy's status, as `(label,
    /// request, status)`.
    pub(crate) fn answers(&self) -> Vec<(String, String, Option<u16>)> {
        locked(&self.state).answers.clone()
    }

    /// How many relays are running now.
    pub(crate) fn relays_running(&self) -> usize {
        locked(&self.state)
            .relays
            .values()
            .filter(|relay| relay.lock().is_ok_and(|end| end.is_some()))
            .count()
    }

    fn reach(&self) -> Result<std::sync::MutexGuard<'_, RuntimeState>, RuntimeError> {
        let state = locked(&self.state);
        match (&state.version, &state.unreachable) {
            (Some(_), _) => Ok(state),
            (None, reason) => {
                Err(RuntimeError::new(reason.clone().unwrap_or_else(|| {
                    "the fake runtime is unreachable".to_owned()
                })))
            }
        }
    }
}

impl FakeRuntime {
    /// A removal of `name` that [`Self::fail_removal_of`] made slow and failing.
    fn slow_failure(&self, name: &str) -> Result<(), RuntimeError> {
        let hook = self
            .before_removal
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(hook) = hook {
            hook();
        }
        let delay = {
            let mut state = locked(&self.state);
            *state.removal_attempts.entry(name.to_owned()).or_default() += 1;
            state.slow_failures.get(name).copied()
        };
        if let Some(delay) = delay {
            std::thread::sleep(delay);
            return Err(RuntimeError::new(format!("{name} is in use")));
        }
        Ok(())
    }
}

/// Whether the object `name` carries the workspace `host`'s id, as `CliRuntime` reads its label:
/// one with no workspace's id at all is no workspace's.
fn owned(owners: &BTreeMap<String, Option<String>>, name: &str, host: &str) -> bool {
    !host.is_empty() && owners.get(name).and_then(Option::as_deref) == Some(host)
}

impl Runtime for FakeRuntime {
    fn kind(&self) -> &str {
        &self.kind
    }

    fn version(&self) -> Result<String, RuntimeError> {
        let state = self.reach()?;
        Ok(state.version.clone().unwrap_or_default())
    }

    fn labelled(&self, host: &str) -> Result<Labelled, RuntimeError> {
        let state = self.reach()?;
        if let Some(message) = &state.labelled_error {
            return Err(RuntimeError::new(message.clone()));
        }
        let mut listed = Labelled::default();
        for name in state
            .containers
            .keys()
            .filter(|name| !state.unrelated.contains(*name))
        {
            if owned(&state.container_owners, name, host) {
                listed.containers.push(name.clone());
            } else {
                if matches!(state.container_owners.get(name), None | Some(None)) {
                    listed.unlabelled_containers.push(name.clone());
                }
                listed.other_containers.push(name.clone());
            }
        }
        for name in state.volumes.keys() {
            if owned(&state.volume_owners, name, host) {
                listed.volumes.push(name.clone());
            } else {
                listed.other_volumes.push(name.clone());
            }
        }
        Ok(listed)
    }

    fn made_by(&self, dispatch: &str, host: &str) -> Result<Labelled, RuntimeError> {
        // Both labels, as `CliRuntime` filters by both.
        let state = self.reach()?;
        let carries =
            |name: &&String| state.made_by.get(*name).map(String::as_str) == Some(dispatch);
        Ok(Labelled {
            containers: state
                .containers
                .keys()
                .filter(carries)
                .filter(|name| owned(&state.container_owners, name, host))
                .cloned()
                .collect(),
            volumes: state
                .volumes
                .keys()
                .filter(carries)
                .filter(|name| owned(&state.volume_owners, name, host))
                .cloned()
                .collect(),
            ..Labelled::default()
        })
    }

    fn create_volume(
        &self,
        name: &str,
        machine: &str,
        host: &str,
        made_by: Option<&str>,
    ) -> Result<(), RuntimeError> {
        // As Docker's `volume create`: a local volume that exists already is kept, with its own
        // labels; then, as `CliRuntime` does, one that is not the workspace's is refused.
        let mut state = self.reach()?;
        if let Some((planted, dispatch)) = state.planted_volume.take() {
            state
                .volumes
                .insert(planted.clone(), "another-host".to_owned());
            state.made_by.insert(planted.clone(), dispatch);
            state.sizes.insert(planted, 0);
        }
        if !state.volumes.contains_key(name) {
            state
                .volume_owners
                .insert(name.to_owned(), Some(host.to_owned()));
            state.volumes.insert(name.to_owned(), machine.to_owned());
            if let Some(dispatch) = made_by {
                state.made_by.insert(name.to_owned(), dispatch.to_owned());
            }
            state.sizes.insert(name.to_owned(), 0);
            *state.made.entry(name.to_owned()).or_default() += 1;
        }
        if !owned(&state.volume_owners, name, host) {
            return Err(RuntimeError::foreign(format!(
                "volume `{name}` exists and is not this workspace's, so it is not mounted"
            )));
        }
        Ok(())
    }

    fn create_container(&self, spec: &ContainerSpec) -> Result<(), RuntimeError> {
        {
            // Held between the volumes and the container, as a slow make is.
            let mut state = locked(&self.state);
            if state.hold_creates {
                state.held_creates += 1;
                self.wake.notify_all();
                while state.hold_creates {
                    state = self
                        .wake
                        .wait_timeout(state, Duration::from_millis(20))
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .0;
                }
                state.held_creates -= 1;
            }
        }
        let mut state = self.reach()?;
        state.specs.push(spec.clone());
        if let Some(message) = &state.container_error {
            return Err(RuntimeError::new(message.clone()));
        }
        if state.containers.contains_key(&spec.name) {
            return Err(RuntimeError::new(format!(
                "container `{}` already exists",
                spec.name
            )));
        }
        if let Some(missing) = spec
            .mounts
            .iter()
            .find(|mount| !state.volumes.contains_key(&mount.volume))
        {
            return Err(RuntimeError::new(format!(
                "no such volume: {}",
                missing.volume
            )));
        }
        let mut container = FakeContainer::new(&spec.machine);
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        {
            container.memory_limit = (spec.memory_gb * 1e9) as u64;
        }
        container.work = spec
            .mounts
            .iter()
            .find(|mount| mount.volume.ends_with("-work"))
            .map(|mount| mount.volume.clone());
        state.containers.insert(spec.name.clone(), container);
        state
            .container_owners
            .insert(spec.name.clone(), Some(spec.host.clone()));
        if let Some(dispatch) = &spec.made_by {
            state.made_by.insert(spec.name.clone(), dispatch.clone());
        }
        state.sizes.insert(spec.name.clone(), 0);
        // As `CliRuntime` does: made stopped, each volume it holds checked, then started; one
        // that is another workspace's has the container removed unstarted.
        if let Some(foreign) = spec
            .mounts
            .iter()
            .find(|mount| !owned(&state.volume_owners, &mount.volume, &spec.host))
        {
            let volume = foreign.volume.clone();
            state.containers.remove(&spec.name);
            state.container_owners.remove(&spec.name);
            state.sizes.remove(&spec.name);
            return Err(RuntimeError::foreign(format!(
                "volume `{volume}` is not this workspace's, so the container that would mount it was removed unstarted"
            )));
        }
        Ok(())
    }

    /// As `CliRuntime` does: only a container carrying the workspace's id is removed.
    fn remove_container(&self, name: &str, host: &str) -> Result<bool, RuntimeError> {
        self.slow_failure(name)?;
        let mut state = self.reach()?;
        if let Some(message) = &state.removal_error {
            return Err(RuntimeError::new(message.clone()));
        }
        if !owned(&state.container_owners, name, host) {
            return Ok(false);
        }
        state.sizes.remove(name);
        state.container_owners.remove(name);
        Ok(state.containers.remove(name).is_some())
    }

    /// As `CliRuntime` does: the volume's label is asked first, and only one carrying the
    /// workspace's id is removed.
    fn remove_volume(&self, name: &str, host: &str) -> Result<bool, RuntimeError> {
        self.slow_failure(name)?;
        let mut state = self.reach()?;
        if let Some(message) = &state.removal_error {
            return Err(RuntimeError::new(message.clone()));
        }
        if !owned(&state.volume_owners, name, host) {
            return Ok(false);
        }
        state.sizes.remove(name);
        state.planted.remove(name);
        state.volume_owners.remove(name);
        Ok(state.volumes.remove(name).is_some())
    }

    fn run_step(
        &self,
        container: &str,
        step: &StepSpec,
        log: &Path,
    ) -> Result<StepExit, RuntimeError> {
        let mut state = self.reach()?;
        if step.label == CHECKOUT_LABEL {
            if !state.containers.contains_key(container) {
                return Err(RuntimeError::new(format!("no such container: {container}")));
            }
            if state.hold_checkouts {
                state.held_checkouts += 1;
                self.wake.notify_all();
                while state.hold_checkouts {
                    state = self
                        .wake
                        .wait(state)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                }
                state.held_checkouts -= 1;
            }
            if let Some(exit) = state.checkout_exit.clone() {
                state
                    .checkouts
                    .push((container.to_owned(), step.args.clone()));
                return Ok(exit);
            }
            let Some(found) = state.containers.get(container) else {
                return Err(RuntimeError::new(format!("no such container: {container}")));
            };
            // A checkout where a branch's step wrote hooks or settings would run them: the fake
            // fails it, as a hook that exits non-zero fails a real one.
            let (planted, work) = (found.planted, found.work.clone());
            let dirty = planted || work.is_some_and(|work| state.planted.contains(&work));
            if dirty {
                state
                    .checkouts
                    .push((container.to_owned(), step.args.clone()));
                return Ok(StepExit {
                    code: Some(1),
                    timed_out: false,
                    duration: Duration::ZERO,
                    stop_error: None,
                });
            }
            let Some(found) = state.containers.get_mut(container) else {
                return Err(RuntimeError::new(format!("no such container: {container}")));
            };
            // The host's own checkout: the commit after `--detach` is what `work` now holds.
            if let Some(at) = step.args.iter().position(|arg| arg == "--detach") {
                found.head = step.args.get(at + 1).cloned();
            }
            state
                .checkouts
                .push((container.to_owned(), step.args.clone()));
            return Ok(StepExit {
                code: Some(0),
                timed_out: false,
                duration: Duration::ZERO,
                stop_error: None,
            });
        }
        let Some(found) = state.containers.get_mut(container) else {
            return Err(RuntimeError::new(format!("no such container: {container}")));
        };
        let head = found.head.clone();
        state
            .ran
            .push((container.to_owned(), step.label.clone(), step.timeout));
        state
            .envs
            .push((container.to_owned(), step.label.clone(), step.env.clone()));
        let relay = state.relays.get(container).cloned();
        let queued = state
            .scripts
            .get_mut(container)
            .and_then(VecDeque::pop_front);
        let script = queued
            .or_else(|| {
                head.as_ref()
                    .and_then(|head| state.heads.get(head))
                    .and_then(|steps| steps.get(&step.label))
                    .cloned()
            })
            .unwrap_or_default();
        if script.starts_late_ms > 0 {
            drop(state);
            std::thread::sleep(Duration::from_millis(script.starts_late_ms));
            state = locked(&self.state);
        }
        if let Some(memory) = script.memory_bytes
            && let Some(found) = state.containers.get_mut(container)
        {
            found.memory_bytes = memory;
        }
        if let Some(found) = state.containers.get_mut(container) {
            found.running += 1;
            found.commands.push(step.args.join(" "));
        }
        if script.plants
            && let Some(found) = state.containers.get_mut(container)
        {
            found.planted = true;
            if let Some(work) = found.work.clone() {
                state.planted.insert(work);
            }
        }
        // Held until time may move, or the step is stopped; a step that hangs, until it is
        // stopped or its timeout passes.
        let stops = state
            .containers
            .get(container)
            .map_or(0, |found| found.stops);
        let started = Instant::now();
        let mut killed = false;
        let mut wrote = false;
        let waits = script.hangs || script.until_stopped;
        let mut gone = false;
        loop {
            let now_stops = state
                .containers
                .get(container)
                .map_or(u64::MAX, |found| found.stops);
            if now_stops != stops {
                killed = true;
                break;
            }
            // The engine went away under the step, or stopped its container: its `exec` ends,
            // and the host does not see the step's own end.
            if state.version.is_none()
                || state
                    .containers
                    .get(container)
                    .is_some_and(|found| found.down)
            {
                gone = true;
                break;
            }
            let held = state.hold && !state.released;
            // What it writes, once it may run.
            if !held && !wrote {
                wrote = true;
                if let Some(bytes) = script.writes {
                    let size = state.sizes.entry(container.to_owned()).or_default();
                    *size = size.saturating_add(bytes);
                }
                // Its log as it starts, so a step that hangs has written it while it runs.
                let mut text = script.log.join("\n");
                if !text.is_empty() {
                    text.push('\n');
                }
                let mut file = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(log)
                    .map_err(|error| RuntimeError::new(error.to_string()))?;
                std::io::Write::write_all(&mut file, text.as_bytes())
                    .map_err(|error| RuntimeError::new(error.to_string()))?;
            }
            if !held && !waits {
                break;
            }
            let left = step.timeout.saturating_sub(started.elapsed());
            let at_once = script.hangs && state.timeouts_at_once && !state.to_hang;
            if waits && !held && !state.timeouts_held && (left.is_zero() || at_once) {
                break;
            }
            if waits && !held && state.hanging.insert(container.to_owned()) {
                self.wake.notify_all();
            }
            let wait = if held || state.timeouts_held {
                Duration::from_secs(3600)
            } else {
                left
            };
            state = self
                .wake
                .wait_timeout(state, wait.min(Duration::from_secs(3600)))
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
        state.hanging.remove(container);
        // A step past its timeout leaves its process running, as one whose `exec` the runtime
        // ended does: only a restart of the container ends it.
        let left_running = (waits || script.leaves_process) && !killed && !gone;
        if let Some(found) = state.containers.get_mut(container) {
            if !left_running {
                found.running = found.running.saturating_sub(1);
                let command = step.args.join(" ");
                if let Some(at) = found.commands.iter().position(|known| *known == command) {
                    found.commands.remove(at);
                }
            }
            if script.oom && !killed {
                found.oom_kills += 1;
                found.peak_bytes = found.peak_bytes.max(found.memory_limit);
                found.anon_bytes = found.anon_bytes.max(found.memory_limit);
            }
            if let Some(memory) = script.memory_bytes {
                found.anon_bytes = found.anon_bytes.max(memory);
            }
            let cached = script.memory_bytes.unwrap_or(0) + script.cache_bytes.unwrap_or(0);
            if cached > 0 {
                // The cache fills what the limit leaves, as the kernel's does.
                let limit = if found.memory_limit > 0 {
                    found.memory_limit
                } else {
                    u64::MAX
                };
                found.peak_bytes = found.peak_bytes.max(cached.min(limit));
            }
        }
        drop(state);
        // What it tries to reach, once it runs, through the relay the host started for it.
        if !killed {
            for request in &script.requests {
                let status = relay
                    .as_ref()
                    .and_then(|relay| network::attempt(relay, request));
                locked(&self.state)
                    .answers
                    .push((step.label.clone(), request.clone(), status));
            }
            if let Some(request) = &script.stall_relay
                && let Some(relay) = &relay
            {
                let wait_hook = locked(&self.state).relay_stall_wait_hook.clone();
                let wait_fn = wait_hook.as_ref().map(|RelayStopHook(f)| f.as_ref());
                network::flood_stalled(relay, request, wait_fn);
                std::thread::sleep(Duration::from_millis(25));
            }
            if script.ends_relay
                && let Some(relay) = &relay
            {
                drop(locked(relay).take());
            }
        }
        if gone {
            return Ok(StepExit {
                code: Some(1),
                timed_out: false,
                duration: started.elapsed(),
                stop_error: None,
            });
        }
        if killed {
            return Ok(StepExit {
                code: None,
                timed_out: false,
                duration: started.elapsed(),
                stop_error: None,
            });
        }
        // At its timeout, as the runtime's own `run_step` does, only the step's `exec` ends: what
        // it left is the caller's to stop.
        let timeout_stop_error = script.timeout_stop_error.clone();
        Ok(if waits {
            locked(&self.state).timed_out_steps += 1;
            self.wake.notify_all();
            StepExit {
                code: None,
                timed_out: true,
                duration: step.timeout,
                stop_error: timeout_stop_error,
            }
        } else if script.oom {
            // Killed with its process, or, with a code, a step that survived the kill.
            StepExit {
                code: Some(script.code.unwrap_or(137)),
                timed_out: false,
                duration: Duration::from_millis(script.duration_ms),
                stop_error: None,
            }
        } else {
            StepExit {
                code: Some(script.code.unwrap_or(0)),
                timed_out: false,
                duration: Duration::from_millis(script.duration_ms),
                stop_error: None,
            }
        })
    }

    fn running(&self, container: &str) -> Result<bool, RuntimeError> {
        let state = self.reach()?;
        state
            .containers
            .get(container)
            .map(|found| !found.down)
            .ok_or_else(|| RuntimeError::missing(format!("no such container: {container}")))
    }

    fn kept_exits(
        &self,
        container: &str,
        run: &str,
    ) -> Result<BTreeMap<String, i32>, RuntimeError> {
        let state = self.reach()?;
        if !state.containers.contains_key(container) {
            return Err(RuntimeError::missing(format!(
                "no such container: {container}"
            )));
        }
        Ok(state
            .kept
            .get(&(container.to_owned(), run.to_owned()))
            .cloned()
            .unwrap_or_default())
    }

    fn container_owner(&self, name: &str) -> Result<ContainerOwner, RuntimeError> {
        let mut state = self.reach()?;
        if let Some(message) = &state.inspect_error {
            return Err(RuntimeError::new(message.clone()));
        }
        if state.inspections_to_fail > 0 {
            state.inspections_to_fail -= 1;
            return Err(RuntimeError::new("container inspect timed out"));
        }
        let Some(found) = state.containers.get(name) else {
            return Err(RuntimeError::missing(format!("no such container: {name}")));
        };
        let id = found.id.clone();
        let owner = if state.unrelated.contains(name) {
            Owner::NotLoam
        } else {
            match state.container_owners.get(name).cloned().flatten() {
                Some(id) => Owner::Workspace(id),
                None => Owner::Unlabelled,
            }
        };
        Ok(ContainerOwner { id, owner })
    }

    fn restart(&self, owned: &OwnedContainer) -> Result<(), RuntimeError> {
        let mut state = self.reach()?;
        if state.hold_stops {
            state.held_stops += 1;
            self.wake.notify_all();
            while state.hold_stops {
                state = self
                    .wake
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            state.held_stops -= 1;
        }
        if state.hold_next_stop && state.stops_before_hold > 0 {
            state.stops_before_hold -= 1;
        } else if state.hold_next_stop {
            state.hold_next_stop = false;
            state.next_stop_held = true;
            self.wake.notify_all();
            while state.next_stop_held {
                state = self
                    .wake
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
        }
        if state.away_on_stop {
            state.away_on_stop = false;
            state.version = None;
            state.unreachable = Some("the connection to the runtime was lost".to_owned());
            return Err(RuntimeError::new("the connection to the runtime was lost"));
        }
        if state.stops_to_drop > 0 {
            state.stops_to_drop -= 1;
            return Err(RuntimeError::new("the connection to the runtime was reset"));
        }
        if let Some(message) = &state.stop_error {
            return Err(RuntimeError::new(message.clone()));
        }
        if state.removed_on_stop {
            state.removed_on_stop = false;
            state.containers.retain(|_, found| found.id != owned.id());
            drop(state);
            self.wake.notify_all();
            return Err(RuntimeError::removing(format!(
                "`docker restart -t 0 {}` exited with exit status: 1: Error response from daemon: Cannot restart container {}: container is marked for removal and cannot be started",
                owned.id(),
                owned.id()
            )));
        }
        // By the inspected id, found after any hold above: a container made at the name since
        // the inspection is another, with an id of its own.
        let Some(container) = state
            .containers
            .iter()
            .find(|(_, found)| found.id == owned.id())
            .map(|(name, _)| name.clone())
        else {
            return Err(RuntimeError::missing(format!(
                "no such container: {}",
                owned.id()
            )));
        };
        let container = container.as_str();
        if state.vanish_on_stop {
            state.vanish_on_stop = false;
            state.containers.remove(container);
        }
        let Some(found) = state.containers.get_mut(container) else {
            return Err(RuntimeError::missing(format!(
                "no such container: {container}"
            )));
        };
        found.stops += 1;
        // A restart from outside starts a stopped container again, with nothing running in it.
        found.down = false;
        found.running = 0;
        found.commands.clear();
        state.stopped.push(container.to_owned());
        drop(state);
        self.wake.notify_all();
        Ok(())
    }

    fn halt(&self, owned: &OwnedContainer) -> Result<(), RuntimeError> {
        let mut state = self.reach()?;
        if let Some(message) = &state.stop_error {
            return Err(RuntimeError::new(message.clone()));
        }
        let Some(container) = state
            .containers
            .iter()
            .find(|(_, found)| found.id == owned.id())
            .map(|(name, _)| name.clone())
        else {
            return Err(RuntimeError::missing(format!(
                "no such container: {}",
                owned.id()
            )));
        };
        if state.vanish_on_stop {
            state.vanish_on_stop = false;
            state.containers.remove(&container);
        }
        let Some(found) = state.containers.get_mut(&container) else {
            return Err(RuntimeError::missing(format!(
                "no such container: {container}"
            )));
        };
        found.stops += 1;
        found.down = true;
        found.running = 0;
        found.commands.clear();
        state.halted.push(container);
        drop(state);
        self.wake.notify_all();
        Ok(())
    }

    fn open_relay(&self, container: &str) -> Result<RelayIo, RuntimeError> {
        let mut state = self.reach()?;
        if let Some(message) = &state.relay_error {
            return Err(RuntimeError::new(message.clone()));
        }
        if !state.containers.contains_key(container) {
            return Err(RuntimeError::new(format!("no such container: {container}")));
        }
        let (mut io, relay) = network::open()?;
        if let Some(RelayStopHook(hook)) = state.relay_stop_hook.clone() {
            let stop = io.stop;
            io.stop = Box::new(move || {
                stop();
                hook();
            });
        }
        state.relays.insert(container.to_owned(), relay);
        Ok(io)
    }

    fn open_relay_at(&self, container: &str, port: u16) -> Result<RelayIo, RuntimeError> {
        let mut state = self.reach()?;
        if let Some(message) = &state.relay_error {
            return Err(RuntimeError::new(message.clone()));
        }
        if !state.containers.contains_key(container) {
            return Err(RuntimeError::new(format!("no such container: {container}")));
        }
        let (io, relay) = network::open_at(port)?;
        state.relays.insert(container.to_owned(), relay);
        state.relay_ports.push((container.to_owned(), port));
        Ok(io)
    }

    fn step_running(
        &self,
        container: &str,
        run: &str,
        label: &str,
    ) -> Result<Option<RunningStep>, RuntimeError> {
        let state = self.reach()?;
        if !state.containers.contains_key(container) {
            return Err(RuntimeError::missing(format!(
                "no such container: {container}"
            )));
        }
        Ok(state
            .still_running
            .get(&(container.to_owned(), run.to_owned(), label.to_owned()))
            .map(|(running, _)| running.clone()))
    }

    /// A step the fake kept a code of, or one still running, wrote `<label> output` in the
    /// machine; one still running ends once followed, with the code it was given.
    fn follow_step(
        &self,
        container: &str,
        run: &str,
        label: &str,
        log: &Path,
        timeout: Duration,
    ) -> Result<StepExit, RuntimeError> {
        let mut state = self.reach()?;
        if !state.containers.contains_key(container) {
            return Err(RuntimeError::new(format!("no such container: {container}")));
        }
        state
            .followed
            .push((container.to_owned(), label.to_owned(), timeout));
        if state.lost_outputs.contains(label) {
            return Err(RuntimeError::new(format!(
                "`--wait` exited with exit status: 3: no output of `{label}` is kept"
            )));
        }
        let key = (container.to_owned(), run.to_owned());
        let running =
            state
                .still_running
                .remove(&(container.to_owned(), run.to_owned(), label.to_owned()));
        let followed_on = running.is_some();
        if let Some((_, Some(code))) = running {
            state
                .kept
                .entry(key.clone())
                .or_default()
                .insert(label.to_owned(), code);
        }
        let code = state
            .kept
            .get(&key)
            .and_then(|kept| kept.get(label))
            .copied();
        if code.is_none() && label != CHECKOUT_LABEL && !followed_on {
            return Err(RuntimeError::new(format!(
                "step `{label}` and its output are gone"
            )));
        }
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log)
            .map_err(|error| RuntimeError::new(error.to_string()))?;
        std::io::Write::write_all(&mut file, format!("{label} output\n").as_bytes())
            .map_err(|error| RuntimeError::new(error.to_string()))?;
        Ok(StepExit {
            code,
            timed_out: false,
            duration: Duration::ZERO,
            stop_error: None,
        })
    }

    fn copy_in(&self, container: &str, source: &Path, target: &str) -> Result<(), RuntimeError> {
        let mut state = self.reach()?;
        if let Some(message) = &state.copy_error {
            return Err(RuntimeError::new(message.clone()));
        }
        if !state.containers.contains_key(container) {
            return Err(RuntimeError::new(format!("no such container: {container}")));
        }
        if !source.is_file() {
            return Err(RuntimeError::new(format!(
                "{} is not a file",
                source.display()
            )));
        }
        state
            .copied_in
            .push((container.to_owned(), target.to_owned()));
        Ok(())
    }

    /// The checkout's files are the head's, each of its size; a path the head does not hold is
    /// missing. A copied file holds its size in `x`s.
    fn copy_out(
        &self,
        container: &str,
        _root: &str,
        path: &str,
        target: &Path,
        max_bytes: u64,
    ) -> Result<Copied, RuntimeError> {
        let state = self.reach()?;
        let found = state
            .containers
            .get(container)
            .ok_or_else(|| RuntimeError::new(format!("no such container: {container}")))?;
        let size = found
            .head
            .as_ref()
            .and_then(|head| state.files.get(head))
            .and_then(|files| files.get(path))
            .copied();
        let text = found
            .head
            .as_ref()
            .and_then(|head| state.texts.get(&(head.clone(), path.to_owned())))
            .cloned();
        drop(state);
        let Some(size) = size else {
            return Ok(Copied::Omitted {
                reason: Omission::Missing,
                bytes: None,
            });
        };
        if size > max_bytes {
            return Ok(Copied::Omitted {
                reason: Omission::TooLarge,
                bytes: Some(size),
            });
        }
        let bytes = text.map_or_else(
            || vec![b'x'; usize::try_from(size).unwrap()],
            String::into_bytes,
        );
        std::fs::write(target, &bytes).map_err(|error| RuntimeError::new(error.to_string()))?;
        use sha2::Digest;
        Ok(Copied::File {
            bytes: size,
            sha256: loam_os_host::runtime::hex(&sha2::Sha256::digest(&bytes)),
        })
    }

    fn usage(&self, container: &str) -> Result<Usage, RuntimeError> {
        let state = self.reach()?;
        let found = state
            .containers
            .get(container)
            .ok_or_else(|| RuntimeError::new(format!("no such container: {container}")))?;
        Ok(Usage {
            memory_bytes: found.memory_bytes,
            cpu_percent: 0.0,
        })
    }

    /// The data disk holds what the runtime holds by name and its own; a machine uses its
    /// container's layer and its volumes.
    fn disk_usage(&self, machine: Option<&MachineDisk>) -> Result<DiskUsage, RuntimeError> {
        // As slow as the labelled measure, when one is set: a cold `system df` is either.
        let delay = {
            let mut state = self.reach()?;
            state.usage_calls += 1;
            state.disk_delay
        };
        if let Some(delay) = delay {
            std::thread::sleep(delay);
        }
        let mut state = self.reach()?;
        if state.hold_disk_usage {
            state.held_disk_usage += 1;
            self.wake.notify_all();
            while state.hold_disk_usage {
                state = self
                    .wake
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            state.held_disk_usage -= 1;
            self.wake.notify_all();
        }
        if let Some(message) = &state.usage_error {
            return Err(RuntimeError::new(message.clone()));
        }
        let used = state
            .sizes
            .values()
            .sum::<u64>()
            .saturating_add(state.disk_other);
        let machine_bytes = match machine {
            None => None,
            Some(machine) => {
                if !state.containers.contains_key(&machine.container) {
                    return Err(RuntimeError::new(format!(
                        "no such container: {}",
                        machine.container
                    )));
                }
                let size = |name: &String| state.sizes.get(name).copied().unwrap_or(0);
                let vol_delta = |name: &String| {
                    size(name).saturating_sub(machine.baselines.get(name).copied().unwrap_or(0))
                };
                Some(size(&machine.container) + machine.volumes.iter().map(vol_delta).sum::<u64>())
            }
        };
        let machine_error = machine.and(state.machine_disk_error.clone());
        let usage = DiskUsage {
            used_bytes: used,
            available_bytes: state.disk_size.map(|size| size.saturating_sub(used)),
            machine_bytes: machine_bytes.filter(|_| machine_error.is_none()),
            machine_error,
            unmeasured: state.unmeasured_disk.clone(),
        };
        state.usage_completed += 1;
        drop(state);
        self.wake.notify_all();
        Ok(usage)
    }

    /// Holds while [`Self::hold_trims`] is set, then counts the trim as done.
    fn trim(&self) -> Result<Option<u64>, RuntimeError> {
        let mut state = self.reach()?;
        state.active_trims += 1;
        state.max_concurrent_trims = state.max_concurrent_trims.max(state.active_trims);
        if state.hold_trims {
            if state.trim_permits == 0 {
                state.held_trims += 1;
                self.wake.notify_all();
                while state.hold_trims && state.trim_permits == 0 {
                    state = self
                        .wake
                        .wait(state)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                }
                state.held_trims -= 1;
            }
            if state.hold_trims {
                state.trim_permits -= 1;
            }
        }
        state.active_trims -= 1;
        state.trims += 1;
        self.wake.notify_all();
        Ok(Some(0))
    }

    fn memory(&self, container: &str) -> Result<Memory, RuntimeError> {
        let state = self.reach()?;
        let found = state
            .containers
            .get(container)
            .ok_or_else(|| RuntimeError::new(format!("no such container: {container}")))?;
        Ok(Memory {
            oom_kills: found.oom_kills,
            peak_bytes: Some(found.peak_bytes),
            anon_bytes: Some(found.anon_bytes),
        })
    }

    fn process_count(&self, container: &str) -> Result<u64, RuntimeError> {
        let state = self.reach()?;
        let found = state
            .containers
            .get(container)
            .ok_or_else(|| RuntimeError::new(format!("no such container: {container}")))?;
        Ok(found.running)
    }

    fn processes(&self, container: &str) -> Result<Vec<Process>, RuntimeError> {
        let mut state = self.reach()?;
        state.listings += 1;
        // By name or by id, as `docker top` takes either: an id names only the container it was
        // given to, so one made later at the same name does not answer to it.
        let name = if state.containers.contains_key(container) {
            container.to_owned()
        } else {
            state
                .containers
                .iter()
                .find(|(_, found)| found.id == container)
                .map(|(name, _)| name.clone())
                .ok_or_else(|| RuntimeError::missing(format!("no such container: {container}")))?
        };
        let container = name.as_str();
        let found = &state.containers[container];
        let mut listed: Vec<Process> = found
            .commands
            .iter()
            .zip(100..)
            .map(|(command, pid)| Process {
                pid,
                command: command.clone(),
                cpu_percent: 99.5,
                memory_bytes: found.memory_bytes,
                elapsed_seconds: Some(0),
            })
            .collect();
        listed.extend(state.processes.get(container).cloned().unwrap_or_default());
        Ok(listed)
    }

    fn disk(&self) -> Result<Disk, RuntimeError> {
        let delay = {
            let mut state = self.reach()?;
            state.disk_calls += 1;
            state.disk_delay
        };
        if let Some(delay) = delay {
            std::thread::sleep(delay);
        }
        let mut state = self.reach()?;
        if state.hold_disk {
            state.held_disk += 1;
            self.wake.notify_all();
            while state.hold_disk {
                state = self
                    .wake
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            state.held_disk -= 1;
            self.wake.notify_all();
        }
        let size = |name: &String| state.sizes.get(name).copied().unwrap_or(0);
        let disk = Disk {
            volumes: state
                .volumes
                .keys()
                .map(|name| (name.clone(), size(name)))
                .collect(),
            containers: state
                .containers
                .keys()
                .map(|name| (name.clone(), size(name)))
                .collect(),
        };
        state.disk_completed += 1;
        drop(state);
        self.wake.notify_all();
        Ok(disk)
    }

    fn supports_checkpoints(&self) -> bool {
        self.kind != "podman"
    }

    fn create_checkpoint(&self, spec: &CheckpointSpec) -> Result<CheckpointCreated, RuntimeError> {
        if !self.supports_checkpoints() {
            return Err(RuntimeError::unsupported(format!(
                "the {} runtime keeps no checkpoint",
                self.kind
            )));
        }
        let mut state = self.reach()?;
        if state.hold_checkpoint_copies {
            let helper = loam_os_host::runtime::checkpoint_helper_name("create", &spec.checkpoint);
            state
                .containers
                .insert(helper.clone(), FakeContainer::new(&spec.checkpoint));
            state
                .container_owners
                .insert(helper.clone(), Some(spec.host.clone()));
            if let Some(dispatch) = &spec.made_by {
                state.made_by.insert(helper.clone(), dispatch.clone());
            }
            state.held_checkpoint_copies += 1;
            self.wake.notify_all();
            let deadline = Instant::now() + Duration::from_secs(30);
            let mut timed_out = false;
            while state.hold_checkpoint_copies {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    timed_out = true;
                    break;
                };
                let (guard, result) = self
                    .wake
                    .wait_timeout(state, remaining)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                state = guard;
                if result.timed_out() && state.hold_checkpoint_copies {
                    timed_out = true;
                    break;
                }
            }
            state.held_checkpoint_copies -= 1;
            state.containers.remove(&helper);
            state.container_owners.remove(&helper);
            state.made_by.remove(&helper);
            if timed_out {
                return Err(RuntimeError::new("checkpoint copy hold timed out"));
            }
        }
        if let Some(message) = &state.checkpoint_copy_error {
            return Err(RuntimeError::new(message.clone()));
        }
        if spec.mounts.is_empty() {
            return Err(RuntimeError::new("a checkpoint names no mounts"));
        }
        let source_stopped = spec
            .mounts
            .first()
            .and_then(|mount| state.volumes.get(&mount.source))
            .map(|machine_id| loam_os_host::runtime::container_name(machine_id))
            .and_then(|container| state.containers.get(&container))
            .is_some_and(|found| found.down);
        state
            .checkpoint_copies
            .push((spec.checkpoint.clone(), source_stopped));
        for mount in &spec.mounts {
            if !state.volumes.contains_key(&mount.source) {
                return Err(RuntimeError::missing(format!(
                    "no such volume: {}",
                    mount.source
                )));
            }
            if !owned(&state.volume_owners, &mount.source, &spec.host) {
                return Err(RuntimeError::foreign(format!(
                    "volume `{}` is not this workspace's",
                    mount.source
                )));
            }
            if state.volumes.contains_key(&mount.target)
                && !owned(&state.volume_owners, &mount.target, &spec.host)
            {
                return Err(RuntimeError::foreign(format!(
                    "volume `{}` exists and is not this workspace's",
                    mount.target
                )));
            }
        }
        use sha2::Digest;
        let mut hasher = sha2::Sha256::new();
        let mut total_bytes: u64 = 0;
        let mut mount_bytes = BTreeMap::new();
        let mut sorted_mounts = spec.mounts.clone();
        sorted_mounts.sort_by(|a, b| a.mount.cmp(&b.mount));
        for mount in &sorted_mounts {
            let size = state.sizes.get(&mount.source).copied().unwrap_or(0);
            let files = state
                .volume_contents
                .get(&mount.source)
                .cloned()
                .unwrap_or_default();
            state
                .volumes
                .insert(mount.target.clone(), spec.checkpoint.clone());
            state
                .volume_owners
                .insert(mount.target.clone(), Some(spec.host.clone()));
            if let Some(dispatch) = &spec.made_by {
                state.made_by.insert(mount.target.clone(), dispatch.clone());
            }
            state.sizes.insert(mount.target.clone(), size);
            *state.made.entry(mount.target.clone()).or_default() += 1;
            hasher.update(mount.mount.as_bytes());
            hasher.update(b"\0");
            hasher.update(size.to_le_bytes());
            for (path, bytes) in &files {
                hasher.update(path.as_bytes());
                hasher.update(b"\0");
                hasher.update(bytes);
                hasher.update(b"\0");
            }
            if !files.is_empty() {
                state.volume_contents.insert(mount.target.clone(), files);
            }
            mount_bytes.insert(mount.mount.clone(), size);
            total_bytes = total_bytes.saturating_add(size);
        }
        let digest = format!("sha256:{}", loam_os_host::runtime::hex(&hasher.finalize()));
        Ok(CheckpointCreated {
            digest,
            size_bytes: total_bytes,
            mount_bytes,
        })
    }

    fn clone_checkpoint(&self, spec: &CloneCheckpointSpec) -> Result<(), RuntimeError> {
        if !self.supports_checkpoints() {
            return Err(RuntimeError::unsupported(format!(
                "the {} runtime keeps no checkpoint",
                self.kind
            )));
        }
        let mut state = self.reach()?;
        if spec.mounts.is_empty() {
            return Err(RuntimeError::new("a checkpoint clone names no mounts"));
        }
        for mount in &spec.mounts {
            if !state.volumes.contains_key(&mount.source) {
                return Err(RuntimeError::missing(format!(
                    "no such volume: {}",
                    mount.source
                )));
            }
            if !owned(&state.volume_owners, &mount.source, &spec.host) {
                return Err(RuntimeError::foreign(format!(
                    "volume `{}` is not this workspace's",
                    mount.source
                )));
            }
            if state.volumes.contains_key(&mount.target)
                && !owned(&state.volume_owners, &mount.target, &spec.host)
            {
                return Err(RuntimeError::foreign(format!(
                    "volume `{}` exists and is not this workspace's",
                    mount.target
                )));
            }
        }
        for mount in &spec.mounts {
            let size = state.sizes.get(&mount.source).copied().unwrap_or(0);
            let files = state
                .volume_contents
                .get(&mount.source)
                .cloned()
                .unwrap_or_default();
            state
                .volumes
                .insert(mount.target.clone(), spec.machine.clone());
            state
                .volume_owners
                .insert(mount.target.clone(), Some(spec.host.clone()));
            if let Some(dispatch) = &spec.made_by {
                state.made_by.insert(mount.target.clone(), dispatch.clone());
            }
            state.sizes.insert(mount.target.clone(), size);
            *state.made.entry(mount.target.clone()).or_default() += 1;
            if !files.is_empty() {
                state.volume_contents.insert(mount.target.clone(), files);
            }
        }
        Ok(())
    }

    fn remove_checkpoint(&self, volumes: &[String], host: &str) -> Result<bool, RuntimeError> {
        if !self.supports_checkpoints() {
            return Err(RuntimeError::unsupported(format!(
                "the {} runtime keeps no checkpoint",
                self.kind
            )));
        }
        let mut removed = false;
        for volume in volumes {
            if self.remove_volume(volume, host)? {
                removed = true;
            }
        }
        Ok(removed)
    }
}

/// A repository's commits: its branches and the commits it holds.
#[derive(Debug, Default)]
struct Repository {
    branches: BTreeMap<String, String>,
    commits: BTreeSet<String>,
}

/// The repositories' configured sources, as a fixture's `branches` and `heads` say.
#[derive(Default)]
pub(crate) struct FakeSource {
    repositories: Mutex<BTreeMap<String, Repository>>,
    prepared: Mutex<Vec<(String, String, String)>>,
    /// The commits each repository's mirror keeps, as `prepare` fetched them.
    mirrored: Mutex<BTreeMap<String, BTreeSet<String>>>,
    /// Why pruning the mirrors fails, when it does.
    prune_error: Mutex<Option<String>>,
    /// Run once at the start of the next prune of a mirror, before it reads what to keep.
    before_prune: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// How long a prune of each mirror takes, where it is slow.
    slow_prunes: Mutex<BTreeMap<String, Duration>>,
    /// Mirrors whose every prune fails, after the delay given.
    failing_prunes: Mutex<BTreeMap<String, Duration>>,
    /// `(repository, ancestor, descendant)` pairs explicitly marked NOT an ancestor (for testing
    /// warm-start cold fallback).
    non_ancestors: Mutex<BTreeSet<(String, String, String)>>,
}

impl std::fmt::Debug for FakeSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakeSource").finish_non_exhaustive()
    }
}

impl FakeSource {
    /// Every run the mirror fetched, as `(repository, head, base)`.
    pub(crate) fn prepared(&self) -> Vec<(String, String, String)> {
        locked(&self.prepared).clone()
    }

    /// The commits `repository`'s mirror keeps.
    pub(crate) fn mirror_commits(&self, repository: &str) -> BTreeSet<String> {
        locked(&self.mirrored)
            .get(repository)
            .cloned()
            .unwrap_or_default()
    }

    /// `repository`'s mirror keeps `commit`, as a fetch would have left it.
    pub(crate) fn mirror(&self, repository: &str, commit: &str) {
        locked(&self.mirrored)
            .entry(repository.to_owned())
            .or_default()
            .insert(commit.to_owned());
    }

    /// Run `then` at the start of the next prune of a mirror, before it reads what to keep: a run
    /// admitted and fetched after the prune's snapshot of the records.
    pub(crate) fn before_next_prune(&self, then: impl FnOnce() + Send + 'static) {
        *locked(&self.before_prune) = Some(Box::new(then));
    }

    /// Make every prune of `repository`'s mirror take `delay`, then fail.
    pub(crate) fn fail_prune_of(&self, repository: &str, delay: Duration) {
        locked(&self.failing_prunes).insert(repository.to_owned(), delay);
    }

    /// Make every prune of `repository`'s mirror take `delay`.
    pub(crate) fn slow_prune(&self, repository: &str, delay: Duration) {
        locked(&self.slow_prunes).insert(repository.to_owned(), delay);
    }

    /// Make every prune of the mirrors fail with `message`, or answer again with `None`.
    pub(crate) fn fail_prunes(&self, message: Option<&str>) {
        *locked(&self.prune_error) = message.map(str::to_owned);
    }
}

/// The tree a fake head has: its id read backwards, so it is a commit id's shape.
pub(crate) fn tree_of(head: &str) -> String {
    head.chars().rev().collect()
}

impl FakeSource {
    /// `repository`'s `branch` points at `commit`, which it holds.
    pub(crate) fn branch(&self, repository: &str, branch: &str, commit: &str) {
        let mut repositories = locked(&self.repositories);
        let entry = repositories.entry(repository.to_owned()).or_default();
        entry.branches.insert(branch.to_owned(), commit.to_owned());
        entry.commits.insert(commit.to_owned());
    }

    /// `repository` holds `commit`.
    pub(crate) fn commit(&self, repository: &str, commit: &str) {
        locked(&self.repositories)
            .entry(repository.to_owned())
            .or_default()
            .commits
            .insert(commit.to_owned());
    }

    /// Record that `ancestor` is NOT an ancestor of `descendant` in `repository`.
    pub(crate) fn set_not_ancestor(&self, repository: &str, ancestor: &str, descendant: &str) {
        locked(&self.non_ancestors).insert((
            repository.to_owned(),
            ancestor.to_owned(),
            descendant.to_owned(),
        ));
    }
}

impl Source for FakeSource {
    fn branch_head(&self, repository: &str, branch: &str) -> Result<Option<String>, SourceError> {
        let repositories = locked(&self.repositories);
        let found = repositories
            .get(repository)
            .ok_or_else(|| SourceError::new(format!("no source for `{repository}`")))?;
        Ok(found.branches.get(branch).cloned())
    }

    fn contains(&self, repository: &str, commit: &str) -> Result<bool, SourceError> {
        let repositories = locked(&self.repositories);
        let found = repositories
            .get(repository)
            .ok_or_else(|| SourceError::new(format!("no source for `{repository}`")))?;
        Ok(found.commits.contains(commit))
    }

    fn prepare(
        &self,
        repository: &str,
        head: &str,
        base: &str,
        _branch: &str,
        bundle: &Path,
    ) -> Result<Prepared, SourceError> {
        for commit in [head, base] {
            if !self.contains(repository, commit)? {
                return Err(SourceError::new(format!("the source has no {commit}")));
            }
        }
        std::fs::write(bundle, format!("{head}\n{base}\n"))
            .map_err(|error| SourceError::new(error.to_string()))?;
        locked(&self.prepared).push((repository.to_owned(), head.to_owned(), base.to_owned()));
        self.mirror(repository, head);
        self.mirror(repository, base);
        Ok(Prepared {
            tree: tree_of(head),
        })
    }

    fn tree(&self, repository: &str, commit: &str) -> Result<String, SourceError> {
        if !self.contains(repository, commit)? {
            return Err(SourceError::new(format!("the source has no {commit}")));
        }
        Ok(tree_of(commit))
    }

    fn prune_commits(
        &self,
        repository: &str,
        keep: &dyn Fn() -> Result<BTreeSet<String>, String>,
        dry_run: bool,
    ) -> Result<usize, SourceError> {
        if let Some(message) = locked(&self.prune_error).clone() {
            return Err(SourceError::new(message));
        }
        let failing = locked(&self.failing_prunes).get(repository).copied();
        if let Some(delay) = failing {
            std::thread::sleep(delay);
            return Err(SourceError::new(format!(
                "the mirror of {repository} is locked"
            )));
        }
        let delay = locked(&self.slow_prunes).get(repository).copied();
        if let Some(delay) = delay {
            std::thread::sleep(delay);
        }
        // What happens between the prune's snapshot and its taking the mirror's lock.
        let before = locked(&self.before_prune).take();
        if let Some(before) = before {
            before();
        }
        // The fake's mirror lock: what `keep` answers is read while it is held.
        let mut mirrored = locked(&self.mirrored);
        let keep = keep().map_err(SourceError::new)?;
        let keep = &keep;
        let Some(commits) = mirrored.get_mut(repository) else {
            return Ok(0);
        };
        let unnamed: Vec<String> = commits.difference(keep).cloned().collect();
        if !dry_run {
            for commit in &unnamed {
                commits.remove(commit);
            }
        }
        Ok(unnamed.len())
    }

    fn mirrored(&self) -> Result<Vec<String>, SourceError> {
        Ok(locked(&self.mirrored).keys().cloned().collect())
    }

    fn is_ancestor(
        &self,
        repository: &str,
        ancestor: &str,
        descendant: &str,
    ) -> Result<bool, SourceError> {
        if ancestor == descendant {
            return Ok(true);
        }
        Ok(!locked(&self.non_ancestors).contains(&(
            repository.to_owned(),
            ancestor.to_owned(),
            descendant.to_owned(),
        )))
    }
}

#[derive(Debug, Default)]
struct RecordsState {
    machines: BTreeMap<String, MachineRecord>,
    runs: BTreeMap<String, RunRecord>,
    checkpoints: BTreeMap<String, CheckpointRecord>,
    unreadable: Option<String>,
    unwritable: Option<String>,
    runs_unwritable: Option<String>,
    machines_unreadable: Option<String>,
    machines_unwritable: Option<String>,
}

/// The host's records in memory, seeded by a test and made unreadable on demand.
#[derive(Default)]
pub(crate) struct MemoryRecords {
    state: Mutex<RecordsState>,
    /// Run once just after the next run's record is removed.
    after_run_removal: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

impl std::fmt::Debug for MemoryRecords {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MemoryRecords").finish_non_exhaustive()
    }
}

impl MemoryRecords {
    /// Run `then` just after the next run's record is removed.
    pub(crate) fn after_next_run_removal(&self, then: impl FnOnce() + Send + 'static) {
        *locked(&self.after_run_removal) = Some(Box::new(then));
    }

    /// Make every read and write fail with `message`, or answer again with `None`.
    pub(crate) fn set_unreadable(&self, message: Option<&str>) {
        locked(&self.state).unreadable = message.map(str::to_owned);
    }

    /// Make every write fail with `message` while reads still answer, or take writes again with
    /// `None`.
    pub(crate) fn set_unwritable(&self, message: Option<&str>) {
        locked(&self.state).unwritable = message.map(str::to_owned);
    }

    /// Make every read of one machine's record fail with `message` while the rest answer, or
    /// answer again with `None`.
    pub(crate) fn set_machines_unreadable(&self, message: Option<&str>) {
        locked(&self.state).machines_unreadable = message.map(str::to_owned);
    }

    /// Make every machine write fail with `message` while run writes still succeed, or take them
    /// again with `None`.
    pub(crate) fn set_machines_unwritable(&self, message: Option<&str>) {
        locked(&self.state).machines_unwritable = message.map(str::to_owned);
    }

    /// Make every run write fail with `message` while machine writes still succeed, or take them
    /// again with `None`.
    pub(crate) fn set_runs_unwritable(&self, message: Option<&str>) {
        locked(&self.state).runs_unwritable = message.map(str::to_owned);
    }

    /// A copy of what the records hold, with none of their failures: what a new host process
    /// reads from the same disk.
    pub(crate) fn snapshot(&self) -> Self {
        let state = locked(&self.state);
        Self {
            state: Mutex::new(RecordsState {
                machines: state.machines.clone(),
                runs: state.runs.clone(),
                checkpoints: state.checkpoints.clone(),
                ..RecordsState::default()
            }),
            after_run_removal: Mutex::default(),
        }
    }

    fn write(&self) -> Result<std::sync::MutexGuard<'_, RecordsState>, RecordsError> {
        let state = self.open()?;
        match &state.unwritable {
            Some(message) => Err(RecordsError::new(message.clone())),
            None => Ok(state),
        }
    }

    fn open(&self) -> Result<std::sync::MutexGuard<'_, RecordsState>, RecordsError> {
        let state = locked(&self.state);
        match &state.unreadable {
            Some(message) => Err(RecordsError::new(message.clone())),
            None => Ok(state),
        }
    }
}

impl Records for MemoryRecords {
    fn machines(&self) -> Result<Vec<MachineRecord>, RecordsError> {
        Ok(self.open()?.machines.values().cloned().collect())
    }

    fn machine(&self, id: &str) -> Result<Option<MachineRecord>, RecordsError> {
        let state = self.open()?;
        if let Some(message) = &state.machines_unreadable {
            return Err(RecordsError::new(message.clone()));
        }
        Ok(state.machines.get(id).cloned())
    }

    fn put_machine(&self, record: &MachineRecord) -> Result<(), RecordsError> {
        let mut state = self.write()?;
        if let Some(message) = &state.machines_unwritable {
            return Err(RecordsError::new(message.clone()));
        }
        state.machines.insert(record.id.clone(), record.clone());
        Ok(())
    }

    fn runs(&self) -> Result<Vec<RunRecord>, RecordsError> {
        Ok(self.open()?.runs.values().cloned().collect())
    }

    fn machine_runs(&self, machine: &str) -> Result<Vec<RunRecord>, RecordsError> {
        Ok(self
            .open()?
            .runs
            .values()
            .filter(|run| run.machine == machine)
            .cloned()
            .collect())
    }

    fn active_machine_runs(&self, machine: &str) -> Result<Vec<RunRecord>, RecordsError> {
        Ok(self
            .open()?
            .runs
            .values()
            .filter(|run| run.machine == machine && loam_os_host::records::is_policy_active(run))
            .cloned()
            .collect())
    }

    fn run(&self, id: &str) -> Result<Option<RunRecord>, RecordsError> {
        Ok(self.open()?.runs.get(id).cloned())
    }

    fn put_run(&self, record: &RunRecord) -> Result<(), RecordsError> {
        let mut state = self.write()?;
        if let Some(message) = &state.runs_unwritable {
            return Err(RecordsError::new(message.clone()));
        }
        state.runs.insert(record.id.clone(), record.clone());
        Ok(())
    }

    fn remove_run(&self, id: &str) -> Result<bool, RecordsError> {
        let removed = {
            let mut state = self.write()?;
            if let Some(message) = &state.runs_unwritable {
                return Err(RecordsError::new(message.clone()));
            }
            // As `FileRecords`: a policy-active run is never removed.
            if state
                .runs
                .get(id)
                .is_some_and(loam_os_host::records::is_policy_active)
            {
                return Err(RecordsError::new(format!("the run `{id}` is still active")));
            }
            state.runs.remove(id).is_some()
        };
        let hook = locked(&self.after_run_removal).take();
        if let Some(hook) = hook {
            hook();
        }
        Ok(removed)
    }

    fn remove_machine(&self, id: &str) -> Result<bool, RecordsError> {
        Ok(self.write()?.machines.remove(id).is_some())
    }

    fn checkpoints(&self) -> Result<Vec<CheckpointRecord>, RecordsError> {
        Ok(self.open()?.checkpoints.values().cloned().collect())
    }

    fn checkpoint(&self, id: &str) -> Result<Option<CheckpointRecord>, RecordsError> {
        Ok(self.open()?.checkpoints.get(id).cloned())
    }

    fn put_checkpoint(&self, record: &CheckpointRecord) -> Result<(), RecordsError> {
        self.write()?
            .checkpoints
            .insert(record.id.clone(), record.clone());
        Ok(())
    }

    fn remove_checkpoint(&self, id: &str) -> Result<bool, RecordsError> {
        Ok(self.write()?.checkpoints.remove(id).is_some())
    }
}

#[derive(Debug, Default)]
struct StorageState {
    ahead: Vec<u8>,
    down: Option<String>,
}

/// The storage under Umbel's journal policies: the write-ahead file in memory, and a journal
/// that can be made unwritable, as a full disk or a locked file makes it. Cloning it gives a
/// handle on the same storage.
#[derive(Debug, Clone, Default)]
pub(crate) struct FlakyStorage {
    state: Arc<Mutex<StorageState>>,
}

impl FlakyStorage {
    /// Fail every write with `reason`, or take writes again with `None`.
    pub(crate) fn set_down(&self, reason: Option<&str>) {
        locked(&self.state).down = reason.map(str::to_owned);
    }

    /// Put `records` in the write-ahead file, one line each: what an earlier host left there.
    pub(crate) fn hold_ahead(&self, records: &[serde_json::Value]) {
        let mut state = locked(&self.state);
        for record in records {
            state.ahead.extend_from_slice(record.to_string().as_bytes());
            state.ahead.push(b'\n');
        }
    }

    /// The write-ahead file's records, one JSON value per line.
    pub(crate) fn ahead(&self) -> Vec<serde_json::Value> {
        String::from_utf8_lossy(&locked(&self.state).ahead)
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect()
    }

    fn check(&self) -> io::Result<()> {
        match &locked(&self.state).down {
            Some(reason) => Err(io::Error::other(reason.clone())),
            None => Ok(()),
        }
    }
}

impl JournalStorage for FlakyStorage {
    fn append_ahead(&self, line: &[u8]) -> io::Result<()> {
        self.check()?;
        locked(&self.state).ahead.extend_from_slice(line);
        Ok(())
    }

    fn read_ahead(&self) -> io::Result<Vec<u8>> {
        Ok(locked(&self.state).ahead.clone())
    }

    fn check_ahead(&self) -> io::Result<()> {
        self.check()
    }

    fn check_journal(&self) -> io::Result<()> {
        self.check()
    }
}
