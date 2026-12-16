//! A mounted server's connection (specification section 6.3): connect and list at `seal`, call,
//! respawn.
//!
//! Everything rmcp does runs on one small runtime of its own, shared by the mounts of every
//! host in the process while any of them lives. `seal` is synchronous and may itself run inside a
//! caller's runtime, so it hands the work to this runtime and waits on a channel; a call is
//! spawned onto it and awaited from the caller's runtime.

use std::collections::VecDeque;
use std::io;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use afd::{CommandError, CommandResult};
use rmcp::ClientLifecycleMode;
use rmcp::ClientServiceExt;
use rmcp::RoleClient;
use rmcp::ServiceError;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, ClientCapabilities, Implementation,
    InitializeRequestParams, ProtocolVersion,
};
use rmcp::service::{ClientInitializeError, RunningService};
use rmcp::transport::streamable_http_client::{
    StreamableHttpClientTransport, StreamableHttpClientTransportConfig,
};
use serde_json::{Map, Value};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::runtime::{Handle, Runtime};

use super::result::map_tool_result;
use super::transport::{BoundedHttp, ChildTransport, Limit, StdoutEnd, StdoutEndSlot};
use crate::plugins::PluginError;

/// At most this many respawns in [`RESPAWN_WINDOW`].
const MAX_RESPAWNS: usize = 3;
/// See [`MAX_RESPAWNS`].
const RESPAWN_WINDOW: Duration = Duration::from_secs(60);
/// Maximum trailing bytes of a child's stderr kept for startup failure diagnostics.
const STDERR_TAIL_BYTES: usize = 2048;
/// Maximum bytes buffered for one stderr line forwarded to `tracing::debug!`.
const STDERR_LOG_LINE_BYTES: usize = 4096;
/// How long to wait for a stdio child that closed stdout to report its exit status.
const EXIT_WAIT: Duration = Duration::from_millis(500);
/// How long to wait for the stderr reader task to hit EOF after the child exits. The child is
/// gone, so EOF comes once the reader has caught up with the pipe; the bound only matters when a
/// process the child started still holds the pipe open. 200 ms was too short for a loaded
/// Windows host, where the reader dropped the last lines of a dying child's stderr (#2170).
const STDERR_DRAIN_WAIT: Duration = Duration::from_secs(2);
/// How long before `connect_timeout` a dying child's diagnosis stops waiting, so the deadline
/// never discards an exit status and stderr tail already read.
const DIAGNOSIS_MARGIN: Duration = Duration::from_millis(50);

/// A credential the deployer's environment holds. Never printed.
#[derive(Clone)]
pub(crate) struct Secret(String);

impl Secret {
    pub(crate) fn new(value: String) -> Self {
        Self(value)
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

/// How the child of a stdio mount is started. `root`, `state_dir`, `command` and `relative_cwd`
/// are kept so every spawn and respawn re-resolves and re-validates the executable and working
/// directory before `Command::spawn` runs (D205).
#[derive(Debug, Clone)]
pub(crate) struct StdioSpec {
    pub root: PathBuf,
    pub state_dir: PathBuf,
    pub command: String,
    pub args: Vec<String>,
    pub relative_cwd: Option<String>,
    /// The whole environment of the child: `PATH` (plus `SystemRoot` on Windows) and the
    /// configured variables, nothing else.
    pub env: Vec<(String, String)>,
}

/// Where an HTTP mount is, and what it sends.
#[derive(Debug, Clone)]
pub(crate) struct HttpSpec {
    pub url: String,
    pub bearer: Option<Secret>,
    /// Extra trusted roots, PEM (`HostBuilder::with_mount_root_certificate`).
    pub roots: Vec<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub(crate) enum Endpoint {
    Stdio(StdioSpec),
    Http(HttpSpec),
}

/// A mount, as the instance configuration and the manifest settle it.
#[derive(Debug, Clone)]
pub(crate) struct MountSpec {
    pub instance: String,
    pub endpoint: Endpoint,
    pub connect_timeout: Duration,
    pub call_timeout: Duration,
    pub max_result_bytes: usize,
}

/// The runtime rmcp runs on. Dropping the last handle stops it without blocking an async caller:
/// on Unix it calls `shutdown_background()`, while on Windows it joins its `umbel-mount` worker
/// threads on a tracked helper thread so `cli::process::run_process` can wait for them before
/// `std::process::exit` runs `ExitProcess` TLS destructors (#4696). `Mount` drops `state` (whose
/// `Conn::drop` synchronously terminates and reaps any live stdio child) before releasing its
/// `Arc<MountRuntime>`, and `ChildTransport::drop` kills the child if a service task ends on its
/// own (#5134).
pub(crate) struct MountRuntime {
    runtime: Option<Runtime>,
    #[cfg(windows)]
    live_threads: Arc<std::sync::atomic::AtomicUsize>,
}

impl MountRuntime {
    /// The shared runtime, started if no mount of this process holds one.
    pub(crate) fn shared() -> io::Result<Arc<Self>> {
        static SHARED: Mutex<Weak<MountRuntime>> = Mutex::new(Weak::new());
        let mut shared = SHARED
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(runtime) = shared.upgrade() {
            return Ok(runtime);
        }
        let mut builder = tokio::runtime::Builder::new_multi_thread();
        builder
            .worker_threads(2)
            .thread_name("umbel-mount")
            .enable_all();
        #[cfg(windows)]
        let live_threads = {
            let live = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let on_start = Arc::clone(&live);
            let on_stop = Arc::clone(&live);
            builder
                .on_thread_start(move || {
                    on_start.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                })
                .on_thread_stop(move || {
                    on_stop.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                });
            live
        };
        let built = builder.build()?;
        #[cfg(windows)]
        super::windows_teardown::register_runtime();
        let runtime = Arc::new(Self {
            runtime: Some(built),
            #[cfg(windows)]
            live_threads,
        });
        *shared = Arc::downgrade(&runtime);
        Ok(runtime)
    }

    pub(crate) fn handle(&self) -> Handle {
        match &self.runtime {
            Some(runtime) => runtime.handle().clone(),
            // Only `drop` empties it.
            None => Handle::current(),
        }
    }
}

impl Drop for MountRuntime {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            #[cfg(windows)]
            super::windows_teardown::drop_runtime(runtime, Arc::clone(&self.live_threads));
            #[cfg(not(windows))]
            runtime.shutdown_background();
        }
    }
}

/// How long synchronous teardown waits for a killed stdio child to be reaped before returning.
/// `start_kill` (`SIGKILL` / `TerminateProcess`) has already been issued, so a normal child
/// finishes in milliseconds; the cap keeps `Drop` bounded if the OS delays reaping (#5134).
const KILL_REAP_WAIT: Duration = Duration::from_millis(500);

fn reap_killed_child(child: &mut Child, max_wait: Duration) {
    let deadline = Instant::now() + max_wait;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => std::thread::sleep(Duration::from_millis(5)),
        }
    }
}

