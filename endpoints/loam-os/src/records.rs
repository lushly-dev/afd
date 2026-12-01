//! The host's records of machines and runs: what it made, what ran and how each ended. They
//! live in the workspace's state, apart from the journal, and outlive the host's process, so a
//! restart rebuilds from them and the runtime (the proposal's [The record]).
//!
//! The layout is one JSON file per record, `state/loamos/records/machines/<id>.json` and
//! `state/loamos/records/runs/<id>.json`, each written whole to a temporary file beside it,
//! synced, and renamed over the old one, so a crash leaves the old record or the new one and
//! never a torn one. The unit's README says why this layout and not a store.
//!
//! [The record]: ../../docs/features/active/loam-os/loam-os.proposal.md#the-record

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// The version every record carries as `v`.
pub const RECORD_VERSION: u32 = 1;

/// Why the records could not be read or written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordsError {
    /// What happened, in a sentence.
    pub message: String,
}

impl RecordsError {
    /// An error saying `message`.
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for RecordsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for RecordsError {}

/// A machine's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MachineState {
    /// Made, with no run active.
    Ready,
    /// A run is active.
    Busy,
    /// The runtime no longer has it, or it cannot be used.
    Broken,
    /// Gone, with its volumes; the record stays.
    Destroyed,
}

impl MachineState {
    /// Whether the machine counts against capacity: every state but `destroyed`.
    pub fn is_active(self) -> bool {
        self != Self::Destroyed
    }
}

/// A run's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunState {
    /// Its steps are running.
    Running,
    /// Every step exited 0.
    Passed,
    /// A step exited non-zero.
    Failed,
    /// A step ran past its timeout.
    TimedOut,
    /// The machine went over a limit.
    OverLimit,
    /// Stopped by a caller.
    Cancelled,
    /// Its end was not observed.
    Lost,
}

impl RunState {
    /// Whether the run has ended.
    pub fn is_final(self) -> bool {
        self != Self::Running
    }
}

/// Who did something, as the event log names an actor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActorRecord {
    /// `agent`, `human`, `service`, `script` or `test`.
    pub kind: String,
    /// The actor's id, when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

/// The image a machine was made on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImageRecord {
    /// The image's name in the configuration.
    pub name: String,
    /// Its digest, `sha256:<hex>`.
    pub digest: String,
}

/// A machine's processors, memory and disk, from its size.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LimitsRecord {
    /// Processors.
    pub cpus: f64,
    /// Memory, in GB.
    pub memory_gb: f64,
    /// Disk, in GB.
    pub disk_gb: f64,
}

/// What a run's machine used, as the host measured it while the run went on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageRecord {
    /// The disk its container's writable layer and its volumes used at the last measure, in
    /// bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_bytes: Option<u64>,
    /// The most memory it used, in bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peak_memory_bytes: Option<u64>,
}

impl UsageRecord {
    /// `self` with what `later` measured: its disk, and the larger peak.
    #[must_use]
    pub fn then(self, later: Self) -> Self {
        Self {
            disk_bytes: later.disk_bytes.or(self.disk_bytes),
            peak_memory_bytes: match (self.peak_memory_bytes, later.peak_memory_bytes) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            },
        }
    }
}

/// A machine's record.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MachineRecord {
    /// [`RECORD_VERSION`].
    pub v: u32,
    /// `m-…`.
    pub id: String,
    /// The repository's name in the configuration.
    pub repository: String,
    /// The branch it is for.
    #[serde(rename = "for")]
    pub branch: String,
    /// The size's name in the configuration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    /// What that size gave it when it was made, so a later change to the size does not change
    /// what this machine says it has.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<LimitsRecord>,
    /// The image it runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageRecord>,
    /// Its state.
    pub state: MachineState,
    /// When it was made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    /// When the reaper may destroy it if idle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    /// When it was destroyed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destroyed_at: Option<String>,
    /// Who destroyed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destroyed_by: Option<ActorRecord>,
    /// Why it was destroyed, or why it is broken.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Its container's name on the runtime, while it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    /// Its volumes' names on the runtime by mount (`work`, `build`, `downloads`), while it has
    /// them. `downloads` is its repository's shared cache
    /// ([`SHARED_MOUNT`](crate::runtime::SHARED_MOUNT)).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub volumes: BTreeMap<String, String>,
    /// The dispatch id of the `machine-create` call that made it (Umbel D221, D229): the key of
    /// that call's journal intent, which keeps no name or id, so after a crash the intent finds
    /// its machine by this ([`machine_of_dispatch`]). The host's draw, never a caller's text.
    /// Absent on a record written before M1 step 7, which reads as before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_id: Option<String>,
    /// Whether a stop from outside the runtime did not confirm is still to be carried out (M1
    /// step 7): what a run left running may still run, so the machine stays `busy` until a
    /// rebuild delivers the stop. Absent when none is.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stop_pending: bool,
    /// The last run that took the machine (M1 step 7): a late settle of an earlier run, whose
    /// container that run's start replaced, holds nothing of it. Absent before its first run, and
    /// on a record written before step 7.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<String>,
    /// How the host saw its run end, kept with a stop still to be carried out ([`Self::stop_pending`])
    /// in the same write, before the run's own record says so (M1 step 7): a host that restarts
    /// between the two writes settles the run by it, never as lost. Absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settling: Option<SettlingRecord>,
}

