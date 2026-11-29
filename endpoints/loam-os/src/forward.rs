//! One host, many callers (M1 step 10): the binary's command line sends each call to the running
//! server instead of opening the workspace itself, so the records, the plugin's locks and the
//! supervisor live in one process (the proposal's [The host]).
//!
//! A serving host holds `state/loamos/host.lock` ([`lock_host`]) for as long as it lives, so a
//! workspace has one host, and once it is bound it writes where it listens to
//! `state/loamos/server.json` ([`announce`]), removed when it stops. A call checks that a host
//! holds the lock before it sends anything, then reads the file and the bearer token Umbel keeps in
//! `state/keys/http.token`, and sends `afd-call` (or `afd-batch`) over loopback HTTP MCP, so it is
//! the server's MCP caller, `agent:loopback`, like the lane and a cell. Umbel's command line
//! ([`umbel::cli::run_forwarding`], Umbel D227) parses the input and prints the result as it prints
//! one of its own.
//!
//! What stays in the caller's process: `init`, `serve`, `help`, `docs` and `schema`, which read only
//! the registry the binary compiles in, and the commands Umbel registers for the command line alone
//! (the backups and restores, the stores' checks, `event-rebuild`, the plugin and skill tools), which
//! no surface of the server reaches, and `workspace-doctor`, which an operator needs most when the
//! host does not start ([`LOCAL`]). None of them runs a `loamos` command.
//!
//! [The host]: ../../docs/features/active/loam-os/loam-os.proposal.md#the-host

use std::fs::{File, OpenOptions, TryLockError};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use afd::{CommandError, CommandResult, failure};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Bytes;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use umbel::cli::{Forward, Forwarded};
use umbel::workspace::Layout;

/// The commands that run in the caller's process: `workspace-doctor`, which an operator needs most
/// when the host does not start, and the commands Umbel registers for the command line and not for
/// MCP, which no surface of the server reaches. A test holds the rest of this list to the sealed
/// host's registry, so a new one of Umbel's cannot be forwarded by mistake.
pub const LOCAL: [&str; 14] = [
    "event-rebuild",
    "person-page-serve",
    "plugin-check",
    "plugin-new",
    "skill-export",
    "store-backup",
    "store-check",
    "store-documents-hold",
    "store-records-eval",
    "store-records-reindex",
    "store-restore",
    "workspace-backup",
    "workspace-doctor",
    "workspace-restore",
];

/// How long a forwarded call may take, end to end. A compiled call's deadline is 25 s and
/// `run-wait` answers within 20 s, so this is only for a server that stopped answering.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(120);

/// The most of an answer a call reads: a bounded result is far smaller.
const ANSWER_MAX_BYTES: usize = 64 * 1024 * 1024;

/// How long `serve` waits for the host's lock, which a caller's check holds for an instant.
const LOCK_WAIT: Duration = Duration::from_secs(1);

/// The MCP version a call speaks: stateless, every request carrying its own `_meta`.
const PROTOCOL_VERSION: &str = "2026-07-28";

/// What a refusal says about starting the host.
pub const START_SUGGESTION: &str = "Start the host and retry: its service (launchctl kickstart gui/$(id -u)/dev.lushly.loam-os on macOS, systemctl --user start loam-os on Linux; docs/operations/loam-os-image.md sets them up), or loam-os --workspace <dir> serve --http in a terminal of its own.";

/// Where a serving host says it listens: `state/loamos/server.json` under the workspace's state.
pub fn server_file(state: &Path) -> PathBuf {
    state.join(crate::PLUGIN_ID).join("server.json")
}

/// The lock a serving host holds for as long as it lives: `state/loamos/host.lock`.
pub fn lock_file(state: &Path) -> PathBuf {
    state.join(crate::PLUGIN_ID).join("host.lock")
}

/// The host's lock, held until it drops (or the process ends, however it ends).
#[derive(Debug)]
pub struct HostLock {
    _file: File,
}

