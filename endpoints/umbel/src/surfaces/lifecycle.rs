//! Shared work-lifetime, admission, cancellation, and shared-deployment lease guards used by
//! BOTH MCP stdio ([`super::mcp`]) and HTTP surfaces ([`super::http`], OAuth, Gateway, Person).
//!
//! Every admitted inline request (stdio `rmcp` handler or Axum HTTP request) and every spawned
//! MCP background task runner holds a [`DispatchGuard`] cloned into the task-local
//! [`afd::server::scope_lifecycle_guard`], which [`crate::store::store_blocking`] and
//! [`crate::plugins::compiled_gate::CompiledGate`] carry onto blocking worker threads.
//!
//! On shutdown or lease revocation:
//! 1. Admission closes immediately (`begin_shutdown`), refusing new dispatches / HTTP requests.
//! 2. Running MCP background tasks are cancelled (`McpServer::cancel_running_tasks`).
//! 3. Deregistration in PostgreSQL waits until every admitted request, detached connection
//!    handler, background task runner, and blocking store worker has dropped its [`DispatchGuard`].
//! 4. If the serving future itself is aborted while work is still running, `ServeScopeGuard::drop`
//!    closes admission and cancels running tasks while [`SharedLeaseHolder`] keeps the lease live
//!    until the final in-flight [`DispatchGuard`] drops.

use std::sync::Arc;

use afd::server::McpServer;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::Response;
use serde_json::json;

/// Persistent revocation watcher that outlives a serving future until `active` is both closed and
/// completely drained (`in_flight == 0`), ensuring lease loss fires `begin_shutdown()` and
/// `cancel_running_tasks()` even after normal shutdown entered the drain or the serving future
/// was aborted.
pub(crate) fn spawn_revocation_watcher(
    mut rx: tokio::sync::watch::Receiver<Option<String>>,
    active: Arc<ActiveDispatches>,
    mcp: Option<McpServer>,
) {
    tokio::spawn(async move {
        let drained = active.wait_closed_and_drained();
        tokio::pin!(drained);
        loop {
            if rx.borrow().is_some() {
                active.begin_shutdown();
                if let Some(mcp) = &mcp {
                    mcp.cancel_running_tasks();
                }
                break;
            }
            tokio::select! {
                biased;
                () = &mut drained => break,
                changed = rx.changed() => {
                    if changed.is_err() || rx.borrow().is_some() {
                        active.begin_shutdown();
                        if let Some(mcp) = &mcp {
                            mcp.cancel_running_tasks();
                        }
                        break;
                    }
                }
            }
        }
    });
}

/// Shared ownership wrapper for [`crate::backends::state::SharedInstanceLease`].
#[cfg(feature = "store-postgres")]
pub(crate) struct SharedLeaseHolder {
    lease: std::sync::Mutex<Option<crate::backends::state::SharedInstanceLease>>,
}

#[cfg(feature = "store-postgres")]
impl SharedLeaseHolder {
    pub(crate) fn new(lease: crate::backends::state::SharedInstanceLease) -> Arc<Self> {
        Arc::new(Self {
            lease: std::sync::Mutex::new(Some(lease)),
        })
    }

    pub(crate) async fn finish(&self) {
        let lease = self
            .lease
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(lease) = lease {
            lease.finish().await;
        }
    }
}

pub(crate) struct ServeScopeGuard {
    pub(crate) active: Arc<ActiveDispatches>,
    pub(crate) mcp: Option<McpServer>,
    /// Runs BEFORE `wait_all_done()` on both normal shutdown and abort (e.g., cancels startup probes).
    pub(crate) cancel: Option<Box<dyn FnOnce() + Send>>,
    /// Runs ONLY in `Drop` when the serving future was aborted without reaching [`Self::finish`]
    /// (non-blocking channel close so background writers finish and drop their lease hold).
    pub(crate) on_abort: Option<Box<dyn FnOnce() + Send>>,
    /// Runs in [`Self::finish`] AFTER `wait_all_done()` and BEFORE deregistering the serving lease
    /// (e.g., closes and joins the usage writer after every admitted handler has submitted).
    pub(crate) post_drain: Option<Box<dyn FnOnce() + Send>>,
    /// Shared single-mode cutover lock guard held until every admitted request, background task,
    /// blocking worker, and usage writer finishes (even if the serving future is aborted).
    pub(crate) single_guard: Option<Arc<umbel_store_embedded::state::SingleServeGuard>>,
    #[cfg(feature = "store-postgres")]
    pub(crate) lease_holder: Option<Arc<SharedLeaseHolder>>,
}

