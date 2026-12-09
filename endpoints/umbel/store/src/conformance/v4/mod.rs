//! Suite version 4's space and memory groups (phase 6 specification, section 3.3): what store
//! traits version 4 asks of a backend beyond phase 2's and phase 3's groups. The `state_*` groups
//! are in `host_state`.
//!
//! Three things a group needs are the backend's own procedure, not a trait's, and come as
//! [`Hooks`] on the stores: carrying memory keys to an imported copy, seeding a fault for
//! `check` to find, and starting a new epoch. The multi-process cases run the backend's writer
//! child, told by [`super::ENV_KIND`] what to do; a child that must stop at a named point gets
//! [`ENV_CRASH_AT`], which a backend's test build honours at the points this module names.

pub(super) mod admin;
pub(super) mod archive;
pub(super) mod corpus;
pub(super) mod crash;
pub(super) mod exactness;
pub(super) mod instances;
pub(super) mod memory_erase;
pub(super) mod memory_exactness;
pub(super) mod rotation;

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Stdio};

use super::{Group, SpawnWriter};
use crate::StoreError;

/// The space groups of version 4, run after phase 2's.
pub(super) const SPACE_GROUPS: &[Group] = &[
    ("exactness", exactness::CASES),
    ("admin", admin::CASES),
    ("archive", archive::CASES),
    ("instances", instances::CASES),
    ("crash", crash::CASES),
    ("rotation", rotation::CASES),
];

/// The memory groups of version 4, run on the stores' memory after phase 3's.
pub(super) const MEMORY_GROUPS: &[Group] = &[
    ("memory_erase", memory_erase::CASES),
    ("memory_exactness", memory_exactness::CASES),
];

/// Gives the empty store under `target` the memory keys of the store under `source`, before
/// [`crate::StoreAdmin::import`] writes an export of `source` into `target`: section 6.2's key
/// step, which an archive leaves out and an import of live memory requires (D251). A backend
/// whose keys are shared by its spaces (a keyring) does nothing. Every handle on both is dropped
/// first, and the target is reopened after.
pub type CarryKeys = fn(source: &Path, target: &Path, space: &str) -> Result<(), StoreError>;

/// A fault [`crate::StoreAdmin::check`] must find (section 3.3, `admin`), seeded by the backend in
/// a store the suite has written documents, a record, a graph and an index to, at the head.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SeededFault {
    /// One stored document or record no longer agrees with its change (its content hash).
    DamagedRow,
    /// An access mirror disagrees with the access set it mirrors.
    MirrorDisagrees,
    /// One change revision is missing from the change log.
    RevisionGap,
    /// The graph's applied revision is past the head.
    AppliedPastHead,
}

impl SeededFault {
    /// Every fault, in the order the suite seeds them.
    pub const ALL: [Self; 4] = [
        Self::DamagedRow,
        Self::MirrorDisagrees,
        Self::RevisionGap,
        Self::AppliedPastHead,
    ];
}

/// Seeds `fault` into the store under `dir`, every handle on it dropped first.
pub type Damage = fn(dir: &Path, space: &str, fault: SeededFault) -> Result<(), StoreError>;

/// Starts a new epoch for the store under `dir` now, as the rotation schedule would: from then
/// on writes seal under it and older rows wait for [`crate::KeyAdmin::rotate_step`]. Only a
/// backend whose [`crate::StoreAdmin::keys`] answers needs it.
pub type BeginEpoch = fn(dir: &Path, space: &str) -> Result<(), StoreError>;

