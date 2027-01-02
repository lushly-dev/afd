//! A call's cancellation signal and progress, as an MCP task sets them
//! (`spec/tasks.md`).
//!
//! The MCP server (feature `server`) puts a [`CancellationSignal`] on the context of a command it
//! runs as a task, and fires it on `tasks/cancel`, when the task's `ttlMs` ends, and when the token
//! that started it expires. The server stops the handler then, at its next `.await`: work the
//! handler spawned elsewhere, and a loop that does not await, read the signal and stop by
//! themselves. A call that is not a task has no signal and never reports progress.
//!
//! Both need no feature and no runtime, so they compile for every target.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::task::{Context, Poll, Waker};

/// The longest progress message a task keeps, in bytes; a longer one is cut at a character
/// boundary.
pub const MAX_PROGRESS_MESSAGE_BYTES: usize = 1024;

#[derive(Default)]
struct Waiters {
    entries: Vec<Option<Waker>>,
    free: Vec<usize>,
    live: usize,
}

impl Waiters {
    /// Register a waiter or update its existing slot's waker, returning `(slot, replaced_waker)`
    /// so any replaced waker can be dropped outside the lock.
    fn register(&mut self, slot: Option<usize>, waker: &Waker) -> (usize, Option<Waker>) {
        if let Some(index) = slot {
            if let Some(existing) = self.entries.get_mut(index).and_then(Option::as_mut) {
                if existing.will_wake(waker) {
                    return (index, None);
                }
                let old = std::mem::replace(existing, waker.clone());
                return (index, Some(old));
            }
        }

        let cloned = waker.clone();
        let index = if let Some(index) = self.free.pop() {
            self.entries[index] = Some(cloned);
            index
        } else {
            let index = self.entries.len();
            self.entries.push(Some(cloned));
            index
        };
        self.live += 1;
        (index, None)
    }

    /// Remove the waiter at `slot`, returning its waker so the caller can drop it outside the lock.
    fn remove(&mut self, slot: usize) -> Option<Waker> {
        let waker = self.entries.get_mut(slot)?.take()?;
        self.live -= 1;
        if self.live == 0 {
            self.entries.clear();
            self.free.clear();
        } else {
            self.free.push(slot);
        }
        Some(waker)
    }

    /// Take every registered waker when the signal fires, resetting the table.
    fn take_all(&mut self) -> Vec<Option<Waker>> {
        self.free = Vec::new();
        self.live = 0;
        std::mem::take(&mut self.entries)
    }
}

#[derive(Default)]
struct SignalState {
    fired: AtomicBool,
    wakers: Mutex<Waiters>,
    children: Mutex<Vec<Weak<SignalState>>>,
}

/// Cooperative cancellation token alias (`spec/execution-controls.md`).
pub type CancellationToken = CancellationSignal;

/// A signal that fires once and stays fired: [`CommandContext::cancellation`].
///
/// Clones share the signal. Read it with [`Self::is_cancelled`], await [`Self::cancelled`],
/// trigger it with [`Self::cancel`], or derive a linked child with [`Self::child`].
///
/// [`CommandContext::cancellation`]: crate::CommandContext::cancellation
#[derive(Clone, Default)]
pub struct CancellationSignal(Arc<SignalState>);

impl CancellationSignal {
    /// Create a signal that has not fired yet.
    pub fn new() -> Self {
        Self::default()
    }

    /// Create a child signal that fires automatically when this signal fires (or immediately if
    /// this signal has already fired). Cancelling the child does not cancel the parent.
    pub fn child(&self) -> Self {
        let child = Self::new();
        if self.is_cancelled() {
            child.cancel();
            return child;
        }
        let mut children = lock(&self.0.children);
        if self.is_cancelled() {
            drop(children);
            child.cancel();
            return child;
        }
        children.retain(|weak| weak.strong_count() > 0);
        children.push(Arc::downgrade(&child.0));
        child
    }

    /// Whether the signal fired.
    pub fn is_cancelled(&self) -> bool {
        self.0.fired.load(Ordering::SeqCst)
    }

    /// Resolves once the signal fires (at once when it already has).
    pub fn cancelled(&self) -> Cancelled {
        Cancelled(CancelledInner {
            signal: self.clone(),
            slot: None,
        })
    }

    /// Fire the signal, cascade to any linked child signals, and wake everything waiting on it.
    /// Firing again does nothing.
    pub fn cancel(&self) {
        if self.0.fired.swap(true, Ordering::SeqCst) {
            return;
        }
        let wakers = lock(&self.0.wakers).take_all();
        for waker in wakers.into_iter().flatten() {
            waker.wake();
        }
        let children = std::mem::take(&mut *lock(&self.0.children));
        for child in children {
            if let Some(state) = child.upgrade() {
                CancellationSignal(state).cancel();
            }
        }
    }
}

