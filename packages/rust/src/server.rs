//! MCP server for a [`CommandRegistry`] (feature `server`).
//!
//! Built on the official MCP Rust SDK (`rmcp`), which serves MCP 2026-07-28 statelessly
//! (per-request `_meta`, `server/discover`, the `MCP-Protocol-Version`, `Mcp-Method` and
//! `Mcp-Name` headers, `resultType`) and 2025 clients that open with `initialize`, on one
//! Streamable HTTP endpoint or one stdio connection.
//!
//! Only commands exposed to MCP (`expose.mcp`) are listed or callable. An unknown or
//! unexposed tool returns a `COMMAND_NOT_FOUND` `CommandResult` as the tool result, so private
//! commands are indistinguishable from missing ones (`spec/error-codes.md`, D4).
//!
//! [`McpServer::with_tool_strategy`] chooses how `tools/list` presents the commands: individual
//! (the default, as in every language), grouped, lazy or hybrid (see [`strategy`]); a hybrid server
//! also needs [`McpServer::with_first_class_tools`] and checks it when it starts serving
//! ([`McpServer::validate`]). Every strategy serves
//! the meta-tools `afd-call`, `afd-batch`, `afd-pipe`, `afd-discover` and `afd-detail` (see
//! [`meta_tools`]), and routes each through the same exposure, context and confirmation checks
//! and the same [`CommandRegistry::execute`] as a command's own tool, so the
//! registry's middleware, the approval middleware among them, wraps every execution.
//!
//! [`McpServer::with_contexts`] scopes commands by context ([`crate::contexts`]) and registers
//! `afd-context-list`, `afd-context-enter` and `afd-context-exit`. An MCP 2026-07-28 request
//! selects its context with `_meta["dev.afd/context"]` (stateless: the context tools never store
//! anything); a 2025 stdio connection keeps one context stack; a 2025 request over the
//! stateless Streamable HTTP endpoint has no session, so it has no active context and the
//! context tools return `SESSION_REQUIRED`.
//!
//! `afd-help` reports `toolStrategy` (and, on a hybrid server, `firstClassTools` and each
//! command's `firstClass`) when it runs behind this server. `tools/list` and `server/discover`
//! share cache hints unless listings are filtered. Host filtering makes `tools/list` private
//! with zero TTL. `tools.listChanged` is `false` and no strategy sends
//! `notifications/tools/list_changed`.
//!
//! Every tool result on every route carries the whole result (a `CommandResult`, or the batch or
//! pipeline result) as `structuredContent` next to the JSON text. Under the individual strategy a
//! command with `returns` advertises a top-level `outputSchema`
//! ([`McpServer::with_advertise_output_schema`] switches that off), as TypeScript does.
//! [`McpServer::with_context_hook`] sets the per-request context (the actor) from the transport;
//! read [`context_hook`] before using it.
//!
//! The registry's declared context fields ([`CommandRegistry::set_context_fields`],
//! `spec/context-fields.md`) reach every `tools/call` from `params._meta[field.meta]`, on both
//! eras and both transports, into [`CommandContext::extra`] under the field's name; a name the
//! context hook set wins, undeclared `_meta` keys are dropped, and
//! [`CommandRegistry::execute`] validates each value (an invalid one is a `VALIDATION_ERROR`
//! tool result naming the field). They never change `tools/list`. `server/discover` lists them
//! under `_meta["dev.afd/context-fields"]`, and `afd-help` returns them as `contextFields`.
//!
//! A call's output budget ask (`spec/output-budgets.md`, B2) arrives the same way, in
//! `params._meta["dev.afd/outputBudget"]` as `{ "maxBytes": n }`, with the same precedence (an ask
//! the context hook set with [`CommandContext::with_output_budget_ask`] wins) and the same
//! `VALIDATION_ERROR` for an invalid one, for every command the call runs, each batch item and
//! each pipeline step. A command's declared budget is listed on its tool's
//! `_meta["dev.afd/outputBudget"]`, in grouped `_meta.actions` and in `afd-detail`; an ask never
//! changes `tools/list`.
//!
//! For clients that cannot set `_meta`, the five meta-tools take an optional `meta` argument
//! (`spec/context-fields.md`, "Clients that cannot set `_meta`"): its `dev.afd/context`,
//! `dev.afd/outputBudget` and declared field keys count as `_meta` for the whole call, the
//! context hook, the active context and the fields alike. Other keys are dropped; a key also in `_meta` with a different value, or
//! a `meta` that is not an object, is a `VALIDATION_ERROR` tool result.
//!
//! [`McpServer::with_confirmations`] enforces `confirm_prompt` (see [`confirmations`]). A
//! [host-verified](crate::CommandConfirmationMode::HostVerified) command is confirmed only by the
//! host's [`HumanRelay`] ([`McpServer::with_human_relay`]; see [`human_relay`]), whatever that
//! option says.
//!
//! A command that declares [`TaskSupport`](crate::TaskSupport) runs as an MCP task for a request
//! that declares the Tasks extension (`spec/tasks.md`): the server declares the
//! extension, answers `tasks/get`, `tasks/update` and `tasks/cancel` for the task's owner only, and
//! keeps tasks in a [`TaskStore`] ([`McpServer::with_task_store`]; see [`tasks`]).
//!
//! A panicking command handler is a `COMMAND_EXECUTION_ERROR` result on every route (the
//! registry catches it, so a batch item or pipeline step fails alone and the journal records
//! it). A panic in code outside the registry, such as a [`McpServer::with_group_by`] closure,
//! would otherwise end `rmcp`'s request task and leave the client waiting: the server guards
//! each request, and answers a generic `INTERNAL_ERROR` (a `-32603` error for `tools/list`) with
//! no panic message. Only unwinding panics are caught; with `panic = "abort"` the process aborts.
//!
//! ```no_run
//! # async fn run() -> Result<(), afd::server::ServerError> {
//! use std::sync::Arc;
//! use afd::{server::McpServer, CommandRegistry};
//!
//! let registry = Arc::new(CommandRegistry::new());
//! McpServer::new(registry, "my-app", "1.0.0").serve_stdio().await
//! # }
//! ```

use std::collections::HashSet;
use std::sync::Arc;

/// Re-export of the `rmcp` crate that [`McpServer`]'s `rmcp::ServerHandler` implementation is
/// tied to (`rmcp 3.x`).
///
/// An `rmcp` major version bump is a breaking change for callers that use `McpServer` directly as
/// an `rmcp::ServerHandler` (for example with `rmcp::ServiceExt::serve` on a custom transport).
/// Streamable HTTP callers can use [`McpHttpService`] without naming `rmcp` types.
pub use rmcp;

use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer};
use serde_json::{json, Value};

use crate::commands::{ToolSurface, Visibility};
use crate::contexts::{ContextConfig, ContextScope, ContextStack, AFD_CONTEXT_META_KEY};
use crate::{
    with_context_defaults, Actor, ActorKind, Clock, CommandContext, CommandDefinition,
    CommandError, CommandInterface, CommandRegistry, ContextDefaults, RandomSource,
};

/// The MCP revision served statelessly.
pub const MODERN_PROTOCOL_VERSION: &str = "2026-07-28";

/// The Skills extension's identifier (SEP-2640), declared in `capabilities.extensions`.
pub const SKILLS_EXTENSION_ID: &str = rmcp::model::SKILLS_EXTENSION_ID;

/// Default freshness hint of `tools/list` results (5 minutes).
pub const DEFAULT_TOOLS_LIST_TTL_MS: u64 = 300_000;

/// A synchronous host decision for one scope-visible command and the current request.
pub type CommandListingPredicate =
    Arc<dyn Fn(&CommandDefinition, &CommandContext) -> bool + Send + Sync>;

