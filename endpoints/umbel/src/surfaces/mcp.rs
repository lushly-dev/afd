//! The MCP server: hybrid strategy, two first-class tools, confirmations signed with the
//! workspace's shared key.

#[cfg(feature = "store-postgres")]
use super::lifecycle::SharedLeaseHolder;
use super::lifecycle::{
    ActiveDispatches, DispatchGuard, ServeScopeGuard, attach_task_guard, spawn_revocation_watcher,
};
use crate::host::HostError;
use crate::plugins::Manifest;
use crate::principal;
use crate::workspace::{Confirmations, Workspace};
use afd::server::{ConfirmationMode, McpServer, ServerInstances, ToolStrategy};
use afd::{Clock, CommandRegistry, ContextConfig};
use std::sync::Arc;

pub(crate) fn mode(confirmations: Confirmations) -> ConfirmationMode {
    match confirmations {
        Confirmations::Enforce => ConfirmationMode::Enforce,
        Confirmations::RequireHuman => ConfirmationMode::RequireHuman,
        Confirmations::Off => ConfirmationMode::Off,
    }
}

/// One loaded instance's paragraph for the server's instructions (phase 1 specification, section
/// 8.7, D211).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InstructionsPart {
    pub instance: String,
    pub text: String,
}

impl InstructionsPart {
    /// Add `instance`'s paragraph to `parts`, in instance order, unless an earlier instance
    /// contributed the same text: each distinct paragraph appears once, at its first instance.
    pub(crate) fn add(parts: &mut Vec<Self>, instance: &str, manifest: &Manifest) {
        if let Some(text) = &manifest.instructions
            && !parts.iter().any(|part| part.text == *text)
        {
            parts.push(Self {
                instance: instance.to_owned(),
                text: text.clone(),
            });
        }
    }
}

/// The server's instructions (phase 1 specification, section 8.7, D211): AFD's `default`, then
/// each plugin paragraph in instance order, joined by a blank line.
pub(crate) fn compose_instructions(default: &str, parts: &[InstructionsPart]) -> String {
    let mut text = default.to_owned();
    for part in parts {
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(&part.text);
    }
    text
}

/// The name and version the MCP server announces in `initialize` (`serverInfo`). Umbel's own,
/// unless the embedding binary sets its own with
/// [`HostBuilder::with_server_identity`](crate::HostBuilder::with_server_identity).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ServerIdentity {
    pub(crate) name: String,
    pub(crate) version: String,
}

impl Default for ServerIdentity {
    fn default() -> Self {
        Self {
            name: "umbel".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
        }
    }
}