/// Take the host's lock of the workspace whose state is `state`, waiting a moment for a caller's
/// check to let it go: `None` while another host holds it. The lock's holder owns the
/// announcement, so one a killed host left behind is removed at once: until this host announces
/// its own, a caller finds none, and never sends the token to whatever took the old port.
///
/// # Errors
/// When the lock file cannot be made or locked, or a stale announcement cannot be removed.
pub fn lock_host(state: &Path) -> std::io::Result<Option<HostLock>> {
    let path = lock_file(state);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)?;
    let deadline = std::time::Instant::now() + LOCK_WAIT;
    loop {
        match file.try_lock() {
            Ok(()) => {
                let lock = HostLock { _file: file };
                match std::fs::remove_file(server_file(state)) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error),
                }
                return Ok(Some(lock));
            }
            Err(TryLockError::Error(error)) => return Err(error),
            Err(TryLockError::WouldBlock) if std::time::Instant::now() >= deadline => {
                return Ok(None);
            }
            Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
}

/// Whether a host holds the lock of the workspace whose state is `state`. A caller asks before it
/// sends the token anywhere, so a `server.json` a killed host left behind never sends it to
/// whatever took the port since. It makes nothing: with no lock file, no host has run.
///
/// # Errors
/// When the lock file is there and cannot be read or locked.
pub fn host_running(state: &Path) -> std::io::Result<bool> {
    let file = match OpenOptions::new().read(true).open(lock_file(state)) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    match file.try_lock_shared() {
        Ok(()) => {
            let _ = file.unlock();
            Ok(false)
        }
        Err(TryLockError::WouldBlock) => Ok(true),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

/// The contents of [`server_file`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Listening {
    /// The file's version, 1.
    pub v: u32,
    /// The address the server is bound to, a loopback one.
    pub address: SocketAddr,
    /// `http.path`, the MCP endpoint.
    pub path: String,
    /// The serving process.
    pub pid: u32,
}

/// The announcement of a serving host: [`server_file`] while it lives, removed when it drops, if
/// it is still this host's.
#[derive(Debug)]
pub struct Announced {
    file: PathBuf,
    text: String,
}

impl Drop for Announced {
    fn drop(&mut self) {
        if std::fs::read_to_string(&self.file).is_ok_and(|text| text == self.text) {
            let _ = std::fs::remove_file(&self.file);
        }
    }
}

/// Say that this process serves the workspace whose state is `state` at `address` and `path`:
/// written beside the file and renamed over it, so a caller never reads half of it.
///
/// # Errors
/// When the file cannot be written.
pub fn announce(state: &Path, address: SocketAddr, path: &str) -> std::io::Result<Announced> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let file = server_file(state);
    let listening = Listening {
        v: 1,
        address,
        path: path.to_owned(),
        pid: std::process::id(),
    };
    let text = serde_json::to_string(&listening).map_err(std::io::Error::other)?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let partial = file.with_extension(format!(
        "json.{}.{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let written = (|| {
        let mut out = File::create(&partial)?;
        out.write_all(text.as_bytes())?;
        out.sync_all()?;
        std::fs::rename(&partial, &file)
    })();
    if let Err(error) = written {
        let _ = std::fs::remove_file(&partial);
        return Err(error);
    }
    Ok(Announced { file, text })
}

/// Where the host serving the workspace whose state is `state` listens: `None` when no host has
/// said so, or what it said cannot be read or names no loopback address and absolute path, so
/// the token is never sent off this computer.
pub fn listening(state: &Path) -> Option<Listening> {
    let text = std::fs::read_to_string(server_file(state)).ok()?;
    serde_json::from_str::<Listening>(&text)
        .ok()
        .filter(|listening| {
            listening.v == 1
                && listening.address.ip().is_loopback()
                && listening.path.starts_with('/')
        })
}

/// The command line's [`Forward`]: every command but the [`LOCAL`] ones, to the running host.
#[derive(Debug, Clone)]
pub struct Forwarder {
    timeout: Duration,
}

impl Default for Forwarder {
    fn default() -> Self {
        Self {
            timeout: CALL_TIMEOUT,
        }
    }
}

impl Forwarder {
    /// A forwarder whose calls may take at most `timeout`.
    #[must_use]
    pub fn with_timeout(timeout: Duration) -> Self {
        Self { timeout }
    }
}

impl Forward for Forwarder {
    fn forwards(&self, command: &str) -> bool {
        !LOCAL.contains(&command)
    }