pub mod approver;
#[cfg(feature = "server-auth")]
#[cfg_attr(docsrs, doc(cfg(feature = "server-auth")))]
pub mod auth;
mod authz;
pub mod card;
pub mod confirmations;
pub mod context_hook;
mod encoding;
mod handler;
pub mod human_relay;
mod inline_tasks;
mod instance_state;
mod meta_argument;
pub mod meta_tools;
mod panic_guard;
mod resources;
mod router;
mod service;
mod skills;
pub mod strategy;
mod structured;
pub mod subscriptions;
pub mod tasks;
pub use approver::{ApproverPredicate, AFD_APPROVAL_META_KEY};
pub use card::{
    apply_public_cors_headers, compute_etag, etag_matches, etag_matches_bytes, plain_text_error,
    reject_disallowed_host, reject_disallowed_host_strict, reject_oversized_body, PublicDocument,
    ServerCard, ServerCardRepository, SERVER_CARD_CACHE_CONTROL, SERVER_CARD_MEDIA_TYPE,
    SERVER_CARD_SCHEMA_URL,
};
use confirmations::Gate;
pub use confirmations::{ConfirmationMode, AFD_CONFIRM_META_KEY};
use context_hook::ContextHook;
pub use context_hook::ContextHookRequest;
pub use human_relay::{
    HumanRelay, PendingListOutcome, RelayCall, RelayOutcome, RelayPending, RelayPrompt,
    RELAY_INPUT_KEY,
};
pub use instance_state::ServerInstances;
pub use resources::{
    ResourceCaller, ResourceContents, ResourceEntry, ResourceProvider, ResourceReadError,
    ResourceTemplate, DIGEST_META_KEY, MCP_APP_MIME_TYPE,
};
pub use service::{HttpOptions, McpHttpService, ServerError};
pub use skills::{Skill, SkillCatalog, SkillError, MAX_SKILL_BYTES, MAX_SKILL_FILES};
pub use strategy::{GroupBy, ToolStrategy, MAX_FIRST_CLASS_TOOLS};
pub use subscriptions::{
    effective_stream_lifetime_ms, is_skill_scheme_uri, principal_quota_key,
    validate_notification_uri, BusUnsubscribe, ResourceAudiencePredicate,
    ResourceAudiencePrincipal, ResourceAudienceSelector, ResourceAuthorizerDecision,
    ResourceAuthorizerHook, ResourceSubscriptionBus, ResourceSubscriptionBusEvent,
    ResourceSubscriptionCaller, ResourceSubscriptionError, ResourceSubscriptionOptions,
    ResourceUpdateAudienceDescriptor, ResourceUpdateOptions, StreamLifetime, SubscriptionErrorHook,
    DEFAULT_MAX_PENDING_EVENTS, DEFAULT_MAX_STREAM_LIFETIME_MS, DEFAULT_MAX_SUBSCRIPTIONS,
    DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL, DEFAULT_MAX_URIS_PER_SUBSCRIPTION,
    SUBSCRIPTION_ID_META_KEY,
};
pub use tasks::{
    failure_result, InMemoryTaskStore, TaskAnsweredInput, TaskCall, TaskChange, TaskInputRequest,
    TaskInputResponse, TaskOptions, TaskOwner, TaskPendingInput, TaskRecord, TaskState, TaskStore,
    TaskStoreError, DEFAULT_TASK_FORM_TIMEOUT_MS, TASKS_EXTENSION_ID,
};

struct Inner {
    registry: Arc<CommandRegistry>,
    name: String,
    version: String,
    instructions: Option<String>,
    tools: Option<Vec<Value>>,
    tools_list_ttl_ms: Option<u64>,
    strategy: ToolStrategy,
    first_class_tools: Option<Arc<Vec<String>>>,
    group_by: Option<GroupBy>,
    contexts: Option<Arc<Vec<ContextConfig>>>,
    context_defaults: ContextDefaults,
    confirmations: Arc<Gate>,
    instances: Option<ServerInstances>,
    /// The host's relay for host-verified commands.
    human_relay: Option<Arc<dyn HumanRelay>>,
    /// Which callers are approvers ("Approval evidence from an approver client").
    approver: Option<ApproverPredicate>,
    context_hook: Option<ContextHook>,
    is_command_listed: Option<CommandListingPredicate>,
    advertise_output_schema: bool,
    resources: Option<Arc<dyn ResourceProvider>>,
    resource_templates: Option<Arc<Result<Vec<Value>, String>>>,
    skills: Option<SkillCatalog>,
    /// Whether a 2025 connection can receive server-sent requests (stdio: yes; the stateless
    /// Streamable HTTP service: no).
    legacy_back_channel: bool,
    /// Authorization over HTTP (`spec/authorization.md`; the `server-auth` feature).
    auth: authz::AuthConfig,
    /// A transport without HTTP requests whose callers the host trusts (stdio, or
    /// `with_trusted_transport`): an authorized server serves it without credentials.
    #[cfg_attr(not(feature = "server-auth"), allow(dead_code))]
    trusted_transport: bool,
    /// Served by [`McpServer::streamable_http_service`]: every request is an HTTP request.
    serves_http: bool,
    /// Served through [`McpServer::serve_io`] / [`McpServer::serve_stdio`] with the AFD stdio
    /// subscription bridge installed, enabling modern `2026-07-28` `subscriptions/listen`.
    serves_modern_stdio_subscriptions: bool,
    /// The task store, options and running tasks (`spec/tasks.md`), shared
    /// by every clone.
    tasks: Arc<tasks::TaskRuntime>,
    /// Optional clock dedicated to MCP task lifecycle/TTL checks (`McpServer::with_task_clock`),
    /// leaving `context_defaults.clock` untouched for inline tool calls and journal recording.
    task_clock: Option<Arc<dyn Clock>>,
    /// Stacked lifecycle guard factories for spawned background tasks (`McpServer::with_task_guard`).
    task_guards: Vec<TaskGuardFactory>,
    /// Stacked lifecycle guard factories for incoming MCP `ServerHandler` requests when no guard
    /// is already scoped on the current Tokio task (for example across `StreamableHttpService`'s
    /// internal `tokio::spawn` boundary).
    request_guards: Vec<TaskGuardFactory>,
    /// Stacked serving guard factories invoked by [`McpServer::serve_stdio`],
    /// [`McpServer::try_streamable_http_service`], every guarded `ServerHandler` request, and
    /// background task admission ([`McpServer::with_serve_guard`]).
    serve_guards: Vec<ServeGuardFactory>,
    /// Server-level default per-command deadline in milliseconds (`spec/execution-controls.md`).
    /// Default: `Some(30_000)`; `None` disables the default deadline.
    default_timeout_ms: Option<u64>,
    /// Gated `optional` commands this server runs inline while it does not ask a person in a
    /// task (`McpServer::with_inline_gated_tasks`).
    inline_tasks: Arc<HashSet<String>>,
    /// Optional MCP Server Card served at `<mcp-path>/server-card` (`spec/server-card.md`).
    server_card: Option<Arc<card::PreparedServerCard>>,
    /// Opt-in MCP resource subscriptions hub (`spec/resource-subscriptions.md`, RS1–RS5).
    subscriptions: Option<Arc<subscriptions::ResourceSubscriptionHub>>,
}

type TaskGuardFactory = Arc<dyn Fn() -> Option<Box<dyn std::any::Any + Send + Sync>> + Send + Sync>;
type ServeGuardFactory =
    Arc<dyn Fn() -> Result<Box<dyn std::any::Any + Send + Sync>, String> + Send + Sync>;

tokio::task_local! {
    /// Task-local lifecycle guard active on the current Tokio task (installed by
    /// [`scope_lifecycle_guard`] and by the MCP background task runner for the entire execution
    /// including middleware, handlers, and journal recording).
    static CURRENT_LIFECYCLE_GUARD: Arc<dyn std::any::Any + Send + Sync>;
}

/// Clone the lifecycle guard currently scoped on this Tokio task, if any.
///
/// Embedders that offload work onto a blocking thread pool or a spawned helper task can capture
/// this handle so shutdown/deregistration waits until the offloaded worker exits even if the
/// originating async future is cancelled or aborted.
#[must_use]
pub fn current_lifecycle_guard() -> Option<Arc<dyn std::any::Any + Send + Sync>> {
    CURRENT_LIFECYCLE_GUARD.try_with(Arc::clone).ok()
}

/// Run `future` with `guard` installed as [`current_lifecycle_guard`] when `Some`.
pub async fn scope_lifecycle_guard<F: std::future::Future>(
    guard: Option<Arc<dyn std::any::Any + Send + Sync>>,
    future: F,
) -> F::Output {
    let future = Box::pin(future);
    match guard {
        Some(guard) => CURRENT_LIFECYCLE_GUARD.scope(guard, future).await,
        None => future.await,
    }
}