impl fmt::Debug for CancellationSignal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CancellationSignal")
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}

#[derive(Debug)]
struct CancelledInner {
    signal: CancellationSignal,
    slot: Option<usize>,
}

/// The future of [`CancellationSignal::cancelled`].
#[derive(Debug)]
#[must_use = "futures do nothing unless awaited"]
pub struct Cancelled(CancelledInner);

impl Future for Cancelled {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let this = &mut self.get_mut().0;
        let state = &this.signal.0;
        if state.fired.load(Ordering::SeqCst) {
            this.slot = None;
            return Poll::Ready(());
        }
        // Drop any replaced waker after releasing the lock so a re-entrant `Waker::drop` cannot
        // deadlock on `wakers`.
        let replaced = {
            let mut waiters = lock(&state.wakers);
            // Checked again under the lock: `cancel` takes the wakers under it after setting the
            // flag.
            if state.fired.load(Ordering::SeqCst) {
                this.slot = None;
                return Poll::Ready(());
            }
            let (slot, replaced) = waiters.register(this.slot, cx.waker());
            this.slot = Some(slot);
            replaced
        };
        drop(replaced);
        Poll::Pending
    }
}

impl Drop for Cancelled {
    fn drop(&mut self) {
        let Some(slot) = self.0.slot.take() else {
            return;
        };
        // Drop the removed waker after releasing the lock so a re-entrant `Waker::drop` cannot
        // deadlock on `wakers`.
        let removed = { lock(&self.0.signal.0.wakers).remove(slot) };
        drop(removed);
    }
}

/// The latest progress message of a task, which the server writes to the task's
/// `statusMessage` (`spec/tasks.md`: progress updates `statusMessage` and
/// `lastUpdatedAt`; no notification is sent).
#[derive(Default)]
pub(crate) struct TaskProgress {
    latest: Mutex<Option<String>>,
}

impl TaskProgress {
    /// Keep `message` (cut to [`MAX_PROGRESS_MESSAGE_BYTES`]) as the latest.
    pub(crate) fn report(&self, message: String) {
        let message = truncate(message, MAX_PROGRESS_MESSAGE_BYTES);
        *lock(&self.latest) = Some(message);
    }

    /// The message reported since the last call, if any.
    #[cfg_attr(not(feature = "server"), allow(dead_code))]
    pub(crate) fn take(&self) -> Option<String> {
        lock(&self.latest).take()
    }
}

impl fmt::Debug for TaskProgress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("TaskProgress(..)")
    }
}

