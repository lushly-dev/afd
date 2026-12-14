//! Pure types, defaults, and specification rules for MCP resource subscriptions
//! (`spec/resource-subscriptions.md`, RS1–RS5).

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::sync::Arc;

use futures_util::future::BoxFuture;
use futures_util::FutureExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::credentials::is_scope_token;
use crate::{Actor, Credentials};

use crate::server::resources::scheme_of;

/// Maximum concurrent open subscription slots on a server by default (RS1).
pub const DEFAULT_MAX_SUBSCRIPTIONS: usize = 256;

/// Maximum concurrent open HTTP subscription slots per authenticated principal by default (RS1).
pub const DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL: usize = 16;

/// Maximum URIs accepted in one `subscriptions/listen` request by default (RS1).
pub const DEFAULT_MAX_URIS_PER_SUBSCRIPTION: usize = 64;

/// Maximum lifetime of one HTTP `subscriptions/listen` stream in milliseconds by default
/// (15 minutes, RS1).
pub const DEFAULT_MAX_STREAM_LIFETIME_MS: u64 = 900_000;

/// Maximum pending notifications buffered per open stream before closing a slow reader (RS1).
pub const DEFAULT_MAX_PENDING_EVENTS: usize = 64;

/// The `_meta` key correlating modern `2026-07-28` subscription frames with the originating
/// `subscriptions/listen` request `id` (RS2).
pub const SUBSCRIPTION_ID_META_KEY: &str = "io.modelcontextprotocol/subscriptionId";

/// The `_meta` key carrying `serverInfo` on graceful `SubscriptionsListenResult` (RS2).
pub(crate) const SERVER_INFO_META_KEY: &str = "io.modelcontextprotocol/serverInfo";

/// Typed error for MCP resource subscription configuration, URI publication, and audience
/// selection (`spec/resource-subscriptions.md`, RS1, RS4, RS5).
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum ResourceSubscriptionError {
    /// A numeric bound or flag in [`ResourceSubscriptionOptions`] is invalid.
    InvalidConfig {
        /// The specification field name that failed validation.
        field: String,
        /// Human-readable explanation.
        message: String,
    },
    /// Subscriptions were enabled on a server with no [`crate::server::ResourceProvider`].
    MissingResourceProvider(String),
    /// A notification URI failed R2 absolute-URI syntax validation.
    InvalidUri(String),
    /// A `skill://` URI (ASCII case-insensitive) was passed to notification publication.
    SkillUriForbidden(String),
    /// A [`ResourceUpdateAudienceDescriptor`] failed fail-closed RS4 validation.
    InvalidAudience(String),
    /// A closure predicate was supplied when a custom multi-process bus is configured.
    UnsupportedPredicateOnCustomBus(String),
    /// A custom multi-process bus does not implement revocation propagation.
    BusRevocationUnsupported(String),
    /// A custom multi-process bus returned an error while publishing.
    BusError(String),
}

impl fmt::Display for ResourceSubscriptionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfig { message, .. }
            | Self::MissingResourceProvider(message)
            | Self::InvalidUri(message)
            | Self::SkillUriForbidden(message)
            | Self::InvalidAudience(message)
            | Self::UnsupportedPredicateOnCustomBus(message)
            | Self::BusRevocationUnsupported(message)
            | Self::BusError(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for ResourceSubscriptionError {}

/// Caller metadata passed to `can_subscribe` and in-process audience predicates
/// (`spec/resource-subscriptions.md`, Terms & RS3).
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct ResourceSubscriptionCaller {
    /// Verified credentials of the caller on HTTP (`None` on unauthenticated HTTP and stdio).
    pub credentials: Option<Arc<Credentials>>,
    /// Actor mapped from the server's context hook, `credentials.default_actor()`, or the server's
    /// default actor.
    pub actor: Option<Actor>,
    /// Validated declared context fields (`spec/context-fields.md`), with trusted host values
    /// winning over `_meta`. On protected HTTP, `can_subscribe` MUST verify that `credentials`
    /// authorize any claimed value here rather than trusting `_meta` alone.
    pub context_fields: HashMap<String, Value>,
}

impl ResourceSubscriptionCaller {
    /// Construct a caller with optional credentials, actor, and validated declared context fields.
    #[must_use]
    pub fn new(
        credentials: Option<Arc<Credentials>>,
        actor: Option<Actor>,
        context_fields: HashMap<String, Value>,
    ) -> Self {
        Self {
            credentials,
            actor,
            context_fields,
        }
    }
}

/// Issuer-bound principal selector (`spec/resource-subscriptions.md`, RS4; RFC 7519 §4.1.2).
///
/// `issuer` is required; at least one of `subject` or `client_id` must be present and non-empty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceAudiencePrincipal {
    /// Exact OAuth issuer (`iss`).
    pub issuer: String,
    /// Optional exact subject (`sub`) scoped to `issuer`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    /// Optional exact OAuth client identifier (`clientId`) scoped to `issuer`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
}

