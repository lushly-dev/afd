//! The server's authorization hooks (`spec/authorization.md`): the real checks with the
//! `server-auth` feature, and no-ops without it, so the routing code reads the same either way.

use std::sync::Arc;

use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer};
use serde_json::{Map, Value};

use crate::commands::{ScopeCheck, Visibility};
use crate::{CommandError, Credentials};

use super::McpServer;

/// The server's authorization configuration, if any.
#[cfg(feature = "server-auth")]
pub(crate) type AuthConfig = Option<Arc<super::auth::Authorization>>;
/// Nothing to configure without `server-auth`.
#[cfg(not(feature = "server-auth"))]
#[derive(Clone, Default)]
pub(crate) struct AuthConfig;

/// Whether authorization (a bearer token verifier) is configured on `server`.
#[cfg(feature = "server-auth")]
pub(crate) fn is_configured(server: &McpServer) -> bool {
    server.inner.auth.is_some()
}

/// Authorization is never configured without the `server-auth` feature.
#[cfg(not(feature = "server-auth"))]
pub(crate) fn is_configured(_server: &McpServer) -> bool {
    false
}

/// The configured scope qualifier, which tool metadata prefixes to each command's scopes
/// (`spec/authorization.md`, M6, "Tool metadata"): `tools/list` `_meta.scopes` and `afd-detail`.
#[cfg(feature = "server-auth")]
pub(crate) fn scope_qualifier(server: &McpServer) -> Option<&str> {
    server
        .inner
        .auth
        .as_ref()
        .and_then(|auth| auth.metadata.scope_qualifier())
}

/// No qualifier without the `server-auth` feature.
#[cfg(not(feature = "server-auth"))]
pub(crate) fn scope_qualifier(_server: &McpServer) -> Option<&str> {
    None
}

