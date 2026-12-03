//! Dedicated blocking runtime wrapper for synchronous store traits over `tokio-postgres`
//! (phase 6 specification, section 3.1).
//!
//! Store traits are synchronous (`Send + Sync`) and must never block an async runtime worker
//! thread. Every synchronous entry point calls [`umbel_store::blocking::check`] before touching
//! PostgreSQL or allocating a runtime:
//! - On an async worker thread (no blocking guard): fails closed with
//!   `StoreError::Invalid("store called from an async task")`.
//! - On an unguarded `spawn_blocking` thread: fails closed with the same error.
//! - On a plain OS thread (CLI, conformance child, sync test): runs directly on [`PgRuntime`]'s
//!   dedicated Tokio runtime.
//! - On a guarded `spawn_blocking` thread (`umbel_store::blocking::in_blocking`): spawns onto
//!   [`PgRuntime`]'s dedicated runtime and waits on a `std::sync::mpsc` channel, avoiding Tokio's
//!   nested-`block_on` panic even when the outer runtime is `current_thread`.
//! - Dropping the last [`PgRuntime`] inside an async Tokio runtime hands the inner runtime to a
//!   pre-started `umbel-pg-shutdown` OS thread so `drop(rt)` joins every `umbel-pg` worker without
//!   panicking in async context; [`wait_for_pg_runtimes_exit`] awaits completion before process
//!   exit. Only if the handoff channel is closed does drop fall back to `shutdown_background()`,
//!   marking teardown unconfirmed so [`wait_for_pg_runtimes_exit`] returns `false`.

use std::collections::VecDeque;
use std::fmt;
use std::future::Future;
use std::sync::{Arc, Condvar, Mutex, OnceLock, PoisonError, mpsc};
use std::time::{Duration, Instant};

use tokio::runtime::{Builder, Runtime};
use tokio::sync::Notify;
use umbel_store::StoreError;

struct ShutdownTracker {
    in_flight: usize,
    unjoined: bool,
    reaper_tx: Option<mpsc::Sender<Runtime>>,
}

fn shutdown_tracker() -> &'static (Mutex<ShutdownTracker>, Condvar) {
    static TRACKER: OnceLock<(Mutex<ShutdownTracker>, Condvar)> = OnceLock::new();
    TRACKER.get_or_init(|| {
        (
            Mutex::new(ShutdownTracker {
                in_flight: 0,
                unjoined: false,
                reaper_tx: None,
            }),
            Condvar::new(),
        )
    })
}

fn ensure_shutdown_reaper() -> Result<(), StoreError> {
    let (lock, _) = shutdown_tracker();
    let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
    if state.reaper_tx.is_some() {
        return Ok(());
    }
    let (tx, rx) = mpsc::channel::<Runtime>();
    std::thread::Builder::new()
        .name("umbel-pg-shutdown".to_owned())
        .spawn(move || {
            for rt in rx {
                let _guard = InFlightGuard;
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| drop(rt)));
            }
        })
        .map_err(|error| {
            StoreError::Io(format!(
                "cannot start postgres runtime shutdown reaper: {error}"
            ))
        })?;
    state.reaper_tx = Some(tx);
    Ok(())
}

struct InFlightGuard;

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        let (lock, cvar) = shutdown_tracker();
        let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
        state.in_flight = state.in_flight.saturating_sub(1);
        if state.in_flight == 0 {
            cvar.notify_all();
        }
    }
}

fn wait_on_tracker(tracker: &(Mutex<ShutdownTracker>, Condvar), timeout: Duration) -> bool {
    let (lock, cvar) = tracker;
    let deadline = Instant::now() + timeout;
    let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
    while state.in_flight > 0 {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return false;
        };
        if remaining.is_zero() {
            return false;
        }
        let (guard, _) = cvar
            .wait_timeout(state, remaining)
            .unwrap_or_else(PoisonError::into_inner);
        state = guard;
    }
    !state.unjoined
}

/// Process-wide RAII guard tracking an active background PostgreSQL/PKCS#11 worker (such as the
/// rotation scheduler's blocking tick) so [`wait_for_pg_runtimes_exit`] waits for it — or signals
/// the binary to abort — before running `finalize_pkcs11_modules()` and C/C++ `atexit` teardown.
pub struct PgWorkerGuard {
    _guard: InFlightGuard,
}

/// Register the current thread/scope as an active background PostgreSQL/HSM worker for process
/// teardown tracking.
#[must_use]
pub fn enter_pg_worker() -> PgWorkerGuard {
    let (lock, _) = shutdown_tracker();
    let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
    state.in_flight = state.in_flight.saturating_add(1);
    drop(state);
    PgWorkerGuard {
        _guard: InFlightGuard,
    }
}

