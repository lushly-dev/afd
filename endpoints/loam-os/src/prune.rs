//! `host-prune` (M1 step 8, #2920): what the host cannot account for, and what is past its keeping
//! time, removed with a record of what went (the proposal's job 16).
//!
//! - **Unlisted objects:** containers and volumes on the runtime that carry the host's label and
//!   this workspace's id and that no active machine's or checkpoint's record names, as
//!   `host-status` counts them (retired legacy shared cache volumes are pruned once no active
//!   machine mounts them). What carries another workspace's id, or none, is listed as unowned and
//!   never touched.
//! - **Expired checkpoints:** older ready checkpoints beyond each repository’s allowance,
//!   once the last machine made from them is destroyed.
//! - **Expired runs:** a run's record, with its log, outputs and bundle on the host's computer,
//!   once it ended more than `retention.records_days` ago; and a run's log alone once it ended
//!   more than `retention.logs_days` ago, marked on its record (`logExpired`). A log or an output
//!   folder no record names goes too.
//! - **Expired machines:** a destroyed machine's record once it was destroyed more than
//!   `retention.records_days` ago and no run's record that remains names it.
//! - **Mirror commits** that no run's record names, in every mirror the host has
//!   ([`Source::prune_commits`]), the records read inside the mirror's own lock.
//!
//! Nothing of an active machine (any state but `destroyed`) is removed: not its objects, not its
//! runs' records or logs. `run-start` replaces a machine's `work` when a run's record names it
//! (#3167), so a used machine never reads as fresh, and a running run is never touched.
//!
//! It takes the lock `machine-create`, `machine-destroy` and `run-start` hold while it lists the
//! leftovers, logs and output folders and while it removes a leftover, so an object a create has
//! made and not yet recorded is never taken for one, and lets it go for the rest: a destroyed
//! machine is never active again, and a run's commits are fetched again under the mirror's own
//! lock. It trims the runtime's data disk after it removes anything there, as a destroy does.
//!
//! **Order.** Least recently tried first, across every kind (checkpoints, leftovers, runs, logs, stray files,
//! machines' records, mirrors): what no call has tried yet, in that order, then the rest by the
//! turn each was last tried at; a failure, and every scan of a mirror, takes a new, later turn
//! ([`PruneMemory`], kept for each workspace). So whatever keeps failing, or is slow, takes its
//! turn after everything else, and everything comes to the front in time. Every mirror is a
//! candidate at every prune, with no mark of what was scanned, so a host with many mirrors clears
//! them over several prunes. With time left, what the runs a call removed no longer name (their
//! machines' records, and their commits, every mirror scanned again) goes in the same call.
//!
//! **Time.** A compiled call's deadline is 25 s, past which the caller gets `OUTCOME_UNKNOWN`. So
//! every part counts from the call's start: the disk measure is waited for at most
//! [`MEASURE_WAIT`], the lock at most until [`LOCK_WAIT`] (else `HOST_BUSY`), and no removal or
//! mirror starts past [`PRUNE_BUDGET`]. That is when work stops starting, not a bound on the one
//! in flight: a runtime removal is two calls of the runtime's own timeout, 5 s by default, a
//! mirror two `git` calls of [`crate::source::PRUNE_GIT`], and an output folder as long as its
//! files take. What is left over is the next call's: `more: true`.

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use umbel_sdk::{Cx, Outcome, failure, success};

use crate::config::Config;
use crate::disk::{DiskGauge, Trimmer};
use crate::machines::{gb, now_ms, parse, records_unreadable, runtime_unavailable};
use crate::records::{
    CheckpointRecord, MachineRecord, Records, RunRecord, is_policy_active, is_record_id,
};
use crate::runtime::{Disk, Runtime};
use crate::source::Source;
use crate::supervisor::Dirs;

/// Past this, counted from the call's start, a prune starts no new removal and no mirror, and
/// answers `more: true`.
pub const PRUNE_BUDGET: Duration = Duration::from_secs(12);

/// The longest a prune waits, counted from the call's start, for the lock a machine's make,
/// destroy or run start holds.
pub(crate) const LOCK_WAIT: Duration = Duration::from_secs(8);

/// The longest a prune waits for the disk measure that sizes the leftovers.
pub(crate) const MEASURE_WAIT: Duration = Duration::from_secs(4);

/// The most leftovers one answer lists by name; `orphansTotal` counts them all.
const LISTED: usize = 100;

const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PruneInput {
    #[serde(default)]
    dry_run: bool,
}

/// What `host-prune` needs of the host.
pub(crate) struct Prune<'a> {
    pub(crate) config: &'a Config,
    pub(crate) runtime: &'a Arc<dyn Runtime>,
    pub(crate) records: &'a dyn Records,
    pub(crate) source: Option<Arc<dyn Source>>,
    pub(crate) dirs: Option<Dirs>,
    pub(crate) disk: &'a DiskGauge,
    pub(crate) disk_wait: Duration,
    pub(crate) trimmer: &'a Trimmer,
    pub(crate) lock: &'a Mutex<()>,
    /// The workspace's id: only what carries it is the host's to remove.
    pub(crate) host: &'a str,
    /// How long it may start new removals, from the call's start ([`PRUNE_BUDGET`]).
    pub(crate) budget: Duration,
    /// What each workspace's prunes keep between calls, by workspace id ([`PruneMemory`]).
    pub(crate) memory: &'a Mutex<BTreeMap<String, PruneMemory>>,
    /// The supervisor's shared state: until its rebuild at the host's start has succeeded,
    /// nothing is removed ([`host_recovering`]).
    pub(crate) supervision: Option<&'a Arc<crate::supervisor::Supervision>>,
}

