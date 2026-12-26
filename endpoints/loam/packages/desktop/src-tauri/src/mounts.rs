//! The desktop's mount transport (phase 6 specification, 10.3 and 10.4): a transport only, with no MCP logic
//! of its own but the MCP 2026-07-28 headers an `http` request needs, which `era` derives from the message
//! itself (phase 5 specification, 7.2). The webview names an instance; the address, the bearer and the command
//! line stay here, read from `mounts.json`, and never cross IPC, not even in an error, which is a bare code.
#[cfg(windows)]
#[path = "mounts_job.rs"]
mod job;
#[path = "mounts_limits.rs"]
mod limits;
#[path = "mounts_owner.rs"]
mod owner;
#[path = "mounts_proof.rs"]
mod proof;
#[path = "mounts_subscriptions.rs"]
mod subscriptions;

#[cfg(windows)]
use job::{JobObject, assign_kill_on_close_job, resume_process_threads};

#[cfg(test)]
use proof::verify_proof_header;
use proof::{
    LoopbackTarget, PROOF_TIMEOUT, VerifiedConn, close_verified_http, connect_and_verify,
    loopback_target, send_verified_http,
};
#[allow(unused_imports)]
pub(crate) use proof::{
    VerifiedProbeError, compute_proof, probe_unauthenticated_mcp_bounded, probe_verified_mcp,
    verify_proof,
};

pub use limits::{CALL_REQUEST_MAX, REQUEST_MAX, RESOURCE_RESPONSE_MAX, RESPONSE_MAX};
pub(crate) use limits::{request_max, response_max};
#[cfg(windows)]
pub(crate) use owner::handle_owner_only;
#[cfg(all(test, windows))]
pub(crate) use owner::open_owner_only_read;
pub use owner::{Unread, file_owner_only, owner_only, permissions, read_owner_only};

use crate::desktop_state::hex64;
use crate::models::{KeychainRef, key_shaped, keychain_name};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, oneshot};

/// Open handles per instance: enough for the kernel's reconnects, too few to spawn without bound.
pub const HANDLES_PER_INSTANCE: usize = 4;
/// How long a request waits for its answer.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(120);
/// `SIGTERM`, then this long, then `SIGKILL` (10.4).
#[cfg_attr(not(unix), allow(dead_code))]
const TERMINATE_GRACE: Duration = Duration::from_secs(5);

pub const UNREACHABLE: &str = "MOUNT_UNREACHABLE";
pub const UNAUTHORIZED: &str = "MOUNT_UNAUTHORIZED";
pub const RESULT_INVALID: &str = "MOUNT_RESULT_INVALID";
pub const INSTANCE_UNKNOWN: &str = "INSTANCE_UNKNOWN";
pub const TOO_LARGE: &str = "REQUEST_TOO_LARGE";
pub const LIMIT: &str = "MOUNT_LIMIT";
pub const PERMISSIONS: &str = "DESKTOP_MOUNTS_PERMISSIONS";
pub const MOUNTS_INVALID: &str = "DESKTOP_MOUNTS_INVALID";
pub const KEYCHAIN_MISSING: &str = "MOUNT_KEYCHAIN_MISSING";

type Reply = Result<Value, &'static str>;
/// Each request awaiting its answer: either a normal JSON-RPC response bounded by [`response_max`],
/// or a modern `subscriptions/listen` waiting for `notifications/subscriptions/acknowledged`.
enum PendingKind {
    Response {
        sender: oneshot::Sender<Reply>,
        max: usize,
    },
    Listen {
        sender: oneshot::Sender<Reply>,
    },
}
type Pending = Arc<Mutex<HashMap<String, PendingKind>>>;

pub(super) type ToolHeaders = Mutex<HashMap<String, Vec<crate::era::ParamHeaderDecl>>>;
/// Where a server's notification goes: `notify::script` and the main webview.
pub type Notify = Arc<dyn Fn(u64, Value) + Send + Sync>;
type KeychainReader = Arc<dyn Fn(&str, &str) -> Option<String> + Send + Sync>;

/// One entry of `mounts.json`, as `loam deployment write --host desktop --mounts-out` or the
/// managed desktop materializer writes it.
#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub enum Access {
    Http(HttpAccess),
    Stdio(StdioAccess),
}

/// Phase 1's `{ instance, url, bearer? }`, extended for managed plugin engines with
/// `bearer_keychain` and `proof_key` (phase 5 no-terminal amendment, 5.2 and 5.3).
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HttpAccess {
    instance: String,
    url: String,
    bearer: Option<String>,
    bearer_keychain: Option<KeychainRef>,
    proof_key: Option<String>,
}

/// The desktop's `{ instance, transport: 'stdio', command, cwd? }` (10.4).
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StdioAccess {
    instance: String,
    transport: String,
    command: Vec<String>,
    cwd: Option<String>,
}

