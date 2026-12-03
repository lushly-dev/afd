//! The Streamable HTTP surface (phase 0 section 5; phase 5 sections 3.3, 6.2 and 6.3).
//!
//! **Mode `none`** serves phase 0's surface: `http.path` and `/health` behind the workspace's
//! bearer token. The token layer is access control, not identity (D32): loopback is reachable by
//! every process and every user on the machine, so every request, `/health` included, must carry
//! it. A valid token says nothing about who calls: the context hook still sets the one loopback
//! principal.
//!
//! **Mode `oauth`** serves the hosted surface, its layers outermost first (6.3):
//!
//! 1. TLS, with the client certificate per `client_auth` ([`tls`], [`listener`]);
//! 2. the body size limit (`http.max_body_bytes`, [`layers::cap_body`]);
//! 3. the per-IP limit (`limits.ip_requests_per_minute`, [`layers::limit_ip`]), before any
//!    verification work;
//! 4. the public routes: `/health` and the protected-resource metadata at both well-known paths;
//! 5. AFD's bearer layer ([`McpServer::bearer_layer`]), with the host's token verifier
//!    ([`crate::auth::verifier`]) built from `[auth.issuers]`, which maps each verified token to a
//!    caller (section 4.1) in the request's caller slot, and Umbel's scope resolver
//!    ([`crate::auth::scopes`]), whose 403 comes before dispatch;
//! 6. the token gate ([`layers::TokenGate`]): a token with no Umbel scope is refused (403) on every
//!    request, then the per-token limit (`limits.calls_per_minute`, keyed on the verified issuer,
//!    subject and client);
//! 7. AFD's host and origin checks, then the MCP service built from the same server, where the
//!    context hook runs.
//!
//! **Mode `gateway`** (phase 5 step 4, section 4.4) serves the same layers with the gateway layer
//! ([`gateway`]) in place of AFD's bearer layer at 5: the pinned channel and a verified,
//! single-use assertion per request, no protected-resource metadata, and the bearer layer's own
//! decision before dispatch (AFD's `PreDispatchCheck`), whose 403 is in the gateway's scheme.
//! It serves no person page: with `[http.person]`, the page has a listener of its own
//! ([`person`], [`person_server`]), which browsers reach directly and never through the gateway
//! (phase 5 step 5b).

#[cfg(feature = "auth")]
pub(crate) mod gateway;
pub(crate) mod layers;
pub(crate) mod listener;
#[cfg(feature = "auth")]
pub(crate) mod person;
#[cfg(feature = "auth")]
pub(crate) mod tls;

use super::lifecycle::{
    ActiveDispatches, ServeScopeGuard, attach_task_guard, http_admission_middleware,
};
#[cfg(feature = "store-postgres")]
use super::lifecycle::{SharedLeaseHolder, spawn_revocation_watcher};
use crate::host::HostError;
#[cfg(feature = "auth")]
use crate::workspace::AuthMode;
use crate::workspace::{Workspace, WorkspaceError};
use afd::server::{HttpOptions, McpServer};
use axum::Router;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, OnceLock};
use tower::Service;
#[cfg(feature = "auth")]
use tower::ServiceExt;

#[cfg(feature = "auth")]
use afd::server::auth::{
    AuthRefusal, Authorization, Credentials, ProtectedResource, RuleCode, TokenVerifier,
};

/// The request header a local caller sends without `Authorization` to ask a mode-`none` server
/// to prove it holds `state/keys/http.token` before the caller ever sends the token (#3212).
pub const LOOPBACK_CHALLENGE_HEADER: &str = "x-umbel-challenge";

/// The response header a mode-`none` server attaches to its `401 UNAUTHORIZED` reply when a
/// request carried a valid [`LOOPBACK_CHALLENGE_HEADER`] (64 lowercase hex characters).
pub const LOOPBACK_CHALLENGE_PROOF_HEADER: &str = "x-umbel-challenge-proof";

/// Domain separator for [`loopback_challenge_proof`].
const CHALLENGE_DOMAIN: &[u8] = b"umbel-loopback-challenge-v1\0";

/// Generate a fresh 32-byte OS-random challenge nonce as 64 lowercase hexadecimal characters.
///
/// # Errors
/// When the operating system's random source fails.
pub fn loopback_challenge_nonce() -> std::io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| std::io::Error::other(error.to_string()))?;
    Ok(hex_lower(&bytes))
}

/// Compute the expected [`LOOPBACK_CHALLENGE_PROOF_HEADER`] for `token`, `nonce_hex`
/// (64 lowercase hexadecimal characters), and the server's bound loopback `address`:
/// `HMAC-SHA256(SHA-256(token), domain || address || "\0" || nonce)`.
/// Binding to `address` ensures a proof from a live host on another port cannot be replayed on a
/// stale-port listener (#3212). Returns `None` when `nonce_hex` is not 64 lowercase hex chars.
#[must_use]
pub fn loopback_challenge_proof(
    token: &str,
    nonce_hex: &str,
    address: SocketAddr,
) -> Option<String> {
    let nonce = decode_hex32(nonce_hex)?;
    let key: [u8; 32] = Sha256::digest(token.as_bytes()).into();
    Some(hex_lower(&challenge_mac(&key, address, &nonce)))
}

/// Constant-time check that `proof_hex` is the valid challenge proof for `token`, `nonce_hex`,
/// and `address`.
#[must_use]
pub fn loopback_challenge_verify(
    token: &str,
    nonce_hex: &str,
    address: SocketAddr,
    proof_hex: &str,
) -> bool {
    let Some(expected) = loopback_challenge_proof(token, nonce_hex, address) else {
        return false;
    };
    if proof_hex.len() != expected.len() {
        return false;
    }
    proof_hex
        .as_bytes()
        .iter()
        .zip(expected.as_bytes().iter())
        .fold(0u8, |diff, (a, b)| diff | (a ^ b))
        == 0
}

