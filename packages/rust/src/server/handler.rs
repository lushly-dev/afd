//! `rmcp::ServerHandler` implementation for [`McpServer`], routing every async handler through
//! [`McpServer::run_guarded`] so lifecycle guards survive internal `tokio::spawn` boundaries
//! (such as `StreamableHttpService`).

use rmcp::model::{
    CacheScope, CallToolRequestParams, CallToolResponse, CancelTaskParams, CustomRequest,
    CustomResult, DiscoverResult, GetSkillRequestParams, GetSkillResult, GetTaskParams,
    GetTaskResult, InitializeRequestParams, InitializeResult, ListResourceTemplatesResult,
    ListResourcesResult, ListSkillsResult, ListToolsResult, MetaObject, PaginatedRequestParams,
    ReadResourceDirectoryRequestParams, ReadResourceDirectoryResult, ReadResourceRequestParams,
    ReadResourceResponse, ResourcesCapability, ServerCapabilities, ServerConfig,
    SubscribeRequestParams, SubscriptionFilter, ToolsCapability, UnsubscribeRequestParams,
    UpdateTaskParams,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer, ServerHandler};
use serde_json::{json, Value};

use crate::commands::{BoxFuture, Visibility};
use crate::context_fields::AFD_CONTEXT_FIELDS_META_KEY;

use super::{authz, context_hook, internal, panic_guard, router, tasks, McpServer, ResourceCaller};

impl McpServer {
    pub(super) fn listing_visibility(
        &self,
        scoped: Option<Visibility>,
        mut context: crate::CommandContext,
        scope: Option<crate::contexts::ContextScope>,
    ) -> Option<Visibility> {
        let Some(predicate) = self.inner.is_command_listed.clone() else {
            return scoped;
        };
        let commands = self.inner.registry.command_snapshot();
        context.context_scope = scope;
        Some(Visibility::host(move || {
            commands
                .iter()
                .filter(|cmd| cmd.expose.mcp && scoped.as_ref().is_none_or(|view| view.allows(cmd)))
                .filter(|cmd| {
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        predicate(cmd, &context)
                    }))
                    .unwrap_or(false)
                })
                .map(|cmd| cmd.name.clone())
                .collect()
        }))
    }
}

