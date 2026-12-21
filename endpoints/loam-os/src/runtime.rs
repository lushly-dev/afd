//! The container runtime, behind a trait: the Docker or Podman command line on a host. The fake
//! the tests drive lives in the unit's test tree, so the shipped binary has none.
//!
//! The host labels everything it makes with [`LABEL`], whose value is the machine's id, so it
//! counts and later removes only that, and never touches anything else on a shared runtime.
//!
//! Every value a caller gave (a step's arguments and environment) reaches the runtime's program
//! as an argument of its own, never through a shell. Everything else the host passes is the
//! operator's configuration or the host's own names.

use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

mod checkpoint;
mod copy;
mod error;
mod measure;
mod names;
mod parse;
mod relay;
mod step;

pub use checkpoint::{CheckpointCreated, CheckpointMount, CheckpointSpec, CloneCheckpointSpec};
pub use error::RuntimeError;
pub use names::{
    CACHE_LABEL, HOST_LABEL, LABEL, MADE_BY_LABEL, MOUNTS, SHARED_MOUNT, STEP_EXITS_LABEL,
    STEP_WAIT_LABEL, cache_volume_name, checkpoint_helper_name, checkpoint_volume_name,
    checkpoint_volumes, container_name, is_legacy_cache_volume, machine_volumes, volume_name,
};
pub use names::{
    CONTAINER_FOREIGN, CONTAINER_UNOWNED, ContainerOwner, OwnedContainer, Owner, SameStop,
    StopError, halt_owned, not_ours, stop_container, stop_owned, stop_same,
};
use names::{owned_by, unlabelled_value};
pub use parse::parse_size;
use parse::{parse_disk, parse_usage};
use step::STEP_CAPABILITIES;
#[cfg(test)]
use step::{parse_alive, parse_kept, valid_run_id, wrapping};

/// The most of a runtime's output the host reads from one call: its answers are a version, one
/// name per line, or one JSON document of disk use.
const MAX_OUTPUT_BYTES: u64 = 4 << 20;

/// The least time `disk` gets: `system df` reads every image, container and volume, and took 23.5 s
/// cold and 6.3 s warm on the Windows machine's Docker 29.9.3 (2026-11-27), past the 5 s default.
const DISK_TIMEOUT: Duration = Duration::from_secs(120);

/// The shared memory a machine gets: Chromium needs more than the runtime's 64 MB default (the
/// image runbook, docs/operations/loam-os-image.md).
const SHM_SIZE: &str = "2g";

/// What the runtime's standard error says when the object it was asked about does not exist:
/// Docker's "No such container", "No such object" and "no such volume", and Podman's "no
/// container with name or ID". Never a bare "no such", which a missing program or socket
/// ("No such file or directory") also says.
const MISSING: [&str; 4] = [
    "no such container",
    "no such object",
    "no such volume",
    "no container with name or id",
];

/// What the error line says when the container is already being removed: Docker's restart
/// refusal, and a second removal's ("removal of container ... is already in progress") (#4321).
const REMOVING: [&str; 2] = ["marked for removal", "is already in progress"];

/// What carries the host's label, by name, each list sorted: this workspace's own (its
/// [`HOST_LABEL`] is the workspace's id), and those of another workspace or of a host from before
/// the workspace's id, which no command touches.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Labelled {
    /// This workspace's labelled containers, running or not.
    pub containers: Vec<String>,
    /// This workspace's labelled volumes.
    pub volumes: Vec<String>,
    /// Labelled containers that are not this workspace's.
    pub other_containers: Vec<String>,
    /// Labelled volumes that are not this workspace's.
    pub other_volumes: Vec<String>,
    /// Of [`Self::other_containers`], those that carry no workspace's id at all: made by a host
    /// from before the id (M1 step 8), so possibly a machine this workspace's records own, which
    /// nothing may take as gone ([`crate::recover`]).
    pub unlabelled_containers: Vec<String>,
}

/// One volume mounted in a container.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mount {
    /// The volume's name.
    pub volume: String,
    /// Where it is mounted, an absolute path inside the container.
    pub target: String,
}

/// A machine's container, as the host asks for it. There is no field for a host path, a device,
/// a privilege, the host's network or an environment variable to pass through: those controls
/// are the absence of a field (the proposal's job 02).
#[derive(Debug, Clone, PartialEq)]
pub struct ContainerSpec {
    /// The container's name ([`container_name`]).
    pub name: String,
    /// The machine's id, the value of its [`LABEL`].
    pub machine: String,
    /// The workspace's id, the value of its [`HOST_LABEL`].
    pub host: String,
    /// The image, by digest (`<name>@sha256:<hex>`).
    pub image: String,
    /// Processors.
    pub cpus: f64,
    /// Memory, which is also the memory and swap together, so the machine cannot swap past it.
    pub memory_gb: f64,
    /// The volumes, each the host made for this machine.
    pub mounts: Vec<Mount>,
    /// The user steps run as, when not the image's own.
    pub user: Option<String>,
    /// The dispatch id of the `machine-create` that makes it, as its [`MADE_BY_LABEL`].
    pub made_by: Option<String>,
}

/// One step to run in a machine: an argument list, never a shell line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepSpec {
    /// The run it is a step of: where the step wrapper keeps its code ([`STEP`]).
    pub run: String,
    /// Its label: the caller's, or [`CHECKOUT_LABEL`] for the host's own checkout. The step
    /// wrapper keeps its code under it, and the runtime passes it nowhere else.
    pub label: String,
    /// The program and its arguments.
    pub args: Vec<String>,
    /// Environment added for this step only.
    pub env: BTreeMap<String, String>,
    /// The working directory inside the container, when not the image's own.
    pub workdir: Option<String>,
    /// How long the step may run before its `exec` is ended; what it left in the container is
    /// the caller's to stop ([`stop_container`]).
    pub timeout: Duration,
}

/// The label of the commands the host runs in a machine before its first step, to check out the
/// run's commits from the bundle it copied in. A caller's label cannot take it: labels are
/// lowercase words (`schemas/run-start.input.json`).
pub const CHECKOUT_LABEL: &str = "loam-os:checkout";

pub use crate::outputs::{Copied, Omission, hex};
use crate::outputs::{judge_path, path_prefixes, untar_one};

/// The relay in the session image (`image/relay.mjs`), by its path, where only root writes.
pub const RELAY: &str = "/usr/local/lib/loam-os/relay.mjs";

/// Node in the session image, by its path: never through `PATH`, whose first directories the
/// machine's user owns.
pub const NODE: &str = "/usr/local/bin/node";

pub use relay::{RelayIo, relay_args};
pub use step::{STEP, STEP_EXITS, STEP_OUTPUTS};

