//! Context-hook invocation and declared context-field resolution for subscription admission.

use super::*;

/// Obtain a detached `Peer<RoleServer>` once per process so `ContextHookRequest` can carry a valid
/// `RequestContext<RoleServer>` with the real request id, `_meta`, and `http::request::Parts`.
fn synthetic_peer() -> rmcp::service::Peer<RoleServer> {
    static PEER: OnceLock<rmcp::service::Peer<RoleServer>> = OnceLock::new();
    PEER.get_or_init(|| {
        struct NoopHandler;
        impl rmcp::ServerHandler for NoopHandler {}
        let (_client, server_side) = tokio::io::duplex(64);
        let (read, write) = tokio::io::split(server_side);
        let running = rmcp::service::serve_directly(NoopHandler, (read, write), None);
        running.peer().clone()
    })
    .clone()
}

pub(super) async fn run_subscription_context_hook(
    server: &McpServer,
    method: &str,
    id: &NumberOrString,
    meta_map: Option<&Map<String, Value>>,
    http_parts: Option<&http::request::Parts>,
    verified_credentials: Option<Arc<Credentials>>,
) -> Result<CommandContext, SubscriptionAdmissionRefusal> {
    let mut base = server.base_context();
    if let Some(ref creds) = verified_credentials {
        base.actor = Some(creds.default_actor());
        base.credentials = Some(Arc::clone(creds));
    }

    let Some(hook) = server.inner.context_hook.as_ref() else {
        return Ok(base);
    };

    let mut req_ctx = RequestContext::new(id.clone(), synthetic_peer());
    if let Some(meta) = meta_map {
        if let Ok(parsed_meta) =
            serde_json::from_value::<RequestMetaObject>(Value::Object(meta.clone()))
        {
            req_ctx.meta = parsed_meta;
        }
    }
    if let Some(parts) = http_parts {
        req_ctx.extensions.insert(parts.clone());
    }

    let mut context = context_hook::build_context(
        Some(hook),
        &server.inner.context_defaults,
        method,
        &req_ctx,
        base,
    )
    .await
    .map_err(|error| {
        if error.code == crate::error_codes::INTERNAL_ERROR {
            SubscriptionAdmissionRefusal::rpc(-32603, "Internal error", None)
        } else {
            let mut data = Map::new();
            data.insert("code".into(), json!(error.code));
            if let Some(suggestion) = error.suggestion {
                data.insert("suggestion".into(), json!(suggestion));
            }
            SubscriptionAdmissionRefusal::rpc(-32600, error.message, Some(Value::Object(data)))
        }
    })?;

    // Verified credentials from auth always win; the hook cannot replace or drop them.
    if let Some(creds) = verified_credentials {
        context.credentials = Some(creds);
    }
    Ok(context)
}

pub(super) fn resolve_subscription_caller(
    server: &McpServer,
    meta_map: Option<&Map<String, Value>>,
    mut cmd_ctx: CommandContext,
    credentials: Option<Arc<Credentials>>,
    legacy_uri: Option<&str>,
) -> Result<ResourceSubscriptionCaller, SubscriptionAdmissionRefusal> {
    let declared = server.inner.registry.context_fields();
    if !declared.is_empty() {
        let empty = Map::new();
        let meta = meta_map.unwrap_or(&empty);
        context_hook::add_declared_fields(&declared, meta, &mut cmd_ctx);
        server
            .inner
            .registry
            .validate_context_fields("subscriptions/listen", &mut cmd_ctx)
            .map_err(|error| {
                let mut data = Map::new();
                if let Some(details) = error.details {
                    for (k, v) in details {
                        data.insert(k, v);
                    }
                }
                if let Some(uri) = legacy_uri {
                    data.insert("uri".into(), json!(uri));
                }
                SubscriptionAdmissionRefusal::rpc(-32602, error.message, Some(Value::Object(data)))
            })?;
    }

    let mut context_fields = HashMap::new();
    for field in &declared {
        if let Some(val) = cmd_ctx.extra.get(&field.name) {
            if !val.is_null() {
                context_fields.insert(field.name.clone(), val.clone());
            }
        }
    }

    let actor = cmd_ctx
        .actor
        .or_else(|| credentials.as_ref().map(|c| c.default_actor()))
        .or_else(|| server.inner.context_defaults.actor.clone());

    Ok(ResourceSubscriptionCaller::new(
        credentials,
        actor,
        context_fields,
    ))
}

pub(super) fn panic_text(payload: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "panic".to_owned()
    }
}
