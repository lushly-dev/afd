//! The conformance suite (specification section 3.1, D10): `run_all` runs every case group
//! against a backend and reports; phase 6's second backend runs the same function. Since phase 3
//! step 3a `Stores` carries the memory store, and `run_all` runs the memory groups (phase 3
//! section 5.5) after the others, on the stores' `memory`; a backend without one reports them
//! skipped. [`run_memory`] still runs them alone, on a memory factory of their own.
//!
//! A backend's own test supplies a **factory**, which opens (creating when empty) the stores of
//! space [`SPACE`] under a directory, and, for the multi-process cases, a **`spawn_writer`**: a
//! `fn(&Path) -> Command` that re-runs the backend's own test binary (`std::env::current_exe()`
//! with `--exact writer_child --nocapture` and `UMBEL_STORE_WRITER=<dir>`), whose `writer_child`
//! test opens the same directory and calls [`run_child`]. No extra binary target is needed. The
//! suite starts its children together by writing a line to their standard input, so the
//! interleaving needs no sleeps.
//!
//! Version 4 (phase 6 specification, section 3.3) adds sixteen groups: `memory_erase`,
//! `exactness`, `memory_exactness`, `admin`, `archive`, `instances`, `crash`, `rotation` and the
//! eight `state_*` groups. Version 5 (#4543) joins the settled refusal tables (#4539), the task
//! input cases (`TaskStore::keeps_input`), and behaviour cases for `StoreAdmin::memory_change_traces`,
//! `SearchIndex::indexed_docs`, and `DocumentStore::unmark_document_own_by` into those 38 groups,
//! while removing default trait bodies that meant "not supported" (D245, D249, D250). The stores
//! carry the space's [`StoreAdmin`] and the backend's [`Hooks`]; the state groups run on a
//! [`StateFactory`] passed through [`Suite`]. A backend is certified when [`run_suite`] reports
//! every one of [`GROUP_NAMES`] with no failure and no skip ([`Report::assert_certified`]), which
//! also builds section 2.4's report.

mod access;
mod certify;
mod changes;
mod child;
mod concurrency;
mod documents;
mod durability;
mod envelope;
mod fixture;
mod graph;
mod host_state;
mod index;
mod lane;
mod lane_access;
mod lane_batch;
mod matching;
mod memory;
mod quota;
mod records;
pub mod samples;
mod standing;
mod standing_by;
mod v4;

use std::fmt::{self, Debug};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use crate::admin::StoreAdmin;
use crate::memory::MemoryStore;
use crate::{DocumentStore, GraphStore, SearchIndex, StoreError};

pub use certify::{
    CERTIFICATION_REPORT_VERSION, Certification, CertificationCase, CertificationScope,
    CertifiedBackend, CertifiedSuite,
};
pub use host_state::{
    STATE_GROUPS, StateFactory, StateStores, is_state_child, run_state_child, suite_projection,
};
pub use v4::{
    BeginEpoch, CRASH_BEFORE_KEYS, CRASH_FORGET_KEYS, CRASH_LINE, CRASH_RETIRE_MARK, CarryKeys,
    Damage, ENV_CRASH_AT, Hooks, SealedRow, SealedUnder, SeededFault,
};

pub use child::{
    ENV_COUNT, ENV_ID, ENV_KIND, ENV_WRITER, WROTE_PREFIX, run_child, wait_for_start,
    write_documents,
};
pub use lane::LaneOpen;
pub use memory::{
    MEMORY_GROUPS, MemoryFactory, MemoryRestore, run_memory, run_memory_child, run_memory_groups,
    write_memories,
};

/// The conformance suite version (`certification.v1.json`'s `suite.suiteVersion`).
pub const SUITE_VERSION: u32 = 5;

/// The space every suite store serves.
pub const SPACE: &str = "main";

/// Opens (creating when empty) the stores of the given space under a directory. Called again on
/// the same directory to reopen.
pub type Factory<'a> = &'a dyn Fn(&Path, &str) -> Result<Stores, StoreError>;