    fn call<'a>(
        &'a self,
        workspace: &'a Path,
        command: &'a str,
        input: Value,
        confirmed: bool,
    ) -> Forwarded<'a, CommandResult<Value>> {
        Box::pin(async move {
            let mut arguments = json!({ "command": command, "input": input });
            if confirmed {
                // `--yes`: the acknowledgement `mcp.confirmations = "enforce"` takes.
                arguments["confirm"] = json!(true);
            }
            match self.send(workspace, "afd-call", arguments).await {
                Ok(value) => serde_json::from_value::<CommandResult<Value>>(value.clone())
                    .unwrap_or_else(|_| failure(*not_a_result(&value))),
                Err(error) => failure(*error),
            }
        })
    }

    fn batch<'a>(
        &'a self,
        workspace: &'a Path,
        request: Value,
    ) -> Forwarded<'a, Result<Value, CommandResult<Value>>> {
        Box::pin(async move {
            self.send(workspace, "afd-batch", request)
                .await
                .map_err(|error| failure(*error))
        })
    }
}

/// A refusal, boxed: a `CommandError` is large.
type Refused = Box<CommandError>;

impl Forwarder {
    /// `tool` with `arguments` on the host serving `workspace`: the result it carries.
    async fn send(&self, workspace: &Path, tool: &str, arguments: Value) -> Result<Value, Refused> {
        let layout = Layout::new(workspace);
        let state = layout.state_dir();
        // The lock first: only the host holding it may have written the announcement.
        match host_running(&state) {
            Ok(true) => {}
            Ok(false) => {
                let stopped = if server_file(&state).exists() {
                    format!(
                        ": the host that wrote {} has stopped",
                        server_file(&state).display()
                    )
                } else {
                    String::new()
                };
                return Err(not_running(format!(
                    "No loam-os host holds {}, so none serves the workspace at {}{stopped}",
                    lock_file(&state).display(),
                    workspace.display()
                )));
            }
            Err(error) => {
                return Err(not_running(format!(
                    "{} cannot be checked ({error}), so no call is sent",
                    lock_file(&state).display()
                )));
            }
        }
        let Some(listening) = listening(&state) else {
            return Err(Box::new(
                CommandError::new(
                    "SERVICE_UNAVAILABLE",
                    format!(
                        "A loam-os host holds {} but {} names no loopback address it listens on: it is still starting or stopping, or it serves over stdio, TLS or a hosted mode, which the command line cannot reach",
                        lock_file(&state).display(),
                        server_file(&state).display()
                    ),
                )
                .with_suggestion("Retry in a moment if the host is starting. Otherwise call it over MCP, or run it as the service does: serve --http in auth.mode = \"none\".")
                .with_retryable(true),
            ));
        };
        let token = std::fs::read_to_string(layout.http_token())
            .map(|token| token.trim().to_owned())
            .map_err(|error| {
                unauthorized(format!(
                    "The host's token {} cannot be read: {error}",
                    layout.http_token().display()
                ))
            })?;
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": tool,
                "arguments": arguments,
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {},
                },
            },
        });
        // Built before connecting: a request that cannot be formed has sent nothing.
        let request = hyper::Request::post(listening.path.as_str())
            .header("host", listening.address.to_string())
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("authorization", format!("Bearer {token}"))
            .header("mcp-protocol-version", PROTOCOL_VERSION)
            .header("mcp-method", "tools/call")
            .header("mcp-name", tool)
            .body(Full::new(Bytes::from(body.to_string())))
            .map_err(|error| {
                unauthorized(format!(
                    "No request can be formed from the token in {} and the path in {} ({error})",
                    layout.http_token().display(),
                    server_file(&state).display()
                ))
            })?;
        let stream = tokio::time::timeout(
            Duration::from_secs(5),
            tokio::net::TcpStream::connect(listening.address),
        )
        .await
        .map_err(|_| {
            not_running(format!(
                "Nothing answered at {} within 5 s, where {} says the host listens",
                listening.address,
                server_file(&state).display()
            ))
        })?
        .map_err(|error| {
            not_running(format!(
                "Nothing answers at {}, where {} says the host listens ({error})",
                listening.address,
                server_file(&state).display()
            ))
        })?;
        let (status, text) =
            tokio::time::timeout(self.timeout, exchange(stream, listening.address, request))
                .await
                .map_err(|_| {
                    lost(&format!(
                        "the host at {} did not answer within {} s",
                        listening.address,
                        self.timeout.as_secs()
                    ))
                })??;
        if status == 401 {
            return Err(Box::new(
                CommandError::new(
                    "UNAUTHORIZED",
                    format!(
                        "The host at {} refused the token in {}",
                        listening.address,
                        layout.http_token().display()
                    ),
                )
                .with_suggestion("The token changed since the host started: restart the host's service so it reads the token again, and check --workspace names the host's workspace.")
                .with_retryable(false),
            ));
        }
        if status != 200 {
            return Err(refused_by_http(status, &text, &listening));
        }
        let message = json_rpc(&text).ok_or_else(|| {
            lost(&format!(
                "the host at {} answered with no JSON-RPC message",
                listening.address
            ))
        })?;
        if let Some(error) = message.get("error") {
            return Err(Box::new(
                CommandError::new(
                    "JSON_RPC_ERROR",
                    format!(
                        "The host refused the request: {}",
                        error["message"].as_str().unwrap_or("no message")
                    ),
                )
                .with_suggestion("Run loam-os help to check the command and its input, then retry.")
                .with_retryable(false),
            ));
        }
        let result = &message["result"];
        result
            .get("structuredContent")
            .filter(|content| content.is_object())
            .cloned()
            .or_else(|| {
                result["content"][0]["text"]
                    .as_str()
                    .and_then(|text| serde_json::from_str::<Value>(text).ok())
            })
            .ok_or_else(|| not_a_result(result))
    }
}