impl<'de> Deserialize<'de> for ResourceAudiencePrincipal {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        parse_audience_principal(&value, "audience.principal").map_err(serde::de::Error::custom)
    }
}

fn parse_audience_principal(
    item: &Value,
    path: &str,
) -> Result<ResourceAudiencePrincipal, ResourceSubscriptionError> {
    let Some(entry) = item.as_object() else {
        return Err(ResourceSubscriptionError::InvalidAudience(format!(
            "{path} must be a plain object"
        )));
    };
    for key in entry.keys() {
        if key != "issuer" && key != "subject" && key != "clientId" {
            return Err(ResourceSubscriptionError::InvalidAudience(format!(
                "{path} contains unrecognized key \"{key}\""
            )));
        }
    }
    let Some(issuer) = entry.get("issuer").and_then(Value::as_str) else {
        return Err(ResourceSubscriptionError::InvalidAudience(format!(
            "{path}.issuer must be a non-empty string"
        )));
    };
    if issuer.is_empty() {
        return Err(ResourceSubscriptionError::InvalidAudience(format!(
            "{path}.issuer must be a non-empty string"
        )));
    }
    let subject = match entry.get("subject") {
        None => None,
        Some(v) => match v.as_str() {
            Some(s) if !s.is_empty() => Some(s.to_owned()),
            _ => {
                return Err(ResourceSubscriptionError::InvalidAudience(format!(
                    "{path}.subject must be a non-empty string"
                )));
            }
        },
    };
    let client_id = match entry.get("clientId") {
        None => None,
        Some(v) => match v.as_str() {
            Some(s) if !s.is_empty() => Some(s.to_owned()),
            _ => {
                return Err(ResourceSubscriptionError::InvalidAudience(format!(
                    "{path}.clientId must be a non-empty string"
                )));
            }
        },
    };
    if subject.is_none() && client_id.is_none() {
        return Err(ResourceSubscriptionError::InvalidAudience(format!(
            "{path} must specify subject, clientId, or both"
        )));
    }
    Ok(ResourceAudiencePrincipal {
        issuer: issuer.to_owned(),
        subject,
        client_id,
    })
}

impl ResourceAudiencePrincipal {
    /// Start an issuer-bound principal entry; follow with [`Self::with_subject`] and/or
    /// [`Self::with_client_id`].
    pub fn new(issuer: impl Into<String>) -> Self {
        Self {
            issuer: issuer.into(),
            subject: None,
            client_id: None,
        }
    }

    /// Require `credentials.subject == subject`.
    #[must_use]
    pub fn with_subject(mut self, subject: impl Into<String>) -> Self {
        self.subject = Some(subject.into());
        self
    }

    /// Require `credentials.client_id == client_id`.
    #[must_use]
    pub fn with_client_id(mut self, client_id: impl Into<String>) -> Self {
        self.client_id = Some(client_id.into());
        self
    }
}

/// Serializable audience filter safe across multi-process event buses
/// (`spec/resource-subscriptions.md`, RS4).
///
/// Validation fails closed on empty descriptors, empty arrays, unknown keys, missing/empty
/// `issuer`, principals lacking both `subject` and `clientId`, or invalid OAuth scope tokens.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceUpdateAudienceDescriptor {
    /// Logical OR across listed principals.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub principals: Option<Vec<ResourceAudiencePrincipal>>,
    /// Logical AND across listed OAuth scope tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<String>>,
}

impl<'de> Deserialize<'de> for ResourceUpdateAudienceDescriptor {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        Self::from_json(&value).map_err(serde::de::Error::custom)
    }
}

impl ResourceUpdateAudienceDescriptor {
    /// An empty descriptor; populate with [`Self::with_principals`] and/or [`Self::with_scopes`].
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Set the principal list (logical OR across entries).
    #[must_use]
    pub fn with_principals(
        mut self,
        principals: impl IntoIterator<Item = ResourceAudiencePrincipal>,
    ) -> Self {
        self.principals = Some(principals.into_iter().collect());
        self
    }