/// Builds the command that runs one writer child against the directory.
pub type SpawnWriter = fn(&Path) -> Command;

/// One space's stores. `index` is `None` for a backend without a search index, `memory` for one
/// without a memory store, `lane` for one without a record lane and `admin` for one without
/// [`StoreAdmin`]; their cases are then skipped. `memory_restore` puts a memory `backup` copy in
/// place (section 5.5) for [`run_memory`]; through the stores, the erasure group's copy case
/// uses `admin`'s export and import with [`Hooks::carry_keys`] instead (phase 6 section 3.1).
#[derive(Clone)]
pub struct Stores {
    /// Documents, records and changes.
    pub documents: Arc<dyn DocumentStore>,
    /// The structural graph.
    pub graph: Arc<dyn GraphStore>,
    /// The lexical lane, when built.
    pub index: Option<Arc<dyn SearchIndex>>,
    /// The memory store (phase 3), when the backend has one.
    pub memory: Option<Arc<dyn MemoryStore>>,
    /// The backend's restore of a memory `backup` copy, when it has one.
    pub memory_restore: Option<MemoryRestore>,
    /// The backend's record lane (the records host specification), as a way to open the
    /// document store of a directory with the lane's bounds lowered; `None` for a backend
    /// without a record lane, whose `lane` cases are then skipped.
    pub lane: Option<LaneOpen>,
    /// The space's administration (phase 6 section 3.1), when the backend has it.
    pub admin: Option<Arc<dyn StoreAdmin>>,
    /// What the version 4 groups ask of the backend beyond the traits.
    pub hooks: Hooks,
}

/// What a backend hands the whole suite: its stores' factory, its writer children and its
/// host-state stores. [`run_all`] is this with no state stores.
#[derive(Clone, Copy)]
pub struct Suite<'a> {
    /// Opens a space's stores under a directory.
    pub factory: Factory<'a>,
    /// Builds the command that runs one writer child.
    pub spawn_writer: Option<SpawnWriter>,
    /// Opens the host-state stores under a directory; without it the `state_*` groups are
    /// skipped.
    pub state: Option<StateFactory<'a>>,
}

/// What happened to one case.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// It held.
    Passed,
    /// It did not, with why.
    Failed(String),
    /// It did not run, with why.
    Skipped(String),
}

/// One case's result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaseReport {
    /// The case's name.
    pub name: &'static str,
    /// What happened.
    pub outcome: Outcome,
}

/// One group's results.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupReport {
    /// The group's name.
    pub name: &'static str,
    /// Its cases.
    pub cases: Vec<CaseReport>,
}

impl GroupReport {
    /// Whether any case failed.
    #[must_use]
    pub fn failed(&self) -> bool {
        self.cases
            .iter()
            .any(|c| matches!(c.outcome, Outcome::Failed(_)))
    }
}

/// The suite's report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Report {
    /// The groups, in run order.
    pub groups: Vec<GroupReport>,
}

impl Report {
    /// The group named `name`.
    #[must_use]
    pub fn group(&self, name: &str) -> Option<&GroupReport> {
        self.groups.iter().find(|g| g.name == name)
    }

    /// Every failure as `group::case: why`.
    #[must_use]
    pub fn failures(&self) -> Vec<String> {
        self.collect(|o| match o {
            Outcome::Failed(why) => Some(why.clone()),
            _ => None,
        })
    }

    /// Every skipped case as `group::case: why`.
    #[must_use]
    pub fn skipped(&self) -> Vec<String> {
        self.collect(|o| match o {
            Outcome::Skipped(why) => Some(why.clone()),
            _ => None,
        })
    }

    /// How many cases ran, whatever their outcome.
    #[must_use]
    pub fn cases(&self) -> usize {
        self.groups.iter().map(|g| g.cases.len()).sum()
    }

    /// How many cases passed.
    #[must_use]
    pub fn passed(&self) -> usize {
        self.groups
            .iter()
            .flat_map(|g| &g.cases)
            .filter(|c| c.outcome == Outcome::Passed)
            .count()
    }

