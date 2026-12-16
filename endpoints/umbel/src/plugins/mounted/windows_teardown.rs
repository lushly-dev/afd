//! Windows teardown tracking for [`super::client::MountRuntime`]: joins `umbel-mount` worker
//! threads on a tracked helper thread when dropped inside an outer Tokio runtime so
//! `cli::process::run_process` can wait for them before `std::process::exit` runs Windows
//! `ExitProcess` TLS destructors (#4696).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::runtime::Runtime;

const MOUNT_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

struct Tracker {
    /// Counts every live [`super::client::MountRuntime`], every in-flight sync or async teardown,
    /// and every spawner that has not yet pushed its shutdown thread's `JoinHandle` into
    /// `handles`. `wait_for_mount_runtimes_exit` only proceeds once `outstanding == 0`, so there
    /// is no fail-open gap across `Arc` drop, sync teardown, or `handles.push`.
    outstanding: usize,
    #[cfg_attr(not(any(feature = "cli", test)), allow(dead_code))]
    unjoined: bool,
    handles: Vec<std::thread::JoinHandle<()>>,
}

fn tracker() -> &'static (Mutex<Tracker>, Condvar) {
    static TRACKER: OnceLock<(Mutex<Tracker>, Condvar)> = OnceLock::new();
    TRACKER.get_or_init(|| {
        (
            Mutex::new(Tracker {
                outstanding: 0,
                unjoined: false,
                handles: Vec::new(),
            }),
            Condvar::new(),
        )
    })
}

struct OutstandingGuard {
    active: bool,
}

impl OutstandingGuard {
    fn new() -> Self {
        Self { active: true }
    }

    fn release_under_lock(mut self, state: &mut Tracker, cvar: &Condvar) {
        self.active = false;
        state.outstanding = state.outstanding.saturating_sub(1);
        if state.outstanding == 0 {
            cvar.notify_all();
        }
    }
}

impl Drop for OutstandingGuard {
    fn drop(&mut self) {
        if self.active {
            let (lock, cvar) = tracker();
            let mut state = lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.outstanding = state.outstanding.saturating_sub(1);
            if state.outstanding == 0 {
                cvar.notify_all();
            }
        }
    }
}

pub(super) fn register_runtime() {
    let (lock, _) = tracker();
    let mut state = lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    state.outstanding = state.outstanding.saturating_add(1);
}

fn shutdown_and_record(runtime: Runtime, live_threads: &Arc<AtomicUsize>) {
    let started = Instant::now();
    runtime.shutdown_timeout(MOUNT_SHUTDOWN_TIMEOUT);
    let joined =
        live_threads.load(Ordering::SeqCst) == 0 && started.elapsed() < MOUNT_SHUTDOWN_TIMEOUT;
    if !joined {
        let (lock, _) = tracker();
        let mut state = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.unjoined = true;
    }
}

pub(super) fn drop_runtime(runtime: Runtime, live_threads: Arc<AtomicUsize>) {
    // Claims the `outstanding` count registered when this `MountRuntime` was constructed.
    let spawner_guard = OutstandingGuard::new();
    if tokio::runtime::Handle::try_current().is_err() {
        shutdown_and_record(runtime, &live_threads);
        drop(spawner_guard);
        return;
    }
    let (lock, cvar) = tracker();
    {
        let mut state = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut finished = Vec::new();
        let mut i = 0;
        while i < state.handles.len() {
            if state.handles[i].is_finished() {
                finished.push(state.handles.swap_remove(i));
            } else {
                i += 1;
            }
        }
        // Add a second outstanding token for the worker thread so `outstanding` stays > 0
        // until BOTH the worker finishes teardown AND this thread pushes `handle` to `handles`.
        state.outstanding = state.outstanding.saturating_add(1);
        drop(state);
        for handle in finished {
            let _ = handle.join();
        }
    }
    let worker_guard = OutstandingGuard::new();
    // Hold `runtime` in a slot so that if spawning the helper thread fails, it is not dropped
    // synchronously inside the caller's async context (which panics in Tokio).
    let slot = Arc::new(Mutex::new(Some(runtime)));
    let worker_slot = Arc::clone(&slot);
    let spawned = std::thread::Builder::new()
        .name("umbel-mount-shutdown".to_owned())
        .spawn(move || {
            let _worker_guard = worker_guard;
            if let Some(runtime) = worker_slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                shutdown_and_record(runtime, &live_threads);
            }
        });
    match spawned {
        Ok(handle) => {
            let mut state = lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.handles.push(handle);
            spawner_guard.release_under_lock(&mut state, cvar);
        }
        Err(_) => {
            if let Some(runtime) = slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                runtime.shutdown_background();
            }
            let mut state = lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.unjoined = true;
            spawner_guard.release_under_lock(&mut state, cvar);
        }
    }
}

/// Wait up to `timeout` for every Windows [`super::client::MountRuntime`] to be dropped and finish
/// joining its `umbel-mount` worker threads and shutdown helper threads. Returns `true` only when
/// no live `MountRuntime` remains and every dropped one joined cleanly within `timeout`.
#[cfg(any(feature = "cli", test))]
pub(crate) fn wait_for_mount_runtimes_exit(timeout: Duration) -> bool {
    let (lock, cvar) = tracker();
    let deadline = Instant::now() + timeout;
    let mut state = lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    while state.outstanding > 0 {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        if remaining.is_zero() {
            return false;
        }
        let (guard, _) = cvar
            .wait_timeout(state, remaining)
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state = guard;
    }
    let unjoined = state.unjoined;
    let handles = std::mem::take(&mut state.handles);
    drop(state);
    for handle in handles {
        if handle.join().is_err() {
            return false;
        }
    }
    !unjoined
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::wait_for_mount_runtimes_exit;
    use crate::plugins::mounted::client::MountRuntime;

    #[test]
    fn dropping_mount_runtime_inside_tokio_joins_cleanly() {
        let outer = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("build outer runtime");
        outer.block_on(async {
            let mount_rt = MountRuntime::shared().expect("build mount runtime");
            mount_rt
                .handle()
                .spawn(async {
                    tracing::debug!(target: "umbel::mount_test", "exercise tracing tls");
                })
                .await
                .expect("mount task finished");
            // While the runtime is still live, waiting must fail closed instead of returning true.
            assert!(
                !wait_for_mount_runtimes_exit(Duration::from_millis(10)),
                "live mount runtime must not report joined"
            );
            drop(mount_rt);
        });
        outer.shutdown_timeout(Duration::from_secs(2));
        assert!(
            wait_for_mount_runtimes_exit(Duration::from_secs(2)),
            "mount runtime must join cleanly after being dropped inside an outer runtime"
        );
    }
}