fn challenge_mac(key: &[u8; 32], address: SocketAddr, nonce: &[u8; 32]) -> [u8; 32] {
    let addr = address.to_string();
    let mut message = Vec::with_capacity(CHALLENGE_DOMAIN.len() + addr.len() + 1 + nonce.len());
    message.extend_from_slice(CHALLENGE_DOMAIN);
    message.extend_from_slice(addr.as_bytes());
    message.push(0);
    message.extend_from_slice(nonce);
    crate::positions::hmac_sha256(key, &message)
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn decode_hex32(text: &str) -> Option<[u8; 32]> {
    let raw = text.as_bytes();
    if raw.len() != 64 {
        return None;
    }
    let nibble = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    };
    let mut out = Vec::with_capacity(32);
    for &[hi_ch, lo_ch] in raw.as_chunks::<2>().0 {
        let hi = nibble(hi_ch)?;
        let lo = nibble(lo_ch)?;
        out.push((hi << 4) | lo);
    }
    out.try_into().ok()
}

/// The names a loopback `Host` header may carry, which AFD's default also allows.
const LOOPBACK_NAMES: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];

/// `HttpOptions` from configuration, for mode `none`: the loopback names, the bound IP when it is
/// another loopback address, and `http.allowed_hosts`; `http.allowed_origins`;
/// `http.max_body_bytes`.
pub(crate) fn options(workspace: &Workspace) -> HttpOptions {
    let http = &workspace.config().http;
    let mut allowed_hosts: Vec<String> = LOOPBACK_NAMES.iter().map(|name| (*name).into()).collect();
    let bound = match http.bind.ip() {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => format!("[{ip}]"),
    };
    allowed_hosts.push(bound);
    allowed_hosts.extend(http.allowed_hosts.iter().cloned());
    HttpOptions {
        allowed_hosts,
        allowed_origins: http.allowed_origins.clone(),
        max_body_bytes: max_body_bytes(workspace),
    }
}

/// `http.max_body_bytes` as a size.
fn max_body_bytes(workspace: &Workspace) -> usize {
    usize::try_from(workspace.config().http.max_body_bytes).unwrap_or(usize::MAX)
}

/// The HTTP surface, built and ready to serve on a listener: the router with its layers and, with
/// `[http.tls]`, the TLS acceptor. [`Host::http_server`](crate::Host::http_server) builds it.
pub struct HttpServer {
    router: Router,
    #[cfg(feature = "auth")]
    tls: Option<tokio_rustls::TlsAcceptor>,
    /// The person page's service, whose logins are checked when serving starts.
    #[cfg(feature = "auth")]
    person: Option<Arc<crate::person::service::PersonService>>,
    /// Deferred usage observer whose background writer thread starts only when [`Self::serve`]
    /// acquires its serving lease (or single-serve guard) and drains before deregistration.
    #[cfg(feature = "auth")]
    usage_observer: Option<Arc<crate::usage::observe::Observer>>,
    /// `http.trusted_proxies`: the peers whose connections open with a PROXY protocol header.
    proxies: Arc<[IpAddr]>,
    /// Populated from `listener.local_addr()` in [`Self::serve`] so mode-`none` challenge proofs
    /// bind to the actual bound socket endpoint (#3212).
    bound_addr: Option<Arc<OnceLock<SocketAddr>>>,
    /// Shared-deployment state hub attached by [`Host::http_server`] so [`Self::serve`] acquires
    /// a ref-counted serving lease, maintains the heartbeat, terminates on lease loss, and
    /// deregisters only when the last active server exits (dropping an unserved `HttpServer`
    /// never deregisters another active listener).
    #[cfg(feature = "store-postgres")]
    shared_state: Option<Arc<crate::backends::state::SharedStateHub>>,
    /// Admission, cancellation, and work-lifetime tracker shared across every HTTP request,
    /// spawned background task runner, startup login probe, and `store_blocking` worker.
    active: Arc<ActiveDispatches>,
    /// The served MCP server whose background task runtime is cancelled on shutdown/revocation
    /// (`None` for person-only listeners that do not serve MCP).
    mcp_control: Option<McpServer>,
    /// Workspace `state/` directory for `single`-mode servers so [`Self::serve`] holds the shared
    /// `state/locks/single-serve.lock` fence against `store-move --state` (`None` in `shared` mode).
    single_serve_state_dir: Option<std::path::PathBuf>,
}

impl std::fmt::Debug for HttpServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpServer")
            .field("tls", &self.is_tls())
            .finish_non_exhaustive()
    }
}

impl HttpServer {
    /// Attach the shared-deployment hub so [`Self::serve`] maintains the instance lease.
    #[cfg(feature = "store-postgres")]
    pub(crate) fn attach_shared_state(
        &mut self,
        shared: Arc<crate::backends::state::SharedStateHub>,
    ) {
        self.shared_state = Some(shared);
    }

    /// Whether the surface terminates TLS itself (`[http.tls]`).
    pub fn is_tls(&self) -> bool {
        #[cfg(feature = "auth")]
        return self.tls.is_some();
        #[cfg(not(feature = "auth"))]
        false
    }