/// One request and its whole answer, at most [`ANSWER_MAX_BYTES`]: the status and the body as
/// text.
async fn exchange(
    stream: tokio::net::TcpStream,
    address: SocketAddr,
    request: hyper::Request<Full<Bytes>>,
) -> Result<(u16, String), Refused> {
    let (mut sender, connection) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream))
            .await
            .map_err(|error| lost(&format!("the connection to {address} failed: {error}")))?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let response = sender
        .send_request(request)
        .await
        .map_err(|error| lost(&format!("the host at {address} did not answer: {error}")))?;
    let status = response.status().as_u16();
    let bytes = Limited::new(response.into_body(), ANSWER_MAX_BYTES)
        .collect()
        .await
        .map_err(|error| {
            lost(&format!(
                "the host at {address} broke off its answer, or sent more than {ANSWER_MAX_BYTES} bytes: {error}"
            ))
        })?
        .to_bytes();
    Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
}

/// The JSON-RPC response in a body: the body itself, or the first server-sent event's data that is
/// one (it has a `result` or an `error`).
fn json_rpc(text: &str) -> Option<Value> {
    let response = |value: &Value| value.get("result").is_some() || value.get("error").is_some();
    serde_json::from_str::<Value>(text)
        .ok()
        .filter(response)
        .or_else(|| {
            text.lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .filter_map(|data| serde_json::from_str::<Value>(data.trim()).ok())
                .find(response)
        })
}

/// No host answers: nothing was sent, so the caller may retry once one does.
fn not_running(message: String) -> Refused {
    Box::new(
        CommandError::new("SERVICE_UNAVAILABLE", message)
            .with_suggestion(START_SUGGESTION)
            .with_retryable(true),
    )
}

/// The caller cannot present the host's token: nothing was sent.
fn unauthorized(message: String) -> Refused {
    Box::new(
        CommandError::new("UNAUTHORIZED", message)
            .with_suggestion("Run as the account that owns the workspace, which can read state/keys/http.token, and check --workspace names the host's workspace; the command line reaches a host only in auth.mode = \"none\".")
            .with_retryable(false),
    )
}

/// The request may have reached the host and no answer came back: the command may have run.
fn lost(reason: &str) -> Refused {
    Box::new(
        CommandError::new(
            "OUTCOME_UNKNOWN",
            format!("The call may have run on the host, but {reason}"),
        )
        .with_suggestion("Read what the call would have changed (machine-list, machine-get, run-get) before calling it again; host-status says whether the host answers.")
        .with_retryable(false),
    )
}