fn truncate(mut text: String, max: usize) -> String {
    if text.len() > max {
        let mut end = max;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    text
}

/// A poisoned lock still holds consistent data here (a flag and a list of wakers, or a string).
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Barrier;
    use std::task::Wake;
    use std::thread;

    struct CountedWaker {
        wakes: AtomicUsize,
    }

    impl CountedWaker {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                wakes: AtomicUsize::new(0),
            })
        }

        fn wakes(&self) -> usize {
            self.wakes.load(Ordering::SeqCst)
        }
    }

    impl Wake for CountedWaker {
        fn wake(self: Arc<Self>) {
            self.wakes.fetch_add(1, Ordering::SeqCst);
        }

        fn wake_by_ref(self: &Arc<Self>) {
            self.wakes.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn poll_with(future: &mut Cancelled, counted: &Arc<CountedWaker>) -> Poll<()> {
        let waker = Waker::from(Arc::clone(counted));
        let mut cx = Context::from_waker(&waker);
        Pin::new(future).poll(&mut cx)
    }

    struct ReentrantDropWaker {
        nested: Mutex<Option<Cancelled>>,
        dropped: Arc<AtomicBool>,
        wakes: AtomicUsize,
    }

    impl Wake for ReentrantDropWaker {
        fn wake(self: Arc<Self>) {
            self.wakes.fetch_add(1, Ordering::SeqCst);
        }
    }

    impl Drop for ReentrantDropWaker {
        fn drop(&mut self) {
            drop(self.nested.lock().unwrap().take());
            self.dropped.store(true, Ordering::SeqCst);
        }
    }

    #[test]
    fn fires_once_and_stays_fired() {
        let signal = CancellationSignal::new();
        let clone = signal.clone();
        assert!(!clone.is_cancelled());
        signal.cancel();
        signal.cancel();
        assert!(clone.is_cancelled());
    }

    #[test]
    fn dropping_a_polled_wait_releases_its_waker_reference() {
        let signal = CancellationSignal::new();

        // Repeated short waits with distinct wakers release their references on drop while the
        // signal stays active.
        let mut abandoned = Vec::new();
        for _ in 0..32 {
            let counted = CountedWaker::new();
            let mut wait = signal.cancelled();
            assert_eq!(poll_with(&mut wait, &counted), Poll::Pending);
            assert_eq!(Arc::strong_count(&counted), 2);
            drop(wait);
            assert_eq!(
                Arc::strong_count(&counted),
                1,
                "dropping a polled wait must release its waker reference"
            );
            abandoned.push(counted);
        }

        // Re-polling one wait with a new waker releases the previous waker immediately.
        let first = CountedWaker::new();
        let second = CountedWaker::new();
        let mut live = signal.cancelled();
        assert_eq!(poll_with(&mut live, &first), Poll::Pending);
        assert_eq!(Arc::strong_count(&first), 2);
        assert_eq!(poll_with(&mut live, &second), Poll::Pending);
        assert_eq!(
            Arc::strong_count(&first),
            1,
            "re-polling with a different waker must release the replaced waker"
        );
        assert_eq!(Arc::strong_count(&second), 2);

        signal.cancel();
        for counted in &abandoned {
            assert_eq!(counted.wakes(), 0);
        }
        assert_eq!(first.wakes(), 0);
        assert_eq!(second.wakes(), 1);
        assert_eq!(Arc::strong_count(&second), 1);
        assert_eq!(poll_with(&mut live, &second), Poll::Ready(()));
        drop(live);
        assert_eq!(Arc::strong_count(&second), 1);

        // Dropping or replacing a waker whose `Drop` drops another polled wait on the same signal
        // must not deadlock on the waiters lock.
        let reentrant = CancellationSignal::new();
        let nested_on_drop_waker = CountedWaker::new();
        let mut nested_on_drop = reentrant.cancelled();
        assert_eq!(
            poll_with(&mut nested_on_drop, &nested_on_drop_waker),
            Poll::Pending
        );
        let dropped_on_drop = Arc::new(AtomicBool::new(false));
        let outer_drop_waker = Waker::from(Arc::new(ReentrantDropWaker {
            nested: Mutex::new(Some(nested_on_drop)),
            dropped: Arc::clone(&dropped_on_drop),
            wakes: AtomicUsize::new(0),
        }));
        let mut outer_drop_wait = reentrant.cancelled();
        {
            let mut cx = Context::from_waker(&outer_drop_waker);
            assert_eq!(Pin::new(&mut outer_drop_wait).poll(&mut cx), Poll::Pending);
        }
        drop(outer_drop_waker);
        drop(outer_drop_wait);
        assert!(dropped_on_drop.load(Ordering::SeqCst));
        assert_eq!(Arc::strong_count(&nested_on_drop_waker), 1);

        let nested_on_replace_waker = CountedWaker::new();
        let mut nested_on_replace = reentrant.cancelled();
        assert_eq!(
            poll_with(&mut nested_on_replace, &nested_on_replace_waker),
            Poll::Pending
        );
        let dropped_on_replace = Arc::new(AtomicBool::new(false));
        let outer_replace_waker = Waker::from(Arc::new(ReentrantDropWaker {
            nested: Mutex::new(Some(nested_on_replace)),
            dropped: Arc::clone(&dropped_on_replace),
            wakes: AtomicUsize::new(0),
        }));
        let mut outer_replace_wait = reentrant.cancelled();
        {
            let mut cx = Context::from_waker(&outer_replace_waker);
            assert_eq!(
                Pin::new(&mut outer_replace_wait).poll(&mut cx),
                Poll::Pending
            );
        }
        drop(outer_replace_waker);
        let replacement = CountedWaker::new();
        assert_eq!(
            poll_with(&mut outer_replace_wait, &replacement),
            Poll::Pending
        );
        assert!(dropped_on_replace.load(Ordering::SeqCst));
        assert_eq!(Arc::strong_count(&nested_on_replace_waker), 1);
        drop(outer_replace_wait);
        assert_eq!(Arc::strong_count(&replacement), 1);
    }

    #[test]
    fn two_waits_sharing_a_waker_keep_waking_and_release_on_last_drop() {
        // Dropping the first of two waits sharing a waker must keep the second wait registered,
        // and dropping the last wait must release the waker reference.
        let signal = CancellationSignal::new();
        let shared = CountedWaker::new();
        let mut first = signal.cancelled();
        let mut second = signal.cancelled();

        assert_eq!(poll_with(&mut first, &shared), Poll::Pending);
        assert_eq!(poll_with(&mut second, &shared), Poll::Pending);

        drop(first);
        assert!(
            Arc::strong_count(&shared) > 1,
            "live second wait must still retain a waker registration"
        );

        drop(second);
        assert_eq!(
            Arc::strong_count(&shared),
            1,
            "last dropped wait must release the waker reference"
        );

        signal.cancel();
        assert_eq!(shared.wakes(), 0);

        // When one shared-waker wait is dropped and the other stays live, cancellation still
        // wakes the live waiter.
        let active = CancellationSignal::new();
        let shared_live = CountedWaker::new();
        let mut dropped_wait = active.cancelled();
        let mut live_wait = active.cancelled();

        assert_eq!(poll_with(&mut dropped_wait, &shared_live), Poll::Pending);
        assert_eq!(poll_with(&mut live_wait, &shared_live), Poll::Pending);
        drop(dropped_wait);
        assert!(Arc::strong_count(&shared_live) > 1);

        active.cancel();
        assert_eq!(shared_live.wakes(), 1);
        assert_eq!(Arc::strong_count(&shared_live), 1);
        assert_eq!(poll_with(&mut live_wait, &shared_live), Poll::Ready(()));
        drop(live_wait);
        assert_eq!(Arc::strong_count(&shared_live), 1);
    }

    #[test]
    fn concurrent_poll_drop_and_cancellation_release_all_waker_references() {
        // Phase 1: concurrent poll and drop across threads while the signal remains active must
        // release every waker reference without waiting for cancellation.
        let signal = CancellationSignal::new();
        let workers = 4;
        let barrier = Arc::new(Barrier::new(workers));
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let signal = signal.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                let mut wakers = Vec::with_capacity(32);
                barrier.wait();
                for _ in 0..32 {
                    let counted = CountedWaker::new();
                    let mut wait = signal.cancelled();
                    assert_eq!(poll_with(&mut wait, &counted), Poll::Pending);
                    drop(wait);
                    wakers.push(counted);
                }
                wakers
            }));
        }

        let mut all_wakers = Vec::new();
        for handle in handles {
            all_wakers.extend(handle.join().unwrap());
        }
        assert!(!signal.is_cancelled());
        for counted in &all_wakers {
            assert_eq!(
                Arc::strong_count(counted),
                1,
                "concurrently dropped waits must release their waker references before cancellation"
            );
        }

        // Phase 2: concurrent poll/drop racing against `cancel()` must wake live waiters and
        // leave no leaked waker references.
        for _ in 0..32 {
            let racing = CancellationSignal::new();
            let live_waker = CountedWaker::new();
            let mut live_wait = racing.cancelled();
            assert_eq!(poll_with(&mut live_wait, &live_waker), Poll::Pending);

            let race_barrier = Arc::new(Barrier::new(3));
            let poller_signal = racing.clone();
            let poller_barrier = Arc::clone(&race_barrier);
            let poller = thread::spawn(move || {
                let mut wakers = Vec::with_capacity(16);
                poller_barrier.wait();
                for _ in 0..16 {
                    let counted = CountedWaker::new();
                    let mut wait = poller_signal.cancelled();
                    let _ = poll_with(&mut wait, &counted);
                    drop(wait);
                    wakers.push(counted);
                }
                wakers
            });

            let canceller_signal = racing.clone();
            let canceller_barrier = Arc::clone(&race_barrier);
            let canceller = thread::spawn(move || {
                canceller_barrier.wait();
                canceller_signal.cancel();
            });

            let shared_waker = CountedWaker::new();
            let mut racing_wait = racing.cancelled();
            race_barrier.wait();
            let racing_poll = poll_with(&mut racing_wait, &shared_waker);

            canceller.join().unwrap();
            let polled_wakers = poller.join().unwrap();

            if racing_poll.is_pending() {
                assert_eq!(shared_waker.wakes(), 1);
            }
            assert_eq!(poll_with(&mut racing_wait, &shared_waker), Poll::Ready(()));
            drop(racing_wait);

            assert_eq!(live_waker.wakes(), 1);
            assert_eq!(poll_with(&mut live_wait, &live_waker), Poll::Ready(()));
            drop(live_wait);
            assert_eq!(Arc::strong_count(&live_waker), 1);
            assert_eq!(Arc::strong_count(&shared_waker), 1);
            for counted in &polled_wakers {
                assert_eq!(Arc::strong_count(counted), 1);
            }
        }
    }

    #[test]
    fn progress_keeps_the_latest_and_cuts_long_messages() {
        let progress = TaskProgress::default();
        assert_eq!(progress.take(), None);
        progress.report("one".into());
        progress.report("two".into());
        assert_eq!(progress.take().as_deref(), Some("two"));
        assert_eq!(progress.take(), None);
        progress.report("é".repeat(MAX_PROGRESS_MESSAGE_BYTES));
        let cut = progress.take().unwrap();
        assert!(cut.len() <= MAX_PROGRESS_MESSAGE_BYTES);
        assert!(cut.chars().all(|c| c == 'é'));
    }
}