/// How the host saw a run end, kept on its machine's record until the run's own record holds it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettlingRecord {
    /// The run.
    pub run: String,
    /// Its final state.
    pub state: RunState,
    /// Where the fault lay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fault: Option<String>,
    /// The step that failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<String>,
    /// The limit it went over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<String>,
    /// Why it ended so.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// When it ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
}

impl SettlingRecord {
    /// How `run`, as it is about to be written, ended.
    pub fn of(run: &RunRecord) -> Self {
        Self {
            run: run.id.clone(),
            state: run.state,
            fault: run.fault.clone(),
            failed: run.failed.clone(),
            limit: run.limit.clone(),
            reason: run.reason.clone(),
            ended_at: run.ended_at.clone(),
        }
    }
}

impl MachineRecord {
    /// The names on the runtime this record accounts for: its container and its volumes.
    pub fn runtime_names(&self) -> impl Iterator<Item = &str> {
        self.container
            .as_deref()
            .into_iter()
            .chain(self.volumes.values().map(String::as_str))
    }
}

/// One step of a run, as it was given and as it ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StepRecord {
    /// Its label.
    pub label: String,
    /// The program and its arguments.
    pub args: Vec<String>,
    /// Its added environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    /// Its timeout, as given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<u64>,
    /// The line it must print to pass, when it names one: an exit of 0 without it fails (#3475).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass_line: Option<String>,
    /// Its network policy.
    pub network: String,
    /// Its exit code, once it ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
    /// Whether it was killed at its timeout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    /// How long it ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Where its output starts in the run's log, in bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_start: Option<u64>,
    /// Where its output ends in the run's log, in bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_end: Option<u64>,
    /// The environment the host added to it, over the caller's (M1 step 6): its proxy, and
    /// `UV_OFFLINE` under a policy that allows no host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_env: Option<BTreeMap<String, String>>,
    /// What its connections came to, as the host's proxy counted them, once it ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connections: Option<crate::network::Connections>,
}

/// An output a run was asked for, and what came of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutputRecord {
    /// Its name, as the caller gave it.
    pub name: String,
    /// Its path inside the workspace, as the caller gave it.
    pub path: String,
    /// Its size, when the host saw it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    /// Its SHA-256, in lowercase hex, when the host copied it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// The file on the host's computer it was copied to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,
    /// Why it was not copied: `missing`, `link`, `not-a-file`, `too-large` or `not-collected`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omitted: Option<String>,
}

/// A run's record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunRecord {
    /// [`RECORD_VERSION`].
    pub v: u32,
    /// `r-…`.
    pub id: String,
    /// The machine's id.
    pub machine: String,
    /// The commit checked out.
    pub head: String,
    /// The base commit `main` was set to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    /// The tree of `head`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<String>,
    /// Its state.
    pub state: RunState,
    /// Where the fault lay: `branch`, `host` or `network`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fault: Option<String>,
    /// The label of the step that failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<String>,
    /// The limit it went over: `memory` or `disk`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<String>,
    /// What its machine used while it ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageRecord>,
    /// Why it ended as it did, when the state alone does not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Whether it was settled after a restart from what the runtime kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovered: Option<bool>,
    /// Its steps.
    #[serde(default)]
    pub steps: Vec<StepRecord>,
    /// The branch its machine was for, when the run was started.
    #[serde(default, rename = "for", skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Its machine's size, when the run was started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    /// Its machine's image, when the run was started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageRecord>,
    /// The outputs it was asked for, and what came of each.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outputs: Vec<OutputRecord>,
    /// Its log file on the host's computer, once a step has written to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log: Option<String>,
    /// When it started.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    /// When it ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    /// The dispatch id of the `run-start` call that made it (Umbel D221, D229): the key of that
    /// call's journal intent, which keeps only the commits, so after a crash the intent finds its
    /// run by this ([`run_of_dispatch`]). The host's draw, never a caller's text. Absent on a
    /// record written before M1 step 9, which reads as before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_id: Option<String>,
    /// True when `run-stop` cancelled this run's record without runtime confirmation that its
    /// processes stopped (`STOP_UNCONFIRMED`). While true on a live machine, `run-start` retains
    /// the repository's shared-cache policy guard (#3240).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_unconfirmed: Option<bool>,
}

/// Whether `run` still constrains its repository's shared-cache network policy: either still
/// running or cancelled without runtime stop confirmation.
#[must_use]
pub fn is_policy_active(run: &RunRecord) -> bool {
    run.state == RunState::Running || run.stop_unconfirmed == Some(true)
}

/// The run that the call with dispatch id `dispatch` made, if any: how an unsettled `run-start`
/// intent, which keeps no machine and no run, is tied to its run (step 7 reconciles with it).
///
/// # Errors
/// A [`RecordsError`] when the runs' records cannot be read.
pub fn run_of_dispatch(
    records: &dyn Records,
    dispatch: &str,
) -> Result<Option<RunRecord>, RecordsError> {
    Ok(records
        .runs()?
        .into_iter()
        .find(|run| run.dispatch_id.as_deref() == Some(dispatch)))
}

/// The machine that the call with dispatch id `dispatch` made, if any: how an unsettled
/// `machine-create` intent, which keeps no name or id, is tied to its machine (M1 step 7).
///
/// # Errors
/// A [`RecordsError`] when the machines' records cannot be read.
pub fn machine_of_dispatch(
    records: &dyn Records,
    dispatch: &str,
) -> Result<Option<MachineRecord>, RecordsError> {
    Ok(records
        .machines()?
        .into_iter()
        .find(|machine| machine.dispatch_id.as_deref() == Some(dispatch)))
}

