//! The blocking-call guard (phase 6 specification, section 3.1; D133).
//!
//! Store traits are synchronous and must never block an async runtime worker thread: doing so
//! would stall every request sharing that worker. `tokio::runtime::Handle::try_current()` alone
//! cannot distinguish a worker thread from a `spawn_blocking` thread, where blocking is intended.
//!
//! The host wraps every blocking store call inside `spawn_blocking` with [`in_blocking`] (or
//! holds a [`BlockingGuard`] from [`enter`]). Every backend calls [`check`] at its entry points:
//! a call proceeds on a plain thread (CLI, conformance child, test) or when the guard is set,
//! and otherwise fails closed with `StoreError::Invalid("store called from an async task")`.

use std::cell::Cell;
use std::marker::PhantomData;

use crate::error::Result;
#[cfg(not(target_arch = "wasm32"))]
use crate::error::StoreError;

/// The exact error message returned when a store is called directly from an async worker thread.
pub const ASYNC_CALL_ERROR: &str = "store called from an async task";

thread_local! {
    static BLOCKING_DEPTH: Cell<usize> = const { Cell::new(0) };
}

/// RAII guard marking the current thread as inside a sanctioned blocking store call.
///
/// `!Send` so it cannot accidentally cross to another thread or task.
pub struct BlockingGuard {
    _not_send: PhantomData<*const ()>,
}

impl Drop for BlockingGuard {
    fn drop(&mut self) {
        BLOCKING_DEPTH.with(|depth| {
            let current = depth.get();
            depth.set(current.saturating_sub(1));
        });
    }
}

/// Mark the current thread as inside a blocking store call until the returned guard drops.
#[must_use]
pub fn enter() -> BlockingGuard {
    BLOCKING_DEPTH.with(|depth| depth.set(depth.get().saturating_add(1)));
    BlockingGuard {
        _not_send: PhantomData,
    }
}

/// Run `f` with the blocking guard active on the current thread.
pub fn in_blocking<T>(f: impl FnOnce() -> T) -> T {
    let _guard = enter();
    f()
}

/// Whether the current thread currently holds a [`BlockingGuard`].
#[must_use]
pub fn is_in_blocking() -> bool {
    BLOCKING_DEPTH.with(|depth| depth.get() > 0)
}

/// Verify that calling a synchronous store method on the current thread will not stall an async
/// runtime worker.
///
/// Succeeds when [`is_in_blocking`] is true or when no Tokio runtime is active on this thread
/// (a plain OS thread). Fails with [`StoreError::Invalid`] (`"store called from an async task"`)
/// when called on an async runtime thread without a [`BlockingGuard`].
///
/// # Errors
/// [`StoreError::Invalid`] when called on a Tokio runtime thread outside [`in_blocking`].
pub fn check() -> Result<()> {
    if is_in_blocking() {
        return Ok(());
    }
    #[cfg(not(target_arch = "wasm32"))]
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(StoreError::Invalid(ASYNC_CALL_ERROR.to_owned()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_thread_passes_and_nested_guards_balance() {
        assert!(!is_in_blocking());
        assert!(check().is_ok());
        {
            let _outer = enter();
            assert!(is_in_blocking());
            {
                let _inner = enter();
                assert!(is_in_blocking());
            }
            assert!(is_in_blocking());
        }
        assert!(!is_in_blocking());
        let value = in_blocking(|| {
            assert!(is_in_blocking());
            42
        });
        assert_eq!(value, 42);
        assert!(!is_in_blocking());
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn refuses_async_task_and_admits_guarded_blocking_thread() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("current-thread runtime");
        let direct = rt.block_on(async { check() });
        assert_eq!(
            direct,
            Err(StoreError::Invalid(ASYNC_CALL_ERROR.to_owned()))
        );

        let unguarded_blocking = rt
            .block_on(async { tokio::task::spawn_blocking(check).await })
            .expect("join");
        assert_eq!(
            unguarded_blocking,
            Err(StoreError::Invalid(ASYNC_CALL_ERROR.to_owned()))
        );

        let guarded_blocking = rt
            .block_on(async { tokio::task::spawn_blocking(|| in_blocking(check)).await })
            .expect("join");
        assert_eq!(guarded_blocking, Ok(()));
    }
}