/// What a workspace's prunes keep between calls.
#[derive(Debug, Clone, Default)]
pub(crate) struct PruneMemory {
    /// When each item was last tried and is still to do, by key, as a turn number: what no call
    /// has tried has no entry and goes first; a failure, and every scan of a mirror, takes a new,
    /// later turn; an item removed leaves.
    tried: BTreeMap<String, u64>,
    /// The same for a dry run's scans of the mirrors.
    dry_tried: BTreeMap<String, u64>,
    /// The last turn given.
    turn: u64,
}

/// Whether an attempt leaves its item to do again, at a later turn: a failure, and every scan of
/// a mirror, which is scanned again at a later prune.
fn takes_a_turn(item: &Work<'_>, attempt: &Attempt) -> bool {
    matches!(item, Work::Mirror(_)) || matches!(attempt, Attempt::Failed)
}

/// A call's attempts applied to `tried` as the memory holds it now, `began` being what the call
/// read at its start: each attempt that takes a turn gets the next one; one that removed its
/// item takes it out, unless another call has given it a newer turn since (so a late success
/// never erases a newer failure's turn); and a key the call began with that is no longer a
/// candidate goes, unless another call has given it a turn since.
fn merge_turns(
    tried: &mut BTreeMap<String, u64>,
    turn: &mut u64,
    began: &BTreeMap<String, u64>,
    attempted: &[(String, bool)],
    candidates: &BTreeSet<String>,
) {
    for (key, again) in attempted {
        if *again {
            *turn += 1;
            tried.insert(key.clone(), *turn);
        } else if tried.get(key) == began.get(key) {
            tried.remove(key);
        }
    }
    tried.retain(|key, value| candidates.contains(key) || began.get(key) != Some(value));
}

/// An instant a record keeps (`2030-02-03T10:00:00Z`), in epoch milliseconds.
pub(crate) fn instant(text: Option<&str>) -> Option<i64> {
    text.and_then(|text| afd::ClockInstant::parse(text).ok())
        .map(afd::ClockInstant::as_millis)
}

/// When a run ended, or, for a final run that kept no end, when it started.
fn ended(run: &RunRecord) -> Option<i64> {
    instant(run.ended_at.as_deref()).or_else(|| instant(run.started_at.as_deref()))
}

/// Only ready checkpoints count toward the repository's allowance. A live reference
/// protects an older checkpoint in addition to the newest ones.
fn expired_checkpoints<'a>(
    checkpoints: &'a [CheckpointRecord],
    machines: &[MachineRecord],
    keep: u32,
) -> Vec<&'a str> {
    let live: BTreeSet<_> = machines
        .iter()
        .filter(|m| m.state.is_active())
        .filter_map(|m| m.from.as_ref().map(|from| from.checkpoint.as_str()))
        .collect();
    let repositories: BTreeSet<_> = checkpoints
        .iter()
        .map(|cp| cp.repository.as_str())
        .collect();
    let mut expired = Vec::new();
    for repository in repositories {
        for (cp, _, _) in crate::checkpoints::classify(checkpoints, repository, None)
            .into_iter()
            .skip(keep as usize)
        {
            if !live.contains(cp.id.as_str()) {
                expired.push(cp.id.as_str());
            }
        }
    }
    expired
}

/// One leftover on the runtime.
struct Orphan {
    kind: &'static str,
    name: String,
    bytes: Option<u64>,
}