/// Where the host keeps its records.
pub trait Records: Send + Sync {
    /// Every machine's record, by id.
    ///
    /// # Errors
    /// A [`RecordsError`] when they cannot be read.
    fn machines(&self) -> Result<Vec<MachineRecord>, RecordsError>;

    /// The machine `id`'s record, if there is one.
    ///
    /// # Errors
    /// A [`RecordsError`] when it cannot be read.
    fn machine(&self, id: &str) -> Result<Option<MachineRecord>, RecordsError>;

    /// Write a machine's record, replacing the one with its id.
    ///
    /// # Errors
    /// A [`RecordsError`] when it may not be durable. The old record, if any, stands, except when
    /// only the sync after the rename failed: the new one may then stand.
    fn put_machine(&self, record: &MachineRecord) -> Result<(), RecordsError>;

    /// Every run's record, by id.
    ///
    /// # Errors
    /// A [`RecordsError`] when they cannot be read.
    fn runs(&self) -> Result<Vec<RunRecord>, RecordsError>;

    /// Every run of machine `machine`, by id, without reading other machines' run records (#3247).
    ///
    /// # Errors
    /// A [`RecordsError`] when they cannot be read.
    fn machine_runs(&self, machine: &str) -> Result<Vec<RunRecord>, RecordsError>;

    /// Policy-active runs of `machine` (`Running` or `stop_unconfirmed == Some(true)`), reading
    /// only those runs without scanning retained finished history (#3247, #3240).
    ///
    /// # Errors
    /// A [`RecordsError`] when they cannot be read.
    fn active_machine_runs(&self, machine: &str) -> Result<Vec<RunRecord>, RecordsError>;

    /// The run `id`'s record, if there is one.
    ///
    /// # Errors
    /// A [`RecordsError`] when it cannot be read.
    fn run(&self, id: &str) -> Result<Option<RunRecord>, RecordsError>;

    /// Write a run's record, replacing the one with its id.
    ///
    /// # Errors
    /// A [`RecordsError`] when it may not be durable. The old record, if any, stands, except when
    /// only the sync after the rename failed: the new one may then stand.
    fn put_run(&self, record: &RunRecord) -> Result<(), RecordsError>;
}

/// The host's records on disk (see the module's documentation for the layout).
#[derive(Debug)]
pub struct FileRecords {
    root: PathBuf,
    /// One writer at a time in this process, and no read while it renames, so two writes never
    /// race and a read never holds a file a rename replaces. Callers reach the one running host
    /// (step 10), so there is one process.
    lock: RwLock<()>,
    /// How many individual record files this instance has read from disk (machines and runs).
    reads: AtomicU64,
}

/// Each temporary file's own number in this process.
static TEMPORARY: AtomicU64 = AtomicU64::new(0);

const MACHINES: &str = "machines";
const RUNS: &str = "runs";
const BY_MACHINE: &str = "by-machine";
const ACTIVE_BY_MACHINE: &str = "active";
const INDEX_READY: &str = ".ready";
/// Versioned readiness marker content: bumped whenever the index layout gains a directory (v2
/// covers both `by-machine/` and `active/`), forcing a full backfill from `runs/*.json`.
const INDEX_READY_CONTENT: &[u8] = b"v2\n";

/// The per-machine index of run ids, stored at `by-machine/<machine-id>.json`, and the separate
/// active-only index stored at `active/<machine-id>.json` (removed when empty so policy checks
/// never deserialize retained run history).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct MachineRunsIndex {
    v: u32,
    runs: Vec<String>,
}