/// The user the relay runs as: `nobody`, not the steps' user, so a step can neither stop it nor
/// read its memory.
pub const RELAY_USER: &str = "65534:65534";

/// How a step ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepExit {
    /// The exit code, `None` when the step was killed at its timeout or by a signal.
    pub code: Option<i32>,
    /// Whether the step ran past its timeout.
    pub timed_out: bool,
    /// How long it ran.
    pub duration: Duration,
    /// Why its processes could not be stopped at its timeout, when a runtime that stops them
    /// itself could not. [`CliRuntime`] leaves the stop to its caller, and answers `None`.
    pub stop_error: Option<String>,
}

/// A step still running in a machine that a restarted host found ([`Runtime::step_running`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningStep {
    /// How long it has run, by the machine's clock.
    pub elapsed: Duration,
    /// The port of the relay it was told to reach the host's proxy through, when it was given a
    /// network.
    pub proxy_port: Option<u16>,
}

/// What a machine uses now, as the runtime reports it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Usage {
    /// Memory in use, in bytes.
    pub memory_bytes: u64,
    /// Processor use, in percent of one processor.
    pub cpu_percent: f64,
}

/// The disk what carries the host's label uses, by name, in bytes: each volume, and each
/// container's writable layer.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Disk {
    /// Labelled volumes.
    pub volumes: BTreeMap<String, u64>,
    /// Labelled containers' writable layers.
    pub containers: BTreeMap<String, u64>,
}

impl Disk {
    /// Everything counted, in bytes.
    pub fn total(&self) -> u64 {
        self.volumes.values().chain(self.containers.values()).sum()
    }
}

/// A machine's objects, as the host measures the disk it uses: its container, whose writable
/// layer counts, and its volumes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineDisk {
    /// The container's name.
    pub container: String,
    /// Its private volumes' names (`work`, `build`, `downloads`).
    pub volumes: Vec<String>,
    /// A path inside the container on the runtime's data disk (its `work` mount), where a
    /// runtime with no virtual machine of its own reads that disk's use and free space.
    pub probe: String,
    /// Per-volume checkpoint byte baselines subtracted per volume so `size.diskGb` counts only the
    /// machine's own layer, not the checkpoint again (M2 step 4).
    pub baselines: BTreeMap<String, u64>,
}

/// The runtime's data disk, measured where its containers write: inside its virtual machine
/// when it has one, so a sparse disk file that has not been trimmed is never what is counted.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DiskUsage {
    /// What the data disk holds, in bytes: everything on it, the host's or not.
    pub used_bytes: u64,
    /// What is left on it, in bytes, when the runtime can say.
    pub available_bytes: Option<u64>,
    /// What the machine asked about uses, in bytes: its container's writable layer and its
    /// volumes. `None` when none was asked about, or when its measure failed.
    pub machine_bytes: Option<u64>,
    /// Why the machine's own measure failed, when it did: the data disk is still read.
    pub machine_error: Option<String>,
    /// The kinds of object the runtime gave no size for and the host could not measure another
    /// way, which `used_bytes` leaves out: it is then a lower bound. Docker 29.10 answers `-1B`
    /// for a kind it did not size (#4447). Empty when every kind was measured.
    pub unmeasured: Vec<String>,
}

/// What a machine's memory control group reports: how many times its processes were killed for
/// memory, and the most it has used.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Memory {
    /// Processes the kernel killed at the machine's memory limit since its container started.
    pub oom_kills: u64,
    /// The most memory it has used since its container started, in bytes, when the kernel
    /// reports it (`memory.peak`, Linux 5.19 and later). It counts the page cache, which a busy
    /// machine fills to its limit, so it says little of what the machine needed (#4524).
    pub peak_bytes: Option<u64>,
    /// What it uses now that the page cache does not cover, in bytes: anonymous and shared
    /// memory and the kernel's own for the group (`memory.stat`). `None` when the stats do not
    /// say.
    pub anon_bytes: Option<u64>,
}

/// One process in a machine, as the runtime's own process listing reports it from outside
/// (`top`). Its command line was written by the code under validation, so it is content.
#[derive(Debug, Clone, PartialEq)]
pub struct Process {
    /// Its id, as the runtime's host numbers it.
    pub pid: u64,
    /// Its whole command line.
    pub command: String,
    /// Processor use, in percent of one processor, over its life.
    pub cpu_percent: f64,
    /// Resident memory, in bytes.
    pub memory_bytes: u64,
    /// How long it has run, when the listing says in a form the host reads.
    pub elapsed_seconds: Option<u64>,
}

/// The virtual machine a runtime's engine runs in, when the host must measure and trim inside it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Vm {
    /// Colima's Lima virtual machine, reached with `colima ssh`, whose user has root through
    /// `sudo` without a password.
    Colima {
        /// The `colima` program.
        program: String,
        /// The Colima profile.
        profile: String,
    },
}

/// A container runtime the host drives.
///
/// Every method blocks until the runtime answers, bounded by the runtime's own timeout, except
/// [`Self::run_step`], which is bounded by the step's.
pub trait Runtime: Send + Sync {
    /// The runtime's kind, as `host-status` names it.
    fn kind(&self) -> &str;

    /// The runtime's server version.
    ///
    /// # Errors
    /// A [`RuntimeError`] when it does not answer.
    fn version(&self) -> Result<String, RuntimeError>;

    /// What carries the host's label, the workspace `host`'s apart from the rest.
    ///
    /// # Errors
    /// A [`RuntimeError`] when it does not answer.
    fn labelled(&self, host: &str) -> Result<Labelled, RuntimeError>;

    /// What `machine-create`'s call with dispatch id `dispatch` made in the workspace `host`: what
    /// carries that value of [`MADE_BY_LABEL`] and the workspace's [`HOST_LABEL`], so a rebuild
    /// never touches another workspace's objects even under the same dispatch id.
    ///
    /// # Errors
    /// A [`RuntimeError`] when it does not answer.
    fn made_by(&self, dispatch: &str, host: &str) -> Result<Labelled, RuntimeError>;

    /// Make the volume `name`, labelled for `machine` and the workspace `host`, and with
    /// [`MADE_BY_LABEL`] when `made_by` names the `machine-create` call that makes it. One that
    /// exists already is kept when it is the workspace's own, so a repository's shared cache
    /// serves its next machine; one that is not is never mounted.
    ///
    /// # Errors
    /// A [`RuntimeError`] when it was not made, or one by the name exists and is not the
    /// workspace's.
    fn create_volume(
        &self,
        name: &str,
        machine: &str,
        host: &str,
        made_by: Option<&str>,
    ) -> Result<(), RuntimeError>;