    /// Serve connections from `listener` until `shutdown` completes (or, in a shared deployment,
    /// until the instance's registration lease is lost), then give the requests in flight up to
    /// ten seconds before dropping their connections. At most 1024 connections are served at once;
    /// a TLS handshake has ten seconds, a request's headers thirty, and its body thirty more. Each
    /// connection's peer address, and its TLS client certificate when it presented one, reach
    /// every request it carries; nothing a request sends can stand in for them.
    ///
    /// # Errors
    /// Returns [`std::io::Error`] if a shared-deployment instance loses its registration lease
    /// (for example due to a `deployment.config` conflict or expired heartbeat TTL).
    pub async fn serve(
        mut self,
        listener: tokio::net::TcpListener,
        shutdown: impl std::future::Future<Output = ()> + Send + 'static,
    ) -> std::io::Result<()> {
        if let Some(slot) = &self.bound_addr
            && let Ok(addr) = listener.local_addr()
        {
            let _ = slot.set(addr);
        }
        #[cfg(feature = "auth")]
        let tls = self.tls.take();
        #[cfg(not(feature = "auth"))]
        let tls = None;
        // Each person login's provider is checked at start (step 2c's follow-up), so its
        // namespace's verified commands are served as soon as it passes, and again before its
        // cache ends. Guarded by `self.active` so it cannot outlive lease deregistration.
        #[cfg(feature = "auth")]
        let person_probe = self.person.take();
        #[cfg(feature = "auth")]
        let usage_observer = self.usage_observer.take();
        #[cfg(feature = "auth")]
        let (probe_cancel_tx, mut probe_cancel_rx) = tokio::sync::watch::channel(false);
        #[cfg(feature = "store-postgres")]
        if let Some(shared) = self.shared_state.take() {
            let (lease, mut revoked_rx) = shared.acquire_serving_lease().await.map_err(|err| {
                std::io::Error::other(format!(
                    "shared deployment serving registration failed: {err}"
                ))
            })?;
            let lease_holder = SharedLeaseHolder::new(lease);
            self.active.bind_lease(Arc::clone(&lease_holder));
            spawn_revocation_watcher(
                revoked_rx.clone(),
                Arc::clone(&self.active),
                self.mcp_control.clone(),
            );
            #[cfg_attr(not(feature = "auth"), allow(unused_mut))]
            let mut scope = ServeScopeGuard::new(
                Arc::clone(&self.active),
                self.mcp_control.clone(),
                Some(Arc::clone(&lease_holder)),
            );
            #[cfg(feature = "auth")]
            {
                if let Some(ref observer) = usage_observer {
                    observer.start_writer(Some(
                        Arc::clone(&lease_holder) as Arc<dyn std::any::Any + Send + Sync>
                    ));
                    let obs_drain = Arc::clone(observer);
                    scope.post_drain = Some(Box::new(move || obs_drain.shutdown_and_join()));
                    let obs_abort = Arc::clone(observer);
                    scope.on_abort = Some(Box::new(move || obs_abort.close_channel()));
                }
                let probe_tx_drop = probe_cancel_tx.clone();
                scope.cancel = Some(Box::new(move || {
                    let _ = probe_tx_drop.send(true);
                }));
            }
            drop(lease_holder);
            #[cfg(feature = "auth")]
            if let Some(person) = person_probe
                && let Some(guard) = self.active.try_enter()
            {
                tokio::spawn(afd::server::scope_lifecycle_guard(
                    Some(Arc::new(guard) as Arc<dyn std::any::Any + Send + Sync>),
                    async move {
                        tokio::select! {
                            () = person.check_logins() => {}
                            _ = probe_cancel_rx.wait_for(|cancelled| *cancelled) => {}
                        }
                    },
                ));
            }
            let lost_reason: Arc<std::sync::Mutex<Option<String>>> =
                Arc::new(std::sync::Mutex::new(None));
            let reason_slot = Arc::clone(&lost_reason);
            let active_shutdown = Arc::clone(&self.active);
            let mcp_shutdown = self.mcp_control.clone();
            let combined_shutdown = async move {
                let wait_revoked = async move {
                    loop {
                        if let Some(reason) = revoked_rx.borrow().clone() {
                            return reason;
                        }
                        if revoked_rx.changed().await.is_err() {
                            return "shared deployment heartbeat task exited unexpectedly"
                                .to_owned();
                        }
                    }
                };
                tokio::select! {
                    () = shutdown => {}
                    reason = wait_revoked => {
                        if let Ok(mut guard) = reason_slot.lock() {
                            *guard = Some(reason);
                        }
                    }
                }
                // Close HTTP/task admission, cancel startup probes and running background tasks
                // immediately so no new work is admitted while connections drain.
                #[cfg(feature = "auth")]
                let _ = probe_cancel_tx.send(true);
                active_shutdown.begin_shutdown();
                if let Some(mcp) = &mcp_shutdown {
                    mcp.cancel_running_tasks();
                }
            };
            listener::serve(
                listener,
                self.router.clone(),
                tls,
                Arc::clone(&self.proxies),
                combined_shutdown,
            )
            .await;
            // Wait for EVERY admitted HTTP request (including detached hyper connection handlers
            // that outlived `SHUTDOWN_GRACE`), every OAuth/gateway background task runner, every
            // `store_blocking` worker, AND the usage writer thread before deregistering the
            // shared instance lease.
            scope.finish().await;
            if let Ok(mut guard) = lost_reason.lock()
                && let Some(reason) = guard.take()
            {
                return Err(std::io::Error::other(reason));
            }
            return Ok(());
        }
        let single_serve_guard = self
            .single_serve_state_dir
            .take()
            .map(|dir| {
                umbel_store_embedded::state::acquire_single_serve_guard(&dir)
                    .map(Arc::new)
                    .map_err(|err| std::io::Error::other(err.to_string()))
            })
            .transpose()?;
        if let Some(ref guard) = single_serve_guard {
            self.active.bind_single_guard(Arc::clone(guard));
        }
        #[cfg(feature = "store-postgres")]
        let mut scope =
            ServeScopeGuard::new(Arc::clone(&self.active), self.mcp_control.clone(), None);
        #[cfg(not(feature = "store-postgres"))]
        let mut scope = ServeScopeGuard::new(Arc::clone(&self.active), self.mcp_control.clone());
        scope.single_guard = single_serve_guard.clone();
        #[cfg(feature = "auth")]
        {
            if let Some(ref observer) = usage_observer {
                observer.start_writer(
                    single_serve_guard
                        .clone()
                        .map(|guard| guard as Arc<dyn std::any::Any + Send + Sync>),
                );
                let obs_drain = Arc::clone(observer);
                scope.post_drain = Some(Box::new(move || obs_drain.shutdown_and_join()));
                let obs_abort = Arc::clone(observer);
                scope.on_abort = Some(Box::new(move || obs_abort.close_channel()));
            }
            let probe_tx_drop = probe_cancel_tx.clone();
            scope.cancel = Some(Box::new(move || {
                let _ = probe_tx_drop.send(true);
            }));
        }
        drop(single_serve_guard);
        #[cfg(feature = "auth")]
        if let Some(person) = person_probe
            && let Some(guard) = self.active.try_enter()
        {
            tokio::spawn(afd::server::scope_lifecycle_guard(
                Some(Arc::new(guard) as Arc<dyn std::any::Any + Send + Sync>),
                async move {
                    tokio::select! {
                        () = person.check_logins() => {}
                        _ = probe_cancel_rx.wait_for(|cancelled| *cancelled) => {}
                    }
                },
            ));
        }
        let active_shutdown = Arc::clone(&self.active);
        let mcp_shutdown = self.mcp_control.clone();
        let tracked_shutdown = async move {
            shutdown.await;
            #[cfg(feature = "auth")]
            let _ = probe_cancel_tx.send(true);
            active_shutdown.begin_shutdown();
            if let Some(mcp) = &mcp_shutdown {
                mcp.cancel_running_tasks();
            }
        };
        listener::serve(
            listener,
            self.router.clone(),
            tls,
            Arc::clone(&self.proxies),
            tracked_shutdown,
        )
        .await;
        scope.finish().await;
        Ok(())
    }
}

