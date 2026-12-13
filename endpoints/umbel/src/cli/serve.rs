//! `umbel serve`: MCP over stdio or Streamable HTTP until the client leaves or a signal arrives.
//!
//! stdout belongs to JSON-RPC on stdio, so every message here goes to stderr; the one exception
//! is `--print-token`, which prints the bearer token alone on stdout in HTTP mode, where stdout
//! is otherwise unused.

use crate::host::{Host, HostError};
use crate::workspace::codes;
use std::fmt::Display;
use std::io::Write;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::net::TcpListener;

/// How long requests in flight get after SIGINT or SIGTERM before the process exits anyway.
const GRACE: Duration = Duration::from_secs(10);

/// Which transport `umbel serve` runs.
pub(super) enum Mode {
    Stdio,
    Http { print_token: bool },
}

/// What `umbel serve` was asked for: the transport, and the metrics listener's loopback address
/// (`--metrics-bind` or `UMBEL_METRICS_BIND`, D217), none by default.
pub(super) struct Options {
    pub(super) mode: Mode,
    pub(super) metrics: Option<SocketAddr>,
}

/// Whether the arguments name the `serve` verb, loosely: a startup failure of `serve` is written
/// to stderr, never stdout, even when the arguments do not parse.
pub(super) fn names_serve(args: &[std::ffi::OsString]) -> bool {
    args.iter().skip(1).any(|arg| arg == "serve")
}

/// A startup failure of `serve`: one failure `CommandResult` as JSON on one line of stderr,
/// nothing on stdout, exit code 1.
pub(super) fn fail_on_stderr(result: &afd::CommandResult<serde_json::Value>) -> i32 {
    let line = serde_json::to_string(result).unwrap_or_else(|_| "null".to_owned());
    let _ = writeln!(std::io::stderr(), "{line}");
    1
}

/// The metrics listener's address (D217): `--metrics-bind`, else `UMBEL_METRICS_BIND` (an empty
/// one is unset), else none, since metrics are off by default. Loopback only.
pub(super) fn metrics_bind(
    flag: Option<String>,
    environment: &super::Environment,
) -> Result<Option<SocketAddr>, String> {
    let chosen = flag.map(|value| (value, "--metrics-bind")).or_else(|| {
        environment
            .vars
            .get("UMBEL_METRICS_BIND")
            .filter(|value| !value.is_empty())
            .map(|value| (value.clone(), "UMBEL_METRICS_BIND"))
    });
    chosen
        .map(|(value, source)| crate::metrics::parse_bind(&value, source))
        .transpose()
}

/// Serve until the client disconnects (stdio) or a signal arrives; `Ok` is exit code 0.
///
/// # Errors
/// A startup failure: the token cannot be created, an address is in use, stdio cannot open.
pub(super) async fn serve(
    host: &Host,
    options: Options,
    out: &mut dyn Write,
) -> Result<(), HostError> {
    let signals = Signals::install();
    // Phase 6: verify configured PostgreSQL backends (reachability, server major/EOL, pooling
    // proxy, schema version, runtime-role keyring separation, and Space/Full certification)
    // before binding any listener or serving stdio.
    host.check_backends_at_start()?;
    // The full catch-up of the event streams (a stream damaged by hand is repaired too), under
    // the workspace lock, before a client can ask for events. It runs before the runtime is busy
    // with any request, so blocking here is brief.
    host.repair_events()?;
    let result = match options.mode {
        Mode::Stdio => Box::pin(serve_stdio(host, options.metrics, signals)).await,
        Mode::Http { print_token } => {
            Box::pin(serve_http(host, print_token, options.metrics, signals, out)).await
        }
    };
    let _ = host.deregister_shared_instance();
    result
}

