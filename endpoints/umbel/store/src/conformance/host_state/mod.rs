//! The `state_*` groups (phase 6 specification, sections 3.1, 3.3 and 5.3): what every backend
//! of [`crate::state`]'s eight traits must pass. A backend supplies a [`StateFactory`], which
//! opens its host-state stores under a directory (called again on the same directory for another
//! handle, as another process or machine would hold), with the suite's own [`Projection`] for
//! the event log. The multi-process cases run the backend's writer child, which opens the same
//! directory when [`is_state_child`] and calls [`run_state_child`].

mod cursors;
mod events;
mod keys;
mod limits;
mod nonces;
mod person;
mod projection;
mod settled;
mod tasks;
mod usage;

use std::path::Path;
use std::sync::Arc;

use super::child::ENV_KIND;
use super::{CaseReport, CaseResult, GroupReport, Outcome, Report, SpawnWriter, run_case};
use crate::state::{
    CursorStore, EventLog, KeyStore, LimitStore, NonceStore, PersonStore, Projection, StateError,
    TaskStore, UsageStore,
};

pub use projection::suite_projection;

/// One deployment's host-state stores.
#[derive(Clone)]
pub struct StateStores {
    /// Single-use nonces.
    pub nonces: Arc<dyn NonceStore>,
    /// Rate limits.
    pub limits: Arc<dyn LimitStore>,
    /// Person decisions and logins.
    pub person: Arc<dyn PersonStore>,
    /// The journal and the event streams, read through the suite's projection.
    pub events: Arc<dyn EventLog>,
    /// Event cursors.
    pub cursors: Arc<dyn CursorStore>,
    /// Durable tasks.
    pub tasks: Arc<dyn TaskStore>,
    /// Usage records.
    pub usage: Arc<dyn UsageStore>,
    /// Host keys.
    pub keys: Arc<dyn KeyStore>,
}

/// Opens (creating when empty) the host-state stores under a directory, the event log with the
/// given projection. Called again on the same directory for another handle.
pub type StateFactory<'a> =
    &'a dyn Fn(&Path, Arc<dyn Projection>) -> Result<StateStores, StateError>;

/// The state groups' names, in run order.
pub const STATE_GROUPS: [&str; 8] = [
    "state_events",
    "state_cursors",
    "state_nonces",
    "state_limits",
    "state_person",
    "state_tasks",
    "state_usage",
    "state_keys",
];