impl Access {
    fn instance(&self) -> &str {
        match self {
            Self::Http(HttpAccess { instance, .. }) | Self::Stdio(StdioAccess { instance, .. }) => {
                instance
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    mounts: Vec<Access>,
    /// The deployer's `[host] inbound` (10.8, D137), which `deployment write --host desktop` always writes. Absent,
    /// the endpoint is off: it is served only from a file that says so.
    #[serde(default)]
    inbound: bool,
}

/// What `mounts.json` says: the instances, and whether the inbound endpoint is on (10.8).
pub struct Deployed {
    pub mounts: Vec<Access>,
    pub inbound: bool,
}

/// `mounts.json`, or a code: none at `path` mounts nothing; one others can read is refused (10.3).
pub fn read(path: &Path) -> Result<Vec<Access>, &'static str> {
    read_deployed(path).map(|deployed| deployed.mounts)
}

fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let bare = host
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(host);
    bare.parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

/// Only `https://` URLs, or plain `http://` URLs targeting loopback (`localhost`, `127.0.0.0/8`, `[::1]`),
/// are admitted for mounted HTTP instances, so a bearer is never transmitted in plaintext off loopback (#3862).
fn mount_url_allowed(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    match parsed.scheme() {
        "https" => parsed.host_str().is_some_and(|host| !host.is_empty()),
        "http" => parsed.host_str().is_some_and(is_loopback_host),
        _ => false,
    }
}

/// `mounts.json` whole: none at `path` mounts nothing and serves nothing inbound, and one refused serves nothing
/// either, so the endpoint fails closed (10.8).
pub fn read_deployed(path: &Path) -> Result<Deployed, &'static str> {
    let bytes = match read_owner_only(path, REQUEST_MAX) {
        Ok(bytes) => bytes,
        Err(Unread::Missing) => {
            return Ok(Deployed {
                mounts: Vec::new(),
                inbound: false,
            });
        }
        Err(Unread::Denied) => return Err(PERMISSIONS),
        Err(Unread::TooLarge) => return Err(MOUNTS_INVALID),
    };
    let file: File = serde_json::from_slice(&bytes).map_err(|_| MOUNTS_INVALID)?;
    let mut seen = std::collections::HashSet::new();
    for entry in &file.mounts {
        if !seen.insert(entry.instance()) {
            return Err(MOUNTS_INVALID);
        }
        match entry {
            Access::Http(HttpAccess {
                url,
                bearer,
                bearer_keychain,
                proof_key,
                ..
            }) => {
                if !mount_url_allowed(url) {
                    return Err(MOUNTS_INVALID);
                }
                if bearer.is_some() && bearer_keychain.is_some() {
                    return Err(MOUNTS_INVALID);
                }
                if bearer_keychain.is_some() && proof_key.is_none() {
                    return Err(MOUNTS_INVALID);
                }
                if let Some(kc) = bearer_keychain
                    && (!keychain_name(&kc.keychain) || !keychain_name(&kc.account))
                {
                    return Err(MOUNTS_INVALID);
                }
                if let Some(proof) = proof_key
                    && (!hex64(proof) || loopback_target(url).is_none())
                {
                    return Err(MOUNTS_INVALID);
                }
            }
            Access::Stdio(StdioAccess {
                transport, command, ..
            }) => {
                if transport != "stdio" || command.first().is_none_or(String::is_empty) {
                    return Err(MOUNTS_INVALID);
                }
            }
        }
    }
    Ok(Deployed {
        mounts: file.mounts,
        inbound: file.inbound,
    })
}

enum HttpTransport {
    /// Plain HTTP/HTTPS mount without `proof_key` (CLI `deployment write` path).
    Plain {
        client: reqwest::Client,
        /// Long-lived SSE subscription client (connect timeout only, no total response timeout).
        stream_client: reqwest::Client,
        url: String,
    },
    /// Loopback HTTP/1.1 mount whose bearer-bearing requests are bound to a `proof_key`-verified
    /// TCP connection; any new TCP connection must pass a fresh `/health` proof first (5.2).
    Verified {
        target: LoopbackTarget,
        proof_key: String,
        proof_timeout: Duration,
        conn: Mutex<Option<VerifiedConn>>,
    },
}

struct StdioChild {
    child: Child,
    #[cfg(windows)]
    job: Option<JobObject>,
}

// Each lives in an Arc, one per open handle, so the size of the larger variant costs nothing worth boxing.
#[allow(clippy::large_enum_variant)]
enum Connection {
    Http {
        handle: u64,
        transport: HttpTransport,
        bearer: StdRwLock<Option<String>>,
        session: Mutex<Option<String>>,
        tool_headers: ToolHeaders,
        subscriptions: subscriptions::ActiveHttpSubscriptions,
        notify: Notify,
    },
    Stdio {
        child: Mutex<StdioChild>,
        stdin: Mutex<ChildStdin>,
        pending: Pending,
        active_subscriptions: subscriptions::ActiveStdioSubscriptions,
        /// Set when the reader has stopped: every call after it fails at once.
        closed: Arc<AtomicBool>,
    },
}

enum Slot {
    Opening,
    Open(Arc<Connection>),
}

struct Open {
    instance: String,
    slot: Slot,
}

#[derive(Default)]
struct OpenState {
    handles: HashMap<u64, Open>,
    /// Monotonic per-instance credential generation incremented on every [`Mounts::refresh_bearer`];
    /// an in-flight `Slot::Opening` started before a rotation is rejected on commit so no revoked
    /// bearer can ever be published.
    bearer_generations: HashMap<String, u64>,
}

/// Releases an in-flight `Slot::Opening` reservation if `open` returns an error or is cancelled.
struct OpeningGuard<'a> {
    open: &'a StdMutex<OpenState>,
    handle: u64,
    armed: bool,
}

impl Drop for OpeningGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            let mut open = self.open.lock().expect("mounts open");
            if matches!(
                open.handles.get(&self.handle).map(|held| &held.slot),
                Some(Slot::Opening)
            ) {
                open.handles.remove(&self.handle);
            }
        }
    }
}

