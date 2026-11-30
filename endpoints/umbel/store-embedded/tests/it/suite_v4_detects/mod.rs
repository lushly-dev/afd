//! Suite version 4's groups against the embedded backend broken one way at a time (phase 6
//! specification, section 3.3): each fault is a decorator over the real store that changes one
//! answer, and must fail the case that exists to catch it. Together with `umbel-store`'s
//! `tests/it/conformance_v4.rs` (the blocking guard and `rotation`'s epoch branch), every new
//! group catches a broken backend.

mod memory;
mod space;
mod state;

use std::path::Path;

use crate::support;
use umbel_store::StoreError;
use umbel_store::conformance::{
    Outcome, Report, SpawnWriter, StateStores, Stores, Suite, run_suite_groups,
};
use umbel_store::state::{Projection, StateError};

/// Whether `group::case` failed for the reason `because` names (a part of its message), not
/// for another: a fixture that did not load or a child that did not start proves nothing.
fn failed(report: &Report, group: &str, case: &str, because: &str) -> bool {
    report
        .group(group)
        .into_iter()
        .flat_map(|g| &g.cases)
        .any(|c| {
            c.name == case && matches!(&c.outcome, Outcome::Failed(why) if why.contains(because))
        })
}

/// Run `group` on the embedded stores changed by `change`, with `spawn` for its children.
fn run_space(group: &str, spawn: SpawnWriter, change: impl Fn(Stores) -> Stores) -> Report {
    run_opened(group, spawn, move |dir, space| {
        Ok(change(support::open(dir, space)?))
    })
}

/// Run `group` on the stores `open` opens, with `spawn` for its children.
fn run_opened(
    group: &str,
    spawn: SpawnWriter,
    open: impl Fn(&Path, &str) -> Result<Stores, StoreError>,
) -> Report {
    let factory = move |dir: &Path, space: &str| -> Result<Stores, StoreError> { open(dir, space) };
    run_suite_groups(
        &Suite {
            factory: &factory,
            spawn_writer: Some(spawn),
            state: None,
        },
        &[group],
    )
}

/// Run `group` on the embedded state stores changed by `change`.
fn run_state(group: &str, change: impl Fn(StateStores) -> StateStores) -> Report {
    let state = move |dir: &Path,
                      projection: std::sync::Arc<dyn Projection>|
          -> Result<StateStores, StateError> {
        Ok(change(support::open_state(dir, projection)?))
    };
    run_suite_groups(
        &Suite {
            factory: &support::open,
            spawn_writer: Some(support::spawn_writer),
            state: Some(&state),
        },
        &[group],
    )
}

/// Assert that `case` of `group` failed in `report` with a message holding `because`, naming
/// the fault.
fn caught(report: &Report, group: &str, case: &str, fault: &str, because: &str) {
    assert!(
        failed(report, group, case, because),
        "{fault} was not caught by {group}::{case} (`{because}`):\n{report}"
    );
}