/// An MCP server for the MCP-exposed commands of a [`CommandRegistry`].
///
/// Cloning is cheap: the HTTP service builds one handler per request from clones. Clones share
/// the context stack of a 2025 connection, so serve each connection from its own server (as
/// [`McpServer::serve_stdio`] does).
#[derive(Clone)]
pub struct McpServer {
    inner: Arc<Inner>,
    /// The context stack of a 2025 connection (stdio); `None` on stateless HTTP.
    session: Option<ContextStack>,
    /// This connection's id: the idempotency step keeps an anonymous connection's keys apart
    /// from every other's (`spec/idempotency.md`, S3). Shared by clones, as the session is.
    connection: Arc<str>,
    /// Connection-lifetime serving guard pinned on first guarded request of a non-HTTP transport
    /// (`rmcp::ServiceExt::serve`) so idle connected transports retain the host serving guard
    /// until disconnect. Fresh per [`Self::for_new_connection`].
    connection_guard: Arc<std::sync::Mutex<Option<Arc<dyn std::any::Any + Send + Sync>>>>,
    /// Per-connection legacy `2025-11-25` stdio resource subscription handle when served directly
    /// via `rmcp::ServiceExt::serve`. Fresh per [`Self::for_new_connection`].
    legacy_subscriptions: Arc<std::sync::Mutex<Option<Arc<subscriptions::LegacyStdioConnection>>>>,
}