/// The surface `workspace` configures, over `server`: mode `none` (with TLS when `[http.tls]` is
/// set), mode `oauth`, with the host's verifier built from `[auth]` (phase 5 step 2b) unless a
/// test filled the slot with `verifier`, or mode `gateway`, with the gateway layer built from
/// `[auth.gateway]` (phase 5 step 4).
///
/// # Errors
/// `WORKSPACE_CONFIG_INVALID` naming `auth.mode` for a mode this build does not serve, naming the
/// `[http.tls]` key whose file is missing or invalid, naming the `[auth]` key the verifier cannot
/// be built from (an introspection secret unset, for example), naming `auth.gateway.keys` when
/// the gateway's pinned key set cannot be used, or naming `mcp.first_class_tools` when the
/// server's surface is invalid; the errors of reading `state/keys/http.token` in mode `none`,
/// and of opening `state/shared/limits.sqlite3` in the hosted modes.
#[allow(clippy::too_many_arguments)]
pub(crate) fn server(
    server: &McpServer,
    workspace: &Workspace,
    #[cfg(feature = "auth")] policy: &Arc<crate::auth::scopes::ScopePolicy>,
    #[cfg(feature = "auth")] verifier: Option<Arc<dyn TokenVerifier>>,
    #[cfg(feature = "auth")] environment: &crate::auth::fetch::AuthEnvironment,
    #[cfg(feature = "auth")] person: Option<&Arc<crate::person::service::PersonService>>,
    #[cfg(feature = "auth")] clock: Option<&Arc<dyn afd::Clock>>,
    #[cfg(feature = "auth")] usage: &crate::usage::Setup,
    #[cfg(feature = "auth")] overrides: &crate::backends::state::BackendStateOverrides,
) -> Result<HttpServer, HostError> {
    #[cfg(not(feature = "auth"))]
    {
        refuse_without_auth(workspace)?;
        let active = ActiveDispatches::new_unbound();
        let bound_addr = Arc::new(OnceLock::new());
        let (router, mcp_control) =
            router(server, workspace, None, Arc::clone(&bound_addr), &active)?;
        Ok(HttpServer {
            router,
            proxies: Arc::from(Vec::new()),
            bound_addr: Some(bound_addr),
            #[cfg(feature = "store-postgres")]
            shared_state: None,
            active,
            mcp_control: Some(mcp_control),
            single_serve_state_dir: (!workspace.is_shared_deployment())
                .then(|| workspace.layout().state_dir()),
        })
    }
    #[cfg(feature = "auth")]
    {
        let config = workspace.config();
        let active = ActiveDispatches::new_unbound();
        // Usage events (section 12.1): one observer, and one writer, per surface. The writer
        // thread is deferred until `HttpServer::serve` acquires its serving lease (or single-serve
        // guard) so building an unserved `HttpServer` never writes or purges `@state`.
        let observer = crate::usage::observe::Observer::new_deferred(workspace, usage);
        let observer_ctrl = Arc::clone(&observer);
        let mut bound_addr = None;
        let (router, mcp_control) = match config.auth.mode {
            AuthMode::None => {
                let slot = Arc::new(OnceLock::new());
                let built = router(
                    server,
                    workspace,
                    Some(observer),
                    Arc::clone(&slot),
                    &active,
                )?;
                bound_addr = Some(slot);
                built
            }
            AuthMode::Oauth => {
                let verifier: Arc<dyn TokenVerifier> = match verifier {
                    Some(verifier) => verifier,
                    None => {
                        // Every disclosure control mode `oauth` waited for is in: the doctor's
                        // hosted answers (step 2c), one answer and the listings (step 3), and
                        // exact filtering (step 7), so a shipped build serves it.
                        let verifier = crate::auth::verifier::HostVerifier::from_config_with_cas(
                            config,
                            workspace.root(),
                            environment,
                            overrides.issuer_cas.as_deref(),
                        )?;
                        Arc::new(verifier)
                    }
                };
                oauth_router(
                    server, workspace, policy, verifier, person, clock, observer, overrides,
                    &active,
                )?
            }
            AuthMode::Gateway => gateway::router(
                server,
                workspace,
                policy,
                environment,
                clock,
                observer,
                overrides,
                &active,
            )?,
        };
        #[cfg(feature = "auth")]
        let preloaded_client_ca = overrides.http_client_ca_der.as_deref().map(Vec::as_slice);
        #[cfg(not(feature = "auth"))]
        let preloaded_client_ca: Option<&[Vec<u8>]> = None;
        let tls = config
            .http
            .tls
            .as_ref()
            .map(|tls| tls::acceptor_with_client_ca(workspace.root(), tls, preloaded_client_ca))
            .transpose()?;
        Ok(HttpServer {
            router,
            tls,
            person: person.filter(|_| config.auth.mode.is_hosted()).cloned(),
            usage_observer: Some(observer_ctrl),
            proxies: Arc::from(config.http.trusted_proxies.clone()),
            bound_addr,
            #[cfg(feature = "store-postgres")]
            shared_state: None,
            active,
            mcp_control: Some(mcp_control),
            single_serve_state_dir: (!workspace.is_shared_deployment())
                .then(|| workspace.layout().state_dir()),
        })
    }
}