/// The verified credentials of a tool call's request, or the `UNAUTHORIZED` refusal of an HTTP
/// request the bearer layer did not verify (M1: fail closed, before anything runs).
#[cfg(feature = "server-auth")]
pub(crate) fn call_credentials(
    server: &McpServer,
    context: &RequestContext<RoleServer>,
) -> Result<Option<Arc<Credentials>>, Box<CommandError>> {
    let Some(auth) = &server.inner.auth else {
        return Ok(None);
    };
    super::auth::request_credentials(auth, server.inner.trusted_transport, context)
        .map_err(|refused| Box::new(refused.command_error(auth)))
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn call_credentials(
    _server: &McpServer,
    _context: &RequestContext<RoleServer>,
) -> Result<Option<Arc<Credentials>>, Box<CommandError>> {
    Ok(None)
}

/// Fail closed and check the required scopes of a request that names no command
/// (`tools/list`, `server/discover`, `resources/*`, `initialize` and the rest).
#[cfg(feature = "server-auth")]
pub(crate) fn check_request(
    server: &McpServer,
    context: &RequestContext<RoleServer>,
) -> Result<Option<Arc<Credentials>>, ErrorData> {
    let Some(auth) = &server.inner.auth else {
        return Ok(None);
    };
    super::auth::check_request(auth, server.inner.trusted_transport, context)
        .map_err(|refused| super::auth::error_data(auth, &refused))
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn check_request(
    _server: &McpServer,
    _context: &RequestContext<RoleServer>,
) -> Result<Option<Arc<Credentials>>, ErrorData> {
    Ok(None)
}

/// After routing (M6): the `INSUFFICIENT_SCOPE` failure of a call of `tool` with `args` by a
/// caller with `credentials`, or `None` to proceed.
#[cfg(feature = "server-auth")]
pub(crate) fn call_refusal(
    server: &McpServer,
    tool: &str,
    args: &Map<String, Value>,
    credentials: Option<&Credentials>,
) -> Option<CommandError> {
    let (Some(auth), Some(credentials)) = (&server.inner.auth, credentials) else {
        return None;
    };
    match super::auth::scopes::call_decision(server, auth, tool, args, credentials) {
        super::auth::scopes::RequestDecision::Proceed => None,
        super::auth::scopes::RequestDecision::Forbidden(missing) => {
            Some(super::auth::insufficient_scope(auth, &missing))
        }
    }
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn call_refusal(
    _server: &McpServer,
    _tool: &str,
    _args: &Map<String, Value>,
    _credentials: Option<&Credentials>,
) -> Option<CommandError> {
    None
}

/// The refusal of a `tasks/*` request by a task's owner whose token no longer holds what the
/// task's command needs (its `scopes`, or the resolver's `visible`), as a JSON-RPC error; `None`
/// to proceed. The required scopes are checked before, with the request.
#[cfg(feature = "server-auth")]
pub(crate) fn task_refusal(
    server: &McpServer,
    command: &str,
    credentials: Option<&Credentials>,
) -> Option<ErrorData> {
    let (Some(auth), Some(credentials)) = (&server.inner.auth, credentials) else {
        return None;
    };
    super::auth::task_refusal(server, auth, command, credentials)
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn task_refusal(
    _server: &McpServer,
    _command: &str,
    _credentials: Option<&Credentials>,
) -> Option<ErrorData> {
    None
}

/// Inline `INSUFFICIENT_SCOPE` refusal for a gated task's creating call on its validated input
/// snapshot (`spec/tasks.md`; `ScopeDecision::Defer` counts as failure).
#[cfg(feature = "server-auth")]
pub(crate) fn task_input_command_error(
    server: &McpServer,
    command: &str,
    input: &Value,
    credentials: Option<&Credentials>,
) -> Option<CommandError> {
    let (Some(auth), Some(credentials)) = (&server.inner.auth, credentials) else {
        return None;
    };
    super::auth::task_input_command_error(server, auth, command, input, credentials)
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn task_input_command_error(
    _server: &McpServer,
    _command: &str,
    _input: &Value,
    _credentials: Option<&Credentials>,
) -> Option<CommandError> {
    None
}

/// JSON-RPC `-32600` (`INSUFFICIENT_SCOPE`) refusal for `tasks/get` or `tasks/update` on the
/// task's stored input snapshot (`spec/tasks.md`; `ScopeDecision::Defer` counts as failure).
#[cfg(feature = "server-auth")]
pub(crate) fn task_input_refusal(
    server: &McpServer,
    command: &str,
    input: &Value,
    credentials: Option<&Credentials>,
) -> Option<ErrorData> {
    let (Some(auth), Some(credentials)) = (&server.inner.auth, credentials) else {
        return None;
    };
    super::auth::task_input_refusal(server, auth, command, input, credentials)
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn task_input_refusal(
    _server: &McpServer,
    _command: &str,
    _input: &Value,
    _credentials: Option<&Credentials>,
) -> Option<ErrorData> {
    None
}

/// Whether a task's `command` still exists for its owner with `credentials` (M6, "Hidden
/// commands"); always without authorization or credentials.
#[cfg(feature = "server-auth")]
pub(crate) fn task_known(
    server: &McpServer,
    command: &str,
    credentials: Option<&Credentials>,
) -> bool {
    match (&server.inner.auth, credentials) {
        (Some(auth), Some(credentials)) => super::auth::task_known(auth, command, credentials),
        _ => true,
    }
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn task_known(
    _server: &McpServer,
    _command: &str,
    _credentials: Option<&Credentials>,
) -> bool {
    true
}

/// The listing filter for a caller with `credentials` (M6, "Listing").
#[cfg(feature = "server-auth")]
pub(crate) fn visibility(
    server: &McpServer,
    credentials: Option<&Arc<Credentials>>,
) -> Option<Visibility> {
    super::auth::visibility(
        server.inner.auth.as_ref()?,
        &server.inner.registry,
        credentials,
    )
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn visibility(
    _server: &McpServer,
    _credentials: Option<&Arc<Credentials>>,
) -> Option<Visibility> {
    None
}

/// Which commands exist for a caller with `credentials` (M6, "Hidden commands"), when the
/// server filters listings and has a resolver.
#[cfg(feature = "server-auth")]
pub(crate) fn known(
    server: &McpServer,
    credentials: Option<&Arc<Credentials>>,
) -> Option<Visibility> {
    super::auth::known(
        server.inner.auth.as_ref()?,
        &server.inner.registry,
        credentials,
    )
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn known(
    _server: &McpServer,
    _credentials: Option<&Arc<Credentials>>,
) -> Option<Visibility> {
    None
}

/// The execute-time scope check (M6, "At execution") for a caller with credentials, when the
/// server's authorization has a resolver.
#[cfg(feature = "server-auth")]
pub(crate) fn execution_check(
    server: &McpServer,
    credentials: Option<&Arc<Credentials>>,
) -> Option<ScopeCheck> {
    credentials?;
    super::auth::execution_check(server.inner.auth.as_ref()?)
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn execution_check(
    _server: &McpServer,
    _credentials: Option<&Arc<Credentials>>,
) -> Option<ScopeCheck> {
    None
}

/// Whether the server has authorization, so every HTTP request it serves carries verified
/// credentials.
#[cfg(feature = "server-auth")]
pub(crate) fn configured(server: &McpServer) -> bool {
    server.inner.auth.is_some()
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn configured(_server: &McpServer) -> bool {
    false
}

/// Whether `tools/list` varies by authorization, so its `cacheScope` is `private`.
#[cfg(feature = "server-auth")]
pub(crate) fn filters_listing(server: &McpServer) -> bool {
    server
        .inner
        .auth
        .as_ref()
        .is_some_and(|auth| auth.filter_tools_by_scope)
}

#[cfg(not(feature = "server-auth"))]
pub(crate) fn filters_listing(_server: &McpServer) -> bool {
    false
}