/// Every instance `mounts.json` lists, and the connections the webview holds open.
///
/// Kept as a process singleton whose configured entries live behind an `RwLock` so managed-mode
/// reloads and plugin mutations can update configuration in place without dropping open mount
/// handles or live `stdio` children (phase 5 no-terminal amendment, 9.2).
///
/// Lock order: whenever both locks are needed (`Mounts::open`), `entries` is ALWAYS acquired before
/// `open`, and both are dropped before any `.await`.
pub struct Mounts {
    entries: StdRwLock<Result<Vec<Access>, &'static str>>,
    next: AtomicU64,
    open: StdMutex<OpenState>,
    keychain_reader: KeychainReader,
    proof_timeout: Duration,
}

impl Mounts {
    pub fn new(entries: Result<Vec<Access>, &'static str>) -> Self {
        Self::with_keychain_reader(entries, Arc::new(crate::keychain::read))
    }

    pub fn with_keychain_reader(
        entries: Result<Vec<Access>, &'static str>,
        keychain_reader: KeychainReader,
    ) -> Self {
        Self {
            entries: StdRwLock::new(entries),
            next: AtomicU64::new(1),
            open: StdMutex::new(OpenState::default()),
            keychain_reader,
            proof_timeout: PROOF_TIMEOUT,
        }
    }

    #[cfg(test)]
    fn with_test_config(
        entries: Result<Vec<Access>, &'static str>,
        keychain_reader: KeychainReader,
        proof_timeout: Duration,
    ) -> Self {
        Self {
            entries: StdRwLock::new(entries),
            next: AtomicU64::new(1),
            open: StdMutex::new(OpenState::default()),
            keychain_reader,
            proof_timeout,
        }
    }

    /// Replaces the mount entries in place without disturbing already-open handles (amendment 9.2).
    /// Subsequent [`Mounts::open`] calls observe the new configuration.
    pub fn update_entries(&self, entries: Result<Vec<Access>, &'static str>) {
        *self
            .entries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = entries;
    }

    /// Updates the bearer token on every currently open `Http` handle for `instance` in place
    /// without dropping the handle, and invalidates any in-flight `Slot::Opening` for `instance`
    /// so no concurrent `open` can publish a revoked credential (amendment 7.4).
    pub fn refresh_bearer(&self, instance: &str, new_bearer: Option<String>) {
        let connections: Vec<Arc<Connection>> = {
            let mut open = self.open.lock().expect("mounts open");
            let generation = open
                .bearer_generations
                .entry(instance.to_owned())
                .or_insert(0);
            *generation = generation.wrapping_add(1);
            open.handles
                .values()
                .filter(|held| held.instance == instance)
                .filter_map(|held| match &held.slot {
                    Slot::Open(connection) => Some(connection.clone()),
                    Slot::Opening => None,
                })
                .collect()
        };
        for connection in connections {
            if let Connection::Http {
                handle,
                bearer,
                subscriptions,
                notify,
                ..
            } = connection.as_ref()
            {
                *bearer
                    .write()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = new_bearer.clone();
                subscriptions::cancel_all_http_subscriptions(
                    subscriptions,
                    Some((*handle, notify)),
                    false,
                    true,
                );
            }
        }
    }

    /// Closes every open handle (and cancels any in-flight `Slot::Opening`) for `instance`, leaving
    /// other instances' handles untouched (amendment 7.3 & 7.4).
    pub async fn close_instance(&self, instance: &str) {
        let matching: Vec<Arc<Connection>> = {
            let mut open = self.open.lock().expect("mounts open");
            let handles: Vec<u64> = open
                .handles
                .iter()
                .filter(|(_, held)| held.instance == instance)
                .map(|(handle, _)| *handle)
                .collect();
            handles
                .into_iter()
                .filter_map(|handle| match open.handles.remove(&handle)?.slot {
                    Slot::Open(connection) => Some(connection),
                    Slot::Opening => None,
                })
                .collect()
        };
        futures_util::future::join_all(matching.iter().map(|connection| close(connection))).await;
    }

