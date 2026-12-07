//! One step run and watched until it ends: a stop from outside, its timeout and its machine's
//! measures (moved out of `supervisor.rs` for its size).

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::hold::Held;
use super::stop::{Cause, StepStop};
use super::{Breach, Job, Meter, Sample, Supervision, TIMEOUT_GRACE, WATCH, stopped};
use crate::runtime::{RuntimeError, StepSpec};
/// How long before its timeout a step must end for the step wrapper to keep its code
/// (`KEEP_MARGIN` in `image/step.mjs`).
const KEPT_BEFORE: Duration = Duration::from_secs(10);

/// How a watched step ended, and the first breach of its machine's limits its measures found.
pub(super) type Watched = (
    Result<crate::runtime::StepExit, RuntimeError>,
    Option<Breach>,
    StepStop,
);

/// Run one step and watch it: a stop from outside is carried out again once the step has started
/// (so a step that began just after a `run-stop` is stopped too), a step still running past its
/// timeout and a grace is stopped by the supervisor itself, and the machine is measured every
/// `meter.every`, one of these measures in flight at a time, and stopped at the first breach of
/// its limits. A measure that has answered when the step ends is taken in too.
pub(super) fn watched(
    job: &Job,
    supervision: &Supervision,
    meter: &mut Meter,
    spec: StepSpec,
    log: &Path,
    number: u64,
    followed: Option<Duration>,
) -> Watched {
    let container = meter.machine.container.clone();
    let (sender, receiver) = std::sync::mpsc::channel();
    let runtime = Arc::clone(&job.runtime);
    let into = container.clone();
    let log_path = log.to_path_buf();
    let timeout = spec.timeout;
    // A step another host process started (`followed`, how long it has run, #4464) is followed
    // for the time it has left, and its clock is the one it started with.
    let ran = followed.unwrap_or_default();
    // The time it is overdue at, past its timeout and the grace: counted from now, so a clock
    // that cannot go back as far as the step's start never moves it later.
    let overdue_at = Instant::now() + (timeout + TIMEOUT_GRACE).saturating_sub(ran);
    std::thread::spawn(move || {
        let result = match followed {
            None => runtime.run_step(&into, &spec, &log_path),
            Some(ran) => runtime
                .follow_step(
                    &into,
                    &spec.run,
                    &spec.label,
                    &log_path,
                    // What is left of its timeout; a step already past it gets the grace, so
                    // what it wrote is still copied before the stop below ends it.
                    match spec.timeout.saturating_sub(ran) {
                        left if left.is_zero() => TIMEOUT_GRACE,
                        left => left,
                    },
                )
                .map(|mut exit| {
                    exit.duration += ran;
                    // The wrapper keeps no code for a step that ended in its timeout's last
                    // `KEPT_BEFORE` (its clock starts a little after the host's): one followed
                    // that ended there with none is taken as timed out, as the host that started
                    // it would have stopped it, never as the branch's failure.
                    if exit.code.is_none() && exit.duration + KEPT_BEFORE >= spec.timeout {
                        exit.timed_out = true;
                    }
                    exit
                }),
        };
        let _ = sender.send(result);
    });
    let mut restopped = false;
    let mut overdue = false;
    let mut breach = None;
    // The step's stop: a cancellation, its timeout and a breach each ask for one, each tried
    // until it settles, for this step only (src/supervisor/stop.rs).
    let mut stop = StepStop::new(number);
    let mut in_flight: Option<std::sync::mpsc::Receiver<Sample>> = None;
    let mut next_measure = Instant::now();
    loop {
        match receiver.recv_timeout(WATCH) {
            Ok(result) => {
                let result = result.map(|mut exit| {
                    exit.timed_out |= overdue;
                    exit
                });
                if let Some(measuring) = &in_flight
                    && let Ok(sample) = measuring.try_recv()
                {
                    let found = meter.take(&sample, supervision);
                    breach = breach.or(found);
                }
                // The runtime's own stop of the step at its timeout failed: not confirmed, so the
                // run and its machine are held now, whatever the stop below does (#3675).
                if let Ok(exit) = &result
                    && let Some(error) = &exit.stop_error
                {
                    stop.refused(
                        job,
                        supervision,
                        "STOP_UNCONFIRMED",
                        format!("the runtime did not confirm the stop: {error}"),
                        Held::Nothing,
                    );
                }
                // The runtime ended only the step's `exec` at its timeout: what it left in the
                // container is stopped now, again if an earlier stop already restarted it.
                if matches!(&result, Ok(exit) if exit.timed_out) {
                    stop.request(Some(Cause::Timeout));
                }
                stop.finish(job, supervision, &container);
                return (result, breach, stop);
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                stop.finish(job, supervision, &container);
                return (
                    Err(RuntimeError::new(
                        "the step's runner ended without an answer",
                    )),
                    breach,
                    stop,
                );
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if !restopped && stopped(job, supervision) {
                    restopped = true;
                    stop.request(None);
                }
                if !overdue && Instant::now() > overdue_at {
                    overdue = true;
                    stop.request(Some(Cause::Timeout));
                }
                if let Some(measuring) = &in_flight {
                    match measuring.try_recv() {
                        Ok(sample) => {
                            in_flight = None;
                            let found = meter.take(&sample, supervision);
                            if breach.is_none() && found.is_some() {
                                breach = found;
                                // Stopped from outside, as at a timeout: the run ends over its
                                // limit. Only a disk breach is found while a step runs; memory
                                // is told after a failed step exits.
                                stop.request(Some(Cause::Breach));
                            }
                        }
                        Err(std::sync::mpsc::TryRecvError::Empty) => {}
                        Err(std::sync::mpsc::TryRecvError::Disconnected) => in_flight = None,
                    }
                }
                stop.drive(job, supervision, &container);
                if in_flight.is_none() && breach.is_none() && Instant::now() >= next_measure {
                    in_flight = Some(meter.sample_later());
                    next_measure = Instant::now() + meter.every;
                }
            }
        }
    }
}
