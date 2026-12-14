//! Central AFD MCP resource subscription hub (`spec/resource-subscriptions.md`, RS1–RS5):
//! admission pipeline, slot accounting, per-caller audience filtering, revocation suppression,
//! epoch-second lifetime caps, and slow-reader backpressure coordination.

mod caller;
mod dispatch;

use caller::{panic_text, resolve_subscription_caller, run_subscription_context_hook};

use std::collections::{HashMap, HashSet, VecDeque};
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use futures_util::FutureExt;
use rmcp::model::{NumberOrString, RequestMetaObject};
use rmcp::service::RequestContext;
use rmcp::RoleServer;
use serde_json::{json, Map, Value};

use crate::{Clock, CommandContext, Credentials, SYSTEM_CLOCK};

use crate::server::context_hook;
use crate::server::resources::{check_entries, scheme_of, ResourceCaller};
use crate::server::{authz, McpServer};

use super::types::{
    effective_stream_lifetime_ms, is_skill_scheme_uri, principal_quota_key,
    validate_notification_uri, BusUnsubscribe, ResourceAudienceSelector,
    ResourceAuthorizerDecision, ResourceSubscriptionBusEvent, ResourceSubscriptionCaller,
    ResourceSubscriptionError, ResourceSubscriptionOptions, ResourceUpdateAudienceDescriptor,
    ResourceUpdateOptions,
};

/// Transport kind of an admitted subscription.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SubscriptionTransport {
    Http,
    Stdio,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SubscriberKind {
    ModernHttp,
    ModernStdio,
    LegacyStdio,
}

/// Refusal returned by admission before any stream opens or slot is consumed.
#[derive(Debug, Clone)]
pub(crate) enum SubscriptionAdmissionRefusal {
    /// HTTP 401 or 403 response (bearer-authenticated HTTP).
    #[cfg_attr(not(feature = "server-auth"), allow(dead_code))]
    HttpAuth {
        status: http::StatusCode,
        challenge: Option<String>,
        body: Value,
    },
    /// JSON-RPC error response.
    RpcError {
        code: i32,
        message: String,
        data: Option<Value>,
    },
}

impl SubscriptionAdmissionRefusal {
    pub(crate) fn rpc(code: i32, message: impl Into<String>, data: Option<Value>) -> Self {
        Self::RpcError {
            code,
            message: message.into(),
            data,
        }
    }
}

/// Sink callbacks implemented by HTTP SSE or stdio transports to receive subscription events.
pub(crate) trait SubscriptionDeliverySink: Send + Sync {
    /// Deliver one `notifications/resources/updated` for `uri`.
    fn send_update(&self, uri: &str);
    /// Terminate the subscription (`graceful == true` emits `SubscriptionsListenResult` when
    /// writable, discarding buffered unsent notifications immediately).
    fn terminate(&self, graceful: bool);
    /// Gracefully terminate the subscription while draining already-authorized buffered
    /// notifications before emitting `SubscriptionsListenResult`.
    fn terminate_drain(&self) {
        self.terminate(true);
    }
    /// Current number of undelivered notifications buffered in this transport sink.
    fn pending_count(&self) -> usize {
        0
    }
}

/// Handle returned to the transport once a modern `subscriptions/listen` request is admitted.
#[derive(Clone)]
pub(crate) struct AdmittedListenHandle {
    pub(crate) id: NumberOrString,
    pub(crate) uris: Vec<String>,
    pub(crate) max_pending_events: usize,
    sub_id: u64,
    hub: Weak<ResourceSubscriptionHub>,
}

impl AdmittedListenHandle {
    /// Release this subscription's slot, timers, and hub registration (idempotent).
    pub(crate) fn release(&self) {
        if let Some(hub) = self.hub.upgrade() {
            hub.release_subscriber(self.sub_id);
        }
    }
}

/// Input to modern `2026-07-28` `subscriptions/listen` admission.
pub(crate) struct ListenAdmissionInput {
    pub(crate) transport: SubscriptionTransport,
    pub(crate) id: NumberOrString,
    pub(crate) params: Value,
    pub(crate) http_parts: Option<http::request::Parts>,
}

/// Handle for one stateful legacy `2025-11-25` stdio connection.
pub(crate) struct LegacyStdioConnection {
    conn_id: u64,
    hub: Weak<ResourceSubscriptionHub>,
    sink: Arc<dyn SubscriptionDeliverySink>,
    closed: AtomicBool,
}

impl LegacyStdioConnection {
    /// Release every slot held by this legacy stdio connection (idempotent).
    pub(crate) fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Some(hub) = self.hub.upgrade() {
            hub.close_legacy_connection(self.conn_id);
        }
    }
}

impl Drop for LegacyStdioConnection {
    fn drop(&mut self) {
        self.close();
    }
}