/// Wait up to `timeout` for every detached [`PgRuntime`] teardown in this process to finish
/// joining its `umbel-pg` worker threads.
///
/// Returns `true` only when every handed-off runtime finished joining its workers within `timeout`
/// and no runtime had to fall back to `shutdown_background()`. Called before `std::process::exit`
/// so `PgRuntime` instances dropped inside an outer Tokio runtime never leave `umbel-pg` worker
/// threads unwinding SoftHSM/OpenSSL thread-local state concurrently with C/C++ `atexit`
/// destructors (#3767, #3846).
#[must_use]
pub fn wait_for_pg_runtimes_exit(timeout: Duration) -> bool {
    wait_on_tracker(shutdown_tracker(), timeout)
}

/// Dedicated Tokio runtime driving PostgreSQL I/O for a backend instance.
pub struct PgRuntime {
    runtime: Option<Runtime>,
}

impl fmt::Debug for PgRuntime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgRuntime").finish_non_exhaustive()
    }
}

impl Drop for PgRuntime {
    fn drop(&mut self) {
        if let Some(rt) = self.runtime.take() {
            if tokio::runtime::Handle::try_current().is_ok() {
                // Dropping a Tokio `Runtime` synchronously inside another runtime panics.
                // Hand `rt` to the pre-started `umbel-pg-shutdown` OS thread so `drop(rt)` joins
                // every `umbel-pg` worker thread before `wait_for_pg_runtimes_exit` returns `true`.
                let (lock, cvar) = shutdown_tracker();
                let tx = {
                    let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
                    if let Some(tx) = state.reaper_tx.clone() {
                        state.in_flight += 1;
                        Some(tx)
                    } else {
                        state.unjoined = true;
                        None
                    }
                };
                match tx {
                    Some(tx) => {
                        if let Err(mpsc::SendError(rt)) = tx.send(rt) {
                            {
                                let mut state = lock.lock().unwrap_or_else(PoisonError::into_inner);
                                state.in_flight = state.in_flight.saturating_sub(1);
                                state.unjoined = true;
                                if state.in_flight == 0 {
                                    cvar.notify_all();
                                }
                            }
                            rt.shutdown_background();
                        }
                    }
                    None => {
                        rt.shutdown_background();
                    }
                }
            } else {
                drop(rt);
            }
        }
    }
}

impl PgRuntime {
    /// Start a dedicated multi-thread Tokio runtime for PostgreSQL connections.
    ///
    /// Enforces [`umbel_store::blocking::check`] before spawning threads.
    ///
    /// # Errors
    /// - [`StoreError::Invalid`] (`"store called from an async task"`) when called on a Tokio
    ///   runtime thread without [`umbel_store::blocking::in_blocking`].
    /// - [`StoreError::Io`] if the OS cannot spawn the runtime or shutdown reaper threads.
    pub fn new() -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
        ensure_shutdown_reaper()?;
        let runtime = Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("umbel-pg")
            .enable_all()
            .build()
            .map_err(|error| StoreError::Io(format!("cannot start postgres runtime: {error}")))?;
        Ok(Self {
            runtime: Some(runtime),
        })
    }

    /// Execute `future` synchronously after verifying [`umbel_store::blocking::check`].
    ///
    /// # Errors
    /// - [`StoreError::Invalid`] (`"store called from an async task"`) when called on a Tokio
    ///   runtime thread without [`umbel_store::blocking::in_blocking`].
    /// - [`StoreError::Unavailable`] if the internal runtime shuts down before `future` finishes.
    /// - Any [`StoreError`] returned by `future`.
    pub fn block_on<F, T>(&self, future: F) -> Result<T, StoreError>
    where
        F: Future<Output = Result<T, StoreError>> + Send + 'static,
        T: Send + 'static,
    {
        umbel_store::blocking::check()?;
        let rt = self
            .runtime
            .as_ref()
            .ok_or(StoreError::Unavailable { retryable: true })?;
        if tokio::runtime::Handle::try_current().is_err() {
            return rt.block_on(future);
        }
        // Inside an outer Tokio runtime's `spawn_blocking` thread with the blocking guard active:
        // spawn onto our dedicated runtime and block on an OS channel so Tokio never panics with
        // nested `block_on`.
        let (tx, rx) = mpsc::sync_channel(1);
        rt.spawn(async move {
            let outcome = future.await;
            let _ = tx.send(outcome);
        });
        rx.recv()
            .map_err(|_| StoreError::Unavailable { retryable: true })?
    }

    /// Spawn a background future onto this dedicated Tokio runtime.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] if the internal runtime has already shut down.
    pub(crate) fn spawn<F>(&self, future: F) -> Result<(), StoreError>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let rt = self
            .runtime
            .as_ref()
            .ok_or(StoreError::Unavailable { retryable: true })?;
        rt.spawn(future);
        Ok(())
    }
}