/// Kill `child` if it has not already exited and wait up to `max_wait` for the OS to reap it.
/// Uses `block_in_place` when running on a multi-thread Tokio worker so a slow OS reap never
/// stalls the two-worker `umbel-mount` runtime, while staying safe on `current_thread` runtimes
/// and plain OS threads.
fn kill_and_reap(child: &mut Child, max_wait: Duration) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    let _ = child.start_kill();
    if max_wait.is_zero() {
        return;
    }
    let on_multi_thread_worker = tokio::runtime::Handle::try_current()
        .is_ok_and(|handle| handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread);
    if on_multi_thread_worker {
        tokio::task::block_in_place(|| reap_killed_child(child, max_wait));
    } else {
        reap_killed_child(child, max_wait);
    }
}

/// Synchronously kill and reap the stdio child in `slot` while holding the slot lock so a
/// concurrent `Conn::drop` and `ChildTransport::drop` serialize on reaping rather than returning
/// while the child is still exiting (#5134).
pub(super) fn terminate_child(slot: &Arc<Mutex<Option<Child>>>) {
    let mut guard = slot
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(mut child) = guard.take() {
        kill_and_reap(&mut child, KILL_REAP_WAIT);
    }
}

/// One live connection.
struct Conn {
    service: RunningService<RoleClient, InitializeRequestParams>,
    limit: Arc<Limit>,
    child: Option<Arc<Mutex<Option<Child>>>>,
}

impl Drop for Conn {
    fn drop(&mut self) {
        if let Some(child) = self.child.take() {
            terminate_child(&child);
        }
        self.service.cancellation_token().cancel();
    }
}

struct State {
    conn: Option<Arc<Conn>>,
    respawns: VecDeque<Instant>,
}

/// One mounted instance: its connection, shared by concurrent calls.
pub(crate) struct Mount {
    spec: MountSpec,
    // Drop `state` (synchronously terminating any live stdio child) before shutting down `runtime`.
    state: tokio::sync::Mutex<State>,
    runtime: Arc<MountRuntime>,
}

/// How the handshake went wrong.
enum Failure {
    /// The server answered `server/discover` as a legacy server does.
    Legacy,
    Other(String),
}

impl Mount {
    /// Connect, list every page of the server's tools, and keep the connection. Blocks the
    /// calling thread (`seal` is synchronous); the work runs on the mount runtime.
    ///
    /// # Errors
    /// `PLUGIN_LOAD_FAILED` when the connection fails or does not complete a handshake within
    /// `connect_timeout`.
    pub(crate) fn connect(spec: MountSpec) -> Result<(Arc<Self>, Vec<Value>), PluginError> {
        let runtime = MountRuntime::shared().map_err(|error| {
            PluginError::load_failed(
                &spec.instance,
                format!("cannot start the mount runtime: {error}"),
            )
        })?;
        let (sender, receiver) = std::sync::mpsc::channel();
        let work = spec.clone();
        runtime.handle().spawn(async move {
            let _ = sender.send(open(&work).await);
        });
        let opened = receiver.recv().map_err(|_| {
            PluginError::load_failed(&spec.instance, "the mount runtime stopped while connecting")
        })?;
        match opened {
            Ok((conn, tools)) => Ok((
                Arc::new(Self {
                    spec,
                    runtime,
                    state: tokio::sync::Mutex::new(State {
                        conn: Some(Arc::new(conn)),
                        respawns: VecDeque::new(),
                    }),
                }),
                tools,
            )),
            Err(message) => Err(PluginError::load_failed(&spec.instance, message)),
        }
    }

    /// Call the server's tool `tool` with `arguments` and nothing else: no caller credential,
    /// token, principal or request metadata crosses (D43).
    pub(crate) async fn call(
        self: &Arc<Self>,
        tool: &str,
        arguments: Map<String, Value>,
    ) -> CommandResult<Value> {
        let this = Arc::clone(self);
        let tool = tool.to_owned();
        let task = self
            .runtime
            .handle()
            .spawn(async move { this.call_on_runtime(&tool, arguments).await });
        match task.await {
            Ok(result) => result,
            Err(error) => afd::failure(
                PluginError::unavailable(
                    &self.spec.instance,
                    format!("the mount runtime failed the call: {error}"),
                )
                .to_command_error(),
            ),
        }
    }