impl McpServer {
    /// Serve `registry` as `name` / `version` (reported in `serverInfo`).
    pub fn new(
        registry: Arc<CommandRegistry>,
        name: impl Into<String>,
        version: impl Into<String>,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                registry,
                name: name.into(),
                version: version.into(),
                instructions: None,
                tools: None,
                tools_list_ttl_ms: None,
                strategy: ToolStrategy::default(),
                first_class_tools: None,
                group_by: None,
                contexts: None,
                context_defaults: ContextDefaults::new().with_actor(ActorKind::Agent),
                confirmations: Arc::new(
                    Gate::new(ConfirmationMode::Off, None)
                        .expect("the OS random source is available"),
                ),
                instances: None,
                human_relay: None,
                approver: None,
                context_hook: None,
                is_command_listed: None,
                advertise_output_schema: true,
                resources: None,
                resource_templates: None,
                skills: None,
                legacy_back_channel: true,
                auth: Default::default(),
                trusted_transport: false,
                serves_http: false,
                serves_modern_stdio_subscriptions: false,
                tasks: Arc::new(tasks::TaskRuntime::default()),
                task_clock: None,
                task_guards: Vec::new(),
                request_guards: Vec::new(),
                serve_guards: Vec::new(),
                default_timeout_ms: Some(crate::DEFAULT_COMMAND_TIMEOUT_MS),
                inline_tasks: Arc::default(),
                server_card: None,
                subscriptions: None,
            }),
            session: Some(ContextStack::new()),
            connection: new_connection_id(),
            connection_guard: Arc::new(std::sync::Mutex::new(None)),
            legacy_subscriptions: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    fn with(self, change: impl FnOnce(&mut Inner)) -> Self {
        let mut inner = Arc::try_unwrap(self.inner).unwrap_or_else(|shared| Inner {
            registry: Arc::clone(&shared.registry),
            name: shared.name.clone(),
            version: shared.version.clone(),
            instructions: shared.instructions.clone(),
            tools: shared.tools.clone(),
            tools_list_ttl_ms: shared.tools_list_ttl_ms,
            strategy: shared.strategy,
            first_class_tools: shared.first_class_tools.clone(),
            group_by: shared.group_by.clone(),
            contexts: shared.contexts.clone(),
            context_defaults: shared.context_defaults.clone(),
            confirmations: Arc::clone(&shared.confirmations),
            instances: shared.instances,
            human_relay: shared.human_relay.clone(),
            approver: shared.approver.clone(),
            context_hook: shared.context_hook.clone(),
            is_command_listed: shared.is_command_listed.clone(),
            advertise_output_schema: shared.advertise_output_schema,
            resources: shared.resources.clone(),
            resource_templates: shared.resource_templates.clone(),
            skills: shared.skills.clone(),
            legacy_back_channel: shared.legacy_back_channel,
            auth: shared.auth.clone(),
            trusted_transport: shared.trusted_transport,
            serves_http: shared.serves_http,
            serves_modern_stdio_subscriptions: shared.serves_modern_stdio_subscriptions,
            tasks: Arc::clone(&shared.tasks),
            task_clock: shared.task_clock.clone(),
            task_guards: shared.task_guards.clone(),
            request_guards: shared.request_guards.clone(),
            serve_guards: shared.serve_guards.clone(),
            default_timeout_ms: shared.default_timeout_ms,
            inline_tasks: Arc::clone(&shared.inline_tasks),
            server_card: shared.server_card.clone(),
            subscriptions: shared.subscriptions.clone(),
        });
        change(&mut inner);
        Self {
            inner: Arc::new(inner),
            session: self.session,
            connection: self.connection,
            connection_guard: self.connection_guard,
            legacy_subscriptions: self.legacy_subscriptions,
        }
    }

    /// Set the server-level default per-command deadline in milliseconds
    /// (`spec/execution-controls.md`). Applied to inline tool calls whose context hook did not
    /// set `timeout_ms`. Default: `Some(30_000)`. Pass `None` or `Some(0)` to disable.
    pub fn with_default_timeout_ms(self, timeout_ms: Option<u64>) -> Self {
        let resolved = timeout_ms.filter(|&ms| ms > 0);
        self.with(|inner| inner.default_timeout_ms = resolved)
    }

    /// Guidance for agents, returned by `server/discover` and `initialize`. Default: a short
    /// description of the `CommandResult` envelope.
    pub fn with_instructions(self, instructions: impl Into<String>) -> Self {
        let instructions = instructions.into();
        self.with(|inner| inner.instructions = Some(instructions))
    }

    /// Serve an opt-in MCP Server Card (`spec/server-card.md`, SEP-2127) over HTTP at
    /// `<mcp-path>/server-card` (derived from `card.remote_url()`). Off by default.
    ///
    /// When `card` does not specify an explicit version via [`ServerCard::with_version`], the
    /// server's own `serverInfo.version` is used and validated. When authorization is also
    /// configured (`server-auth`), the card is served without a bearer token behind `Host` checks
    /// (`spec/server-card.md`, SC6).
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidServerCard`] when the resolved version violates SC2.
    pub fn with_server_card(self, card: ServerCard) -> Result<Self, ServerError> {
        let negotiated: Vec<String> = rmcp::ServerHandler::supported_protocol_versions(&self)
            .iter()
            .map(|v| v.as_str().to_owned())
            .collect();
        let prepared = Arc::new(card.prepare(&self.inner.version, &negotiated)?);
        Ok(self.with(|inner| inner.server_card = Some(prepared)))
    }

    /// The configured MCP Server Card, if any, with its resolved `version`.
    #[must_use]
    pub fn server_card(&self) -> Option<&ServerCard> {
        self.inner
            .server_card
            .as_deref()
            .map(card::PreparedServerCard::card)
    }

    /// List these MCP tool definitions instead of the registry's (for example tools with full
    /// input schemas). Only tools whose command is exposed to MCP are listed.
    pub fn with_tools(self, tools: Vec<Value>) -> Self {
        self.with(|inner| inner.tools = Some(tools))
    }

    /// `ttlMs` freshness hint of `tools/list` and `server/discover` results (0 when the command
    /// set can change). Default: [`DEFAULT_TOOLS_LIST_TTL_MS`], or 0 with contexts, because
    /// `tools/list` then varies by `_meta["dev.afd/context"]`, which clients leave out of their
    /// cache key. A [`ToolStrategy::Hybrid`] or [`ToolStrategy::Lazy`] list does not vary by
    /// context, so it keeps the default.
    pub fn with_tools_list_ttl_ms(self, ttl_ms: u64) -> Self {
        self.with(|inner| inner.tools_list_ttl_ms = Some(ttl_ms))
    }

    /// How `tools/list` presents the commands. Default: [`ToolStrategy::Individual`], as in
    /// every language. Every strategy routes every meta-tool and every command by its own name.
    ///
    /// [`ToolStrategy::Hybrid`] needs [`Self::with_first_class_tools`], and nothing else does.
    pub fn with_tool_strategy(self, strategy: ToolStrategy) -> Self {
        self.with(|inner| inner.strategy = strategy)
    }

    /// The commands a [`ToolStrategy::Hybrid`] server lists as their own tools, in list order
    /// (`spec/tool-strategies.md`, H1): at most [`MAX_FIRST_CLASS_TOOLS`], each registered and
    /// exposed to MCP, none a meta-tool or context tool, none repeated. Every other command is
    /// reached through `afd-discover`, `afd-detail`, `afd-call`, `afd-batch` and `afd-pipe`.
    ///
    /// The commands and contexts may be registered after this call, so the set is checked when
    /// the server starts serving (see [`Self::validate`]), not here.
    pub fn with_first_class_tools<I, S>(self, names: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let names = Arc::new(names.into_iter().map(Into::into).collect::<Vec<String>>());
        self.with(|inner| inner.first_class_tools = Some(names))
    }

    /// Check the tool strategy's options against the registry (`spec/tool-strategies.md`, H2).
    ///
    /// [`Self::serve_stdio`] and [`Self::try_streamable_http_service`] call it before serving,
    /// and a request over any other transport fails with `-32603` carrying its message until it
    /// passes, so a misconfigured server never answers from a bad list. Call it yourself to
    /// fail at startup.
    ///
    /// # Errors
    /// The message names the offending option or entry. For resources: a provider entry or
    /// template that breaks a rule of `spec/mcp-resources.md` R2 or R5 (a bad or repeated `uri`
    /// or `uriTemplate`, an empty `name`, a `skill://` entry or template, a `ui://` entry or
    /// template without the MCP Apps `mimeType`, a `size` that does not match the bytes, a `_meta`
    /// key the key rule refuses). For the tool strategy: a first-class
    /// set without the hybrid strategy, a hybrid server without one or with an empty one, and an
    /// entry that is not a registered command, is not exposed to MCP, is a meta-tool or context
    /// tool, repeats, or is beyond [`MAX_FIRST_CLASS_TOOLS`] (the first one beyond it). For
    /// [`ServerInstances::Multiple`]: an active confirmation mode or `ApprovalRelay::McpElicitation`
    /// without a shared confirmation key, or an approval middleware keeping single-use tokens or
    /// `HumanRelay` decisions in process memory without a shared `nonce_store`. For the
    /// registry's idempotency step ([`CommandRegistry::set_idempotency`]): a `ttl_ms` no greater
    /// than this server's default deadline plus `lease_ms` (`spec/idempotency.md`, S8).
    pub fn validate(&self) -> Result<(), ServerError> {
        self.validate_strategy()?;
        self.validate_resources()
            .map_err(ServerError::InvalidResources)?;
        self.validate_idempotency()?;
        self.validate_task_commands()?;
        self.validate_instances().map(|_| ())
    }

    /// Refuse gated task commands unless the server asks a person in a task: its task store
    /// keeps a task's input ([`TaskStore::keeps_input`]) or
    /// [`TaskOptions::with_allow_input`] is `true` (`spec/tasks.md`, "Asking a person in a
    /// task"). This is the authoritative refusal: the registry accepts gated task commands
    /// unless [`CommandRegistry::set_allow_task_input`] turned them off.
    fn validate_task_commands(&self) -> Result<(), ServerError> {
        if self.inner.tasks.allow_input() {
            return Ok(());
        }
        let listed = self
            .inner
            .registry
            .approval_process_state()
            .listed_gated_commands;
        let refuse = |command: &CommandDefinition, gate: &str| {
            ServerError::Registry(crate::RegistryError::InvalidDefinition(format!(
                "Command '{}': task \"{}\" cannot be combined with {gate} unless the server asks a person in a task: its task store must keep a task's input (TaskStore::keeps_input), or TaskOptions::with_allow_input(true) must be set (spec/tasks.md)",
                command.name,
                command.task_support(),
            )))
        };
        for command in self.inner.registry.list() {
            if !self.task_support(&command).allows_task() {
                continue;
            }
            if let Some(gate) = crate::commands::person_gate(&command) {
                return Err(refuse(&command, gate));
            }
            if listed.contains(&command.name) {
                return Err(refuse(
                    &command,
                    "an approval policy other than not-required",
                ));
            }
        }
        Ok(())
    }

    /// S8 of `spec/idempotency.md` against this server's default deadline: the registry's
    /// idempotency step's `ttl_ms` must be greater than it plus `lease_ms`.
    fn validate_idempotency(&self) -> Result<(), ServerError> {
        if let Some(step) = self.inner.registry.idempotency_step() {
            crate::check_idempotency_options(
                step.ttl_ms(),
                step.lease_ms(),
                self.inner.default_timeout_ms,
            )?;
        }
        Ok(())
    }

    /// Check `with_instances` against active per-process defaults and return any HTTP warning.
    fn validate_instances(&self) -> Result<Option<String>, ServerError> {
        let approvals = self.inner.registry.approval_process_state();
        instance_state::check_instance_state(
            &self.inner.name,
            self.inner.instances,
            self.inner.confirmations.mode,
            self.inner.confirmations.has_shared_key,
            self.inner.human_relay.is_some(),
            &approvals,
        )
        .map_err(ServerError::InvalidInstances)
    }

    /// Enforce `with_instances` on an incoming request and, on HTTP, log any newly active
    /// per-process warning once per process.
    fn check_request_instances(&self) -> Result<(), ServerError> {
        let warning = self.validate_instances()?;
        if self.inner.serves_http {
            instance_state::warn_instances_once(warning.as_deref());
        }
        Ok(())
    }

    /// The tool strategy's checks alone, run on every tools request.
    fn validate_strategy(&self) -> Result<(), ServerError> {
        strategy::validate_first_class(
            self.inner.strategy,
            self.inner
                .first_class_tools
                .as_ref()
                .map(|names| names.as_slice()),
            &self.inner.registry,
        )
        .map_err(ServerError::InvalidStrategy)
    }

    /// Name the grouped tool of each command (default: its `category`, else the first segment
    /// of its name; `None` or an empty name is `general`).
    pub fn with_group_by(
        self,
        group_by: impl Fn(&CommandDefinition) -> Option<String> + Send + Sync + 'static,
    ) -> Self {
        let group_by: GroupBy = Arc::new(group_by);
        self.with(|inner| inner.group_by = Some(group_by))
    }

    /// Scope commands by these contexts and register `afd-context-list`, `afd-context-enter` and
    /// `afd-context-exit` into the registry (see the [module documentation](self)).
    ///
    /// # Errors
    /// No contexts, a blank or repeated name, or a registry that already has a command with a
    /// context command's name ([`crate::register_context_commands`]).
    pub fn with_contexts(self, contexts: Vec<ContextConfig>) -> Result<Self, ServerError> {
        crate::register_context_commands(&self.inner.registry, contexts.clone())?;
        let contexts = Arc::new(contexts);
        Ok(self.with(|inner| inner.contexts = Some(contexts)))
    }

    /// The actor on every tool call's context. Default: `{ kind: "agent" }`, reported as
    /// `metadata.actorKind`. A call that carries verified credentials (the `server-auth`
    /// feature) starts from the actor they map to instead, `{ kind: "agent", id: <clientId>,
    /// onBehalfOf: <subject> }`, which the context hook may replace.
    pub fn with_actor(self, actor: impl Into<Actor>) -> Self {
        let actor = actor.into();
        self.with(|inner| inner.context_defaults.actor = Some(actor))
    }

    /// The clock on every tool call's context. Default: [`SYSTEM_CLOCK`](crate::SYSTEM_CLOCK).
    pub fn with_clock(self, clock: impl Clock + 'static) -> Self {
        let clock: Arc<dyn Clock> = Arc::new(clock);
        if let Some(hub) = &self.inner.subscriptions {
            hub.set_clock(Some(Arc::clone(&clock)));
        }
        self.with(|inner| inner.context_defaults.clock = Some(clock))
    }

    /// The clock MCP tasks (`tasks/get`, `tasks/list`, `tasks/cancel`, and background task
    /// expiry/TTL checks) are timed by, without changing the command context clock used by
    /// inline tool calls and journal recording ([`Self::with_clock`]). Defaults to the server's
    /// [`Self::with_clock`] (or [`SYSTEM_CLOCK`](crate::SYSTEM_CLOCK)).
    pub fn with_task_clock(self, clock: impl Clock + 'static) -> Self {
        let clock: Arc<dyn Clock> = Arc::new(clock);
        self.with(|inner| inner.task_clock = Some(clock))
    }

    /// The random source on every tool call's context. Default:
    /// [`SYSTEM_RANDOM`](crate::SYSTEM_RANDOM).
    pub fn with_random(self, random: impl RandomSource + 'static) -> Self {
        let random: Arc<dyn RandomSource> = Arc::new(random);
        self.with(|inner| inner.context_defaults.random = Some(random))
    }

    /// Enforce `confirm_prompt` (`spec/confirmations.md`). Default:
    /// [`ConfirmationMode::Off`]. Under [`ConfirmationMode::Enforce`] a confirm-gated tool also
    /// advertises an optional `confirm` argument. The confirmation `requestState` is bound to the
    /// call's [`principal_binding`](crate::principal_binding), the actor the context hook left and
    /// the verified credentials' issuer, subject and client, so it confirms nothing for another
    /// caller (see [`confirmations`]). Preserves any key already set with
    /// [`Self::with_confirmation_key`] or [`Self::with_confirmations_key`].
    pub fn with_confirmations(self, mode: ConfirmationMode) -> Self {
        let gate = self.inner.confirmations.with_mode(mode);
        self.with(|inner| inner.confirmations = Arc::new(gate))
    }

    /// Enforce `confirm_prompt` with `key` (at least 32 bytes) signing the confirmation
    /// `requestState`, shared by every instance behind one URL. Without a key each process
    /// uses a random one.
    ///
    /// # Errors
    /// The key is shorter than 32 bytes.
    pub fn with_confirmations_key(
        self,
        mode: ConfirmationMode,
        key: impl Into<Vec<u8>>,
    ) -> Result<Self, ServerError> {
        let gate =
            Gate::new(mode, Some(key.into())).map_err(ServerError::InvalidConfirmationKey)?;
        Ok(self.with(|inner| inner.confirmations = Arc::new(gate)))
    }

    /// Set the shared confirmation key (at least 32 bytes) that signs elicitation `requestState`,
    /// keeping the server's current [`ConfirmationMode`].
    ///
    /// # Errors
    /// The key is shorter than 32 bytes.
    pub fn with_confirmation_key(self, key: impl Into<Vec<u8>>) -> Result<Self, ServerError> {
        let mode = self.inner.confirmations.mode;
        self.with_confirmations_key(mode, key)
    }

    /// Declare how many processes serve this server's URL ([`ServerInstances`]).
    ///
    /// With [`ServerInstances::Multiple`], [`Self::validate`] (called by
    /// [`Self::try_streamable_http_service`], [`Self::streamable_http_service`],
    /// `authorized_http_service` and [`Self::serve_stdio`]) returns `Err` when confirmations or
    /// an approval middleware with `ApprovalRelay::McpElicitation` lacks a shared confirmation
    /// key, or when an approval middleware keeps single-use nonces in process memory. When
    /// omitted, starting an HTTP service logs one warning per process to stderr if a per-process
    /// default is in use; [`ServerInstances::Single`] silences it. Stdio logs nothing.
    pub fn with_instances(self, instances: ServerInstances) -> Self {
        self.with(|inner| inner.instances = Some(instances))
    }

    /// Install the host's [`HumanRelay`]: the only way a
    /// [host-verified](crate::CommandConfirmationMode::HostVerified) command is confirmed over MCP
    /// (`spec/confirmations.md`, "Host-verified confirmation"; see [`human_relay`]). Without
    /// one, every call to such a command fails with `CONFIRMATION_REQUIRED`. It applies whatever
    /// [`Self::with_confirmations`] says, `Off` included, and replaces any relay set before.
    ///
    /// When the command also has an approval policy, an approved decision is its approval too:
    /// the approval middleware accepts the relay evidence the server sets, once, and issues no
    /// token (tokens are omitted on MCP by default; see
    /// [`ApprovalMiddlewareOptions::with_include_token`](crate::ApprovalMiddlewareOptions::with_include_token)).
    pub fn with_human_relay(self, relay: impl HumanRelay + 'static) -> Self {
        let relay: Arc<dyn HumanRelay> = Arc::new(relay);
        self.with(|inner| inner.human_relay = Some(relay))
    }

    /// Name the approvers (`spec/approvals.md`, "Approval evidence from an approver
    /// client"): MCP clients trusted to show a person a held action and carry the person's
    /// decision back, such as an application shell that mounts this server. `approver` is called
    /// once per `tools/call` with the call's context after the context hook (its verified
    /// [`credentials`](crate::CommandContext::credentials) and its actor); only `true` makes an
    /// approver. Read only what was verified. A panic fails the call as an internal error, and
    /// credentials that cannot be bound (M8) fail an approver's call the same way. None by
    /// default.
    ///
    /// For an approver, an `APPROVAL_REQUIRED` result carries `details.approvalToken` whatever
    /// [`ApprovalMiddlewareOptions::with_include_token`](crate::ApprovalMiddlewareOptions::with_include_token)
    /// says and is never turned into a form elicitation, and a retry of one command on an MCP
    /// 2026-07-28 request carries the token in `_meta["dev.afd/approval"]`
    /// ([`AFD_APPROVAL_META_KEY`]); on `afd-batch`, `afd-pipe` or a 2025-era request the key fails
    /// the call with `APPROVAL_REQUIRED` before anything runs. Its tokens bind its principal
    /// binding, so only the same principal can redeem them. Without credentials that is the actor
    /// alone, so over HTTP name only callers with verified credentials. From any other caller the
    /// key is ignored. The key in tool arguments is refused from every caller.
    ///
    /// An approver promises what the server cannot check: it never gives the token to an agent
    /// or a model, and presents it only on a retry a person approved after seeing the action,
    /// shown by the display rules ([`approval_display`](mod@crate::approval_display)).
    pub fn with_approver<F>(self, approver: F) -> Self
    where
        F: Fn(&CommandContext) -> bool + Send + Sync + 'static,
    {
        let approver: ApproverPredicate = Arc::new(approver);
        self.with(|inner| inner.approver = Some(approver))
    }

    /// Keep tasks in `store` instead of the default [`InMemoryTaskStore`] (see [`tasks`]): a host
    /// with several processes behind one URL supplies a store they share. It replaces the store
    /// set before; set it before serving, since tasks already in the old store stay there.
    /// Unless [`TaskOptions::with_allow_input`] was set, the server asks a person in a task only
    /// when `store` keeps a task's input ([`TaskStore::keeps_input`]), which it asks `store`
    /// once, here, and uses for the build-time check and every task alike.
    pub fn with_task_store(self, store: impl TaskStore + 'static) -> Self {
        let store: Arc<dyn TaskStore> = Arc::new(store);
        self.with(|inner| {
            inner.tasks = Arc::new(tasks::TaskRuntime::new(store, inner.tasks.options.clone()));
        })
    }

    /// How tasks run: their `ttlMs` and `pollIntervalMs`, how often a running task checks its
    /// deadlines and the store, and the largest result kept (see [`TaskOptions`]). Set it before
    /// serving.
    pub fn with_task_options(self, options: TaskOptions) -> Self {
        self.with(|inner| {
            inner.tasks = Arc::new(inner.tasks.with_options(options));
        })
    }

    /// Attach a lifecycle guard factory for background tasks spawned by this server.
    ///
    /// Guards compose (stack) rather than replace previously installed guards: every installed
    /// guard must succeed before a task is recorded or spawned, and all returned guards stay alive
    /// inside the spawned runner until the task finishes or stops (including its final store
    /// update) and drop only when the runner exits.
    pub fn with_task_guard<F>(self, acquire: F) -> Self
    where
        F: Fn() -> Option<Box<dyn std::any::Any + Send + Sync>> + Send + Sync + 'static,
    {
        let factory: TaskGuardFactory = Arc::new(acquire);
        self.with(|inner| inner.task_guards.push(factory))
    }

    /// Attach a lifecycle guard factory invoked at the start of every MCP `ServerHandler` method
    /// (including when an unrelated ambient guard is already scoped on the current Tokio task, or
    /// across `StreamableHttpService`'s internal `tokio::spawn` boundary). Guards compose (stack)
    /// rather than replace earlier guards; if any returns `None` the request is refused
    /// immediately, otherwise all acquired guards are composed into [`current_lifecycle_guard`]
    /// for the entire dispatch (propagating into offloaded blocking workers).
    pub fn with_request_guard<F>(self, acquire: F) -> Self
    where
        F: Fn() -> Option<Box<dyn std::any::Any + Send + Sync>> + Send + Sync + 'static,
    {
        let factory: TaskGuardFactory = Arc::new(acquire);
        self.with(|inner| inner.request_guards.push(factory))
    }

    /// Attach a serving guard invoked by [`Self::serve_stdio`], [`Self::try_streamable_http_service`],
    /// every MCP `ServerHandler` request, and background task admission. Guards compose (stack)
    /// rather than replace earlier guards so a host-installed guard cannot be overwritten by
    /// downstream builders. Returning `Err(message)` refuses serving immediately with `message`
    /// (even if an unrelated lifecycle guard is already scoped on the current Tokio task);
    /// returning `Ok(guard)` keeps `guard` alive for the lifetime of `serve_stdio`, the
    /// `McpHttpService`, a connected non-HTTP transport (released on transport termination even if
    /// `rmcp::service::RunningService::close` or handler clones retain the `McpServer`), and every
    /// guarded request/worker dispatch (composed into [`current_lifecycle_guard`]).
    pub fn with_serve_guard<F>(self, acquire: F) -> Self
    where
        F: Fn() -> Result<Box<dyn std::any::Any + Send + Sync>, String> + Send + Sync + 'static,
    {
        let factory: ServeGuardFactory = Arc::new(acquire);
        self.with(|inner| inner.serve_guards.push(factory))
    }

    fn acquire_serve_guard(&self) -> Result<Option<Box<dyn std::any::Any + Send + Sync>>, String> {
        if self.inner.serve_guards.is_empty() {
            return Ok(None);
        }
        let mut guards = Vec::with_capacity(self.inner.serve_guards.len());
        for factory in &self.inner.serve_guards {
            guards.push((factory)()?);
        }
        Ok(collapse_boxed_guards(guards))
    }

    fn acquire_request_guard(&self) -> Option<Box<dyn std::any::Any + Send + Sync>> {
        if self.inner.request_guards.is_empty() {
            return None;
        }
        let mut guards = Vec::with_capacity(self.inner.request_guards.len());
        for factory in &self.inner.request_guards {
            guards.push((factory)()?);
        }
        collapse_boxed_guards(guards)
    }

    pub(crate) fn acquire_task_guard(
        &self,
    ) -> Result<Option<Arc<dyn std::any::Any + Send + Sync>>, String> {
        let mut guards: Vec<Box<dyn std::any::Any + Send + Sync>> =
            Vec::with_capacity(self.inner.serve_guards.len() + self.inner.task_guards.len());
        for factory in &self.inner.serve_guards {
            guards.push((factory)()?);
        }
        for factory in &self.inner.task_guards {
            let Some(guard) = (factory)() else {
                return Err("The server is shutting down, so nothing ran".to_owned());
            };
            guards.push(guard);
        }
        // Use `Arc::from(guard)` for a single guard so the concrete type stays directly
        // downcastable via `Arc::downcast_ref`; when multiple guards stack, keep all alive.
        Ok(collapse_boxed_guards(guards).map(Arc::from))
    }

    /// Run one request's `future` under the server's lifecycle guards, acquired before it is
    /// first polled. `future` comes boxed, so neither this future nor the handler's holds it
    /// inline: a `tools/call`'s is about 22 KiB in a debug build, and held inline it overflowed
    /// the 1 MiB main-thread stack of a Windows debug build (#2309, #3992).
    async fn run_guarded<T>(
        &self,
        context: &RequestContext<RoleServer>,
        future: crate::commands::BoxFuture<'_, Result<T, ErrorData>>,
    ) -> Result<T, ErrorData> {
        let serve_guard: Option<Arc<dyn std::any::Any + Send + Sync>> = self
            .acquire_serve_guard()
            .map_err(|message| ErrorData::internal_error(message, None))?
            .map(Arc::from);
        // Pin the serve guard onto non-HTTP connections (`rmcp::ServiceExt::serve`) so an idle
        // connected transport retains the host serving guard until transport termination, and
        // release it automatically when the transport closes (even if `RunningService::close()`
        // or extra handler clones keep `McpServer` alive) while active workers keep their own
        // `Arc` clones via `CURRENT_LIFECYCLE_GUARD`.
        if self.session.is_some() {
            if let Some(ref sg) = serve_guard {
                if !context.peer.is_transport_closed() {
                    let mut slot = self
                        .connection_guard
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if slot.is_none() {
                        *slot = Some(Arc::clone(sg));
                        let weak_slot = Arc::downgrade(&self.connection_guard);
                        let peer = context.peer.clone();
                        let ct = context.ct.clone();
                        drop(slot);
                        tokio::spawn(async move {
                            loop {
                                if peer.is_transport_closed() {
                                    if let Some(slot) = weak_slot.upgrade() {
                                        let mut guard = slot
                                            .lock()
                                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                                        *guard = None;
                                    }
                                    break;
                                }
                                if weak_slot.strong_count() == 0 {
                                    break;
                                }
                                tokio::select! {
                                    () = ct.cancelled() => {
                                        tokio::task::yield_now().await;
                                        if peer.is_transport_closed() {
                                            if let Some(slot) = weak_slot.upgrade() {
                                                let mut guard = slot
                                                    .lock()
                                                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                                                *guard = None;
                                            }
                                            break;
                                        }
                                        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                                    }
                                    () = tokio::time::sleep(std::time::Duration::from_millis(15)) => {}
                                }
                            }
                        });
                    }
                }
            }
        }
        let ambient = current_lifecycle_guard();
        // Always enforce installed `request_guards`, even when an unrelated ambient guard is
        // already scoped on this Tokio task (Astra B7).
        let req_guard: Option<Arc<dyn std::any::Any + Send + Sync>> =
            if !self.inner.request_guards.is_empty() {
                let Some(guard) = self.acquire_request_guard() else {
                    return Err(ErrorData::internal_error("Server is shutting down", None));
                };
                Some(Arc::from(guard))
            } else {
                None
            };
        // Compose ALL active guards (ambient + request_guard + serve_guard) into one Arc scoped
        // into `CURRENT_LIFECYCLE_GUARD` so offloaded blocking workers retain every guard until
        // they return even if the request future is cancelled.
        let mut active: Vec<Arc<dyn std::any::Any + Send + Sync>> = Vec::with_capacity(3);
        if let Some(g) = ambient {
            active.push(g);
        }
        if let Some(g) = req_guard {
            active.push(g);
        }
        if let Some(g) = serve_guard {
            active.push(g);
        }
        match active.len() {
            0 => future.await,
            1 => {
                let only = active.pop().expect("single guard");
                CURRENT_LIFECYCLE_GUARD.scope(only, future).await
            }
            _ => {
                let composite: Arc<dyn std::any::Any + Send + Sync> = Arc::new(active);
                CURRENT_LIFECYCLE_GUARD.scope(composite, future).await
            }
        }
    }

    /// Signal every background task currently running in this server's task runtime to cancel.
    ///
    /// Clones produced by [`Self::for_new_connection`] share the same task runtime (and therefore
    /// the same cancellation scope) unless given their own task store via [`Self::with_task_store`].
    /// Callers serving independent connections on one base `McpServer` should attach a per-connection
    /// task store (for example `.for_new_connection().with_task_store(InMemoryTaskStore::new())`)
    /// so cancelling one connection's tasks never cancels another connection's tasks.
    pub fn cancel_running_tasks(&self) {
        self.inner.tasks.cancel_all_running();
    }

    /// Advertise a top-level `outputSchema` on tools whose command declares `returns` (the
    /// `CommandResult` envelope with `data` typed by `returns`). Default: `true`. Only the
    /// individual strategy and the hybrid strategy's first-class tools are command tools;
    /// grouped and lazy tools carry no `outputSchema`, as in TypeScript. MCP clients
    /// validate each result's `structuredContent` against it, so a handler whose `data` does not
    /// match its `returns` fails on the client; pass `false` to leave `outputSchema` out, also
    /// from tools given to [`Self::with_tools`]. `structuredContent` is sent either way.
    pub fn with_advertise_output_schema(self, advertise: bool) -> Self {
        self.with(|inner| inner.advertise_output_schema = advertise)
    }

    /// Filter MCP listings per request after scope filtering. A false answer or an
    /// unwinding panic omits just that command. Only listings and suggestions change.
    /// Enforce access separately because commands remain callable by name.
    ///
    /// This also runs the context hook on `tools/list` and makes the result private
    /// with zero TTL. The five meta-tools remain available.
    pub fn with_is_command_listed<F>(self, predicate: F) -> Self
    where
        F: Fn(&CommandDefinition, &CommandContext) -> bool + Send + Sync + 'static,
    {
        self.with(|inner| inner.is_command_listed = Some(Arc::new(predicate)))
    }

    /// Set the context every tool call runs with from the request itself (the actor, mapped from
    /// verified credentials or other transport data). The hook gets the request and the [`CommandContext`] being built and returns
    /// the context to use, or a [`CommandError`] that becomes the call's failed `CommandResult`.
    /// It replaces any hook set before.
    ///
    /// **The hook is trust-bearing and is not token verification**; read the security notes in
    /// [`context_hook`] first. In short: trust identity only from what a layer in front of the
    /// service verified, refuse by returning `Err` (nothing then runs, not even a confirmation
    /// prompt), and put nothing in the refusal you would not tell an unauthenticated caller.
    ///
    /// The hook runs once on every `tools/call` and every route (command and grouped tools, every
    /// meta-tool, unknown tools too), and again on each round of a confirmation flow; batch items
    /// and pipeline steps run with its context. The request's active context
    /// ([`Self::with_contexts`]) is applied after it, and the hook cannot set one. The request's
    /// declared context fields are added after it too, except a name the hook set, which wins.
    /// It also runs on `tasks/get`, `tasks/update` and `tasks/cancel`, with
    /// [`ContextHookRequest::tool`] set to the method name, so the caller is bound with the same
    /// actor as the call that started the task; a refusal there is a JSON-RPC `-32600`. It runs on
    /// `tools/list` only with [`Self::with_is_command_listed`], never on `server/discover` or `initialize`.
    pub fn with_context_hook<F, Fut>(self, hook: F) -> Self
    where
        F: Fn(ContextHookRequest, CommandContext) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = Result<CommandContext, CommandError>> + Send + 'static,
    {
        let hook = context_hook::boxed(hook);
        self.with(|inner| inner.context_hook = Some(hook))
    }

    /// Serve a [`ResourceProvider`]'s entries and templates through `resources/list`,
    /// `resources/templates/list` and `resources/read` (`spec/mcp-resources.md`, R1 to R6). The
    /// server then declares the `resources` capability (`subscribe` only when opted in via
    /// [`Self::with_resource_subscriptions`]; never `listChanged`), freezes the provider's
    /// [`ResourceProvider::templates`] once here and adds `dev.afd/digest` to every entry whose
    /// bytes the provider gives up front. The provider's entries and templates are checked when
    /// the server starts serving ([`Self::validate`]), and entries are checked again each time
    /// they are listed. It replaces any provider set before.
    pub fn with_resources(self, provider: impl ResourceProvider + 'static) -> Self {
        let templates = resources::prepare_templates(&provider.templates());
        let provider: Arc<dyn ResourceProvider> = Arc::new(provider);
        self.with(|inner| {
            inner.resources = Some(provider);
            inner.resource_templates = Some(Arc::new(templates));
        })
    }

    /// Serve a [`SkillCatalog`] through the Skills extension, `io.modelcontextprotocol/skills`
    /// (`spec/mcp-resources.md`, S1 to S8): `skills/list`, `skills/get`, and every skill file as a
    /// resource, listed after the provider's entries. The server declares the extension and the
    /// `resources` capability. A catalog is checked when it is built, so this cannot fail. It
    /// replaces any catalog set before.
    pub fn with_skills(self, catalog: SkillCatalog) -> Self {
        self.with(|inner| inner.skills = Some(catalog))
    }

    /// Add the `confirm` acknowledgement to a confirm-gated tool under `Enforce`, never to a
    /// host-verified command's.
    fn with_confirm_argument(&self, command: &CommandDefinition, mut tool: Value) -> Value {
        if self.inner.confirmations.mode != ConfirmationMode::Enforce
            || confirmations::declares_confirm(Some(&tool))
        {
            return tool;
        }
        if command.confirm_prompt.is_some() && !command.is_host_verified() {
            if let Some(schema) = tool["inputSchema"].as_object_mut() {
                let properties = schema
                    .entry("properties")
                    .or_insert_with(|| Value::Object(serde_json::Map::new()));
                if let Some(properties) = properties.as_object_mut() {
                    properties.insert("confirm".to_owned(), confirmations::confirm_property());
                }
            }
        }
        tool
    }

    /// A command's tool as the individual strategy lists it: the `confirm` acknowledgement and
    /// the `outputSchema` included.
    fn individual_tool(&self, command: &CommandDefinition, tool: Value) -> Value {
        let tool = self.with_confirm_argument(command, tool);
        let tool = self.with_output_schema(command, tool);
        self.with_qualified_scopes(command, tool)
    }

    /// How this server lists its tools, for `afd-help`.
    pub(crate) fn tool_surface(&self) -> ToolSurface {
        ToolSurface {
            strategy: self.inner.strategy.as_str(),
            first_class_tools: (self.inner.strategy == ToolStrategy::Hybrid)
                .then(|| self.inner.first_class_tools.clone())
                .flatten(),
            visible: None,
        }
    }

    /// The `ttlMs` of `tools/list` and `server/discover` results.
    fn tools_list_ttl_ms(&self) -> u64 {
        self.inner.tools_list_ttl_ms.unwrap_or(
            // The hybrid and lazy lists do not vary by context (`spec/tool-strategies.md`, H6).
            if self.inner.contexts.is_some()
                && !matches!(
                    self.inner.strategy,
                    ToolStrategy::Hybrid | ToolStrategy::Lazy
                )
            {
                0
            } else {
                DEFAULT_TOOLS_LIST_TTL_MS
            },
        )
    }

    /// MCP-exposed commands, in registration order.
    fn exposed_commands(&self) -> Vec<Arc<CommandDefinition>> {
        self.inner
            .registry
            .list()
            .into_iter()
            .filter(|command| command.expose.mcp)
            .collect()
    }

    /// A command's tool: from [`McpServer::with_tools`] when it lists the command, else the
    /// registry's.
    fn command_tool(&self, command: &CommandDefinition) -> Option<Value> {
        let name = command.name.as_str();
        self.inner
            .tools
            .as_ref()
            .and_then(|tools| tools.iter().find(|tool| tool["name"] == name).cloned())
            .or_else(|| self.inner.registry.get_tool(name))
            .map(|tool| self.with_served_task(command, tool))
    }

    /// The listed tools with no active context (see [`McpServer::with_tool_strategy`]).
    /// Compute `_meta["dev.afd/contract"]` for `context`
    /// (`spec/tool-strategies.md#contract-advertisement`, #1927).
    fn server_contract(&self, context: &RequestContext<RoleServer>) -> crate::ServerContract {
        let mut active: Vec<(&str, &str)> = Vec::new();
        let mut add = |id: &'static str| {
            if let Some(ver) = crate::contract::supported_profile_version(id) {
                active.push((id, ver));
            }
        };
        add("app-calls");
        add("atomic-batch");
        add("output-budgets");
        add("streaming");
        if self.inner.registry.approval_process_state().installed {
            add("approvals");
        }
        if self.inner.serves_http && authz::is_configured(self) {
            add("authorization");
        }
        if self.inner.confirmations.mode != ConfirmationMode::Off
            || self.inner.human_relay.is_some()
        {
            add("confirmations");
        }
        if self.inner.contexts.as_ref().is_some_and(|c| !c.is_empty()) {
            add("contexts");
        }
        if self.inner.serves_http {
            add("http");
        }
        if self.inner.registry.idempotency_step().is_some() {
            add("idempotency");
        }
        if self.inner.registry.has_journal() {
            add("journal");
        }
        if self.advertises_resource_subscriptions(context) {
            add("resource-subscriptions");
        }
        if self.inner.resources.is_some() || self.inner.skills.is_some() {
            add("resources-and-skills");
        }
        if self.inner.serves_http && self.inner.server_card.is_some() {
            add("server-card");
        }
        // `tasks` at 1.1 when the server asks a person in a task; without asking it follows 1.0
        // exactly, since a minor version adds and breaks nothing (`spec/tasks.md`).
        if self.declares_tasks_to(context) {
            if self.inner.tasks.allow_input() {
                add("tasks");
            } else {
                active.push(("tasks", "1.0"));
            }
        }
        crate::build_server_contract(active, crate::CONTRACT_VERSION)
    }

    /// Static MCP tool definitions before per-request filtering for this server's exposed commands under its strategy.
    pub fn tools(&self) -> Vec<Value> {
        self.tools_in(None, None)
    }

    /// The listed tools while `active` is the active context, showing only the commands
    /// `visible` allows when the server filters listings by scope.
    fn tools_in(&self, active: Option<&str>, visible: Option<&Visibility>) -> Vec<Value> {
        if self.inner.strategy == ToolStrategy::Hybrid {
            return self.hybrid_tools(visible, true);
        }
        // Lazy: the hybrid list with no first-class tools (#533).
        if self.inner.strategy == ToolStrategy::Lazy {
            return self.hybrid_tools(visible, false);
        }
        let in_context: Vec<Arc<CommandDefinition>> = self
            .exposed_commands()
            .into_iter()
            .filter(|command| command.is_accessible_in_context(active))
            .filter(|command| visible.is_none_or(|visible| visible.allows(command)))
            .collect();
        let mut tools = strategy::built_in_tools();
        if self.inner.strategy == ToolStrategy::Individual {
            if let Some(defined) = &self.inner.tools {
                // Preserve custom order and duplicate definitions.
                tools.extend(defined.iter().filter_map(|tool| {
                    let command = in_context
                        .iter()
                        .find(|command| tool["name"] == command.name.as_str())?;
                    let tool = self.with_served_task(command, tool.clone());
                    Some(self.individual_tool(command, tool))
                }));
            } else {
                tools.extend(in_context.iter().filter_map(|command| {
                    self.command_tool(command)
                        .map(|tool| self.individual_tool(command, tool))
                }));
            }
            return tools;
        }
        let enforce = self.inner.confirmations.mode == ConfirmationMode::Enforce;
        let listed: Vec<strategy::Listed> = in_context
            .into_iter()
            .map(|command| {
                let tool = self.command_tool(&command);
                let accepts_confirm = enforce
                    && command.confirm_prompt.is_some()
                    && !command.is_host_verified()
                    && !confirmations::declares_confirm(tool.as_ref());
                strategy::Listed {
                    task: self.task_support(&command),
                    command,
                    tool,
                    accepts_confirm,
                }
            })
            .collect();
        tools.extend(strategy::grouped_tools(
            &listed,
            self.inner.group_by.as_ref(),
            authz::scope_qualifier(self),
        ));
        tools
    }

    /// The hybrid list (`spec/tool-strategies.md`, H3): the meta-tools, the context tools when
    /// contexts are configured, then, with `first_class`, the first-class tools in configured
    /// order. It does not depend on the active context. Without first-class tools it is the lazy
    /// list.
    fn hybrid_tools(&self, visible: Option<&Visibility>, first_class: bool) -> Vec<Value> {
        let mut tools = strategy::built_in_tools();
        let context_tools: &[&str] = if self.inner.contexts.is_some() {
            crate::AFD_CONTEXT_COMMAND_NAMES
        } else {
            &[]
        };
        let first_class = self
            .inner
            .first_class_tools
            .as_deref()
            .filter(|_| first_class)
            .map_or(&[][..], |names| names.as_slice());
        let names = context_tools
            .iter()
            .copied()
            .chain(first_class.iter().map(String::as_str));
        for name in names {
            let Some(command) = self.inner.registry.get(name).filter(|command| {
                command.expose.mcp && visible.is_none_or(|visible| visible.allows(command))
            }) else {
                continue;
            };
            if let Some(tool) = self.command_tool(&command) {
                tools.push(self.individual_tool(&command, tool));
            }
        }
        tools
    }

    /// Execute-time multi-instance guard for [`ServerInstances::Multiple`], applied on every
    /// server dispatch context so a context hook returning a fresh context cannot drop it.
    pub(crate) fn instance_guard(&self) -> Option<crate::commands::InstanceGuard> {
        (self.inner.instances == Some(ServerInstances::Multiple)).then_some(
            crate::commands::InstanceGuard {
                require_shared_key_for_relay: !self.inner.confirmations.has_shared_key,
                has_human_relay: self.inner.human_relay.is_some(),
            },
        )
    }

    /// The context command executions start from: interface `mcp`, the configured actor, clock
    /// and random source, and the remote flag (D4).
    fn base_context(&self) -> CommandContext {
        let mut context = CommandContext::new().with_interface(CommandInterface::Mcp);
        context.server_mut().remote = true;
        context.server_mut().instance_guard = self.instance_guard();
        with_context_defaults(context, &self.inner.context_defaults)
    }

    /// The context state of one request: none without contexts; on MCP 2026-07-28 the
    /// `_meta["dev.afd/context"]` context, for that request only; on a 2025 connection its
    /// stack, or no session over stateless HTTP.
    ///
    /// # Errors
    /// `-32602` for a `_meta` context the server does not configure.
    fn request_scope(
        &self,
        context: &RequestContext<RoleServer>,
    ) -> Result<Option<ContextScope>, ErrorData> {
        let Some(contexts) = &self.inner.contexts else {
            return Ok(None);
        };
        if !confirmations::is_modern(context) {
            return Ok(Some(match &self.session {
                Some(stack) => ContextScope::Session(stack.clone()),
                None => ContextScope::NoSession,
            }));
        }
        let requested = match context.meta.get(AFD_CONTEXT_META_KEY) {
            None => return Ok(Some(ContextScope::Request(None))),
            Some(requested) => requested,
        };
        match requested.as_str() {
            Some(name) if contexts.iter().any(|config| config.name == name) => {
                Ok(Some(ContextScope::Request(Some(name.to_owned()))))
            }
            _ => {
                let names: Vec<&str> = contexts.iter().map(|config| config.name.as_str()).collect();
                Err(ErrorData::invalid_params(
                    format!("Unknown context in _meta[\"{AFD_CONTEXT_META_KEY}\"]"),
                    Some(json!({ "suggestion": format!("Use one of: {}", names.join(", ")) })),
                ))
            }
        }
    }

    /// The default agent instructions this server advertises in `server/discover` and `initialize`
    /// when [`Self::with_instructions`] is not set.
    pub fn default_instructions(&self) -> String {
        let inner = &self.inner;
        let mut lines = vec![format!(
            "{} is an AFD server. Every tool returns a CommandResult as JSON text: \
             {{ success, data, error: {{ code, message, suggestion, recovery }} }}; follow \
             error.suggestion to recover. When error.recovery is present, it is the same step \
             in a form a program can follow.",
            inner.name
        )];
        lines.push(
            match inner.strategy {
                ToolStrategy::Lazy => "Call afd-discover to find commands, afd-detail for a command schema, and afd-call to run one.",
                ToolStrategy::Grouped => "Each tool groups related commands: pass { action, params }. afd-detail returns a command schema; afd-call runs any command by name.",
                ToolStrategy::Individual => "Each command is its own tool; afd-call also runs any command by name.",
                ToolStrategy::Hybrid => "The command tools listed are the common ones. Call afd-discover to find others, afd-detail for a schema, and afd-call to run one.",
            }
            .to_owned(),
        );
        lines.push(
            "Use afd-batch for several independent commands and afd-pipe to chain them.".to_owned(),
        );
        let bootstrap = crate::AFD_BOOTSTRAP_COMMAND_NAMES.iter().all(|name| {
            inner
                .registry
                .get(name)
                .is_some_and(|command| command.expose.mcp)
        });
        if bootstrap {
            lines.push("afd-help, afd-docs and afd-schema describe this server.".to_owned());
        }
        if inner.contexts.is_some() {
            lines.push(format!(
                "Commands are scoped by context (afd-context-list lists them). Send _meta[\"{AFD_CONTEXT_META_KEY}\"] with a context name on tools/list and tools/call to work in that context."
            ));
        }
        lines.join(" ")
    }

    /// `tool` with its command's declared scopes in `_meta.scopes`, each prefixed with the
    /// configured scope qualifier (`spec/authorization.md`, M6, "Tool metadata"), so a client
    /// requests exactly what the server publishes elsewhere. A definition from
    /// [`McpServer::with_tools`] gets them too, beside its other `_meta` entries. Without a
    /// qualifier, or for a command with no scopes, the tool is unchanged.
    fn with_qualified_scopes(&self, command: &CommandDefinition, mut tool: Value) -> Value {
        let Some(qualifier) = authz::scope_qualifier(self) else {
            return tool;
        };
        let scopes = command.scopes.as_ref().filter(|scopes| !scopes.is_empty());
        let (Some(scopes), Some(object)) = (scopes, tool.as_object_mut()) else {
            return tool;
        };
        let meta = object
            .entry("_meta")
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        if !meta.is_object() {
            *meta = Value::Object(serde_json::Map::new());
        }
        if let Some(meta) = meta.as_object_mut() {
            meta.insert(
                "scopes".to_owned(),
                strategy::qualified_scopes(scopes, Some(qualifier)),
            );
        }
        tool
    }

    /// Set (or, when switched off, remove) the top-level `outputSchema` of a listed tool.
    fn with_output_schema(&self, command: &CommandDefinition, mut tool: Value) -> Value {
        let Some(object) = tool.as_object_mut() else {
            return tool;
        };
        if !self.inner.advertise_output_schema {
            object.remove("outputSchema");
        } else if !object.contains_key("outputSchema") {
            if let Some(schema) = structured::output_schema(command) {
                object.insert("outputSchema".to_owned(), schema);
            }
        }
        tool
    }
}

/// A new connection id: random where the OS source answers, else a process-wide count.
fn new_connection_id() -> Arc<str> {
    static CONNECTIONS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let count = CONNECTIONS.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    match crate::canonical::new_dispatch_id() {
        Ok(Some(random)) => format!("{count}-{random}").into(),
        _ => count.to_string().into(),
    }
}

fn collapse_boxed_guards(
    mut guards: Vec<Box<dyn std::any::Any + Send + Sync>>,
) -> Option<Box<dyn std::any::Any + Send + Sync>> {
    match guards.len() {
        0 => None,
        1 => guards.pop(),
        _ => Some(Box::new(guards)),
    }
}

fn internal(error: impl std::fmt::Display) -> ErrorData {
    ErrorData::internal_error(error.to_string(), None)
}

#[cfg(test)]
mod connection_tests;