impl ServeScopeGuard {
    #[cfg(feature = "store-postgres")]
    pub(crate) fn new(
        active: Arc<ActiveDispatches>,
        mcp: Option<McpServer>,
        lease_holder: Option<Arc<SharedLeaseHolder>>,
    ) -> Self {
        Self {
            active,
            mcp,
            cancel: None,
            on_abort: None,
            post_drain: None,
            single_guard: None,
            lease_holder,
        }
    }

    #[cfg(not(feature = "store-postgres"))]
    pub(crate) fn new(active: Arc<ActiveDispatches>, mcp: Option<McpServer>) -> Self {
        Self {
            active,
            mcp,
            cancel: None,
            on_abort: None,
            post_drain: None,
            single_guard: None,
        }
    }

    pub(crate) async fn finish(mut self) {
        self.active.begin_shutdown();
        if let Some(mcp) = &self.mcp {
            mcp.cancel_running_tasks();
        }
        if let Some(cancel) = self.cancel.take() {
            cancel();
        }
        // Keep `on_abort` armed across `wait_all_done()` so if `finish()` itself is cancelled
        // mid-drain, `Drop` still fires `on_abort`; disarm it right after drain completes so
        // usage submission stays open until EVERY admitted handler and response-body observer
        // finishes before `post_drain` closes/joins the usage writer.
        self.active.wait_all_done().await;
        let _ = self.on_abort.take();
        if let Some(post_drain) = self.post_drain.take() {
            let _ = tokio::task::spawn_blocking(post_drain).await;
        }
        let _ = self.single_guard.take();
        #[cfg(feature = "store-postgres")]
        if let Some(holder) = self.lease_holder.take() {
            holder.finish().await;
        }
    }
}

impl Drop for ServeScopeGuard {
    fn drop(&mut self) {
        self.active.begin_shutdown();
        if let Some(mcp) = &self.mcp {
            mcp.cancel_running_tasks();
        }
        if let Some(cancel) = self.cancel.take() {
            cancel();
        }
        if let Some(on_abort) = self.on_abort.take() {
            on_abort();
        }
        let _ = self.single_guard.take();
        #[cfg(feature = "store-postgres")]
        let _ = self.lease_holder.take();
    }
}

struct DispatchState {
    in_flight: usize,
    closed: bool,
    single_guard: Option<Arc<umbel_store_embedded::state::SingleServeGuard>>,
    #[cfg(feature = "store-postgres")]
    lease: Option<Arc<SharedLeaseHolder>>,
}

pub(crate) struct ActiveDispatches {
    state: std::sync::Mutex<DispatchState>,
    drained: tokio::sync::Notify,
}

pub(crate) struct DispatchGuard {
    active: Arc<ActiveDispatches>,
    single_guard: Option<Arc<umbel_store_embedded::state::SingleServeGuard>>,
    #[cfg(feature = "store-postgres")]
    lease: Option<Arc<SharedLeaseHolder>>,
}

impl Drop for DispatchGuard {
    fn drop(&mut self) {
        // Drop our clones of the single-mode guard and shared lease holder outside any lock. On
        // normal teardown `ServeScopeGuard` still holds an `Arc`; on an aborted serving future,
        // the last `DispatchGuard` (or background usage writer) drops the final `Arc` and
        // releases the single-serve lock / deregisters the shared instance here.
        let _ = self.single_guard.take();
        #[cfg(feature = "store-postgres")]
        let _ = self.lease.take();
        let notify = {
            let mut guard = self
                .active
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.in_flight = guard.in_flight.saturating_sub(1);
            guard.in_flight == 0 && guard.closed
        };
        if notify {
            self.active.drained.notify_waiters();
        }
    }
}