    /// `mount_open`: a handle for `instance`, or a code.
    pub async fn open(&self, instance: &str, notify: Notify) -> Result<u64, &'static str> {
        // Acquire `entries` then `open` together so a concurrent `update_entries` + `close_instance`
        // cannot remove `instance` in the gap between lookup and slot reservation. Both locks are
        // released before any async proof check or blocking keychain read.
        let (entry, handle, reserved_gen) = {
            let guard = self
                .entries
                .read()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let entries = guard.as_ref().map_err(|code| *code)?;
            let entry = entries
                .iter()
                .find(|entry| entry.instance() == instance)
                .ok_or(INSTANCE_UNKNOWN)?
                .clone();
            let mut open = self.open.lock().expect("mounts open");
            if open
                .handles
                .values()
                .filter(|held| held.instance == instance)
                .count()
                >= HANDLES_PER_INSTANCE
            {
                return Err(LIMIT);
            }
            // Handles stay well inside JavaScript's safe integers.
            let handle = self.next.fetch_add(1, Ordering::Relaxed);
            let reserved_gen = open.bearer_generations.get(instance).copied().unwrap_or(0);
            open.handles.insert(
                handle,
                Open {
                    instance: instance.to_owned(),
                    slot: Slot::Opening,
                },
            );
            (entry, handle, reserved_gen)
        };
        let mut guard = OpeningGuard {
            open: &self.open,
            handle,
            armed: true,
        };
        let connection = match &entry {
            Access::Http(HttpAccess {
                url,
                bearer,
                bearer_keychain,
                proof_key,
                ..
            }) => {
                // Defensive checks in case `Mounts::new` was constructed without `read_deployed`.
                if !mount_url_allowed(url)
                    || (bearer.is_some() && bearer_keychain.is_some())
                    || (bearer_keychain.is_some() && proof_key.is_none())
                {
                    return Err(MOUNTS_INVALID);
                }
                // Pre-bearer server identity verification runs BEFORE resolving or transmitting
                // any bearer token, and binds subsequent authenticated requests to the verified
                // TCP connection (amendment 5.2).
                let transport = match proof_key {
                    Some(proof) => {
                        let target = loopback_target(url).ok_or(UNREACHABLE)?;
                        let verified =
                            connect_and_verify(&target, proof, self.proof_timeout).await?;
                        HttpTransport::Verified {
                            target,
                            proof_key: proof.clone(),
                            proof_timeout: self.proof_timeout,
                            conn: Mutex::new(Some(verified)),
                        }
                    }
                    None => HttpTransport::Plain {
                        client: reqwest::Client::builder()
                            .redirect(reqwest::redirect::Policy::none())
                            .no_proxy()
                            .timeout(ANSWER_TIMEOUT)
                            .build()
                            .map_err(|_| UNREACHABLE)?,
                        stream_client: reqwest::Client::builder()
                            .redirect(reqwest::redirect::Policy::none())
                            .no_proxy()
                            .connect_timeout(subscriptions::STREAM_CONNECT_TIMEOUT)
                            .build()
                            .map_err(|_| UNREACHABLE)?,
                        url: url.clone(),
                    },
                };
                let resolved_bearer = match bearer_keychain {
                    Some(KeychainRef { keychain, account }) => {
                        if !keychain_name(keychain) || !keychain_name(account) {
                            return Err(KEYCHAIN_MISSING);
                        }
                        let reader = self.keychain_reader.clone();
                        let service = keychain.clone();
                        let account = account.clone();
                        let found = tokio::task::spawn_blocking(move || reader(&service, &account))
                            .await
                            .map_err(|_| KEYCHAIN_MISSING)?
                            .ok_or(KEYCHAIN_MISSING)?;
                        if !key_shaped(&found) {
                            return Err(KEYCHAIN_MISSING);
                        }
                        Some(found)
                    }
                    None => bearer.clone(),
                };
                Connection::Http {
                    handle,
                    transport,
                    bearer: StdRwLock::new(resolved_bearer),
                    session: Mutex::new(None),
                    tool_headers: Mutex::new(HashMap::new()),
                    subscriptions: Arc::default(),
                    notify,
                }
            }
            Access::Stdio(StdioAccess { command, cwd, .. }) => {
                spawn(handle, command, cwd.as_deref(), notify)?
            }
        };
        let connection = Arc::new(connection);
        let committed = {
            let mut open = self.open.lock().expect("mounts open");
            let current_gen = open.bearer_generations.get(instance).copied().unwrap_or(0);
            if current_gen != reserved_gen {
                open.handles.remove(&handle);
                false
            } else if let Some(held) = open.handles.get_mut(&handle)
                && matches!(held.slot, Slot::Opening)
            {
                held.slot = Slot::Open(connection.clone());
                true
            } else {
                false
            }
        };
        guard.armed = false;
        if !committed {
            // `close_all`, `close_instance`, or `refresh_bearer` invalidated this opening slot.
            let _ = close(&connection).await;
            return Err(UNREACHABLE);
        }
        Ok(handle)
    }

    /// `mount_send`: one message; a request's answer, or `null` for a notification.
    pub async fn send(
        &self,
        handle: u64,
        message: Value,
        notify: Notify,
    ) -> Result<Value, &'static str> {
        let encoded = serde_json::to_vec(&message).map_err(|_| RESULT_INVALID)?;
        if encoded.len() > request_max(&message) {
            return Err(TOO_LARGE);
        }
        let connection = {
            let open = self.open.lock().expect("mounts open");
            match open.handles.get(&handle).map(|held| &held.slot) {
                Some(Slot::Open(connection)) => connection.clone(),
                _ => return Err(UNREACHABLE),
            }
        };
        match connection.as_ref() {
            Connection::Stdio {
                child,
                stdin,
                pending,
                active_subscriptions,
                closed,
            } => {
                send_stdio(
                    child,
                    stdin,
                    pending,
                    active_subscriptions,
                    closed,
                    &message,
                    &encoded,
                )
                .await
            }
            Connection::Http {
                transport,
                bearer,
                session,
                tool_headers,
                subscriptions,
                ..
            } => {
                if let Some(id_key) = subscriptions::cancelled_request_id(&message) {
                    subscriptions::cancel_http_subscription(subscriptions, &id_key);
                    return Ok(Value::Null);
                }
                if subscriptions::is_subscriptions_listen(&message) {
                    return match transport {
                        HttpTransport::Plain {
                            stream_client, url, ..
                        } => {
                            subscriptions::listen_http_plain(
                                handle,
                                stream_client,
                                url,
                                bearer,
                                subscriptions,
                                &message,
                                encoded,
                                ANSWER_TIMEOUT,
                                notify,
                            )
                            .await
                        }
                        HttpTransport::Verified {
                            target,
                            proof_key,
                            proof_timeout,
                            ..
                        } => {
                            subscriptions::listen_http_verified(
                                handle,
                                target,
                                proof_key,
                                *proof_timeout,
                                bearer,
                                subscriptions,
                                &message,
                                encoded,
                                ANSWER_TIMEOUT,
                                notify,
                            )
                            .await
                        }
                    };
                }
                let current_bearer = bearer
                    .read()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                match transport {
                    HttpTransport::Plain { client, url, .. } => {
                        send_http(
                            handle,
                            client,
                            url,
                            current_bearer.as_deref(),
                            session,
                            tool_headers,
                            &message,
                            encoded,
                            notify,
                        )
                        .await
                    }
                    HttpTransport::Verified {
                        target,
                        proof_key,
                        proof_timeout,
                        conn,
                    } => {
                        send_verified_http(
                            handle,
                            target,
                            proof_key,
                            *proof_timeout,
                            conn,
                            current_bearer.as_deref(),
                            session,
                            tool_headers,
                            &message,
                            encoded,
                            notify,
                        )
                        .await
                    }
                }
            }
        }
    }

    /// `mount_close`: for `http` the session's `DELETE`, for `stdio` `SIGTERM` then `SIGKILL`.
    pub async fn close(&self, handle: u64) -> Result<(), &'static str> {
        let Some(held) = self
            .open
            .lock()
            .expect("mounts open")
            .handles
            .remove(&handle)
        else {
            return Ok(());
        };
        match held.slot {
            Slot::Open(connection) => close(&connection).await,
            Slot::Opening => Ok(()),
        }
    }

    /// Every connection, when the app exits: no child outlives it.
    pub async fn close_all(&self) {
        let all: Vec<_> = self
            .open
            .lock()
            .expect("mounts open")
            .handles
            .drain()
            .filter_map(|(_, held)| match held.slot {
                Slot::Open(connection) => Some(connection),
                Slot::Opening => None,
            })
            .collect();
        futures_util::future::join_all(all.iter().map(|connection| close(connection))).await;
    }
}

