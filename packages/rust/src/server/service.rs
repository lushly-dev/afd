//! Public server error, HTTP options, and [`McpHttpService`] wrapper.

use std::fmt;

use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::StreamableHttpService;

use super::McpServer;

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
}

impl McpHttpService {
    pub(super) fn new(inner: StreamableHttpService<McpServer, LocalSessionManager>) -> Self {
        Self { inner }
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