    /// Make the container `spec` names, labelled for its machine, and start it idle: it runs
    /// nothing until a step is run in it.
    ///
    /// # Errors
    /// A [`RuntimeError`] when it was not made or did not start.
    fn create_container(&self, spec: &ContainerSpec) -> Result<(), RuntimeError>;

    /// Remove the container `name` with everything running in it, if it is the workspace
    /// `host`'s. `false` when the runtime answered that there was none, or the one by that name
    /// is not the workspace's.
    ///
    /// # Errors
    /// A [`RuntimeError`] when it is still there.
    fn remove_container(&self, name: &str, host: &str) -> Result<bool, RuntimeError>;

    /// Remove the volume `name`, if it is the workspace `host`'s when asked just before. `false`
    /// when the runtime answered that there was none, or the one by that name is not the
    /// workspace's.
    ///
    /// # Errors
    /// A [`RuntimeError`] when it is still there.
    fn remove_volume(&self, name: &str, host: &str) -> Result<bool, RuntimeError>;

    /// Run `step` in the container `container`, appending what it writes (standard output and
    /// standard error together) to the file `log`, and stop its processes at its timeout.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the step could not be started or waited for, or its log could not
    /// be opened. A step that runs and fails is an `Ok` with its code.
    fn run_step(
        &self,
        container: &str,
        step: &StepSpec,
        log: &Path,
    ) -> Result<StepExit, RuntimeError>;

    /// The exit code of each step of the run `run` that the runtime kept in the container
    /// `container`, by the step's label, for a host that restarted while the run was in flight
    /// and did not see its steps end (M1 step 7, the proposal's [The record]). Only a step whose
    /// end the runtime itself recorded is listed; empty when it kept none.
    ///
    /// [The record]: ../../docs/features/active/loam-os/loam-os.proposal.md#the-record
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer.
    fn kept_exits(&self, container: &str, run: &str)
    -> Result<BTreeMap<String, i32>, RuntimeError>;

    /// The step `label` of the run `run`, when it still runs in the container `container`: for a
    /// host that restarted while it ran, so the run is taken up again rather than lost (#4464).
    /// `None` when it has ended, or the container cannot say ([`STEP_WAIT_LABEL`]), as a runtime
    /// that keeps no steps' output answers.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer, or has no such container.
    fn step_running(
        &self,
        container: &str,
        run: &str,
        label: &str,
    ) -> Result<Option<RunningStep>, RuntimeError> {
        let _ = (container, run, label);
        Ok(None)
    }

    /// Follow the step `label` of the run `run` in the container `container`, which another host
    /// process started: append to `log` everything it has written since it began, and what it
    /// writes until it ends, and answer its code as the runtime kept it, or that it ran past
    /// `timeout` (the time it has left), when its processes are the caller's to stop (#4464).
    ///
    /// # Errors
    /// A [`RuntimeError`] when the step could not be followed: the runtime did not answer, the
    /// container cannot say ([`STEP_WAIT_LABEL`]), or the step and its output are gone.
    fn follow_step(
        &self,
        container: &str,
        run: &str,
        label: &str,
        log: &Path,
        timeout: Duration,
    ) -> Result<StepExit, RuntimeError> {
        let _ = (container, run, label, log, timeout);
        Err(RuntimeError::new(format!(
            "the {} runtime cannot follow a step another process started",
            self.kind()
        )))
    }

    /// Whether the container `container` is running: `false` when it is there and stopped (its
    /// engine restarted, or the runtime's own computer did).
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer, or has no such container.
    fn running(&self, container: &str) -> Result<bool, RuntimeError>;

    /// The container named `name`: its id and whose labels it carries ([`Owner`]), from one
    /// inspection, so a stop names that id and never a container made under the name since.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer, or has no such container
    /// ([`RuntimeError::is_missing`]).
    fn container_owner(&self, name: &str) -> Result<ContainerOwner, RuntimeError>;

    /// Kill every process a step started in the container, from outside: the code is not asked
    /// to stop. The container and its volumes stay. It takes only a container one inspection
    /// found this workspace's, by its id ([`OwnedContainer`]); every stop goes through
    /// [`stop_container`] or [`stop_owned`].
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime did not do it.
    fn restart(&self, container: &OwnedContainer) -> Result<(), RuntimeError>;

    /// Stop the container without starting it again (`stop -t 0`), so no process can write to its
    /// volumes while they are copied into a checkpoint (M2 step 3). Takes only a container one
    /// inspection found this workspace's, by its id ([`OwnedContainer`]); callers go through
    /// [`halt_owned`].
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime did not stop it.
    fn halt(&self, container: &OwnedContainer) -> Result<(), RuntimeError> {
        let _ = container;
        Err(RuntimeError::new(format!(
            "the {} runtime cannot stop a container without restarting it",
            self.kind()
        )))
    }

    /// What the container uses now.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer.
    fn usage(&self, container: &str) -> Result<Usage, RuntimeError>;

    /// The disk what carries the host's label uses.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer.
    fn disk(&self) -> Result<Disk, RuntimeError>;

    /// The runtime's data disk, and, when `machine` names one, what that machine uses of it,
    /// measured where the runtime's containers write (M1 step 5: the runtime enforces no disk
    /// limit, so the host does).
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime or its virtual machine does not answer.
    fn disk_usage(&self, machine: Option<&MachineDisk>) -> Result<DiskUsage, RuntimeError>;

    /// Give the blocks the runtime's data disk has freed back to the host's own disk, where the
    /// runtime keeps that disk in a file of a virtual machine that is not mounted to discard
    /// them. The bytes trimmed, or `None` when the runtime has no such disk to trim.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the trim did not run.
    fn trim(&self) -> Result<Option<u64>, RuntimeError>;

    /// What the container's memory control group reports.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer or the report cannot be read.
    fn memory(&self, container: &str) -> Result<Memory, RuntimeError>;

    /// How many processes run in the container beside its own idle ones.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer.
    fn process_count(&self, container: &str) -> Result<u64, RuntimeError>;

    /// The processes running in the container beside its own idle ones, from the runtime's own
    /// listing (`top`), which runs nothing in the container (M1 step 9, `machine-inspect`).
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime does not answer or the listing cannot be read.
    fn processes(&self, container: &str) -> Result<Vec<Process>, RuntimeError>;

    /// Start the relay ([`RELAY`]) in the container `container` for one step, as [`RELAY_USER`],
    /// through the runtime's own `exec`: the machine's only way to the host's proxy, since it
    /// has no network of its own (M1 step 6).
    ///
    /// # Errors
    /// A [`RuntimeError`] when it could not be started.
    fn open_relay(&self, container: &str) -> Result<RelayIo, RuntimeError>;