/// The variables a `stdio` mount's process keeps from the app's environment on every platform: `PATH`,
/// `HOME` and the platform's minimum (10.4).
const CHILD_ENV: [&str; 13] = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "PATHEXT",
    "APPDATA",
    "LOCALAPPDATA",
    "ComSpec",
];

/// Kept on Windows alone: without them a child that touches the shell's caches expands
/// `%SystemDrive%\ProgramData` literally and writes a folder of that name into its working directory
/// (#3947). Elsewhere they are no platform's minimum, so they stay out.
#[cfg(windows)]
const WINDOWS_CHILD_ENV: [&str; 2] = ["SystemDrive", "ProgramData"];

/// Every variable a `stdio` mount's process keeps, on this platform.
pub(crate) fn child_env() -> impl Iterator<Item = &'static str> {
    let keys = CHILD_ENV.into_iter();
    #[cfg(windows)]
    let keys = keys.chain(WINDOWS_CHILD_ENV);
    keys
}

fn spawn(
    handle: u64,
    command: &[String],
    cwd: Option<&str>,
    notify: Notify,
) -> Result<Connection, &'static str> {
    let mut builder = Command::new(&command[0]);
    builder
        .args(&command[1..])
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // The app's log.
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    // A clean environment but `PATH`, `HOME` and the platform's minimum (10.4).
    for key in child_env() {
        if let Some(value) = std::env::var_os(key) {
            builder.env(key, value);
        }
    }
    if let Some(cwd) = cwd {
        builder.current_dir(cwd);
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::CREATE_SUSPENDED;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // Start suspended so no child code can spawn grandchildren before job assignment (#3860).
        builder.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
    // A group of its own, so stopping it stops what it started too (a wrapper's server, `npx`'s child).
    #[cfg(unix)]
    builder.process_group(0);
    let mut child = builder.spawn().map_err(|_| UNREACHABLE)?;
    // On Windows, assign the suspended child to a kill-on-close job before resuming its thread (#3860).
    #[cfg(windows)]
    let job = match assign_kill_on_close_job(&child) {
        Ok(job) => {
            if let Err(code) = resume_process_threads(child.id()) {
                drop(job);
                let _ = child.start_kill();
                return Err(code);
            }
            Some(job)
        }
        Err(code) => {
            let _ = child.start_kill();
            return Err(code);
        }
    };
    let stdin = child.stdin.take().ok_or(UNREACHABLE)?;
    let stdout = child.stdout.take().ok_or(UNREACHABLE)?;
    let pending: Pending = Arc::default();
    let answers = pending.clone();
    let active_subscriptions: subscriptions::ActiveStdioSubscriptions = Arc::default();
    let live_subs = active_subscriptions.clone();
    let closed = Arc::new(AtomicBool::new(false));
    let stopped = closed.clone();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        loop {
            // One JSON-RPC message per line, each bounded: a child that never writes a newline cannot grow it. A line
            // past `RESPONSE_MAX` is read only as the answer to a request that may be that large (`resources/read`).
            let mut line = Vec::new();
            let mut limited = (&mut reader).take((RESOURCE_RESPONSE_MAX + 1) as u64);
            match limited.read_until(b'\n', &mut line).await {
                Ok(read) if read > 0 && read <= RESOURCE_RESPONSE_MAX => {}
                _ => break,
            }
            if line.iter().all(u8::is_ascii_whitespace) {
                continue;
            }
            let Ok(message) = serde_json::from_slice::<Value>(&line) else {
                break;
            };
            if let Some(id) = response_id(&message) {
                let mut waiting = answers.lock().await;
                let max_allowed = match waiting.get(&id) {
                    Some(PendingKind::Response { max, .. }) => *max,
                    _ => RESPONSE_MAX,
                };
                if line.len() > RESPONSE_MAX && line.len() > max_allowed {
                    break;
                }
                if let Some(kind) = waiting.remove(&id) {
                    let was_listen = matches!(kind, PendingKind::Listen { .. });
                    let sender = match kind {
                        PendingKind::Response { sender, .. } | PendingKind::Listen { sender } => {
                            sender
                        }
                    };
                    drop(waiting);
                    if was_listen {
                        live_subs.lock().await.remove(&id);
                    }
                    let _ = sender.send(Ok(message));
                } else {
                    drop(waiting);
                    if live_subs.lock().await.remove(&id) {
                        let graceful = message.get("result").is_some();
                        let id_val = message.get("id").cloned().unwrap_or(Value::Null);
                        notify(
                            handle,
                            subscriptions::subscription_closed_notification(id_val, graceful),
                        );
                    }
                }
            } else if line.len() > RESPONSE_MAX {
                break;
            } else if subscriptions::is_server_notification(&message) {
                if let Some(sub_id) = subscriptions::ack_subscription_id(&message).cloned() {
                    let sub_key = sub_id.to_string();
                    let mut waiting = answers.lock().await;
                    if matches!(waiting.get(&sub_key), Some(PendingKind::Listen { .. }))
                        && let Some(PendingKind::Listen { sender }) = waiting.remove(&sub_key)
                    {
                        drop(waiting);
                        let ack_params = message.get("params").cloned().unwrap_or(Value::Null);
                        let _ = sender.send(Ok(subscriptions::synthetic_ack_response(
                            &sub_id,
                            &ack_params,
                        )));
                        continue;
                    }
                }
                notify(handle, message);
            }
            // A server-to-client request is dropped, as the relay drops it (8.1).
        }
        // The child is gone, or spoke out of frame: its calls fail at once, retryable. The flag is set before the
        // drain, so a call that registers after the drain sees it.
        stopped.store(true, Ordering::SeqCst);
        for (_, kind) in answers.lock().await.drain() {
            let sender = match kind {
                PendingKind::Response { sender, .. } | PendingKind::Listen { sender } => sender,
            };
            let _ = sender.send(Err(UNREACHABLE));
        }
        live_subs.lock().await.clear();
        notify(handle, subscriptions::mount_closed_notification());
    });
    Ok(Connection::Stdio {
        child: Mutex::new(StdioChild {
            child,
            #[cfg(windows)]
            job,
        }),
        stdin: Mutex::new(stdin),
        pending,
        active_subscriptions,
        closed,
    })
}

