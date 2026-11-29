//! The host's measure of its runtime's disk, kept between calls, and the trim after a destroy.
//!
//! The measure is the runtime's whole data disk, taken where its containers write (inside its
//! virtual machine when it has one, [`Runtime::disk_usage`]), which `HOST_FULL` and `host-status`
//! use, and what carries the host's label, by name, which says what a destroy frees.
//!
//! The runtime's own measure (`docker system df`) took 23.5 s cold and 6.3 s warm on the Windows
//! machine, and a compiled plugin's call has a 25 s deadline (Umbel's
//! `DEFAULT_COMPILED_TIMEOUT_MS`), past which the caller is answered `OUTCOME_UNKNOWN`, which is
//! not retryable. So no call waits on it for long: a measure younger than [`FRESH`] is used as it
//! is; an older one is taken again on a thread of its own, and a call waits for it at most its
//! wait, then goes on with the last measure it has, or none. The measure that finishes after its
//! caller gave up is kept for the next call.

use std::io::Write as _;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::runtime::{Disk, DiskUsage, Runtime, RuntimeError};

/// How long a measure is used without measuring again.
pub(crate) const FRESH: Duration = Duration::from_secs(60);

/// How long a call waits for a measure in flight by default: well inside the call's deadline,
/// with room for the runtime's other calls.
pub const DEFAULT_DISK_WAIT: Duration = Duration::from_secs(8);

#[derive(Debug, Default)]
struct State {
    /// The last measure that answered, and when it was taken.
    last: Option<(Instant, HostDisk)>,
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
    /// When the labelled part of the last measure that had one ended, and `changes` when that
    /// measure started.
    labelled_at: Option<(Instant, u64)>,
    /// Bumped each time a measure's labelled part ends, or a measure ends without one.
    labelled_ended: u64,
}

/// One measure: the runtime's whole data disk, and what carries the host's label by name, when
/// the runtime answered that too.
#[derive(Debug, Clone)]
pub(crate) struct HostDisk {
    pub(crate) usage: DiskUsage,
    pub(crate) labelled: Option<Disk>,
}

/// What a call gets: a measure, and whether it is older than [`FRESH`] or older than something
/// the host made or removed.
#[derive(Debug, Clone)]
pub(crate) struct Measured {
    pub(crate) disk: HostDisk,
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
        Self::start(&self.inner, &mut state, runtime);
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

    /// What carries the host's label, by name (`machine-inspect`'s mounts): a measure no older
    /// than [`FRESH`], and taken since the host last made or removed anything, if one can be had
    /// within `wait`; else the last one, however old, marked stale; else `None`. The labelled
    /// part of a measure follows its whole-disk part, and is the slower of the two.
    pub(crate) fn labelled(
        &self,
        runtime: Arc<dyn Runtime>,
        wait: Duration,
    ) -> Option<(Disk, bool)> {
        let (mutex, ended) = &*self.inner;
        let mut state = locked(mutex);
        let fresh = |state: &State| {
            state
                .labelled_at
                .is_some_and(|(at, changes)| at.elapsed() < FRESH && changes == state.changes)
        };
        let deadline = Instant::now() + wait;
        while !fresh(&state) {
            let seen = state.labelled_ended;
            let before = state.labelled_at;
            Self::start(&self.inner, &mut state, Arc::clone(&runtime));
            while state.labelled_ended == seen {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                state = ended
                    .wait_timeout(state, left)
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .0;
            }
            // Out of time, or the labelled part failed and left the last measure as it was: that
            // is the answer, and a failing runtime is not asked again in a loop. Otherwise what
            // ended began before the host's last change, so the loop measures again.
            if state.labelled_ended == seen || state.labelled_at == before {
                break;
            }
        }
        let stale = !fresh(&state);
        // What ended during the wait began before the host's last change, or its labelled part
        // failed: measure again, so the next call has a newer one, as `DISK_STALE` says.
        if stale && !state.measuring {
            Self::start(&self.inner, &mut state, runtime);
        }
        state
            .last
            .as_ref()
            .and_then(|(_, disk)| disk.labelled.clone())
            .map(|disk| (disk, stale))
    }