type StateCaseFn = fn(&StateEnv<'_>) -> CaseResult;
type StateGroup = (&'static str, &'static [(&'static str, StateCaseFn)]);

const GROUPS: &[StateGroup] = &[
    ("state_events", events::CASES),
    ("state_cursors", cursors::CASES),
    ("state_nonces", nonces::CASES),
    ("state_limits", limits::CASES),
    ("state_person", person::CASES),
    ("state_tasks", tasks::CASES),
    ("state_usage", usage::CASES),
    ("state_keys", keys::CASES),
];

/// Each state group's case names, in run order.
pub(super) fn case_names() -> Vec<(&'static str, Vec<&'static str>)> {
    GROUPS
        .iter()
        .map(|(name, cases)| (*name, cases.iter().map(|(case, _)| *case).collect()))
        .collect()
}

/// The prefix of [`ENV_KIND`] for a state child.
const KIND_STATE: &str = "state-";

/// What a state case needs.
pub(super) struct StateEnv<'a> {
    factory: StateFactory<'a>,
    spawn_writer: Option<SpawnWriter>,
}

impl StateEnv<'_> {
    /// A new empty directory and the stores opened in it.
    fn fresh(&self) -> Result<(tempfile::TempDir, StateStores), String> {
        let dir = tempfile::tempdir().map_err(|e| format!("a temporary directory: {e}"))?;
        let stores = self.open(dir.path())?;
        Ok((dir, stores))
    }

    /// Another handle on the stores under `dir`.
    fn open(&self, dir: &Path) -> Result<StateStores, String> {
        (self.factory)(dir, suite_projection())
            .map_err(|e| format!("opening the state stores: {e}"))
    }
}

/// `Result<_, StateError>` into `Result<_, String>` with what was being done.
pub(super) trait StateCtx<T> {
    fn sctx(self, what: &str) -> Result<T, String>;
}

impl<T> StateCtx<T> for Result<T, StateError> {
    fn sctx(self, what: &str) -> Result<T, String> {
        self.map_err(|e| format!("{what}: {e}"))
    }
}

/// The state groups named in `only` (all when it is empty), skipped without a factory.
pub(super) fn run(
    factory: Option<StateFactory<'_>>,
    spawn_writer: Option<SpawnWriter>,
    only: &[&str],
) -> Vec<GroupReport> {
    let wanted = |name: &str| only.is_empty() || only.contains(&name);
    let env = factory.map(|factory| StateEnv {
        factory,
        spawn_writer,
    });
    GROUPS
        .iter()
        .filter(|(name, _)| wanted(name))
        .map(|(name, cases)| GroupReport {
            name,
            cases: cases
                .iter()
                .map(|(case, run)| CaseReport {
                    name: case,
                    outcome: match &env {
                        Some(env) => run_case(env, *run),
                        None => Outcome::Skipped("the backend supplied no state stores".to_owned()),
                    },
                })
                .collect(),
        })
        .collect()
}

/// The host-state rows of the store backends review's section 4 settled so far (#4539), run on
/// `factory`'s stores as one group named `settled_state`. Not part of [`super::run_suite`]: a
/// backend runs it as an ordinary test and asserts it passed.
#[must_use]
pub fn run_settled(factory: StateFactory<'_>) -> Report {
    let env = StateEnv {
        factory,
        spawn_writer: None,
    };
    Report {
        groups: vec![GroupReport {
            name: "settled_state",
            cases: settled::CASES
                .iter()
                .map(|(case, run)| CaseReport {
                    name: case,
                    outcome: run_case(&env, *run),
                })
                .collect(),
        }],
    }
}

/// Whether this writer child is a state group's: its backend opens the state stores in
/// [`super::ENV_WRITER`] with [`suite_projection`] and calls [`run_state_child`].
#[must_use]
pub fn is_state_child() -> bool {
    std::env::var(ENV_KIND).is_ok_and(|kind| kind.starts_with(KIND_STATE))
}

/// A state child's work, after the start line: what [`ENV_KIND`] names.
///
/// # Errors
/// Why the child failed.
pub fn run_state_child(stores: &StateStores) -> Result<(), String> {
    let kind = std::env::var(ENV_KIND).map_err(|_| format!("{ENV_KIND} is not set"))?;
    let op = kind.strip_prefix(KIND_STATE).unwrap_or(&kind);
    match op {
        "catch-up" => events::catch_up_child(stores),
        _ => {
            super::wait_for_start()?;
            match op {
                "append" => events::append_child(stores),
                "consume" => nonces::consume_child(stores),
                "hit" => limits::hit_child(stores),
                "key" => keys::key_child(stores),
                other => Err(format!("no state child `{other}`")),
            }
        }
    }
}

/// The wall clock in milliseconds: what a case gives a store that also reads the clock itself
/// (one that purges what has expired when it opens), so another handle or process opened later
/// keeps what the case wrote.
fn wall_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        })
}

/// Start `count` state children of `op` on `dir` together, and answer each one's lines.
fn children(
    env: &StateEnv<'_>,
    dir: &Path,
    op: &str,
    count: usize,
    vars: &[(&str, &str)],
) -> Result<Option<Vec<Vec<String>>>, String> {
    let Some(spawn) = env.spawn_writer else {
        return Ok(None);
    };
    let mut running = Vec::new();
    for _ in 0..count {
        running.push(super::v4::Running::spawn(
            spawn,
            dir,
            &format!("{KIND_STATE}{op}"),
            vars,
        )?);
    }
    for child in &mut running {
        child.send("go")?;
    }
    let mut out = Vec::new();
    for child in running {
        let (ok, lines, stderr) = child.finish()?;
        if !ok {
            return Err(format!("a `{op}` child failed: {stderr}"));
        }
        out.push(lines);
    }
    Ok(Some(out))
}