impl FileRecords {
    /// The records under `root`, which is made at the first write.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            lock: RwLock::new(()),
            reads: AtomicU64::new(0),
        }
    }

    /// The records in a workspace's state directory: `<state>/loamos/records`.
    pub fn in_state(state_dir: &Path) -> Self {
        Self::new(state_dir.join("loamos").join("records"))
    }

    /// Where the records are.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// How many machine and run record files this instance has read from disk.
    pub fn record_reads(&self) -> u64 {
        self.reads.load(Ordering::Relaxed)
    }

    fn file(&self, kind: &str, id: &str) -> Result<PathBuf, RecordsError> {
        check_id(id)?;
        Ok(self.root.join(kind).join(format!("{id}.json")))
    }

    fn write<T: Serialize>(&self, kind: &str, id: &str, record: &T) -> Result<(), RecordsError> {
        let path = self.file(kind, id)?;
        let bytes = serialize_record(kind, id, record)?;
        let _guard = self
            .lock
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        write_atomically(&path, &bytes).map_err(|error| {
            RecordsError::new(format!(
                "the {kind} record `{id}` was not written to {}: {error}",
                path.display()
            ))
        })
    }

    fn read<T: DeserializeOwned>(&self, kind: &str, id: &str) -> Result<Option<T>, RecordsError> {
        let path = self.file(kind, id)?;
        let _guard = self
            .lock
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.read_unlocked(&path)
    }

    fn read_unlocked<T: DeserializeOwned>(&self, path: &Path) -> Result<Option<T>, RecordsError> {
        match fs::read(path) {
            Ok(bytes) => {
                self.reads.fetch_add(1, Ordering::Relaxed);
                parse(path, &bytes).map(Some)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(RecordsError::new(format!(
                "{} cannot be read: {error}",
                path.display()
            ))),
        }
    }

    fn read_all<T: DeserializeOwned>(&self, kind: &str) -> Result<Vec<T>, RecordsError> {
        let _guard = self
            .lock
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.read_all_unlocked(kind)
    }

    fn read_all_unlocked<T: DeserializeOwned>(&self, kind: &str) -> Result<Vec<T>, RecordsError> {
        let dir = self.root.join(kind);
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => {
                return Err(RecordsError::new(format!(
                    "{} cannot be read: {error}",
                    dir.display()
                )));
            }
        };
        let mut paths = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|error| {
                RecordsError::new(format!("{} cannot be read: {error}", dir.display()))
            })?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            // A temporary file a crash left before its rename is not a record.
            if name.starts_with('.') || !name.ends_with(".json") {
                continue;
            }
            paths.push(entry.path());
        }
        paths.sort();
        paths
            .iter()
            .map(|path| {
                let bytes = fs::read(path).map_err(|error| {
                    RecordsError::new(format!("{} cannot be read: {error}", path.display()))
                })?;
                self.reads.fetch_add(1, Ordering::Relaxed);
                parse(path, &bytes)
            })
            .collect()
    }

    fn index_ready_path(&self) -> PathBuf {
        self.root.join(BY_MACHINE).join(INDEX_READY)
    }

    fn is_index_ready(&self) -> bool {
        fs::read(self.index_ready_path()).is_ok_and(|bytes| bytes == INDEX_READY_CONTENT)
    }

    fn write_index_ready_locked(&self) -> Result<(), RecordsError> {
        let ready = self.index_ready_path();
        write_atomically(&ready, INDEX_READY_CONTENT).map_err(|error| {
            RecordsError::new(format!(
                "the machine runs index marker was not written to {}: {error}",
                ready.display()
            ))
        })
    }

    /// Ensure the `by-machine/` and `active/` indexes are complete and current (signalled by
    /// `by-machine/.ready` carrying [`INDEX_READY_CONTENT`]), backfilling both from `runs/*.json`
    /// if the marker is absent or from an older layout version. Hold `self.lock.write()`.
    fn ensure_index_locked(&self) -> Result<(), RecordsError> {
        if self.is_index_ready() {
            return Ok(());
        }
        let index_dir = self.root.join(BY_MACHINE);
        let runs: Vec<RunRecord> = self.read_all_unlocked(RUNS)?;
        fs::create_dir_all(&index_dir).map_err(|error| {
            RecordsError::new(format!("{} cannot be made: {error}", index_dir.display()))
        })?;
        self.write_index_map_locked(&runs)?;
        self.write_index_ready_locked()
    }

    /// Rebuild every `by-machine/<machine>.json` file from `runs/*.json`: reconciles after a
    /// crash or manual edit (step 7 recovery).
    ///
    /// # Errors
    /// A [`RecordsError`] when runs cannot be read or the index cannot be written.
    pub fn rebuild_index(&self) -> Result<(), RecordsError> {
        let _guard = self
            .lock
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let runs: Vec<RunRecord> = self.read_all_unlocked(RUNS)?;
        let index_dir = self.root.join(BY_MACHINE);
        fs::create_dir_all(&index_dir).map_err(|error| {
            RecordsError::new(format!("{} cannot be made: {error}", index_dir.display()))
        })?;
        let mut live: BTreeSet<String> = BTreeSet::new();
        let mut live_active: BTreeSet<String> = BTreeSet::new();
        for run in &runs {
            live.insert(run.machine.clone());
            if is_policy_active(run) {
                live_active.insert(run.machine.clone());
            }
        }
        self.write_index_map_locked(&runs)?;
        for (dir, keep) in [
            (index_dir, &live),
            (self.root.join(ACTIVE_BY_MACHINE), &live_active),
        ] {
            if let Ok(entries) = fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    if let Some(stem) = name.strip_suffix(".json")
                        && !name.starts_with('.')
                        && !keep.contains(stem)
                    {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
        }
        self.write_index_ready_locked()
    }

    fn write_index_map_locked(&self, runs: &[RunRecord]) -> Result<(), RecordsError> {
        let mut grouped: BTreeMap<&str, (BTreeSet<&str>, BTreeSet<&str>)> = BTreeMap::new();
        for run in runs {
            let entry = grouped.entry(run.machine.as_str()).or_default();
            entry.0.insert(run.id.as_str());
            if is_policy_active(run) {
                entry.1.insert(run.id.as_str());
            }
        }
        for (machine, (ids, active)) in grouped {
            let path = self.file(BY_MACHINE, machine)?;
            let index = MachineRunsIndex {
                v: RECORD_VERSION,
                runs: ids.into_iter().map(str::to_owned).collect(),
            };
            let bytes = serialize_record(BY_MACHINE, machine, &index)?;
            write_atomically(&path, &bytes).map_err(|error| {
                RecordsError::new(format!(
                    "the machine runs index `{machine}` was not written to {}: {error}",
                    path.display()
                ))
            })?;
            let active_path = self.file(ACTIVE_BY_MACHINE, machine)?;
            if active.is_empty() {
                let _ = fs::remove_file(&active_path);
            } else {
                let active_index = MachineRunsIndex {
                    v: RECORD_VERSION,
                    runs: active.into_iter().map(str::to_owned).collect(),
                };
                let active_bytes = serialize_record(ACTIVE_BY_MACHINE, machine, &active_index)?;
                write_atomically(&active_path, &active_bytes).map_err(|error| {
                    RecordsError::new(format!(
                        "the active runs index `{machine}` was not written to {}: {error}",
                        active_path.display()
                    ))
                })?;
            }
        }
        Ok(())
    }

    fn ensure_ready_for_read(&self) -> Result<(), RecordsError> {
        if !self.is_index_ready() && self.root.join(RUNS).is_dir() {
            let _guard = self
                .lock
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.ensure_index_locked()?;
        }
        Ok(())
    }

    fn read_index_unlocked(
        &self,
        kind: &str,
        machine: &str,
    ) -> Result<Option<MachineRunsIndex>, RecordsError> {
        let path = self.file(kind, machine)?;
        match fs::read(&path) {
            Ok(bytes) => parse(&path, &bytes).map(Some),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(RecordsError::new(format!(
                "{} cannot be read: {error}",
                path.display()
            ))),
        }
    }
}