/// Build the server over `registry` and check its surface (`McpServer::validate`).
///
/// The instructions are the deployer's `mcp.instructions` when set; otherwise AFD's default
/// followed by `instructions`, the loaded instances' paragraphs (section 8.7).
///
/// With `contexts`, the server scopes commands by them and registers `afd-context-list`,
/// `afd-context-enter` and `afd-context-exit` into `registry` (once: pass none when the registry
/// already has them, as the doctor's re-check does).
///
/// # Errors
/// `WORKSPACE_KEY_INVALID` for a confirmation key under 32 bytes; `WORKSPACE_CONFIG_INVALID`
/// naming `mcp.first_class_tools` with `McpServer::validate`'s message, or naming
/// `plugins.enabled` for contexts the server refuses.
pub(crate) fn build_server(
    registry: &Arc<CommandRegistry>,
    workspace: &Workspace,
    first_class: &[String],
    contexts: &[ContextConfig],
    instructions: &[InstructionsPart],
    clock: Option<&Arc<dyn Clock>>,
    identity: &ServerIdentity,
) -> Result<McpServer, HostError> {
    let config = &workspace.config().mcp;
    let key = workspace.confirmation_key()?;
    let mut server = McpServer::new(Arc::clone(registry), &identity.name, &identity.version)
        .with_tool_strategy(ToolStrategy::Hybrid)
        .with_context_hook(principal::hook(
            Arc::new(workspace.config().clone()),
            principal::HttpAuth::new(
                &workspace.config().auth,
                workspace.config().http.public_url.as_deref(),
            ),
            clock.cloned(),
        ))
        .with_first_class_tools(first_class.iter().cloned())
        .with_tools_list_ttl_ms(config.tools_list_ttl_ms)
        .with_confirmations_key(mode(config.confirmations), key)
        .map_err(|message| {
            HostError::new(
                crate::workspace::codes::WORKSPACE_KEY_INVALID,
                format!(
                    "{} is invalid: {message}",
                    workspace.layout().confirmation_key().display()
                ),
                format!(
                    "Delete {}; the next open creates a new key. Pending confirmations, and HTTP clients holding the old token, must start again.",
                    workspace.layout().confirmation_key().display()
                ),
            )
        })?;
    // A hosted mode's server fails closed over HTTP however it is served (phase 5 section 6.3):
    // only the listener's own authorized server admits a caller. Without the `auth` feature there
    // is no authorization to attach, so a hosted workspace does not open a host at all.
    #[cfg(feature = "auth")]
    if let Some(authorization) = super::http::base_authorization(workspace)? {
        server = server.with_authorization(authorization);
    }
    #[cfg(feature = "auth")]
    if workspace.config().discovery.server_card
        && workspace.config().auth.mode == crate::workspace::AuthMode::Oauth
    {
        let public_url = workspace
            .config()
            .http
            .public_url
            .as_deref()
            .ok_or_else(|| {
                HostError::from(crate::workspace::WorkspaceError::config_invalid(
                    "http.public_url",
                    "is required when discovery.server_card = true",
                ))
            })?;
        let card = super::http::discovery::build_server_card(public_url)?;
        server = server.with_server_card(card).map_err(|message| {
            HostError::from(crate::workspace::WorkspaceError::config_invalid(
                "http.public_url",
                format!("cannot serve Server Card: {message}"),
            ))
        })?;
    }
    #[cfg(not(feature = "auth"))]
    if workspace.config().auth.mode.is_hosted() {
        return Err(crate::workspace::WorkspaceError::config_invalid(
            "auth.mode",
            format!(
                "is \"{}\", which this build of umbel cannot serve safely (it was built without the `auth` feature)",
                workspace.config().auth.mode.as_str()
            ),
        )
        .into());
    }
    // Hosted modes share both the confirmation key and the approval nonce store across processes
    // behind one URL; mode `none` serves one local process with in-memory approval nonces.
    let instances = if workspace.config().auth.mode.is_hosted() {
        ServerInstances::Multiple
    } else {
        ServerInstances::Single
    };
    server = server.with_instances(instances);
    if !contexts.is_empty() {
        server = server.with_contexts(contexts.to_vec()).map_err(|message| {
            HostError::config_invalid(
                "plugins.enabled",
                &format!("contributes AFD contexts the server refuses: {message}"),
                "Rename the plugin's contexts so that no two instances share a name and none is an AFD context command.",
            )
        })?;
    }
    // After the contexts, whose sentence AFD's default carries, and before any text is set, so
    // `get_info` answers AFD's default for the server as built.
    if !config.instructions.is_empty() {
        server = server.with_instructions(config.instructions.clone());
    } else if !instructions.is_empty() {
        let default = rmcp::ServerHandler::get_info(&server)
            .instructions
            .unwrap_or_default();
        server = server.with_instructions(compose_instructions(&default, instructions));
    }
    server.validate().map_err(|message| {
        HostError::config_invalid(
            "mcp.first_class_tools",
            &format!("is not valid: {message}"),
            "Name 1 to 8 registered commands that are exposed to MCP, or remove mcp.first_class_tools to use the default set.",
        )
    })?;
    Ok(server)
}

