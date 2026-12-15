//! Public server error, HTTP options, and [`McpHttpService`] wrapper.

use std::convert::Infallible;
use std::fmt;
use std::sync::Arc;

use http_body_util::BodyExt as _;
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::ServiceExt;

use crate::ContextStack;

use super::card::{reject_disallowed_host, reject_oversized_body, PreparedServerCard};
use super::subscriptions::{
    handle_http_listen, is_http_listen_request, serve_io_with_subscriptions,
};
use super::{instance_state, new_connection_id, McpServer};

/// Why constructing, validating or starting an [`McpServer`] failed.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum ServerError {
    /// Tool strategy or `first_class_tools` configuration is invalid.
    InvalidStrategy(String),
    /// A configured resource provider broke a resource rule (`spec/mcp-resources.md`, R2).
    InvalidResources(String),
    /// [`super::ServerInstances::Multiple`] is declared while a per-process default is active.
    InvalidInstances(String),
    /// The shared confirmation key is invalid (for example shorter than 32 bytes).
    InvalidConfirmationKey(String),
    /// A configured MCP Server Card broke `spec/server-card.md` (SC2).
    InvalidServerCard(String),
    /// A static [`PublicDocument`](super::PublicDocument) was constructed with an invalid header value.
    InvalidPublicDocument(String),
    /// Opt-in MCP resource subscription configuration broke `spec/resource-subscriptions.md` (RS1).
    InvalidResourceSubscriptions(String),
    /// An authorization-only builder was called without [`McpServer::with_authorization`].
    AuthorizationNotConfigured(String),
    /// The transport (for example stdio) failed to start or stopped with an error.
    Transport(String),
    /// Underlying command registry registration, context, or idempotency check failed.
    Registry(crate::RegistryError),
}

impl fmt::Display for ServerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidStrategy(message)
            | Self::InvalidResources(message)
            | Self::InvalidInstances(message)
            | Self::InvalidConfirmationKey(message)
            | Self::InvalidServerCard(message)
            | Self::InvalidPublicDocument(message)
            | Self::InvalidResourceSubscriptions(message)
            | Self::AuthorizationNotConfigured(message)
            | Self::Transport(message) => f.write_str(message),
            Self::Registry(error) => fmt::Display::fmt(error, f),
        }
    }
}

impl std::error::Error for ServerError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Registry(error) => Some(error),
            _ => None,
        }
    }
}

impl From<crate::RegistryError> for ServerError {
    fn from(error: crate::RegistryError) -> Self {
        Self::Registry(error)
    }
}

/// The Streamable HTTP MCP service returned by [`McpServer::streamable_http_service`] and
/// [`McpServer::try_streamable_http_service`].
///
/// Implements `Clone` and `tower_service::Service<http::Request<B>>`, so it mounts directly in
/// `axum` or any `tower` stack without exposing `rmcp`'s transport types in caller signatures.
#[derive(Clone)]
pub struct McpHttpService {
    inner: StreamableHttpService<McpServer, LocalSessionManager>,
    server: McpServer,
    server_card: Option<Arc<PreparedServerCard>>,
    allowed_hosts: Arc<[String]>,
    allowed_origins: Arc<[String]>,
    max_body_bytes: usize,
    nested_mount: bool,
}

impl McpHttpService {
    pub(super) fn new(
        inner: StreamableHttpService<McpServer, LocalSessionManager>,
        server: McpServer,
        server_card: Option<Arc<PreparedServerCard>>,
        allowed_hosts: Vec<String>,
        allowed_origins: Vec<String>,
        max_body_bytes: usize,
    ) -> Self {
        Self {
            inner,
            server,
            server_card,
            allowed_hosts: Arc::from(allowed_hosts),
            allowed_origins: Arc::from(allowed_origins),
            max_body_bytes,
            nested_mount: false,
        }
    }

    /// Opt into matching `/server-card` in addition to `<mcp-path>/server-card`, for hosts that
    /// mount this service behind a prefix-stripping router such as
    /// `axum::Router::nest_service("/mcp", service)` (`spec/server-card.md`, SC1).
    ///
    /// Direct mounts leave this off so `/server-card` is not exposed when the configured card
    /// route is `<mcp-path>/server-card`.
    #[must_use]
    pub fn with_nested_mount(mut self) -> Self {
        self.nested_mount = true;
        self
    }
}

impl fmt::Debug for McpHttpService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("McpHttpService").finish_non_exhaustive()
    }
}