    /// [`Self::open_relay`], listening on `port` in the machine: the port a step a restarted host
    /// takes up again was told when it started (#4464).
    ///
    /// # Errors
    /// A [`RuntimeError`] when the relay did not start.
    fn open_relay_at(&self, container: &str, port: u16) -> Result<RelayIo, RuntimeError> {
        let _ = (container, port);
        Err(RuntimeError::new(format!(
            "the {} runtime cannot start a relay on a given port",
            self.kind()
        )))
    }

    /// Copy the host's file `source` into the container `container` at `target`, an absolute
    /// path inside it, before any step of a run starts.
    ///
    /// # Errors
    /// A [`RuntimeError`] when it was not copied.
    fn copy_in(&self, container: &str, source: &Path, target: &str) -> Result<(), RuntimeError>;

    /// Copy the output at `path`, relative to `root` inside the container, to the host's file
    /// `target`, only when it is a regular file of at most `max_bytes` and no part of its path is
    /// a link. The host calls it with no step's processes running, so nothing changes the path
    /// between the check and the copy.
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime did not answer, or the copy could not be written.
    fn copy_out(
        &self,
        container: &str,
        root: &str,
        path: &str,
        target: &Path,
        max_bytes: u64,
    ) -> Result<Copied, RuntimeError>;

    /// Local checkpoint storage when the runtime can identify the lane filesystem.
    ///
    /// # Errors
    /// A runtime error if the engine cannot report its storage root.
    fn checkpoint_filesystem(&self) -> Result<Option<&str>, RuntimeError> {
        Ok(None)
    }

    /// Whether this runtime supports checkpoints (`true` on Docker, `false` on Podman; M2 step 2).
    fn supports_checkpoints(&self) -> bool {
        false
    }

    /// Copy a stopped machine's volumes into new checkpoint volumes (`cp -a --reflink=always` on
    /// Docker; refused as unsupported on Podman).
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime keeps no checkpoint, does not answer, or the copy fails.
    fn create_checkpoint(&self, spec: &CheckpointSpec) -> Result<CheckpointCreated, RuntimeError> {
        let _ = spec;
        Err(RuntimeError::unsupported(format!(
            "the {} runtime keeps no checkpoint",
            self.kind()
        )))
    }

    /// Clone a checkpoint's volumes into a new machine's private volumes (`cp -a --reflink=always`
    /// on Docker; refused as unsupported on Podman).
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime keeps no checkpoint, does not answer, or the clone fails.
    fn clone_checkpoint(&self, spec: &CloneCheckpointSpec) -> Result<(), RuntimeError> {
        let _ = spec;
        Err(RuntimeError::unsupported(format!(
            "the {} runtime keeps no checkpoint",
            self.kind()
        )))
    }

    /// Remove a checkpoint's backing volumes if they carry workspace `host`'s label (`false` when
    /// none existed; refused as unsupported on Podman).
    ///
    /// # Errors
    /// A [`RuntimeError`] when the runtime keeps no checkpoint or a volume could not be removed.
    fn remove_checkpoint(&self, volumes: &[String], host: &str) -> Result<bool, RuntimeError> {
        let _ = (volumes, host);
        Err(RuntimeError::unsupported(format!(
            "the {} runtime keeps no checkpoint",
            self.kind()
        )))
    }
}

/// The Docker or Podman command line, and the virtual machine its engine runs in when the host
/// measures and trims disk there ([`Vm`]).
#[derive(Debug, Clone)]
pub struct CliRuntime {
    kind: String,
    program: String,
    timeout: Duration,
    vm: Option<Vm>,
    /// Local filesystem and df executable for physical host accounting on Linux.
    host_df: Option<(Option<String>, String)>,
}

impl CliRuntime {
    /// Drive `program` as a runtime of `kind`, each call bounded by `timeout`.
    pub fn new(kind: impl Into<String>, program: impl Into<String>, timeout: Duration) -> Self {
        Self {
            kind: kind.into(),
            program: program.into(),
            timeout,
            vm: None,
            host_df: None,
        }
    }

    /// The same runtime, whose engine runs in `vm`: disk is measured and trimmed inside it.
    #[must_use]
    pub fn with_vm(mut self, vm: Vm) -> Self {
        self.vm = Some(vm);
        self
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(&self.program);
        command.args(args).stdin(Stdio::null());
        command
    }

    fn describe(&self, args: &[&str]) -> String {
        format!("`{} {}`", self.program, args.join(" "))
    }

    /// Run the program with `args`, and its standard output when it exits 0 within the timeout.
    fn run(&self, args: &[&str]) -> Result<String, RuntimeError> {
        self.run_for(args, self.timeout)
    }

    /// [`Self::run`], bounded by `timeout` instead of the runtime's own.
    fn run_for(&self, args: &[&str], timeout: Duration) -> Result<String, RuntimeError> {
        let (status, stdout, stderr) = self.capture(args, timeout)?;
        if status.success() {
            Ok(stdout)
        } else {
            Err(self.failed(args, status, &stderr))
        }
    }

    /// Run the program with `args` within `timeout`: how it exited, and its standard output and
    /// standard error, each bounded.
    fn capture(
        &self,
        args: &[&str],
        timeout: Duration,
    ) -> Result<(ExitStatus, String, String), RuntimeError> {
        let (status, stdout, stderr) = self.capture_bytes(args, timeout)?;
        Ok((
            status,
            String::from_utf8_lossy(&stdout).into_owned(),
            String::from_utf8_lossy(&stderr).into_owned(),
        ))
    }

    /// [`Self::capture`], its outputs kept as bytes: a tar stream is read as one.
    fn capture_bytes(
        &self,
        args: &[&str],
        timeout: Duration,
    ) -> Result<(ExitStatus, Vec<u8>, Vec<u8>), RuntimeError> {
        let mut child = self
            .command(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| {
                RuntimeError::new(format!("cannot start `{}`: {error}", self.program))
            })?;
        // Read both pipes on threads, so a full pipe never stalls the child past its timeout.
        let mut stdout = child.stdout.take();
        let mut stderr = child.stderr.take();
        // Bounded, and read as bytes so a localized, non-UTF-8 message is kept, not lost.
        let out = std::thread::spawn(move || read_bounded_bytes(stdout.as_mut()));
        let err = std::thread::spawn(move || read_bounded_bytes(stderr.as_mut()));
        let status = match wait(&mut child, timeout) {
            Ok(Some(status)) => status,
            Ok(None) => {
                return Err(RuntimeError::new(format!(
                    "{} did not answer within {} ms",
                    self.describe(args),
                    timeout.as_millis()
                )));
            }
            Err(error) => {
                return Err(RuntimeError::new(format!(
                    "cannot wait for `{}`: {error}",
                    self.program
                )));
            }
        };
        let stdout = out.join().unwrap_or_default();
        let stderr = err.join().unwrap_or_default();
        Ok((status, stdout, stderr))
    }