    fn collect(&self, pick: impl Fn(&Outcome) -> Option<String>) -> Vec<String> {
        self.groups
            .iter()
            .flat_map(|g| g.cases.iter().map(move |c| (g.name, c)))
            .filter_map(|(group, case)| {
                pick(&case.outcome).map(|why| format!("{group}::{}: {why}", case.name))
            })
            .collect()
    }

    /// Panic with every failure unless all cases passed or were skipped.
    ///
    /// # Panics
    /// When a case failed.
    pub fn assert_passed(&self) {
        let failures = self.failures();
        assert!(
            failures.is_empty(),
            "conformance failures:\n{}",
            failures.join("\n")
        );
    }
}

impl fmt::Display for Report {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for group in &self.groups {
            for case in &group.cases {
                let (mark, note) = match &case.outcome {
                    Outcome::Passed => ("ok", String::new()),
                    Outcome::Failed(why) => ("FAILED", format!(": {why}")),
                    Outcome::Skipped(why) => ("skipped", format!(": {why}")),
                };
                writeln!(f, "{}::{} {mark}{note}", group.name, case.name)?;
            }
        }
        Ok(())
    }
}

/// What a case returns: `Ok(Verdict)` or why it failed.
pub(crate) type CaseResult = Result<Verdict, String>;

/// A case that ran to its end.
pub(crate) enum Verdict {
    Pass,
    Skip(String),
}

pub(crate) fn pass() -> CaseResult {
    Ok(Verdict::Pass)
}

pub(crate) fn skip(why: &str) -> CaseResult {
    Ok(Verdict::Skip(why.to_owned()))
}

pub(crate) type CaseFn = fn(&Env<'_>) -> CaseResult;

/// What a case needs: the factory and, maybe, a writer command.
pub(crate) struct Env<'a> {
    pub(crate) factory: Factory<'a>,
    pub(crate) spawn_writer: Option<SpawnWriter>,
}

impl Env<'_> {
    /// Open the stores under `dir` again: another handle on the same space.
    pub(crate) fn reopen(&self, dir: &Path) -> Result<Stores, String> {
        self.open(dir)
            .map_err(|e| format!("reopening the stores: {e}"))
    }

    /// [`Self::reopen`], its error as the factory answered it.
    pub(crate) fn open(&self, dir: &Path) -> Result<Stores, StoreError> {
        (self.factory)(dir, SPACE)
    }
}

/// A directory and the stores opened in it.
pub(crate) struct Fresh {
    pub(crate) dir: tempfile::TempDir,
    pub(crate) stores: Stores,
}

impl Env<'_> {
    /// A new empty directory with fresh stores.
    pub(crate) fn fresh(&self) -> Result<Fresh, String> {
        let dir = tempfile::tempdir().map_err(|e| format!("a temporary directory: {e}"))?;
        let stores =
            (self.factory)(dir.path(), SPACE).map_err(|e| format!("opening fresh stores: {e}"))?;
        Ok(Fresh { dir, stores })
    }
}

/// `Result<_, StoreError>` into `Result<_, String>` with what was being done.
pub(crate) trait Ctx<T> {
    fn ctx(self, what: &str) -> Result<T, String>;
}

impl<T> Ctx<T> for Result<T, StoreError> {
    fn ctx(self, what: &str) -> Result<T, String> {
        self.map_err(|e| format!("{what}: {e}"))
    }
}

pub(crate) fn ensure(condition: bool, what: &str) -> Result<(), String> {
    if condition {
        Ok(())
    } else {
        Err(what.to_owned())
    }
}

pub(crate) fn ensure_eq<T: Debug + PartialEq>(left: T, right: T, what: &str) -> Result<(), String> {
    if left == right {
        Ok(())
    } else {
        Err(format!("{what}: left {left:?}, right {right:?}"))
    }
}

