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
//! - Dropping the last [`PgRuntime`] inside an async Tokio runtime calls `shutdown_background()`
//!   so it never panics with "Cannot drop a runtime in a context where blocking is not allowed".

use std::fmt;
use std::future::Future;
use std::sync::mpsc;

use tokio::runtime::{Builder, Runtime};
use umbel_store::StoreError;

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
                // Dropping a Tokio `Runtime` synchronously inside another runtime panics;
                // `shutdown_background` detaches cleanly without blocking or panicking.
                rt.shutdown_background();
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
    /// - [`StoreError::Io`] if the OS cannot spawn the runtime threads.
    pub fn new() -> Result<Self, StoreError> {
        umbel_store::blocking::check()?;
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

    /// Spawn a background future onto this dedicated runtime without blocking the caller.
    ///
    /// Safe to invoke from plain OS threads, `in_blocking`, or `Drop` implementations.
    ///
    /// # Errors
    /// [`StoreError::Unavailable`] if the internal runtime has already been shut down.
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