impl<B> tower_service::Service<http::Request<B>> for McpHttpService
where
    B: http_body::Body<Data = bytes::Bytes> + Send + 'static,
    B::Error: fmt::Display + Into<Box<dyn std::error::Error + Send + Sync>>,
{
    type Response =
        <StreamableHttpService<McpServer, LocalSessionManager> as tower_service::Service<
            http::Request<B>,
        >>::Response;
    type Error =
        <StreamableHttpService<McpServer, LocalSessionManager> as tower_service::Service<
            http::Request<B>,
        >>::Error;
    type Future =
        <StreamableHttpService<McpServer, LocalSessionManager> as tower_service::Service<
            http::Request<B>,
        >>::Future;

    fn poll_ready(
        &mut self,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        <StreamableHttpService<McpServer, LocalSessionManager> as tower_service::Service<
            http::Request<B>,
        >>::poll_ready(&mut self.inner, cx)
    }

    fn call(&mut self, req: http::Request<B>) -> Self::Future {
        if let Some(card) = &self.server_card {
            if card.matches_path(req.uri().path(), self.nested_mount) {
                let card = Arc::clone(card);
                let allowed_hosts = Arc::clone(&self.allowed_hosts);
                let max_body_bytes = self.max_body_bytes;
                return Box::pin(async move {
                    let (parts, body) = req.into_parts();
                    let response = if let Some(err) = reject_disallowed_host(
                        parts.version,
                        &parts.uri,
                        &parts.headers,
                        &allowed_hosts,
                    ) {
                        err
                    } else if let Some(err) =
                        reject_oversized_body(&parts.headers, body, max_body_bytes).await
                    {
                        err
                    } else {
                        card.respond(&parts.method, &parts.headers)
                    };
                    let boxed = response
                        .map(|body| body.map_err(|never: Infallible| match never {}).boxed());
                    Ok(boxed)
                });
            }
        }
        if let Some(hub) = self.server.inner.subscriptions.clone() {
            if is_http_listen_request(req.method(), req.headers()) {
                let server = self.server.clone();
                let allowed_hosts = Arc::clone(&self.allowed_hosts);
                let allowed_origins = Arc::clone(&self.allowed_origins);
                let max_body_bytes = self.max_body_bytes;
                return Box::pin(async move {
                    Ok(handle_http_listen(
                        server,
                        hub,
                        req,
                        &allowed_hosts,
                        &allowed_origins,
                        max_body_bytes,
                    )
                    .await)
                });
            }
        }
        self.inner.call(req)
    }
}

/// Origin, Host and body-size policy for [`McpServer::streamable_http_service`].
#[derive(Debug, Clone)]
pub struct HttpOptions {
    /// Accepted `Host` names (with or without a port). Default: loopback names.
    pub allowed_hosts: Vec<String>,
    /// Accepted browser `Origin` values (scheme, host and port). An `Origin` that is not
    /// listed is refused with 403; requests without one pass. Default: none.
    pub allowed_origins: Vec<String>,
    /// Largest request body in bytes. Default: 1 MiB.
    pub max_body_bytes: usize,
}

impl Default for HttpOptions {
    fn default() -> Self {
        Self {
            allowed_hosts: ["localhost", "127.0.0.1", "[::1]"]
                .into_iter()
                .map(str::to_string)
                .collect(),
            allowed_origins: Vec::new(),
            max_body_bytes: 1024 * 1024,
        }
    }
}

impl McpServer {
    /// The Streamable HTTP endpoint as a `tower` service ([`McpHttpService`]), for mounting in an
    /// HTTP server (for example `axum::Router::nest_service("/mcp", ...)`).
    ///
    /// # Panics
    /// When [`Self::validate`] fails or a configured [`Self::with_serve_guard`] refuses serving.
    /// Use [`Self::try_streamable_http_service`] to handle both errors without panicking.
    pub fn streamable_http_service(&self, options: HttpOptions) -> McpHttpService {
        self.try_streamable_http_service(options)
            .unwrap_or_else(|message| panic!("{message}"))
    }