/// Require a particular error kind.
pub(crate) fn expect_err<T: Debug>(
    result: Result<T, StoreError>,
    what: &str,
    is: impl Fn(&StoreError) -> bool,
) -> Result<(), String> {
    match result {
        Err(e) if is(&e) => Ok(()),
        Err(e) => Err(format!("{what}: got the wrong error: {e}")),
        Ok(v) => Err(format!("{what}: expected an error, got {v:?}")),
    }
}

pub(crate) fn invalid(error: &StoreError) -> bool {
    matches!(error, StoreError::Invalid(_))
}

pub(crate) fn frozen(error: &StoreError) -> bool {
    matches!(error, StoreError::Frozen)
}

pub(crate) fn retired(error: &StoreError) -> bool {
    matches!(error, StoreError::Retired { .. })
}

pub(crate) fn conflict(error: &StoreError) -> bool {
    matches!(error, StoreError::Conflict { .. })
}

/// A reader holding these tokens.
pub(crate) fn reader(tokens: &[&str]) -> crate::ReaderFilter {
    crate::ReaderFilter::tokens(tokens.iter().copied())
        .unwrap_or_else(|_| crate::ReaderFilter::derivation())
}

/// A reader that may read what `space` guards.
pub(crate) fn everyone() -> crate::ReaderFilter {
    reader(&["space"])
}