    async fn call_on_runtime(
        &self,
        tool: &str,
        arguments: Map<String, Value>,
    ) -> CommandResult<Value> {
        let instance = &self.spec.instance;
        let conn = match self.connection().await {
            Ok(conn) => conn,
            Err(error) => return afd::failure(error.to_command_error()),
        };
        let params = CallToolRequestParams::new(tool.to_owned()).with_arguments(arguments);
        let peer = conn.service.peer().clone();
        let call = tokio::time::timeout(self.spec.call_timeout, peer.call_tool_once(params));
        let answered = tokio::select! {
            answered = call => Some(answered),
            () = conn.limit.exceeded() => None,
        };
        let oversized = answered.is_none() || conn.limit.tripped();
        if oversized {
            self.discard(&conn).await;
            return afd::failure(
                PluginError::limit_exceeded(
                    instance,
                    "result",
                    format!(
                        "the server's answer to `{tool}` is over max_result_bytes ({} bytes); it was dropped unread",
                        self.spec.max_result_bytes
                    ),
                )
                .to_command_error(),
            );
        }
        match answered {
            Some(Ok(Ok(CallToolResponse::Complete(result)))) => match serde_json::to_value(&result) {
                Ok(json) => map_tool_result(&json),
                Err(error) => unavailable(instance, format!("the answer cannot be read: {error}")),
            },
            Some(Ok(Ok(_))) => afd::failure(
                CommandError::new(
                    crate::plugins::codes::PLUGIN_TOOL_ERROR,
                    format!("`{tool}` asked for more input or started a task, which this host does not support"),
                )
                .with_suggestion("See the message from the mounted server.")
                .with_retryable(false),
            ),
            Some(Ok(Err(ServiceError::McpError(error)))) => afd::failure(
                CommandError::new(
                    crate::plugins::codes::PLUGIN_TOOL_ERROR,
                    format!("the server refused `{tool}`: {}", error.message),
                )
                .with_suggestion("See the message from the mounted server.")
                .with_retryable(false),
            ),
            Some(Ok(Err(error))) => {
                self.discard(&conn).await;
                unavailable(instance, format!("the connection to the server failed: {error}"))
            }
            Some(Err(_)) => unavailable(
                instance,
                format!(
                    "the server did not answer `{tool}` within timeout_ms ({} ms)",
                    self.spec.call_timeout.as_millis()
                ),
            ),
            None => unavailable(instance, "the connection failed"),
        }
    }

    /// The live connection, or a new one: a stdio child that is gone is respawned, at most three
    /// times in any 60 seconds.
    async fn connection(&self) -> Result<Arc<Conn>, PluginError> {
        let mut state = self.state.lock().await;
        if let Some(conn) = &state.conn
            && !conn.service.is_closed()
        {
            return Ok(Arc::clone(conn));
        }
        let stale = state.conn.take();
        drop(stale);
        let now = Instant::now();
        while state
            .respawns
            .front()
            .is_some_and(|started| now.duration_since(*started) > RESPAWN_WINDOW)
        {
            state.respawns.pop_front();
        }
        if state.respawns.len() >= MAX_RESPAWNS {
            return Err(PluginError::unavailable(
                &self.spec.instance,
                format!(
                    "the server has been restarted {MAX_RESPAWNS} times in the last {} seconds and is not restarted again until the window passes",
                    RESPAWN_WINDOW.as_secs()
                ),
            ));
        }
        state.respawns.push_back(now);
        match open(&self.spec).await {
            Ok((conn, _tools)) => {
                let conn = Arc::new(conn);
                state.conn = Some(Arc::clone(&conn));
                Ok(conn)
            }
            Err(message) => Err(PluginError::unavailable(&self.spec.instance, message)),
        }
    }

    /// Drop `conn` if it is still the current connection: its stream is poisoned or gone.
    async fn discard(&self, conn: &Arc<Conn>) {
        let removed = {
            let mut state = self.state.lock().await;
            if state
                .conn
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, conn))
            {
                state.conn.take()
            } else {
                None
            }
        };
        drop(removed);
    }
}

fn unavailable(instance: &str, problem: impl std::fmt::Display) -> CommandResult<Value> {
    afd::failure(PluginError::unavailable(instance, problem).to_command_error())
}

/// Connect and list the tools, within `connect_timeout`.
async fn open(spec: &MountSpec) -> Result<(Conn, Vec<Value>), String> {
    let timeout = spec.connect_timeout;
    let deadline = Instant::now() + timeout;
    tokio::time::timeout(timeout, async {
        let (service, limit, watch) = match handshake(spec, Handshake::Discover, deadline).await {
            Ok(connected) => connected,
            Err(Failure::Legacy) => handshake(spec, Handshake::Initialize, deadline)
                .await
                .map_err(|failure| match failure {
                    Failure::Legacy => "the server rejected the handshake".to_owned(),
                    Failure::Other(message) => message,
                })?,
            Err(Failure::Other(message)) => return Err(message),
        };
        let tools = match service.peer().list_all_tools().await {
            Ok(tools) => tools,
            Err(error) => {
                drop(service);
                let wait_for_exit = !matches!(error, ServiceError::McpError(_));
                let detail = match watch {
                    Some(watch) => watch.diagnose(wait_for_exit).await,
                    None => None,
                };
                return Err(append_diagnostics(
                    format!("cannot list the server's tools: {error}"),
                    detail,
                ));
            }
        };
        let tools = tools
            .iter()
            .map(serde_json::to_value)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("cannot read the server's tools: {error}"))?;
        let child = watch.map(ChildWatch::into_child);
        Ok((
            Conn {
                service,
                limit,
                child,
            },
            tools,
        ))
    })
    .await
    .unwrap_or_else(|_| {
        Err(format!(
            "no completed handshake within connect_timeout_ms ({} ms)",
            timeout.as_millis()
        ))
    })
}