/// The person page's own listener (`[http.person]`, mode `gateway`, phase 5 step 5b), when the
/// workspace serves it; see [`person`].
///
/// # Errors
/// As [`person::server`]'s.
#[cfg(feature = "auth")]
pub(crate) fn person_server(
    workspace: &Workspace,
    person: Option<&Arc<crate::person::service::PersonService>>,
    overrides: &crate::backends::state::BackendStateOverrides,
) -> Result<Option<HttpServer>, HostError> {
    person::server(workspace, person, overrides)
}

/// The local person page (`[person.local]`, mode `none`; the Ideas host-review specification,
/// section 6.3) of `service`; see [`person::local_server`].
///
/// # Errors
/// As [`person::local_server`]'s.
#[cfg(feature = "auth")]
pub(crate) fn local_person_server(
    workspace: &Workspace,
    service: &Arc<crate::person::service::PersonService>,
    overrides: &crate::backends::state::BackendStateOverrides,
) -> Result<HttpServer, HostError> {
    person::local_server(workspace, service, overrides)
}

/// A `WORKSPACE_CONFIG_INVALID` naming `key`, with `details.key`.
fn not_served(key: &str, problem: &str) -> HostError {
    WorkspaceError::config_invalid(key, problem).into()
}

/// Without the `auth` feature the surface serves phase 0's loopback token only.
#[cfg(not(feature = "auth"))]
fn refuse_without_auth(workspace: &Workspace) -> Result<(), HostError> {
    let config = workspace.config();
    let key = if config.auth.mode.is_hosted() {
        "auth.mode"
    } else if config.http.tls.is_some() {
        "http.tls"
    } else {
        return Ok(());
    };
    Err(not_served(
        key,
        "asks for the hosted HTTP surface (TLS, token verification, the protected-resource metadata), which this build of umbel leaves out (it was built without the `auth` feature)",
    ))
}

/// The router alone, for an embedder or an in-process driver: phase 0's surface (mode `none`,
/// no TLS) behind the body size limit. A hosted mode or `[http.tls]` needs the listener, which
/// terminates TLS and knows each connection's peer address, so it is refused here.
///
/// # Errors
/// `WORKSPACE_CONFIG_INVALID` naming `auth.mode` or `http.tls`; the errors of [`server`]'s
/// mode `none`.
pub(crate) fn plain_router(
    server: &McpServer,
    workspace: &Workspace,
    #[cfg(feature = "auth")] usage: &crate::usage::Setup,
) -> Result<Router, HostError> {
    let config = workspace.config();
    let key = if config.auth.mode.is_hosted() {
        "auth.mode"
    } else if config.http.tls.is_some() {
        "http.tls"
    } else {
        let single_serve_guard = Arc::new(
            umbel_store_embedded::state::acquire_single_serve_guard(
                &workspace.layout().state_dir(),
            )
            .map_err(|err| {
                HostError::from(WorkspaceError::unwritable(
                    &workspace
                        .layout()
                        .state_dir()
                        .join(umbel_store_embedded::state::SINGLE_SERVE_LOCK_REL),
                    err.to_string(),
                ))
            })?,
        );
        #[cfg(feature = "auth")]
        let observer = {
            let obs = crate::usage::observe::Observer::new_deferred(workspace, usage);
            obs.start_writer(Some(
                Arc::clone(&single_serve_guard) as Arc<dyn std::any::Any + Send + Sync>
            ));
            Some(obs)
        };
        #[cfg(not(feature = "auth"))]
        let observer = None;
        let active = ActiveDispatches::new_unbound();
        active.bind_single_guard(Arc::clone(&single_serve_guard));
        return router(
            server,
            workspace,
            observer,
            Arc::new(OnceLock::new()),
            &active,
        )
        .map(|(router, _)| router.layer(axum::Extension(single_serve_guard)));
    };
    Err(not_served(
        key,
        "asks for TLS or a hosted mode, which only the HTTP listener serves (Host::http_server, as `umbel serve --http` uses it), not a bare router",
    ))
}

/// Mode `none`: the MCP endpoint at `http.path` and `GET /health`, behind the token layer, behind
/// the body size limit.
///
/// # Errors
/// `WORKSPACE_KEY_INVALID` when `state/keys/http.token` exists but is malformed, and
/// `WORKSPACE_STATE_UNWRITABLE` when it cannot be created; `WORKSPACE_CONFIG_INVALID` naming
/// `mcp.first_class_tools` when the server's surface is invalid.
fn router(
    server: &McpServer,
    workspace: &Workspace,
    observer: Option<Observed>,
    bound_addr: Arc<OnceLock<SocketAddr>>,
    active: &Arc<ActiveDispatches>,
) -> Result<(Router, McpServer), HostError> {
    let token = workspace.http_token()?;
    let guarded = attach_task_guard(server.clone(), active);
    let service = guarded
        .try_streamable_http_service(options(workspace))
        .map_err(invalid_surface)?;
    let path = workspace.config().http.path.clone();
    // An exact-path service rather than `nest_service`: the path is deployer text, and axum
    // reads braces and wildcards in a nested path as captures.
    let mcp = tower::service_fn(move |mut request: Request| {
        let mut service = service.clone();
        let at_path = request.uri().path() == path;
        // The token layer is outside: only a request that carries the token is metered.
        #[cfg(feature = "auth")]
        let observer = observer.clone();
        #[cfg(not(feature = "auth"))]
        let _ = (&observer, &mut request);
        async move {
            if !at_path {
                return Ok::<Response, Infallible>(StatusCode::NOT_FOUND.into_response());
            }
            #[cfg(feature = "auth")]
            let watch = match observer.as_ref() {
                Some(observer) => observer.begin(&mut request).await,
                None => None,
            };
            let response = match service.call(request).await {
                Ok(response) => response.into_response(),
                Err(never) => match never {},
            };
            #[cfg(feature = "auth")]
            let response = match watch {
                Some(watch) => watch.finish(response, None).await,
                None => response,
            };
            Ok(response)
        }
    });
    let bearer = Arc::new(Bearer::new(
        &token,
        &workspace.layout().http_token(),
        bound_addr,
    ));
    Ok((
        Router::new()
            .route("/health", get(health))
            .fallback_service(mcp)
            .layer(from_fn_with_state(bearer, require_bearer))
            .layer(from_fn_with_state(
                max_body_bytes(workspace),
                layers::cap_body,
            ))
            .layer(from_fn_with_state(
                Arc::clone(active),
                http_admission_middleware,
            )),
        guarded,
    ))
}