impl ServerHandler for McpServer {
    fn get_info(&self) -> ServerConfig {
        let mut capabilities = ServerCapabilities::builder().enable_tools();
        // The Tasks extension (SEP-2663), when an MCP-exposed command may run as a task and the
        // server can tell its callers apart: never on the Streamable HTTP service without
        // authorization or the hook's declaration (see `tasks`). `rmcp` reads this declaration to
        // route `tasks/get`, `tasks/update` and `tasks/cancel`; `discover` and `initialize` also
        // decide it per request.
        if self.serves_tasks() && (!self.inner.serves_http || self.identifies_http_callers()) {
            capabilities = capabilities.enable_tasks();
        }
        // The Skills extension (S1): `{}`, or `{ "directoryRead": true }`. `rmcp` reads this
        // declaration to route `skills/list`, `skills/get` and `resources/directory/read`.
        if let Some(catalog) = &self.inner.skills {
            capabilities = if catalog.directory_read() {
                capabilities.enable_skills_with_directory_read()
            } else {
                capabilities.enable_skills()
            };
        }
        let mut capabilities = capabilities.build();
        // No strategy sends `notifications/tools/list_changed`.
        capabilities.tools = Some({
            let mut tools = ToolsCapability::default();
            tools.list_changed = Some(false);
            tools
        });
        if self.serves_resources() {
            let mut resources = ResourcesCapability::default();
            if self.has_resource_subscriptions() {
                resources.subscribe = Some(true);
            }
            capabilities.resources = Some(resources);
        }
        let mut info = ServerConfig::new(capabilities);
        info.server_info.name = self.inner.name.clone();
        info.server_info.version = self.inner.version.clone();
        info.instructions = Some(
            self.inner
                .instructions
                .clone()
                .unwrap_or_else(|| self.default_instructions()),
        );
        info
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(panic_guard::guard_request(async {
                let credentials = authz::check_request(self, &context)?;
                self.validate_strategy().map_err(internal)?;
                self.validate_task_commands().map_err(internal)?;
                self.check_request_instances().map_err(internal)?;
                let host = self.inner.is_command_listed.is_some();
                let base = if host {
                    let (base, _) = context_hook::request_context(
                        self,
                        "tools/list",
                        &context,
                        credentials.clone(),
                    )
                    .await
                    .map_err(|err| context_hook::hook_refusal(*err))?;
                    Some(base)
                } else {
                    None
                };
                let scope = self.request_scope(&context)?;
                let active = scope.as_ref().and_then(|scope| scope.active());
                let mut visible = authz::visibility(self, credentials.as_ref(), None);
                if let Some(base) = base {
                    visible = self.listing_visibility(visible, base, scope);
                    // Even lazy lists with no command tools evaluate every eligible command.
                    if let Some(view) = &visible {
                        view.finish(true);
                    }
                }
                let mut listed = self.tools_in(active.as_deref(), visible.as_ref());
                // A command's `requires` names only commands that exist for the caller
                // (`spec/authorization.md`, M6, "Hidden commands").
                let known = authz::known(self, credentials.as_ref(), None);
                if let Some(filter) = Visibility::prerequisites(visible.as_ref(), known.as_ref()) {
                    admit_requires(&mut listed, filter);
                }
                let ttl_ms = if host { 0 } else { self.tools_list_ttl_ms() };
                // A list filtered by scope varies by authorization: private, in every strategy.
                let cache_scope = if host || authz::filters_listing(self) {
                    "private"
                } else {
                    "public"
                };
                let mut result = json!({
                    "resultType": "complete",
                    "ttlMs": ttl_ms,
                    "cacheScope": cache_scope,
                });
                result["tools"] = Value::Array(listed);
                serde_json::from_value(result).map_err(internal)
            })),
        )
        .await
    }

    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                authz::check_request(self, &context)?;
                context.peer.set_peer_info(request.clone());
                let mut result = self.negotiate_initialize(&request)?;
                if !self.declares_tasks_to(&context) {
                    tasks::without_tasks(&mut result.capabilities);
                }
                if !self.advertises_resource_subscriptions(&context) {
                    if let Some(resources) = result.capabilities.resources.as_mut() {
                        resources.subscribe = None;
                    }
                }
                let contract =
                    serde_json::to_value(self.server_contract(&context)).map_err(internal)?;
                result
                    .meta
                    .get_or_insert_with(MetaObject::new)
                    .insert(crate::CONTRACT_META_KEY.to_owned(), contract);
                Ok(result)
            }),
        )
        .await
    }

    async fn discover(
        &self,
        context: RequestContext<RoleServer>,
    ) -> Result<DiscoverResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                authz::check_request(self, &context)?;
                self.validate_strategy().map_err(internal)?;
                self.validate_task_commands().map_err(internal)?;
                self.check_request_instances().map_err(internal)?;
                let mut info = self.get_info();
                if !self.declares_tasks_to(&context) {
                    tasks::without_tasks(&mut info.capabilities);
                }
                if !self.advertises_resource_subscriptions(&context) {
                    if let Some(resources) = info.capabilities.resources.as_mut() {
                        resources.subscribe = None;
                    }
                }
                let mut result = DiscoverResult::from_server_info(
                    self.supported_protocol_versions().into_owned(),
                    info,
                )
                .with_ttl_ms(self.tools_list_ttl_ms())
                .with_cache_scope(CacheScope::Public);
                let contract =
                    serde_json::to_value(self.server_contract(&context)).map_err(internal)?;
                result
                    .meta
                    .get_or_insert_with(MetaObject::new)
                    .insert(crate::CONTRACT_META_KEY.to_owned(), contract);
                // The declared context fields (`spec/context-fields.md`, "Discovery"), next to the
                // `serverInfo` that `from_server_info` puts in `_meta`. Not in `initialize`, as in
                // TypeScript.
                let fields = self.inner.registry.context_fields();
                if !fields.is_empty() {
                    let described = serde_json::to_value(fields).map_err(internal)?;
                    result
                        .meta
                        .get_or_insert_with(MetaObject::new)
                        .insert(AFD_CONTEXT_FIELDS_META_KEY.to_owned(), described);
                }
                Ok(result)
            }),
        )
        .await
    }

    async fn list_resources(
        &self,
        request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                let caller = ResourceCaller::new(authz::check_request(self, &context)?);
                self.serve_list_resources(request, &context, &caller).await
            }),
        )
        .await
    }

    async fn list_resource_templates(
        &self,
        request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                authz::check_request(self, &context)?;
                self.serve_list_resource_templates(request, &context).await
            }),
        )
        .await
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                let caller = ResourceCaller::new(authz::check_request(self, &context)?);
                self.serve_read_resource(request, &context, &caller).await
            }),
        )
        .await
    }

    fn accepted_subscription_filter(
        &self,
        _requested: &SubscriptionFilter,
    ) -> Option<SubscriptionFilter> {
        // Modern `subscriptions/listen` is served by AFD's HTTP SSE and stdio subscription
        // transports so all RS2–RS5 admission checks run before `notifications/subscriptions/acknowledged`.
        // Non-opted-in servers return `None` so `rmcp` answers `-32601` Method not found (RS1).
        None
    }

    async fn subscribe(
        &self,
        request: SubscribeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<(), ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                authz::check_request(self, &context)?;
                self.serve_legacy_subscribe(request, &context).await
            }),
        )
        .await
    }

    async fn unsubscribe(
        &self,
        request: UnsubscribeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<(), ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                authz::check_request(self, &context)?;
                self.serve_legacy_unsubscribe(request, &context).await
            }),
        )
        .await
    }

    async fn list_skills(
        &self,
        request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListSkillsResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                authz::check_request(self, &context)?;
                let cursor = request.as_ref().and_then(|request| request.cursor.as_ref());
                self.serve_list_skills(cursor, &context)
            }),
        )
        .await
    }

    async fn get_skill(
        &self,
        request: GetSkillRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<GetSkillResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                authz::check_request(self, &context)?;
                self.serve_get_skill(&request.uri, &context)
            }),
        )
        .await
    }

    async fn read_resource_directory(
        &self,
        request: ReadResourceDirectoryRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceDirectoryResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                authz::check_request(self, &context)?;
                self.serve_read_directory(&request.uri, &context)
            }),
        )
        .await
    }

    async fn on_custom_request(
        &self,
        request: CustomRequest,
        context: RequestContext<RoleServer>,
    ) -> Result<CustomResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(async {
                authz::check_request(self, &context)?;
                self.serve_custom_request(request, &context).await
            }),
        )
        .await
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        self.run_guarded(&context, self.routed_call(&request, &context))
            .await
    }

    async fn get_task(
        &self,
        request: GetTaskParams,
        context: RequestContext<RoleServer>,
    ) -> Result<GetTaskResult, ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(panic_guard::guard_request(
                self.serve_get_task(request, &context),
            )),
        )
        .await
    }

    async fn update_task(
        &self,
        request: UpdateTaskParams,
        context: RequestContext<RoleServer>,
    ) -> Result<(), ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(panic_guard::guard_request(
                self.serve_update_task(request, &context),
            )),
        )
        .await
    }

    async fn cancel_task(
        &self,
        request: CancelTaskParams,
        context: RequestContext<RoleServer>,
    ) -> Result<(), ErrorData> {
        self.run_guarded(
            &context,
            Box::pin(panic_guard::guard_request(
                self.serve_cancel_task(request, &context),
            )),
        )
        .await
    }
}