    /// Set the required scope list (logical AND across tokens).
    #[must_use]
    pub fn with_scopes<I, S>(mut self, scopes: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.scopes = Some(scopes.into_iter().map(Into::into).collect());
        self
    }

    /// Parse and strictly validate a raw JSON value as a [`ResourceUpdateAudienceDescriptor`]
    /// (`spec/resource-subscriptions.md`, RS4).
    ///
    /// # Errors
    /// Returns [`ResourceSubscriptionError::InvalidAudience`] if the value is not a plain JSON
    /// object, is empty, carries any unrecognized key, or has invalid principals or scopes.
    pub fn from_json(value: &Value) -> Result<Self, ResourceSubscriptionError> {
        let Some(obj) = value.as_object() else {
            return Err(ResourceSubscriptionError::InvalidAudience(
                "audience descriptor must be a plain object".to_owned(),
            ));
        };
        for key in obj.keys() {
            if key != "principals" && key != "scopes" {
                return Err(ResourceSubscriptionError::InvalidAudience(format!(
                    "audience descriptor contains unrecognized key \"{key}\""
                )));
            }
        }
        let principals = match obj.get("principals") {
            None => None,
            Some(raw) => {
                let Some(items) = raw.as_array() else {
                    return Err(ResourceSubscriptionError::InvalidAudience(
                        "audience.principals must be a non-empty array".to_owned(),
                    ));
                };
                if items.is_empty() {
                    return Err(ResourceSubscriptionError::InvalidAudience(
                        "audience.principals must be a non-empty array".to_owned(),
                    ));
                }
                let mut parsed = Vec::with_capacity(items.len());
                for (index, item) in items.iter().enumerate() {
                    parsed.push(parse_audience_principal(
                        item,
                        &format!("audience.principals[{index}]"),
                    )?);
                }
                Some(parsed)
            }
        };
        let scopes = match obj.get("scopes") {
            None => None,
            Some(raw) => {
                let Some(items) = raw.as_array() else {
                    return Err(ResourceSubscriptionError::InvalidAudience(
                        "audience.scopes must be a non-empty array".to_owned(),
                    ));
                };
                if items.is_empty() {
                    return Err(ResourceSubscriptionError::InvalidAudience(
                        "audience.scopes must be a non-empty array".to_owned(),
                    ));
                }
                let mut parsed = Vec::with_capacity(items.len());
                for (index, item) in items.iter().enumerate() {
                    let Some(scope) = item.as_str() else {
                        return Err(ResourceSubscriptionError::InvalidAudience(format!(
                            "audience.scopes[{index}] must be a valid OAuth scope token"
                        )));
                    };
                    if !is_scope_token(scope) {
                        return Err(ResourceSubscriptionError::InvalidAudience(format!(
                            "audience.scopes[{index}] must be a valid OAuth scope token"
                        )));
                    }
                    parsed.push(scope.to_owned());
                }
                Some(parsed)
            }
        };
        let descriptor = Self { principals, scopes };
        descriptor.validate()?;
        Ok(descriptor)
    }

    /// Validate this descriptor against RS4 fail-closed rules.
    ///
    /// # Errors
    /// Returns [`ResourceSubscriptionError::InvalidAudience`] if the descriptor is empty or any
    /// principal or scope entry is invalid.
    pub fn validate(&self) -> Result<(), ResourceSubscriptionError> {
        if self.principals.is_none() && self.scopes.is_none() {
            return Err(ResourceSubscriptionError::InvalidAudience(
                "audience descriptor must specify principals, scopes, or both".to_owned(),
            ));
        }
        if let Some(principals) = &self.principals {
            if principals.is_empty() {
                return Err(ResourceSubscriptionError::InvalidAudience(
                    "audience.principals must be a non-empty array".to_owned(),
                ));
            }
            for (index, entry) in principals.iter().enumerate() {
                if entry.issuer.is_empty() {
                    return Err(ResourceSubscriptionError::InvalidAudience(format!(
                        "audience.principals[{index}].issuer must be a non-empty string"
                    )));
                }
                if entry.subject.is_none() && entry.client_id.is_none() {
                    return Err(ResourceSubscriptionError::InvalidAudience(format!(
                        "audience.principals[{index}] must specify subject, clientId, or both"
                    )));
                }
                if entry.subject.as_deref().is_some_and(str::is_empty) {
                    return Err(ResourceSubscriptionError::InvalidAudience(format!(
                        "audience.principals[{index}].subject must be a non-empty string"
                    )));
                }
                if entry.client_id.as_deref().is_some_and(str::is_empty) {
                    return Err(ResourceSubscriptionError::InvalidAudience(format!(
                        "audience.principals[{index}].clientId must be a non-empty string"
                    )));
                }
            }
        }
        if let Some(scopes) = &self.scopes {
            if scopes.is_empty() {
                return Err(ResourceSubscriptionError::InvalidAudience(
                    "audience.scopes must be a non-empty array".to_owned(),
                ));
            }
            for (index, scope) in scopes.iter().enumerate() {
                if !is_scope_token(scope) {
                    return Err(ResourceSubscriptionError::InvalidAudience(format!(
                        "audience.scopes[{index}] must be a valid OAuth scope token"
                    )));
                }
            }
        }
        Ok(())
    }