pub(crate) fn invalid_surface(message: impl std::fmt::Display) -> HostError {
    HostError::config_invalid(
        "mcp.first_class_tools",
        &format!("is not valid: {message}"),
        "Name 1 to 8 registered commands that are exposed to MCP.",
    )
}

/// The protected-resource metadata of section 3.3 (and the auth profiles specification, section
/// 3.3): `resource` is `http.public_url`; `authorization_servers` lists, in configuration order,
/// every issuer whose access tokens are accepted (not a login-only issuer); `scopes_supported` is
/// `<prefix>:read` alone (prefixed with `auth.scope_qualifier` when set, as are every 401/403
/// challenge and `INSUFFICIENT_SCOPE`), the rest arriving by step-up;
/// `tls_client_certificate_bound_access_tokens` is `auth.require_bound_tokens`. Nothing else is
/// published, `resource_name` included.
#[cfg(feature = "auth")]
pub(crate) fn protected_resource(workspace: &Workspace) -> Result<ProtectedResource, HostError> {
    let config = workspace.config();
    let invalid = |key: &str, message: String| -> HostError {
        WorkspaceError::config_invalid(key, format!("cannot be published: {message}")).into()
    };
    let resource = config.http.public_url.as_deref().ok_or_else(|| {
        HostError::from(WorkspaceError::config_invalid(
            "http.public_url",
            "is required when auth.mode is not \"none\"",
        ))
    })?;
    let servers: Vec<&str> = config
        .auth
        .issuers
        .iter()
        .filter(|issuer| issuer.access_tokens)
        .map(|issuer| issuer.issuer.as_str())
        .collect();
    let metadata = ProtectedResource::new(resource, servers)
        .map_err(|message| invalid("auth.issuers", message.to_string()))?
        .with_scopes_supported([format!("{}:read", config.auth.scope_prefix)])
        .map_err(|message| invalid("auth.scope_prefix", message.to_string()))?
        .with_bound_tokens_required(config.auth.require_bound_tokens);
    match &config.auth.scope_qualifier {
        Some(qualifier) => metadata
            .with_scope_qualifier(qualifier.clone())
            .map_err(|message| invalid("auth.scope_qualifier", message.to_string())),
        None => Ok(metadata),
    }
}

/// A verifier that verifies nothing: every token is refused as `unavailable`.
#[cfg(feature = "auth")]
struct Unverifiable;

#[cfg(feature = "auth")]
#[async_trait::async_trait]
impl TokenVerifier for Unverifiable {
    async fn verify(
        &self,
        _token: &str,
        _request: &axum::http::request::Parts,
    ) -> Result<Credentials, AuthRefusal> {
        Err(AuthRefusal::new(RuleCode::Unavailable))
    }
}

/// The authorization the host's own MCP server carries in a hosted mode, so that it fails closed
/// however it is served (phase 5 section 6.3; AFD's M1). Every HTTP request needs credentials
/// admitted for this authorization, which nothing admits: its verifier refuses every token, and
/// [`server`]'s listener serves a server of its own, with the verifier slot's authorization. So
/// an embedder serving [`Host::mcp_server`](crate::Host::mcp_server) over HTTP itself, with or
/// without its bearer layer, serves no method, listings and `initialize` included. stdio through
/// `serve_stdio` is unaffected; another transport must be marked trusted. `None` in mode `none`.
/// Mode `gateway` publishes no metadata, so its resource names only the public URL; nothing
/// serves it, and the listener serves a server with an authorization of its own
/// ([`gateway::router`]).
#[cfg(feature = "auth")]
pub(crate) fn base_authorization(
    workspace: &Workspace,
) -> Result<Option<Authorization>, HostError> {
    let config = workspace.config();
    let metadata = match config.auth.mode {
        AuthMode::None => return Ok(None),
        AuthMode::Oauth => protected_resource(workspace)?,
        AuthMode::Gateway => {
            let resource = config.http.public_url.as_deref().unwrap_or_default();
            ProtectedResource::new(resource, [resource]).map_err(|message| {
                HostError::from(WorkspaceError::config_invalid(
                    "http.public_url",
                    format!("cannot be used: {message}"),
                ))
            })?
        }
    };
    Authorization::new(metadata, Unverifiable)
        .map(Some)
        .map_err(|message| {
            HostError::from(WorkspaceError::config_invalid(
                "auth.mode",
                format!("cannot be served: {message}"),
            ))
        })
}