impl McpServer {
    /// A `tools/call`'s checks and route, boxed by a plain function so that `call_tool`'s own
    /// poll frame never holds the guarded router future (about 22 KiB in a debug build) while
    /// building it; [`McpServer::run_guarded`] takes it boxed (#2309, #3992).
    fn routed_call<'a>(
        &'a self,
        request: &'a CallToolRequestParams,
        context: &'a RequestContext<RoleServer>,
    ) -> BoxFuture<'a, Result<CallToolResponse, ErrorData>> {
        Box::pin(async move {
            if let Err(message) = self
                .validate_strategy()
                .and_then(|()| self.validate_task_commands())
                .and_then(|()| self.check_request_instances())
            {
                return Err(internal(message));
            }
            panic_guard::guard_call(router::route(self, request, context)).await
        })
    }
}

/// Drop from every `requires` in `tools` (a tool's `_meta.requires` and each grouped action's)
/// the commands `known` does not admit, and the member when nothing is left.
fn admit_requires(tools: &mut [Value], known: &Visibility) {
    fn admit(entry: &mut Value, known: &Visibility) {
        let Some(object) = entry.as_object_mut() else {
            return;
        };
        let Some(Value::Array(names)) = object.get("requires") else {
            return;
        };
        let names: Vec<String> = names
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        let admitted = known.admitted(&names);
        if admitted.is_empty() {
            object.remove("requires");
        } else {
            object.insert("requires".into(), json!(admitted));
        }
    }
    for tool in tools {
        let Some(meta) = tool.get_mut("_meta") else {
            continue;
        };
        admit(meta, known);
        if let Some(Value::Array(actions)) = meta.get_mut("actions") {
            for action in actions {
                admit(action, known);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The size of the future `handler` returns, without building its arguments.
    fn future_size<'a, A, B, F: std::future::Future>(
        _handler: impl FnOnce(&'a McpServer, A, B) -> F,
    ) -> usize {
        std::mem::size_of::<F>()
    }

    /// `rmcp` holds a handler's future inline in its own, so a handler that held a request's
    /// whole future inline grew every frame polling it: a stdio `tools/call` overflowed the
    /// 1 MiB main-thread stack of a Windows debug build (#2309, #3992). Each must stay small.
    #[test]
    fn handler_futures_hold_the_request_future_boxed() {
        const BOUND: usize = 4096;
        let sizes = [
            (
                "call_tool",
                future_size(
                    |server,
                     request: CallToolRequestParams,
                     context: RequestContext<RoleServer>| {
                        ServerHandler::call_tool(server, request, context)
                    },
                ),
            ),
            (
                "list_tools",
                future_size(
                    |server,
                     request: Option<PaginatedRequestParams>,
                     context: RequestContext<RoleServer>| {
                        ServerHandler::list_tools(server, request, context)
                    },
                ),
            ),
            (
                "initialize",
                future_size(
                    |server,
                     request: InitializeRequestParams,
                     context: RequestContext<RoleServer>| {
                        ServerHandler::initialize(server, request, context)
                    },
                ),
            ),
            (
                "get_task",
                future_size(
                    |server, request: GetTaskParams, context: RequestContext<RoleServer>| {
                        ServerHandler::get_task(server, request, context)
                    },
                ),
            ),
        ];
        for (handler, size) in sizes {
            assert!(
                size <= BOUND,
                "{handler}'s future is {size} bytes, over {BOUND}"
            );
        }
    }
}