    /// Evaluate whether `credentials` match this descriptor (`spec/resource-subscriptions.md`, RS4).
    ///
    /// Subscribers without verified credentials (`None`) never match.
    #[must_use]
    pub fn matches(&self, credentials: Option<&Credentials>) -> bool {
        if self.validate().is_err() {
            return false;
        }
        let Some(credentials) = credentials else {
            return false;
        };
        if let Some(principals) = &self.principals {
            let matched = principals.iter().any(|entry| {
                entry.issuer == credentials.issuer
                    && entry
                        .subject
                        .as_deref()
                        .is_none_or(|sub| sub == credentials.subject)
                    && entry
                        .client_id
                        .as_deref()
                        .is_none_or(|cid| cid == credentials.client_id)
            });
            if !matched {
                return false;
            }
        }
        if let Some(scopes) = &self.scopes {
            if !scopes.iter().all(|scope| credentials.has_scope(scope)) {
                return false;
            }
        }
        true
    }
}

/// In-process audience predicate closure.
pub type ResourceAudiencePredicate = Arc<dyn Fn(&ResourceSubscriptionCaller) -> bool + Send + Sync>;

/// Audience selector accepted by [`crate::server::McpServer::notify_resource_updated`] and
/// [`crate::server::McpServer::revoke_resource_subscriptions`] (RS4, RS5).
#[derive(Clone)]
pub enum ResourceAudienceSelector {
    /// Serializable issuer-bound principal and/or scope descriptor (safe across multi-process buses).
    Descriptor(ResourceUpdateAudienceDescriptor),
    /// In-process predicate closure (refused synchronously when a custom multi-process bus is set).
    Predicate(ResourceAudiencePredicate),
}

impl fmt::Debug for ResourceAudienceSelector {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Descriptor(desc) => f.debug_tuple("Descriptor").field(desc).finish(),
            Self::Predicate(_) => f.write_str("Predicate(<fn>)"),
        }
    }
}

impl ResourceAudienceSelector {
    /// Build a descriptor selector.
    #[must_use]
    pub fn descriptor(descriptor: ResourceUpdateAudienceDescriptor) -> Self {
        Self::Descriptor(descriptor)
    }

    /// Build an in-process predicate selector.
    #[must_use]
    pub fn predicate<F>(f: F) -> Self
    where
        F: Fn(&ResourceSubscriptionCaller) -> bool + Send + Sync + 'static,
    {
        Self::Predicate(Arc::new(f))
    }
}

impl From<ResourceUpdateAudienceDescriptor> for ResourceAudienceSelector {
    fn from(descriptor: ResourceUpdateAudienceDescriptor) -> Self {
        Self::Descriptor(descriptor)
    }
}

/// Options for [`crate::server::McpServer::notify_resource_updated`] (RS4).
#[derive(Debug, Clone, Default)]
pub struct ResourceUpdateOptions {
    /// Optional audience filter restricting delivery when a URI's content varies per caller.
    pub audience: Option<ResourceAudienceSelector>,
}

impl ResourceUpdateOptions {
    /// Default options with no audience filter (shared update for all authorized readers).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Restrict delivery to subscribers matching `audience`.
    #[must_use]
    pub fn with_audience(mut self, audience: impl Into<ResourceAudienceSelector>) -> Self {
        self.audience = Some(audience.into());
        self
    }
}