    /// [`Self::streamable_http_service`], refusing to start when the server's configuration is
    /// invalid or a configured [`Self::with_serve_guard`] refuses serving.
    ///
    /// # Errors
    /// Returns [`ServerError`] from [`Self::validate`] or [`ServerError::Transport`] when a
    /// [`Self::with_serve_guard`] refuses serving.
    pub fn try_streamable_http_service(
        &self,
        options: HttpOptions,
    ) -> Result<McpHttpService, ServerError> {
        self.validate_strategy()?;
        self.validate_resources()
            .map_err(ServerError::InvalidResources)?;
        self.validate_idempotency()?;
        self.validate_task_commands()?;
        let warning = self.validate_instances()?;
        instance_state::warn_instances_once(warning.as_deref());
        let serve_guard: Option<Arc<dyn std::any::Any + Send + Sync>> = self
            .acquire_serve_guard()
            .map_err(ServerError::Transport)?
            .map(Arc::from);
        let mut config = StreamableHttpServerConfig::default()
            .with_legacy_session_mode(false)
            .with_json_response(true)
            .with_max_request_body_bytes(options.max_body_bytes);
        let allowed_hosts = options.allowed_hosts.clone();
        let allowed_origins = options.allowed_origins.clone();
        let max_body_bytes = options.max_body_bytes;
        config.allowed_hosts = options.allowed_hosts;
        config.allowed_origins = options.allowed_origins;
        let config = config.enforce_origin_validation_if_empty();
        // Stateless HTTP: a 2025 request cannot receive server-sent requests, and has no session
        // to hold a context stack.
        let mut server = self.clone().with(|inner| {
            inner.legacy_back_channel = false;
            inner.serves_http = true;
        });
        server.session = None;
        let server_card = server.inner.server_card.clone();
        let http_server = server.clone();
        Ok(McpHttpService::new(
            StreamableHttpService::new(
                move || {
                    let _keep_serve_guard = &serve_guard;
                    Ok(server.clone())
                },
                Arc::new(LocalSessionManager::default()),
                config,
            ),
            http_server,
            server_card,
            allowed_hosts,
            allowed_origins,
            max_body_bytes,
        ))
    }

    /// Clone this server for a new non-HTTP connection with a fresh MCP context stack and
    /// connection identifier (the same per-connection isolation [`Self::serve_stdio`] applies).
    ///
    /// Note that this clone shares the underlying task runtime with `self`. Call
    /// [`Self::with_task_store`] on the returned server when each connection needs an isolated
    /// task store and isolated [`Self::cancel_running_tasks`] scope.
    #[must_use]
    pub fn for_new_connection(&self) -> Self {
        Self {
            session: Some(ContextStack::new()),
            connection: new_connection_id(),
            connection_guard: Arc::new(std::sync::Mutex::new(None)),
            legacy_subscriptions: Arc::new(std::sync::Mutex::new(None)),
            ..self.clone()
        }
    }

    /// Serve MCP over an arbitrary newline-delimited JSON-RPC `(read, write)` pair (such as
    /// in-memory duplex streams or custom pipes) until the client disconnects.
    ///
    /// Applies the same trusted-transport (M1), validation, serve-guard, and dual-era resource
    /// subscription handling as [`Self::serve_stdio`].
    ///
    /// # Errors
    /// Returns [`ServerError`] when [`Self::validate`] fails or when the transport cannot be
    /// established or stops with an error.
    pub async fn serve_io<R, W>(self, read: R, write: W) -> Result<(), ServerError>
    where
        R: tokio::io::AsyncRead + Unpin + Send + 'static,
        W: tokio::io::AsyncWrite + Unpin + Send + 'static,
    {
        self.validate()?;
        let _serve_guard = self.acquire_serve_guard().map_err(ServerError::Transport)?;
        // One connection, one context stack. The process/pipe boundary is stdio's trust boundary,
        // so an authorized server serves it without credentials (`spec/authorization.md`, M1).
        let server = self
            .for_new_connection()
            .with(|inner| inner.trusted_transport = true);
        if let Some(hub) = server.inner.subscriptions.clone() {
            let server = server.with(|inner| inner.serves_modern_stdio_subscriptions = true);
            return serve_io_with_subscriptions(server, hub, read, write).await;
        }
        let service = server.serve((read, write)).await.map_err(|error| {
            ServerError::Transport(format!("MCP stdio server failed to start: {error}"))
        })?;
        service
            .waiting()
            .await
            .map(|_| ())
            .map_err(|error| ServerError::Transport(format!("MCP stdio server stopped: {error}")))
    }

    /// Serve MCP over the process's stdin and stdout until the client disconnects.
    ///
    /// # Errors
    /// Returns [`ServerError`] when [`Self::validate`] fails or when the stdio transport cannot
    /// be established or stops with an error.
    pub async fn serve_stdio(self) -> Result<(), ServerError> {
        self.serve_io(tokio::io::stdin(), tokio::io::stdout()).await
    }
}

trait OriginValidation {
    fn enforce_origin_validation_if_empty(self) -> Self;
}

impl OriginValidation for StreamableHttpServerConfig {
    /// `rmcp` skips Origin validation when the allowlist is empty; an AFD server refuses any
    /// browser `Origin` it was not told about instead.
    fn enforce_origin_validation_if_empty(self) -> Self {
        if self.allowed_origins.is_empty() {
            self.enforce_origin_validation()
        } else {
            self
        }
    }
}