async fn send_stdio(
    child: &Mutex<StdioChild>,
    stdin: &Mutex<ChildStdin>,
    pending: &Pending,
    active_subscriptions: &subscriptions::ActiveStdioSubscriptions,
    closed: &AtomicBool,
    message: &Value,
    encoded: &[u8],
) -> Result<Value, &'static str> {
    if closed.load(Ordering::SeqCst) {
        return Err(UNREACHABLE);
    }
    if child
        .lock()
        .await
        .child
        .try_wait()
        .map_err(|_| UNREACHABLE)?
        .is_some()
    {
        return Err(UNREACHABLE);
    }
    if let Some(cancel_key) = subscriptions::cancelled_request_id(message) {
        active_subscriptions.lock().await.remove(&cancel_key);
        let mut waiting = pending.lock().await;
        if matches!(waiting.get(&cancel_key), Some(PendingKind::Listen { .. }))
            && let Some(PendingKind::Listen { sender }) = waiting.remove(&cancel_key)
        {
            let _ = sender.send(Err(UNREACHABLE));
        }
    }
    let is_listen = subscriptions::is_subscriptions_listen(message);
    let id = message
        .get("id")
        .filter(|_| message.get("method").is_some())
        .map(Value::to_string);
    if is_listen {
        let Some(id_key) = id.as_ref() else {
            return Err(RESULT_INVALID);
        };
        let mut subs = active_subscriptions.lock().await;
        if subs.len() >= subscriptions::SUBSCRIPTIONS_PER_HANDLE {
            return Err(LIMIT);
        }
        if !subs.insert(id_key.clone()) {
            return Err(RESULT_INVALID);
        }
    }
    let (sender, receiver) = oneshot::channel();
    if let Some(id) = &id {
        let entry = if is_listen {
            PendingKind::Listen { sender }
        } else {
            PendingKind::Response {
                sender,
                max: response_max(message),
            }
        };
        pending.lock().await.insert(id.clone(), entry);
        // The reader may have stopped, and drained, between the check above and the insert.
        if closed.load(Ordering::SeqCst) {
            pending.lock().await.remove(id);
            if is_listen {
                active_subscriptions.lock().await.remove(id);
            }
            return Err(UNREACHABLE);
        }
    }
    let written = async {
        let mut writer = stdin.lock().await;
        writer.write_all(encoded).await?;
        writer.write_all(b"\n").await?;
        writer.flush().await
    }
    .await;
    if written.is_err() {
        if let Some(id) = &id {
            pending.lock().await.remove(id);
            if is_listen {
                active_subscriptions.lock().await.remove(id);
            }
        }
        return Err(UNREACHABLE);
    }
    let Some(id) = id else { return Ok(Value::Null) };
    let answer = tokio::time::timeout(ANSWER_TIMEOUT, receiver).await;
    pending.lock().await.remove(&id);
    match answer {
        Ok(Ok(Ok(value))) => Ok(value),
        Ok(Ok(Err(err))) => {
            if is_listen {
                active_subscriptions.lock().await.remove(&id);
            }
            Err(err)
        }
        _ => {
            if is_listen {
                active_subscriptions.lock().await.remove(&id);
            }
            Err(UNREACHABLE)
        }
    }
}

