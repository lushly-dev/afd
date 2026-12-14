//! Opt-in MCP resource subscriptions and change notifications
//! (`spec/resource-subscriptions.md`, RS1–RS5; profile `resource-subscriptions` `1.0`).
//!
//! Strictly opt-in: attach a [`super::ResourceProvider`] with [`McpServer::with_resources`], then
//! call [`McpServer::with_resource_subscriptions`] with [`ResourceSubscriptionOptions`]. Enabling
//! subscriptions without a resource provider (including a skills-only server) fails construction
//! immediately.
//!
//! Supported wire mechanisms (RS2):
//! - Modern `2026-07-28` Streamable HTTP (`POST /mcp`, `Mcp-Method: subscriptions/listen` -> SSE).
//! - Modern `2026-07-28` stdio (`subscriptions/listen`, cancelled via `notifications/cancelled`).
//! - Legacy `2025-11-25` stateful stdio (`resources/subscribe` / `resources/unsubscribe`).
//! - Legacy `2025-11-25` HTTP keeps `subscribe` unset/false and answers `-32601` (Decision S1).

mod http;
mod hub;
mod stdio;
mod types;
mod wire;

use std::sync::Arc;

use rmcp::model::{SubscribeRequestParams, UnsubscribeRequestParams};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer};
use serde_json::{json, Value};