/// One thing a prune may remove.
enum Work<'r> {
    Checkpoint(&'r str),
    Orphan(&'r Orphan),
    Run(&'r RunRecord),
    Log(&'r RunRecord),
    StrayLog(&'r str),
    StrayOutputs(&'r str),
    Machine(&'r MachineRecord),
    Mirror(&'r str),
}

impl Work<'_> {
    /// Its key in [`PruneMemory`].
    fn key(&self) -> String {
        match self {
            Self::Checkpoint(id) => format!("checkpoint:{id}"),
            Self::Orphan(orphan) => format!("orphan:{}:{}", orphan.kind, orphan.name),
            Self::Run(run) => format!("run:{}", run.id),
            Self::Log(run) => format!("log:{}", run.id),
            Self::StrayLog(id) => format!("stray-log:{id}"),
            Self::StrayOutputs(id) => format!("stray-outputs:{id}"),
            Self::Machine(machine) => format!("machine:{}", machine.id),
            Self::Mirror(repository) => format!("mirror:{repository}"),
        }
    }
}

/// How an attempt went.
enum Attempt {
    /// Removed, or found gone: no longer waiting.
    Done,
    /// It failed, and waits for a later call.
    Failed,
}

/// What a call's round of attempts shares: its start, whether it is a dry run, the expired runs'
/// ids (a dry run's mirrors keep their commits) and a dry run's count.
struct Round<'a> {
    begun: Instant,
    dry_run: bool,
    expired_ids: &'a BTreeSet<&'a str>,
    commits_found: &'a mut usize,
}

/// What a prune removed, and what it could not.
#[derive(Default)]
struct Tally {
    checkpoints: usize,
    orphans: usize,
    runs: usize,
    logs: usize,
    outputs: usize,
    machines: usize,
    /// Runs' records marked with their log's expiry.
    marked: usize,
    /// Run outputs and bundles removed with an expired run, counted apart from their bytes.
    files: usize,
    commits: usize,
    /// Bytes freed that are known: the leftovers the last measure sized, and files.
    freed: u64,
    /// Whether a leftover was removed that no measure sized.
    unmeasured: bool,
    /// Leftovers the runtime did not remove.
    left: Vec<String>,
    /// The runs this call removed (or found gone).
    removed_runs: BTreeSet<String>,
    warnings: Vec<(&'static str, String)>,
    /// Whether the budget ran out before everything was done.
    partial: bool,
}

impl Tally {
    fn changed(&self) -> bool {
        self.orphans
            + self.checkpoints
            + self.runs
            + self.logs
            + self.outputs
            + self.machines
            + self.commits
            + self.marked
            + self.files
            > 0
    }
}

/// The bytes under `path`, never following a link.
fn file_bytes(path: &Path) -> u64 {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => std::fs::read_dir(path)
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .map(|entry| file_bytes(&entry.path()))
            .sum(),
        Ok(meta) => meta.len(),
        Err(_) => 0,
    }
}

/// What `path` is, never following a link: `None` when nothing is there.
fn what_is(path: &Path) -> io::Result<Option<std::fs::Metadata>> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn gone(removed: io::Result<()>, bytes: u64) -> io::Result<Option<u64>> {
    match removed {
        Ok(()) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Remove the file `path` (a log, a bundle): the bytes it held, or `None` when nothing was there.
/// A folder there is refused, never removed with what it holds; anything but absence is an error.
fn remove_file(path: &Path) -> io::Result<Option<u64>> {
    let Some(meta) = what_is(path)? else {
        return Ok(None);
    };
    if meta.is_dir() {
        return Err(io::Error::other(
            "it is a folder, not the file the host wrote",
        ));
    }
    gone(std::fs::remove_file(path), meta.len())
}

/// Remove the output folder `path` with what it holds: the bytes it held, or `None` when nothing
/// was there. Anything but a folder of its own (a file, a link) is refused.
fn remove_folder(path: &Path) -> io::Result<Option<u64>> {
    let Some(meta) = what_is(path)? else {
        return Ok(None);
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(io::Error::other("it is not a folder of the host's own"));
    }
    let bytes = file_bytes(path);
    gone(std::fs::remove_dir_all(path), bytes)
}

/// The run ids the entries of `folder` belong to: `<id><suffix>` names, or folders when `suffix`
/// is empty, whose id could be a run's. A folder that does not exist holds none.
fn ids_in(folder: &Path, suffix: &str) -> io::Result<Vec<String>> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        // A folder for outputs, a file for logs, never a link (the entry's own type).
        let kind = entry.file_type()?;
        let id = if suffix.is_empty() {
            if !kind.is_dir() {
                continue;
            }
            name
        } else {
            if !kind.is_file() {
                continue;
            }
            match name.strip_suffix(suffix) {
                Some(id) => id.to_owned(),
                None => continue,
            }
        };
        if is_record_id(&id) && id.starts_with("r-") {
            ids.push(id);
        }
    }
    ids.sort();
    Ok(ids)
}

/// The refusal of a prune that would remove something before the rebuild at the host's start has
/// succeeded: what a crashed create left is that rebuild's evidence, which it ties to the
/// journal's intent and reports (`restartedAt`), so a prune must not remove it first.
fn host_recovering() -> Outcome {
    failure(
        "HOST_RECOVERING",
        "the host has not yet rebuilt its records from the runtime since it started, so nothing is pruned before that rebuild has seen what a restart left",
        "Call host-prune again once the runtime answers and the rebuild has run (the supervisor retries it); a dry run (dryRun: true) shows what would go meanwhile.",
    )
    .with_retryable(true)
}

fn host_busy() -> Outcome {
    failure(
        "HOST_BUSY",
        "a machine was being made, destroyed or started for longer than a prune may wait",
        "Call host-prune again in a moment; nothing was removed.",
    )
    .with_retryable(true)
}

fn not_removed(path: &Path, error: &io::Error) -> (&'static str, String) {
    (
        "FILES_LEFT",
        format!("{} was not removed: {error}", path.display()),
    )
}

/// The leftovers on the runtime: what carries this workspace's id and no record names,
/// containers first (a volume a container still mounts cannot be removed), sized from `sizes`.
fn orphans_of(
    labelled: &crate::runtime::Labelled,
    listed: &crate::status::Listed,
    sizes: Option<&Disk>,
) -> Vec<Orphan> {
    let size = |name: &str, volume: bool| {
        sizes.and_then(|disk| {
            if volume {
                disk.volumes.get(name).copied()
            } else {
                disk.containers.get(name).copied()
            }
        })
    };
    labelled
        .containers
        .iter()
        .filter(|name| !listed.containers.contains(*name))
        .map(|name| Orphan {
            kind: "container",
            name: name.clone(),
            bytes: size(name, false),
        })
        .chain(
            labelled
                .volumes
                .iter()
                .filter(|name| !listed.volumes.contains(*name))
                .map(|name| Orphan {
                    kind: "volume",
                    name: name.clone(),
                    // An interrupted warm clone can leave machine volumes before
                    // its record exists. Either side of a reflink may share blocks.
                    bytes: if name.starts_with("loam-os-cp-") || name.starts_with("loam-os-m-") {
                        None
                    } else {
                        size(name, true)
                    },
                }),
        )
        .collect()
}

impl Prune<'_> {
    /// `host-prune`.
    pub(crate) fn prune(&self, input: Value, cx: &Cx) -> Outcome {
        match self.try_prune(input, cx) {
            Ok(outcome) | Err(outcome) => outcome,
        }
    }

    /// The lifecycle lock, waited for until [`LOCK_WAIT`] from `begun`.
    fn lock(&self, begun: Instant) -> Option<MutexGuard<'_, ()>> {
        loop {
            match self.lock.try_lock() {
                Ok(held) => return Some(held),
                Err(TryLockError::Poisoned(held)) => return Some(held.into_inner()),
                Err(TryLockError::WouldBlock) if begun.elapsed() >= LOCK_WAIT => return None,
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(20)),
            }
        }
    }

    #[allow(clippy::too_many_lines)]
    fn try_prune(&self, input: Value, cx: &Cx) -> Result<Outcome, Outcome> {
        let begun = Instant::now();
        let input: PruneInput = parse(input)?;
        let dry_run = input.dry_run;
        if !dry_run
            && self
                .supervision
                .is_some_and(|supervision| !supervision.started())
        {
            return Err(host_recovering());
        }
        let now = now_ms(cx)?;
        if let Err(error) = self.runtime.version() {
            return Err(runtime_unavailable(self.runtime.as_ref(), &error));
        }
        // What each leftover holds, from the host's kept measure, waited for before the lock.
        let measured = self
            .disk
            .labelled(Arc::clone(self.runtime), self.disk_wait.min(MEASURE_WAIT));
        // This workspace's memory, read now; what this call does to it is applied at its end to
        // what the memory holds then, so a call overlapping this one loses nothing it recorded.
        let remembered = self
            .memory
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(self.host)
            .cloned()
            .unwrap_or_default();
        let mut tally = Tally::default();

        // The snapshot, under the lock: the records, the runtime's labelled objects, the logs and
        // output folders. A run's record is written under it before its log, so a file listed
        // here with no record read here is no live run's.
        let held = self.lock(begun).ok_or_else(host_busy)?;
        let machines = self
            .records
            .machines()
            .map_err(|error| records_unreadable(&error))?;
        let runs = self
            .records
            .runs()
            .map_err(|error| records_unreadable(&error))?;
        let checkpoints = self
            .records
            .checkpoints()
            .map_err(|error| records_unreadable(&error))?;
        let expired_checkpoints =
            expired_checkpoints(&checkpoints, &machines, self.config.checkpoints.keep);
        let labelled = self
            .runtime
            .labelled(self.host)
            .map_err(|error| runtime_unavailable(self.runtime.as_ref(), &error))?;
        let listed = crate::status::listed(self.config, Some(self.records), Some(self.host))
            .map_err(|error| records_unreadable(&error))?;
        let orphans = orphans_of(&labelled, &listed, measured.as_ref().map(|(disk, _)| disk));
        let listings = self.dirs.as_ref().map(|dirs| {
            let (logs, outputs) = (dirs.logs(), dirs.outputs());
            let logs_listed = ids_in(&logs, ".log");
            let outputs_listed = ids_in(&outputs, "");
            ((logs, logs_listed), (outputs, outputs_listed))
        });
        drop(held);
        // Labelled objects that are not this workspace's: another workspace's on a shared
        // runtime, or a host's from before the workspace's id. Listed, never touched.
        let unowned: Vec<Value> = labelled
            .other_containers
            .iter()
            .map(|name| json!({ "kind": "container", "name": name }))
            .chain(
                labelled
                    .other_volumes
                    .iter()
                    .map(|name| json!({ "kind": "volume", "name": name })),
            )
            .collect();

        // A record whose id could not be a record's names no file the prune may make a path of.
        let (runs, invalid): (Vec<RunRecord>, Vec<RunRecord>) =
            runs.into_iter().partition(|run| is_record_id(&run.id));
        if !invalid.is_empty() {
            tally.warnings.push((
                "RECORDS_INVALID",
                format!(
                    "{} run record(s) have an id no record can have, so nothing of them was removed",
                    invalid.len()
                ),
            ));
        }
        let active: BTreeSet<&str> = machines
            .iter()
            .filter(|machine| machine.state.is_active())
            .map(|machine| machine.id.as_str())
            .collect();
        // What the active index names (#3247): a run cancelled without the runtime confirming its
        // stop still holds its machine (#3240), whatever the run's or the machine's record says,
        // so that run (its record and its log) and the machine's record stay; the machine's other
        // runs go in their time. Asked of each machine a removal could touch; one whose index
        // cannot be read is held whole, `None`.
        let mut held: BTreeMap<String, Option<BTreeSet<String>>> = BTreeMap::new();
        let touched: BTreeSet<&str> = runs
            .iter()
            .map(|run| run.machine.as_str())
            .chain(
                machines
                    .iter()
                    .filter(|machine| !machine.state.is_active())
                    .map(|machine| machine.id.as_str()),
            )
            .filter(|machine| !active.contains(machine))
            .collect();
        for machine in touched {
            match self.records.active_machine_runs(machine) {
                Ok(found) if found.is_empty() => {}
                Ok(found) => {
                    held.insert(
                        machine.to_owned(),
                        Some(found.into_iter().map(|run| run.id).collect()),
                    );
                }
                Err(error) => {
                    held.insert(machine.to_owned(), None);
                    tally.warnings.push((
                        "RECORDS_UNREADABLE",
                        format!(
                            "machine `{machine}`'s active runs cannot be read, so nothing of it was removed: {error}"
                        ),
                    ));
                }
            }
        }
        let records_before =
            now.saturating_sub(i64::from(self.config.retention.records_days) * DAY_MS);
        let logs_before = now.saturating_sub(i64::from(self.config.retention.logs_days) * DAY_MS);
        // Only a run that has ended, whose machine is not active, and whose end is known: an active
        // machine's records, with any stop or settle still to carry out (`stopPending`,
        // `settling`, M1 step 7), and its runs are never cleared.
        let ended_before = |run: &RunRecord, before: i64| {
            run.state.is_final()
                && !is_policy_active(run)
                && !active.contains(run.machine.as_str())
                && held
                    .get(&run.machine)
                    .is_none_or(|runs| runs.as_ref().is_some_and(|runs| !runs.contains(&run.id)))
                && ended(run).is_some_and(|at| at < before)
        };
        let has_log = |run: &RunRecord| {
            self.dirs
                .as_ref()
                .is_some_and(|dirs| dirs.log(&run.id).exists())
        };
        let expired_runs: Vec<&RunRecord> = runs
            .iter()
            .filter(|run| ended_before(run, records_before))
            .collect();
        let expired_ids: BTreeSet<&str> = expired_runs.iter().map(|run| run.id.as_str()).collect();
        // A kept run's log past its own keeping time, not yet marked: a mark that failed to be
        // written is tried again, its file gone or not.
        let expired_logs: Vec<&RunRecord> = runs
            .iter()
            .filter(|run| !expired_ids.contains(run.id.as_str()))
            .filter(|run| run.log_expired != Some(true) && ended_before(run, logs_before))
            .filter(|run| run.log.is_some() || has_log(run))
            .collect();
        // A log or an output folder whose run has no record: what a crash or a removal that did
        // not finish left.
        let known: BTreeSet<&str> = invalid
            .iter()
            .chain(&runs)
            .map(|run| run.id.as_str())
            .collect();
        let stray = |(folder, listed): (PathBuf, io::Result<Vec<String>>), tally: &mut Tally| {
            match listed {
                Ok(ids) => ids
                    .into_iter()
                    .filter(|id| !known.contains(id.as_str()))
                    .collect::<Vec<_>>(),
                Err(error) => {
                    tally.warnings.push(not_removed(&folder, &error));
                    Vec::new()
                }
            }
        };
        let (stray_logs, stray_outputs) = match listings {
            Some((logs, outputs)) => (stray(logs, &mut tally), stray(outputs, &mut tally)),
            None => (Vec::new(), Vec::new()),
        };
        let expired_log_count = expired_runs.iter().filter(|run| has_log(run)).count()
            + expired_logs.iter().filter(|run| has_log(run)).count()
            + stray_logs.len();
        // Destroyed machines' records that no run that remains names, as the snapshot has them: a
        // machine whose last run this call removes goes at the next.
        let named: BTreeSet<&str> = invalid
            .iter()
            .chain(&runs)
            .filter(|run| !dry_run || !expired_ids.contains(run.id.as_str()))
            .map(|run| run.machine.as_str())
            .collect();
        let expired_machines: Vec<&MachineRecord> = machines
            .iter()
            .filter(|machine| {
                !machine.state.is_active()
                    && !held.contains_key(&machine.id)
                    && !named.contains(machine.id.as_str())
                    && instant(machine.destroyed_at.as_deref())
                        .is_some_and(|at| at < records_before)
            })
            .collect();

        // Every mirror on disk, configured or not, at every prune: no mark says one was scanned,
        // so a mirror that appears, or a commit a run's record stops naming, is reached by the
        // next prune whose budget gets to it.
        let mut repositories: BTreeSet<String> = BTreeSet::new();
        if let Some(source) = &self.source {
            repositories.extend(self.config.repositories.keys().cloned());
            match source.mirrored() {
                Ok(mirrored) => repositories.extend(mirrored),
                Err(error) => tally.warnings.push((
                    "MIRROR_UNPRUNED",
                    format!("the host's mirrors could not be listed: {error}"),
                )),
            }
        }

        // Everything to try, least recently tried first: what no call has tried yet, of every
        // kind in turn, then the rest by the turn it was last tried at. A failure takes a new,
        // later turn, and so does every scan of a mirror, which stays to be scanned again; so
        // whatever keeps failing, or is slow, takes its turn after everything else, and everything
        // comes to the front in time.
        let mut work: Vec<Work<'_>> = Vec::new();
        if !dry_run {
            work.extend(expired_checkpoints.iter().map(|id| Work::Checkpoint(id)));
            work.extend(orphans.iter().map(Work::Orphan));
            work.extend(expired_runs.iter().map(|run| Work::Run(run)));
            work.extend(expired_logs.iter().map(|run| Work::Log(run)));
            work.extend(stray_logs.iter().map(|id| Work::StrayLog(id)));
            work.extend(stray_outputs.iter().map(|id| Work::StrayOutputs(id)));
            work.extend(
                expired_machines
                    .iter()
                    .map(|machine| Work::Machine(machine)),
            );
        }
        work.extend(
            repositories
                .iter()
                .map(|repository| Work::Mirror(repository)),
        );
        let order = if dry_run {
            &remembered.dry_tried
        } else {
            &remembered.tried
        };
        work.sort_by_key(|item| order.get(&item.key()).copied().unwrap_or(0));

        let mut attempted: Vec<(String, bool)> = Vec::new();
        let mut commits_found = 0;
        let mut round = Round {
            begun,
            dry_run,
            expired_ids: &expired_ids,
            commits_found: &mut commits_found,
        };
        for item in &work {
            let Some(attempt) = self.step(item, &mut round, &mut tally) else {
                break;
            };
            attempted.push((item.key(), takes_a_turn(item, &attempt)));
        }
        // With time left, what the runs this call removed no longer name goes in this call too,
        // so a prune never answers `more: false` with work it knows of: the records of the
        // machines only those runs named, and their commits, which every mirror is scanned again
        // for (inside each mirror's lock the records are read anew; a read that fails is that
        // mirror's `MIRROR_UNPRUNED`, and the next prune scans it).
        let mut followed: Vec<Work<'_>> = Vec::new();
        if !dry_run && !tally.partial && !tally.removed_runs.is_empty() {
            let still: BTreeSet<&str> = invalid
                .iter()
                .chain(&runs)
                .filter(|run| !tally.removed_runs.contains(&run.id))
                .map(|run| run.machine.as_str())
                .collect();
            followed.extend(
                machines
                    .iter()
                    .filter(|machine| {
                        !machine.state.is_active()
                            && !held.contains_key(&machine.id)
                            && named.contains(machine.id.as_str())
                            && !still.contains(machine.id.as_str())
                            && instant(machine.destroyed_at.as_deref())
                                .is_some_and(|at| at < records_before)
                    })
                    .map(Work::Machine),
            );
            followed.extend(
                repositories
                    .iter()
                    .map(|repository| Work::Mirror(repository)),
            );
        }
        let followed_machines = followed
            .iter()
            .filter(|item| matches!(item, Work::Machine(_)))
            .count();
        for item in &followed {
            let Some(attempt) = self.step(item, &mut round, &mut tally) else {
                break;
            };
            attempted.push((item.key(), takes_a_turn(item, &attempt)));
        }

        if !dry_run {
            if tally.orphans > 0 || tally.checkpoints > 0 {
                self.disk.invalidate();
                // What was removed reaches the host's own disk only after a trim in the
                // runtime's virtual machine; it runs on a thread of its own.
                self.trimmer.trim(Arc::clone(self.runtime));
            }
            if !tally.left.is_empty() {
                let left = tally.left.join(", ");
                tally.warnings.push((
                    "ORPHANS_LEFT",
                    format!(
                        "the runtime did not remove these, so host-status still counts them as unlisted: {left}"
                    ),
                ));
            }
        }
        // What this call did, applied to what the memory holds now ([`merge_turns`]).
        let candidates: BTreeSet<String> = work.iter().chain(&followed).map(Work::key).collect();
        {
            let mut memory = self
                .memory
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let entry = memory.entry(self.host.to_owned()).or_default();
            let mut turn = entry.turn;
            let (tried, began) = if dry_run {
                (&mut entry.dry_tried, &remembered.dry_tried)
            } else {
                (&mut entry.tried, &remembered.tried)
            };
            merge_turns(tried, &mut turn, began, &attempted, &candidates);
            entry.turn = turn;
        }

        let total = orphans.len();
        let listed_orphans: Vec<Value> = orphans
            .iter()
            .take(LISTED)
            .map(|orphan| {
                json!({
                    "kind": orphan.kind,
                    "name": orphan.name,
                    "sizeGb": orphan.bytes.map(gb),
                })
            })
            .collect();
        let changed = !dry_run && tally.changed();
        let freed_gb = if dry_run {
            json!(0)
        } else if tally.unmeasured {
            Value::Null
        } else {
            json!(gb(tally.freed))
        };
        let mut outcome = success(json!({
            "dryRun": dry_run,
            "changed": changed,
            "orphans": listed_orphans,
            "orphansTotal": total,
            "expired": {
                "checkpoints": expired_checkpoints.len(),
                "runs": expired_runs.len(),
                "logs": expired_log_count,
                "outputs": stray_outputs.len(),
                "machines": expired_machines.len() + followed_machines,
                "commits": if dry_run { commits_found } else { tally.commits },
            },
            "removed": {
                "checkpoints": tally.checkpoints,
                "orphans": tally.orphans,
                "runs": tally.runs,
                "logs": tally.logs,
                "outputs": tally.outputs,
                "machines": tally.machines,
                "commits": tally.commits,
            },
            "freedGb": freed_gb,
            "more": tally.partial,
            "unowned": unowned.iter().take(LISTED).collect::<Vec<_>>(),
            "unownedTotal": unowned.len(),
        }));
        if tally.partial {
            outcome = outcome.with_warning(
                "PRUNE_PARTIAL",
                "the prune stopped at its time budget before it had removed everything; call host-prune again for the rest",
            );
        }
        if measured.is_none() && total > 0 {
            outcome = outcome.with_warning(
                "DISK_UNMEASURED",
                "the runtime had not answered what its labelled objects hold within the host's wait, so each leftover's sizeGb is null and freedGb leaves them out",
            );
        }
        for (code, message) in tally.warnings {
            outcome = outcome.with_warning(code, &message);
        }
        Ok(if changed {
            outcome
        } else {
            outcome.with_no_change()
        })
    }

    /// One attempt at `item` in a call's round: `None` when the round stops (its budget spent,
    /// or the lock not had), with `more: true`.
    fn step(&self, item: &Work<'_>, round: &mut Round<'_>, tally: &mut Tally) -> Option<Attempt> {
        if round.begun.elapsed() >= self.budget {
            tally.partial = true;
            return None;
        }
        Some(match item {
            Work::Mirror(repository) => {
                match self.try_mirror(repository, round.dry_run, round.expired_ids, tally) {
                    Some(count) => {
                        if round.dry_run {
                            *round.commits_found += count;
                        } else {
                            tally.commits += count;
                        }
                        Attempt::Done
                    }
                    None => Attempt::Failed,
                }
            }
            Work::Checkpoint(id) => {
                let Some(_held) = self.lock(round.begun) else {
                    tally.partial = true;
                    return None;
                };
                self.try_checkpoint(id, round.begun, tally)?
            }
            // A leftover takes the lock again, goes only if no record of its kind names it now,
            // and is not started past the budget.
            Work::Orphan(orphan) => {
                let Some(_held) = self.lock(round.begun) else {
                    tally.partial = true;
                    return None;
                };
                match crate::status::listed(self.config, Some(self.records), Some(self.host)) {
                    Ok(listed) => {
                        let named = if orphan.kind == "container" {
                            listed.containers.contains(&orphan.name)
                        } else {
                            listed.volumes.contains(&orphan.name)
                        };
                        if named {
                            Attempt::Done
                        } else if round.begun.elapsed() >= self.budget {
                            tally.partial = true;
                            return None;
                        } else {
                            self.try_orphan(orphan, tally)
                        }
                    }
                    Err(error) => {
                        tally.warnings.push((
                            "RECORDS_UNREADABLE",
                            format!(
                                "the {} `{}` was not removed, since the records could not be read to see that none names it: {error}",
                                orphan.kind, orphan.name
                            ),
                        ));
                        Attempt::Failed
                    }
                }
            }
            other => self.attempt(other, tally),
        })
    }

    /// Try to remove `item`; a leftover's caller holds the lock ([`Self::try_orphan`]).
    fn attempt(&self, item: &Work<'_>, tally: &mut Tally) -> Attempt {
        match item {
            Work::Orphan(orphan) => self.try_orphan(orphan, tally),
            Work::Run(run) => self.try_run(run, tally),
            Work::Log(run) => self.try_log(run, tally),
            Work::StrayLog(id) => self.try_stray(id, false, tally),
            Work::StrayOutputs(id) => self.try_stray(id, true, tally),
            // Scanned by the caller, which keeps the pass.
            Work::Mirror(_) | Work::Checkpoint(_) => Attempt::Failed,
            Work::Machine(machine) => match self.records.remove_machine(&machine.id) {
                Ok(true) => {
                    tally.machines += 1;
                    Attempt::Done
                }
                Ok(false) => Attempt::Done,
                Err(error) => {
                    tally
                        .warnings
                        .push(("RECORDS_UNWRITABLE", error.to_string()));
                    Attempt::Failed
                }
            },
        }
    }

    /// Recheck under the lifecycle lock: a new machine may have claimed the checkpoint
    /// since the snapshot. Retire the record first so a partial copy of the backing data
    /// can never be selected for a warm start. Any surviving volumes become orphans.
    fn try_checkpoint(&self, id: &str, begun: Instant, tally: &mut Tally) -> Option<Attempt> {
        let snapshot = self.records.checkpoints().and_then(|checkpoints| {
            self.records
                .machines()
                .map(|machines| (checkpoints, machines))
        });
        let (checkpoints, machines) = match snapshot {
            Ok(snapshot) => snapshot,
            Err(error) => {
                tally
                    .warnings
                    .push(("RECORDS_UNREADABLE", error.to_string()));
                return Some(Attempt::Failed);
            }
        };
        if !expired_checkpoints(&checkpoints, &machines, self.config.checkpoints.keep).contains(&id)
        {
            return Some(Attempt::Done);
        }
        if begun.elapsed() >= self.budget {
            tally.partial = true;
            return None;
        }
        match self.records.remove_checkpoint(id) {
            Ok(true) => tally.checkpoints += 1,
            Ok(false) => return Some(Attempt::Done),
            Err(error) => {
                tally
                    .warnings
                    .push(("RECORDS_UNWRITABLE", error.to_string()));
                return Some(Attempt::Failed);
            }
        }
        // Never infer physical bytes freed from apparent reflink sizes.
        tally.unmeasured = true;
        let listed = match crate::status::listed(self.config, Some(self.records), Some(self.host)) {
            Ok(listed) => listed,
            Err(error) => {
                tally
                    .warnings
                    .push(("RECORDS_UNREADABLE", error.to_string()));
                return Some(Attempt::Done);
            }
        };
        for volume in crate::runtime::checkpoint_volumes(id).into_values() {
            if listed.volumes.contains(&volume) {
                continue;
            }
            if begun.elapsed() >= self.budget {
                tally.partial = true;
                break;
            }
            if self.runtime.remove_volume(&volume, self.host).is_err() {
                tally.left.push(volume);
            }
        }
        Some(Attempt::Done)
    }

    /// Remove a leftover; the caller holds the lock.
    fn try_orphan(&self, orphan: &Orphan, tally: &mut Tally) -> Attempt {
        let removed = if orphan.kind == "container" {
            self.runtime.remove_container(&orphan.name, self.host)
        } else {
            // Asked again just before: a name reused since the listing is not removed.
            self.runtime.remove_volume(&orphan.name, self.host)
        };
        match removed {
            Ok(true) => {
                tally.orphans += 1;
                match orphan.bytes {
                    Some(bytes) => tally.freed += bytes,
                    None => tally.unmeasured = true,
                }
                Attempt::Done
            }
            // Gone already, or no longer the workspace's: nothing was removed by this call.
            Ok(false) => Attempt::Done,
            Err(_) => {
                tally.left.push(orphan.name.clone());
                Attempt::Failed
            }
        }
    }

    /// Remove an expired run: its files first, then the record, so a removal that fails leaves
    /// the record to name what the next prune removes.
    fn try_run(&self, run: &RunRecord, tally: &mut Tally) -> Attempt {
        if let Err(warning) = self.remove_run_files(run, tally) {
            tally.warnings.push(warning);
            return Attempt::Failed;
        }
        match self.records.remove_run(&run.id) {
            Ok(removed) => {
                if removed {
                    tally.runs += 1;
                }
                tally.removed_runs.insert(run.id.clone());
                Attempt::Done
            }
            Err(error) => {
                tally
                    .warnings
                    .push(("RECORDS_UNWRITABLE", error.to_string()));
                Attempt::Failed
            }
        }
    }

    /// Remove a kept run's log past its keeping time, and mark its record.
    fn try_log(&self, run: &RunRecord, tally: &mut Tally) -> Attempt {
        if let Some(dirs) = &self.dirs {
            let path = dirs.log(&run.id);
            match remove_file(&path) {
                Ok(Some(bytes)) => {
                    tally.freed += bytes;
                    tally.logs += 1;
                }
                Ok(None) => {}
                Err(error) => {
                    tally.warnings.push(not_removed(&path, &error));
                    return Attempt::Failed;
                }
            }
        }
        let mut kept = run.clone();
        kept.log = None;
        kept.log_expired = Some(true);
        match self.records.put_run(&kept) {
            Ok(()) => {
                tally.marked += 1;
                Attempt::Done
            }
            Err(error) => {
                tally
                    .warnings
                    .push(("RECORDS_UNWRITABLE", error.to_string()));
                Attempt::Failed
            }
        }
    }

    /// Remove a log (`outputs` false) or an output folder no record names.
    fn try_stray(&self, id: &str, outputs: bool, tally: &mut Tally) -> Attempt {
        let Some(dirs) = &self.dirs else {
            return Attempt::Done;
        };
        let (path, removed) = if outputs {
            let path = dirs.outputs().join(id);
            let removed = remove_folder(&path);
            (path, removed)
        } else {
            let path = dirs.log(id);
            let removed = remove_file(&path);
            (path, removed)
        };
        match removed {
            Ok(Some(bytes)) => {
                tally.freed += bytes;
                if outputs {
                    tally.outputs += 1;
                } else {
                    tally.logs += 1;
                }
                Attempt::Done
            }
            Ok(None) => Attempt::Done,
            Err(error) => {
                tally.warnings.push(not_removed(&path, &error));
                Attempt::Failed
            }
        }
    }

    /// Prune `repository`'s mirror of the commits no record names, reading the records inside
    /// the mirror's own lock (`keep`), which a run's fetch also holds and which its record is
    /// written before: a run admitted since the snapshot keeps its commits. How many it found
    /// (and, unless `dry_run`, removed), or `None` with a warning.
    fn try_mirror(
        &self,
        repository: &str,
        dry_run: bool,
        expired_ids: &BTreeSet<&str>,
        tally: &mut Tally,
    ) -> Option<usize> {
        let source = self.source.as_ref()?;
        let keep = || -> Result<BTreeSet<String>, String> {
            let runs = self.records.runs().map_err(|error| error.to_string())?;
            Ok(runs
                .iter()
                .filter(|run| !(dry_run && expired_ids.contains(run.id.as_str())))
                .flat_map(|run| std::iter::once(run.head.clone()).chain(run.base.clone()))
                .collect())
        };
        match source.prune_commits(repository, &keep, dry_run) {
            Ok(count) => Some(count),
            Err(error) => {
                tally.warnings.push((
                    "MIRROR_UNPRUNED",
                    format!("the mirror of `{repository}` was not pruned: {error}"),
                ));
                None
            }
        }
    }

    /// Remove a run's log, outputs and bundle from the host's computer, counting what went.
    fn remove_run_files(
        &self,
        run: &RunRecord,
        tally: &mut Tally,
    ) -> Result<(), (&'static str, String)> {
        let Some(dirs) = &self.dirs else {
            return Ok(());
        };
        let log = dirs.log(&run.id);
        match remove_file(&log) {
            Ok(Some(bytes)) => {
                tally.freed += bytes;
                tally.logs += 1;
            }
            Ok(None) => {}
            Err(error) => return Err(not_removed(&log, &error)),
        }
        // Each removal counts, apart from its bytes: an empty output folder is a change too.
        let outputs = dirs.outputs().join(&run.id);
        match remove_folder(&outputs) {
            Ok(Some(bytes)) => {
                tally.freed += bytes;
                tally.files += 1;
            }
            Ok(None) => {}
            Err(error) => return Err(not_removed(&outputs, &error)),
        }
        let bundle = dirs.bundle(&run.id);
        match remove_file(&bundle) {
            Ok(Some(bytes)) => {
                tally.freed += bytes;
                tally.files += 1;
            }
            Ok(None) => {}
            Err(error) => return Err(not_removed(&bundle, &error)),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_late_success_never_erases_a_newer_turn() {
        // Two calls began with A waiting at turn 1. The other call failed A again (turn 5) and
        // finished first; this one removed A meanwhile, and finishes last.
        let began = BTreeMap::from([("a".to_owned(), 1)]);
        let mut tried = BTreeMap::from([("a".to_owned(), 5)]);
        let mut turn = 5;
        let candidates = BTreeSet::from(["a".to_owned()]);
        merge_turns(
            &mut tried,
            &mut turn,
            &began,
            &[("a".to_owned(), false)],
            &candidates,
        );
        assert_eq!(tried.get("a"), Some(&5), "the newer failure's turn stands");
        // Nobody moved it: this call's removal takes it out.
        let mut tried = BTreeMap::from([("a".to_owned(), 1)]);
        merge_turns(
            &mut tried,
            &mut turn,
            &began,
            &[("a".to_owned(), false)],
            &candidates,
        );
        assert!(tried.is_empty());
        // A key no longer a candidate goes, unless another call has given it a turn since.
        let mut tried = BTreeMap::from([("a".to_owned(), 1), ("b".to_owned(), 7)]);
        let began = BTreeMap::from([("a".to_owned(), 1), ("b".to_owned(), 2)]);
        merge_turns(&mut tried, &mut turn, &began, &[], &BTreeSet::new());
        assert_eq!(tried, BTreeMap::from([("b".to_owned(), 7)]));
        // Each attempt that takes a turn gets the next.
        let mut tried = BTreeMap::new();
        let mut turn = 0;
        let both = [("m:x".to_owned(), true), ("m:y".to_owned(), true)];
        merge_turns(
            &mut tried,
            &mut turn,
            &BTreeMap::new(),
            &both,
            &BTreeSet::new(),
        );
        assert_eq!(
            tried,
            BTreeMap::from([("m:x".to_owned(), 1), ("m:y".to_owned(), 2)])
        );
    }
}