impl crate::host::Host {
    /// Serve the MCP server over stdio until the client disconnects.
    ///
    /// Verifies configured PostgreSQL backends at startup and, in `deployment.instances =
    /// "shared"`, acquires a live shared-deployment serving lease (fresh registration, monotonic
    /// 90 s heartbeat, fail-closed revocation, and clean deregistration on exit). Embedders and
    /// `umbel serve` should use this (or [`Self::serve_stdio_until`]) rather than calling
    /// `host.mcp_server().serve_stdio()` directly.
    ///
    /// # Errors
    /// [`HostError`] if startup verification, shared lease acquisition/renewal, or the stdio
    /// transport fails.
    pub async fn serve_stdio(&self) -> Result<(), HostError> {
        self.serve_stdio_until(std::future::pending()).await
    }

    /// Serve the MCP server over stdio until the client disconnects or `shutdown` completes,
    /// maintaining the shared-deployment serving lease in `shared` mode.
    ///
    /// # Errors
    /// [`HostError`] if startup verification, shared lease acquisition/renewal, or the stdio
    /// transport fails.
    pub async fn serve_stdio_until(
        &self,
        shutdown: impl std::future::Future<Output = ()>,
    ) -> Result<(), HostError> {
        self.check_backends_at_start()?;
        self.serve_stdio_after_preflight(shutdown).await
    }

    /// Serve the MCP server over any custom `rmcp` transport (for example an in-memory duplex
    /// pipe or Unix socket) until the client disconnects or `shutdown` completes, maintaining the
    /// shared-deployment serving lease in `shared` mode and the single-mode cutover lock in
    /// `single` mode.
    ///
    /// # Errors
    /// [`HostError`] if startup verification, shared lease acquisition/renewal, single-mode
    /// cutover lock acquisition, or the transport fails.
    pub async fn serve_transport<T, E, A>(
        &self,
        transport: T,
        shutdown: impl std::future::Future<Output = ()>,
    ) -> Result<(), HostError>
    where
        T: rmcp::transport::IntoTransport<rmcp::RoleServer, E, A>,
        E: std::error::Error + Send + Sync + 'static,
    {
        self.check_backends_at_start()?;
        self.serve_stdio_on_transport(transport, shutdown).await
    }

    /// Internal stdio serve entry point for callers (such as `cli/serve.rs`) that already ran
    /// [`Self::check_backends_at_start`] before binding auxiliary listeners. Uses a fresh
    /// per-connection [`McpServer`] (`for_new_connection`) with its own in-memory task store,
    /// selects on shutdown and lease revocation during BOTH handshake initialization and
    /// steady-state serving, stops accepting new inline or task-backed work immediately on
    /// shutdown/revocation/cancellation, cancels and joins the `rmcp` transport, and ties shared
    /// lease ownership to every admitted inline dispatch and spawned task runner so the instance
    /// stays registered until all admitted work completes.
    pub(crate) async fn serve_stdio_after_preflight(
        &self,
        shutdown: impl std::future::Future<Output = ()>,
    ) -> Result<(), HostError> {
        self.serve_stdio_on_transport(rmcp::transport::stdio(), shutdown)
            .await
    }

    /// Test seam (`testkit` only): serve stdio over an in-memory duplex stream so integration
    /// tests can exercise shared-deployment lease draining, task-backed commands, and future
    /// cancellation against real PostgreSQL without spawning a subprocess.
    #[cfg(feature = "testkit")]
    pub async fn serve_stdio_on_duplex(
        &self,
        transport: tokio::io::DuplexStream,
        shutdown: impl std::future::Future<Output = ()>,
    ) -> Result<(), HostError> {
        self.check_backends_at_start()?;
        self.serve_stdio_on_transport(transport, shutdown).await
    }