struct SyncToAsyncState<T> {
    queue: VecDeque<T>,
    tx_closed: bool,
    rx_closed: bool,
}

struct SyncToAsyncInner<T> {
    cap: usize,
    state: Mutex<SyncToAsyncState<T>>,
    tx_wake: Condvar,
    rx_wake: Notify,
}

/// Synchronous producer end of a bounded channel into an async task on [`PgRuntime`].
///
/// Safe to call from both plain OS threads and outer Tokio `spawn_blocking` threads (never calls
/// `tokio::sync::mpsc::Sender::blocking_send`, which panics inside any Tokio runtime context).
pub(crate) struct SyncToAsyncSender<T> {
    inner: Arc<SyncToAsyncInner<T>>,
}

/// Async consumer end of a bounded channel fed from a synchronous caller thread.
///
/// Never blocks a Tokio worker thread while waiting for the producer.
pub(crate) struct SyncToAsyncReceiver<T> {
    inner: Arc<SyncToAsyncInner<T>>,
}

/// Create a bounded sync-producer / async-consumer channel with capacity `cap` (clamped to `>= 1`).
pub(crate) fn sync_to_async_channel<T>(
    cap: usize,
) -> (SyncToAsyncSender<T>, SyncToAsyncReceiver<T>) {
    let inner = Arc::new(SyncToAsyncInner {
        cap: cap.max(1),
        state: Mutex::new(SyncToAsyncState {
            queue: VecDeque::with_capacity(cap.max(1)),
            tx_closed: false,
            rx_closed: false,
        }),
        tx_wake: Condvar::new(),
        rx_wake: Notify::new(),
    });
    (
        SyncToAsyncSender {
            inner: Arc::clone(&inner),
        },
        SyncToAsyncReceiver { inner },
    )
}

impl<T> SyncToAsyncSender<T> {
    /// Block the calling thread until capacity is available and enqueue `value`.
    /// Returns `Err(value)` if the receiver has closed or been dropped.
    pub(crate) fn send(&self, value: T) -> Result<(), T> {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        while guard.queue.len() >= self.inner.cap && !guard.rx_closed {
            guard = self
                .inner
                .tx_wake
                .wait(guard)
                .unwrap_or_else(PoisonError::into_inner);
        }
        if guard.rx_closed {
            return Err(value);
        }
        guard.queue.push_back(value);
        drop(guard);
        self.inner.rx_wake.notify_one();
        Ok(())
    }

    /// Immediately discard any queued items and close the channel without blocking, so the async
    /// consumer wakes and rolls back without executing already-queued batches.
    pub(crate) fn abort(&self) {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.queue.clear();
        guard.tx_closed = true;
        drop(guard);
        self.inner.rx_wake.notify_one();
    }
}

impl<T> Drop for SyncToAsyncSender<T> {
    fn drop(&mut self) {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.tx_closed = true;
        drop(guard);
        self.inner.rx_wake.notify_one();
    }
}

impl<T> SyncToAsyncReceiver<T> {
    /// Asynchronously receive the next item, returning `None` once the sender is dropped and the
    /// queue is drained.
    pub(crate) async fn recv(&mut self) -> Option<T> {
        loop {
            let notified = self.inner.rx_wake.notified();
            {
                let mut guard = self
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                if let Some(item) = guard.queue.pop_front() {
                    drop(guard);
                    self.inner.tx_wake.notify_one();
                    return Some(item);
                }
                if guard.tx_closed {
                    return None;
                }
            }
            notified.await;
        }
    }
}