fn serialize_record<T: Serialize>(
    kind: &str,
    id: &str,
    record: &T,
) -> Result<Vec<u8>, RecordsError> {
    let mut bytes = serde_json::to_vec_pretty(record).map_err(|error| {
        RecordsError::new(format!(
            "the {kind} record `{id}` cannot be written: {error}"
        ))
    })?;
    bytes.push(b'\n');
    Ok(bytes)
}

impl Records for FileRecords {
    fn machines(&self) -> Result<Vec<MachineRecord>, RecordsError> {
        self.read_all(MACHINES)
    }

    fn machine(&self, id: &str) -> Result<Option<MachineRecord>, RecordsError> {
        self.read(MACHINES, id)
    }

    fn put_machine(&self, record: &MachineRecord) -> Result<(), RecordsError> {
        self.write(MACHINES, &record.id, record)
    }

    fn runs(&self) -> Result<Vec<RunRecord>, RecordsError> {
        self.read_all(RUNS)
    }

    fn machine_runs(&self, machine: &str) -> Result<Vec<RunRecord>, RecordsError> {
        check_id(machine)?;
        self.ensure_ready_for_read()?;
        let _guard = self
            .lock
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(index) = self.read_index_unlocked(BY_MACHINE, machine)? else {
            return Ok(Vec::new());
        };
        let mut runs = Vec::with_capacity(index.runs.len());
        for id in &index.runs {
            let path = self.file(RUNS, id)?;
            // A crash between writing the index and writing the run file, or a pruned run file,
            // leaves an absent file: skip it cleanly.
            if let Some(run) = self.read_unlocked::<RunRecord>(&path)?
                && run.machine == machine
            {
                runs.push(run);
            }
        }
        runs.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(runs)
    }

    fn active_machine_runs(&self, machine: &str) -> Result<Vec<RunRecord>, RecordsError> {
        check_id(machine)?;
        self.ensure_ready_for_read()?;
        let _guard = self
            .lock
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(index) = self.read_index_unlocked(ACTIVE_BY_MACHINE, machine)? else {
            return Ok(Vec::new());
        };
        let mut runs = Vec::with_capacity(index.runs.len());
        for id in &index.runs {
            let path = self.file(RUNS, id)?;
            if let Some(run) = self.read_unlocked::<RunRecord>(&path)?
                && run.machine == machine
                && is_policy_active(&run)
            {
                runs.push(run);
            }
        }
        runs.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(runs)
    }

    fn run(&self, id: &str) -> Result<Option<RunRecord>, RecordsError> {
        self.read(RUNS, id)
    }

    fn put_run(&self, record: &RunRecord) -> Result<(), RecordsError> {
        let run_path = self.file(RUNS, &record.id)?;
        let index_path = self.file(BY_MACHINE, &record.machine)?;
        let active_path = self.file(ACTIVE_BY_MACHINE, &record.machine)?;
        let run_bytes = serialize_record(RUNS, &record.id, record)?;
        let _guard = self
            .lock
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.ensure_index_locked()?;
        let mut ids: BTreeSet<String> = self
            .read_index_unlocked(BY_MACHINE, &record.machine)?
            .map_or_else(BTreeSet::new, |index| index.runs.into_iter().collect());
        let mut active: BTreeSet<String> = self
            .read_index_unlocked(ACTIVE_BY_MACHINE, &record.machine)?
            .map_or_else(BTreeSet::new, |index| index.runs.into_iter().collect());
        let now_active = is_policy_active(record);
        // Index additions BEFORE writing the run record so a crash never leaves a durable run
        // unindexed.
        if ids.insert(record.id.clone()) {
            let index = MachineRunsIndex {
                v: RECORD_VERSION,
                runs: ids.iter().cloned().collect(),
            };
            let index_bytes = serialize_record(BY_MACHINE, &record.machine, &index)?;
            write_atomically(&index_path, &index_bytes).map_err(|error| {
                RecordsError::new(format!(
                    "the machine runs index `{}` was not written to {}: {error}",
                    record.machine,
                    index_path.display()
                ))
            })?;
        }
        if now_active && active.insert(record.id.clone()) {
            let active_index = MachineRunsIndex {
                v: RECORD_VERSION,
                runs: active.iter().cloned().collect(),
            };
            let active_bytes = serialize_record(ACTIVE_BY_MACHINE, &record.machine, &active_index)?;
            write_atomically(&active_path, &active_bytes).map_err(|error| {
                RecordsError::new(format!(
                    "the active runs index `{}` was not written to {}: {error}",
                    record.machine,
                    active_path.display()
                ))
            })?;
        }
        write_atomically(&run_path, &run_bytes).map_err(|error| {
            RecordsError::new(format!(
                "the {RUNS} record `{}` was not written to {}: {error}",
                record.id,
                run_path.display()
            ))
        })?;
        // Deactivating a run updates `active/` AFTER the finished run record is durable so a crash
        // in between never prematurely drops an active run from the policy guard.
        if !now_active && active.remove(&record.id) {
            if active.is_empty() {
                match fs::remove_file(&active_path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(RecordsError::new(format!(
                            "the active runs index `{}` was not removed at {}: {error}",
                            record.machine,
                            active_path.display()
                        )));
                    }
                }
            } else {
                let active_index = MachineRunsIndex {
                    v: RECORD_VERSION,
                    runs: active.iter().cloned().collect(),
                };
                let active_bytes =
                    serialize_record(ACTIVE_BY_MACHINE, &record.machine, &active_index)?;
                write_atomically(&active_path, &active_bytes).map_err(|error| {
                    RecordsError::new(format!(
                        "the active runs index `{}` was not written to {}: {error}",
                        record.machine,
                        active_path.display()
                    ))
                })?;
            }
        }
        Ok(())
    }
}