/// Bind the metrics listener (D217) when one is asked for: after the transport's own checks and
/// binds, so a refusal stays the one failure line on stderr.
async fn bind_metrics(bind: Option<SocketAddr>) -> Result<Option<TcpListener>, HostError> {
    let Some(bind) = bind else {
        return Ok(None);
    };
    let listener = TcpListener::bind(bind).await.map_err(|error| {
        HostError::new(
            codes::SERVER_START_FAILED,
            format!("Binding the metrics listener {bind} failed: {error}"),
            "Choose another address with --metrics-bind or UMBEL_METRICS_BIND (port 0 picks a free one; each process needs its own), or leave both out to serve without metrics.".to_owned(),
        )
    })?;
    let address = listener
        .local_addr()
        .map_err(|error| start_failed("Reading the bound address", error))?;
    eprintln!("umbel metrics on http://{address}/metrics");
    Ok(Some(listener))
}

#[cfg(feature = "store-postgres")]
async fn finish_scheduler_by(
    handle: Option<crate::RotationSchedulerHandle>,
    deadline: tokio::time::Instant,
) -> Result<(), HostError> {
    let Some(handle) = handle else {
        return Ok(());
    };
    match Box::pin(tokio::time::timeout_at(deadline, handle.stop_and_wait())).await {
        Ok(Ok(_stats)) => Ok(()),
        Ok(Err(join_err)) => {
            tracing::warn!(
                target: "umbel::serve",
                error = %join_err,
                "rotation scheduler task ended abnormally during shutdown"
            );
            Err(HostError::new(
                codes::SERVER_START_FAILED,
                format!("Rotation scheduler task ended abnormally during shutdown: {join_err}"),
                "Inspect server logs and run `umbel call workspace-doctor`; any interrupted rotation resumes automatically on the next start."
                    .to_owned(),
            ))
        }
        Err(_) => {
            tracing::warn!(
                target: "umbel::serve",
                "rotation scheduler did not finish within the {}s shutdown grace period",
                GRACE.as_secs()
            );
            Err(HostError::new(
                codes::SERVER_START_FAILED,
                format!(
                    "Rotation scheduler did not stop cleanly within the {}s shutdown grace period.",
                    GRACE.as_secs()
                ),
                "Inspect PostgreSQL lock and keyring health with `umbel call workspace-doctor`; any interrupted rotation resumes automatically on the next start."
                    .to_owned(),
            ))
        }
    }
}

async fn serve_stdio(
    host: &Host,
    metrics: Option<SocketAddr>,
    signals: Signals,
) -> Result<(), HostError> {
    let metrics = bind_metrics(metrics).await?;
    // Acquire the shared-deployment serving lease BEFORE spawning the rotation scheduler so an
    // incompatible peer fails admission before any tick can run, and keep the lease owner alive
    // until both stdio and the scheduler finish draining.
    #[cfg(feature = "store-postgres")]
    let shared_lease = host.acquire_shared_lease().await?;
    #[cfg(feature = "store-postgres")]
    let (_serve_lease, revoked_rx) = match shared_lease {
        Some((lease, rx)) => (Some(lease), Some(rx)),
        None => (None, None),
    };
    #[cfg(not(feature = "store-postgres"))]
    let revoked_rx: Option<tokio::sync::watch::Receiver<Option<String>>> = None;

    let (stop, stopped) = tokio::sync::watch::channel(false);
    let until = |mut stopped: tokio::sync::watch::Receiver<bool>| async move {
        let _ = stopped.wait_for(|stop| *stop).await;
    };
    #[cfg(feature = "store-postgres")]
    let scheduler = host.start_rotation_scheduler_prechecked(
        Some(stopped.clone()),
        crate::RotationSchedulerConfig::default(),
    );
    let metrics_srv = metrics.map(|listener| {
        let registry = host.metrics();
        let stop_rx = until(stopped.clone());
        async move {
            crate::metrics::serve(listener, registry, stop_rx)
                .await
                .map_err(|error| start_failed("The metrics listener", error))
        }
    });
    let stdio = host.serve_stdio_after_preflight(until(stopped.clone()));
    #[cfg(feature = "store-postgres")]
    let sched_drain = move |deadline| Box::pin(finish_scheduler_by(scheduler, deadline));
    #[cfg(not(feature = "store-postgres"))]
    let sched_drain = |_deadline| Box::pin(async { Ok(()) });
    Box::pin(drive_http_listeners(
        stdio,
        None::<std::future::Pending<Result<(), HostError>>>,
        metrics_srv,
        sched_drain,
        signals.wait(),
        stop,
        revoked_rx,
        GRACE,
    ))
    .await
}