#[derive(Clone, Copy)]
enum Handshake {
    /// `server/discover` at 2026-07-28.
    Discover,
    /// The legacy `initialize` handshake at 2025-11-25.
    Initialize,
}

/// The client's identity. It declares **no** capabilities: no sampling, elicitation or roots.
fn client_info(handshake: Handshake) -> InitializeRequestParams {
    let info = InitializeRequestParams::new(
        ClientCapabilities::default(),
        Implementation::new("umbel", env!("CARGO_PKG_VERSION")),
    );
    match handshake {
        Handshake::Discover => info,
        Handshake::Initialize => info.with_protocol_version(ProtocolVersion::V_2025_11_25),
    }
}

/// Not `Auto`: its probe can wait ten seconds, as long as the connect timeout.
async fn handshake(
    spec: &MountSpec,
    handshake: Handshake,
    deadline: Instant,
) -> Result<
    (
        RunningService<RoleClient, InitializeRequestParams>,
        Arc<Limit>,
        Option<ChildWatch>,
    ),
    Failure,
> {
    let limit = Limit::new(spec.max_result_bytes);
    let lifecycle = match handshake {
        Handshake::Discover => ClientLifecycleMode::Discover {
            preferred_versions: vec![ProtocolVersion::V_2026_07_28],
        },
        Handshake::Initialize => ClientLifecycleMode::Initialize,
    };
    let info = client_info(handshake);
    let (served, watch) = match &spec.endpoint {
        Endpoint::Stdio(stdio) => {
            let (transport, watch) = spawn(spec, stdio, &limit, deadline)
                .await
                .map_err(Failure::Other)?;
            (
                info.serve_with_lifecycle(transport, lifecycle).await,
                Some(watch),
            )
        }
        Endpoint::Http(http) => {
            let transport = http_transport(spec, http, &limit).map_err(Failure::Other)?;
            (info.serve_with_lifecycle(transport, lifecycle).await, None)
        }
    };
    match served {
        Ok(service) => Ok((service, limit, watch)),
        Err(ClientInitializeError::JsonRpcError(_)) if matches!(handshake, Handshake::Discover) => {
            // Legacy server: drop `watch` without waiting so the first child dies immediately.
            drop(watch);
            Err(Failure::Legacy)
        }
        Err(error) => {
            let wait_for_exit = !matches!(error, ClientInitializeError::JsonRpcError(_));
            let detail = match watch {
                Some(watch) => watch.diagnose(wait_for_exit).await,
                None => None,
            };
            Err(Failure::Other(append_diagnostics(
                format!("the handshake failed: {error}"),
                detail,
            )))
        }
    }
}

/// Bounded trailing bytes of a stdio child's stderr, kept only during startup so a dead child's
/// failure message names why it died.
#[derive(Default)]
struct StderrTail {
    bytes: VecDeque<u8>,
    truncated: bool,
}

impl StderrTail {
    fn push(&mut self, chunk: &[u8]) {
        if chunk.len() >= STDERR_TAIL_BYTES {
            self.truncated |= !self.bytes.is_empty() || chunk.len() > STDERR_TAIL_BYTES;
            self.bytes.clear();
            let start = chunk.len() - STDERR_TAIL_BYTES;
            self.bytes.extend(&chunk[start..]);
            return;
        }
        let overflow = self
            .bytes
            .len()
            .saturating_add(chunk.len())
            .saturating_sub(STDERR_TAIL_BYTES);
        if overflow > 0 {
            self.bytes.drain(..overflow);
            self.truncated = true;
        }
        self.bytes.extend(chunk);
    }

    fn format(&self) -> Option<String> {
        if self.bytes.is_empty() {
            return None;
        }
        let raw: Vec<u8> = self.bytes.iter().copied().collect();
        let mut slice: &[u8] = &raw;
        if self.truncated {
            // Skip any UTF-8 continuation bytes left over after dropping the front of the buffer.
            while let Some(&first) = slice.first()
                && (first & 0b1100_0000) == 0b1000_0000
            {
                slice = &slice[1..];
            }
            // Start on a clean line boundary when printable text follows the first newline.
            if let Some(newline) = slice.iter().position(|&b| b == b'\n') {
                let after = &slice[newline + 1..];
                if String::from_utf8_lossy(after)
                    .chars()
                    .any(|c| !c.is_control() && !c.is_whitespace())
                {
                    slice = after;
                }
            }
        }
        let text = String::from_utf8_lossy(slice);
        let cleaned: String = text
            .chars()
            .filter(|&c| c == '\n' || c == '\t' || !c.is_control())
            .collect();
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
            return None;
        }
        if self.truncated {
            Some(format!("...{trimmed}"))
        } else {
            Some(trimmed.to_owned())
        }
    }
}

/// Startup handle held beside `ChildTransport` until `open` finishes. On success `into_child`
/// disarms this watch, transfers the child handle to [`Conn`], and drops `stderr_tail` so the
/// stderr task stops buffering startup diagnostics. If dropped armed (for example when `open`
/// times out during `tools/list` or rejects a legacy server), it synchronously terminates the
/// child even if `ChildTransport` still lives inside a background rmcp task (#5134).
struct ChildWatch {
    child: Arc<Mutex<Option<Child>>>,
    kill_on_transport_drop: Arc<AtomicBool>,
    stderr_tail: Arc<Mutex<StderrTail>>,
    stderr_done: tokio::sync::watch::Receiver<bool>,
    stdout_end: StdoutEndSlot,
    /// The connect deadline: no wait of the diagnosis runs past it (less [`DIAGNOSIS_MARGIN`]).
    deadline: Instant,
}