    /// Test seam (`testkit` only): serve stdio over an in-memory duplex stream with a caller-
    /// supplied [`afd::server::TaskStore`] (for observing terminal `TaskChange::Cancelled` writes
    /// deterministically in integration tests).
    #[cfg(feature = "testkit")]
    pub async fn serve_stdio_on_duplex_with_task_store(
        &self,
        transport: tokio::io::DuplexStream,
        task_store: impl afd::server::TaskStore + 'static,
        shutdown: impl std::future::Future<Output = ()>,
    ) -> Result<(), HostError> {
        self.check_backends_at_start()?;
        self.serve_stdio_on_transport_with_store(transport, task_store, shutdown)
            .await
    }

    /// Serve this host over any `rmcp` stdio-like transport (`rmcp::transport::stdio()` in
    /// production, or an in-memory duplex pipe in tests) with fresh per-connection context/id
    /// and in-memory task-store isolation, init-phase shutdown/revocation handling, and full
    /// work-tied shared lease ownership across inline dispatches, spawned tasks, and cancellation.
    pub(crate) async fn serve_stdio_on_transport<T, E, A>(
        &self,
        transport: T,
        shutdown: impl std::future::Future<Output = ()>,
    ) -> Result<(), HostError>
    where
        T: rmcp::transport::IntoTransport<rmcp::RoleServer, E, A>,
        E: std::error::Error + Send + Sync + 'static,
    {
        self.serve_stdio_on_transport_with_store(
            transport,
            afd::server::InMemoryTaskStore::new(),
            shutdown,
        )
        .await
    }