async fn serve_http(
    host: &Host,
    print_token: bool,
    metrics: Option<SocketAddr>,
    signals: Signals,
    out: &mut dyn Write,
) -> Result<(), HostError> {
    let workspace = host.workspace();
    if print_token && workspace.config().auth.mode.is_hosted() {
        return Err(HostError::new(
            codes::SERVER_START_FAILED,
            format!(
                "--print-token prints the loopback token of auth.mode = \"none\", which grants nothing in auth.mode = \"{}\"",
                workspace.config().auth.mode.as_str()
            ),
            "Leave out --print-token: a hosted mode's callers get access tokens from an authorization server its protected-resource metadata names.".to_owned(),
        ));
    }
    // Everything that can refuse (the mode, the TLS files, the token, the shared stores) refuses
    // before the address is bound.
    let server = host.http_server()?;
    // The person page's own listener in mode `gateway` (phase 5 step 5b), built before anything
    // binds too.
    let person = host.person_server()?;
    let bind = workspace.config().http.bind;
    let listener = TcpListener::bind(bind)
        .await
        .map_err(|error| start_failed(&format!("Binding {bind}"), error))?;
    let address = listener
        .local_addr()
        .map_err(|error| start_failed("Reading the bound address", error))?;
    let person = match (person, &workspace.config().http.person) {
        (Some(server), Some(config)) => {
            let listener = TcpListener::bind(config.bind)
                .await
                .map_err(|error| start_failed(&format!("Binding {}", config.bind), error))?;
            let address = listener
                .local_addr()
                .map_err(|error| start_failed("Reading the bound address", error))?;
            Some((server, listener, address, config.public_url.clone()))
        }
        _ => None,
    };
    let metrics = bind_metrics(metrics).await?;
    // Acquire the shared-deployment serving lease BEFORE announcing ready or starting the
    // rotation scheduler so an incompatible peer fails admission before any tick can run, and
    // hold the lease owner across full listener + scheduler drain.
    #[cfg(feature = "store-postgres")]
    let shared_lease = host.acquire_shared_lease().await?;
    #[cfg(feature = "store-postgres")]
    let (_serve_lease, revoked_rx) = match shared_lease {
        Some((lease, rx)) => (Some(lease), Some(rx)),
        None => (None, None),
    };
    #[cfg(not(feature = "store-postgres"))]
    let revoked_rx: Option<tokio::sync::watch::Receiver<Option<String>>> = None;

    // Signal handlers are installed above, before this line: a client that waits for it can
    // stop the server straight away.
    let scheme = if server.is_tls() { "https" } else { "http" };
    if workspace.config().auth.mode.is_hosted() {
        eprintln!(
            "umbel listening on {scheme}://{address}{} (auth.mode = \"{}\", public URL {})",
            workspace.config().http.path,
            workspace.config().auth.mode.as_str(),
            workspace
                .config()
                .http
                .public_url
                .as_deref()
                .unwrap_or_default()
        );
    } else {
        let token_file = workspace.layout().http_token();
        eprintln!(
            "umbel listening on {scheme}://{address}{} (token in {})",
            workspace.config().http.path,
            token_file.display()
        );
    }
    if let Some((_, _, address, public_url)) = &person {
        eprintln!(
            "umbel person page listening on https://{address} (public origin {public_url}; browsers reach it directly, never through the gateway)"
        );
    }
    if print_token {
        let token = workspace.http_token()?;
        let _ = writeln!(out, "{token}");
        let _ = out.flush();
    }

    let (stop, stopped) = tokio::sync::watch::channel(false);
    let until = |mut stopped: tokio::sync::watch::Receiver<bool>| async move {
        let _ = stopped.wait_for(|stop| *stop).await;
    };
    #[cfg(feature = "store-postgres")]
    let scheduler = host.start_rotation_scheduler_prechecked(
        Some(stopped.clone()),
        crate::RotationSchedulerConfig::default(),
    );
    let serving = server.serve(listener, until(stopped.clone()));
    let page =
        person.map(|(server, listener, _, _)| server.serve(listener, until(stopped.clone())));
    let metrics_srv = metrics.map(|listener| {
        let registry = host.metrics();
        let stop_rx = until(stopped.clone());
        async move {
            crate::metrics::serve(listener, registry, stop_rx)
                .await
                .map_err(|error| start_failed("The metrics listener", error))
        }
    });
    #[cfg(feature = "store-postgres")]
    let sched_drain = move |deadline| Box::pin(finish_scheduler_by(scheduler, deadline));
    #[cfg(not(feature = "store-postgres"))]
    let sched_drain = |_deadline| Box::pin(async { Ok(()) });
    Box::pin(drive_http_listeners(
        async move {
            serving
                .await
                .map_err(|error| start_failed("The HTTP server", error))
        },
        page.map(|fut| async move {
            fut.await
                .map_err(|error| start_failed("The person page's server", error))
        }),
        metrics_srv,
        sched_drain,
        signals.wait(),
        stop,
        revoked_rx,
        GRACE,
    ))
    .await
}