impl ActiveDispatches {
    #[cfg(feature = "store-postgres")]
    pub(crate) fn new(lease: Option<Arc<SharedLeaseHolder>>) -> Arc<Self> {
        Arc::new(Self {
            state: std::sync::Mutex::new(DispatchState {
                in_flight: 0,
                closed: false,
                single_guard: None,
                lease,
            }),
            drained: tokio::sync::Notify::new(),
        })
    }

    #[cfg(not(feature = "store-postgres"))]
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            state: std::sync::Mutex::new(DispatchState {
                in_flight: 0,
                closed: false,
                single_guard: None,
            }),
            drained: tokio::sync::Notify::new(),
        })
    }

    /// Create an open admission tracker before a shared-deployment lease is acquired (used by
    /// HTTP surfaces whose routers are constructed before `HttpServer::serve` acquires the lease).
    pub(crate) fn new_unbound() -> Arc<Self> {
        #[cfg(feature = "store-postgres")]
        {
            Self::new(None)
        }
        #[cfg(not(feature = "store-postgres"))]
        {
            Self::new()
        }
    }

    /// Bind the single-mode serve lock guard before accepting requests so every admitted
    /// `DispatchGuard` retains an `Arc` clone until all in-flight work finishes (even if the
    /// serving future is aborted).
    pub(crate) fn bind_single_guard(
        &self,
        single_guard: Arc<umbel_store_embedded::state::SingleServeGuard>,
    ) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.closed {
            guard.single_guard = Some(single_guard);
        }
    }

    /// Bind the shared-deployment lease holder before accepting requests.
    #[cfg(feature = "store-postgres")]
    pub(crate) fn bind_lease(&self, holder: Arc<SharedLeaseHolder>) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !guard.closed {
            guard.lease = Some(holder);
        }
    }

    pub(crate) fn try_enter(self: &Arc<Self>) -> Option<DispatchGuard> {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.closed {
            return None;
        }
        guard.in_flight = guard.in_flight.saturating_add(1);
        let single_guard = guard.single_guard.clone();
        #[cfg(feature = "store-postgres")]
        let lease = guard.lease.clone();
        Some(DispatchGuard {
            active: Arc::clone(self),
            single_guard,
            #[cfg(feature = "store-postgres")]
            lease,
        })
    }

    pub(crate) fn begin_shutdown(&self) {
        let dropped_single_guard;
        #[cfg(feature = "store-postgres")]
        let dropped_lease;
        let notify = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.closed = true;
            dropped_single_guard = guard.single_guard.take();
            #[cfg(feature = "store-postgres")]
            {
                dropped_lease = guard.lease.take();
            }
            guard.in_flight == 0
        };
        drop(dropped_single_guard);
        #[cfg(feature = "store-postgres")]
        drop(dropped_lease);
        if notify {
            self.drained.notify_waiters();
        }
    }

    pub(crate) async fn wait_all_done(&self) {
        loop {
            let notified = self.drained.notified();
            {
                let guard = self
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if guard.in_flight == 0 {
                    return;
                }
            }
            notified.await;
        }
    }

    pub(crate) async fn wait_closed_and_drained(&self) {
        loop {
            let notified = self.drained.notified();
            {
                let guard = self
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if guard.closed && guard.in_flight == 0 {
                    return;
                }
            }
            notified.await;
        }
    }
}

/// Wire `active` as both the task and request lifecycle guard on `server` so:
/// 1. Every MCP background task runner reserves a [`DispatchGuard`] on admission and holds it
///    across execution, journal appends, `CompiledGate` workers, and `store_blocking` workers.
/// 2. Every MCP `ServerHandler` call crossing an internal `tokio::spawn` boundary (such as
///    `rmcp::StreamableHttpService` over HTTP) re-acquires and scopes a [`DispatchGuard`] into
///    `afd::server::current_lifecycle_guard` so `CompiledGate` and `store_blocking` workers
///    inherit the guard even after an inline HTTP response finishes early.
pub(crate) fn attach_task_guard(server: McpServer, active: &Arc<ActiveDispatches>) -> McpServer {
    let active_for_tasks = Arc::clone(active);
    let active_for_requests = Arc::clone(active);
    server
        .with_task_guard(move || {
            active_for_tasks
                .try_enter()
                .map(|guard| Box::new(guard) as Box<dyn std::any::Any + Send + Sync>)
        })
        .with_request_guard(move || {
            active_for_requests
                .try_enter()
                .map(|guard| Box::new(guard) as Box<dyn std::any::Any + Send + Sync>)
        })
}