/// An id is a file name: lowercase letters, digits and `-`, at most 64, starting with a letter
/// or digit and holding a `-` (`m-01`, `r-21`). The `-` also keeps out every name Windows
/// reserves for a device (`CON`, `NUL`, `COM1`), which none of them has.
fn check_id(id: &str) -> Result<(), RecordsError> {
    if is_record_id(id) {
        Ok(())
    } else {
        Err(RecordsError::new(format!(
            "`{id}` is not a record id (lowercase letters, digits and `-`, with a `-`, at most 64)"
        )))
    }
}

/// Whether `id` can name a record ([`check_id`]'s rule), so a command answers an id that cannot
/// as one that names nothing.
pub fn is_record_id(id: &str) -> bool {
    id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && id
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && id.contains('-')
}

fn parse<T: DeserializeOwned>(path: &Path, bytes: &[u8]) -> Result<T, RecordsError> {
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|error| {
        RecordsError::new(format!("{} is not a record: {error}", path.display()))
    })?;
    let version = value.get("v").and_then(serde_json::Value::as_u64);
    if version != Some(u64::from(RECORD_VERSION)) {
        return Err(RecordsError::new(format!(
            "{} is a record of version {}, and this host reads version {RECORD_VERSION}",
            path.display(),
            version.map_or_else(|| "none".to_owned(), |v| v.to_string())
        )));
    }
    serde_json::from_value(value)
        .map_err(|error| RecordsError::new(format!("{} is not a record: {error}", path.display())))
}