/// Coordinate the main server (HTTP or stdio), optional person-page server, optional metrics
/// listener, background rotation scheduler, and shutdown signal:
/// - When any listener exits (with error or cleanly) or the signal fires, broadcast `stop = true`.
/// - Drain all remaining active listeners and the background rotation scheduler concurrently under
///   ONE shared `grace` deadline so an idle sibling listener can never cut short the main server's
///   in-flight drain, usage flush, scheduler lease release, and shared-deployment deregistration.
/// - Always preserve any captured listener, lease-revocation, primary-drain-timeout, or scheduler
///   error so a lease loss or stalled primary drain never turns into exit code 0.
#[allow(clippy::too_many_arguments)]
async fn drive_http_listeners<S, P, M, SchedFn, SchedFut, Sig>(
    serving: S,
    page: Option<P>,
    metrics: Option<M>,
    scheduler_drain: SchedFn,
    signal: Sig,
    stop: tokio::sync::watch::Sender<bool>,
    revoked_rx: Option<tokio::sync::watch::Receiver<Option<String>>>,
    grace: Duration,
) -> Result<(), HostError>
where
    S: std::future::Future<Output = Result<(), HostError>>,
    P: std::future::Future<Output = Result<(), HostError>>,
    M: std::future::Future<Output = Result<(), HostError>>,
    SchedFn: FnOnce(tokio::time::Instant) -> SchedFut,
    SchedFut: std::future::Future<Output = Result<(), HostError>>,
    Sig: std::future::Future<Output = ()>,
{
    let mut serving = Box::pin(serving);
    let mut page = page.map(Box::pin);
    let mut metrics = metrics.map(Box::pin);

    let mut serving_done: Option<Result<(), HostError>> = None;
    let mut page_done: Option<Result<(), HostError>> =
        if page.is_none() { Some(Ok(())) } else { None };
    let mut metrics_done: Option<Result<(), HostError>> = if metrics.is_none() {
        Some(Ok(()))
    } else {
        None
    };
    let mut rev_watch = revoked_rx.clone();
    let mut revoked_reason: Option<String> = None;

    tokio::select! {
        result = &mut serving => {
            serving_done = Some(result);
        }
        result = async {
            match page.as_mut() {
                Some(fut) => fut.await,
                None => std::future::pending().await,
            }
        } => {
            page_done = Some(result);
        }
        result = async {
            match metrics.as_mut() {
                Some(fut) => fut.await,
                None => std::future::pending().await,
            }
        } => {
            metrics_done = Some(result);
        }
        reason = async {
            match rev_watch.as_mut() {
                Some(rx) => {
                    let _ = rx.wait_for(|r| r.is_some()).await;
                    match rx.borrow().clone() {
                        Some(reason) => reason,
                        None => std::future::pending().await,
                    }
                }
                None => std::future::pending().await,
            }
        } => {
            revoked_reason = Some(reason);
        }
        () = signal => {}
    }
    let _ = stop.send(true);
    let deadline = tokio::time::Instant::now() + grace;

    let serving_slot = std::sync::Mutex::new(serving_done);
    let page_slot = std::sync::Mutex::new(page_done);
    let metrics_slot = std::sync::Mutex::new(metrics_done);

    let s_fut = async {
        if serving_slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_none()
        {
            let r = match tokio::time::timeout_at(deadline, serving).await {
                Ok(r) => r,
                Err(_) => {
                    if let Some(reason) = revoked_reason
                        .clone()
                        .or_else(|| revoked_rx.as_ref().and_then(|rx| rx.borrow().clone()))
                    {
                        Err(HostError::new(
                            codes::SERVER_START_FAILED,
                            format!("Shared deployment lease failed: {reason}"),
                            "Check PostgreSQL connectivity and peer deployment configuration, then restart."
                                .to_owned(),
                        ))
                    } else {
                        Err(HostError::new(
                            codes::SERVER_START_FAILED,
                            format!(
                                "Primary server did not finish draining within the {}s shutdown grace period.",
                                grace.as_secs()
                            ),
                            "Inspect server logs and run `umbel call workspace-doctor`.".to_owned(),
                        ))
                    }
                }
            };
            *serving_slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(r);
        }
    };
    let p_fut = async {
        if page_slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_none()
            && let Some(fut) = page
            && let Ok(r) = tokio::time::timeout_at(deadline, fut).await
        {
            *page_slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(r);
        }
    };
    let m_fut = async {
        if metrics_slot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_none()
            && let Some(fut) = metrics
            && let Ok(r) = tokio::time::timeout_at(deadline, fut).await
        {
            *metrics_slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(r);
        }
    };
    let (_, _, _, sched_res) = tokio::join!(s_fut, p_fut, m_fut, scheduler_drain(deadline));

    let s_res = serving_slot
        .into_inner()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .unwrap_or(Ok(()));
    let p_res = page_slot
        .into_inner()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .unwrap_or(Ok(()));
    let m_res = metrics_slot
        .into_inner()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .unwrap_or(Ok(()));
    let final_res = s_res.and(p_res).and(m_res).and(sched_res);
    if final_res.is_ok()
        && let Some(reason) =
            revoked_reason.or_else(|| revoked_rx.as_ref().and_then(|rx| rx.borrow().clone()))
    {
        return Err(HostError::new(
            codes::SERVER_START_FAILED,
            format!("Shared deployment lease failed: {reason}"),
            "Check PostgreSQL connectivity and peer deployment configuration, then restart."
                .to_owned(),
        ));
    }
    final_res
}