/// Looks up cached `x-mcp-header` declarations for a `tools/call` request.
pub(super) async fn param_decls_for(
    message: &Value,
    tool_headers: &ToolHeaders,
) -> Option<Vec<crate::era::ParamHeaderDecl>> {
    if message.get("method").and_then(Value::as_str) != Some("tools/call") {
        return None;
    }
    let name = message
        .get("params")
        .and_then(|params| params.get("name"))
        .and_then(Value::as_str)?;
    tool_headers.lock().await.get(name).cloned()
}

/// Records `x-mcp-header` declarations (and excludes invalid SEP-2243 tools) when a modern
/// `tools/list` response arrives on either plain or verified HTTP.
pub(super) async fn record_if_tools_list(
    is_modern: bool,
    message: &Value,
    response: &mut Value,
    tool_headers: &ToolHeaders,
) {
    if is_modern && message.get("method").and_then(Value::as_str) == Some("tools/list") {
        crate::era::record_tools_list(&mut *tool_headers.lock().await, message, response);
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_http(
    handle: u64,
    client: &reqwest::Client,
    url: &str,
    bearer: Option<&str>,
    session: &Mutex<Option<String>>,
    tool_headers: &ToolHeaders,
    message: &Value,
    encoded: Vec<u8>,
    notify: Notify,
) -> Result<Value, &'static str> {
    // MCP 2026-07-28's headers, from the message itself (`era`) and any `x-mcp-header` declarations
    // cached from `tools/list`, for a request the page opened on that era; it is stateless, so it
    // carries no session (phase 5 specification, 7.2; #2137, #3583).
    let param_decls = param_decls_for(message, tool_headers).await;
    let modern = crate::era::headers_with_params(message, param_decls.as_deref())?;
    let is_modern = modern.is_some();
    let mut request = client
        .post(url)
        .header("Accept", "application/json, text/event-stream")
        .header("Content-Type", "application/json")
        .body(encoded);
    if let Some(bearer) = bearer {
        request = request.bearer_auth(bearer);
    }
    let held = if is_modern {
        None
    } else {
        session.lock().await.clone()
    };
    if let Some(id) = &held {
        request = request.header("Mcp-Session-Id", id);
    }
    for (name, value) in modern.into_iter().flatten() {
        request = request.header(name.as_ref(), value);
    }
    let response = request.send().await.map_err(|_| UNREACHABLE)?;
    let status = response.status();
    if status == 401 || status == 403 {
        return Err(UNAUTHORIZED);
    }
    if status == 413 {
        return Err(TOO_LARGE);
    }
    if status == 404 && held.is_some() {
        // The server forgot the session: the kernel's recovery reopens on its next discovery.
        *session.lock().await = None;
        return Err(UNREACHABLE);
    }
    if !status.is_success() {
        return Err(UNREACHABLE);
    }
    if message["method"] == "initialize"
        && let Some(id) = response.headers().get("Mcp-Session-Id")
    {
        let id = id.to_str().map_err(|_| RESULT_INVALID)?;
        if id.is_empty() || id.len() > 256 || !id.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
        {
            return Err(RESULT_INVALID);
        }
        *session.lock().await = Some(id.to_owned());
    }
    let content_type = response
        .headers()
        .get("Content-Type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let expects_answer = message.get("id").is_some() && message.get("method").is_some();
    let stream = content_type.starts_with("text/event-stream");
    if !stream && !content_type.is_empty() && !content_type.starts_with("application/json") {
        return Err(RESULT_INVALID);
    }
    let mut body = response.bytes_stream();
    let mut bytes = Vec::new();
    let mut read = 0usize;
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|_| UNREACHABLE)?;
        read += chunk.len();
        if read > response_max(message) {
            return Err(RESULT_INVALID);
        }
        bytes.extend_from_slice(&chunk);
        if stream {
            while let Some(event) = next_event(&mut bytes) {
                let Some(mut value) = event_data(&event)? else {
                    continue;
                };
                if response_id(&value).is_some() && value.get("id") == message.get("id") {
                    record_if_tools_list(is_modern, message, &mut value, tool_headers).await;
                    return Ok(value);
                }
                if subscriptions::is_server_notification(&value) {
                    notify(handle, value);
                }
            }
        }
    }
    if stream || bytes.iter().all(u8::is_ascii_whitespace) {
        return if expects_answer {
            Err(RESULT_INVALID)
        } else {
            Ok(Value::Null)
        };
    }
    let mut value: Value = serde_json::from_slice(&bytes).map_err(|_| RESULT_INVALID)?;
    if response_id(&value).is_some() && value.get("id") == message.get("id") {
        record_if_tools_list(is_modern, message, &mut value, tool_headers).await;
        Ok(value)
    } else {
        Err(RESULT_INVALID)
    }
}