/// Write `bytes` to `path` so that a crash at any point leaves the old file or the new one:
/// a temporary file beside it, synced, renamed over it, and on Unix the directory synced too, so
/// the rename itself is durable. On Unix each directory this makes is synced into its parent.
fn write_atomically(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("a record's path has no directory"))?;
    if !dir.is_dir() {
        // The topmost directory that does not exist yet, so its new entry can be synced too.
        let mut made = dir;
        while let Some(parent) = made.parent() {
            if parent.as_os_str().is_empty() || parent.is_dir() {
                break;
            }
            made = parent;
        }
        fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            let mut synced = Some(dir);
            while let Some(here) = synced {
                if let Some(parent) = here.parent().filter(|p| !p.as_os_str().is_empty()) {
                    fs::File::open(parent)?.sync_all()?;
                }
                synced = if here == made { None } else { here.parent() };
            }
        }
        #[cfg(not(unix))]
        let _ = made;
    }
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::other("a record's path has no file name"))?
        .to_string_lossy();
    let temporary = dir.join(format!(
        ".{name}.{}.{}.tmp",
        std::process::id(),
        TEMPORARY.fetch_add(1, Ordering::SeqCst)
    ));
    let written = (|| {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        // Replaces the old record in one step, on Windows too (std's `rename` replaces an
        // existing file there).
        fs::rename(&temporary, path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written?;
    #[cfg(unix)]
    fs::File::open(dir)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn machine(id: &str, state: MachineState) -> MachineRecord {
        MachineRecord {
            v: RECORD_VERSION,
            id: id.to_owned(),
            repository: "example-repo".to_owned(),
            branch: "fix/tokens".to_owned(),
            size: Some("standard".to_owned()),
            limits: None,
            image: Some(ImageRecord {
                name: "example-image".to_owned(),
                digest: format!("sha256:{}", "a".repeat(64)),
            }),
            state,
            created_at: Some("2030-02-03T10:00:00Z".to_owned()),
            expires_at: None,
            destroyed_at: None,
            destroyed_by: None,
            reason: None,
            container: Some(crate::runtime::container_name(id)),
            volumes: crate::runtime::machine_volumes(id, "example-repo"),
            dispatch_id: None,
            stop_pending: false,
            last_run: None,
            settling: None,
        }
    }

    fn run(id: &str, state: RunState) -> RunRecord {
        RunRecord {
            v: RECORD_VERSION,
            id: id.to_owned(),
            machine: "m-01".to_owned(),
            head: "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3".to_owned(),
            base: Some("0f".repeat(20)),
            tree: None,
            state,
            fault: None,
            failed: None,
            limit: None,
            usage: None,
            reason: None,
            recovered: None,
            steps: vec![StepRecord {
                label: "validate".to_owned(),
                args: vec!["pnpm".to_owned(), "verify".to_owned()],
                env: None,
                timeout_seconds: Some(5400),
                pass_line: None,
                network: "none".to_owned(),
                code: None,
                timed_out: None,
                duration_ms: None,
                log_start: None,
                log_end: None,
                host_env: None,
                connections: None,
            }],
            branch: None,
            size: None,
            image: None,
            outputs: Vec::new(),
            log: None,
            started_at: Some("2030-02-03T10:00:00Z".to_owned()),
            ended_at: None,
            dispatch_id: None,
            stop_unconfirmed: None,
        }
    }

    #[test]
    fn records_survive_a_new_host_process() {
        let dir = tempfile::tempdir().unwrap();
        let records = FileRecords::in_state(dir.path());
        assert!(records.machines().unwrap().is_empty());
        assert_eq!(records.run("r-1").unwrap(), None);
        records
            .put_machine(&machine("m-01", MachineState::Ready))
            .unwrap();
        records
            .put_machine(&machine("m-02", MachineState::Busy))
            .unwrap();
        records.put_run(&run("r-1", RunState::Running)).unwrap();
        // Replacing a record keeps one file for it.
        let mut passed = run("r-1", RunState::Passed);
        passed.ended_at = Some("2030-02-03T10:10:00Z".to_owned());
        records.put_run(&passed).unwrap();
        drop(records);

        let again = FileRecords::in_state(dir.path());
        assert_eq!(
            again.root(),
            dir.path().join("loamos").join("records").as_path()
        );
        let machines = again.machines().unwrap();
        assert_eq!(
            machines.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["m-01", "m-02"]
        );
        assert_eq!(machines[1], machine("m-02", MachineState::Busy));
        assert_eq!(again.runs().unwrap(), vec![passed.clone()]);
        assert_eq!(again.run("r-1").unwrap(), Some(passed));
        assert_eq!(
            fs::read_dir(again.root().join("runs")).unwrap().count(),
            1,
            "no temporary file is left"
        );
    }

    #[test]
    fn a_record_is_camel_case_json_with_its_version() {
        let dir = tempfile::tempdir().unwrap();
        let records = FileRecords::new(dir.path());
        records
            .put_machine(&machine("m-01", MachineState::Ready))
            .unwrap();
        let text = fs::read_to_string(dir.path().join("machines").join("m-01.json")).unwrap();
        let value: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["v"], 1);
        assert_eq!(value["for"], "fix/tokens");
        assert_eq!(value["createdAt"], "2030-02-03T10:00:00Z");
        assert_eq!(value["volumes"]["work"], "loam-os-m-01-work");
        assert!(value.get("destroyedBy").is_none());
        assert!(text.ends_with('\n'));
    }

    #[test]
    fn a_crash_before_the_rename_leaves_the_old_record() {
        let dir = tempfile::tempdir().unwrap();
        let records = FileRecords::new(dir.path());
        let old = machine("m-01", MachineState::Busy);
        records.put_machine(&old).unwrap();
        // What a crash between the temporary file's write and its rename leaves: a torn
        // temporary file beside the record.
        fs::write(
            dir.path().join("machines").join(".m-01.json.1.0.tmp"),
            b"{\"v\":1,\"id\":\"m-01\",\"sta",
        )
        .unwrap();
        assert_eq!(records.machines().unwrap(), vec![old.clone()]);
        assert_eq!(records.machine("m-01").unwrap(), Some(old));
    }

    #[test]
    fn a_record_that_is_not_one_is_an_error_that_names_its_file() {
        let dir = tempfile::tempdir().unwrap();
        let records = FileRecords::new(dir.path());
        fs::create_dir_all(dir.path().join("runs")).unwrap();
        fs::write(dir.path().join("runs").join("r-1.json"), b"{\"v\":1").unwrap();
        let error = records.runs().unwrap_err();
        assert!(error.message.contains("r-1.json"), "{error}");
        fs::write(
            dir.path().join("runs").join("r-1.json"),
            b"{\"v\":2,\"id\":\"r-1\"}",
        )
        .unwrap();
        let error = records.run("r-1").unwrap_err();
        assert!(error.message.contains("version 2"), "{error}");
    }

    #[test]
    fn an_id_is_never_a_path() {
        let dir = tempfile::tempdir().unwrap();
        let records = FileRecords::new(dir.path());
        for bad in [
            "",
            "../m-01",
            "m/01",
            ".m-01",
            "m_01",
            "M-01",
            "con",
            "nul",
            "m01",
            &format!("m-{}", "1".repeat(63)),
        ] {
            assert!(records.machine(bad).is_err(), "{bad}");
            assert!(
                records
                    .put_machine(&machine(bad, MachineState::Ready))
                    .is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_write_that_fails_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let records = FileRecords::new(dir.path());
        let old = machine("m-01", MachineState::Ready);
        records.put_machine(&old).unwrap();
        // A directory where the record's file goes cannot be renamed over.
        let blocked = FileRecords::new(dir.path().join("blocked"));
        fs::create_dir_all(
            dir.path()
                .join("blocked")
                .join("machines")
                .join("m-01.json"),
        )
        .unwrap();
        assert!(blocked.put_machine(&old).is_err());
        let left: Vec<_> = fs::read_dir(dir.path().join("blocked").join("machines"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["m-01.json"]);
    }

    #[test]
    fn states_read_as_the_commands_name_them() {
        assert_eq!(
            serde_json::to_value(RunState::TimedOut).unwrap(),
            "timed-out"
        );
        assert_eq!(
            serde_json::to_value(RunState::OverLimit).unwrap(),
            "over-limit"
        );
        assert_eq!(
            serde_json::to_value(MachineState::Destroyed).unwrap(),
            "destroyed"
        );
        assert!(!MachineState::Destroyed.is_active());
        assert!(MachineState::Broken.is_active());
        assert!(RunState::Lost.is_final());
        assert!(!RunState::Running.is_final());
    }

    #[test]
    fn machine_runs_reads_only_that_machines_runs_with_many_retained_runs() {
        let dir = tempfile::tempdir().unwrap();
        let records = FileRecords::new(dir.path());
        for machine_idx in 0..20 {
            let m = format!("m-other{machine_idx:02}");
            for run_idx in 0..10 {
                let mut r = run(
                    &format!("r-o{machine_idx:02}-{run_idx:02}"),
                    RunState::Passed,
                );
                r.machine.clone_from(&m);
                records.put_run(&r).unwrap();
            }
        }
        let mut mine_a = run("r-mine01", RunState::Passed);
        mine_a.machine = "m-target".to_owned();
        let mut mine_b = run("r-mine02", RunState::Running);
        mine_b.machine = "m-target".to_owned();
        records.put_run(&mine_a).unwrap();
        records.put_run(&mine_b).unwrap();

        // Reading `m-target` reads only its 2 runs, not the 200 retained runs on other machines.
        let before = records.record_reads();
        let found = records.machine_runs("m-target").unwrap();
        let after = records.record_reads();
        assert_eq!(found, vec![mine_a, mine_b]);
        assert_eq!(after - before, 2);

        // Reading a machine with no runs does 0 run record reads.
        let before = records.record_reads();
        assert!(records.machine_runs("m-empty").unwrap().is_empty());
        assert_eq!(records.record_reads() - before, 0);
    }

    #[test]
    fn an_unindexed_workspace_backfills_once_and_skips_missing_files() {
        let dir = tempfile::tempdir().unwrap();
        // Write raw run files without a `by-machine/` directory (upgraded workspace).
        let runs_dir = dir.path().join("runs");
        fs::create_dir_all(&runs_dir).unwrap();
        let mut r1 = run("r-legacy1", RunState::Passed);
        r1.machine = "m-01".to_owned();
        let mut r2 = run("r-legacy2", RunState::Passed);
        r2.machine = "m-02".to_owned();
        fs::write(
            runs_dir.join("r-legacy1.json"),
            serde_json::to_vec_pretty(&r1).unwrap(),
        )
        .unwrap();
        fs::write(
            runs_dir.join("r-legacy2.json"),
            serde_json::to_vec_pretty(&r2).unwrap(),
        )
        .unwrap();

        let records = FileRecords::new(dir.path());
        assert_eq!(records.machine_runs("m-01").unwrap(), vec![r1.clone()]);
        assert!(dir.path().join("by-machine").is_dir());

        // Subsequent look reads only m-01's 1 run.
        let before = records.record_reads();
        assert_eq!(records.machine_runs("m-01").unwrap(), vec![r1]);
        assert_eq!(records.record_reads() - before, 1);

        // Removing a run file (as host-prune or a mid-write crash does) is skipped cleanly.
        fs::remove_file(runs_dir.join("r-legacy1.json")).unwrap();
        assert!(records.machine_runs("m-01").unwrap().is_empty());
        records.rebuild_index().unwrap();
        assert!(!dir.path().join("by-machine").join("m-01.json").exists());
        assert_eq!(records.machine_runs("m-02").unwrap(), vec![r2]);
    }

    #[test]
    fn an_interrupted_backfill_retries_until_ready_marker_exists() {
        let dir = tempfile::tempdir().unwrap();
        let runs_dir = dir.path().join("runs");
        fs::create_dir_all(&runs_dir).unwrap();
        // Simulate a crash right after creating `by-machine/` before writing its `.ready` marker.
        fs::create_dir_all(dir.path().join("by-machine")).unwrap();
        let mut r1 = run("r-legacy1", RunState::Running);
        r1.machine = "m-01".to_owned();
        let mut r2 = run("r-legacy2", RunState::Passed);
        r2.machine = "m-02".to_owned();
        fs::write(
            runs_dir.join("r-legacy1.json"),
            serde_json::to_vec_pretty(&r1).unwrap(),
        )
        .unwrap();
        fs::write(
            runs_dir.join("r-legacy2.json"),
            serde_json::to_vec_pretty(&r2).unwrap(),
        )
        .unwrap();

        let records = FileRecords::new(dir.path());
        assert_eq!(records.machine_runs("m-01").unwrap(), vec![r1.clone()]);
        assert_eq!(
            records.active_machine_runs("m-01").unwrap(),
            vec![r1.clone()]
        );
        assert_eq!(records.machine_runs("m-02").unwrap(), vec![r2]);
        assert!(records.active_machine_runs("m-02").unwrap().is_empty());
        assert_eq!(
            fs::read(dir.path().join("by-machine").join(".ready")).unwrap(),
            b"v2\n"
        );

        // An older v1 `.ready` marker (`1\n`) without `active/` also triggers a full backfill.
        let _ = fs::remove_dir_all(dir.path().join("active"));
        fs::write(dir.path().join("by-machine").join(".ready"), b"1\n").unwrap();
        assert_eq!(records.active_machine_runs("m-01").unwrap(), vec![r1]);
        assert_eq!(
            fs::read(dir.path().join("by-machine").join(".ready")).unwrap(),
            b"v2\n"
        );
    }
}
