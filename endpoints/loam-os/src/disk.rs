//! The host's measure of the disk what carries its label uses, kept between calls.
//!
//! The runtime's own measure (`docker system df`) took 23.5 s cold and 6.3 s warm on Hero, and a
//! compiled plugin's call has a 25 s deadline (Umbel's `DEFAULT_COMPILED_TIMEOUT_MS`), past which
//! the caller is answered `OUTCOME_UNKNOWN`, which is not retryable. So no call waits on it for
//! long: a measure younger than [`FRESH`] is used as it is; an older one is taken again on a
//! thread of its own, and a call waits for it at most its wait, then goes on with the last
//! measure it has, or none. The measure that finishes after its caller gave up is kept for the
//! next call. M1 step 5 replaces what is measured (the runtime's whole disk, inside its virtual
//! machine), not this.

use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::runtime::{Disk, Runtime, RuntimeError};

/// How long a measure is used without measuring again.
pub(crate) const FRESH: Duration = Duration::from_secs(60);

/// How long a call waits for a measure in flight by default: well inside the call's deadline,
/// with room for the runtime's other calls.
pub const DEFAULT_DISK_WAIT: Duration = Duration::from_secs(8);

#[derive(Debug, Default)]
struct State {
    /// The last measure that answered, and when it was taken.
    last: Option<(Instant, Disk)>,
    /// The last measure's error, when the runtime did not answer it.
    error: Option<(Instant, RuntimeError)>,
    /// How many times the host has made or removed something.
    changes: u64,
    /// `changes` when the last measure that answered started.
    measured_at: u64,
    /// Whether a measure is running now.
    measuring: bool,
    /// Bumped by each measure that ends, so a waiter knows one did.
    ended: u64,
}

/// What a call gets: a measure, and whether it is older than [`FRESH`] or older than something
/// the host made or removed.
#[derive(Debug, Clone)]
pub(crate) struct Measured {
    pub(crate) disk: Disk,
    pub(crate) stale: bool,
}

/// The kept measure, shared by every clone.
#[derive(Debug, Clone, Default)]
pub(crate) struct DiskGauge {
    inner: Arc<(Mutex<State>, Condvar)>,
}

fn locked(mutex: &Mutex<State>) -> std::sync::MutexGuard<'_, State> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl DiskGauge {
    /// A measure no older than [`FRESH`] if one can be had within `wait`; else the last one,
    /// marked stale; else `None`. When the measure that ended during the wait failed, its error,
    /// even with an older measure kept: the runtime did not answer just now, which is the
    /// caller's `RUNTIME_UNAVAILABLE`.
    pub(crate) fn measure(
        &self,
        runtime: Arc<dyn Runtime>,
        wait: Duration,
    ) -> Result<Option<Measured>, RuntimeError> {
        let (mutex, ended) = &*self.inner;
        let mut state = locked(mutex);
        if let Some((at, disk)) = &state.last
            && at.elapsed() < FRESH
            && state.changes == state.measured_at
        {
            return Ok(Some(Measured {
                disk: disk.clone(),
                stale: false,
            }));
        }
        let seen = state.ended;
        if !state.measuring {
            state.measuring = true;
            let inner = Arc::clone(&self.inner);
            let started_at = state.changes;
            std::thread::spawn(move || {
                // A measure that panics still ends, so `measuring` never stays set.
                let result =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| runtime.disk()))
                        .unwrap_or_else(|_| {
                            Err(RuntimeError::new("the runtime's disk measure panicked"))
                        });
                let (mutex, ended) = &*inner;
                let mut state = locked(mutex);
                match result {
                    Ok(disk) => {
                        state.last = Some((Instant::now(), disk));
                        state.error = None;
                        state.measured_at = started_at;
                    }
                    Err(error) => state.error = Some((Instant::now(), error)),
                }
                state.measuring = false;
                state.ended += 1;
                ended.notify_all();
            });
        }
        let deadline = Instant::now() + wait;
        while state.ended == seen {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            state = ended
                .wait_timeout(state, left)
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .0;
        }
        let fresh = state.ended != seen;
        match (&state.last, &state.error) {
            // The measure that just ended failed: the runtime did not answer.
            (_, Some((_, error))) if fresh => Err(error.clone()),
            (Some((at, disk)), _) => Ok(Some(Measured {
                disk: disk.clone(),
                stale: at.elapsed() >= FRESH || state.changes != state.measured_at,
            })),
            (None, _) => Ok(None),
        }
    }

    /// The last measure, however old, without measuring.
    pub(crate) fn last(&self) -> Option<Disk> {
        locked(&self.inner.0)
            .last
            .as_ref()
            .map(|(_, disk)| disk.clone())
    }

    /// Mark the last measure out of date, after the host removed or made something.
    pub(crate) fn invalidate(&self) {
        locked(&self.inner.0).changes += 1;
    }
}