struct SubscriberState {
    uris: HashSet<String>,
    legacy_uri_callers: HashMap<String, ResourceSubscriptionCaller>,
    closed: bool,
    pending_auth_uris: VecDeque<String>,
    auth_draining: bool,
    auth_in_flight_count: usize,
    timer_abort: Option<tokio::task::AbortHandle>,
}

struct ActiveSubscriber {
    id: u64,
    kind: SubscriberKind,
    principal_key: Option<(String, String, String)>,
    caller: ResourceSubscriptionCaller,
    sink: Arc<dyn SubscriptionDeliverySink>,
    runtime: tokio::runtime::Handle,
    state: Mutex<SubscriberState>,
}

struct HubState {
    open_slots: usize,
    principal_slots: HashMap<(String, String, String), usize>,
    next_id: u64,
    /// Slots reserved in Step 4 while `attach_sink` runs, before registration in `subscribers`.
    /// Tracks the optional principal quota key so a concurrent `release()` during `attach_sink`
    /// can release the slot atomically and prevent registration of a cancelled subscriber.
    reserved: HashMap<u64, Option<(String, String, String)>>,
    subscribers: HashMap<u64, Arc<ActiveSubscriber>>,
    legacy_connections: HashMap<u64, u64>,
    disposed: bool,
    bus_unsubscribers: Vec<BusUnsubscribe>,
}

/// Shared subscription hub owned by [`McpServer`] across clones and transports.
pub(crate) struct ResourceSubscriptionHub {
    pub(crate) options: ResourceSubscriptionOptions,
    clock: Mutex<Option<Arc<dyn Clock>>>,
    state: Mutex<HubState>,
}

impl ResourceSubscriptionHub {
    pub(crate) fn new(
        options: ResourceSubscriptionOptions,
        clock: Option<Arc<dyn Clock>>,
    ) -> Arc<Self> {
        let hub = Arc::new(Self {
            options,
            clock: Mutex::new(clock),
            state: Mutex::new(HubState {
                open_slots: 0,
                principal_slots: HashMap::new(),
                next_id: 1,
                reserved: HashMap::new(),
                subscribers: HashMap::new(),
                legacy_connections: HashMap::new(),
                disposed: false,
                bus_unsubscribers: Vec::new(),
            }),
        });

        if let Some(bus) = hub.options.bus.clone() {
            let mut unsubs = Vec::new();
            let weak_update = Arc::downgrade(&hub);
            unsubs.push(
                bus.subscribe(Arc::new(move |event: ResourceSubscriptionBusEvent| {
                    let Some(hub) = weak_update.upgrade() else {
                        return;
                    };
                    if validate_notification_uri(&event.uri).is_err() {
                        return;
                    }
                    let selector = if let Some(audience) = event.audience {
                        if let Err(err) = audience.validate() {
                            hub.report_error(err.to_string());
                            return;
                        }
                        Some(ResourceAudienceSelector::Descriptor(audience))
                    } else {
                        None
                    };
                    hub.dispatch_update(&event.uri, selector.as_ref());
                })),
            );

            if bus.supports_revocations() {
                let weak_revoke = Arc::downgrade(&hub);
                if let Some(unsub) = bus.subscribe_revocations(Arc::new(
                    move |selector: ResourceUpdateAudienceDescriptor| {
                        let Some(hub) = weak_revoke.upgrade() else {
                            return;
                        };
                        if let Err(err) = selector.validate() {
                            hub.report_error(err.to_string());
                            return;
                        }
                        hub.apply_revocation(&ResourceAudienceSelector::Descriptor(selector));
                    },
                )) {
                    unsubs.push(unsub);
                }
            }

            let mut guard = hub
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.bus_unsubscribers = unsubs;
        }

        hub
    }

    pub(crate) fn set_clock(&self, clock: Option<Arc<dyn Clock>>) {
        let mut guard = self
            .clock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *guard = clock;
    }

    fn now_ms(&self) -> i64 {
        let clock = self
            .clock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        match clock {
            Some(c) => c.now(),
            None => SYSTEM_CLOCK.now(),
        }
    }

    pub(crate) fn report_error(&self, message: impl Into<String>) {
        if let Some(hook) = &self.options.on_error {
            let msg = message.into();
            let _ = std::panic::catch_unwind(AssertUnwindSafe(|| {
                hook(msg);
            }));
        }
    }

    pub(crate) fn active_slot_count(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .open_slots
    }