/// Internal event envelope carried by a multi-process [`ResourceSubscriptionBus`] (RS4).
///
/// `audience` stays strictly internal and is never serialized onto the MCP wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceSubscriptionBusEvent {
    /// The updated resource URI.
    pub uri: String,
    /// Optional serializable audience descriptor restricting delivery.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audience: Option<ResourceUpdateAudienceDescriptor>,
}

impl<'de> Deserialize<'de> for ResourceSubscriptionBusEvent {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        let Some(obj) = value.as_object() else {
            return Err(serde::de::Error::custom(
                "bus event must be a plain JSON object",
            ));
        };
        for key in obj.keys() {
            if key != "uri" && key != "audience" {
                return Err(serde::de::Error::custom(format!(
                    "bus event contains unrecognized key \"{key}\""
                )));
            }
        }
        let Some(uri) = obj.get("uri").and_then(Value::as_str) else {
            return Err(serde::de::Error::custom("bus event uri must be a string"));
        };
        let audience = match obj.get("audience") {
            None => None,
            Some(raw) => {
                // Reject explicit null (e.g. `{"uri": "...", "audience": null}`) so a corrupted
                // bus message never silently widens a targeted update into a broadcast.
                let desc = ResourceUpdateAudienceDescriptor::from_json(raw)
                    .map_err(serde::de::Error::custom)?;
                Some(desc)
            }
        };
        Ok(Self {
            uri: uri.to_owned(),
            audience,
        })
    }
}

/// Unsubscribe handle returned by [`ResourceSubscriptionBus`] subscriptions.
pub type BusUnsubscribe = Box<dyn FnOnce() + Send + Sync>;

/// Optional shared event bus for multi-process HTTP deployments (`spec/resource-subscriptions.md`,
/// RS4–RS5).
///
/// `publish` MUST deliver to this process's own `subscribe` listener as well as peer processes
/// (loopback delivery). When a custom bus is installed, closure predicates in
/// `notify_resource_updated` and `revoke_resource_subscriptions` fail closed synchronously.
/// Deployments that call `revoke_resource_subscriptions` must implement both
/// [`Self::publish_revocation`] and [`Self::subscribe_revocations`] and return `true` from
/// [`Self::supports_revocations`].
pub trait ResourceSubscriptionBus: Send + Sync {
    /// Publish a validated update event across processes (including loopback to local listeners).
    ///
    /// # Errors
    /// Returns [`ResourceSubscriptionError::BusError`] if the bus cannot accept the event.
    fn publish(&self, event: ResourceSubscriptionBusEvent)
        -> Result<(), ResourceSubscriptionError>;

    /// Register a listener invoked for every update event received from the bus.
    fn subscribe(
        &self,
        listener: Arc<dyn Fn(ResourceSubscriptionBusEvent) + Send + Sync>,
    ) -> BusUnsubscribe;

    /// Whether this bus propagates revocations via [`Self::publish_revocation`] and
    /// [`Self::subscribe_revocations`]. Default: `false`.
    fn supports_revocations(&self) -> bool {
        false
    }

    /// Publish a validated revocation selector across processes.
    ///
    /// # Errors
    /// Returns [`ResourceSubscriptionError::BusRevocationUnsupported`] by default.
    fn publish_revocation(
        &self,
        _selector: ResourceUpdateAudienceDescriptor,
    ) -> Result<(), ResourceSubscriptionError> {
        Err(ResourceSubscriptionError::BusRevocationUnsupported(
            "revoke_resource_subscriptions: custom bus must implement revocation propagation"
                .to_owned(),
        ))
    }

    /// Register a listener invoked for every revocation selector received from the bus.
    fn subscribe_revocations(
        &self,
        _listener: Arc<dyn Fn(ResourceUpdateAudienceDescriptor) + Send + Sync>,
    ) -> Option<BusUnsubscribe> {
        None
    }
}

/// Decision returned by the optional HTTP host authorizer hook (`spec/resource-subscriptions.md`,
/// RS3, RS5).
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum ResourceAuthorizerDecision {
    /// Admit the subscription or deliver the matching update.
    Allow,
    /// Refuse admission before any stream opens, or terminate an open stream without delivering.
    Refuse {
        /// Machine-readable refusal code (must be non-empty).
        code: String,
        /// Safe message for admission refusal (must be non-empty).
        message: String,
    },
}

impl ResourceAuthorizerDecision {
    /// Construct a refusal verdict.
    pub fn refuse(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::Refuse {
            code: code.into(),
            message: message.into(),
        }
    }
}

