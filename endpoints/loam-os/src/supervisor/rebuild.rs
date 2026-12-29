//! The supervisor's half of the rebuild after a restart (M1 step 7, #2919): which runs this
//! host's supervisor holds, which it let go of unsettled and why, the `run-settle`s it holds to
//! call again, whether a rebuild is due, and the loop's beat that tends them by calling
//! `host-recover` and `run-settle` as the `service` actor [`SUPERVISOR`]. The rebuild itself is the
//! plugin's ([`crate::recover`]).

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};

use super::{Job, SUPERVISOR, Shared, StopNote, Supervision, Supervisor, locked};
use crate::records::Records;

/// The longest wait between two rebuilds that the runtime refused.
pub(crate) const REBUILD_WAIT_MAX: Duration = Duration::from_secs(60);

impl Supervision {
    /// Tend what is left to do every `every` instead of [`super::DEFAULT_RECOVER_EVERY`]; set before
    /// the supervisor runs.
    pub fn set_recover_every(&self, every: Duration) {
        *locked(&self.recover_every) = every;
    }

    /// Hand over the host's records and the journal's health, which say at the host's start
    /// whether a rebuild is due ([`crate::install`] does this).
    pub(crate) fn attach(&self, records: Arc<dyn Records>, journal: Option<umbel::JournalHealth>) {
        let _ = self.records.set(records);
        if let Some(journal) = journal {
            let _ = self.journal.set(journal);
        }
    }

    /// The runs this host's supervisor holds now.
    pub(crate) fn in_flight(&self) -> BTreeSet<String> {
        locked(&self.shared).in_flight.clone()
    }

    /// Whether the rebuild at the host's start is done.
    pub(crate) fn started(&self) -> bool {
        locked(&self.shared).started
    }

    /// Say that the host started over records an earlier host left with something in flight, at
    /// `at`, unless it said so already.
    pub(crate) fn set_restarted(&self, at: String) {
        locked(&self.shared).restarted_at.get_or_insert(at);
    }

    /// When this host started over records an earlier host left with something in flight.
    pub(crate) fn restarted_at(&self) -> Option<String> {
        locked(&self.shared).restarted_at.clone()
    }

    /// How many rebuilds the loop has tried so far, whatever they answered.
    pub fn rebuilds(&self) -> u64 {
        locked(&self.shared).attempts
    }

    /// Whether a rebuild is due now: the one at the host's start, or one after a run's end was
    /// not seen.
    pub fn rebuild_due(&self) -> bool {
        locked(&self.shared).pending
    }

    /// How many `run-settle`s that did not take this supervisor holds, to call again.
    pub fn settles_held(&self) -> usize {
        let shared = locked(&self.shared);
        shared.retries.len() + shared.retrying
    }