    pub(crate) async fn serve_stdio_on_transport_with_store<T, E, A, S>(
        &self,
        transport: T,
        task_store: S,
        shutdown: impl std::future::Future<Output = ()>,
    ) -> Result<(), HostError>
    where
        T: rmcp::transport::IntoTransport<rmcp::RoleServer, E, A>,
        E: std::error::Error + Send + Sync + 'static,
        S: afd::server::TaskStore + 'static,
    {
        // Per-connection isolation (phase 5 spec section 10.2 / 3.1): fresh ContextStack, fresh
        // connection id, and fresh per-connection in-memory task store so a second stdio
        // connection on the same Host can neither read nor cancel the first connection's tasks.
        let mcp = self
            .server
            .clone()
            .for_new_connection()
            .with_task_store(task_store);
        mcp.validate().map_err(|message| {
            HostError::new(
                crate::workspace::codes::SERVER_START_FAILED,
                format!("MCP stdio server failed validation: {message}"),
                "Run `umbel call workspace-doctor` to check the workspace and try again."
                    .to_owned(),
            )
        })?;
        #[cfg(feature = "auth")]
        let mcp = mcp.with_trusted_transport();

        let single_serve_guard = if self.workspace().is_shared_deployment() {
            None
        } else {
            Some(Arc::new(
                umbel_store_embedded::state::acquire_single_serve_guard(
                    &self.workspace().layout().state_dir(),
                )
                .map_err(|err| {
                    HostError::new(
                        crate::workspace::codes::SERVER_START_FAILED,
                        err.to_string(),
                        "Stop `store-move --state` or switch `[deployment] instances = \"shared\"` before serving."
                            .to_owned(),
                    )
                })?,
            ))
        };
        #[cfg(feature = "store-postgres")]
        let (lease_holder, revoked_rx) = match self.acquire_shared_lease().await? {
            Some((lease, rx)) => (Some(SharedLeaseHolder::new(lease)), Some(rx)),
            None => (None, None),
        };
        #[cfg(not(feature = "store-postgres"))]
        let revoked_rx: Option<tokio::sync::watch::Receiver<Option<String>>> = None;

        #[cfg(feature = "store-postgres")]
        let active = ActiveDispatches::new(lease_holder.clone());
        #[cfg(not(feature = "store-postgres"))]
        let active = ActiveDispatches::new();
        if let Some(ref guard) = single_serve_guard {
            active.bind_single_guard(Arc::clone(guard));
        }

        let mcp = attach_task_guard(mcp, &active);
        let mcp_control = mcp.clone();
        // Keep watching lease revocation until ALL admitted inline dispatches and background tasks
        // drain, even after normal shutdown / transport EOF wins `select!` or the serving future is
        // aborted while a handler/task still retains its `DispatchGuard`.
        if let Some(rx) = revoked_rx.clone() {
            spawn_revocation_watcher(rx, Arc::clone(&active), Some(mcp_control.clone()));
        }
        #[cfg(feature = "store-postgres")]
        let mut scope =
            ServeScopeGuard::new(Arc::clone(&active), Some(mcp_control.clone()), lease_holder);
        #[cfg(not(feature = "store-postgres"))]
        let mut scope = ServeScopeGuard::new(Arc::clone(&active), Some(mcp_control.clone()));
        scope.single_guard = single_serve_guard;

        let tracked = TrackedServerHandler {
            inner: mcp,
            active: Arc::clone(&active),
        };
        let mut shutdown = Box::pin(shutdown);
        let mut lease_lost = Box::pin(async move {
            match revoked_rx {
                Some(mut rx) => loop {
                    if let Some(reason) = rx.borrow().clone() {
                        return reason;
                    }
                    if rx.changed().await.is_err() {
                        return "shared deployment heartbeat task exited unexpectedly".to_owned();
                    }
                },
                None => std::future::pending().await,
            }
        });

        // Select on shutdown and lease revocation DURING initialization as well as after it so a
        // silent client holding stdin open without sending `initialize` never blocks exit.
        let service = {
            let mut init = Box::pin(rmcp::ServiceExt::serve(tracked, transport));
            tokio::select! {
                res = &mut init => match res {
                    Ok(svc) => svc,
                    Err(error) => {
                        active.begin_shutdown();
                        mcp_control.cancel_running_tasks();
                        drop(init);
                        scope.finish().await;
                        return Err(HostError::new(
                            crate::workspace::codes::SERVER_START_FAILED,
                            format!("MCP stdio server failed to start: {error}"),
                            "Run `umbel call workspace-doctor` to check the workspace and try again."
                                .to_owned(),
                        ));
                    }
                },
                reason = &mut lease_lost => {
                    active.begin_shutdown();
                    mcp_control.cancel_running_tasks();
                    drop(init);
                    scope.finish().await;
                    return Err(HostError::new(
                        crate::workspace::codes::SERVER_START_FAILED,
                        format!("Shared deployment lease failed: {reason}"),
                        "Check PostgreSQL connectivity and peer deployment configuration, then restart."
                            .to_owned(),
                    ));
                }
                () = &mut shutdown => {
                    active.begin_shutdown();
                    mcp_control.cancel_running_tasks();
                    drop(init);
                    scope.finish().await;
                    return Ok(());
                }
            }
        };

        let cancel_token = service.cancellation_token();
        let drop_cancel_token = service.cancellation_token();
        scope.cancel = Some(Box::new(move || drop_cancel_token.cancel()));
        let mut waiting = Box::pin(service.waiting());
        let result = tokio::select! {
            res = &mut waiting => {
                active.begin_shutdown();
                mcp_control.cancel_running_tasks();
                res.map(|_| ()).map_err(|error| HostError::new(
                    crate::workspace::codes::SERVER_START_FAILED,
                    format!("MCP stdio server stopped: {error}"),
                    "Run `umbel call workspace-doctor` to check the workspace and try again."
                        .to_owned(),
                ))
            }
            reason = &mut lease_lost => {
                active.begin_shutdown();
                mcp_control.cancel_running_tasks();
                cancel_token.cancel();
                let _ = (&mut waiting).await;
                Err(HostError::new(
                    crate::workspace::codes::SERVER_START_FAILED,
                    format!("Shared deployment lease failed: {reason}"),
                    "Check PostgreSQL connectivity and peer deployment configuration, then restart."
                        .to_owned(),
                ))
            }
            () = &mut shutdown => {
                active.begin_shutdown();
                mcp_control.cancel_running_tasks();
                cancel_token.cancel();
                let _ = (&mut waiting).await;
                Ok(())
            }
        };
        drop(waiting);
        // Drain all detached rmcp inline request handlers AND cancelled/finishing background task
        // runners before releasing the shared serving lease so no slow command or task can
        // continue mutating `@state` after deregistration.
        scope.finish().await;
        result
    }
}