/// Mode `oauth`: layers 2 to 7 of section 6.3 around the MCP service, which the bearer layer and
/// the service share through one authorized server.
#[cfg(feature = "auth")]
#[allow(clippy::too_many_arguments)]
fn oauth_router(
    server: &McpServer,
    workspace: &Workspace,
    policy: &Arc<crate::auth::scopes::ScopePolicy>,
    verifier: Arc<dyn TokenVerifier>,
    person: Option<&Arc<crate::person::service::PersonService>>,
    clock: Option<&Arc<dyn afd::Clock>>,
    observer: Observed,
    overrides: &crate::backends::state::BackendStateOverrides,
    active: &Arc<ActiveDispatches>,
) -> Result<(Router, McpServer), HostError> {
    let config = workspace.config();
    let metadata = protected_resource(workspace)?;
    // The bearer layer serves these itself, without authentication (M7), before any token work.
    let mut routed = metadata.metadata_paths();
    routed.push(config.http.path.clone());
    // The requests in flight, each with the caller its token was mapped to, for the resolver.
    let book = crate::auth::caller::CallerBook::default();
    let mismatch_key = verifier.rules().map_or("http.public_url", |rules| {
        if rules.resource() != metadata.resource() {
            "http.public_url"
        } else if rules.require_bound_tokens() != metadata.bound_tokens_required() {
            "auth.require_bound_tokens"
        } else if rules.scope_qualifier() != metadata.scope_qualifier() {
            "auth.scope_qualifier"
        } else {
            "http.public_url"
        }
    });
    let authorization = Authorization::new(metadata.clone(), verifier)
        .map_err(|message| {
            HostError::from(WorkspaceError::config_invalid(
                mismatch_key,
                format!("disagrees with the token verifier: {message}"),
            ))
        })?
        .with_filter_tools_by_scope(config.auth.filter_tools_by_scope)
        .with_resolver(crate::auth::scopes::UmbelScopes::new(
            Arc::clone(policy),
            book.clone(),
        ))
        .with_max_body_bytes(max_body_bytes(workspace));
    // The hosted surface admits only the configured public names: no loopback name is implied,
    // so a request must name the host `http.public_url` and `allowed_hosts` publish. An empty
    // list would switch AFD's host check off, so it is refused (configuration version 5 already
    // requires the public URL's host in it).
    if config.http.allowed_hosts.is_empty() {
        return Err(not_served(
            "http.allowed_hosts",
            "is empty, which would admit any Host header; name the public URL's host",
        ));
    }
    let options = HttpOptions {
        allowed_hosts: config.http.allowed_hosts.clone(),
        allowed_origins: config.http.allowed_origins.clone(),
        max_body_bytes: max_body_bytes(workspace),
    };
    // Tasks in the shared store (section 12.2), so any process behind the URL answers for them,
    // guarded by `active` so task runners cannot outlive shutdown or lease revocation.
    let authorized = attach_task_guard(
        crate::shared::tasks::serve(
            server.clone(),
            workspace,
            policy,
            clock,
            overrides.tasks(),
            overrides.shared_clock.clone(),
        )?
        .with_authorization(authorization),
        active,
    );
    let bearer = authorized.bearer_layer().map_err(invalid_surface)?;
    let service = authorized
        .try_streamable_http_service(options)
        .map_err(invalid_surface)?;
    let limits = overrides.limits_for(workspace)?;
    let lock_timeout = std::time::Duration::from_millis(config.store.lock_timeout_ms);
    // Layer 6, between the bearer layer and the service.
    let gated = layers::TokenGate::new(
        service,
        layers::SlidingLimit::new(
            Arc::clone(&limits),
            config.limits.calls_per_minute,
            lock_timeout,
        ),
        workspace.limits_key()?,
        layers::NoScope::Bearer(metadata),
        &config.auth.scope_prefix,
    );
    let service = tower::Layer::layer(&bearer, gated);
    let page = person_page(
        person,
        &config.http.path,
        &limits,
        std::time::Duration::from_millis(config.store.lock_timeout_ms),
    );
    let mcp_path = config.http.path.clone();
    let mcp = tower::service_fn(move |mut request: Request| {
        let service = service.clone();
        let mcp_path = mcp_path.clone();
        // The person page's routes, beside the MCP path and never behind the bearer layer (6.3,
        // layer 4): they authenticate by their own login.
        let page = page
            .clone()
            .filter(|page| page.serves(request.uri().path()));
        let at_path = routed.iter().any(|path| path == request.uri().path());
        // A fresh slot for the caller the verifier maps, replacing anything already there; the
        // context hook trusts it only beside the credentials AFD admits for the same request, and
        // the resolver finds it in the book while the request is in flight.
        let slot = crate::auth::caller::CallerSlot::default();
        request.extensions_mut().insert(slot.clone());
        let entry = page.is_none().then(|| book.enter(slot.clone()));
        let on_mcp_path = page.is_none() && request.uri().path() == mcp_path;
        let observer = Arc::clone(&observer);
        async move {
            if let Some(page) = page {
                return Ok::<Response, Infallible>(page.handle(request).await);
            }
            if !at_path {
                return Ok::<Response, Infallible>(StatusCode::NOT_FOUND.into_response());
            }
            // Usage (section 12.1): the MCP path's requests, the metadata's never.
            let watch = if on_mcp_path {
                observer.begin(&mut request).await
            } else {
                None
            };
            let response = match service.oneshot(request).await {
                Ok(response) => response.map(Body::new),
                Err(never) => match never {},
            };
            drop(entry);
            Ok(match watch {
                Some(watch) => watch.finish(response, Some(&slot)).await,
                None => response,
            })
        }
    });
    let ip = Arc::new(layers::IpLimit::new(
        limits,
        config.limits.ip_requests_per_minute,
        lock_timeout,
    ));
    tracing::info!(
        target: "umbel::http",
        "auth.mode = \"oauth\": serving {} with the protected-resource metadata",
        config.http.public_url.as_deref().unwrap_or_default()
    );
    // `layer` wraps what is already there, so the last one added is the outermost.
    Ok((
        Router::new()
            .route("/health", get(health))
            .fallback_service(mcp)
            .layer(from_fn_with_state(ip, layers::limit_ip))
            .layer(from_fn_with_state(
                max_body_bytes(workspace),
                layers::cap_body,
            ))
            .layer(from_fn_with_state(
                Arc::clone(active),
                http_admission_middleware,
            )),
        authorized,
    ))
}

/// The person page's routes under `path`, in a hosted mode with a person service.
#[cfg(feature = "auth")]
pub(crate) fn person_page(
    person: Option<&Arc<crate::person::service::PersonService>>,
    path: &str,
    limits: &Arc<dyn crate::shared::limits::LimitStore>,
    lock_timeout: std::time::Duration,
) -> Option<crate::person::page::PersonPage> {
    let limit = Arc::new(layers::SlidingLimit::new(
        Arc::clone(limits),
        crate::person::page::PAGE_REQUESTS_PER_MINUTE,
        lock_timeout,
    ));
    person
        .and_then(|service| crate::person::page::PersonPage::new(Arc::clone(service), path, limit))
}