/// One event of an event stream, removed from the front of `bytes`, or `None` until one is complete.
fn next_event(bytes: &mut Vec<u8>) -> Option<Vec<u8>> {
    let normalised = |bytes: &[u8]| -> Option<(usize, usize)> {
        let lf = bytes
            .windows(2)
            .position(|pair| pair == b"\n\n")
            .map(|at| (at, 2));
        let crlf = bytes
            .windows(4)
            .position(|quad| quad == b"\r\n\r\n")
            .map(|at| (at, 4));
        match (lf, crlf) {
            (Some(a), Some(b)) => Some(if a.0 <= b.0 { a } else { b }),
            (a, b) => a.or(b),
        }
    };
    let (at, separator) = normalised(bytes)?;
    let event: Vec<u8> = bytes.drain(..at + separator).collect();
    Some(event)
}

/// The JSON of an event's `data:` lines, joined; `None` for an event with no message: no data, or data that does not
/// start as a JSON object or array, such as a keep-alive's (#5929). Data that starts as one and does not parse is an error.
fn event_data(event: &[u8]) -> Result<Option<Value>, &'static str> {
    let text = std::str::from_utf8(event).map_err(|_| RESULT_INVALID)?;
    let data: Vec<&str> = text
        .lines()
        .filter_map(|line| {
            line.strip_prefix("data:")
                .map(|rest| rest.strip_prefix(' ').unwrap_or(rest))
        })
        .collect();
    let data = data.join("\n");
    if !data.trim_start().starts_with(['{', '[']) {
        return Ok(None);
    }
    serde_json::from_str(&data)
        .map(Some)
        .map_err(|_| RESULT_INVALID)
}

async fn close(connection: &Connection) -> Result<(), &'static str> {
    match connection {
        Connection::Http {
            transport,
            bearer,
            session,
            subscriptions,
            ..
        } => {
            subscriptions::cancel_all_http_subscriptions(subscriptions, None, true, false);
            if let Some(id) = session.lock().await.take() {
                let current_bearer = bearer
                    .read()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .clone();
                match transport {
                    HttpTransport::Plain { client, url, .. } => {
                        let mut request = client.delete(url).header("Mcp-Session-Id", id);
                        if let Some(bearer) = current_bearer.as_deref() {
                            request = request.bearer_auth(bearer);
                        }
                        let _ = request.send().await;
                    }
                    HttpTransport::Verified {
                        target,
                        proof_timeout,
                        conn,
                        ..
                    } => {
                        close_verified_http(
                            target,
                            *proof_timeout,
                            conn,
                            current_bearer.as_deref(),
                            &id,
                        )
                        .await;
                    }
                }
            }
            Ok(())
        }
        Connection::Stdio {
            child,
            active_subscriptions,
            ..
        } => {
            active_subscriptions.lock().await.clear();
            let mut stdio = child.lock().await;
            // On Windows, closing the kill-on-close job handle terminates the child and every surviving
            // grandchild immediately, even if the child itself already exited (#3860).
            #[cfg(windows)]
            drop(stdio.job.take());
            if stdio.child.try_wait().map_err(|_| UNREACHABLE)?.is_some() {
                return Ok(());
            }
            // `SIGTERM` to its group, then `SIGKILL` after the grace. On Windows, closing the job above
            // already terminated the tree and `kill` reaps the child handle.
            #[cfg(unix)]
            {
                // The group's id, kept: once `wait` reaps the leader, `child.id()` is gone, and a member that
                // ignored `SIGTERM` must still get `SIGKILL`. POSIX reuses no id while its group exists.
                let group = stdio.child.id().and_then(|id| i32::try_from(id).ok());
                signal_group(group, libc::SIGTERM);
                let exited = tokio::time::timeout(TERMINATE_GRACE, stdio.child.wait())
                    .await
                    .is_ok();
                signal_group(group, libc::SIGKILL);
                if exited {
                    return Ok(());
                }
            }
            stdio.child.kill().await.map_err(|_| UNREACHABLE)?;
            Ok(())
        }
    }
}

/// A signal to the child's process group, which `spawn` made its own.
#[cfg(unix)]
fn signal_group(group: Option<i32>, signal: libc::c_int) {
    if let Some(id) = group {
        // SAFETY: a signal to the group this process created for its own child; an empty group is an error
        // `killpg` reports and nothing else.
        unsafe {
            libc::killpg(id, signal);
        }
    }
}

/// A response's id: an object with `result` or `error` and no `method`.
fn response_id(value: &Value) -> Option<String> {
    let response = value.is_object()
        && value.get("method").is_none()
        && (value.get("result").is_some() || value.get("error").is_some());
    if response {
        value.get("id").map(Value::to_string)
    } else {
        None
    }
}

/// A notification: a `method` and no `id`.
#[cfg(test)]
fn is_notification(value: &Value) -> bool {
    value.is_object() && value["method"].is_string() && value.get("id").is_none()
}

#[cfg(test)]
#[path = "mounts_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mounts_proof_tests.rs"]
mod proof_tests;

#[cfg(test)]
#[path = "mounts_subscriptions_tests.rs"]
mod subscription_tests;