impl<T> Drop for SyncToAsyncReceiver<T> {
    fn drop(&mut self) {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard.rx_closed = true;
        guard.queue.clear();
        drop(guard);
        self.inner.tx_wake.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_to_async_channel_preserves_order_and_backpressure() {
        let rt = PgRuntime::new().expect("pg runtime");
        let (tx, mut rx) = sync_to_async_channel::<u32>(2);
        let (done_tx, done_rx) = mpsc::sync_channel(1);
        rt.spawn(async move {
            let mut got = Vec::new();
            while let Some(v) = rx.recv().await {
                got.push(v);
            }
            let _ = done_tx.send(got);
        })
        .expect("spawn");

        for i in 0..100u32 {
            tx.send(i).expect("send");
        }
        drop(tx);
        let got = done_rx.recv().expect("result");
        assert_eq!(got, (0..100u32).collect::<Vec<_>>());
    }

    #[test]
    fn sync_to_async_channel_wakes_producer_when_receiver_drops_early() {
        let rt = PgRuntime::new().expect("pg runtime");
        let (tx, mut rx) = sync_to_async_channel::<u32>(1);
        rt.spawn(async move {
            let first = rx.recv().await;
            assert_eq!(first, Some(0));
            // Drop receiver early to simulate a mid-stream write-tx error.
            drop(rx);
        })
        .expect("spawn");

        let mut saw_closed = false;
        for i in 0..100u32 {
            if tx.send(i).is_err() {
                saw_closed = true;
                break;
            }
        }
        assert!(saw_closed, "producer must observe receiver close");
    }

    #[test]
    fn sync_to_async_channel_works_inside_outer_tokio_spawn_blocking() {
        let outer = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("outer current_thread runtime");
        let pg_rt = Arc::new(PgRuntime::new().expect("pg runtime"));
        let pg_rt_c = Arc::clone(&pg_rt);
        let sum = outer.block_on(async move {
            tokio::task::spawn_blocking(move || {
                umbel_store::blocking::in_blocking(|| {
                    let (tx, mut rx) = sync_to_async_channel::<u32>(2);
                    let (done_tx, done_rx) = mpsc::sync_channel(1);
                    pg_rt_c
                        .spawn(async move {
                            let mut total = 0u32;
                            while let Some(v) = rx.recv().await {
                                total += v;
                            }
                            let _ = done_tx.send(total);
                        })
                        .expect("spawn");
                    for i in 1..=20u32 {
                        tx.send(i).expect("send");
                    }
                    drop(tx);
                    done_rx.recv().expect("recv")
                })
            })
            .await
            .expect("join")
        });
        assert_eq!(sum, 210);
    }

    #[test]
    fn sync_to_async_channel_abort_drops_queued_items_without_blocking() {
        let rt = PgRuntime::new().expect("pg runtime");
        let (tx, mut rx) = sync_to_async_channel::<u32>(2);
        // Fill the bounded queue before the consumer starts draining.
        tx.send(1).expect("queue 1");
        tx.send(2).expect("queue 2");
        // Abort must clear queued items and close immediately without blocking.
        tx.abort();

        let (done_tx, done_rx) = mpsc::sync_channel(1);
        rt.spawn(async move {
            let mut got = Vec::new();
            while let Some(v) = rx.recv().await {
                got.push(v);
            }
            let _ = done_tx.send(got);
        })
        .expect("spawn");
        assert!(done_rx.recv().expect("recv").is_empty());
    }

    #[test]
    fn async_drop_hands_off_runtime_and_wait_for_pg_runtimes_exit_joins_it() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let outer = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("outer current_thread runtime");
        let pg_rt = PgRuntime::new().expect("pg runtime");
        let (entered_tx, entered_rx) = mpsc::sync_channel::<()>(1);
        let (release_tx, release_rx) = mpsc::sync_channel::<()>(1);
        let completed = Arc::new(AtomicBool::new(false));
        let completed_worker = Arc::clone(&completed);

        // Hold a blocking worker thread inside `pg_rt` until released so `drop(rt)` in the
        // shutdown reaper cannot finish until we signal `release_tx`.
        let inner_handle = pg_rt
            .runtime
            .as_ref()
            .expect("inner runtime")
            .handle()
            .clone();
        inner_handle.spawn_blocking(move || {
            let _ = entered_tx.send(());
            let _ = release_rx.recv();
            completed_worker.store(true, Ordering::Release);
        });
        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("blocking worker entered");

        outer.block_on(async move {
            drop(pg_rt);
        });

        assert!(
            !wait_for_pg_runtimes_exit(Duration::from_millis(30)),
            "waiter must report timeout while a PgRuntime worker is still running"
        );
        assert!(
            !completed.load(Ordering::Acquire),
            "held worker must still be running before release"
        );

        release_tx.send(()).expect("release held worker");
        assert!(
            wait_for_pg_runtimes_exit(Duration::from_secs(2)),
            "detached PgRuntime shutdown must report completion once workers exit"
        );
        assert!(
            completed.load(Ordering::Acquire),
            "wait_for_pg_runtimes_exit must not return true before the worker finishes"
        );
    }

    #[test]
    fn unjoined_fallback_prevents_wait_for_pg_runtimes_exit_from_reporting_confirmed() {
        let tracker = (
            Mutex::new(ShutdownTracker {
                in_flight: 0,
                unjoined: true,
                reaper_tx: None,
            }),
            Condvar::new(),
        );
        assert!(
            !wait_on_tracker(&tracker, Duration::from_millis(50)),
            "unjoined fallback must never report confirmed teardown even when in_flight == 0"
        );
    }

    #[test]
    fn enter_pg_worker_blocks_wait_for_pg_runtimes_exit_until_dropped() {
        let guard = enter_pg_worker();
        assert!(
            !wait_for_pg_runtimes_exit(Duration::from_millis(30)),
            "wait_for_pg_runtimes_exit must not confirm teardown while a PgWorkerGuard is live"
        );
        drop(guard);
        assert!(
            wait_for_pg_runtimes_exit(Duration::from_secs(2)),
            "wait_for_pg_runtimes_exit must confirm teardown once PgWorkerGuard drops"
        );
    }
}