fn start_failed(what: &str, error: impl Display) -> HostError {
    HostError::new(
        codes::SERVER_START_FAILED,
        format!("{what} failed: {error}"),
        "Choose another address with --bind (port 0 picks a free one), or stop the process using this one; run umbel workspace doctor to check the workspace."
            .to_owned(),
    )
}

/// OS stop signals (`SIGINT` and `SIGTERM` on Unix; `Ctrl+C` and `Ctrl+Break` on Windows),
/// registered when installed so that none is missed after that point.
struct Signals {
    #[cfg(unix)]
    interrupt: Option<tokio::signal::unix::Signal>,
    #[cfg(unix)]
    terminate: Option<tokio::signal::unix::Signal>,
    #[cfg(windows)]
    ctrl_c: Option<tokio::signal::windows::CtrlC>,
    #[cfg(windows)]
    ctrl_break: Option<tokio::signal::windows::CtrlBreak>,
}

impl Signals {
    #[cfg(unix)]
    fn install() -> Self {
        use tokio::signal::unix::{SignalKind, signal};
        Self {
            interrupt: signal(SignalKind::interrupt()).ok(),
            terminate: signal(SignalKind::terminate()).ok(),
        }
    }

    #[cfg(windows)]
    fn install() -> Self {
        let signals = Self {
            ctrl_c: tokio::signal::windows::ctrl_c().ok(),
            ctrl_break: tokio::signal::windows::ctrl_break().ok(),
        };
        // Clear any inherited `SetConsoleCtrlHandler(NULL, TRUE)` attribute (for example from a
        // parent spawned with `CREATE_NEW_PROCESS_GROUP`) so `CTRL_C_EVENT` reaches Tokio's
        // handler. Done after registering the handler, and only when it registered, so there is
        // never an unguarded window.
        if signals.ctrl_c.is_some() {
            let _ = umbel_windows::console::enable_ctrl_c();
        }
        signals
    }