    /// Start a measure on a thread of its own, unless one is running.
    fn start(
        inner: &Arc<(Mutex<State>, Condvar)>,
        state: &mut std::sync::MutexGuard<'_, State>,
        runtime: Arc<dyn Runtime>,
    ) {
        if !state.measuring {
            state.measuring = true;
            let inner = Arc::clone(inner);
            let started_at = state.changes;
            std::thread::spawn(move || {
                let (mutex, ended) = &*inner;
                // First the whole data disk, which `HOST_FULL` and `host-status` wait for: it is
                // published, and its waiters woken, before the slower measure of each object.
                // A measure that panics still ends, so `measuring` never stays set.
                let usage = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    runtime.disk_usage(None)
                }))
                .unwrap_or_else(|_| Err(RuntimeError::new("the runtime's disk measure panicked")));
                {
                    let mut state = locked(mutex);
                    state.ended += 1;
                    ended.notify_all();
                    match usage {
                        Ok(usage) => {
                            // What a destroy frees, from the last measure until this one's.
                            let labelled = state
                                .last
                                .as_ref()
                                .and_then(|(_, last)| last.labelled.clone());
                            state.last = Some((Instant::now(), HostDisk { usage, labelled }));
                            state.error = None;
                            state.measured_at = started_at;
                        }
                        Err(error) => {
                            state.error = Some((Instant::now(), error));
                            state.measuring = false;
                            state.labelled_ended += 1;
                            return;
                        }
                    }
                }
                // Then what carries the host's label, by name, which only a destroy's `freedGb`
                // reads; the last one is kept when this fails.
                let labelled =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| runtime.disk()))
                        .ok()
                        .and_then(Result::ok);
                let mut state = locked(mutex);
                if let (Some(labelled), Some((_, last))) = (labelled, state.last.as_mut()) {
                    last.labelled = Some(labelled);
                    state.labelled_at = Some((Instant::now(), started_at));
                }
                state.measuring = false;
                state.labelled_ended += 1;
                // A caller that came in meanwhile found this measure running and started none:
                // it is woken now, with the measure kept.
                state.ended += 1;
                ended.notify_all();
            });
        }
    }

    /// What carries the host's label, from the last measure however old, without measuring.
    pub(crate) fn last(&self) -> Option<Disk> {
        locked(&self.inner.0)
            .last
            .as_ref()
            .and_then(|(_, disk)| disk.labelled.clone())
    }

    /// Mark the last measure out of date, after the host removed or made something.
    pub(crate) fn invalidate(&self) {
        locked(&self.inner.0).changes += 1;
    }
}

/// The trim after a destroy, on a thread of its own so no call waits for it: `fstrim` took 6 s in
/// Colima's virtual machine (STATUS, "Disk limits and which disk"). One trim runs at a time; a
/// destroy during one asks for one more after it, which trims what that destroy freed.
#[derive(Debug, Clone, Default)]
pub(crate) struct Trimmer {
    inner: Arc<Mutex<TrimState>>,
}

#[derive(Debug, Default)]
struct TrimState {
    running: bool,
    again: bool,
}

impl Trimmer {
    /// Trim the runtime's data disk once more, after what has just been removed.
    pub(crate) fn trim(&self, runtime: Arc<dyn Runtime>) {
        {
            let mut state = self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.running {
                state.again = true;
                return;
            }
            state.running = true;
        }
        let inner = Arc::clone(&self.inner);
        std::thread::spawn(move || {
            loop {
                let result =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| runtime.trim()))
                        .unwrap_or_else(|_| Err(RuntimeError::new("the trim panicked")));
                // Best effort: what the trim did not give back stays in the virtual machine's
                // disk file until the next trim, and nothing the host measures counts it.
                if let Err(error) = result {
                    // Never `eprintln!`, which panics when standard error cannot be written (a
                    // broken pipe) and would leave `running` set, so no trim would run again.
                    let _ = writeln!(
                        std::io::stderr(),
                        "loam-os: the trim after a destroy failed: {error}"
                    );
                }
                let mut state = inner
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if state.again {
                    state.again = false;
                } else {
                    state.running = false;
                    return;
                }
            }
        });
    }
}