impl ChildWatch {
    /// Disarm the startup watch, arm `ChildTransport::drop` for post-startup service endings, and
    /// transfer the shared child handle to [`Conn`].
    fn into_child(mut self) -> Arc<Mutex<Option<Child>>> {
        self.kill_on_transport_drop.store(true, Ordering::SeqCst);
        std::mem::replace(&mut self.child, Arc::new(Mutex::new(None)))
    }

    /// `cap`, or less when the connect deadline comes first.
    fn within_deadline(&self, cap: Duration) -> Duration {
        cap.min(
            self.deadline
                .saturating_duration_since(Instant::now())
                .saturating_sub(DIAGNOSIS_MARGIN),
        )
    }

    async fn diagnose(self, wait_for_exit: bool) -> Option<String> {
        let child = self
            .child
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        let status = match child {
            Some(mut child) => {
                let status = match child.try_wait() {
                    Ok(Some(status)) => Some(status),
                    Ok(None) if wait_for_exit => {
                        match tokio::time::timeout(self.within_deadline(EXIT_WAIT), child.wait())
                            .await
                        {
                            Ok(Ok(status)) => Some(status),
                            _ => None,
                        }
                    }
                    _ => None,
                };
                if status.is_none() {
                    kill_and_reap(&mut child, self.within_deadline(KILL_REAP_WAIT));
                }
                status
            }
            None => None,
        };
        if wait_for_exit || status.is_some() {
            let wait = self.within_deadline(STDERR_DRAIN_WAIT);
            let mut stderr_done = self.stderr_done.clone();
            let _ = tokio::time::timeout(wait, stderr_done.wait_for(|done| *done)).await;
        }
        let stdout_end = self
            .stdout_end
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        let stderr = self
            .stderr_tail
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .format();
        format_child_diagnostics(status, stdout_end.as_ref(), stderr.as_deref())
    }
}

impl Drop for ChildWatch {
    fn drop(&mut self) {
        terminate_child(&self.child);
    }
}

fn format_exit_status(status: std::process::ExitStatus) -> String {
    if let Some(code) = status.code() {
        return format!("exited with code {code}");
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return format!("killed by signal {signal}");
        }
    }
    format!("exited ({status})")
}

fn format_child_diagnostics(
    status: Option<std::process::ExitStatus>,
    stdout_end: Option<&StdoutEnd>,
    stderr: Option<&str>,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(status) = status {
        parts.push(format!("child {}", format_exit_status(status)));
    }
    if let Some(stdout_end) = stdout_end {
        parts.push(stdout_end.to_string());
    }
    if let Some(stderr) = stderr {
        parts.push(format!("stderr: {stderr}"));
    }
    (!parts.is_empty()).then(|| parts.join("; "))
}

fn append_diagnostics(message: String, detail: Option<String>) -> String {
    match detail {
        Some(detail) => format!("{message} ({detail})"),
        None => message,
    }
}

/// How many times [`start_child`] starts a child that the OS refused as busy.
const TEXT_BUSY_ATTEMPTS: u32 = 6;