/// The host refused the request before any command ran (its Host check, its body limit, its rate
/// limit): Umbel's own code and suggestion when it gave them, else `HTTP_<status>`.
fn refused_by_http(status: u16, text: &str, listening: &Listening) -> Refused {
    let answer = serde_json::from_str::<Value>(text).unwrap_or(Value::Null);
    let code = answer["error"]
        .as_str()
        .map_or_else(|| format!("HTTP_{status}"), str::to_owned);
    let suggestion = answer["suggestion"].as_str().unwrap_or(
        "Check the workspace's http settings (path, allowed hosts, body limit), then retry.",
    );
    Box::new(
        CommandError::new(
            code,
            format!(
                "The host at {} refused the request with HTTP {status}",
                listening.address
            ),
        )
        .with_suggestion(suggestion)
        .with_retryable(status == 429 || (500..=599).contains(&status)),
    )
}

/// The host answered with a tool result that is not a command's result.
fn not_a_result(value: &Value) -> Refused {
    Box::new(
        CommandError::new(
            "TOOL_ERROR",
            format!("The host's answer is not a command result: {value}"),
        )
        .with_suggestion("Call the command over MCP, where the whole answer can be read.")
        .with_retryable(false),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_body_or_its_first_response_event_is_the_message() {
        assert_eq!(
            json_rpc(r#"{"id":1,"result":{}}"#),
            Some(json!({ "id": 1, "result": {} }))
        );
        assert_eq!(
            json_rpc(
                "data: {\"method\":\"note\"}\n\nevent: message\ndata: {\"id\":2,\"error\":{}}\n\n"
            ),
            Some(json!({ "id": 2, "error": {} }))
        );
        assert_eq!(json_rpc("nothing"), None);
        assert_eq!(json_rpc(r#"{"id":1}"#), None);
    }

    #[test]
    fn an_announcement_is_read_back_and_removed_when_it_drops() {
        let dir = tempfile::tempdir().unwrap();
        let address: SocketAddr = "127.0.0.1:7420".parse().unwrap();
        let announced = announce(dir.path(), address, "/mcp").unwrap();
        let read = listening(dir.path()).unwrap();
        assert_eq!(read.address, address);
        assert_eq!(read.path, "/mcp");
        assert_eq!(read.pid, std::process::id());
        drop(announced);
        assert!(listening(dir.path()).is_none());
        // Another host's announcement is never removed by this one's drop.
        let announced = announce(dir.path(), address, "/mcp").unwrap();
        std::fs::write(
            server_file(dir.path()),
            r#"{"v":1,"address":"127.0.0.1:1","path":"/mcp","pid":1}"#,
        )
        .unwrap();
        drop(announced);
        assert!(listening(dir.path()).is_some());
    }

    #[test]
    fn an_address_off_this_computer_or_a_relative_path_is_never_used() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(server_file(dir.path()).parent().unwrap()).unwrap();
        for text in [
            r#"{"v":1,"address":"192.0.2.1:7420","path":"/mcp","pid":1}"#,
            r#"{"v":1,"address":"127.0.0.1:7420","path":"mcp","pid":1}"#,
            r#"{"v":2,"address":"127.0.0.1:7420","path":"/mcp","pid":1}"#,
        ] {
            std::fs::write(server_file(dir.path()), text).unwrap();
            assert!(listening(dir.path()).is_none(), "{text}");
        }
    }

    #[test]
    fn one_host_holds_the_lock_and_a_caller_sees_it() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!host_running(dir.path()).unwrap());
        assert!(
            !lock_file(dir.path()).exists(),
            "a caller's check makes nothing"
        );
        // A killed host's announcement goes when the next host takes the lock.
        std::fs::create_dir_all(server_file(dir.path()).parent().unwrap()).unwrap();
        std::fs::write(
            server_file(dir.path()),
            r#"{"v":1,"address":"127.0.0.1:1","path":"/mcp","pid":1}"#,
        )
        .unwrap();
        let held = lock_host(dir.path()).unwrap().unwrap();
        assert!(!server_file(dir.path()).exists());
        assert!(host_running(dir.path()).unwrap());
        assert!(lock_host(dir.path()).unwrap().is_none());
        drop(held);
        assert!(!host_running(dir.path()).unwrap());
        assert!(lock_host(dir.path()).unwrap().is_some());
    }
}
