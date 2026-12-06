//! The supervisor's hold, set at the moment a stop does not go ahead (#3675, the owner's
//! conservative holds): a stop the runtime refused, did not confirm or could not inspect holds
//! the run (`stopUnconfirmed`) and its machine (`stopPending`) at once, on their records, while
//! the step that asked for it may still be running. It does not wait for the run's settle, so no
//! caller reads the machine unheld in between, and a later stop that takes releases nothing.

use super::{Job, REASON_MAX, Supervision, bounded, locked};
use crate::records::{MachineState, RecordsError, StopRecord};

/// The locks a caller of [`Job::hold_now`] holds already, taken in this order: the machine's
/// step guard, then the host's shared lifecycle lock.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Held {
    Nothing,
    Guard,
    Both,
}

impl Job {
    /// Hold the run and its machine for a stop that did not go ahead (`code`, `message`), under
    /// the shared lifecycle lock `run-stop`, `run-settle` and the rebuild take, after the
    /// machine's step guard. `held` says which of the two the caller holds already: the guard
    /// at least whenever the stop that failed was tried under it, so no `run-stop` (which takes
    /// the guard too) finds the run between the failure and its hold. Only a run stopped from
    /// outside has its restart under the shared lock too ([`super::under_restart_locks`],
    /// #3409); otherwise that lock is held here only for the records' writes. A write that fails leaves the
    /// hold to the run's settle (or a `run-stop`), which [`Supervision::stop_unconfirmed`] tells
    /// to hold the machine whatever it carries.
    pub(super) fn hold_now(
        &self,
        supervision: &Supervision,
        code: &str,
        message: &str,
        held: Held,
    ) {
        let guard = (held == Held::Nothing).then(|| supervision.step_guard(&self.machine.id));
        let _guarded = guard.as_deref().map(locked);
        let _held = (held != Held::Both).then(|| locked(&self.lifecycle));
        if let Err(error) = self.write_hold(code, message) {
            eprintln!(
                "loam-os: run `{}`'s stop did not go ahead and its hold is not written yet, so its settle holds it: {error}",
                self.run.id
            );
            supervision.stop_unconfirmed(&self.run.id);
        }
    }

    /// The machine first, which is what holds, then the run. Neither is written once the machine
    /// is no longer active (its destroy settled the container) or has taken a later run (whose
    /// start replaced the container), as a late settle leaves them: a flag on this run then would
    /// count against the later run's machine.
    fn write_hold(&self, code: &str, message: &str) -> Result<(), RecordsError> {
        let Some(mut machine) = self.records.machine(&self.machine.id)? else {
            return Ok(());
        };
        if !machine.state.is_active()
            || machine
                .last_run
                .as_deref()
                .is_some_and(|last| last != self.run.id)
        {
            return Ok(());
        }
        if !machine.stop_pending {
            machine.stop_pending = true;
            // A broken machine stays broken, and is held all the same.
            if machine.state != MachineState::Broken {
                machine.state = MachineState::Busy;
            }
            self.records.put_machine(&machine)?;
        }
        if let Some(mut run) = self.records.run(&self.run.id)? {
            let before = run.clone();
            run.stop_unconfirmed = Some(true);
            run.stop.get_or_insert_with(|| StopRecord {
                code: code.to_owned(),
                message: bounded(message, REASON_MAX),
            });
            if run != before {
                self.records.put_run(&run)?;
            }
        }
        Ok(())
    }
}