    /// Why this supervisor let go of the run `id` unsettled, if it did.
    pub(crate) fn deferred_reason(&self, id: &str) -> Option<&'static str> {
        locked(&self.shared).deferred.get(id).copied()
    }

    /// The rebuild has settled the run `id`.
    pub(crate) fn forget_deferred(&self, id: &str) {
        let mut shared = locked(&self.shared);
        shared.deferred_stops.remove(id);
        shared.deferred.remove(id);
        // Whoever settled it carried its hold onto its records (the supervisor's `hold_now` fallback).
        shared.unconfirmed.remove(id);
    }

    /// The run `id` was stopped from outside without the runtime's confirmation: `run-settle`
    /// holds its machine for the rebuild's stop, whatever its settle says, until the hold is on
    /// the machine's record ([`Self::stop_held`]).
    pub(crate) fn stop_unconfirmed(&self, id: &str) {
        locked(&self.shared).unconfirmed.insert(id.to_owned());
    }

    /// Whether the run `id`'s stop was not confirmed and its machine's hold is not yet written.
    pub(crate) fn is_unconfirmed(&self, id: &str) -> bool {
        locked(&self.shared).unconfirmed.contains(id)
    }

    /// The run `id`'s machine holds its unconfirmed stop on its record now: nothing more to
    /// remember.
    pub(crate) fn stop_held(&self, id: &str) {
        locked(&self.shared).unconfirmed.remove(id);
    }

    /// How many settles the supervisor's runs have handed to the loop so far, whether or not they
    /// took: what a test waits on to know a run's settle is queued.
    pub fn settles_begun(&self) -> u64 {
        locked(&self.shared).settles_begun
    }

    /// Set the wait between a run's initial settle attempts before starting the run.
    pub fn set_settle_backoff(&self, backoff: Duration) {
        locked(&self.shared).settle_backoff = Some(backoff);
    }

    pub(super) fn note_settle(&self) -> Duration {
        let mut shared = locked(&self.shared);
        shared.settles_begun += 1;
        shared.settle_backoff.unwrap_or(super::SETTLE_BACKOFF)
    }

    /// Ask for a rebuild: a stop the runtime did not confirm waits for one.
    pub(crate) fn request_rebuild(&self) {
        Self::request(&mut locked(&self.shared));
    }

    pub(super) fn request(shared: &mut Shared) {
        shared.pending = true;
        shared.requests += 1;
    }

    /// At the supervisor's start: a rebuild is due when the records hold something no supervisor
    /// works (a run in flight, a machine left busy) or the journal an intent with no outcome.
    pub(super) fn begin(&self) {
        let due = self.records.get().is_some_and(|records| {
            let unsettled = self
                .journal
                .get()
                .map_or(&[][..], umbel::JournalHealth::unsettled);
            crate::recover::due(records.as_ref(), unsettled, &self.in_flight())
        });
        let mut shared = locked(&self.shared);
        if due {
            Self::request(&mut shared);
        }
        shared.started = !shared.pending;
        shared.begun = true;
    }

    pub(super) fn has_begun(&self) -> bool {
        locked(&self.shared).begun
    }

    /// The requests asked for so far: read before a rebuild, so it clears only those.
    pub(super) fn requested(&self) -> u64 {
        locked(&self.shared).requests
    }

    /// Whether the supervisor has looked for a rebuild at its start and, when one was due, tried
    /// it once: what a host's first callers after a restart find done.
    pub fn start_tried(&self) -> bool {
        let shared = locked(&self.shared);
        shared.begun && (shared.started || shared.attempts > 0)
    }

    /// A rebuild was tried, asked for `seen` times by then; `done` when it answered. A run let go
    /// while it ran asked again, and stays due.
    pub(super) fn rebuilt(&self, after_start: bool, done: bool, seen: u64) {
        let mut shared = locked(&self.shared);
        shared.attempts += 1;
        let beat = *locked(&self.recover_every);
        if done {
            shared.rebuild_wait = None;
            shared.rebuild_after = None;
        } else {
            let wait = shared
                .rebuild_wait
                .map_or(beat, |wait| (wait * 2).min(REBUILD_WAIT_MAX.max(beat)));
            shared.rebuild_wait = Some(wait);
            shared.rebuild_after = Some(std::time::Instant::now() + wait);
        }
        if done {
            if shared.requests == seen {
                shared.pending = false;
            }
            if after_start {
                shared.started = true;
            }
        }
    }

    /// The run `id`'s thread has finished with it: settled, or refused for good.
    pub(super) fn finish(&self, id: &str) {
        let mut shared = locked(&self.shared);
        shared.in_flight.remove(id);
        shared.numbers.remove(id);
    }

    /// The run `id`'s end was not seen (`reason`, one of [`crate::recover`]'s): it stays running
    /// in its record, no supervisor holds it now, and a rebuild is due once the runtime answers.
    pub(super) fn defer(&self, id: &str, reason: &'static str) {
        let mut shared = locked(&self.shared);
        shared.in_flight.remove(id);
        shared.numbers.remove(id);
        shared.deferred.insert(id.to_owned(), reason);
        Self::request(&mut shared);
    }

    /// Call the run `id`'s `run-settle` (`input`) again on the next beat. It stays this
    /// supervisor's until its record takes it, so no rebuild takes what was seen of it as lost.
    pub(super) fn retry_later(&self, id: &str, input: Value) {
        locked(&self.shared)
            .retries
            .push_back((id.to_owned(), input));
    }

    /// Whether the wait after the last failed rebuild has passed. Each failure doubles it, from
    /// one beat to at most [`REBUILD_WAIT_MAX`], so an hour without the runtime is a few dozen
    /// refusals in the journal, not one each beat; a rebuild that runs resets it.
    pub(super) fn rebuild_may_try(&self) -> bool {
        locked(&self.shared)
            .rebuild_after
            .is_none_or(|after| std::time::Instant::now() >= after)
    }

    /// Whether the outcome `error` (`None` when the rebuild ran) differs from the last one, so it
    /// is worth a line.
    pub(super) fn rebuild_said(&self, error: Option<String>) -> bool {
        let mut shared = locked(&self.shared);
        let worth = error.is_none() || shared.rebuild_error != error;
        shared.rebuild_error = error;
        worth
    }

    pub(super) fn take_retries(&self) -> Vec<(String, Value)> {
        let mut shared = locked(&self.shared);
        shared.retrying += shared.retries.len();
        shared.retries.drain(..).collect()
    }

    // A retryable end stays held continuously, including while the call is in progress.
    fn retry_answered(&self, again: Option<(String, Value)>) {
        let mut shared = locked(&self.shared);
        shared.retrying -= 1;
        if let Some(retry) = again {
            shared.retries.push_back(retry);
        }
    }
}