    /// The error of a call that exited with `status`, naming the line of `stderr` that says why.
    fn failed(&self, args: &[&str], status: ExitStatus, stderr: &str) -> RuntimeError {
        {
            // The line that names the error, past any warning before it ("Flag --time has been
            // deprecated", "WARNING: ..."), with or without the program's own prefix
            // ("docker: Error response from daemon"), or else the first that says anything.
            let lines: Vec<&str> = stderr
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .collect();
            let first = lines
                .iter()
                .find(|line| {
                    let line = line.to_ascii_lowercase();
                    line.starts_with("error")
                        || line
                            .split_once(": ")
                            .is_some_and(|(_, rest)| rest.starts_with("error"))
                })
                .or_else(|| lines.first())
                .copied()
                .unwrap_or("");
            let lower = stderr.to_ascii_lowercase();
            RuntimeError {
                message: format!("{} exited with {status}: {first}", self.describe(args)),
                missing: MISSING.iter().any(|phrase| lower.contains(phrase)),
                foreign: false,
                warning: None,
                removing: {
                    let first = first.to_ascii_lowercase();
                    first.contains("container") && REMOVING.iter().any(|p| first.contains(p))
                },
                unsupported: false,
            }
        }
    }

    /// Podman's listings, which have no `.Label` in their templates (its volume reporter exposes
    /// only `.Labels`): their JSON, each entry's name and labels. Untried on a Podman host.
    fn labelled_podman(&self, host: &str) -> Result<Labelled, RuntimeError> {
        let filter = format!("label={LABEL}");
        let containers = self.run(&["ps", "--all", "--filter", &filter, "--format", "json"])?;
        let volumes = self.run(&["volume", "ls", "--filter", &filter, "--format", "json"])?;
        let read = |out: &str, what: &str, name: &dyn Fn(&serde_json::Value) -> Option<String>| {
            let entries: Vec<serde_json::Value> = if out.trim().is_empty() {
                Vec::new()
            } else {
                serde_json::from_str(out).map_err(|error| {
                    RuntimeError::new(format!(
                        "`{} {what} --format json` gave a listing the host cannot read: {error}",
                        self.program
                    ))
                })?
            };
            let (mut own, mut other, mut unlabelled) = (Vec::new(), Vec::new(), Vec::new());
            for entry in &entries {
                let Some(name) = name(entry) else { continue };
                let value = entry["Labels"][HOST_LABEL].as_str().unwrap_or("");
                if owned_by(value, host) {
                    own.push(name);
                } else {
                    if unlabelled_value(value) {
                        unlabelled.push(name.clone());
                    }
                    other.push(name);
                }
            }
            own.sort();
            other.sort();
            unlabelled.sort();
            Ok::<_, RuntimeError>((own, other, unlabelled))
        };
        // A container's `Names` is a list, a volume's `Name` a string.
        let (containers, other_containers, unlabelled_containers) =
            read(&containers, "ps", &|entry| {
                entry["Names"][0].as_str().map(str::to_owned)
            })?;
        let (volumes, other_volumes, _) = read(&volumes, "volume ls", &|entry| {
            entry["Name"].as_str().map(str::to_owned)
        })?;
        Ok(Labelled {
            containers,
            volumes,
            other_containers,
            other_volumes,
            unlabelled_containers,
        })
    }

    fn names(&self, args: &[&str]) -> Result<Vec<String>, RuntimeError> {
        let out = self.run(args)?;
        let mut names: Vec<String> = out
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect();
        names.sort();
        Ok(names)
    }

    /// `rm`-like: `Ok(true)` when removed, `Ok(false)` when the runtime answered that there was
    /// none.
    fn remove(&self, args: &[&str]) -> Result<bool, RuntimeError> {
        match self.run(args) {
            Ok(_) => Ok(true),
            Err(error) if error.is_missing() => Ok(false),
            Err(error) => Err(error),
        }
    }
}

/// Wait for `child` until `timeout`; `None` when it was still running and has been killed.
///
/// Only the program itself is killed: `docker` and `podman` start no child that outlives them,
/// but a wrapper script set as `runtime.command` could, and its children would keep running
/// until they exit.
fn wait(child: &mut Child, timeout: Duration) -> std::io::Result<Option<ExitStatus>> {
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(Some(status)),
            Ok(None) if started.elapsed() >= timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(None);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        }
    }
}

impl Runtime for CliRuntime {
    fn kind(&self) -> &str {
        &self.kind
    }

    fn version(&self) -> Result<String, RuntimeError> {
        // Docker's server version, so a stopped daemon is unreachable rather than masked by the
        // client's. Podman without a service has no server: its client is the runtime.
        let template = if self.kind == "podman" {
            "{{if .Server}}{{.Server.Version}}{{else}}{{.Client.Version}}{{end}}"
        } else {
            "{{.Server.Version}}"
        };
        let out = self.run(&["version", "--format", template])?;
        let version = out.trim();
        if version.is_empty() {
            return Err(RuntimeError::new(format!(
                "`{} version` named no server version",
                self.program
            )));
        }
        Ok(version.to_owned())
    }

    fn labelled(&self, host: &str) -> Result<Labelled, RuntimeError> {
        if self.kind == "podman" {
            return self.labelled_podman(host);
        }
        let filter = format!("label={LABEL}");
        // Each name with its workspace's id. The label's name is a raw string (backticks), so no
        // quote reaches a batch file standing in for the runtime.
        let container_format = format!("{{{{.Names}}}}|{{{{.Label `{HOST_LABEL}`}}}}");
        let containers = self.names(&[
            "ps",
            "--all",
            "--filter",
            &filter,
            "--format",
            &container_format,
        ])?;
        let volume_format = format!("{{{{.Name}}}}|{{{{.Label `{HOST_LABEL}`}}}}");
        let volumes = self.names(&[
            "volume",
            "ls",
            "--filter",
            &filter,
            "--format",
            &volume_format,
        ])?;
        let split = |lines: Vec<String>| {
            let (mut own, mut other, mut unlabelled) = (Vec::new(), Vec::new(), Vec::new());
            for line in lines {
                let (name, value) = line.split_once('|').unwrap_or((line.as_str(), ""));
                if owned_by(value, host) {
                    own.push(name.to_owned());
                } else {
                    if unlabelled_value(value) {
                        unlabelled.push(name.to_owned());
                    }
                    other.push(name.to_owned());
                }
            }
            own.sort();
            other.sort();
            unlabelled.sort();
            (own, other, unlabelled)
        };
        let (containers, other_containers, unlabelled_containers) = split(containers);
        let (volumes, other_volumes, _) = split(volumes);
        Ok(Labelled {
            containers,
            volumes,
            other_containers,
            other_volumes,
            unlabelled_containers,
        })
    }

