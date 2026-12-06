//! A running step's stop (M1 step 8). A restart of this workspace's own container, by the id its
//! inspection answered, is safe to repeat: a second one is wasted, never wrong, so nothing here
//! tries to prevent it, and the step's end and the run's end restart the container again whatever
//! an earlier stop did. What must not happen is a restart for one step landing on the next: every
//! restart runs under the machine's step guard and names the step it is for
//! ([`super::Supervision::restart_for_step`]), and one for a step that is no longer current, or a
//! run that has moved on, is dropped.
//!
//! **Order.** What wanted the step stopped first decides its verdict: a breach recorded before the
//! timeout is `over-limit` and not `timedOut`, and a timeout seen before any breach is
//! `timed-out`, whatever a later measure finds.
//!
//! **Retries.** A stop that fails for a reason that may pass (an inspection or a restart the
//! runtime did not answer) is tried again at the watcher's next look after [`STOP_RETRY`], each
//! wait doubling to at most [`STOP_RETRY_MAX`], with ownership checked on each try, until it is
//! confirmed or the container is shown not this workspace's. Once the step has ended, it is tried
//! at most [`FINISH_TRIES`] more times. The first try that does not go ahead (refused, or not
//! confirmed though a later try takes) holds the run and its machine at once, on their records
//! (#3675), and its reason is kept on the run as its `stop`; nothing a later try does releases it.

use std::time::{Duration, Instant};

use super::{Held, Job, Supervision};
use crate::runtime::RuntimeError;

/// The first wait before a failed stop is tried again; the watcher looks every 200 ms, so the
/// first retry comes at its next look after this.
pub(super) const STOP_RETRY: Duration = Duration::from_millis(100);

/// The longest wait between two tries of a pending stop.
pub(super) const STOP_RETRY_MAX: Duration = Duration::from_secs(2);

/// How many more tries a stop still pending gets once its step has ended.
pub(super) const FINISH_TRIES: u32 = 4;

/// What wanted a step stopped, first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Cause {
    /// The run's machine went past its disk.
    Breach,
    /// The step ran past its timeout.
    Timeout,
}

/// How a stop asked for ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Settled {
    /// The container was restarted (or the restart was dropped, its step no longer current).
    Stopped,
    /// It was not, and why: the warning's code (`CONTAINER_UNOWNED`, `CONTAINER_FOREIGN`, or
    /// `STOP_UNCONFIRMED` for a runtime that never confirmed it) and its message.
    NotStopped { code: &'static str, message: String },
}

/// A running step's stop: asked for again whenever something wants it, each ask tried until it
/// settles.
pub(super) struct StepStop {
    /// The step it is for ([`super::Supervision::begin_step`]).
    step: u64,
    /// When it is next tried, and the wait after that, while asked for and not settled.
    pending: Option<(Instant, Duration)>,
    /// The last error of a try that may pass.
    last_error: Option<RuntimeError>,
    /// The first stop that did not go ahead, and why: what holds the machine and what the run
    /// shows, whatever came after (a later stop that took releases nothing, M1 step 8).
    refusal: Option<(&'static str, String)>,
    first: Option<Cause>,
}

impl StepStop {
    pub(super) fn new(step: u64) -> Self {
        Self {
            step,
            pending: None,
            last_error: None,
            refusal: None,
            first: None,
        }
    }

    /// Ask for a stop, for `cause` when one: tried at once, unless one is pending already.
    pub(super) fn request(&mut self, cause: Option<Cause>) {
        if self.first.is_none() {
            self.first = cause;
        }
        if self.pending.is_none() {
            self.pending = Some((Instant::now(), STOP_RETRY));
        }
    }

    /// What wanted it first, of a breach and a timeout.
    pub(super) fn first(&self) -> Option<Cause> {
        self.first
    }

    /// The first stop that did not go ahead, and why.
    pub(super) fn refusal(&self) -> Option<&(&'static str, String)> {
        self.refusal.as_ref()
    }

    /// Try it once, when asked for and due.
    pub(super) fn drive(&mut self, job: &Job, supervision: &Supervision, container: &str) {
        let Some((next, wait)) = self.pending else {
            return;
        };
        if Instant::now() < next {
            return;
        }
        // The try and the hold a failure sets share one hold of the machine's step guard, which
        // `run-stop` takes too, so no `run-stop` finds the run between the two (#3675).
        super::under_restart_locks(job, supervision, |held| {
            self.try_once(job, supervision, container, wait, held);
        });
    }

    /// [`Self::drive`]'s try, under the locks `held` names.
    fn try_once(
        &mut self,
        job: &Job,
        supervision: &Supervision,
        container: &str,
        wait: Duration,
        held: Held,
    ) {
        match supervision.restart_for_step(
            job.runtime.as_ref(),
            None,
            container,
            &job.spec.host,
            &job.run.id,
            self.step,
        ) {
            Ok(_) => self.settle(job, supervision, Settled::Stopped, held),
            Err(error) if error.warning().is_some() => {
                let code = error.warning().unwrap_or("STOP_UNCONFIRMED");
                self.settle(
                    job,
                    supervision,
                    Settled::NotStopped {
                        code,
                        message: error.message,
                    },
                    held,
                );
            }
            Err(error) => {
                // Not confirmed, so held now, though a later try may take: one that takes
                // releases nothing (#3675).
                self.refused(
                    job,
                    supervision,
                    "STOP_UNCONFIRMED",
                    format!("the runtime did not confirm the stop: {error}"),
                    held,
                );
                self.last_error = Some(error);
                self.pending = Some((Instant::now() + wait, (wait * 2).min(STOP_RETRY_MAX)));
            }
        }
    }

    /// Once the step has ended: a stop still pending is tried at most [`FINISH_TRIES`] more
    /// times, waiting out each retry, and one that never took is not stopped.
    pub(super) fn finish(&mut self, job: &Job, supervision: &Supervision, container: &str) {
        for _ in 0..FINISH_TRIES {
            let Some((next, _)) = self.pending else {
                return;
            };
            std::thread::sleep(next.saturating_duration_since(Instant::now()));
            self.drive(job, supervision, container);
        }
        if self.pending.is_some() {
            let message = self.last_error.take().map_or_else(
                || "the runtime did not confirm the stop".to_owned(),
                |error| format!("the runtime did not confirm the stop: {error}"),
            );
            self.settle(
                job,
                supervision,
                Settled::NotStopped {
                    code: "STOP_UNCONFIRMED",
                    message,
                },
                Held::Nothing,
            );
        }
    }

    /// Settle it: from [`Self::drive`] under the locks `held` names, or from
    /// [`Self::finish`] once no try is left.
    fn settle(&mut self, job: &Job, supervision: &Supervision, settled: Settled, held: Held) {
        self.pending = None;
        if let Settled::NotStopped { code, message } = settled {
            self.refused(job, supervision, code, message, held);
        }
    }

    /// A stop that did not go ahead: the first reason is kept, and the run and its machine are
    /// held on their records at that moment, while the step may still run ([`Job::hold_now`]),
    /// not only once it ends.
    pub(super) fn refused(
        &mut self,
        job: &Job,
        supervision: &Supervision,
        code: &'static str,
        message: String,
        held: Held,
    ) {
        if self.refusal.is_none() {
            job.hold_now(supervision, code, &message, held);
            self.refusal = Some((code, message));
        }
    }
}
