//! A per-request context hook for [`McpServer`](super::McpServer): the place where a host turns
//! what the transport knows about a request (HTTP headers, a verified-token extension) into the
//! [`CommandContext`] commands run with.
//!
//! [`McpServer::with_context_hook`](super::McpServer::with_context_hook) installs it. The hook
//! runs once per `tools/call`, before the confirmation gate and before the command is looked up,
//! and returns the context to run with or a [`CommandError`] that becomes the call's failed
//! `CommandResult`.
//!
//! # Security
//!
//! The hook is **trust-bearing**: whatever it puts on the context (the `actor` above all) is
//! believed by every command, middleware and journal downstream.
//!
//! - **Verify, then trust.** A header such as `X-Actor` is attacker-controlled unless something
//!   in front of the server has verified the request. Read identity only from values your own
//!   transport layer set after authenticating (a `tower` layer's request extension), never from
//!   a header a caller can send. This hook does not verify tokens; it receives whatever a layer
//!   in front of the service established.
//! - **Fail closed.** Return `Err` when the request cannot be attributed. Nothing runs: not the
//!   command, not a confirmation prompt, and an unknown tool name answers the same way as a real
//!   one, so a refused caller learns nothing about which tools exist.
//! - **A refusal is shown to the caller.** Only the `code`, `message`, `suggestion`, `retryable`
//!   and `recovery` of the [`CommandError`] reach the client; `details` and `cause` are dropped.
//!   Do not put the reason a credential was rejected, a user name or a policy name in the message.
//!   Log the reason on the server and return a generic one (`UNAUTHORIZED` or `FORBIDDEN`).
//! - **A panic is a refusal.** A hook that panics refuses the request with a generic
//!   `INTERNAL_ERROR`; the panic message is never sent.
//! - **The server keeps its own invariants.** After the hook, the context's `interface` is set to
//!   [`CommandInterface::Mcp`] and the call is marked remote (so `expose.mcp` is always enforced
//!   and an unexposed command stays indistinguishable from a missing one), a missing `trace_id`
//!   is refilled, a missing `actor`, `clock` or `random` falls back to the server's defaults, and
//!   the active context is the request's own (`_meta["dev.afd/context"]` or the connection's
//!   stack; see [`McpServer::with_contexts`](super::McpServer::with_contexts)), whatever the hook
//!   set. On a server with authorization (the `server-auth` feature), the hook sees the request's
//!   verified [`credentials`](crate::CommandContext::credentials) and the actor they map to by
//!   default, may map another actor, and cannot add, change or drop the credentials: the server
//!   restores the verified ones after it. Everything else, including `approval` evidence and
//!   `extra`, is exactly what the hook
//!   returns, except that `extra` also gets the request's declared context fields (below). Never
//!   copy request input into `approval`.
//! - **Declared context fields are the caller's claims, and the hook wins.** After the hook, each
//!   field declared with
//!   [`CommandRegistry::set_context_fields`](crate::CommandRegistry::set_context_fields) whose
//!   `_meta` key the request sends is added to `extra` under the field's name, unless the hook set
//!   that name (`spec/context-fields.md`, "Trusted code wins"). The hook does not see these
//!   values, so it never mistakes one for something verified. To overrule a caller's value, set
//!   the name yourself (`null` for none). The values are never read from HTTP headers.
//! - **The output budget ask works the same way.** `_meta["dev.afd/outputBudget"]` becomes the
//!   call's ask (`spec/output-budgets.md`, B2) unless the hook set one with
//!   [`CommandContext::with_output_budget_ask`]; the hook does not see the caller's value.
//! - **Every route.** The hook runs once for the call whatever the tool: a command's own tool, a
//!   grouped tool, `afd-call`, `afd-batch`, `afd-pipe`, `afd-discover`, `afd-detail` or an
//!   unknown name. Every batch item and pipeline step runs with its context.
//!
//! The hook also runs on `tasks/get`, `tasks/update` and `tasks/cancel`
//! ([`super::tasks`]), with [`ContextHookRequest::tool`] set to the method name: a task's owner is
//! the principal binding of the actor it leaves, so map the same actor there as on the call that
//! started the task. A refusal there is a JSON-RPC `-32600` carrying its `code` and `suggestion`.
//!
//! With [`super::McpServer::with_is_command_listed`] it also runs on `tools/list`.
//! A refusal there returns the same JSON-RPC error as a task request.
//! The hook does not cover `server/discover` or `initialize`; to refuse a request
//! before any MCP handling (a missing or invalid bearer token, for example), put a `tower` layer
//! in front of [`McpServer::streamable_http_service`](super::McpServer::streamable_http_service):
//! with the `server-auth` feature, the bearer layer of `afd::server::auth` is that layer.
//!
//! # Transports
//!
//! Over Streamable HTTP the request carries its [`http::request::Parts`], so the hook reads
//! headers and the extensions that layers in front of the service inserted. Over stdio there is
//! no such request: [`ContextHookRequest::http_parts`] is `None`, and the hook usually returns
//! the context unchanged (the process boundary is the trust boundary there).
//!
//! # Example
//!
//! ```no_run
//! use std::sync::Arc;
//! use afd::{server::McpServer, Actor, ActorKind, CommandError, CommandRegistry};
//!
//! // A layer in front of the service verifies the bearer token and inserts this extension.
//! #[derive(Clone)]
//! struct VerifiedCaller { id: String }
//!
//! let registry = Arc::new(CommandRegistry::new());
//! let server = McpServer::new(registry, "my-app", "1.0.0").with_context_hook(
//!     |request, context| async move {
//!         let Some(parts) = request.http_parts() else {
//!             return Ok(context); // stdio
//!         };
//!         match parts.extensions.get::<VerifiedCaller>() {
//!             Some(caller) => Ok(context.with_actor(Actor::new(ActorKind::Agent).with_id(&caller.id))),
//!             None => Err(CommandError::new("UNAUTHORIZED", "Authentication is required")
//!                 .with_suggestion("Send a valid bearer token")),
//!         }
//!     },
//! );
//! ```