async fn health() -> Response {
    json_response(StatusCode::OK, &json!({ "status": "ok" }).to_string())
}

fn json_response(status: StatusCode, body: &str) -> Response {
    let mut response = Response::new(Body::from(body.to_owned()));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    response
}

/// A surface's usage observer (section 12.1); none without the `auth` feature, which keeps the
/// usage store.
#[cfg(feature = "auth")]
type Observed = Arc<crate::usage::observe::Observer>;
#[cfg(not(feature = "auth"))]
type Observed = std::convert::Infallible;

/// The stored token as a digest, and the body of a refusal.
struct Bearer {
    digest: [u8; 32],
    refusal: String,
    bound_addr: Arc<OnceLock<SocketAddr>>,
}

impl Bearer {
    fn new(
        token: &str,
        token_file: &std::path::Path,
        bound_addr: Arc<OnceLock<SocketAddr>>,
    ) -> Self {
        Self {
            digest: Sha256::digest(token.as_bytes()).into(),
            refusal: json!({
                "error": "UNAUTHORIZED",
                "suggestion": format!(
                    "Send Authorization: Bearer <token>; the token is in {}, readable by the workspace owner.",
                    token_file.display()
                ),
            })
            .to_string(),
            bound_addr,
        }
    }

    /// Whether the request carries the token. Both sides are hashed first, so the comparison's
    /// time does not depend on how much of the token matches.
    fn permits(&self, headers: &HeaderMap) -> bool {
        let Some(value) = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok())
        else {
            return false;
        };
        let Some((scheme, presented)) = value.split_once(' ') else {
            return false;
        };
        if !scheme.eq_ignore_ascii_case("bearer") {
            return false;
        }
        let presented: [u8; 32] = Sha256::digest(presented.trim().as_bytes()).into();
        presented
            .iter()
            .zip(self.digest.iter())
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0
    }

    fn refuse(&self, headers: &HeaderMap) -> Response {
        let mut response = json_response(StatusCode::UNAUTHORIZED, &self.refusal);
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            header::HeaderValue::from_static("Bearer realm=\"umbel\""),
        );
        // When a local caller sends a challenge nonce without a token, prove knowledge of the
        // token's digest bound to this listener's socket address while still refusing with 401
        // (D32, #3212).
        if let Some(&addr) = self.bound_addr.get()
            && let Some(nonce_hex) = headers
                .get(LOOPBACK_CHALLENGE_HEADER)
                .and_then(|value| value.to_str().ok())
            && let Some(nonce) = decode_hex32(nonce_hex)
        {
            let proof = hex_lower(&challenge_mac(&self.digest, addr, &nonce));
            if let Ok(value) = header::HeaderValue::from_str(&proof) {
                response
                    .headers_mut()
                    .insert(LOOPBACK_CHALLENGE_PROOF_HEADER, value);
            }
        }
        response
    }
}

async fn require_bearer(
    State(bearer): State<Arc<Bearer>>,
    request: Request,
    next: Next,
) -> Response {
    if bearer.permits(request.headers()) {
        next.run(request).await
    } else {
        bearer.refuse(request.headers())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn loopback_challenge_proof_binds_token_nonce_and_address() {
        let nonce = loopback_challenge_nonce().unwrap();
        assert_eq!(nonce.len(), 64);
        assert!(
            nonce
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        );

        let addr_a: SocketAddr = "127.0.0.1:41001".parse().unwrap();
        let addr_b: SocketAddr = "127.0.0.1:41002".parse().unwrap();
        let proof = loopback_challenge_proof("secret-token", &nonce, addr_a).unwrap();
        assert!(loopback_challenge_verify(
            "secret-token",
            &nonce,
            addr_a,
            &proof
        ));
        // Relaying a proof minted for another listener's port must fail verification.
        assert!(!loopback_challenge_verify(
            "secret-token",
            &nonce,
            addr_b,
            &proof
        ));
        assert!(!loopback_challenge_verify(
            "other-token",
            &nonce,
            addr_a,
            &proof
        ));
        // Uppercase or malformed nonces are rejected.
        assert!(loopback_challenge_proof("secret-token", &nonce.to_uppercase(), addr_a).is_none());
        assert!(loopback_challenge_proof("secret-token", "abcd", addr_a).is_none());
    }

    #[test]
    fn bearer_refusal_emits_bound_challenge_proof_only_for_valid_nonce() {
        let addr: SocketAddr = "127.0.0.1:41009".parse().unwrap();
        let slot = Arc::new(OnceLock::new());
        let _ = slot.set(addr);
        let bearer = Bearer::new("token-abc", Path::new("state/keys/http.token"), slot);

        let nonce = loopback_challenge_nonce().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            LOOPBACK_CHALLENGE_HEADER,
            header::HeaderValue::from_str(&nonce).unwrap(),
        );
        let response = bearer.refuse(&headers);
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let proof = response
            .headers()
            .get(LOOPBACK_CHALLENGE_PROOF_HEADER)
            .and_then(|v| v.to_str().ok())
            .expect("valid nonce receives proof header");
        assert!(loopback_challenge_verify("token-abc", &nonce, addr, proof));

        // Invalid / uppercase nonce produces a plain 401 with no proof header.
        let mut bad_headers = HeaderMap::new();
        bad_headers.insert(
            LOOPBACK_CHALLENGE_HEADER,
            header::HeaderValue::from_str(&nonce.to_uppercase()).unwrap(),
        );
        let bad_response = bearer.refuse(&bad_headers);
        assert_eq!(bad_response.status(), StatusCode::UNAUTHORIZED);
        assert!(
            bad_response
                .headers()
                .get(LOOPBACK_CHALLENGE_PROOF_HEADER)
                .is_none()
        );
    }
}