impl Supervisor {
    /// The rebuild at the host's start, when one is due, tried once: what the binary's `serve`
    /// awaits before it takes calls, so its first callers see the records rebuilt (or the
    /// rebuild refused for want of the runtime, which the beats then retry). [`Self::run`] does
    /// it first when it has not been done.
    pub async fn start(&mut self, host: &umbel::Host) {
        if self.supervision.has_begun() {
            return;
        }
        self.supervision.begin();
        self.tend(host).await;
    }

    /// What is left to do, on each beat: every `run-settle` that did not take, then the rebuild
    /// when one is due (`host-recover`), which the plugin refuses while the runtime does not
    /// answer, so it is tried again on the next beat.
    pub(super) async fn tend(&self, host: &umbel::Host) {
        for (id, input) in self.supervision.take_retries() {
            let result =
                crate::call_as_service(host, SUPERVISOR, "run-settle", input.clone()).await;
            if result.success {
                self.supervision.forget_logs(&id);
                self.supervision.finish(&id);
            } else if retryable(&result) {
                self.supervision.retry_answered(Some((id, input)));
                continue;
            } else {
                self.supervision.defer(&id, crate::recover::LOST_TO_SETTLE);
            }
            self.supervision.retry_answered(None);
        }
        if !self.supervision.rebuild_due() || !self.supervision.rebuild_may_try() {
            return;
        }
        let after_start = !self.supervision.started();
        let after = if after_start { "start" } else { "runtime" };
        let seen = self.supervision.requested();
        let result =
            crate::call_as_service(host, SUPERVISOR, "host-recover", json!({ "after": after }))
                .await;
        let error = result
            .error
            .as_ref()
            .map(|error| format!("{}: {}", error.code, error.message));
        // Once when it starts failing, or fails another way, and once when it runs: not on every
        // beat of an hour without the runtime.
        if self.supervision.rebuild_said(error.clone()) {
            match &error {
                Some(error) => eprintln!(
                    "loam-os: the rebuild from the records and the runtime has not run yet, and is tried again with a growing wait: {error}"
                ),
                None => eprintln!(
                    "loam-os: the rebuild from the records and the runtime ran ({after}): {}",
                    result
                        .data
                        .as_ref()
                        .map_or_else(String::new, |data| format!(
                            "runs {}, machines {}, removed {}, unowned {}",
                            data["runs"], data["machines"], data["removed"], data["unowned"]
                        ))
                ),
            }
        }
        self.supervision.rebuilt(after_start, result.success, seen);
    }
}

/// Whether a refusal says to try again.
pub(super) fn retryable(result: &afd::CommandResult<Value>) -> bool {
    result.error.as_ref().and_then(|error| error.retryable) == Some(true)
}

/// Leave the run to the rebuild, unsettled and still running in its record, for `reason`, with
/// why a stop of its container did not go ahead, which the rebuild keeps on it.
pub(super) fn let_go(
    job: &Job,
    supervision: &Supervision,
    reason: &'static str,
    stop: Option<StopNote>,
) {
    supervision.set_step(&job.run.id, None);
    supervision.keep_unsettled(&job.run.id);
    if let Some((code, message)) = stop {
        locked(&supervision.shared).deferred_stops.insert(
            job.run.id.clone(),
            crate::records::StopRecord {
                code: code.to_owned(),
                message,
            },
        );
    }
    supervision.defer(&job.run.id, reason);
}