/// Async per-URI admission predicate (`canSubscribe(uri, caller)`).
pub type CanSubscribeHook =
    Arc<dyn Fn(String, ResourceSubscriptionCaller) -> BoxFuture<'static, bool> + Send + Sync>;

/// Async HTTP host authorizer hook (`authorize(credentials)`).
pub type ResourceAuthorizerHook =
    Arc<dyn Fn(Arc<Credentials>) -> BoxFuture<'static, ResourceAuthorizerDecision> + Send + Sync>;

/// Error reporting hook for fail-closed internal errors in subscription callbacks.
pub type SubscriptionErrorHook = Arc<dyn Fn(String) + Send + Sync>;

/// Opt-in configuration for MCP resource subscriptions (`spec/resource-subscriptions.md`, RS1).
#[derive(Clone)]
pub struct ResourceSubscriptionOptions {
    /// Maximum concurrent open subscription slots on this server (default: 256).
    pub max_subscriptions: usize,
    /// Maximum concurrent open HTTP subscription slots per authenticated principal (default: 16).
    pub max_subscriptions_per_principal: usize,
    /// Maximum URIs accepted in one `subscriptions/listen` request before dedup (default: 64).
    pub max_uris_per_subscription: usize,
    /// Maximum lifetime of one HTTP `subscriptions/listen` stream in ms (default: 900,000).
    pub max_stream_lifetime_ms: u64,
    /// Maximum pending notifications buffered per open stream before aborting (default: 64).
    pub max_pending_events: usize,
    pub(crate) can_subscribe: Option<CanSubscribeHook>,
    pub(crate) authorizer: Option<ResourceAuthorizerHook>,
    pub(crate) on_error: Option<SubscriptionErrorHook>,
    pub(crate) bus: Option<Arc<dyn ResourceSubscriptionBus>>,
}

impl fmt::Debug for ResourceSubscriptionOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResourceSubscriptionOptions")
            .field("max_subscriptions", &self.max_subscriptions)
            .field(
                "max_subscriptions_per_principal",
                &self.max_subscriptions_per_principal,
            )
            .field("max_uris_per_subscription", &self.max_uris_per_subscription)
            .field("max_stream_lifetime_ms", &self.max_stream_lifetime_ms)
            .field("max_pending_events", &self.max_pending_events)
            .field("has_can_subscribe", &self.can_subscribe.is_some())
            .field("has_authorizer", &self.authorizer.is_some())
            .field("has_bus", &self.bus.is_some())
            .finish()
    }
}

impl Default for ResourceSubscriptionOptions {
    fn default() -> Self {
        Self {
            max_subscriptions: DEFAULT_MAX_SUBSCRIPTIONS,
            max_subscriptions_per_principal: DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL,
            max_uris_per_subscription: DEFAULT_MAX_URIS_PER_SUBSCRIPTION,
            max_stream_lifetime_ms: DEFAULT_MAX_STREAM_LIFETIME_MS,
            max_pending_events: DEFAULT_MAX_PENDING_EVENTS,
            can_subscribe: None,
            authorizer: None,
            on_error: None,
            bus: None,
        }
    }
}

impl ResourceSubscriptionOptions {
    /// Default opt-in subscription options (RS1 defaults).
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Set `maxSubscriptions` (must be >= 1).
    #[must_use]
    pub fn with_max_subscriptions(mut self, max: usize) -> Self {
        self.max_subscriptions = max;
        self
    }

    /// Set `maxSubscriptionsPerPrincipal` (must be >= 1).
    #[must_use]
    pub fn with_max_subscriptions_per_principal(mut self, max: usize) -> Self {
        self.max_subscriptions_per_principal = max;
        self
    }

    /// Set `maxUrisPerSubscription` (must be >= 1).
    #[must_use]
    pub fn with_max_uris_per_subscription(mut self, max: usize) -> Self {
        self.max_uris_per_subscription = max;
        self
    }

    /// Set `maxStreamLifetimeMs` (must be >= 1).
    #[must_use]
    pub fn with_max_stream_lifetime_ms(mut self, ms: u64) -> Self {
        self.max_stream_lifetime_ms = ms;
        self
    }

    /// Set `maxPendingEvents` (must be >= 1).
    #[must_use]
    pub fn with_max_pending_events(mut self, max: usize) -> Self {
        self.max_pending_events = max;
        self
    }