use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use futures_util::FutureExt;
use rmcp::service::RequestContext;
use rmcp::RoleServer;
use serde_json::{Map, Value};

use crate::context_fields::ContextField;
use crate::{
    with_context_defaults, CommandContext, CommandError, CommandInterface, ContextDefaults,
};

/// What the hook is told about the request. Extra fields can be added without breaking hooks.
#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct ContextHookRequest {
    /// The `name` of the tool being called, as the client sent it. It may name a tool that does
    /// not exist or is not exposed to MCP: the hook runs first on purpose. On `tasks/get`,
    /// `tasks/update` and `tasks/cancel`, and on filtered `tools/list`, it is the method name.
    pub tool: String,
    request: RequestContext<RoleServer>,
}

impl ContextHookRequest {
    pub(crate) fn new(tool: &str, request: &RequestContext<RoleServer>) -> Self {
        Self {
            tool: tool.to_owned(),
            request: request.clone(),
        }
    }

    /// The SDK's request context: `meta`, `extensions`, the `peer` and the cancellation token.
    pub fn request_context(&self) -> &RequestContext<RoleServer> {
        &self.request
    }

    /// The HTTP request's head (method, URI, headers and the extensions inserted by layers in
    /// front of the service). `None` over stdio.
    pub fn http_parts(&self) -> Option<&http::request::Parts> {
        self.request.extensions.get::<http::request::Parts>()
    }

    /// A request header as text. `None` over stdio, when the header is absent, or when its value
    /// is not visible ASCII. With repeated headers, the first.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.http_parts()?.headers.get(name)?.to_str().ok()
    }
}

/// The stored hook. Build one with [`McpServer::with_context_hook`](super::McpServer::with_context_hook).
pub(crate) type ContextHook = Arc<
    dyn Fn(
            ContextHookRequest,
            CommandContext,
        ) -> BoxFuture<'static, Result<CommandContext, CommandError>>
        + Send
        + Sync,
>;

pub(crate) fn boxed<F, Fut>(hook: F) -> ContextHook
where
    F: Fn(ContextHookRequest, CommandContext) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<CommandContext, CommandError>> + Send + 'static,
{
    Arc::new(move |request, context| hook(request, context).boxed())
}

/// A refusal as the caller sees it: nothing beyond the five fields a client can act on.
fn visible(error: CommandError) -> CommandError {
    CommandError {
        details: None,
        cause: None,
        ..error
    }
}

/// A context hook's refusal of a task or list request, as a JSON-RPC error: only the fields a
/// client can act on (the hook's refusal already has no `details`).
pub(crate) fn hook_refusal(error: CommandError) -> rmcp::ErrorData {
    let mut data = Map::new();
    data.insert("code".into(), serde_json::json!(error.code));
    if let Some(suggestion) = &error.suggestion {
        data.insert("suggestion".into(), serde_json::json!(suggestion));
    }
    rmcp::ErrorData::invalid_request(error.message, Some(Value::Object(data)))
}