    /// A volume that exists already is kept and the call succeeds, as a repository's shared
    /// cache needs on its second machine: Docker's `volume create` does that by itself, and
    /// Podman's needs `--ignore`.
    fn made_by(&self, dispatch: &str, host: &str) -> Result<Labelled, RuntimeError> {
        // Both filters must match: a runtime answers only what carries every label asked for.
        let made = format!("label={MADE_BY_LABEL}={dispatch}");
        let owner = format!("label={HOST_LABEL}={host}");
        if host.is_empty() {
            return Ok(Labelled::default());
        }
        Ok(Labelled {
            containers: self.names(&[
                "ps",
                "--all",
                "--filter",
                &made,
                "--filter",
                &owner,
                "--format",
                "{{.Names}}",
            ])?,
            volumes: self.names(&[
                "volume",
                "ls",
                "--filter",
                &made,
                "--filter",
                &owner,
                "--format",
                "{{.Name}}",
            ])?,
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
        let label = format!("{LABEL}={machine}");
        let owner = format!("{HOST_LABEL}={host}");
        let made = made_by.map(|dispatch| format!("{MADE_BY_LABEL}={dispatch}"));
        let mut args = vec!["volume", "create"];
        if self.kind == "podman" {
            args.push("--ignore");
        }
        args.extend(["--label", &label, "--label", &owner]);
        if let Some(made) = &made {
            args.extend(["--label", made]);
        }
        args.push(name);
        self.run(&args)?;
        // `volume create` keeps a volume that exists with the labels it has: one another
        // workspace or client made under the name is refused, never mounted.
        let format = format!("{{{{index .Labels `{HOST_LABEL}`}}}}");
        let out = self.run(&["volume", "inspect", "--format", &format, name])?;
        if owned_by(&out, host) {
            Ok(())
        } else {
            Err(RuntimeError::foreign(format!(
                "volume `{name}` exists and is not this workspace's, so it is not mounted"
            )))
        }
    }

    fn create_container(&self, spec: &ContainerSpec) -> Result<(), RuntimeError> {
        let label = format!("{LABEL}={}", spec.machine);
        let owner = format!("{HOST_LABEL}={}", spec.host);
        let made = spec
            .made_by
            .as_ref()
            .map(|dispatch| format!("{MADE_BY_LABEL}={dispatch}"));
        let cpus = format!("{}", spec.cpus);
        // In whole mebibytes, so a fractional size is honoured and the runtime parses it.
        let memory = format!("{}m", mebibytes(spec.memory_gb));
        let mounts: Vec<String> = spec
            .mounts
            .iter()
            .map(|mount| {
                format!(
                    "type=volume,source={},target={}",
                    mount.volume, mount.target
                )
            })
            .collect();
        // Made stopped, so nothing runs in it until every volume it holds is checked.
        let mut args: Vec<&str> = vec![
            "create",
            "--name",
            &spec.name,
            "--label",
            &label,
            "--label",
            &owner,
            // No network at all: a step reaches the host's proxy only through its relay, over
            // the runtime's own `exec` (M1 step 6, the network module).
            "--network",
            "none",
            "--cpus",
            &cpus,
            "--memory",
            &memory,
            "--memory-swap",
            &memory,
            // No core file, so a branch's crashing test cannot block its own verify record.
            "--ulimit",
            "core=0",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            // A first process that reaps orphans, so a run's leftover children do not pile up as
            // zombies under `sleep`.
            "--init",
            "--shm-size",
            SHM_SIZE,
            // The image is pinned and present, or the operator has not prepared it: never a pull
            // inside the runtime's call timeout, which would leave a half-made container.
            "--pull",
            "never",
        ];
        if let Some(made) = &made {
            args.extend(["--label", made]);
        }
        // Only what the step wrapper needs to run a step as the machine's user (#3262), and only
        // for an image that has it, on Docker: a step that runs straight as the machine's user
        // gets no capability to hold.
        if self.wraps_steps() && self.image_has_step_wrapper(&spec.image)? {
            for cap in STEP_CAPABILITIES {
                args.extend(["--cap-add", cap]);
            }
        }
        if let Some(user) = &spec.user {
            args.extend(["--user", user]);
        }
        for mount in &mounts {
            args.extend(["--mount", mount]);
        }
        // Idle until a step runs: its first process only waits. By its path in the image, never
        // through `PATH`, whose first directories the machine's user owns: a restart (every
        // stop from outside) starts it again, and must never start a branch's own `sleep`.
        args.extend(["--entrypoint", SLEEP, &spec.image, "infinity"]);
        // `create` answers the new container's id, which names it from here on: a container
        // another client makes under the name meanwhile is never started or removed.
        let created = self.run(&args)?;
        let id = created.trim().to_owned();
        if id.is_empty() || id.contains(char::is_whitespace) {
            return Err(RuntimeError::new(format!(
                "`{} create` did not answer the container's id for `{}`",
                self.program, spec.name
            )));
        }
        // The engine resolved each volume by name: while the stopped container holds them, none
        // can be removed and made again under its name, so each is checked now, and the
        // container starts only when every one is the workspace's.
        let format = format!("{{{{index .Labels `{HOST_LABEL}`}}}}");
        for mount in &spec.mounts {
            // `true` with the error when the label was read and names no workspace of this one:
            // the host's own refusal. An inspection that failed read nothing, and is the runtime's.
            let checked = match self.run(&["volume", "inspect", "--format", &format, &mount.volume])
            {
                Ok(out) if owned_by(&out, &spec.host) => Ok(()),
                Ok(_) => Err((
                    RuntimeError::new(format!("volume `{}` is not this workspace's", mount.volume)),
                    true,
                )),
                Err(error) => Err((error, false)),
            };
            if let Err((error, foreign)) = checked {
                return Err(match self.run(&["rm", "--force", &id]) {
                    Ok(_) if foreign => RuntimeError::foreign(format!(
                        "{}, so the container that would mount it was removed unstarted",
                        error.message
                    )),
                    Ok(_) => RuntimeError::new(format!(
                        "{}, so the container that would mount it was removed unstarted",
                        error.message
                    )),
                    Err(left) => RuntimeError::new(format!(
                        "{}, and the container that would mount it, made unstarted, could not be removed: {}",
                        error.message, left.message
                    )),
                });
            }
        }
        self.run(&["start", &id]).map(drop)
    }

    fn remove_container(&self, name: &str, host: &str) -> Result<bool, RuntimeError> {
        // `rm --force` exits 0 for a name that does not exist (Docker 29.9.3, 2026-11-27), so ask
        // first: a missing one is answered "No such object". The answer gives the container's id
        // and the workspace's label on it, and the removal names that id: a container another
        // client made under the name meanwhile, or another workspace's, is never removed. Docker
        // 29.9.3 answers `<no value>` for a label the container does not carry. The label's name
        // is a raw string (backticks), so no quote reaches a batch file standing in for it.
        let format = format!("{{{{.Id}}}}|{{{{index .Config.Labels `{HOST_LABEL}`}}}}");
        match self.run(&["container", "inspect", "--format", &format, name]) {
            Ok(out) => {
                let (id, value) = out.trim().split_once('|').unwrap_or((out.trim(), ""));
                if id.is_empty() || !owned_by(value, host) {
                    return Ok(false);
                }
                self.remove(&["rm", "--force", id])
            }
            Err(error) if error.is_missing() => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// A volume has no id to remove it by, and `volume rm` has no condition, so its label is
    /// asked just before and the name removed only when it is the workspace's: a volume another
    /// client makes under the name between the two calls is the window left.
    fn remove_volume(&self, name: &str, host: &str) -> Result<bool, RuntimeError> {
        let format = format!("{{{{index .Labels `{HOST_LABEL}`}}}}");
        match self.run(&["volume", "inspect", "--format", &format, name]) {
            Ok(out) if owned_by(&out, host) => self.remove(&["volume", "rm", name]),
            Ok(_) => Ok(false),
            Err(error) if error.is_missing() => Ok(false),
            Err(error) => Err(error),
        }
    }

    fn run_step(
        &self,
        container: &str,
        step: &StepSpec,
        log: &Path,
    ) -> Result<StepExit, RuntimeError> {
        let Some((program, rest)) = step.args.split_first() else {
            return Err(RuntimeError::new("a step names no program"));
        };
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log)
            .map_err(|error| {
                RuntimeError::new(format!(
                    "cannot open the step's log {}: {error}",
                    log.display()
                ))
            })?;
        let copy = file.try_clone().map_err(|error| {
            RuntimeError::new(format!(
                "cannot open the step's log {}: {error}",
                log.display()
            ))
        })?;
        let env: Vec<String> = step
            .env
            .iter()
            .map(|(name, value)| format!("{name}={value}"))
            .collect();
        // Through the step wrapper when the container can keep the step's code (#3262), and
        // otherwise as the machine's user straight away, as before it.
        let wrapping = self.step_wrapping(container)?;
        let timeout_ms = step.timeout.as_millis().to_string();
        let mut args: Vec<&str> = vec!["exec"];
        if let Some(wrapping) = &wrapping {
            // Root runs the wrapper in `/`, and the step's environment and directory go as its
            // arguments: through the `exec`'s own, a caller's `NODE_OPTIONS`, or a file the branch
            // put in its checkout, would reach root's Node.
            let workdir = step.workdir.as_deref().unwrap_or(&wrapping.workdir);
            args.extend(["--workdir", "/", "--user", "0:0", container, NODE, STEP]);
            args.extend([
                step.run.as_str(),
                &step.label,
                &wrapping.user,
                &timeout_ms,
                workdir,
            ]);
            args.extend(env.iter().map(String::as_str));
            args.push("--");
        } else {
            for pair in &env {
                args.extend(["--env", pair]);
            }
            if let Some(workdir) = &step.workdir {
                args.extend(["--workdir", workdir]);
            }
            args.push(container);
        }
        args.push(program);
        args.extend(rest.iter().map(String::as_str));
        // The log is a file the runtime's program writes straight into: no pipe to drain, so a
        // step that writes gigabytes costs the host disk, not memory.
        let started = Instant::now();
        let mut child = self
            .command(&args)
            .stdout(Stdio::from(copy))
            .stderr(Stdio::from(file))
            .spawn()
            .map_err(|error| {
                RuntimeError::new(format!("cannot start `{}`: {error}", self.program))
            })?;
        match wait(&mut child, step.timeout) {
            Ok(Some(status)) => Ok(StepExit {
                code: status.code(),
                timed_out: false,
                duration: started.elapsed(),
                stop_error: None,
            }),
            Ok(None) => {
                // Killing `exec` leaves the step's processes running in the container: the caller
                // stops them, with the one stop that whatever else wanted it shares.
                Ok(StepExit {
                    code: None,
                    timed_out: true,
                    duration: started.elapsed(),
                    stop_error: None,
                })
            }
            Err(error) => Err(RuntimeError::new(format!(
                "cannot wait for `{}`: {error}",
                self.program
            ))),
        }
    }

    /// The codes the step wrapper kept ([`step`]).
    fn kept_exits(
        &self,
        container: &str,
        run: &str,
    ) -> Result<BTreeMap<String, i32>, RuntimeError> {
        self.read_kept(container, run)
    }

    /// [`Self::alive_step`] (`src/runtime/step.rs`).
    fn step_running(
        &self,
        container: &str,
        run: &str,
        label: &str,
    ) -> Result<Option<RunningStep>, RuntimeError> {
        self.alive_step(container, run, label)
    }

    /// [`Self::wait_step`] (`src/runtime/step.rs`).
    fn follow_step(
        &self,
        container: &str,
        run: &str,
        label: &str,
        log: &Path,
        timeout: Duration,
    ) -> Result<StepExit, RuntimeError> {
        self.wait_step(container, run, label, log, timeout)
    }

    /// An object the engine does not have is [`RuntimeError::is_missing`], as `container inspect`
    /// answers it.
    fn running(&self, container: &str) -> Result<bool, RuntimeError> {
        let out = self.run(&[
            "container",
            "inspect",
            "--format",
            "{{.State.Running}}",
            container,
        ])?;
        match out.trim() {
            "true" => Ok(true),
            "false" => Ok(false),
            other => Err(RuntimeError::new(format!(
                "`{} container inspect` said the container's state is `{other}`",
                self.program
            ))),
        }
    }

    fn container_owner(&self, name: &str) -> Result<ContainerOwner, RuntimeError> {
        // Docker answers `<no value>` for a label the container does not carry. The labels'
        // names are raw strings (backticks), so no quote reaches a batch file standing in for it.
        let format = format!(
            "{{{{.Id}}}}|{{{{index .Config.Labels `{LABEL}`}}}}|{{{{index .Config.Labels `{HOST_LABEL}`}}}}"
        );
        let out = self.run(&["container", "inspect", "--format", &format, name])?;
        let mut parts = out.trim().splitn(3, '|');
        let id = parts.next().unwrap_or("").trim().to_owned();
        let loam = parts.next().unwrap_or("");
        let workspace = parts.next().unwrap_or("");
        if id.is_empty() || id.contains(char::is_whitespace) {
            return Err(RuntimeError::new(format!(
                "`{} container inspect` did not answer the id of `{name}`",
                self.program
            )));
        }
        let owner = if unlabelled_value(loam) {
            Owner::NotLoam
        } else if unlabelled_value(workspace) {
            Owner::Unlabelled
        } else {
            Owner::Workspace(workspace.trim().to_owned())
        };
        Ok(ContainerOwner { id, owner })
    }

    fn restart(&self, container: &OwnedContainer) -> Result<(), RuntimeError> {
        // Restarting with no grace kills the container's first process, and with it every
        // process in its namespace; the container comes back idle with its volumes.
        // `-t`: Docker 29 deprecates `--time` for `--timeout`, Podman keeps `--time`, and both
        // take `-t`.
        self.run(&["restart", "-t", "0", container.id()]).map(drop)
    }

    fn halt(&self, container: &OwnedContainer) -> Result<(), RuntimeError> {
        // Stop with no grace and leave the container stopped so no process can write to its
        // volumes while `checkpoint-create` copies them (M2 step 3).
        self.run(&["stop", "-t", "0", container.id()]).map(drop)
    }

    fn usage(&self, container: &str) -> Result<Usage, RuntimeError> {
        let out = self.run(&[
            "stats",
            "--no-stream",
            "--format",
            "{{.MemUsage}}|{{.CPUPerc}}",
            container,
        ])?;
        parse_usage(&out).ok_or_else(|| {
            RuntimeError::new(format!(
                "`{} stats` gave a usage the host cannot read: {}",
                self.program,
                out.trim()
            ))
        })
    }

    /// Docker's `system df`, with a timeout of its own ([`DISK_TIMEOUT`]). Podman's form of it is
    /// untried, and may refuse `--verbose` with `--format`. The host's limits use
    /// [`Self::disk_usage`]; this measure says what a destroy frees.
    fn disk(&self) -> Result<Disk, RuntimeError> {
        let out = self.run_for(
            &["system", "df", "--verbose", "--format", "json"],
            self.timeout.max(DISK_TIMEOUT),
        )?;
        parse_disk(&out).map_err(|message| {
            RuntimeError::new(format!(
                "`{} system df` gave disk use the host cannot read: {message}",
                self.program
            ))
        })
    }

    fn disk_usage(&self, machine: Option<&MachineDisk>) -> Result<DiskUsage, RuntimeError> {
        measure::disk_usage(self, machine)
    }

    fn trim(&self) -> Result<Option<u64>, RuntimeError> {
        measure::trim(self)
    }

    fn memory(&self, container: &str) -> Result<Memory, RuntimeError> {
        measure::memory(self, container)
    }

    fn process_count(&self, container: &str) -> Result<u64, RuntimeError> {
        measure::process_count(self, container)
    }

    fn processes(&self, container: &str) -> Result<Vec<Process>, RuntimeError> {
        measure::processes(self, container)
    }

    fn open_relay(&self, container: &str) -> Result<RelayIo, RuntimeError> {
        self.relay(relay_args(container))
    }

    fn open_relay_at(&self, container: &str, port: u16) -> Result<RelayIo, RuntimeError> {
        let mut args = relay_args(container);
        args.push(port.to_string());
        self.relay(args)
    }

    fn copy_in(&self, container: &str, source: &Path, target: &str) -> Result<(), RuntimeError> {
        let source = source.to_string_lossy();
        let into = format!("{container}:{target}");
        self.run_for(&["cp", &source, &into], self.timeout.max(COPY_TIMEOUT))
            .map(drop)
    }

    /// [`Self::copy_file_out`] (`src/runtime/copy.rs`).
    fn copy_out(
        &self,
        container: &str,
        root: &str,
        path: &str,
        target: &Path,
        max_bytes: u64,
    ) -> Result<Copied, RuntimeError> {
        self.copy_file_out(container, root, path, target, max_bytes)
    }

    fn checkpoint_filesystem(&self) -> Result<Option<&str>, RuntimeError> {
        match &self.host_df {
            None => Ok(None),
            Some((Some(path), _)) => Ok(Some(path)),
            Some((None, _)) => {
                // Existing lane installations predate checkpoints.path. Only infer the
                // known mount, never write a doctor probe at a daemon-supplied path.
                let root = self.run(&["info", "--format", "{{.DockerRootDir}}"])?;
                Ok(std::path::Path::new(root.trim())
                    .starts_with("/dev-work")
                    .then_some("/dev-work"))
            }
        }
    }

    fn supports_checkpoints(&self) -> bool {
        self.supports_checkpoints_impl()
    }

    fn create_checkpoint(&self, spec: &CheckpointSpec) -> Result<CheckpointCreated, RuntimeError> {
        self.create_checkpoint_impl(spec)
    }

    fn clone_checkpoint(&self, spec: &CloneCheckpointSpec) -> Result<(), RuntimeError> {
        self.clone_checkpoint_impl(spec)
    }

    fn remove_checkpoint(&self, volumes: &[String], host: &str) -> Result<bool, RuntimeError> {
        self.remove_checkpoint_impl(volumes, host)
    }
}

/// The least time a copy into or out of a machine gets.
const COPY_TIMEOUT: Duration = Duration::from_secs(300);

/// `stat` in the session image, by its path: see [`Runtime::copy_out`].
pub const STAT: &str = "/usr/bin/stat";

/// `sleep` in the session image, by its path: a machine's idle first process.
pub const SLEEP: &str = "/usr/bin/sleep";

/// The `PATH` the host's own commands in a machine run with (its checkout and its output
/// checks): only the image's system directories, none the machine's user can write.
pub const HOST_PATH: &str = "PATH=/usr/local/bin:/usr/bin:/bin";

fn mebibytes(gb: f64) -> u64 {
    // The configuration bounds sizes far below u64's range, and a negative one is refused there.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let mib = (gb * 1024.0).round().max(1.0) as u64;
    mib
}

/// Read at most [`MAX_OUTPUT_BYTES`] of a pipe, as bytes.
fn read_bounded_bytes(pipe: Option<&mut impl Read>) -> Vec<u8> {
    let mut bytes = Vec::new();
    if let Some(pipe) = pipe {
        let _ = pipe.take(MAX_OUTPUT_BYTES).read_to_end(&mut bytes);
    }
    bytes
}

#[cfg(test)]
mod tests;