    /// Set the optional per-URI admission predicate (`canSubscribe(uri, caller)`, RS3).
    #[must_use]
    pub fn with_can_subscribe<F, Fut>(mut self, hook: F) -> Self
    where
        F: Fn(String, ResourceSubscriptionCaller) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = bool> + Send + 'static,
    {
        self.can_subscribe = Some(Arc::new(move |uri, caller| hook(uri, caller).boxed()));
        self
    }

    /// Set the optional HTTP host authorizer hook (`authorize(credentials)`, RS3, RS5).
    ///
    /// Evaluated once at HTTP `subscriptions/listen` admission and re-checked before delivering
    /// matching updates on an open stream. Exempt on stdio (M1).
    #[must_use]
    pub fn with_authorizer<F, Fut>(mut self, hook: F) -> Self
    where
        F: Fn(Arc<Credentials>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ResourceAuthorizerDecision> + Send + 'static,
    {
        self.authorizer = Some(Arc::new(move |creds| hook(creds).boxed()));
        self
    }

    /// Set the error reporting hook invoked when a callback panics or returns an invalid verdict.
    #[must_use]
    pub fn with_on_error<F>(mut self, hook: F) -> Self
    where
        F: Fn(String) + Send + Sync + 'static,
    {
        self.on_error = Some(Arc::new(hook));
        self
    }

    /// Install a custom multi-process event bus (disables closure predicates in
    /// `notify_resource_updated` and `revoke_resource_subscriptions`, RS4–RS5).
    #[must_use]
    pub fn with_bus(mut self, bus: impl ResourceSubscriptionBus + 'static) -> Self {
        self.bus = Some(Arc::new(bus));
        self
    }

    /// Parse and validate a JSON configuration object against RS1 bounds (rejects non-positive,
    /// fractional, or non-numeric values, naming the offending field).
    ///
    /// # Errors
    /// Returns [`ResourceSubscriptionError::InvalidConfig`] naming the invalid field.
    pub fn from_json(value: &Value) -> Result<Self, ResourceSubscriptionError> {
        let Some(obj) = value.as_object() else {
            return Err(ResourceSubscriptionError::InvalidConfig {
                field: "resourceSubscriptions".to_owned(),
                message: "resourceSubscriptions must be an object with enabled: true".to_owned(),
            });
        };
        if obj.get("enabled").and_then(Value::as_bool) != Some(true) {
            return Err(ResourceSubscriptionError::InvalidConfig {
                field: "enabled".to_owned(),
                message: "resourceSubscriptions.enabled must be true when configured".to_owned(),
            });
        }
        let max_subscriptions = parse_positive_usize(
            obj.get("maxSubscriptions"),
            "maxSubscriptions",
            DEFAULT_MAX_SUBSCRIPTIONS,
        )?;
        let max_subscriptions_per_principal = parse_positive_usize(
            obj.get("maxSubscriptionsPerPrincipal"),
            "maxSubscriptionsPerPrincipal",
            DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL,
        )?;
        let max_uris_per_subscription = parse_positive_usize(
            obj.get("maxUrisPerSubscription"),
            "maxUrisPerSubscription",
            DEFAULT_MAX_URIS_PER_SUBSCRIPTION,
        )?;
        let max_stream_lifetime_ms = parse_positive_u64(
            obj.get("maxStreamLifetimeMs"),
            "maxStreamLifetimeMs",
            DEFAULT_MAX_STREAM_LIFETIME_MS,
        )?;
        let max_pending_events = parse_positive_usize(
            obj.get("maxPendingEvents"),
            "maxPendingEvents",
            DEFAULT_MAX_PENDING_EVENTS,
        )?;
        let options = Self {
            max_subscriptions,
            max_subscriptions_per_principal,
            max_uris_per_subscription,
            max_stream_lifetime_ms,
            max_pending_events,
            ..Self::default()
        };
        options.validate()?;
        Ok(options)
    }

    /// Validate all numeric bounds against RS1 (`>= 1`).
    ///
    /// # Errors
    /// Returns [`ResourceSubscriptionError::InvalidConfig`] naming the offending setting.
    pub fn validate(&self) -> Result<(), ResourceSubscriptionError> {
        if self.max_subscriptions == 0 {
            return Err(invalid_bound("maxSubscriptions"));
        }
        if self.max_subscriptions_per_principal == 0 {
            return Err(invalid_bound("maxSubscriptionsPerPrincipal"));
        }
        if self.max_uris_per_subscription == 0 {
            return Err(invalid_bound("maxUrisPerSubscription"));
        }
        if self.max_stream_lifetime_ms == 0 {
            return Err(invalid_bound("maxStreamLifetimeMs"));
        }
        if self.max_pending_events == 0 {
            return Err(invalid_bound("maxPendingEvents"));
        }
        Ok(())
    }
}

fn invalid_bound(field: &str) -> ResourceSubscriptionError {
    ResourceSubscriptionError::InvalidConfig {
        field: field.to_owned(),
        message: format!("resourceSubscriptions.{field} must be a positive integer"),
    }
}

fn parse_positive_u64(
    value: Option<&Value>,
    field: &str,
    default: u64,
) -> Result<u64, ResourceSubscriptionError> {
    let Some(value) = value else {
        return Ok(default);
    };
    let Some(n) = value.as_u64() else {
        return Err(invalid_bound(field));
    };
    if n < 1 {
        return Err(invalid_bound(field));
    }
    Ok(n)
}

fn parse_positive_usize(
    value: Option<&Value>,
    field: &str,
    default: usize,
) -> Result<usize, ResourceSubscriptionError> {
    let n = parse_positive_u64(value, field, default as u64)?;
    usize::try_from(n).map_err(|_| invalid_bound(field))
}

/// True when `uri` uses the `skill://` scheme (ASCII case-insensitive per RFC 3986 §3.1).
#[must_use]
pub fn is_skill_scheme_uri(uri: &str) -> bool {
    scheme_of(uri).is_some_and(|scheme| scheme.eq_ignore_ascii_case("skill"))
}

/// Validate a URI for `notify_resource_updated` (RS4): R2 absolute-URI syntax plus ASCII
/// case-insensitive `skill://` refusal.
///
/// # Errors
/// Returns [`ResourceSubscriptionError::InvalidUri`] or
/// [`ResourceSubscriptionError::SkillUriForbidden`].
pub fn validate_notification_uri(uri: &str) -> Result<(), ResourceSubscriptionError> {
    let Some(scheme) = scheme_of(uri) else {
        return Err(ResourceSubscriptionError::InvalidUri(format!(
            "notify_resource_updated: {uri:?} is not a valid absolute resource URI"
        )));
    };
    if scheme.eq_ignore_ascii_case("skill") {
        return Err(ResourceSubscriptionError::SkillUriForbidden(format!(
            "notify_resource_updated: skill:// URI {uri:?} is not subscribable"
        )));
    }
    Ok(())
}

/// Outcome of computing an HTTP stream's effective maximum lifetime (RS5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamLifetime {
    /// Whether the stream may be admitted at `now_ms`.
    pub admit: bool,
    /// Effective maximum stream lifetime in milliseconds (`0` when `admit == false`).
    pub effective_lifetime_ms: u64,
}