    #[cfg(not(any(unix, windows)))]
    fn install() -> Self {
        Self {}
    }

    #[cfg(unix)]
    async fn wait(mut self) {
        async fn next(signal: &mut Option<tokio::signal::unix::Signal>) {
            match signal {
                Some(signal) => {
                    signal.recv().await;
                }
                None => std::future::pending().await,
            }
        }
        tokio::select! {
            () = next(&mut self.interrupt) => {}
            () = next(&mut self.terminate) => {}
        }
    }

    #[cfg(windows)]
    async fn wait(mut self) {
        async fn next_c(signal: &mut Option<tokio::signal::windows::CtrlC>) {
            match signal {
                Some(signal) => {
                    signal.recv().await;
                }
                None => std::future::pending().await,
            }
        }
        async fn next_break(signal: &mut Option<tokio::signal::windows::CtrlBreak>) {
            match signal {
                Some(signal) => {
                    signal.recv().await;
                }
                None => std::future::pending().await,
            }
        }
        tokio::select! {
            () = next_c(&mut self.ctrl_c) => {}
            () = next_break(&mut self.ctrl_break) => {}
        }
    }

    #[cfg(not(any(unix, windows)))]
    async fn wait(self) {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn future_size_of<A, F: std::future::Future>(_: fn(A) -> F) -> usize {
        std::mem::size_of::<F>()
    }

    #[test]
    fn serve_futures_stay_small_enough_for_windows_main_stack() {
        let serve_size = future_size_of(|(host, options, out): (&Host, Options, &mut Vec<u8>)| {
            serve(host, options, out)
        });
        let stdio_size =
            future_size_of(|(host, signals): (&Host, Signals)| serve_stdio(host, None, signals));
        let http_size = future_size_of(
            |(host, print_token, signals, out): (&Host, bool, Signals, &mut Vec<u8>)| {
                serve_http(host, print_token, None, signals, out)
            },
        );
        for (name, size) in [
            ("serve::serve", serve_size),
            ("serve::serve_stdio", stdio_size),
            ("serve::serve_http", http_size),
        ] {
            assert!(
                size <= 16 * 1024,
                "{name} future is {size} bytes; keep inner serve futures boxed so Windows debug builds do not overflow the 1 MiB main thread stack"
            );
        }
    }

    #[tokio::test]
    async fn drive_http_listeners_exits_promptly_on_signal_and_drains_main_past_idle_sibling() {
        let (stop, mut stopped) = tokio::sync::watch::channel(false);
        let mut stopped_page = stopped.clone();
        let main_drained = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let md = std::sync::Arc::clone(&main_drained);

        let started = tokio::time::Instant::now();
        let res = drive_http_listeners(
            async move {
                let _ = stopped.wait_for(|v| *v).await;
                tokio::time::sleep(Duration::from_millis(40)).await;
                md.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            },
            Some(async move {
                // Idle person listener exits immediately on stop; MUST NOT cancel main drain!
                let _ = stopped_page.wait_for(|v| *v).await;
                Ok(())
            }),
            None::<std::future::Pending<Result<(), HostError>>>,
            |_| async { Ok(()) },
            async { tokio::time::sleep(Duration::from_millis(10)).await },
            stop,
            None,
            Duration::from_secs(10),
        )
        .await;
        assert!(res.is_ok(), "clean shutdown must succeed: {res:?}");
        assert!(
            main_drained.load(std::sync::atomic::Ordering::SeqCst),
            "main HTTP server must complete drain even when idle person listener stops first"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "clean shutdown must exit promptly without waiting for GRACE ({:?})",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn drive_http_listeners_preserves_http_error_even_if_sibling_hits_grace_timeout() {
        let (stop, _stopped) = tokio::sync::watch::channel(false);
        let res = drive_http_listeners(
            async { Err(start_failed("The HTTP server", "shared lease lost")) },
            Some(async {
                // Sibling hangs past grace timeout.
                std::future::pending::<Result<(), HostError>>().await
            }),
            None::<std::future::Pending<Result<(), HostError>>>,
            |_| async { Ok(()) },
            std::future::pending::<()>(),
            stop,
            None,
            Duration::from_millis(30),
        )
        .await;
        let err = res.expect_err("main HTTP lease-loss error MUST be preserved across grace");
        assert!(
            err.message().contains("shared lease lost"),
            "unexpected error: {err:?}"
        );
    }

    #[tokio::test]
    async fn drive_http_listeners_reports_error_and_lease_reason_when_primary_drain_times_out() {
        // 1. Lease revocation ALONE (with no OS signal) must start the outer grace timer and
        //    report the lease failure even if the primary transport stalls while draining.
        let (stop, _stopped) = tokio::sync::watch::channel(false);
        let (rev_tx, rev_rx) = tokio::sync::watch::channel::<Option<String>>(None);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            let _ = rev_tx.send(Some("heartbeat rejected by peer".to_owned()));
        });
        let res = tokio::time::timeout(
            Duration::from_secs(2),
            drive_http_listeners(
                std::future::pending::<Result<(), HostError>>(),
                None::<std::future::Pending<Result<(), HostError>>>,
                None::<std::future::Pending<Result<(), HostError>>>,
                |_| async { Ok(()) },
                std::future::pending::<()>(),
                stop,
                Some(rev_rx),
                Duration::from_millis(25),
            ),
        )
        .await
        .expect("revocation alone must trigger grace timer without hanging");
        let err = res.expect_err("stalled drain after lease revocation must NOT exit 0");
        assert!(
            err.message().contains("Shared deployment lease failed")
                && err.message().contains("heartbeat rejected by peer"),
            "unexpected error: {err:?}"
        );

        // 2. If primary exits cleanly (e.g. stdio EOF) and revocation arrives during drain,
        //    the coordinator must still report the lease failure rather than returning Ok(()).
        let (stop_eof, _stopped_eof) = tokio::sync::watch::channel(false);
        let (rev_tx_eof, rev_rx_eof) = tokio::sync::watch::channel::<Option<String>>(None);
        let res_eof = drive_http_listeners(
            async { Ok(()) },
            None::<std::future::Pending<Result<(), HostError>>>,
            None::<std::future::Pending<Result<(), HostError>>>,
            move |_| async move {
                let _ = rev_tx_eof.send(Some("revoked during drain".to_owned()));
                Ok(())
            },
            std::future::pending::<()>(),
            stop_eof,
            Some(rev_rx_eof),
            Duration::from_secs(2),
        )
        .await;
        let err_eof =
            res_eof.expect_err("lease revocation observed during clean EOF drain must return Err");
        assert!(
            err_eof.message().contains("Shared deployment lease failed")
                && err_eof.message().contains("revoked during drain"),
            "unexpected error: {err_eof:?}"
        );

        // 3. Even without a lease revocation, an unfinished primary drain must not silently exit 0.
        let (stop2, _stopped2) = tokio::sync::watch::channel(false);
        let res2 = drive_http_listeners(
            std::future::pending::<Result<(), HostError>>(),
            None::<std::future::Pending<Result<(), HostError>>>,
            None::<std::future::Pending<Result<(), HostError>>>,
            |_| async { Ok(()) },
            async { tokio::time::sleep(Duration::from_millis(5)).await },
            stop2,
            None,
            Duration::from_millis(25),
        )
        .await;
        let err2 = res2.expect_err("unfinished primary drain past grace must return error");
        assert!(
            err2.message().contains("did not finish draining"),
            "unexpected error: {err2:?}"
        );
    }

    #[tokio::test]
    async fn drive_http_listeners_drains_primary_person_metrics_and_scheduler_concurrently() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::sync::Barrier;

        let (stop, stopped) = tokio::sync::watch::channel(false);
        let mut s1 = stopped.clone();
        let mut s2 = stopped.clone();
        let mut s3 = stopped.clone();

        let primary_done = Arc::new(AtomicBool::new(false));
        let person_done = Arc::new(AtomicBool::new(false));
        let metrics_done = Arc::new(AtomicBool::new(false));
        let sched_done = Arc::new(AtomicBool::new(false));

        // All four shutdown arms must be polled concurrently to pass the 4-way barrier before ANY
        // of them can complete; sequential draining would deadlock until the deadline expired.
        let barrier = Arc::new(Barrier::new(4));
        let b1 = Arc::clone(&barrier);
        let b2 = Arc::clone(&barrier);
        let b3 = Arc::clone(&barrier);
        let b4 = Arc::clone(&barrier);

        let p1 = Arc::clone(&primary_done);
        let p2 = Arc::clone(&person_done);
        let p3 = Arc::clone(&metrics_done);
        let p4 = Arc::clone(&sched_done);

        let res = tokio::time::timeout(
            Duration::from_secs(5),
            drive_http_listeners(
                async move {
                    let _ = s1.wait_for(|v| *v).await;
                    b1.wait().await;
                    p1.store(true, Ordering::SeqCst);
                    Ok(())
                },
                Some(async move {
                    let _ = s2.wait_for(|v| *v).await;
                    b2.wait().await;
                    p2.store(true, Ordering::SeqCst);
                    Ok(())
                }),
                Some(async move {
                    let _ = s3.wait_for(|v| *v).await;
                    b3.wait().await;
                    p3.store(true, Ordering::SeqCst);
                    Ok(())
                }),
                move |_deadline| async move {
                    b4.wait().await;
                    p4.store(true, Ordering::SeqCst);
                    Ok(())
                },
                async { tokio::time::sleep(Duration::from_millis(10)).await },
                stop,
                None,
                Duration::from_secs(5),
            ),
        )
        .await
        .expect("all four shutdown arms must be polled concurrently without deadlocking");
        assert!(res.is_ok(), "concurrent drain should succeed: {res:?}");
        assert!(
            primary_done.load(Ordering::SeqCst),
            "primary HTTP must drain"
        );
        assert!(
            person_done.load(Ordering::SeqCst),
            "person-page listener must drain"
        );
        assert!(
            metrics_done.load(Ordering::SeqCst),
            "metrics listener must drain"
        );
        assert!(sched_done.load(Ordering::SeqCst), "scheduler must drain");
    }
}