pub(crate) use http::{handle_http_listen, is_http_listen_request};
pub(crate) use hub::{
    LegacyStdioConnection, ResourceSubscriptionHub, SubscriptionAdmissionRefusal,
    SubscriptionDeliverySink,
};
pub(crate) use stdio::{serve_io_with_subscriptions, PeerLegacySink};
pub use types::{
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

use super::{confirmations, McpServer, ServerError};

impl McpServer {
    /// Opt in to MCP resource subscriptions (`spec/resource-subscriptions.md`, RS1–RS5).
    ///
    /// Requires a [`super::ResourceProvider`] already attached via [`Self::with_resources`].
    /// Enabling subscriptions on a server with no resource provider (including a skills-only
    /// server) or with any non-positive numeric bound fails immediately.
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidResourceSubscriptions`] when no [`super::ResourceProvider`]
    /// is configured or any bound in `options` violates RS1.
    pub fn with_resource_subscriptions(
        self,
        options: ResourceSubscriptionOptions,
    ) -> Result<Self, ServerError> {
        options
            .validate()
            .map_err(|err| ServerError::InvalidResourceSubscriptions(err.to_string()))?;
        if self.inner.resources.is_none() {
            return Err(ServerError::InvalidResourceSubscriptions(
                "resourceSubscriptions requires a ResourceProvider (skills-only servers cannot enable subscriptions)"
                    .to_owned(),
            ));
        }
        let clock = self.inner.context_defaults.clock.clone();
        let hub = ResourceSubscriptionHub::new(options, clock);
        Ok(self.with(|inner| inner.subscriptions = Some(hub)))
    }

    /// Whether this server opted into MCP resource subscriptions.
    #[must_use]
    pub fn has_resource_subscriptions(&self) -> bool {
        self.inner.subscriptions.is_some()
    }

    /// Whether this server advertises `capabilities.resources.subscribe: true` and the
    /// `resource-subscriptions` `1.0` contract profile for `context` (RS1, RS2, Decision S1).
    pub(crate) fn advertises_resource_subscriptions(
        &self,
        context: &RequestContext<RoleServer>,
    ) -> bool {
        if !self.has_resource_subscriptions() || self.inner.resources.is_none() {
            return false;
        }
        let modern = confirmations::is_modern(context);
        // Decision S1: legacy 2025-11-25 HTTP excludes resource subscriptions.
        if self.inner.serves_http {
            return modern;
        }
        // Non-HTTP: legacy `2025-11-25` is served via both `serve_io`/`serve_stdio` and direct
        // `rmcp::ServiceExt::serve`, while modern `2026-07-28` `subscriptions/listen` requires the
        // `serve_io` / `serve_stdio` transport interceptor.
        if modern {
            return self.inner.serves_modern_stdio_subscriptions;
        }
        true
    }

    /// Publish a resource update notification (`spec/resource-subscriptions.md`, RS4).
    ///
    /// Validates `uri` (R2 absolute URI, case-insensitive `skill://` refusal) and
    /// `options.audience` synchronously before emitting anything. When no subscriber matches (or
    /// when subscriptions were not opted in), this is a safe no-op after validation.
    ///
    /// # Errors
    /// Returns [`ResourceSubscriptionError`] on an invalid or `skill://` URI, an invalid audience
    /// descriptor, a closure predicate with a custom multi-process bus, or a bus publish failure.
    pub fn notify_resource_updated(
        &self,
        uri: &str,
        options: ResourceUpdateOptions,
    ) -> Result<(), ResourceSubscriptionError> {
        if let Some(hub) = &self.inner.subscriptions {
            return hub.notify_resource_updated(uri, options);
        }
        // Non-opted-in servers still enforce fail-fast RS4 validation and act as a safe no-op.
        validate_notification_uri(uri)?;
        if let Some(ResourceAudienceSelector::Descriptor(desc)) = &options.audience {
            desc.validate()?;
        }
        Ok(())
    }

    /// Immediately revoke all matching open HTTP resource subscriptions
    /// (`spec/resource-subscriptions.md`, RS5).
    ///
    /// Enforces the exact same fail-closed validation and custom-bus rules as
    /// [`Self::notify_resource_updated`]. Matching HTTP streams receive a graceful
    /// `SubscriptionsListenResult` when writable and release their capacity slots immediately.
    ///
    /// # Errors
    /// Returns [`ResourceSubscriptionError`] on an invalid descriptor, a closure selector with a
    /// custom bus, a custom bus without revocation propagation, or a bus publish failure.
    pub fn revoke_resource_subscriptions(
        &self,
        selector: ResourceAudienceSelector,
    ) -> Result<(), ResourceSubscriptionError> {
        if let Some(hub) = &self.inner.subscriptions {
            return hub.revoke_resource_subscriptions(selector);
        }
        if let ResourceAudienceSelector::Descriptor(desc) = &selector {
            desc.validate()?;
        }
        Ok(())
    }

    /// Current occupied resource subscription slots across modern streams and legacy stdio URIs.
    #[must_use]
    pub fn active_resource_subscription_slots(&self) -> usize {
        self.inner
            .subscriptions
            .as_ref()
            .map_or(0, |hub| hub.active_slot_count())
    }

    /// Gracefully complete every active resource subscription stream and detach any custom bus
    /// (RS2 orderly server shutdown).
    pub fn close_resource_subscriptions(&self) {
        if let Some(hub) = &self.inner.subscriptions {
            hub.dispose();
        }
    }

    /// Acquire serve and request lifecycle guards for an intercepted HTTP `subscriptions/listen`
    /// stream so host shutdown waits or refuses consistently with `run_guarded`.
    pub(crate) fn acquire_subscription_guard(
        &self,
    ) -> Result<Option<Arc<dyn std::any::Any + Send + Sync>>, String> {
        let mut active: Vec<Arc<dyn std::any::Any + Send + Sync>> = Vec::new();
        if let Some(serve) = self.acquire_serve_guard()? {
            active.push(Arc::from(serve));
        }
        if !self.inner.request_guards.is_empty() {
            let Some(req) = self.acquire_request_guard() else {
                return Err("Server is shutting down".to_owned());
            };
            active.push(Arc::from(req));
        }
        Ok(match active.len() {
            0 => None,
            1 => active.pop(),
            _ => Some(Arc::new(active)),
        })
    }

    /// Direct `rmcp::ServerHandler::subscribe` handler for legacy `2025-11-25` non-HTTP
    /// connections (when served directly via `rmcp::ServiceExt::serve` instead of `serve_stdio` /
    /// `serve_io`). Always answers `-32601` on HTTP or when subscriptions are not opted in.
    pub(crate) async fn serve_legacy_subscribe(
        &self,
        request: SubscribeRequestParams,
        context: &RequestContext<RoleServer>,
    ) -> Result<(), ErrorData> {
        let Some(hub) = &self.inner.subscriptions else {
            return Err(ErrorData::new(
                rmcp::model::ErrorCode::METHOD_NOT_FOUND,
                "resources/subscribe",
                None,
            ));
        };
        if self.inner.serves_http || confirmations::is_modern(context) {
            return Err(ErrorData::new(
                rmcp::model::ErrorCode::METHOD_NOT_FOUND,
                "resources/subscribe",
                None,
            ));
        }
        let conn = self.ensure_legacy_peer_connection(hub, context);
        let mut params = serde_json::Map::new();
        params.insert("uri".into(), json!(request.uri));
        if let Ok(meta_val) = serde_json::to_value(&context.meta) {
            if meta_val.is_object() {
                params.insert("_meta".into(), meta_val);
            }
        }
        hub.admit_legacy_stdio_subscribe(self, &conn, &context.id, &Value::Object(params))
            .await
            .map_err(refusal_to_error_data)
    }

    /// Direct `rmcp::ServerHandler::unsubscribe` handler for legacy `2025-11-25` non-HTTP
    /// connections. Always answers `-32601` on HTTP or when subscriptions are not opted in.
    pub(crate) async fn serve_legacy_unsubscribe(
        &self,
        request: UnsubscribeRequestParams,
        context: &RequestContext<RoleServer>,
    ) -> Result<(), ErrorData> {
        let Some(hub) = &self.inner.subscriptions else {
            return Err(ErrorData::new(
                rmcp::model::ErrorCode::METHOD_NOT_FOUND,
                "resources/unsubscribe",
                None,
            ));
        };
        if self.inner.serves_http || confirmations::is_modern(context) {
            return Err(ErrorData::new(
                rmcp::model::ErrorCode::METHOD_NOT_FOUND,
                "resources/unsubscribe",
                None,
            ));
        }
        let existing = {
            self.legacy_subscriptions
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone()
        };
        let Some(conn) = existing else {
            return Ok(());
        };
        let params = json!({ "uri": request.uri });
        let _ = context;
        hub.legacy_stdio_unsubscribe(&conn, &params)
            .map_err(refusal_to_error_data)
    }

    fn ensure_legacy_peer_connection(
        &self,
        hub: &Arc<ResourceSubscriptionHub>,
        context: &RequestContext<RoleServer>,
    ) -> Arc<LegacyStdioConnection> {
        let mut slot = self
            .legacy_subscriptions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(existing) = slot.as_ref() {
            return Arc::clone(existing);
        }
        let weak_slot_overflow = Arc::downgrade(&self.legacy_subscriptions);
        let sink: Arc<dyn SubscriptionDeliverySink> = PeerLegacySink::new(
            context.peer.clone(),
            hub.options.max_pending_events,
            move || {
                if let Some(slot) = weak_slot_overflow.upgrade() {
                    let conn = slot
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .take();
                    if let Some(conn) = conn {
                        conn.close();
                    }
                }
            },
        );
        let conn = hub.create_legacy_connection(sink);
        *slot = Some(Arc::clone(&conn));
        let weak_slot = Arc::downgrade(&self.legacy_subscriptions);
        let peer = context.peer.clone();
        drop(slot);
        tokio::spawn(async move {
            loop {
                if peer.is_transport_closed() {
                    if let Some(slot) = weak_slot.upgrade() {
                        let conn = slot
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .take();
                        if let Some(conn) = conn {
                            conn.close();
                        }
                    }
                    break;
                }
                if weak_slot.strong_count() == 0 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            }
        });
        conn
    }
}

fn refusal_to_error_data(refusal: SubscriptionAdmissionRefusal) -> ErrorData {
    match refusal {
        SubscriptionAdmissionRefusal::RpcError {
            code,
            message,
            data,
        } => ErrorData::new(rmcp::model::ErrorCode(code), message, data),
        SubscriptionAdmissionRefusal::HttpAuth { .. } => {
            ErrorData::invalid_request("Unauthorized", None)
        }
    }
}
