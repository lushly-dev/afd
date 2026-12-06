//! `run-stop`: a run's processes are killed from outside, and the code is not asked; a stop the
//! runtime does not confirm is held on the machine (M1 step 7, #3240), and a container this
//! workspace does not own is never stopped by name (M1 step 8).

#[allow(clippy::wildcard_imports)]
use super::*;

impl Runs<'_> {
    /// `run-stop`: the run's processes are killed from outside, and the code is not asked.
    pub(crate) fn stop(&self, input: Value, cx: &Cx) -> Outcome {
        let input: StopInput = match parse(input) {
            Ok(input) => input,
            Err(refusal) => return refusal,
        };
        let now = match now_ms(cx) {
            Ok(now) => now,
            Err(refusal) => return refusal,
        };
        // The run's machine's step guard first, as every restart of its container takes it, then
        // the lock run-start and run-settle hold (never the other way round, #3409). A run's
        // machine never changes, so a read before either lock finds the guard to take; one that
        // finds no run, or cannot read it, is answered as the read under the locks would be.
        let guard = match self.supervision {
            Some(supervision) => match self.read_run(&input.id) {
                Ok(run) => Some(supervision.step_guard(&run.machine)),
                Err(refusal) => return refusal,
            },
            None => None,
        };
        let _guarded = guard.as_deref().map(|guard| {
            guard
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        });
        // Read under the lock run-start and run-settle hold: a run that ended meanwhile, and the
        // next run in its machine, are never touched by a late stop.
        let _held = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut run = match self.read_run(&input.id) {
            Ok(run) => run,
            Err(refusal) => return refusal,
        };
        if run.state.is_final() {
            // Read machine once so read failures surface as `RECORDS_UNREADABLE` while machine
            // write failures surface as `RECORDS_UNWRITABLE`.
            let machine = match self.records.machine(&run.machine) {
                Ok(machine) => machine,
                Err(error) => return records_unreadable(&error),
            };
            if let Some(mut machine) = machine {
                let active = match self.records.active_machine_runs(&machine.id) {
                    Ok(runs) => runs,
                    Err(error) => return records_unreadable(&error),
                };
                let running = active
                    .iter()
                    .any(|r| r.machine == machine.id && r.state == RunState::Running);
                // A stop whose machine write failed before is finished here when no hold is on
                // the machine or on any run of it (a record from before the machine's own flag
                // holds only there).
                if machine.state == MachineState::Busy
                    && !machine.stop_pending
                    && !running
                    && !active
                        .iter()
                        .any(|r| r.machine == machine.id && r.stop_unconfirmed == Some(true))
                {
                    machine.state = MachineState::Ready;
                    if let Err(error) = self.records.put_machine(&machine) {
                        return records_unwritable(
                            &error,
                            "the run has ended and its machine still says it is busy",
                        );
                    }
                }
                // Retry an unconfirmed stop when the machine is idle, broken, or held for this
                // stop (#3240). Entering whenever either `run.stop_unconfirmed` OR
                // `machine.stop_pending` (including on a `Broken` machine) is still set keeps
                // cleanup retryable if either record write fails. Only while the machine is still
                // this run's: one that has taken a later run since (whose start replaced the
                // container) is that run's, and neither held nor restarted for this one (#3675).
                let owns = machine
                    .last_run
                    .as_deref()
                    .is_none_or(|last| last == run.id);
                if owns
                    && (run.stop_unconfirmed == Some(true) || machine.stop_pending)
                    && (matches!(machine.state, MachineState::Ready | MachineState::Broken)
                        || (machine.state == MachineState::Busy
                            && (machine.stop_pending || !running)))
                {
                    // The hold is on both records before anything is tried, whichever held it
                    // alone (a record from before the machine's own flag, or a write that did
                    // not take), so a retry that is refused leaves no record of the two unheld
                    // (#3675). Writing either is a change the answer reports.
                    let mut repaired = false;
                    if run.stop_unconfirmed != Some(true) {
                        let mut held = run.clone();
                        held.stop_unconfirmed = Some(true);
                        if let Err(error) = self.records.put_run(&held) {
                            return records_unwritable(
                                &error,
                                "the run's stop is held on its machine and not yet on the run; call run-stop again",
                            );
                        }
                        run = held;
                        repaired = true;
                    }
                    if !machine.stop_pending {
                        if let Err(error) = self.hold_for_stop(&machine.id, None) {
                            return records_unwritable(
                                &error,
                                "the run's stop is held on the run and not yet on its machine; call run-stop again",
                            );
                        }
                        repaired = true;
                    }
                    let answer = if repaired {
                        naming(
                            success(json!({ "run": self.view_of(&run), "changed": true })),
                            "run",
                            &run.id,
                        )
                    } else {
                        success(json!({ "run": self.view_of(&run), "changed": false }))
                            .with_no_change()
                    };
                    // A record that names no container says nothing of where the run's processes
                    // are: nothing is stopped, and the hold stays for an operator.
                    let Some(container) = machine.container.clone() else {
                        return answer.with_warning(
                            crate::machines::CONTAINER_UNRECORDED,
                            &crate::machines::unrecorded(&machine.id),
                        );
                    };
                    // Only a container that carries this workspace's id, by the id its
                    // inspection answered: another's keeps the hold, as the rebuild leaves it.
                    return match crate::runtime::stop_owned(
                        self.runtime.as_ref(),
                        &container,
                        self.host,
                    ) {
                        Ok(Some(owner)) => {
                            let (code, message) = crate::recover::not_ours(&container, &owner);
                            answer.with_warning(code, &message)
                        }
                        // What was left is stopped, and the hold stays: only an operator's
                        // `machine-destroy`, or the rebuild, that confirms the container gone
                        // releases it.
                        Ok(None) => answer.with_warning(
                            crate::machines::MACHINE_HELD,
                            &format!("what the run left was stopped again, and machine `{}` stays held: a stop of it was not confirmed, so only machine-destroy, once it confirms the container gone, releases it", machine.id),
                        ),
                        Err(error) => answer.with_warning(
                            "STOP_UNCONFIRMED",
                            &format!("the runtime did not confirm the stop ({error}); the supervisor stops the run's processes again when it can"),
                        ),
                    };
                }
            }
            return success(json!({ "run": self.view_of(&run), "changed": false }))
                .with_no_change();
        }
        // A machine whose record cannot be read is not taken for one with nothing to stop, and
        // the run's supervisor is told of the stop only once it goes ahead.
        let machine = match self.records.machine(&run.machine) {
            Ok(machine) => machine,
            Err(error) => return records_unreadable(&error),
        };
        if let Some(supervision) = self.supervision {
            supervision.cancel(&run.id);
        }
        let container = machine
            .as_ref()
            .and_then(|machine| machine.container.clone());
        // Carried out whether or not the runtime answers: a stop is never refused. One the
        // runtime does not confirm is kept on the machine's record, which stays busy until a
        // rebuild stops it (M1 step 7): a run left to the rebuild has no supervisor to stop it
        // again. A machine whose record names no container is held: nothing shows its run gone.
        // One that carries no id of this workspace is never stopped by name: the stop is
        // unconfirmed, and held, as any the runtime does not confirm.
        // Under the machine's step guard this call holds, for the step the run is in now, as
        // every restart of a run's container is (`Supervision::restart_for_step`).
        let step = self
            .supervision
            .and_then(|supervision| supervision.step_number(&run.id));
        let stopped = container.map(|container| match (self.supervision, step) {
            (Some(supervision), Some(step)) => supervision
                .restart_for_step(
                    self.runtime.as_ref(),
                    None,
                    &container,
                    self.host,
                    &run.id,
                    step,
                )
                .map(drop),
            _ => crate::runtime::stop_container(self.runtime.as_ref(), &container, self.host),
        });
        let unconfirmed = matches!(stopped, Some(Err(_)));
        // A machine whose record names no container: nothing was inspected or stopped, so
        // nothing shows the run's processes gone (#3675).
        let unrecorded = machine
            .as_ref()
            .is_some_and(|machine| machine.state.is_active() && machine.container.is_none());
        // Why a stop before this one did not go ahead, if one did: the supervisor's, kept for the
        // rebuild (a checkout's), or still to be written on the machine.
        let deferred = self
            .supervision
            .and_then(|supervision| supervision.deferred_stop(&run.id));
        // A stop that takes releases no hold an earlier one set, written or not yet (#3675): the
        // run and its machine are held as for one this call could not confirm.
        let held = unconfirmed
            || unrecorded
            || deferred.is_some()
            || run.stop_unconfirmed == Some(true)
            || machine.as_ref().is_some_and(|machine| {
                machine.stop_pending
                    && machine
                        .last_run
                        .as_deref()
                        .is_none_or(|last| last == run.id)
            })
            || self
                .supervision
                .is_some_and(|supervision| supervision.is_unconfirmed(&run.id));
        let mut ended = run;
        ended.state = RunState::Cancelled;
        ended.fault = None;
        ended.reason = Some(
            input
                .reason
                .unwrap_or_else(|| "stopped by run-stop".to_owned()),
        );
        ended.ended_at = Some(iso(now));
        // A stop sets a hold and never clears one (M1 step 8).
        if held {
            ended.stop_unconfirmed = Some(true);
        }
        // Why a stop did not go ahead, on the run, not only in this answer: first one the
        // supervisor handed to the rebuild before this stop (a checkout's), then this one's.
        if let Some(deferred) = deferred {
            ended.stop.get_or_insert(deferred);
        }
        if unrecorded {
            ended
                .stop
                .get_or_insert_with(|| crate::records::StopRecord {
                    code: "STOP_UNCONFIRMED".to_owned(),
                    message: crate::machines::unrecorded(&ended.machine),
                });
        }
        if let Some(Err(error)) = &stopped {
            ended
                .stop
                .get_or_insert_with(|| crate::records::StopRecord {
                    code: error.warning().unwrap_or("STOP_UNCONFIRMED").to_owned(),
                    message: error.message.clone(),
                });
        }
        if held {
            // The run's supervisor, told of the stop above, settles it as one whose cleanup is
            // not confirmed, so its machine is held even if the write below does not take.
            if let Some(supervision) = self.supervision {
                supervision.stop_unconfirmed(&ended.id);
            }
            if let Err(error) = self.hold_for_stop(&ended.machine, Some(SettlingRecord::of(&ended)))
            {
                return records_unwritable(
                    &error,
                    "the run's stop was not confirmed and is not recorded yet; call run-stop again",
                );
            }
            if let Some(supervision) = self.supervision {
                supervision.stop_held(&ended.id);
            }
        }
        if let Err(error) = self.records.put_run(&ended) {
            return records_unwritable(
                &error,
                "the run's processes were stopped and its record still says it is running",
            );
        }
        // Only once the run's end, with what it carries, is written.
        if let Some(supervision) = self.supervision {
            supervision.forget_deferred(&ended.id);
        }
        if !held && let Err(error) = self.free_machine(&ended.machine) {
            return records_unwritable(
                &error,
                "the run is recorded cancelled and its machine still says it is busy; call run-stop again",
            );
        }
        if let Some(supervision) = self.supervision {
            supervision.ended();
        }
        let outcome = naming(
            success(json!({ "run": self.view_of(&ended), "changed": true })),
            "run",
            &ended.id,
        );
        match stopped {
            // A container that is not this workspace's says whose it is, as a retry does.
            Some(Err(error)) if error.warning().is_some() => {
                outcome.with_warning(error.warning().unwrap_or("STOP_UNCONFIRMED"), &error.message)
            }
            Some(Err(error)) => outcome.with_warning(
                "STOP_UNCONFIRMED",
                &format!("the runtime did not confirm the stop ({error}); the machine stays busy until the host stops what is left in it, once the runtime answers"),
            ),
            None if unrecorded => outcome.with_warning(
                crate::machines::CONTAINER_UNRECORDED,
                &crate::machines::unrecorded(&ended.machine),
            ),
            // This stop took, and an earlier one that did not still holds the machine.
            None | Some(Ok(())) if held => outcome.with_warning(
                crate::machines::MACHINE_HELD,
                &format!("the run's processes were stopped, and machine `{}` stays held: an earlier stop of it was not confirmed, so only machine-destroy, once it confirms the container gone, releases it", ended.machine),
            ),
            None | Some(Ok(())) => outcome,
        }
    }
}