    /// Publish a resource update notification (`spec/resource-subscriptions.md`, RS4).
    pub(crate) fn notify_resource_updated(
        self: &Arc<Self>,
        uri: &str,
        options: ResourceUpdateOptions,
    ) -> Result<(), ResourceSubscriptionError> {
        validate_notification_uri(uri)?;
        let validated_descriptor = match &options.audience {
            None => None,
            Some(ResourceAudienceSelector::Descriptor(desc)) => {
                desc.validate()?;
                Some(desc.clone())
            }
            Some(ResourceAudienceSelector::Predicate(_)) => {
                if self.options.bus.is_some() {
                    return Err(ResourceSubscriptionError::UnsupportedPredicateOnCustomBus(
                        "notify_resource_updated: closure audience predicates are not permitted when a custom multi-process bus is configured; use a serializable ResourceUpdateAudienceDescriptor".to_owned(),
                    ));
                }
                None
            }
        };

        if self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .disposed
        {
            return Ok(());
        }

        if let Some(bus) = &self.options.bus {
            bus.publish(ResourceSubscriptionBusEvent {
                uri: uri.to_owned(),
                audience: validated_descriptor,
            })?;
            return Ok(());
        }

        self.dispatch_update(uri, options.audience.as_ref());
        Ok(())
    }

    /// Immediately revoke all matching open HTTP subscriptions (`spec/resource-subscriptions.md`, RS5).
    pub(crate) fn revoke_resource_subscriptions(
        self: &Arc<Self>,
        selector: ResourceAudienceSelector,
    ) -> Result<(), ResourceSubscriptionError> {
        let validated_descriptor = match &selector {
            ResourceAudienceSelector::Predicate(_) => {
                if self.options.bus.is_some() {
                    return Err(ResourceSubscriptionError::UnsupportedPredicateOnCustomBus(
                        "revoke_resource_subscriptions: closure selectors are not permitted when a custom multi-process bus is configured; use a serializable ResourceUpdateAudienceDescriptor".to_owned(),
                    ));
                }
                None
            }
            ResourceAudienceSelector::Descriptor(desc) => {
                desc.validate()?;
                if let Some(bus) = &self.options.bus {
                    if !bus.supports_revocations() {
                        return Err(ResourceSubscriptionError::BusRevocationUnsupported(
                            "revoke_resource_subscriptions: custom bus must implement revocation propagation so revocation propagates across processes".to_owned(),
                        ));
                    }
                }
                Some(desc.clone())
            }
        };

        if self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .disposed
        {
            return Ok(());
        }

        self.apply_revocation(&selector);
        if let (Some(bus), Some(desc)) = (&self.options.bus, validated_descriptor) {
            bus.publish_revocation(desc)?;
        }
        Ok(())
    }

    /// Gracefully complete every active stream and unsubscribe from any custom bus.
    pub(crate) fn dispose(&self) {
        let (subscribers, unsubs) = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.disposed {
                return;
            }
            guard.disposed = true;
            let subs: Vec<Arc<ActiveSubscriber>> =
                guard.subscribers.drain().map(|(_, sub)| sub).collect();
            guard.legacy_connections.clear();
            guard.reserved.clear();
            guard.principal_slots.clear();
            guard.open_slots = 0;
            let unsubs = std::mem::take(&mut guard.bus_unsubscribers);
            (subs, unsubs)
        };

        for unsub in unsubs {
            if let Err(panic) = std::panic::catch_unwind(AssertUnwindSafe(unsub)) {
                self.report_error(format!("bus unsubscribe panicked: {}", panic_text(&panic)));
            }
        }