pub(crate) type Group = (&'static str, &'static [(&'static str, CaseFn)]);

const GROUPS: &[Group] = &[
    ("documents", documents::CASES),
    ("records", records::CASES),
    ("lane", lane::CASES),
    ("standing", standing::CASES),
    ("matching", matching::CASES),
    ("quota", quota::CASES),
    ("changes", changes::CASES),
    ("envelope", envelope::CASES),
    ("access", access::CASES),
    ("graph", graph::CASES),
    ("index", index::CASES),
    ("concurrency", concurrency::CASES),
    ("durability", durability::CASES),
];

/// Every space-store group of suite version 5, in run order (the 30 non-state groups): the 13
/// knowledge and records groups, the six v4 space groups, and the eleven memory groups.
pub const SPACE_GROUP_NAMES: [&str; 30] = [
    "documents",
    "records",
    "lane",
    "standing",
    "matching",
    "quota",
    "changes",
    "envelope",
    "access",
    "graph",
    "index",
    "concurrency",
    "durability",
    "exactness",
    "admin",
    "archive",
    "instances",
    "crash",
    "rotation",
    "memory_write",
    "memory_bitemporal",
    "memory_access",
    "memory_recall",
    "memory_lifecycle",
    "memory_erasure",
    "memory_quota",
    "memory_concurrency",
    "memory_durability",
    "memory_erase",
    "memory_exactness",
];

/// Every group of suite version 5, in run order: the 13 knowledge and records groups, the six
/// space groups added in v4, the nine memory groups and the two added in v4, and the eight state
/// groups.
pub const GROUP_NAMES: [&str; 38] = [
    "documents",
    "records",
    "lane",
    "standing",
    "matching",
    "quota",
    "changes",
    "envelope",
    "access",
    "graph",
    "index",
    "concurrency",
    "durability",
    "exactness",
    "admin",
    "archive",
    "instances",
    "crash",
    "rotation",
    "memory_write",
    "memory_bitemporal",
    "memory_access",
    "memory_recall",
    "memory_lifecycle",
    "memory_erasure",
    "memory_quota",
    "memory_concurrency",
    "memory_durability",
    "memory_erase",
    "memory_exactness",
    "state_events",
    "state_cursors",
    "state_nonces",
    "state_limits",
    "state_person",
    "state_tasks",
    "state_usage",
    "state_keys",
];

/// Every space-store case of suite version 5, by group in run order: what a space-scope run must
/// report, each once, to certify a backend's space stores ([`Report::assert_space_certified`]).
#[must_use]
pub fn space_suite_cases() -> Vec<(&'static str, Vec<&'static str>)> {
    let names = |groups: &[Group]| -> Vec<(&'static str, Vec<&'static str>)> {
        groups
            .iter()
            .map(|(name, cases)| (*name, cases.iter().map(|(case, _)| *case).collect()))
            .collect()
    };
    let mut all = names(GROUPS);
    all.extend(names(v4::SPACE_GROUPS));
    all.extend(memory::case_names());
    all.extend(names(v4::MEMORY_GROUPS));
    all
}

/// Every case of suite version 5, by group in run order: what a run must report, each once, to
/// certify a backend ([`Report::assert_certified`]).
#[must_use]
pub fn suite_cases() -> Vec<(&'static str, Vec<&'static str>)> {
    let mut all = space_suite_cases();
    all.extend(host_state::case_names());
    all
}

/// Run every space-store group of suite version 5 ([`SPACE_GROUP_NAMES`], 30 groups) against a
/// backend, omitting the eight `state_*` groups so a space-only backend can certify at
/// [`CertificationScope::Space`] via [`Report::assert_space_certified`].
#[must_use]
pub fn run_space(factory: Factory<'_>, spawn_writer: Option<SpawnWriter>) -> Report {
    run_groups(factory, spawn_writer, &SPACE_GROUP_NAMES)
}

/// Run every case group against a backend, the memory groups after the space's, with no
/// host-state stores (the `state_*` groups are then skipped): [`run_suite`] with `state: None`.
/// `spawn_writer` enables the multi-process cases; the index cases are skipped for a backend
/// whose stores carry no index, and the memory groups for one whose stores carry no memory store.
#[must_use]
pub fn run_all(factory: Factory<'_>, spawn_writer: Option<SpawnWriter>) -> Report {
    run_groups(factory, spawn_writer, &[])
}

/// Run the named case groups (all of them when `only` is empty), in the suite's order; `only` may
/// name memory groups ([`MEMORY_GROUPS`]) too. A backend's own tests use it to run the part of the
/// suite a change touches; a backend passes only when [`run_all`] does.
#[must_use]
pub fn run_groups(
    factory: Factory<'_>,
    spawn_writer: Option<SpawnWriter>,
    only: &[&str],
) -> Report {
    run_suite_groups(
        &Suite {
            factory,
            spawn_writer,
            state: None,
        },
        only,
    )
}

/// Run every group of suite version 5 ([`GROUP_NAMES`]) against a backend.
#[must_use]
pub fn run_suite(suite: &Suite<'_>) -> Report {
    run_suite_groups(suite, &[])
}

/// Run the named groups of suite version 5 (all of them when `only` is empty), in the suite's
/// order.
#[must_use]
pub fn run_suite_groups(suite: &Suite<'_>, only: &[&str]) -> Report {
    let env = Env {
        factory: suite.factory,
        spawn_writer: suite.spawn_writer,
    };
    let wanted = |name: &str| only.is_empty() || only.contains(&name);
    let run = |groups: &[Group]| -> Vec<GroupReport> {
        groups
            .iter()
            .filter(|(name, _)| wanted(name))
            .map(|(name, cases)| GroupReport {
                name,
                cases: cases
                    .iter()
                    .map(|(case, run)| CaseReport {
                        name: case,
                        outcome: run_case(&env, *run),
                    })
                    .collect(),
            })
            .collect()
    };
    let mut groups = run(GROUPS);
    groups.extend(run(v4::SPACE_GROUPS));
    groups.extend(memory::run_through_stores(
        suite.factory,
        suite.spawn_writer,
        only,
    ));
    groups.extend(run(v4::MEMORY_GROUPS));
    groups.extend(host_state::run(suite.state, suite.spawn_writer, only));
    Report { groups }
}

fn run_case<E>(env: &E, case: fn(&E) -> CaseResult) -> Outcome {
    match catch_unwind(AssertUnwindSafe(|| case(env))) {
        Ok(Ok(Verdict::Pass)) => Outcome::Passed,
        Ok(Ok(Verdict::Skip(why))) => Outcome::Skipped(why),
        Ok(Err(why)) => Outcome::Failed(why),
        Err(_) => Outcome::Failed("the case panicked".to_owned()),
    }
}