/// Wraps a response [`Body`] so the admitted request's [`DispatchGuard`] remains held until the
/// entire response body stream completes or is dropped.
///
/// Field declaration order is load-bearing: Rust drops `inner` FIRST (running any streaming
/// observer drop hook such as `usage::observe::Counted::drop` while the usage channel is still
/// open) and drops `_guard` SECOND (decrementing `ActiveDispatches::in_flight` and allowing
/// `ServeScopeGuard::finish` to proceed to `post_drain`).
struct GuardedBody {
    inner: Body,
    _guard: Arc<DispatchGuard>,
}

impl http_body::Body for GuardedBody {
    type Data = axum::body::Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>> {
        std::pin::Pin::new(&mut self.inner).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.inner.size_hint()
    }
}

/// Outermost Axum middleware enforcing [`ActiveDispatches`] admission, scoping the
/// [`DispatchGuard`] into [`afd::server::scope_lifecycle_guard`] for handler execution, and
/// keeping the guard attached to the returned [`Response`] body until streaming completes or drops.
pub(crate) async fn http_admission_middleware(
    State(active): State<Arc<ActiveDispatches>>,
    request: Request,
    next: Next,
) -> Response {
    let Some(guard) = active.try_enter() else {
        let mut response = Response::new(Body::from(
            json!({
                "error": "SERVER_SHUTTING_DOWN",
                "suggestion": "This Umbel instance is shutting down or lost its shared deployment lease; retry against a healthy instance.",
            })
            .to_string(),
        ));
        *response.status_mut() = StatusCode::SERVICE_UNAVAILABLE;
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        return response;
    };
    let guard = Arc::new(guard);
    let response = afd::server::scope_lifecycle_guard(
        Some(Arc::clone(&guard) as Arc<dyn std::any::Any + Send + Sync>),
        next.run(request),
    )
    .await;
    response.map(|inner| {
        Body::new(GuardedBody {
            inner,
            _guard: guard,
        })
    })
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

    #[tokio::test]
    async fn serve_scope_guard_holds_post_drain_until_in_flight_work_finishes() {
        #[cfg(feature = "store-postgres")]
        let active = ActiveDispatches::new(None);
        #[cfg(not(feature = "store-postgres"))]
        let active = ActiveDispatches::new();
        let in_flight = active.try_enter().expect("admit in-flight request");

        let cancel_ran = Arc::new(AtomicBool::new(false));
        let post_drain_ran = Arc::new(AtomicBool::new(false));
        let abort_ran = Arc::new(AtomicBool::new(false));

        let c_flag = Arc::clone(&cancel_ran);
        let p_flag = Arc::clone(&post_drain_ran);
        let a_flag = Arc::clone(&abort_ran);

        #[cfg(feature = "store-postgres")]
        let mut scope = ServeScopeGuard::new(Arc::clone(&active), None, None);
        #[cfg(not(feature = "store-postgres"))]
        let mut scope = ServeScopeGuard::new(Arc::clone(&active), None);
        scope.cancel = Some(Box::new(move || c_flag.store(true, Ordering::SeqCst)));
        scope.post_drain = Some(Box::new(move || p_flag.store(true, Ordering::SeqCst)));
        scope.on_abort = Some(Box::new(move || a_flag.store(true, Ordering::SeqCst)));

        let finish_task = tokio::spawn(scope.finish());
        // Wait for `cancel` to run while `in_flight` is still held.
        for _ in 0..50 {
            if cancel_ran.load(Ordering::SeqCst) {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(
            cancel_ran.load(Ordering::SeqCst),
            "cancel callback must run before waiting for in-flight work"
        );
        assert!(
            !post_drain_ran.load(Ordering::SeqCst),
            "post_drain MUST NOT run while an admitted handler still holds its DispatchGuard"
        );
        assert!(
            active.try_enter().is_none(),
            "admission must be closed during drain"
        );

        // Once the in-flight handler completes and drops its guard, `post_drain` runs and `finish`
        // completes without invoking `on_abort`.
        drop(in_flight);
        finish_task.await.expect("finish task joined");
        assert!(
            post_drain_ran.load(Ordering::SeqCst),
            "post_drain must run after wait_all_done completes"
        );
        assert!(
            !abort_ran.load(Ordering::SeqCst),
            "on_abort must NOT run on normal finish()"
        );
    }

    #[test]
    fn serve_scope_guard_drop_without_finish_runs_cancel_and_on_abort() {
        #[cfg(feature = "store-postgres")]
        let active = ActiveDispatches::new(None);
        #[cfg(not(feature = "store-postgres"))]
        let active = ActiveDispatches::new();
        let cancel_ran = Arc::new(AtomicBool::new(false));
        let post_drain_ran = Arc::new(AtomicBool::new(false));
        let abort_ran = Arc::new(AtomicBool::new(false));

        let c_flag = Arc::clone(&cancel_ran);
        let p_flag = Arc::clone(&post_drain_ran);
        let a_flag = Arc::clone(&abort_ran);

        #[cfg(feature = "store-postgres")]
        let mut scope = ServeScopeGuard::new(Arc::clone(&active), None, None);
        #[cfg(not(feature = "store-postgres"))]
        let mut scope = ServeScopeGuard::new(Arc::clone(&active), None);
        scope.cancel = Some(Box::new(move || c_flag.store(true, Ordering::SeqCst)));
        scope.post_drain = Some(Box::new(move || p_flag.store(true, Ordering::SeqCst)));
        scope.on_abort = Some(Box::new(move || a_flag.store(true, Ordering::SeqCst)));

        drop(scope);
        assert!(cancel_ran.load(Ordering::SeqCst));
        assert!(abort_ran.load(Ordering::SeqCst));
        assert!(!post_drain_ran.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn guarded_body_drops_inner_observer_before_releasing_dispatch_guard() {
        struct DropOrderBody {
            order: Arc<std::sync::Mutex<Vec<&'static str>>>,
        }
        impl Drop for DropOrderBody {
            fn drop(&mut self) {
                self.order.lock().unwrap().push("inner_body_drop");
            }
        }
        impl http_body::Body for DropOrderBody {
            type Data = axum::body::Bytes;
            type Error = axum::Error;
            fn poll_frame(
                self: std::pin::Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<Option<Result<http_body::Frame<Self::Data>, Self::Error>>>
            {
                std::task::Poll::Ready(None)
            }
        }

        #[cfg(feature = "store-postgres")]
        let active = ActiveDispatches::new(None);
        #[cfg(not(feature = "store-postgres"))]
        let active = ActiveDispatches::new();
        let guard = Arc::new(active.try_enter().expect("admit streaming response"));
        let order = Arc::new(std::sync::Mutex::new(Vec::new()));

        let guarded = Body::new(GuardedBody {
            inner: Body::new(DropOrderBody {
                order: Arc::clone(&order),
            }),
            _guard: guard,
        });

        #[cfg(feature = "store-postgres")]
        let mut scope = ServeScopeGuard::new(Arc::clone(&active), None, None);
        #[cfg(not(feature = "store-postgres"))]
        let mut scope = ServeScopeGuard::new(Arc::clone(&active), None);
        let order_post = Arc::clone(&order);
        scope.post_drain = Some(Box::new(move || {
            order_post.lock().unwrap().push("post_drain_close_writer");
        }));

        let finish_task = tokio::spawn(scope.finish());
        tokio::task::yield_now().await;
        assert!(
            order.lock().unwrap().is_empty(),
            "post_drain must wait while GuardedBody is still alive"
        );
        drop(guarded);
        finish_task.await.expect("finish task joined");
        assert_eq!(
            *order.lock().unwrap(),
            vec!["inner_body_drop", "post_drain_close_writer"],
            "streaming body observer MUST finish/submit before post_drain closes the usage writer"
        );
    }
}