/// The same verified identity, trace and defaults for tool calls and host-filtered lists.
pub(super) async fn request_context(
    server: &super::McpServer,
    name: &str,
    context: &RequestContext<RoleServer>,
    credentials: Option<Arc<crate::Credentials>>,
) -> Result<(CommandContext, ContextDefaults), Box<CommandError>> {
    let mut base = server.base_context();
    match super::router::trace_id() {
        Ok(Some(id)) => base = base.with_trace_id(id),
        Ok(None) => {}
        Err(message) => {
            return Err(Box::new(
                CommandError::new(crate::error_codes::COMMAND_EXECUTION_ERROR, message)
                    .with_suggestion("The system random source failed; try again later"),
            ));
        }
    }
    // Verified credentials (`spec/authorization.md`, M4): the hook sees them and the actor they
    // map to by default, `{ kind: "agent", id: <clientId>, onBehalfOf: <subject> }`, which also
    // replaces an actor the hook removes.
    let mut defaults = server.inner.context_defaults.clone();
    if let Some(credentials) = &credentials {
        base.credentials = Some(Arc::clone(credentials));
        base.actor = Some(credentials.default_actor());
        defaults.actor = Some(credentials.default_actor());
    }
    let mut base = build_context(
        server.inner.context_hook.as_ref(),
        &defaults,
        name,
        context,
        base,
    )
    .await?;
    // Only the server sets credentials, from the verified request: the hook cannot add, change
    // or drop them.
    base.credentials = credentials;
    Ok((base, defaults))
}

/// Build the context a tool call runs with.
///
/// `base` already carries the trace id, the `mcp` interface and the remote flag. Without a hook the result is
/// `base` with the server's defaults; with one, the hook's answer is normalized so it cannot
/// drop the server's invariants (see the module docs).
pub(crate) async fn build_context(
    hook: Option<&ContextHook>,
    defaults: &ContextDefaults,
    tool: &str,
    request: &RequestContext<RoleServer>,
    base: CommandContext,
) -> Result<CommandContext, Box<CommandError>> {
    let base = with_context_defaults(base, defaults);
    let Some(hook) = hook else {
        return Ok(base);
    };
    let trace_id = base.trace_id.clone();
    let instance_guard = base.server().instance_guard;
    // The hook is given the defaults too, so it can refine the actor rather than start over.
    let answer =
        AssertUnwindSafe(async { hook(ContextHookRequest::new(tool, request), base).await })
            .catch_unwind()
            .await;
    let mut context = match answer {
        Ok(Ok(context)) => context,
        Ok(Err(error)) => return Err(Box::new(visible(error))),
        Err(_) => return Err(Box::new(super::panic_guard::internal_failure())),
    };
    context.interface = Some(CommandInterface::Mcp);
    context.server_mut().remote = true;
    context.server_mut().instance_guard = instance_guard;
    if context.trace_id.as_deref().is_none_or(str::is_empty) {
        context.trace_id = trace_id;
    }
    Ok(with_context_defaults(context, defaults))
}

/// Add each declared field's value from a request's `_meta` to `context.extra`, under the field's
/// name (`spec/context-fields.md`, "Values"), as TypeScript's `contextFieldValues` does.
///
/// `context` is [`build_context`]'s answer. The server's base context has no `extra`, so a name
/// already there was set by the hook, which is trusted and keeps it, even a `null`. Undeclared
/// `_meta` keys are never read. The values are not checked here: [`CommandRegistry::execute`]
/// validates them for every command a call runs, as it does in process.
///
/// [`CommandRegistry::execute`]: crate::CommandRegistry::execute
pub(crate) fn add_declared_fields(
    fields: &[ContextField],
    meta: &Map<String, Value>,
    context: &mut CommandContext,
) {
    // The output budget ask (`spec/output-budgets.md`, B2) is read from the same place, with the
    // same precedence: an ask the hook set wins. `null` is no ask; an invalid value is kept so
    // that `CommandRegistry::execute` fails the call, as it does for a declared field.
    if context.output_budget_ask.is_none() {
        context.output_budget_ask = meta
            .get(crate::output_budget::AFD_OUTPUT_BUDGET_META_KEY)
            .filter(|value| !value.is_null())
            .cloned();
    }
    for field in fields {
        if let Some(value) = meta.get(&field.meta) {
            context
                .extra
                .entry(field.name.clone())
                .or_insert_with(|| value.clone());
        }
    }
}