/// Compute effective HTTP stream lifetime in milliseconds from `now_ms` (epoch ms),
/// `max_stream_lifetime_ms` (ms), and `expires_at_sec` (epoch seconds, M4)
/// (`spec/resource-subscriptions.md`, RS5).
#[must_use]
pub fn effective_stream_lifetime_ms(
    now_ms: i64,
    max_stream_lifetime_ms: u64,
    expires_at_sec: Option<i64>,
) -> StreamLifetime {
    let Some(expires_at_sec) = expires_at_sec else {
        return StreamLifetime {
            admit: true,
            effective_lifetime_ms: max_stream_lifetime_ms,
        };
    };
    let expires_at_ms = i128::from(expires_at_sec) * 1000;
    let remaining = expires_at_ms - i128::from(now_ms);
    if remaining <= 0 {
        return StreamLifetime {
            admit: false,
            effective_lifetime_ms: 0,
        };
    }
    let remaining_u64 = u64::try_from(remaining).unwrap_or(u64::MAX);
    StreamLifetime {
        admit: true,
        effective_lifetime_ms: max_stream_lifetime_ms.min(remaining_u64),
    }
}

/// Per-principal quota key on protected/credentialed HTTP: exact `(issuer, subject, client_id)`
/// tuple (`spec/resource-subscriptions.md`, RS5). Returns `None` when credentials are unbindable
/// (M8: any of the three is empty).
#[must_use]
pub fn principal_quota_key(credentials: &Credentials) -> Option<(String, String, String)> {
    if credentials.issuer.is_empty()
        || credentials.subject.is_empty()
        || credentials.client_id.is_empty()
    {
        return None;
    }
    Some((
        credentials.issuer.clone(),
        credentials.subject.clone(),
        credentials.client_id.clone(),
    ))
}