/// A row whose epoch [`SealedUnder`] reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealedRow<'a> {
    /// A document, by id.
    Document(&'a str),
    /// A memory record's key, by record id.
    Memory(&'a str),
}

/// The epoch `row` of the store under `dir` is sealed under now. Only a backend whose
/// [`crate::StoreAdmin::keys`] answers needs it: a rotation's counts cannot show where one write
/// was sealed when another row is re-sealed in place.
pub type SealedUnder = fn(dir: &Path, space: &str, row: SealedRow<'_>) -> Result<u64, StoreError>;

/// What the version 4 groups ask of a backend beyond the traits. A missing hook skips the cases
/// that need it, and a skip does not certify.
#[derive(Debug, Clone, Copy, Default)]
pub struct Hooks {
    /// For `archive` and the erasure group's copy case.
    pub carry_keys: Option<CarryKeys>,
    /// For `admin`'s seeded faults.
    pub damage: Option<Damage>,
    /// For `rotation`, on a backend with epochs.
    pub begin_epoch: Option<BeginEpoch>,
    /// For `rotation`, on a backend with epochs.
    pub sealed_under: Option<SealedUnder>,
}

/// The variable naming the point at which a writer child aborts, as a crash would. A backend's
/// test build honours it at the points below, writing [`CRASH_LINE`] and the point's name as one
/// line to standard error just before it aborts; its own points may share the variable.
pub const ENV_CRASH_AT: &str = "UMBEL_TEST_CRASH_AT";
/// What a backend writes to standard error at a crash point, before the point's name.
pub const CRASH_LINE: &str = "UMBEL-CRASH-AT";
/// A retire stops once its retired mark is durable, before any key is destroyed (section 6.3).
pub const CRASH_RETIRE_MARK: &str = "retire-mark";
/// A forget or an erase stops once its keys are destroyed, before its rows are removed (phase 3
/// section 5.4's erasure point). A backend that destroys the keys and removes the rows in one
/// transaction stops just after it commits.
pub const CRASH_FORGET_KEYS: &str = "forget-keys";
/// A forget or an erase stops after it has resolved what it erases, before any key is
/// destroyed.
pub const CRASH_BEFORE_KEYS: &str = "erasure-before-keys";

/// [`super::ENV_KIND`] for a child that opens the stores, reads, says `UMBEL-OPEN` and, after
/// the start line, reads and writes once more, saying how each went.
pub(crate) const KIND_HOLD: &str = "hold";
/// A child that retires the space.
pub(crate) const KIND_RETIRE: &str = "retire";
/// A child that forgets a record of the `memory_erase` group's seed.
pub(crate) const KIND_FORGET: &str = "forget";
/// A child that erases an owner's records of that seed.
pub(crate) const KIND_ERASE: &str = "erase";
/// A child that rotates one batch and is killed.
pub(crate) const KIND_ROTATE: &str = "rotate";
/// The prefix of a child that repeats one write until it is killed (`crash-documents`, …).
pub(crate) const KIND_CRASH: &str = "crash-";

/// What a child says: `UMBEL-OPEN`, then the outcome of each step.
pub(crate) const OPEN_LINE: &str = "UMBEL-OPEN";
/// What a child told to stop at a crash point says just before the operation that stops.
pub(crate) const STARTED_LINE: &str = "UMBEL-STARTED";

/// One writer child, its standard output read line by line and its standard error drained on a
/// thread of its own (so a child that writes much there never blocks). Dropped, it is killed.
pub(super) struct Running {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: std::io::Lines<BufReader<ChildStdout>>,
    seen: Vec<String>,
    stderr: Option<std::thread::JoinHandle<String>>,
    _cwd: tempfile::TempDir,
}

impl Running {
    /// Start the backend's writer child on `dir` as `kind`, with `env` added.
    pub(super) fn spawn(
        spawn: SpawnWriter,
        dir: &Path,
        kind: &str,
        env: &[(&str, &str)],
    ) -> Result<Self, String> {
        // A working directory of its own, so an abort leaves nothing where the suite runs.
        let cwd = tempfile::tempdir().map_err(|e| format!("a working directory: {e}"))?;
        let mut command = spawn(dir);
        command
            .env(super::ENV_KIND, kind)
            .current_dir(cwd.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (name, value) in env {
            command.env(name, value);
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("spawning a `{kind}` child: {e}"))?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or("a child has no stdout")?;
        let stderr = child.stderr.take().map(|mut stderr| {
            std::thread::spawn(move || {
                let mut text = String::new();
                let _ = stderr.read_to_string(&mut text);
                text
            })
        });
        Ok(Self {
            child,
            stdin,
            lines: BufReader::new(stdout).lines(),
            seen: Vec::new(),
            stderr,
            _cwd: cwd,
        })
    }

    /// Write `line` to the child's standard input.
    pub(super) fn send(&mut self, line: &str) -> Result<(), String> {
        let stdin = self.stdin.as_mut().ok_or("the child's stdin is closed")?;
        stdin
            .write_all(format!("{line}\n").as_bytes())
            .and_then(|()| stdin.flush())
            .map_err(|e| format!("writing to a child: {e}"))
    }

    /// The child's next line that begins with `UMBEL-`, or `None` once it has closed its output.
    pub(super) fn next(&mut self) -> Result<Option<String>, String> {
        for line in self.lines.by_ref() {
            let line = line.map_err(|e| format!("reading a child: {e}"))?;
            if line.starts_with("UMBEL-") {
                self.seen.push(line.clone());
                return Ok(Some(line));
            }
        }
        Ok(None)
    }

    /// The child's next line, which must begin with `prefix`.
    pub(super) fn expect(&mut self, prefix: &str) -> Result<String, String> {
        match self.next()? {
            Some(line) if line.starts_with(prefix) => Ok(line),
            Some(line) => Err(format!("a child said `{line}`, not `{prefix}`")),
            None => {
                let _ = self.child.wait();
                Err(format!(
                    "a child ended before `{prefix}`: {}",
                    self.stderr_text()
                ))
            }
        }
    }

    /// Kill the child (`SIGKILL` on Unix), wait for it, and answer every `UMBEL-` line it said,
    /// those still in the pipe when it died included: whether it was still running when killed,
    /// and its lines.
    pub(super) fn kill(mut self) -> Result<(bool, Vec<String>), String> {
        let running = matches!(self.child.try_wait(), Ok(None));
        let _ = self.child.kill();
        self.child
            .wait()
            .map_err(|e| format!("waiting for a killed child: {e}"))?;
        while self.next()?.is_some() {}
        Ok((running, std::mem::take(&mut self.seen)))
    }

    /// Close the child's input, read the rest of its output and wait: whether it exited
    /// successfully, every `UMBEL-` line it said, and its standard error.
    pub(super) fn finish(mut self) -> Result<(bool, Vec<String>, String), String> {
        drop(self.stdin.take());
        while self.next()?.is_some() {}
        let status = self
            .child
            .wait()
            .map_err(|e| format!("waiting for a child: {e}"))?;
        let stderr = self.stderr_text();
        Ok((status.success(), std::mem::take(&mut self.seen), stderr))
    }

    /// [`Self::finish`] for a child told to stop at crash point `point`: whether it said
    /// [`STARTED_LINE`] and nothing after, its backend wrote [`CRASH_LINE`] `point` to standard
    /// error, and it then died as an abort does (by a signal on Unix, neither success nor a test's
    /// panic elsewhere). A child that failed before its operation, finished it, or stopped
    /// anywhere else did not stop there.
    pub(super) fn stopped(mut self, point: &str) -> Result<(bool, String), String> {
        drop(self.stdin.take());
        while self.next()?.is_some() {}
        let status = self
            .child
            .wait()
            .map_err(|e| format!("waiting for a child: {e}"))?;
        #[cfg(unix)]
        let aborted = std::os::unix::process::ExitStatusExt::signal(&status).is_some();
        #[cfg(not(unix))]
        let aborted = !status.success() && status.code() != Some(101);
        let said = self.seen == [STARTED_LINE];
        let stderr = self.stderr_text();
        let marker = format!("{CRASH_LINE} {point}");
        let at_point = stderr.lines().any(|line| line.trim() == marker);
        Ok((
            aborted && said && at_point,
            format!("{status}; said {:?}; {stderr}", self.seen),
        ))
    }

    fn stderr_text(&mut self) -> String {
        self.stderr
            .take()
            .and_then(|thread| thread.join().ok())
            .unwrap_or_default()
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        // A case that failed part-way never leaves a child writing on the host.
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

/// How a step went, as a child says it: `ok`, `retired`, `frozen` or the error.
pub(crate) fn outcome<T>(result: &Result<T, StoreError>) -> String {
    match result {
        Ok(_) => "ok".to_owned(),
        Err(StoreError::Retired { .. }) => "retired".to_owned(),
        Err(StoreError::Frozen) => "frozen".to_owned(),
        Err(other) => format!("error {other}"),
    }
}

/// Print one line and flush it.
pub(crate) fn say(line: &str) -> Result<(), String> {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{line}")
        .and_then(|()| out.flush())
        .map_err(|e| e.to_string())
}
