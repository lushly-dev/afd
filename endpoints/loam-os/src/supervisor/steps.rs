//! Which step of a run a restart is for (M1 step 8): each step begins under the machine's
//! step guard ([`Supervision::step_guard`]) with a number of its own, and a restart names the step it is for, so one for a
//! step that is over never lands on the next (`src/supervisor/stop.rs`).

use std::sync::Mutex;
use std::time::Instant;

use super::{Job, Supervision, locked};
use crate::runtime::{Runtime, RuntimeError};

impl Supervision {
    /// Begin the run `id`'s checkout, step 0: what its restarts are for until its first step.
    pub(super) fn begin_checkout(&self, id: &str) {
        locked(&self.shared).numbers.insert(id.to_owned(), 0);
    }

    /// Begin the step `label` of the run `id`, under the machine's step guard: from now on a
    /// restart is for it, and one for an earlier step is dropped. Its number.
    pub(super) fn begin_step(&self, id: &str, label: &str) -> u64 {
        let mut shared = locked(&self.shared);
        shared
            .steps
            .insert(id.to_owned(), (label.to_owned(), Instant::now()));
        let number = shared.numbers.entry(id.to_owned()).or_insert(0);
        *number += 1;
        *number
    }

    /// The number of the step the run `id` is in, while this supervisor works it: 0 for its
    /// checkout, then 1 for its first step, and so on.
    pub fn step_number(&self, id: &str) -> Option<u64> {
        locked(&self.shared).numbers.get(id).copied()
    }

    /// Restart the run `run`'s container `container` for its step `step` (stopping what runs in
    /// it, by the id its inspection answered, only when it is the workspace `host`'s), under the
    /// lock `lifecycle` (`None` when the caller holds the machine's step guard already). `Ok(false)` and
    /// no restart when that step is no longer the run's current one, or the run has moved on: a
    /// restart for one step never lands on the next. A restart of the workspace's own container
    /// is safe to repeat, so nothing else is prevented.
    ///
    /// # Errors
    /// A [`RuntimeError`] when nothing was stopped ([`crate::runtime::stop_container`]).
    pub fn restart_for_step(
        &self,
        runtime: &dyn Runtime,
        lifecycle: Option<&Mutex<()>>,
        container: &str,
        host: &str,
        run: &str,
        step: u64,
    ) -> Result<bool, RuntimeError> {
        let _held = lifecycle.map(locked);
        if self.step_number(run) != Some(step) {
            return Ok(false);
        }
        crate::runtime::stop_container(runtime, container, host).map(|()| true)
    }

    /// Why a stop of the run `id` did not go ahead, kept when it was let go to the rebuild.
    pub(crate) fn deferred_stop(&self, id: &str) -> Option<crate::records::StopRecord> {
        locked(&self.shared).deferred_stops.get(id).cloned()
    }
}

/// The run's last restart, once its worker has finished with it, under the step guard: of the
/// very container its steps used (`id`, as an inspection answered it at its checkout), whatever
/// run the machine's record names last. A container that is gone, or another at the name (a later
/// run made the container again), counts as done: nothing of this run runs on, and a later run's
/// container is never touched. Done too for a machine no longer active (its destroy settled the
/// container), and for a run that knew no container (it never reached its checkout).
///
/// One that fails holds the run and its machine before the lock is let go (#3675), so no
/// `run-stop` finds the run between the failure and its hold.
pub(super) fn restart_at_end(
    job: &Job,
    supervision: &Supervision,
    container: &str,
    id: Option<&str>,
) -> Result<(), RuntimeError> {
    let Some(id) = id else {
        return Ok(());
    };
    super::under_restart_locks(job, supervision, |held| {
        let restarted = restart_same(job, container, id);
        if let Err(error) = &restarted {
            job.hold_now(
                supervision,
                error.warning().unwrap_or("STOP_UNCONFIRMED"),
                &error.message,
                held,
            );
        }
        restarted
    })
}

/// [`restart_at_end`]'s restart, under the lock it holds.
fn restart_same(job: &Job, container: &str, id: &str) -> Result<(), RuntimeError> {
    match job.records.machine(&job.machine.id) {
        Ok(machine) => {
            if machine.is_none_or(|machine| !machine.state.is_active()) {
                return Ok(());
            }
        }
        Err(error) => {
            return Err(RuntimeError::new(format!(
                "its machine's record could not be read: {error}"
            )));
        }
    }
    match crate::runtime::stop_same(job.runtime.as_ref(), container, &job.spec.host, id) {
        Ok(crate::runtime::SameStop::Stopped | crate::runtime::SameStop::Gone) => Ok(()),
        Ok(crate::runtime::SameStop::NotOurs(owner)) => {
            let (code, message) = crate::runtime::not_ours(container, &owner);
            Err(RuntimeError::not_ours(code, message))
        }
        Err(error) => Err(error.into_error()),
    }
}