#[derive(Clone)]
struct TrackedServerHandler {
    inner: McpServer,
    active: Arc<ActiveDispatches>,
}

impl TrackedServerHandler {
    fn enter(&self) -> Result<DispatchGuard, rmcp::ErrorData> {
        self.active.try_enter().ok_or_else(|| {
            rmcp::ErrorData::internal_error(
                "MCP stdio server is shutting down or shared deployment lease was revoked",
                None,
            )
        })
    }

    async fn run_guarded<T>(
        &self,
        fut: impl std::future::Future<Output = Result<T, rmcp::ErrorData>>,
    ) -> Result<T, rmcp::ErrorData> {
        let guard: Arc<dyn std::any::Any + Send + Sync> = Arc::new(self.enter()?);
        afd::server::scope_lifecycle_guard(Some(guard), fut).await
    }
}

impl rmcp::ServerHandler for TrackedServerHandler {
    fn get_info(&self) -> rmcp::model::ServerConfig {
        self.inner.get_info()
    }

    async fn list_tools(
        &self,
        request: Option<rmcp::model::PaginatedRequestParams>,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::ListToolsResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.list_tools(request, context))
            .await
    }

    async fn initialize(
        &self,
        request: rmcp::model::InitializeRequestParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::InitializeResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.initialize(request, context))
            .await
    }

    async fn discover(
        &self,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::DiscoverResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.discover(context)).await
    }

    async fn list_resources(
        &self,
        request: Option<rmcp::model::PaginatedRequestParams>,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::ListResourcesResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.list_resources(request, context))
            .await
    }

    async fn list_resource_templates(
        &self,
        request: Option<rmcp::model::PaginatedRequestParams>,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::ListResourceTemplatesResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.list_resource_templates(request, context))
            .await
    }

    async fn read_resource(
        &self,
        request: rmcp::model::ReadResourceRequestParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::ReadResourceResponse, rmcp::ErrorData> {
        self.run_guarded(self.inner.read_resource(request, context))
            .await
    }

    async fn list_skills(
        &self,
        request: Option<rmcp::model::PaginatedRequestParams>,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::ListSkillsResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.list_skills(request, context))
            .await
    }

    async fn get_skill(
        &self,
        request: rmcp::model::GetSkillRequestParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::GetSkillResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.get_skill(request, context))
            .await
    }

    async fn read_resource_directory(
        &self,
        request: rmcp::model::ReadResourceDirectoryRequestParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::ReadResourceDirectoryResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.read_resource_directory(request, context))
            .await
    }

    async fn on_custom_request(
        &self,
        request: rmcp::model::CustomRequest,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::CustomResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.on_custom_request(request, context))
            .await
    }

    async fn call_tool(
        &self,
        request: rmcp::model::CallToolRequestParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::CallToolResponse, rmcp::ErrorData> {
        self.run_guarded(self.inner.call_tool(request, context))
            .await
    }

    async fn get_task(
        &self,
        request: rmcp::model::GetTaskParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::GetTaskResult, rmcp::ErrorData> {
        self.run_guarded(self.inner.get_task(request, context))
            .await
    }

    async fn update_task(
        &self,
        request: rmcp::model::UpdateTaskParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<(), rmcp::ErrorData> {
        self.run_guarded(self.inner.update_task(request, context))
            .await
    }

    async fn cancel_task(
        &self,
        request: rmcp::model::CancelTaskParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<(), rmcp::ErrorData> {
        self.run_guarded(self.inner.cancel_task(request, context))
            .await
    }
}

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;