        for sub in subscribers {
            {
                let mut st = sub
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                st.closed = true;
                st.pending_auth_uris.clear();
                if let Some(handle) = st.timer_abort.take() {
                    handle.abort();
                }
            }
            sub.sink.terminate_drain();
        }
    }

    /// Admit a modern `2026-07-28` `subscriptions/listen` request in exact RS2 order (1 to 4).
    pub(crate) async fn admit_listen<F>(
        self: &Arc<Self>,
        server: &McpServer,
        input: ListenAdmissionInput,
        attach_sink: F,
    ) -> Result<AdmittedListenHandle, SubscriptionAdmissionRefusal>
    where
        F: FnOnce(&AdmittedListenHandle) -> Option<Arc<dyn SubscriptionDeliverySink>>,
    {
        if self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .disposed
        {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32603,
                "Server is shutting down",
                None,
            ));
        }

        let is_http = input.transport == SubscriptionTransport::Http;
        let auth_configured = authz::is_configured(server);

        // Extract credentials on HTTP:
        // - When `auth` is configured: ONLY credentials admitted by this server's Authorization (M1).
        // - When `auth` is NOT configured: host may have placed verified Credentials in HTTP
        //   extensions or may set them in `context_hook`.
        let mut hook_context_precomputed: Option<CommandContext> = None;
        let mut credentials: Option<Arc<Credentials>> = None;
        let mut is_bearer_lane = false;

        if is_http {
            if auth_configured {
                let Some(parts) = input.http_parts.as_ref() else {
                    return Err(SubscriptionAdmissionRefusal::rpc(
                        -32600,
                        "This server requires a verified access token",
                        Some(json!({ "code": "UNAUTHORIZED" })),
                    ));
                };
                match authz::http_subscription_credentials(server, parts) {
                    Ok((creds, bearer)) => {
                        credentials = Some(creds);
                        is_bearer_lane = bearer;
                    }
                    Err(refusal) => return Err(refusal),
                }
            } else {
                if let Some(parts) = input.http_parts.as_ref() {
                    if let Some(creds) = parts.extensions.get::<Credentials>() {
                        credentials = Some(Arc::new(creds.clone()));
                    }
                }
                // When auth is not configured and a context hook exists, run it up front so
                // host-supplied credentials participate in Step 1 (expiry), Step 3 (Decision S2)
                // and Step 4 (per-principal quota).
                if server.inner.context_hook.is_some() {
                    let built = run_subscription_context_hook(
                        server,
                        "subscriptions/listen",
                        &input.id,
                        input.params.get("_meta").and_then(Value::as_object),
                        input.http_parts.as_ref(),
                        credentials.clone(),
                    )
                    .await?;
                    if credentials.is_none() {
                        if let Some(creds) = built.credentials.clone() {
                            credentials = Some(creds);
                        }
                    }
                    hook_context_precomputed = Some(built);
                }
            }
        }

        // Step 1: Protected HTTP authorization, requiredScopes, host authorizer, immediate expiry.
        if is_http {
            if let Some(ref creds) = credentials {
                if auth_configured {
                    if let Some(refusal) =
                        authz::http_subscription_scope_refusal(server, creds, is_bearer_lane)
                    {
                        return Err(refusal);
                    }
                }
            }
            if self.options.authorizer.is_some() {
                let Some(ref creds) = credentials else {
                    return Err(SubscriptionAdmissionRefusal::rpc(
                        -32600,
                        "This server requires a verified access token",
                        Some(json!({ "code": "UNAUTHORIZED" })),
                    ));
                };
                self.run_authorizer(creds).await?;
            }
            let lifetime = effective_stream_lifetime_ms(
                self.now_ms(),
                self.options.max_stream_lifetime_ms,
                credentials.as_ref().map(|c| c.expires_at),
            );
            if !lifetime.admit {
                if is_bearer_lane {
                    if let Some(refusal) = authz::http_subscription_expired_bearer(server) {
                        return Err(refusal);
                    }
                }
                return Err(SubscriptionAdmissionRefusal::rpc(
                    -32602,
                    "Access token has expired",
                    None,
                ));
            }
        }

        // Step 2: Request parameter, URI syntax, and declared context-field validation (-32602).
        let Some(params_obj) = input.params.as_object() else {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                "Invalid params: notifications.resourceSubscriptions is required",
                None,
            ));
        };
        let Some(notifications_obj) = params_obj.get("notifications").and_then(Value::as_object)
        else {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                "Invalid params: notifications.resourceSubscriptions is required",
                None,
            ));
        };
        let Some(raw_uris) = notifications_obj
            .get("resourceSubscriptions")
            .and_then(Value::as_array)
        else {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                "Invalid params: notifications.resourceSubscriptions must be a non-empty array",
                None,
            ));
        };
        if raw_uris.is_empty() {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                "Invalid params: notifications.resourceSubscriptions must be a non-empty array",
                None,
            ));
        }
        if raw_uris.len() > self.options.max_uris_per_subscription {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                format!(
                    "Too many URIs in subscriptions/listen (maximum {})",
                    self.options.max_uris_per_subscription
                ),
                None,
            ));
        }
        let mut parsed_uris = Vec::with_capacity(raw_uris.len());
        for item in raw_uris {
            let Some(uri) = item.as_str() else {
                return Err(SubscriptionAdmissionRefusal::rpc(
                    -32602,
                    format!("Invalid resource URI: {item}"),
                    None,
                ));
            };
            if scheme_of(uri).is_none() {
                return Err(SubscriptionAdmissionRefusal::rpc(
                    -32602,
                    format!("Invalid resource URI: {uri}"),
                    None,
                ));
            }
            parsed_uris.push(uri.to_owned());
        }

        let meta_map = params_obj.get("_meta").and_then(Value::as_object);
        let cmd_ctx = match hook_context_precomputed {
            Some(ctx) => ctx,
            None => {
                run_subscription_context_hook(
                    server,
                    "subscriptions/listen",
                    &input.id,
                    meta_map,
                    input.http_parts.as_ref(),
                    credentials.clone(),
                )
                .await?
            }
        };
        let caller =
            resolve_subscription_caller(server, meta_map, cmd_ctx, credentials.clone(), None)?;

        // Step 3: Per-URI admission & deduplication (exact strings; case-insensitive skill:// refusal).
        let mut deduped = Vec::with_capacity(parsed_uris.len());
        let mut seen = HashSet::with_capacity(parsed_uris.len());
        for uri in parsed_uris {
            if seen.insert(uri.clone()) {
                deduped.push(uri);
            }
        }

        let honored = self
            .filter_authorized_uris(server, deduped, &caller, is_http, auth_configured)
            .await?;

        if self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .disposed
        {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32603,
                "Server is shutting down",
                None,
            ));
        }

        if honored.is_empty() {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                "No requested resource URIs were honored for subscription",
                None,
            ));
        }

        // Re-check credential expiry immediately before reserving the slot (after async context
        // and per-URI hooks have completed) and compute the absolute deadline for the timer (RS5).
        let deadline_ms = if is_http {
            let now_ms = self.now_ms();
            let lifetime = effective_stream_lifetime_ms(
                now_ms,
                self.options.max_stream_lifetime_ms,
                caller.credentials.as_ref().map(|c| c.expires_at),
            );
            if !lifetime.admit {
                if is_bearer_lane {
                    if let Some(refusal) = authz::http_subscription_expired_bearer(server) {
                        return Err(refusal);
                    }
                }
                return Err(SubscriptionAdmissionRefusal::rpc(
                    -32602,
                    "Access token has expired",
                    None,
                ));
            }
            let delta = i64::try_from(lifetime.effective_lifetime_ms).unwrap_or(i64::MAX);
            Some(now_ms.saturating_add(delta))
        } else {
            None
        };

        // Step 4: Capacity checks (-32603): M8 unbindable credentials -> per-principal -> global.
        let principal_key = if is_http && (auth_configured || caller.credentials.is_some()) {
            let Some(ref creds) = caller.credentials else {
                return Err(SubscriptionAdmissionRefusal::rpc(
                    -32603,
                    "Internal error",
                    None,
                ));
            };
            let Some(key) = principal_quota_key(creds) else {
                return Err(SubscriptionAdmissionRefusal::rpc(
                    -32603,
                    "Internal error",
                    None,
                ));
            };
            Some(key)
        } else {
            None
        };

        let sub_id = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.disposed {
                return Err(SubscriptionAdmissionRefusal::rpc(
                    -32603,
                    "Server is shutting down",
                    None,
                ));
            }
            if let Some(ref key) = principal_key {
                let used = guard.principal_slots.get(key).copied().unwrap_or(0);
                if used >= self.options.max_subscriptions_per_principal {
                    return Err(SubscriptionAdmissionRefusal::rpc(
                        -32603,
                        "Per-principal subscription limit reached",
                        None,
                    ));
                }
            }
            if guard.open_slots >= self.options.max_subscriptions {
                return Err(SubscriptionAdmissionRefusal::rpc(
                    -32603,
                    "Subscription limit reached",
                    None,
                ));
            }
            guard.open_slots += 1;
            if let Some(ref key) = principal_key {
                *guard.principal_slots.entry(key.clone()).or_insert(0) += 1;
            }
            let id = guard.next_id;
            guard.next_id += 1;
            guard.reserved.insert(id, principal_key.clone());
            id
        };

        let handle = AdmittedListenHandle {
            id: input.id,
            uris: honored.clone(),
            max_pending_events: self.options.max_pending_events,
            sub_id,
            hub: Arc::downgrade(self),
        };

        // Attach the transport sink (which emits `notifications/subscriptions/acknowledged` before
        // this subscriber joins the active dispatch set, RS2). Returning `None` means the
        // transport closed or cancelled before acknowledgment, so release the reserved slot now.
        let Some(sink) = attach_sink(&handle) else {
            self.release_reserved_slot(sub_id);
            return Ok(handle);
        };

        let subscriber = Arc::new(ActiveSubscriber {
            id: sub_id,
            kind: if is_http {
                SubscriberKind::ModernHttp
            } else {
                SubscriberKind::ModernStdio
            },
            principal_key: principal_key.clone(),
            caller,
            sink,
            runtime: tokio::runtime::Handle::current(),
            state: Mutex::new(SubscriberState {
                uris: honored.into_iter().collect(),
                legacy_uri_callers: HashMap::new(),
                closed: false,
                pending_auth_uris: VecDeque::new(),
                auth_draining: false,
                auth_in_flight_count: 0,
                timer_abort: None,
            }),
        });

        // Register subscriber ONLY if `sub_id` is still in `reserved` (not concurrently cancelled,
        // released during `attach_sink`, or cleared by `dispose`).
        let should_arm_timer = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let still_reserved = guard.reserved.remove(&sub_id).is_some();
            if guard.disposed {
                drop(guard);
                subscriber.sink.terminate_drain();
                return Ok(handle);
            }
            if !still_reserved {
                drop(guard);
                let mut st = subscriber
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                st.closed = true;
                return Ok(handle);
            }
            guard.subscribers.insert(sub_id, Arc::clone(&subscriber));
            is_http && deadline_ms.is_some()
        };

        if should_arm_timer {
            if let Some(deadline) = deadline_ms {
                let remaining_ms = deadline.saturating_sub(self.now_ms());
                if remaining_ms <= 0 {
                    if let Some(sub) = self.take_and_release_subscriber(sub_id) {
                        sub.sink.terminate(true);
                    }
                    return Ok(handle);
                }
                let sleep_ms = u64::try_from(remaining_ms).unwrap_or(u64::MAX);
                let weak_hub = Arc::downgrade(self);
                let timer_task = tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
                    if let Some(hub) = weak_hub.upgrade() {
                        if let Some(sub) = hub.take_and_release_subscriber(sub_id) {
                            sub.sink.terminate(true);
                        }
                    }
                });
                let mut st = subscriber
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if st.closed {
                    timer_task.abort();
                } else {
                    st.timer_abort = Some(timer_task.abort_handle());
                }
            }
        }

        Ok(handle)
    }

    /// Create per-connection state for a legacy `2025-11-25` stdio connection.
    pub(crate) fn create_legacy_connection(
        self: &Arc<Self>,
        sink: Arc<dyn SubscriptionDeliverySink>,
    ) -> Arc<LegacyStdioConnection> {
        let conn_id = {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let id = guard.next_id;
            guard.next_id += 1;
            id
        };
        Arc::new(LegacyStdioConnection {
            conn_id,
            hub: Arc::downgrade(self),
            sink,
            closed: AtomicBool::new(false),
        })
    }

    /// Handle legacy `2025-11-25` stdio `resources/subscribe` in exact RS2 order (1 to 4).
    pub(crate) async fn admit_legacy_stdio_subscribe(
        self: &Arc<Self>,
        server: &McpServer,
        conn: &LegacyStdioConnection,
        id: &NumberOrString,
        params: &Value,
    ) -> Result<(), SubscriptionAdmissionRefusal> {
        if conn.closed.load(Ordering::Acquire)
            || self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .disposed
        {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32603,
                "Connection is closed",
                None,
            ));
        }

        let uri = params
            .as_object()
            .and_then(|obj| obj.get("uri"))
            .and_then(Value::as_str);
        let Some(uri) = uri else {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                "Invalid params: uri must be a string",
                None,
            ));
        };
        if scheme_of(uri).is_none() {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                "Resource not found",
                Some(json!({ "uri": uri })),
            ));
        }

        let meta_map = params
            .as_object()
            .and_then(|obj| obj.get("_meta"))
            .and_then(Value::as_object);
        let cmd_ctx =
            run_subscription_context_hook(server, "resources/subscribe", id, meta_map, None, None)
                .await?;
        let caller = resolve_subscription_caller(server, meta_map, cmd_ctx, None, Some(uri))?;

        if is_skill_scheme_uri(uri) {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                "Resource not found",
                Some(json!({ "uri": uri })),
            ));
        }

        if let Some(can_subscribe) = &self.options.can_subscribe {
            match AssertUnwindSafe(async { can_subscribe(uri.to_owned(), caller.clone()).await })
                .catch_unwind()
                .await
            {
                Ok(true) => {}
                Ok(false) => {
                    return Err(SubscriptionAdmissionRefusal::rpc(
                        -32602,
                        "Resource not found",
                        Some(json!({ "uri": uri })),
                    ));
                }
                Err(panic) => {
                    self.report_error(format!(
                        "can_subscribe panicked for {uri}: {}",
                        panic_text(&panic)
                    ));
                    return Err(SubscriptionAdmissionRefusal::rpc(
                        -32602,
                        "Resource not found",
                        Some(json!({ "uri": uri })),
                    ));
                }
            }
        }

        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.disposed || conn.closed.load(Ordering::Acquire) {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32603,
                "Connection is closed",
                None,
            ));
        }

        // Step 3: idempotent re-subscribe BEFORE `maxSubscriptions` check (RS2).
        if let Some(&sub_id) = guard.legacy_connections.get(&conn.conn_id) {
            if let Some(sub) = guard.subscribers.get(&sub_id).cloned() {
                let mut st = sub
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if st.uris.contains(uri) {
                    st.legacy_uri_callers.insert(uri.to_owned(), caller);
                    return Ok(());
                }
                // Step 4: capacity check (1 slot per distinct legacy stdio URI).
                if guard.open_slots >= self.options.max_subscriptions {
                    return Err(SubscriptionAdmissionRefusal::rpc(
                        -32603,
                        "Subscription limit reached",
                        None,
                    ));
                }
                st.uris.insert(uri.to_owned());
                st.legacy_uri_callers.insert(uri.to_owned(), caller);
                guard.open_slots += 1;
                return Ok(());
            }
        }

        // First subscribed URI on this connection.
        if guard.open_slots >= self.options.max_subscriptions {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32603,
                "Subscription limit reached",
                None,
            ));
        }
        let sub_id = guard.next_id;
        guard.next_id += 1;
        guard.open_slots += 1;

        let mut uris = HashSet::new();
        uris.insert(uri.to_owned());
        let mut legacy_uri_callers = HashMap::new();
        legacy_uri_callers.insert(uri.to_owned(), caller.clone());

        let subscriber = Arc::new(ActiveSubscriber {
            id: sub_id,
            kind: SubscriberKind::LegacyStdio,
            principal_key: None,
            caller,
            sink: Arc::clone(&conn.sink),
            runtime: tokio::runtime::Handle::current(),
            state: Mutex::new(SubscriberState {
                uris,
                legacy_uri_callers,
                closed: false,
                pending_auth_uris: VecDeque::new(),
                auth_draining: false,
                auth_in_flight_count: 0,
                timer_abort: None,
            }),
        });
        guard.legacy_connections.insert(conn.conn_id, sub_id);
        guard.subscribers.insert(sub_id, subscriber);
        Ok(())
    }

    /// Handle legacy `2025-11-25` stdio `resources/unsubscribe` (RS2).
    pub(crate) fn legacy_stdio_unsubscribe(
        &self,
        conn: &LegacyStdioConnection,
        params: &Value,
    ) -> Result<(), SubscriptionAdmissionRefusal> {
        let Some(uri) = params
            .as_object()
            .and_then(|obj| obj.get("uri"))
            .and_then(Value::as_str)
        else {
            return Err(SubscriptionAdmissionRefusal::rpc(
                -32602,
                "Invalid params: uri must be a string",
                None,
            ));
        };
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(&sub_id) = guard.legacy_connections.get(&conn.conn_id) {
            if let Some(sub) = guard.subscribers.get(&sub_id).cloned() {
                let removed = {
                    let mut st = sub
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    st.legacy_uri_callers.remove(uri);
                    st.uris.remove(uri)
                };
                if removed {
                    guard.open_slots = guard.open_slots.saturating_sub(1);
                }
            }
        }
        Ok(())
    }

    fn close_legacy_connection(&self, conn_id: u64) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(sub_id) = guard.legacy_connections.remove(&conn_id) {
            if let Some(sub) = guard.subscribers.remove(&sub_id) {
                let released_slots = {
                    let mut st = sub
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    st.closed = true;
                    let count = st.uris.len();
                    st.uris.clear();
                    st.legacy_uri_callers.clear();
                    count
                };
                guard.open_slots = guard.open_slots.saturating_sub(released_slots);
            }
        }
    }

    fn release_reserved_slot(&self, sub_id: u64) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(principal_key) = guard.reserved.remove(&sub_id) {
            guard.open_slots = guard.open_slots.saturating_sub(1);
            if let Some(ref key) = principal_key {
                if let Some(count) = guard.principal_slots.get_mut(key) {
                    if *count <= 1 {
                        guard.principal_slots.remove(key);
                    } else {
                        *count -= 1;
                    }
                }
            }
        }
    }

    fn take_and_release_subscriber(&self, sub_id: u64) -> Option<Arc<ActiveSubscriber>> {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(sub) = guard.subscribers.remove(&sub_id) {
            let already_closed = {
                let mut st = sub
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let was = st.closed;
                st.closed = true;
                st.pending_auth_uris.clear();
                if let Some(handle) = st.timer_abort.take() {
                    handle.abort();
                }
                was
            };
            if !already_closed {
                guard.open_slots = guard.open_slots.saturating_sub(1);
                if let Some(ref key) = sub.principal_key {
                    if let Some(count) = guard.principal_slots.get_mut(key) {
                        if *count <= 1 {
                            guard.principal_slots.remove(key);
                        } else {
                            *count -= 1;
                        }
                    }
                }
            }
            return Some(sub);
        }
        // Release an in-flight reservation if `release()` raced with `attach_sink`.
        if let Some(principal_key) = guard.reserved.remove(&sub_id) {
            guard.open_slots = guard.open_slots.saturating_sub(1);
            if let Some(ref key) = principal_key {
                if let Some(count) = guard.principal_slots.get_mut(key) {
                    if *count <= 1 {
                        guard.principal_slots.remove(key);
                    } else {
                        *count -= 1;
                    }
                }
            }
        }
        None
    }

    pub(crate) fn release_subscriber(&self, sub_id: u64) {
        let _ = self.take_and_release_subscriber(sub_id);
    }

    async fn run_authorizer(
        &self,
        credentials: &Arc<Credentials>,
    ) -> Result<(), SubscriptionAdmissionRefusal> {
        let Some(authorizer) = &self.options.authorizer else {
            return Ok(());
        };
        match AssertUnwindSafe(async { authorizer(Arc::clone(credentials)).await })
            .catch_unwind()
            .await
        {
            Ok(ResourceAuthorizerDecision::Allow) => Ok(()),
            Ok(ResourceAuthorizerDecision::Refuse { code, message })
                if !code.is_empty() && !message.is_empty() =>
            {
                Err(SubscriptionAdmissionRefusal::rpc(
                    -32600,
                    message,
                    Some(json!({ "code": code })),
                ))
            }
            Ok(ResourceAuthorizerDecision::Refuse { .. }) => {
                self.report_error("authorize hook returned an invalid decision");
                Err(SubscriptionAdmissionRefusal::rpc(
                    -32603,
                    "Internal error",
                    None,
                ))
            }
            Err(panic) => {
                self.report_error(format!("authorize hook panicked: {}", panic_text(&panic)));
                Err(SubscriptionAdmissionRefusal::rpc(
                    -32603,
                    "Internal error",
                    None,
                ))
            }
        }
    }

    async fn filter_authorized_uris(
        &self,
        server: &McpServer,
        deduped: Vec<String>,
        caller: &ResourceSubscriptionCaller,
        is_http: bool,
        auth_configured: bool,
    ) -> Result<Vec<String>, SubscriptionAdmissionRefusal> {
        let non_skill: Vec<String> = deduped
            .into_iter()
            .filter(|uri| !is_skill_scheme_uri(uri))
            .collect();
        if non_skill.is_empty() {
            return Ok(Vec::new());
        }

        if let Some(can_subscribe) = &self.options.can_subscribe {
            let mut honored = Vec::with_capacity(non_skill.len());
            for uri in non_skill {
                match AssertUnwindSafe(async { can_subscribe(uri.clone(), caller.clone()).await })
                    .catch_unwind()
                    .await
                {
                    Ok(true) => honored.push(uri),
                    Ok(false) => {}
                    Err(panic) => {
                        self.report_error(format!(
                            "can_subscribe panicked for {uri}: {}",
                            panic_text(&panic)
                        ));
                    }
                }
            }
            return Ok(honored);
        }

        // Decision S2: fail closed to `provider.list_for(caller)` on HTTP whenever
        // `auth_configured || caller.credentials.is_some()`.
        if is_http && (auth_configured || caller.credentials.is_some()) {
            let Some(provider) = &server.inner.resources else {
                return Ok(Vec::new());
            };
            let resource_caller = ResourceCaller::new(caller.credentials.clone());
            let entries = match std::panic::catch_unwind(AssertUnwindSafe(|| {
                provider.list_for(&resource_caller)
            })) {
                Ok(entries) => entries,
                Err(panic) => {
                    self.report_error(format!(
                        "provider.list_for panicked: {}",
                        panic_text(&panic)
                    ));
                    return Err(SubscriptionAdmissionRefusal::rpc(
                        -32603,
                        "Internal error",
                        None,
                    ));
                }
            };
            if let Err(err) = check_entries(&entries) {
                self.report_error(err);
                return Err(SubscriptionAdmissionRefusal::rpc(
                    -32603,
                    "Internal error",
                    None,
                ));
            }
            let listed: HashSet<String> = entries
                .into_iter()
                .map(|entry| entry.uri().to_owned())
                .collect();
            return Ok(non_skill
                .into_iter()
                .filter(|uri| listed.contains(uri))
                .collect());
        }

        Ok(non_skill)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::{ResourceContents, ResourceEntry, ResourceProvider, ResourceReadError};
    use crate::CommandRegistry;

    struct DummyProvider;
    #[async_trait::async_trait]
    impl ResourceProvider for DummyProvider {
        fn list(&self) -> Vec<ResourceEntry> {
            vec![ResourceEntry::new("doc://race/1", "race")]
        }
        async fn read(&self, _uri: &str) -> Result<ResourceContents, ResourceReadError> {
            Err(ResourceReadError::NotFound)
        }
    }

    struct NoopSink;
    impl SubscriptionDeliverySink for NoopSink {
        fn send_update(&self, _uri: &str) {}
        fn terminate(&self, _graceful: bool) {}
    }

    #[tokio::test]
    async fn early_release_during_attach_sink_does_not_leak_slot() {
        let server = McpServer::new(Arc::new(CommandRegistry::new()), "race-test", "1.0.0")
            .with_resources(DummyProvider)
            .with_resource_subscriptions(ResourceSubscriptionOptions::new())
            .unwrap();
        let hub = Arc::clone(server.inner.subscriptions.as_ref().unwrap());

        let handle = hub
            .admit_listen(
                &server,
                ListenAdmissionInput {
                    transport: SubscriptionTransport::Stdio,
                    id: NumberOrString::Number(1),
                    params: json!({
                        "notifications": { "resourceSubscriptions": ["doc://race/1"] }
                    }),
                    http_parts: None,
                },
                |handle| {
                    // Simulate concurrent `notifications/cancelled` or EOF calling `release()`
                    // right after `attach_sink` publishes the handle and before `admit_listen`
                    // inserts the subscriber into `HubState.subscribers`.
                    handle.release();
                    Some(Arc::new(NoopSink))
                },
            )
            .await
            .expect("admission should complete without error");

        assert_eq!(
            hub.active_slot_count(),
            0,
            "slot must be released when release() races with attach_sink"
        );
        assert!(
            hub.state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .subscribers
                .is_empty(),
            "cancelled subscriber must not be inserted into active subscribers"
        );
        // Second release remains idempotent.
        handle.release();
        assert_eq!(hub.active_slot_count(), 0);
    }
}