/// Resolve the launch (D205's checks) and start the child, again with a short backoff (10 ms
/// doubling, within `deadline`) while the OS refuses it with `ETXTBSY`. Linux refuses to `exec` a
/// file that any process holds open for writing, and a file just written by this process stays
/// open in every child another thread forked before that child's own `exec` closes it, so a
/// mount installed and started by a multithreaded host can be refused for a moment through no
/// fault of its own (#2655). Each attempt resolves and checks the launch afresh, so a path that
/// changed during the wait is checked before it is started, and none starts past `deadline`.
async fn start_child(stdio: &StdioSpec, deadline: Instant) -> Result<Child, String> {
    let mut wait = Duration::from_millis(10);
    let mut attempt = 1;
    loop {
        let launch = super::resolve_stdio_launch(stdio).map_err(|err| err.into_message())?;
        let mut command = Command::new(&launch.program);
        command
            .args(&stdio.args)
            .current_dir(&launch.cwd)
            .env_clear()
            .envs(stdio.env.iter().map(|(name, value)| (name, value)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        umbel_process::close_extra_fds(command.as_std_mut());
        let refused = |error: io::Error| {
            format!(
                "cannot start `{}`: {error}",
                launch.program.to_string_lossy()
            )
        };
        match command.spawn() {
            Ok(child) => return Ok(child),
            Err(error)
                if error.kind() == io::ErrorKind::ExecutableFileBusy
                    && attempt < TEXT_BUSY_ATTEMPTS
                    && Instant::now() + wait < deadline =>
            {
                tokio::time::sleep(wait).await;
                if Instant::now() >= deadline {
                    return Err(refused(error));
                }
                wait *= 2;
                attempt += 1;
            }
            Err(error) => return Err(refused(error)),
        }
    }
}

/// Start the child: environment cleared to `PATH` (plus `SystemRoot` on Windows) and the
/// configured variables, `kill_on_drop`, stdin and stdout for JSON-RPC, stderr forwarded line by
/// line to the host log and tailed for startup diagnostics.
async fn spawn(
    spec: &MountSpec,
    stdio: &StdioSpec,
    limit: &Arc<Limit>,
    deadline: Instant,
) -> Result<(ChildTransport, ChildWatch), String> {
    let mut child = start_child(stdio, deadline).await?;
    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        return Err("the child has no stdio pipes".to_owned());
    };
    let tail = Arc::new(Mutex::new(StderrTail::default()));
    let tail_weak = Arc::downgrade(&tail);
    let (stderr_done_tx, stderr_done_rx) = tokio::sync::watch::channel(false);
    let instance = spec.instance.clone();
    tokio::spawn(async move {
        let mut reader = stderr;
        let mut buf = [0u8; 8192];
        let mut line = Vec::new();
        let mut line_truncated = false;
        while let Ok(read) = reader.read(&mut buf).await {
            if read == 0 {
                break;
            }
            let chunk = &buf[..read];
            if let Some(tail) = tail_weak.upgrade() {
                tail.lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .push(chunk);
            }
            for &byte in chunk {
                if byte == b'\n' {
                    let text = String::from_utf8_lossy(&line);
                    let text = text.trim_end_matches('\r');
                    if !text.is_empty() || line_truncated {
                        if line_truncated {
                            tracing::debug!(instance = %instance, "{text}...");
                        } else {
                            tracing::debug!(instance = %instance, "{text}");
                        }
                    }
                    line.clear();
                    line_truncated = false;
                } else if line.len() < STDERR_LOG_LINE_BYTES {
                    line.push(byte);
                } else {
                    line_truncated = true;
                }
            }
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim_end_matches('\r');
        if !text.is_empty() || line_truncated {
            if line_truncated {
                tracing::debug!(instance = %instance, "{text}...");
            } else {
                tracing::debug!(instance = %instance, "{text}");
            }
        }
        let _ = stderr_done_tx.send(true);
    });
    let shared_child = Arc::new(Mutex::new(Some(child)));
    let kill_on_transport_drop = Arc::new(AtomicBool::new(false));
    let stdout_end: StdoutEndSlot = Arc::new(Mutex::new(None));
    let transport = ChildTransport::new(
        Arc::clone(&shared_child),
        Arc::clone(&kill_on_transport_drop),
        stdout,
        stdin,
        Arc::clone(limit),
        Arc::clone(&stdout_end),
    );
    let watch = ChildWatch {
        child: shared_child,
        kill_on_transport_drop,
        stderr_tail: tail,
        stderr_done: stderr_done_rx,
        stdout_end,
        deadline,
    };
    Ok((transport, watch))
}

fn http_transport(
    spec: &MountSpec,
    http: &HttpSpec,
    limit: &Arc<Limit>,
) -> Result<StreamableHttpClientTransport<BoundedHttp>, String> {
    let mut builder = reqwest::Client::builder()
        .pool_max_idle_per_host(0)
        // A redirect would carry the bearer to wherever it points.
        .redirect(reqwest::redirect::Policy::none());
    for pem in &http.roots {
        let certificate = reqwest::Certificate::from_pem(pem)
            .map_err(|error| format!("a trusted root certificate cannot be read: {error}"))?;
        builder = builder.add_root_certificate(certificate);
    }
    let client = builder
        .build()
        .map_err(|error| format!("cannot build the HTTP client: {error}"))?;
    let mut config = StreamableHttpClientTransportConfig::with_uri(http.url.as_str());
    config.auth_header = http.bearer.as_ref().map(|secret| secret.0.clone());
    config.max_sse_event_size = spec.max_result_bytes;
    Ok(StreamableHttpClientTransport::with_client(
        BoundedHttp::new(client, Arc::clone(limit)),
        config,
    ))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use super::super::transport::{ChildTransport, Limit, StdoutEnd};
    use super::{
        ChildWatch, Conn, Handshake, STDERR_TAIL_BYTES, StderrTail, append_diagnostics,
        client_info, format_child_diagnostics,
    };

    fn spawn_sleeping_child_with_pipes(piped_stdio: bool) -> tokio::process::Child {
        #[cfg(windows)]
        let mut cmd = {
            let mut cmd = tokio::process::Command::new("ping");
            cmd.args(["-n", "30", "127.0.0.1"]);
            cmd
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut cmd = tokio::process::Command::new("sleep");
            cmd.arg("30");
            cmd
        };
        // `kill_on_drop(false)` so the tests prove explicit `start_kill` and reaping rather than
        // relying on `tokio::process::Child::drop`.
        if piped_stdio {
            cmd.stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped());
        } else {
            cmd.stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null());
        }
        cmd.stderr(std::process::Stdio::null())
            .kill_on_drop(false)
            .spawn()
            .expect("spawn sleeping child")
    }

    #[cfg(windows)]
    fn child_alive(pid: u32) -> bool {
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .output()
            .is_ok_and(|output| {
                String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""))
            })
    }

    #[cfg(not(windows))]
    fn child_alive(pid: u32) -> bool {
        // Require empty `ps` output (not merely non-zombie) so an unreaped zombie fails the test.
        std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .is_ok_and(|output| !String::from_utf8_lossy(&output.stdout).trim().is_empty())
    }

    /// Dropping an armed [`ChildWatch`] (e.g. when `open` times out during `tools/list` after
    /// `ChildTransport` was moved into a background rmcp task) synchronously kills and reaps the
    /// child even while another `Arc` to the shared child slot is still held (#5134).
    #[tokio::test]
    async fn armed_child_watch_drop_kills_child_held_by_transport_arc() {
        let child = spawn_sleeping_child_with_pipes(false);
        let pid = child.id().expect("child pid");
        let shared = Arc::new(Mutex::new(Some(child)));
        let transport_hold = Arc::clone(&shared);
        let (_done_tx, stderr_done) = tokio::sync::watch::channel(false);
        let watch = ChildWatch {
            child: shared,
            kill_on_transport_drop: Arc::new(AtomicBool::new(false)),
            stderr_tail: Arc::new(Mutex::new(StderrTail::default())),
            stderr_done,
            stdout_end: Arc::new(Mutex::new(None)),
            deadline: Instant::now() + Duration::from_secs(10),
        };

        drop(watch);

        // Clean up the child on drop if the assertion fails (e.g. against unpatched base).
        let remaining = transport_hold.lock().unwrap().take();
        if let Some(mut still_held) = remaining {
            let _ = still_held.start_kill();
            let _ = still_held.try_wait();
            panic!(
                "armed ChildWatch::drop left child pid {pid} still held by transport Arc instead of terminating it synchronously"
            );
        }
        assert!(
            !child_alive(pid),
            "armed ChildWatch::drop must kill and reap pid {pid} synchronously"
        );
    }

    /// Dropping [`Conn`] cancels the rmcp client service and synchronously kills and reaps the
    /// stdio child even while `ChildTransport` still holds a clone of the shared child slot
    /// (#5134).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn conn_drop_cancels_service_and_synchronously_kills_child_held_by_transport_arc() {
        use rmcp::ClientLifecycleMode;
        use rmcp::ClientServiceExt;
        use rmcp::model::ProtocolVersion;
        use rmcp::transport::async_rw::AsyncRwTransport;
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let (client_io, server_io) = tokio::io::duplex(4096);
        let (client_read, client_write) = tokio::io::split(client_io);
        let (server_read, mut server_write) = tokio::io::split(server_io);
        let server_task = tokio::spawn(async move {
            let mut lines = BufReader::new(server_read).lines();
            if let Ok(Some(line)) = lines.next_line().await {
                let req: serde_json::Value = serde_json::from_str(&line).unwrap();
                let id = &req["id"];
                let reply = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "resultType": "complete",
                        "supportedVersions": ["2026-07-28"],
                        "capabilities": {"tools": {}},
                        "ttlMs": 0,
                        "cacheScope": "public",
                        "_meta": {"io.modelcontextprotocol/serverInfo": {"name": "test", "version": "1"}}
                    }
                });
                let _ = server_write
                    .write_all(format!("{reply}\n").as_bytes())
                    .await;
                let _ = server_write.flush().await;
            }
            // Keep server end open until client disconnects.
            while let Ok(Some(_)) = lines.next_line().await {}
        });

        let transport = AsyncRwTransport::new_client(client_read, client_write);
        let service = client_info(Handshake::Discover)
            .serve_with_lifecycle(
                transport,
                ClientLifecycleMode::Discover {
                    preferred_versions: vec![ProtocolVersion::V_2026_07_28],
                },
            )
            .await
            .expect("in-memory discover handshake");

        let child = spawn_sleeping_child_with_pipes(false);
        let pid = child.id().expect("child pid");
        let shared = Arc::new(Mutex::new(Some(child)));
        let transport_hold = Arc::clone(&shared);
        let conn = Conn {
            service,
            limit: Limit::new(1024),
            child: Some(shared),
        };

        drop(conn);

        let remaining = transport_hold.lock().unwrap().take();
        if let Some(mut still_held) = remaining {
            let _ = still_held.start_kill();
            let _ = still_held.try_wait();
            panic!(
                "Conn::drop left child pid {pid} still held by transport Arc instead of terminating it synchronously"
            );
        }
        assert!(
            !child_alive(pid),
            "Conn::drop must kill and reap pid {pid} synchronously"
        );
        tokio::time::timeout(Duration::from_secs(2), server_task)
            .await
            .expect("Conn::drop must cancel the rmcp service so the peer observes EOF")
            .expect("server task completed cleanly");
    }

    /// Dropping [`ChildTransport`] after startup (`kill_on_transport_drop == true`) synchronously
    /// kills and reaps the child even while [`Conn`] still holds an `Arc` to the child slot;
    /// during startup (`false`) it leaves the child in the slot so `ChildWatch::diagnose` can
    /// read its exit status (#5134).
    #[tokio::test]
    async fn child_transport_drop_kills_child_even_while_conn_holds_arc() {
        // 1. Startup (`kill_on_transport_drop == false`): transport drop preserves the child slot.
        let mut startup_child = spawn_sleeping_child_with_pipes(true);
        let startup_pid = startup_child.id().expect("startup child pid");
        let startup_stdin = startup_child.stdin.take().unwrap();
        let startup_stdout = startup_child.stdout.take().unwrap();
        let startup_shared = Arc::new(Mutex::new(Some(startup_child)));
        let watch_hold = Arc::clone(&startup_shared);
        let startup_transport = ChildTransport::new(
            startup_shared,
            Arc::new(AtomicBool::new(false)),
            startup_stdout,
            startup_stdin,
            Limit::new(1024),
            Arc::new(Mutex::new(None)),
        );
        drop(startup_transport);
        let kept = watch_hold.lock().unwrap().is_some();
        let still_alive = child_alive(startup_pid);
        super::terminate_child(&watch_hold);
        assert!(
            kept && still_alive,
            "startup ChildTransport::drop must leave child pid {startup_pid} in the slot for ChildWatch::diagnose"
        );
        assert!(
            !child_alive(startup_pid),
            "terminate_child must kill and reap startup child pid {startup_pid}"
        );

        // 2. Post-startup (`kill_on_transport_drop == true`): transport drop kills and reaps.
        let mut child = spawn_sleeping_child_with_pipes(true);
        let pid = child.id().expect("child pid");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let shared = Arc::new(Mutex::new(Some(child)));
        let conn_hold = Arc::clone(&shared);
        let transport = ChildTransport::new(
            shared,
            Arc::new(AtomicBool::new(true)),
            stdout,
            stdin,
            Limit::new(1024),
            Arc::new(Mutex::new(None)),
        );

        drop(transport);

        assert!(
            conn_hold.lock().unwrap().is_none(),
            "ChildTransport::drop must take child pid {pid} even while Conn holds an Arc"
        );
        assert!(
            !child_alive(pid),
            "ChildTransport::drop must kill and reap pid {pid} synchronously"
        );
    }

    /// A dead child's last stderr lines are kept when the reader drains them slowly, as on a
    /// loaded Windows host (#2170): diagnosis waits up to two seconds for the reader's end, where
    /// it waited 200 ms.
    #[tokio::test]
    async fn diagnosis_waits_for_a_slow_stderr_reader_to_reach_the_end() {
        let tail = Arc::new(Mutex::new(StderrTail::default()));
        let (done, stderr_done) = tokio::sync::watch::channel(false);
        tail.lock().unwrap().push(b"padding line\n");
        let reader = Arc::clone(&tail);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            reader.lock().unwrap().push(b"FINAL_FAILURE_LINE\n");
            let _ = done.send(true);
        });
        let watch = ChildWatch {
            child: Arc::new(Mutex::new(None)),
            kill_on_transport_drop: Arc::new(AtomicBool::new(false)),
            stderr_tail: tail,
            stderr_done,
            stdout_end: Arc::new(Mutex::new(None)),
            deadline: Instant::now() + Duration::from_secs(10),
        };
        let diagnosis = watch.diagnose(true).await.unwrap();
        assert!(diagnosis.contains("FINAL_FAILURE_LINE"), "{diagnosis}");
    }

    /// A pipe a grandchild holds open never ends, and the wait for it stops before the connect
    /// deadline: the diagnosis keeps what it read instead of the deadline discarding it.
    #[tokio::test]
    async fn diagnosis_stops_before_the_connect_deadline_with_what_it_read() {
        let tail = Arc::new(Mutex::new(StderrTail::default()));
        tail.lock().unwrap().push(b"startup boom\n");
        let (_held, stderr_done) = tokio::sync::watch::channel(false);
        let watch = ChildWatch {
            child: Arc::new(Mutex::new(None)),
            kill_on_transport_drop: Arc::new(AtomicBool::new(false)),
            stderr_tail: tail,
            stderr_done,
            stdout_end: Arc::new(Mutex::new(None)),
            deadline: Instant::now() + Duration::from_millis(300),
        };
        let diagnosis = tokio::time::timeout(Duration::from_millis(300), watch.diagnose(true))
            .await
            .expect("the diagnosis outran the connect deadline")
            .unwrap();
        assert!(diagnosis.contains("startup boom"), "{diagnosis}");
    }

    #[test]
    fn stderr_tail_keeps_short_output_and_strips_control_chars() {
        let mut tail = StderrTail::default();
        tail.push(b"line 1\r\n\x1b[31mline 2\twith\x00tab\r\n");
        assert_eq!(
            tail.format().as_deref(),
            Some("line 1\n[31mline 2\twithtab")
        );
    }

    #[test]
    fn stderr_tail_ignores_empty_or_whitespace_only_output() {
        let mut tail = StderrTail::default();
        assert_eq!(tail.format(), None);
        tail.push(b"   \r\n\t \n");
        assert_eq!(tail.format(), None);
    }

    #[test]
    fn stderr_tail_truncates_to_clean_line_tail_and_handles_utf8_boundaries() {
        let mut tail = StderrTail::default();
        // Multi-byte UTF-8 prefix followed by enough bytes to force truncation mid-codepoint.
        tail.push("EARLY_MARKER\n".as_bytes());
        tail.push("é".repeat(STDERR_TAIL_BYTES).as_bytes());
        tail.push(b"\nFINAL_LINE\n\n");
        let rendered = tail.format().expect("non-empty tail");
        assert!(rendered.starts_with("..."), "{rendered}");
        assert!(rendered.contains("FINAL_LINE"), "{rendered}");
        assert!(!rendered.contains("EARLY_MARKER"), "{rendered}");
        assert!(
            rendered.len() <= STDERR_TAIL_BYTES + 3,
            "{}",
            rendered.len()
        );
    }

    #[test]
    fn stderr_tail_exact_budget_is_not_marked_truncated() {
        let mut tail = StderrTail::default();
        let exact = "a".repeat(STDERR_TAIL_BYTES);
        tail.push(exact.as_bytes());
        assert_eq!(tail.format().as_deref(), Some(exact.as_str()));
    }

    #[test]
    fn stderr_tail_keeps_printable_line_when_only_controls_follow_newline() {
        let mut tail = StderrTail::default();
        tail.push("ignored ".as_bytes());
        tail.push("x".repeat(STDERR_TAIL_BYTES - 4).as_bytes());
        tail.push(b"\n\x00\x1b\r");
        let rendered = tail.format().expect("printable text before control tail");
        assert!(rendered.starts_with("..."), "{rendered}");
        assert!(rendered.contains("xxx"), "{rendered}");
    }

    #[test]
    fn append_diagnostics_keeps_plain_message_when_none() {
        assert_eq!(
            append_diagnostics("the handshake failed: eof".to_owned(), None),
            "the handshake failed: eof"
        );
        assert_eq!(
            append_diagnostics(
                "the handshake failed: eof".to_owned(),
                format_child_diagnostics(None, None, Some("boom"))
            ),
            "the handshake failed: eof (stderr: boom)"
        );
        assert_eq!(
            append_diagnostics(
                "the handshake failed: eof".to_owned(),
                format_child_diagnostics(None, Some(&StdoutEnd::Eof), Some("boom"))
            ),
            "the handshake failed: eof (stdout closed (EOF); stderr: boom)"
        );
        assert_eq!(
            format_child_diagnostics(
                None,
                Some(&StdoutEnd::IoError("broken pipe".to_owned())),
                None
            )
            .as_deref(),
            Some("stdout I/O error: broken pipe")
        );
        assert_eq!(
            format_child_diagnostics(None, Some(&StdoutEnd::LineOverLimit), None).as_deref(),
            Some("stdout line exceeded max_result_bytes")
        );
    }
}
