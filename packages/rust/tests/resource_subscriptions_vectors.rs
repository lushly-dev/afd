//! Specification-authored vectors (`spec/vectors/resource-subscriptions.json`, RS1–RS6) and live
//! transport/security tests for the `resource-subscriptions` `1.0` profile under both `server` and
//! `server-auth`.
#![cfg(feature = "server")]

mod common;
mod spec_vectors;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use afd::context_fields::ContextField;
use afd::server::{
    effective_stream_lifetime_ms, validate_notification_uri, BusUnsubscribe, HttpOptions,
    McpServer, ResourceAudienceSelector, ResourceCaller, ResourceEntry, ResourceProvider,
    ResourceSubscriptionBus, ResourceSubscriptionBusEvent, ResourceSubscriptionError,
    ResourceSubscriptionOptions, ResourceUpdateAudienceDescriptor, ResourceUpdateOptions, Skill,
    SkillCatalog, DEFAULT_MAX_PENDING_EVENTS, DEFAULT_MAX_STREAM_LIFETIME_MS,
    DEFAULT_MAX_SUBSCRIPTIONS, DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL,
    DEFAULT_MAX_URIS_PER_SUBSCRIPTION, SUBSCRIPTION_ID_META_KEY,
};
use afd::{fixed_clock, CommandRegistry, Credentials, CONTRACT_META_KEY};
use async_trait::async_trait;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};
use tower::ServiceExt;

fn vectors() -> Value {
    spec_vectors::load("resource-subscriptions.json")
}

fn empty_registry() -> Arc<CommandRegistry> {
    Arc::new(CommandRegistry::new())
}

fn scope_context_field(required: bool) -> ContextField {
    let field = &vectors()["shared"]["contextField"];
    ContextField::new(
        field["name"].as_str().unwrap(),
        field["meta"].as_str().unwrap(),
        field["schema"].clone(),
    )
    .with_required(required)
}

fn demo_skill_catalog() -> SkillCatalog {
    SkillCatalog::new(vec![Skill::new("demo").with_file(
        "SKILL.md",
        b"---\nname: demo\ndescription: Demo skill\n---\nHello\n".to_vec(),
    )])
    .unwrap()
}

struct ListedProvider {
    uris: Vec<String>,
    panic_on_list_for: bool,
}

impl ListedProvider {
    fn new(uris: impl IntoIterator<Item = impl Into<String>>) -> Self {
        Self {
            uris: uris.into_iter().map(Into::into).collect(),
            panic_on_list_for: false,
        }
    }
}

#[async_trait]
impl ResourceProvider for ListedProvider {
    fn list(&self) -> Vec<ResourceEntry> {
        self.uris
            .iter()
            .enumerate()
            .map(|(i, uri)| ResourceEntry::new(uri, format!("res-{i}")).with_text("ok"))
            .collect()
    }

    fn list_for(&self, _caller: &ResourceCaller) -> Vec<ResourceEntry> {
        if self.panic_on_list_for {
            panic!("provider list_for outage");
        }
        self.list()
    }
}

/// Interactive stdio client backed by `McpServer::serve_io` over an in-memory duplex pair.
struct LiveStdio {
    writer: DuplexStream,
    reader: BufReader<DuplexStream>,
    next_id: i64,
    handle: tokio::task::JoinHandle<Result<(), afd::server::ServerError>>,
}

impl LiveStdio {
    fn connect_modern(server: McpServer) -> Self {
        let (client_writer, server_reader) = tokio::io::duplex(1 << 20);
        let (server_writer, client_reader) = tokio::io::duplex(1 << 20);
        let handle =
            tokio::spawn(async move { server.serve_io(server_reader, server_writer).await });
        Self {
            writer: client_writer,
            reader: BufReader::new(client_reader),
            next_id: 0,
            handle,
        }
    }

    async fn connect_legacy(server: McpServer) -> Self {
        let mut client = Self::connect_modern(server);
        let init = client
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "legacy-test", "version": "0" },
                }),
            )
            .await;
        assert!(init["result"].is_object(), "{init}");
        client
            .send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
            .await;
        client
    }

    async fn send(&mut self, message: Value) {
        self.writer
            .write_all(format!("{message}\n").as_bytes())
            .await
            .unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn read_next(&mut self) -> Option<Value> {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(3), self.reader.read_line(&mut line))
            .await
            .expect("timed out reading stdio line")
            .unwrap();
        if n == 0 {
            return None;
        }
        Some(serde_json::from_str(&line).unwrap())
    }

    async fn try_read_next_within(&mut self, timeout: Duration) -> Option<Value> {
        let mut line = String::new();
        match tokio::time::timeout(timeout, self.reader.read_line(&mut line)).await {
            Ok(Ok(n)) if n > 0 => Some(serde_json::from_str(&line).unwrap()),
            _ => None,
        }
    }

    async fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await;
        loop {
            let msg = self.read_next().await.expect("server closed stdio");
            if msg["id"] == id {
                return msg;
            }
        }
    }

    async fn request_with_id(&mut self, id: Value, method: &str, params: Value) {
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await;
    }

    async fn close(self) {
        drop(self.writer);
        drop(self.reader);
        let joined = tokio::time::timeout(Duration::from_secs(3), self.handle)
            .await
            .expect("serve_io did not exit within timeout")
            .expect("serve_io task panicked");
        joined.expect("serve_io returned transport error on clean close");
    }
}

/// Read one SSE `data:` JSON frame from a live HTTP response body.
async fn next_sse_json<B>(body: &mut B) -> Option<Value>
where
    B: http_body::Body<Data = Bytes> + Unpin,
    B::Error: std::fmt::Debug,
{
    let mut buf = String::new();
    loop {
        if let Some(idx) = buf.find("\n\n") {
            let frame = buf[..idx].to_owned();
            buf.drain(..idx + 2);
            for line in frame.lines() {
                if let Some(data) = line.strip_prefix("data: ") {
                    return Some(serde_json::from_str(data).unwrap());
                }
            }
            continue;
        }
        let next = tokio::time::timeout(Duration::from_secs(3), body.frame())
            .await
            .expect("timed out waiting for SSE frame");
        match next {
            Some(Ok(frame)) => {
                if let Ok(data) = frame.into_data() {
                    buf.push_str(&String::from_utf8_lossy(&data));
                }
            }
            Some(Err(err)) => panic!("SSE body error: {err:?}"),
            None => return None,
        }
    }
}

fn listen_http_request(id: Value, mut params: Value) -> http::Request<Full<Bytes>> {
    if let Some(obj) = params.as_object_mut() {
        let meta = obj
            .entry("_meta")
            .or_insert_with(|| Value::Object(serde_json::Map::new()));
        if let Some(meta_obj) = meta.as_object_mut() {
            meta_obj
                .entry("io.modelcontextprotocol/protocolVersion")
                .or_insert_with(|| json!("2026-07-28"));
            meta_obj
                .entry("io.modelcontextprotocol/clientCapabilities")
                .or_insert_with(|| json!({}));
        }
    }
    let body = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "subscriptions/listen",
        "params": params,
    });
    http::Request::post("/mcp")
        .header("host", "localhost")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "subscriptions/listen")
        .body(Full::new(Bytes::from(body.to_string())))
        .unwrap()
}

fn build_can_subscribe_rule(rule: &str) -> ResourceSubscriptionOptions {
    let rule = rule.to_owned();
    ResourceSubscriptionOptions::new().with_can_subscribe(move |uri, caller| {
        let rule = rule.clone();
        async move {
            if let Some(prefix) = rule.strip_prefix("prefix:") {
                return uri.starts_with(prefix);
            }
            if rule == "matches-scope-projectId" {
                let project_id = caller
                    .context_fields
                    .get("scope")
                    .and_then(|s| s.get("projectId"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty());
                return project_id.is_some_and(|pid| uri.starts_with(&format!("doc://{pid}/")));
            }
            panic!("unknown canSubscribeRule: {rule}");
        }
    })
}

async fn wait_for_slots(server: &McpServer, expected: usize) {
    for _ in 0..100 {
        if server.active_resource_subscription_slots() == expected {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(server.active_resource_subscription_slots(), expected);
}

// ─── Vector section 1: defaults ──────────────────────────────────────────────────────────────

#[test]
fn vector_defaults_match_constants() {
    let defaults = &vectors()["defaults"];
    assert_eq!(
        DEFAULT_MAX_SUBSCRIPTIONS as u64,
        defaults["maxSubscriptions"].as_u64().unwrap()
    );
    assert_eq!(
        DEFAULT_MAX_SUBSCRIPTIONS_PER_PRINCIPAL as u64,
        defaults["maxSubscriptionsPerPrincipal"].as_u64().unwrap()
    );
    assert_eq!(
        DEFAULT_MAX_URIS_PER_SUBSCRIPTION as u64,
        defaults["maxUrisPerSubscription"].as_u64().unwrap()
    );
    assert_eq!(
        DEFAULT_MAX_STREAM_LIFETIME_MS,
        defaults["maxStreamLifetimeMs"].as_u64().unwrap()
    );
    assert_eq!(
        DEFAULT_MAX_PENDING_EVENTS as u64,
        defaults["maxPendingEvents"].as_u64().unwrap()
    );
}

// ─── Vector section 2: capabilityAdvertisement ───────────────────────────────────────────────

#[tokio::test]
async fn vector_capability_advertisement() {
    for case in vectors()["capabilityAdvertisement"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let setup = &case["setup"];
        let expect = &case["expect"];
        let era = setup["era"].as_str().unwrap();
        let transport = setup["transport"].as_str().unwrap();
        if transport == "sse" {
            // Rust `McpServer` does not serve deprecated 2024-11-05 `/sse`.
            continue;
        }

        let mut server = McpServer::new(empty_registry(), "cap-test", "1.0.0");
        if setup["hasResourceProvider"].as_bool().unwrap() {
            server = server.with_resources(ListedProvider::new(["doc://proj-a/1"]));
        }
        if setup["hasSkillCatalog"].as_bool().unwrap() {
            server = server.with_skills(demo_skill_catalog());
        }
        if setup["subscriptionsEnabled"].as_bool().unwrap() {
            server = server
                .with_resource_subscriptions(ResourceSubscriptionOptions::new())
                .unwrap();
        }

        let response = match (era, transport) {
            ("2026-07-28", "http") => {
                common::modern_post(&server, "server/discover", json!({}), &[]).await
            }
            ("2025-11-25", "http") => {
                let body = json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-11-25",
                        "capabilities": {},
                        "clientInfo": { "name": "test", "version": "0" },
                    },
                });
                common::http_post(&server, body, &[]).await.1
            }
            ("2026-07-28", "stdio") => {
                let mut client = LiveStdio::connect_modern(server);
                let resp = client
                    .request(
                        "server/discover",
                        json!({ "_meta": serde_json::from_str::<Value>(common::META).unwrap() }),
                    )
                    .await;
                client.close().await;
                resp
            }
            ("2025-11-25", "stdio") => {
                let mut client = LiveStdio::connect_modern(server);
                let resp = client
                    .request(
                        "initialize",
                        json!({
                            "protocolVersion": "2025-11-25",
                            "capabilities": {},
                            "clientInfo": { "name": "test", "version": "0" },
                        }),
                    )
                    .await;
                client.close().await;
                resp
            }
            other => panic!("unexpected era/transport: {other:?}"),
        };

        let result = &response["result"];
        let resources_cap = result["capabilities"].get("resources");
        if let Some(declared) = expect["resourcesCapabilityDeclared"].as_bool() {
            assert_eq!(
                resources_cap.is_some(),
                declared,
                "case {id}: resourcesCapabilityDeclared mismatch: {response}"
            );
        }
        let subscribe = resources_cap
            .and_then(|r| r.get("subscribe"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        assert_eq!(
            subscribe,
            expect["subscribe"].as_bool().unwrap(),
            "case {id}: subscribe mismatch: {response}"
        );
        let list_changed = resources_cap
            .and_then(|r| r.get("listChanged"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        assert_eq!(
            list_changed,
            expect["listChanged"].as_bool().unwrap(),
            "case {id}: listChanged mismatch: {response}"
        );

        let profiles = &result["_meta"][CONTRACT_META_KEY]["profiles"];
        let advertises = profiles.get("resource-subscriptions").is_some();
        assert_eq!(
            advertises,
            expect["advertisesProfile"].as_bool().unwrap(),
            "case {id}: advertisesProfile mismatch: {response}"
        );
        if expect["advertisesProfile"].as_bool().unwrap() {
            assert_eq!(
                profiles["resource-subscriptions"]["version"].as_str(),
                expect["profileVersion"].as_str(),
                "case {id}: profileVersion mismatch"
            );
        }
    }
}

// ─── Opt-out capability & wire behavior under `server` ───────────────────────────────────────

#[tokio::test]
async fn opt_out_server_rejects_subscriptions_and_keeps_fail_fast_notify() {
    let provider_server = McpServer::new(empty_registry(), "opt-out", "1.0.0")
        .with_resources(ListedProvider::new(["doc://proj-a/1"]));
    assert!(!provider_server.has_resource_subscriptions());

    // Modern HTTP `subscriptions/listen` returns -32601.
    let service = provider_server.streamable_http_service(HttpOptions::default());
    let req = listen_http_request(
        json!(1),
        json!({ "notifications": { "resourceSubscriptions": ["doc://proj-a/1"] } }),
    );
    let resp = service.oneshot(req).await.unwrap();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["error"]["code"], json!(-32601), "{body}");

    // Modern stdio `subscriptions/listen` returns -32601.
    let mut stdio = LiveStdio::connect_modern(provider_server.clone());
    let resp = stdio
        .request(
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://proj-a/1"] },
                "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
            }),
        )
        .await;
    assert_eq!(resp["error"]["code"], json!(-32601), "{resp}");
    stdio.close().await;

    // Non-opted-in `notify_resource_updated` still fails fast on invalid / skill:// URIs and
    // is a safe no-op on valid URIs (RS4).
    assert!(matches!(
        provider_server
            .notify_resource_updated("skill://demo/SKILL.md", ResourceUpdateOptions::new()),
        Err(ResourceSubscriptionError::SkillUriForbidden(_))
    ));
    assert!(matches!(
        provider_server.notify_resource_updated("not a uri", ResourceUpdateOptions::new()),
        Err(ResourceSubscriptionError::InvalidUri(_))
    ));
    assert!(provider_server
        .notify_resource_updated("doc://proj-a/1", ResourceUpdateOptions::new())
        .is_ok());

    // Enabling subscriptions without a ResourceProvider (empty or skills-only) fails construction
    // naming `resourceSubscriptions` (RS1).
    let empty_err = McpServer::new(empty_registry(), "empty", "1.0.0")
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .err()
        .expect("empty server must reject subscriptions");
    assert!(
        empty_err.to_string().contains("resourceSubscriptions"),
        "{empty_err}"
    );
    let skills_err = McpServer::new(empty_registry(), "skills-only", "1.0.0")
        .with_skills(demo_skill_catalog())
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .err()
        .expect("skills-only server must reject subscriptions");
    assert!(
        skills_err.to_string().contains("resourceSubscriptions"),
        "{skills_err}"
    );
}

// ─── Vector section 3: configValidation ──────────────────────────────────────────────────────

#[test]
fn vector_config_validation() {
    for case in vectors()["configValidation"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let config = &case["config"];
        let accepted = case["expect"]["accepted"].as_bool().unwrap();
        let parsed = ResourceSubscriptionOptions::from_json(config);
        if accepted {
            let opts = parsed.unwrap_or_else(|e| panic!("case {id}: expected accepted, got {e}"));
            let server = McpServer::new(empty_registry(), "cfg", "1.0.0")
                .with_resources(ListedProvider::new(["doc://a/1"]))
                .with_resource_subscriptions(opts);
            assert!(server.is_ok(), "case {id}: server construction failed");
        } else {
            let err = parsed.expect_err(&format!("case {id}: expected rejection"));
            let expected_field = case["expect"]["field"].as_str().unwrap();
            assert!(
                err.to_string().contains(expected_field),
                "case {id}: error {err:?} should name {expected_field}"
            );
        }
    }

    // Builder-level zero bounds also fail construction naming the setting.
    for (field, opts) in [
        (
            "maxSubscriptions",
            ResourceSubscriptionOptions::new().with_max_subscriptions(0),
        ),
        (
            "maxSubscriptionsPerPrincipal",
            ResourceSubscriptionOptions::new().with_max_subscriptions_per_principal(0),
        ),
        (
            "maxUrisPerSubscription",
            ResourceSubscriptionOptions::new().with_max_uris_per_subscription(0),
        ),
        (
            "maxStreamLifetimeMs",
            ResourceSubscriptionOptions::new().with_max_stream_lifetime_ms(0),
        ),
        (
            "maxPendingEvents",
            ResourceSubscriptionOptions::new().with_max_pending_events(0),
        ),
    ] {
        let err = McpServer::new(empty_registry(), "cfg", "1.0.0")
            .with_resources(ListedProvider::new(["doc://a/1"]))
            .with_resource_subscriptions(opts)
            .err()
            .expect("zero bound must fail");
        assert!(err.to_string().contains(field), "{field}: {err}");
    }
}

// ─── Vector section 4: notifyUriValidation ───────────────────────────────────────────────────

#[test]
fn vector_notify_uri_validation() {
    let server = McpServer::new(empty_registry(), "uri-check", "1.0.0")
        .with_resources(ListedProvider::new(["doc://a/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    for case in vectors()["notifyUriValidation"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let uri = case["uri"].as_str().unwrap();
        let accepted = case["expect"]["accepted"].as_bool().unwrap();
        let check = validate_notification_uri(uri);
        let notify = server.notify_resource_updated(uri, ResourceUpdateOptions::new());
        if accepted {
            assert!(check.is_ok(), "case {id}: {check:?}");
            assert!(notify.is_ok(), "case {id}: {notify:?}");
        } else {
            let reason = case["expect"]["reason"].as_str().unwrap();
            match reason {
                "invalid-uri" => {
                    assert!(
                        matches!(check, Err(ResourceSubscriptionError::InvalidUri(_))),
                        "case {id}: {check:?}"
                    );
                    assert!(
                        matches!(notify, Err(ResourceSubscriptionError::InvalidUri(_))),
                        "case {id}: {notify:?}"
                    );
                }
                "skill-uri-forbidden" => {
                    assert!(
                        matches!(check, Err(ResourceSubscriptionError::SkillUriForbidden(_))),
                        "case {id}: {check:?}"
                    );
                    assert!(
                        matches!(notify, Err(ResourceSubscriptionError::SkillUriForbidden(_))),
                        "case {id}: {notify:?}"
                    );
                }
                other => panic!("unknown reason: {other}"),
            }
        }
    }
}

// ─── Vector section 5: listenRequests (HTTP + stdio) ─────────────────────────────────────────

#[tokio::test]
async fn vector_listen_requests_http_and_stdio() {
    let data = vectors();
    let setup = &data["listenRequests"]["setup"];
    let defaults = &setup["caseDefaults"];
    let max_subs = setup["maxSubscriptions"].as_u64().unwrap() as usize;
    let max_per_principal = setup["maxSubscriptionsPerPrincipal"].as_u64().unwrap() as usize;
    let max_uris = setup["maxUrisPerSubscription"].as_u64().unwrap() as usize;
    let listed_uris: Vec<String> = setup["listedUris"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();

    for case in data["listenRequests"]["cases"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let transport_spec = case["transport"].as_str().unwrap();
        let auth_configured = case
            .get("authConfigured")
            .and_then(Value::as_bool)
            .unwrap_or(defaults["authConfigured"].as_bool().unwrap());
        let has_credentials = case
            .get("hasCredentials")
            .and_then(Value::as_bool)
            .unwrap_or(defaults["hasCredentials"].as_bool().unwrap());
        let has_can_subscribe = case
            .get("hasCanSubscribe")
            .and_then(Value::as_bool)
            .unwrap_or(defaults["hasCanSubscribe"].as_bool().unwrap());
        let context_field_required = case
            .get("contextFieldRequired")
            .and_then(Value::as_bool)
            .unwrap_or(defaults["contextFieldRequired"].as_bool().unwrap());
        let pre_open = case
            .get("preExistingOpenSubscriptions")
            .and_then(Value::as_u64)
            .unwrap_or(defaults["preExistingOpenSubscriptions"].as_u64().unwrap())
            as usize;
        let pre_principal = case
            .get("preExistingPrincipalSubscriptions")
            .and_then(Value::as_u64)
            .unwrap_or(
                defaults["preExistingPrincipalSubscriptions"]
                    .as_u64()
                    .unwrap(),
            ) as usize;

        #[cfg(not(feature = "server-auth"))]
        if auth_configured && transport_spec == "http" {
            // Covered when `--features server-auth` runs.
            continue;
        }

        let lanes: &[&str] = match transport_spec {
            "any" => &["http", "stdio"],
            "http" => &["http"],
            "stdio" => &["stdio"],
            other => panic!("unexpected transport: {other}"),
        };

        for &lane in lanes {
            let registry = empty_registry();
            registry
                .set_context_fields([scope_context_field(context_field_required)])
                .unwrap();

            let mut opts = if has_can_subscribe {
                build_can_subscribe_rule(case["canSubscribeRule"].as_str().unwrap())
            } else {
                ResourceSubscriptionOptions::new()
            };
            opts = opts
                .with_max_subscriptions(max_subs)
                .with_max_subscriptions_per_principal(max_per_principal)
                .with_max_uris_per_subscription(max_uris);

            let mut server = McpServer::new(registry, "listen-vectors", "1.0.0")
                .with_resources(ListedProvider::new(listed_uris.clone()))
                .with_resource_subscriptions(opts)
                .unwrap();

            #[cfg(feature = "server-auth")]
            let mut bearer_token: Option<String> = None;

            #[cfg(feature = "server-auth")]
            if auth_configured {
                server = server
                    .with_clock(fixed_clock(common::auth::NOW * 1000))
                    .with_authorization(common::auth::authorization());
                bearer_token = Some(common::auth::valid_token(
                    common::auth::ec256(),
                    "ES256",
                    "ec256",
                ));
            }

            if !auth_configured && has_credentials && lane == "http" {
                let creds = Credentials::new(
                    "https://idp-a.example",
                    "user-1",
                    "client-1",
                    "https://resource.example/mcp",
                    1_700_000_000,
                    2_000_000_000,
                );
                server = server
                    .with_clock(fixed_clock(1_700_000_000_000))
                    .with_context_hook(move |_req, mut ctx| {
                        let creds = creds.clone();
                        async move {
                            ctx.credentials = Some(Arc::new(creds));
                            Ok(ctx)
                        }
                    });
            }

            let expect = &case["expect"];
            let expect_accepted = expect["accepted"].as_bool().unwrap();
            let params = case["params"].clone();

            if lane == "http" {
                // Keep pre-existing streams alive in a vector so slots stay held.
                let mut held_bodies = Vec::new();
                let mut held_stdio = Vec::new();
                #[cfg(feature = "server-auth")]
                let mut held_auth_bodies = Vec::new();

                if pre_principal > 0 {
                    for i in 0..pre_principal {
                        #[cfg(feature = "server-auth")]
                        if auth_configured {
                            let svc = server
                                .authorized_http_service(HttpOptions::default())
                                .unwrap();
                            let mut req = listen_http_request(
                                json!(100 + i),
                                json!({ "notifications": { "resourceSubscriptions": ["doc://proj-a/1"] } }),
                            );
                            req.headers_mut().insert(
                                "authorization",
                                format!("Bearer {}", bearer_token.as_ref().unwrap())
                                    .parse()
                                    .unwrap(),
                            );
                            let resp = svc.oneshot(req).await.unwrap();
                            assert_eq!(resp.status(), 200);
                            let mut body = resp.into_body();
                            let ack = next_sse_json(&mut body).await.unwrap();
                            assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");
                            held_auth_bodies.push(body);
                            continue;
                        }
                        let svc = server.streamable_http_service(HttpOptions::default());
                        let req = listen_http_request(
                            json!(100 + i),
                            json!({ "notifications": { "resourceSubscriptions": ["doc://proj-a/1"] } }),
                        );
                        let resp = svc.oneshot(req).await.unwrap();
                        let mut body = resp.into_body();
                        let ack = next_sse_json(&mut body).await.unwrap();
                        assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");
                        held_bodies.push(body);
                    }
                }
                for i in pre_principal..pre_open {
                    let mut s = LiveStdio::connect_modern(server.clone());
                    let mut p = json!({
                        "notifications": { "resourceSubscriptions": ["doc://proj-a/1"] },
                        "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
                    });
                    if context_field_required {
                        p["_meta"]["dev.loam/scope"] = json!({ "projectId": "proj-a" });
                    }
                    s.request_with_id(json!(200 + i), "subscriptions/listen", p)
                        .await;
                    let ack = s.read_next().await.unwrap();
                    assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");
                    held_stdio.push(s);
                }

                let slots_before = server.active_resource_subscription_slots();
                assert_eq!(slots_before, pre_open, "case {id} ({lane}): pre-open slots");

                let req = listen_http_request(json!(1), params);

                #[cfg(feature = "server-auth")]
                if auth_configured {
                    let mut req = req;
                    req.headers_mut().insert(
                        "authorization",
                        format!("Bearer {}", bearer_token.as_ref().unwrap())
                            .parse()
                            .unwrap(),
                    );
                    let svc = server
                        .authorized_http_service(HttpOptions::default())
                        .unwrap();
                    let resp = svc.oneshot(req).await.unwrap();
                    let ct = resp
                        .headers()
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_owned();
                    if expect_accepted {
                        assert!(ct.starts_with("text/event-stream"), "case {id}: ct={ct}");
                        let mut body = resp.into_body();
                        let ack = next_sse_json(&mut body).await.unwrap();
                        assert_eq!(
                            ack["method"], "notifications/subscriptions/acknowledged",
                            "case {id}: {ack}"
                        );
                        assert_eq!(
                            ack["params"]["notifications"]["resourceSubscriptions"],
                            expect["acknowledgedUris"],
                            "case {id}: {ack}"
                        );
                        assert_eq!(ack["params"]["_meta"][SUBSCRIPTION_ID_META_KEY], json!(1));
                        drop(body);
                        wait_for_slots(&server, pre_open).await;
                    } else {
                        assert!(ct.starts_with("application/json"), "case {id}: ct={ct}");
                        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
                        let body: Value = serde_json::from_slice(&bytes).unwrap();
                        assert_eq!(
                            body["error"]["code"], expect["errorCode"],
                            "case {id}: {body}"
                        );
                        assert_eq!(server.active_resource_subscription_slots(), pre_open);
                    }
                    drop(held_auth_bodies);
                    drop(held_bodies);
                    for s in held_stdio {
                        s.close().await;
                    }
                    wait_for_slots(&server, 0).await;
                    continue;
                }

                let svc = server.streamable_http_service(HttpOptions::default());
                let resp = svc.oneshot(req).await.unwrap();
                let ct = resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                if expect_accepted {
                    assert!(ct.starts_with("text/event-stream"), "case {id}: ct={ct}");
                    let mut body = resp.into_body();
                    let ack = next_sse_json(&mut body).await.unwrap();
                    assert_eq!(
                        ack["method"], "notifications/subscriptions/acknowledged",
                        "case {id}: {ack}"
                    );
                    assert_eq!(
                        ack["params"]["notifications"]["resourceSubscriptions"],
                        expect["acknowledgedUris"],
                        "case {id}: {ack}"
                    );
                    assert_eq!(ack["params"]["_meta"][SUBSCRIPTION_ID_META_KEY], json!(1));
                    drop(body);
                    wait_for_slots(&server, pre_open).await;
                } else {
                    assert!(ct.starts_with("application/json"), "case {id}: ct={ct}");
                    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
                    let body: Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(
                        body["error"]["code"], expect["errorCode"],
                        "case {id}: {body}"
                    );
                    assert_eq!(server.active_resource_subscription_slots(), pre_open);
                }
                drop(held_bodies);
                for s in held_stdio {
                    s.close().await;
                }
                wait_for_slots(&server, 0).await;
            } else {
                // Modern stdio lane.
                let mut held_stdio = Vec::new();
                for i in 0..pre_open {
                    let mut s = LiveStdio::connect_modern(server.clone());
                    let mut p = json!({
                        "notifications": { "resourceSubscriptions": ["doc://proj-a/1"] },
                        "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
                    });
                    if context_field_required {
                        p["_meta"]["dev.loam/scope"] = json!({ "projectId": "proj-a" });
                    }
                    s.request_with_id(json!(200 + i), "subscriptions/listen", p)
                        .await;
                    let ack = s.read_next().await.unwrap();
                    assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");
                    held_stdio.push(s);
                }

                let mut client = LiveStdio::connect_modern(server.clone());
                let mut p = params;
                if let Some(obj) = p.as_object_mut() {
                    let meta = obj
                        .entry("_meta")
                        .or_insert_with(|| Value::Object(serde_json::Map::new()));
                    if let Some(meta_obj) = meta.as_object_mut() {
                        meta_obj
                            .entry("io.modelcontextprotocol/protocolVersion")
                            .or_insert_with(|| json!("2026-07-28"));
                        meta_obj
                            .entry("io.modelcontextprotocol/clientCapabilities")
                            .or_insert_with(|| json!({}));
                    }
                }
                client
                    .request_with_id(json!(1), "subscriptions/listen", p)
                    .await;
                let msg = client.read_next().await.unwrap();
                if expect_accepted {
                    assert_eq!(
                        msg["method"], "notifications/subscriptions/acknowledged",
                        "case {id} (stdio): {msg}"
                    );
                    assert_eq!(
                        msg["params"]["notifications"]["resourceSubscriptions"],
                        expect["acknowledgedUris"],
                        "case {id} (stdio): {msg}"
                    );
                    assert_eq!(msg["params"]["_meta"][SUBSCRIPTION_ID_META_KEY], json!(1));
                    assert_eq!(server.active_resource_subscription_slots(), pre_open + 1);
                } else {
                    assert_eq!(
                        msg["error"]["code"], expect["errorCode"],
                        "case {id} (stdio): {msg}"
                    );
                    assert_eq!(server.active_resource_subscription_slots(), pre_open);
                }
                client.close().await;
                for s in held_stdio {
                    s.close().await;
                }
                wait_for_slots(&server, 0).await;
            }
        }
    }
}

// ─── Vector section 6: legacyStdioSubscribe ──────────────────────────────────────────────────

#[tokio::test]
async fn vector_legacy_stdio_subscribe() {
    for case in vectors()["legacyStdioSubscribe"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let method = case["method"].as_str().unwrap();
        let transport = case["transport"].as_str().unwrap();
        let enabled = case["subscriptionsEnabled"].as_bool().unwrap();
        let has_can_subscribe = case
            .get("hasCanSubscribe")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let registry = empty_registry();
        registry
            .set_context_fields([scope_context_field(false)])
            .unwrap();
        let mut server = McpServer::new(registry, "legacy-vectors", "1.0.0")
            .with_resources(ListedProvider::new(["doc://proj-a/1", "doc://proj-b/1"]));
        if enabled {
            let opts = if has_can_subscribe {
                build_can_subscribe_rule(case["canSubscribeRule"].as_str().unwrap())
            } else {
                ResourceSubscriptionOptions::new()
            };
            server = server.with_resource_subscriptions(opts).unwrap();
        }

        let response = if transport == "stdio" {
            let mut client = LiveStdio::connect_legacy(server).await;
            let resp = client.request(method, case["params"].clone()).await;
            client.close().await;
            resp
        } else {
            let body = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": method,
                "params": case["params"],
            });
            common::http_post(&server, body, &[("mcp-protocol-version", "2025-11-25")])
                .await
                .1
        };

        let expect = &case["expect"];
        if expect["accepted"].as_bool().unwrap() {
            assert_eq!(
                response["result"], expect["result"],
                "case {id}: {response}"
            );
        } else {
            assert_eq!(
                response["error"]["code"], expect["errorCode"],
                "case {id}: {response}"
            );
            if let Some(expected_uri) = expect.get("errorDataUri") {
                assert_eq!(
                    response["error"]["data"]["uri"], *expected_uri,
                    "case {id}: {response}"
                );
            }
        }
    }
}

// ─── Vector section 7: audienceDescriptors ───────────────────────────────────────────────────

#[test]
fn vector_audience_descriptors_validation_and_matching() {
    let section = &vectors()["audienceDescriptors"];
    for case in section["validation"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let accepted = case["expect"]["accepted"].as_bool().unwrap();
        let parsed = ResourceUpdateAudienceDescriptor::from_json(&case["descriptor"]);
        assert_eq!(
            parsed.is_ok(),
            accepted,
            "validation case {id}: got {parsed:?}"
        );
    }

    for case in section["matching"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let desc = ResourceUpdateAudienceDescriptor::from_json(&case["descriptor"]).unwrap();
        let creds = if case["credentials"].is_null() {
            None
        } else {
            let c = &case["credentials"];
            let scopes: Vec<String> = c["scopes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s.as_str().unwrap().to_owned())
                .collect();
            Some(
                Credentials::new(
                    c["issuer"].as_str().unwrap(),
                    c["subject"].as_str().unwrap(),
                    c["clientId"].as_str().unwrap(),
                    "https://resource.example/mcp",
                    1_700_000_000,
                    1_700_003_600,
                )
                .with_scopes(scopes),
            )
        };
        assert_eq!(
            desc.matches(creds.as_ref()),
            case["expect"]["deliver"].as_bool().unwrap(),
            "matching case {id}"
        );
    }
}

// ─── Vector section 8: streamExpiry ──────────────────────────────────────────────────────────

#[test]
fn vector_stream_expiry() {
    for case in vectors()["streamExpiry"].as_array().unwrap() {
        let id = case["id"].as_str().unwrap();
        let now_ms = case["nowMs"].as_i64().unwrap();
        let max_ms = case["maxStreamLifetimeMs"].as_u64().unwrap();
        let expires_at = case["expiresAtSec"].as_i64();
        let result = effective_stream_lifetime_ms(now_ms, max_ms, expires_at);
        assert_eq!(
            result.admit,
            case["expect"]["admit"].as_bool().unwrap(),
            "case {id}: admit"
        );
        assert_eq!(
            result.effective_lifetime_ms,
            case["expect"]["effectiveLifetimeMs"].as_u64().unwrap(),
            "case {id}: effectiveLifetimeMs"
        );
    }
}

// ─── Live behavioral tests (RS2–RS5): HTTP SSE, stdio, legacy stdio, bus, backpressure ───────

#[tokio::test]
async fn live_http_sse_echoes_string_and_int_ids_delivers_updates_and_cleans_up_on_disconnect() {
    let server = McpServer::new(empty_registry(), "sse-live", "2.1.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    for req_id in [json!(42), json!("sub-alpha")] {
        let svc = server.streamable_http_service(HttpOptions::default());
        let req = listen_http_request(
            req_id.clone(),
            json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
        );
        let resp = svc.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), 200);
        let mut body = resp.into_body();
        let ack = next_sse_json(&mut body).await.unwrap();
        assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");
        assert_eq!(ack["params"]["_meta"][SUBSCRIPTION_ID_META_KEY], req_id);
        assert_eq!(server.active_resource_subscription_slots(), 1);

        server
            .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
            .unwrap();
        let update = next_sse_json(&mut body).await.unwrap();
        assert_eq!(update["method"], "notifications/resources/updated");
        assert_eq!(update["params"]["uri"], "doc://shared/1");
        assert_eq!(update["params"]["_meta"][SUBSCRIPTION_ID_META_KEY], req_id);
        // RS4: wire notification carries ONLY `uri` and `_meta` (no extra payload fields).
        let keys: Vec<&str> = update["params"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(keys.len(), 2, "{update}");

        // Client disconnect immediately releases slot.
        drop(body);
        wait_for_slots(&server, 0).await;
    }
}

#[tokio::test]
async fn live_http_sse_lifetime_expiry_sends_graceful_complete_and_releases_slot() {
    let server = McpServer::new(empty_registry(), "sse-expiry", "3.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(
            ResourceSubscriptionOptions::new().with_max_stream_lifetime_ms(40),
        )
        .unwrap();

    let svc = server.streamable_http_service(HttpOptions::default());
    let req = listen_http_request(
        json!("exp-1"),
        json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
    );
    let resp = svc.oneshot(req).await.unwrap();
    let mut body = resp.into_body();
    let ack = next_sse_json(&mut body).await.unwrap();
    assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");

    let complete = next_sse_json(&mut body).await.unwrap();
    assert_eq!(complete["id"], json!("exp-1"));
    assert_eq!(complete["result"]["resultType"], json!("complete"));
    assert_eq!(
        complete["result"]["_meta"][SUBSCRIPTION_ID_META_KEY],
        json!("exp-1")
    );
    assert_eq!(
        complete["result"]["_meta"]["io.modelcontextprotocol/serverInfo"],
        json!({ "name": "sse-expiry", "version": "3.0.0" })
    );
    assert!(next_sse_json(&mut body).await.is_none());
    wait_for_slots(&server, 0).await;
}

#[tokio::test]
async fn live_http_sse_slow_reader_overflow_aborts_without_complete_and_releases_slot() {
    let server = McpServer::new(empty_registry(), "sse-slow", "1.0.0")
        .with_resources(ListedProvider::new(["doc://stream/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new().with_max_pending_events(2))
        .unwrap();

    let svc = server.streamable_http_service(HttpOptions::default());
    let req = listen_http_request(
        json!(7),
        json!({ "notifications": { "resourceSubscriptions": ["doc://stream/1"] } }),
    );
    let resp = svc.oneshot(req).await.unwrap();
    let mut body = resp.into_body();
    let ack = next_sse_json(&mut body).await.unwrap();
    assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");
    assert_eq!(server.active_resource_subscription_slots(), 1);

    // Do not poll `body`: emit 3 updates (overflows `maxPendingEvents = 2`).
    server
        .notify_resource_updated("doc://stream/1", ResourceUpdateOptions::new())
        .unwrap();
    server
        .notify_resource_updated("doc://stream/1", ResourceUpdateOptions::new())
        .unwrap();
    server
        .notify_resource_updated("doc://stream/1", ResourceUpdateOptions::new())
        .unwrap();

    // Slot released immediately, and stream ends without graceful SubscriptionsListenResult.
    assert_eq!(server.active_resource_subscription_slots(), 0);
    assert!(next_sse_json(&mut body).await.is_none());
}

#[tokio::test]
async fn live_modern_stdio_delivers_cancels_and_cleans_up_on_disconnect() {
    let server = McpServer::new(empty_registry(), "stdio-modern", "1.0.0")
        .with_resources(ListedProvider::new(["doc://proj-a/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    let mut client = LiveStdio::connect_modern(server.clone());
    client
        .request_with_id(
            json!("s-1"),
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://proj-a/1"] },
                "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
            }),
        )
        .await;
    let ack = client.read_next().await.unwrap();
    assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");
    assert_eq!(
        ack["params"]["_meta"][SUBSCRIPTION_ID_META_KEY],
        json!("s-1")
    );
    assert_eq!(server.active_resource_subscription_slots(), 1);

    server
        .notify_resource_updated("doc://proj-a/1", ResourceUpdateOptions::new())
        .unwrap();
    let upd = client.read_next().await.unwrap();
    assert_eq!(upd["method"], "notifications/resources/updated");
    assert_eq!(upd["params"]["uri"], "doc://proj-a/1");
    assert_eq!(
        upd["params"]["_meta"][SUBSCRIPTION_ID_META_KEY],
        json!("s-1")
    );

    // Explicit `notifications/cancelled` ends subscription and releases slot immediately.
    client
        .send(json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": "s-1" },
        }))
        .await;
    wait_for_slots(&server, 0).await;

    server
        .notify_resource_updated("doc://proj-a/1", ResourceUpdateOptions::new())
        .unwrap();
    assert!(client
        .try_read_next_within(Duration::from_millis(80))
        .await
        .is_none());

    // Open a second subscription and drop stdio without cancelling: EOF releases slot.
    client
        .request_with_id(
            json!(99),
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://proj-a/1"] },
                "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
            }),
        )
        .await;
    let ack2 = client.read_next().await.unwrap();
    assert_eq!(ack2["method"], "notifications/subscriptions/acknowledged");
    assert_eq!(server.active_resource_subscription_slots(), 1);

    client.close().await;
    wait_for_slots(&server, 0).await;
}

#[tokio::test]
async fn live_legacy_stdio_subscribe_idempotent_unsubscribe_and_disconnect_cleanup() {
    let server = McpServer::new(empty_registry(), "stdio-legacy", "1.0.0")
        .with_resources(ListedProvider::new(["doc://proj-a/1", "doc://proj-a/2"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new().with_max_subscriptions(1))
        .unwrap();

    let mut client = LiveStdio::connect_legacy(server.clone()).await;
    let sub1 = client
        .request("resources/subscribe", json!({ "uri": "doc://proj-a/1" }))
        .await;
    assert_eq!(sub1["result"], json!({}));
    assert_eq!(server.active_resource_subscription_slots(), 1);

    // Idempotent re-subscribe succeeds BEFORE `maxSubscriptions` check (RS2).
    let sub1_again = client
        .request("resources/subscribe", json!({ "uri": "doc://proj-a/1" }))
        .await;
    assert_eq!(sub1_again["result"], json!({}));
    assert_eq!(server.active_resource_subscription_slots(), 1);

    // Second distinct URI hits `maxSubscriptions = 1` -> -32603.
    let sub2 = client
        .request("resources/subscribe", json!({ "uri": "doc://proj-a/2" }))
        .await;
    assert_eq!(sub2["error"]["code"], json!(-32603));

    server
        .notify_resource_updated("doc://proj-a/1", ResourceUpdateOptions::new())
        .unwrap();
    let upd = client.read_next().await.unwrap();
    assert_eq!(upd["method"], "notifications/resources/updated");
    assert_eq!(upd["params"], json!({ "uri": "doc://proj-a/1" }));

    // Unsubscribe releases slot and stops notifications.
    let unsub = client
        .request("resources/unsubscribe", json!({ "uri": "doc://proj-a/1" }))
        .await;
    assert_eq!(unsub["result"], json!({}));
    assert_eq!(server.active_resource_subscription_slots(), 0);

    server
        .notify_resource_updated("doc://proj-a/1", ResourceUpdateOptions::new())
        .unwrap();
    assert!(client
        .try_read_next_within(Duration::from_millis(80))
        .await
        .is_none());

    // Subscribe again then drop connection -> EOF releases slot.
    let sub_again = client
        .request("resources/subscribe", json!({ "uri": "doc://proj-a/2" }))
        .await;
    assert_eq!(sub_again["result"], json!({}));
    assert_eq!(server.active_resource_subscription_slots(), 1);
    client.close().await;
    wait_for_slots(&server, 0).await;
}

#[tokio::test]
async fn direct_rmcp_legacy_stdio_subscribe_unsubscribe_and_disconnect_cleanup() {
    let server = McpServer::new(empty_registry(), "direct-rmcp-legacy", "1.0.0")
        .with_resources(ListedProvider::new(["doc://proj-a/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    let mut client = common::Stdio::connect(server.for_new_connection()).await;
    let sub = client
        .request("resources/subscribe", json!({ "uri": "doc://proj-a/1" }))
        .await;
    assert_eq!(sub["result"], json!({}), "{sub}");
    assert_eq!(server.active_resource_subscription_slots(), 1);

    // Dropping the `common::Stdio` connection closes the transport and releases the slot.
    drop(client);
    wait_for_slots(&server, 0).await;
}

#[tokio::test]
async fn trusted_context_hook_overrides_meta_and_callback_panics_fail_closed() {
    let errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let errors_c = Arc::clone(&errors);
    let registry = empty_registry();
    registry
        .set_context_fields([scope_context_field(true)])
        .unwrap();

    // Context hook overrides `scope.projectId` to `"proj-trusted"` even though `_meta` claims `"proj-a"`.
    let server = McpServer::new(registry, "hook-wins", "1.0.0")
        .with_context_hook(|_req, ctx| async move {
            Ok(ctx.with_extra("scope", json!({ "projectId": "proj-trusted" })))
        })
        .with_resources(ListedProvider::new([
            "doc://proj-a/1",
            "doc://proj-trusted/1",
        ]))
        .with_resource_subscriptions(
            ResourceSubscriptionOptions::new()
                .with_can_subscribe(|uri, caller| async move {
                    if uri == "doc://panic/1" {
                        panic!("boom in can_subscribe");
                    }
                    caller
                        .context_fields
                        .get("scope")
                        .and_then(|s| s.get("projectId"))
                        .and_then(Value::as_str)
                        .is_some_and(|pid| uri.starts_with(&format!("doc://{pid}/")))
                })
                .with_on_error(move |msg| {
                    errors_c.lock().unwrap().push(msg);
                }),
        )
        .unwrap();

    let svc = server.streamable_http_service(HttpOptions::default());
    let req = listen_http_request(
        json!(1),
        json!({
            "notifications": {
                "resourceSubscriptions": [
                    "doc://proj-a/1",
                    "doc://panic/1",
                    "doc://proj-trusted/1"
                ]
            },
            "_meta": {
                "dev.loam/scope": { "projectId": "proj-a" }
            }
        }),
    );
    let resp = svc.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), 200);
    let mut body = resp.into_body();
    let ack = next_sse_json(&mut body).await.unwrap();
    assert_eq!(
        ack["params"]["notifications"]["resourceSubscriptions"],
        json!(["doc://proj-trusted/1"])
    );
    assert!(
        errors
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.contains("boom in can_subscribe")),
        "panic should be reported to error hook"
    );
    drop(body);
    wait_for_slots(&server, 0).await;
}

type BusUpdateListener = Arc<dyn Fn(ResourceSubscriptionBusEvent) + Send + Sync>;
type BusRevokeListener = Arc<dyn Fn(ResourceUpdateAudienceDescriptor) + Send + Sync>;

struct TestBus {
    with_revocations: bool,
    update_listeners: Arc<Mutex<Vec<BusUpdateListener>>>,
    revoke_listeners: Arc<Mutex<Vec<BusRevokeListener>>>,
    published_events: Arc<Mutex<Vec<ResourceSubscriptionBusEvent>>>,
}

impl TestBus {
    fn new(with_revocations: bool) -> Arc<Self> {
        Arc::new(Self {
            with_revocations,
            update_listeners: Arc::new(Mutex::new(Vec::new())),
            revoke_listeners: Arc::new(Mutex::new(Vec::new())),
            published_events: Arc::new(Mutex::new(Vec::new())),
        })
    }
}

struct SharedBusHandle(Arc<TestBus>);

impl ResourceSubscriptionBus for SharedBusHandle {
    fn publish(
        &self,
        event: ResourceSubscriptionBusEvent,
    ) -> Result<(), ResourceSubscriptionError> {
        self.0.published_events.lock().unwrap().push(event.clone());
        let listeners = self.0.update_listeners.lock().unwrap().clone();
        for l in listeners {
            l(event.clone());
        }
        Ok(())
    }

    fn subscribe(
        &self,
        listener: Arc<dyn Fn(ResourceSubscriptionBusEvent) + Send + Sync>,
    ) -> BusUnsubscribe {
        self.0.update_listeners.lock().unwrap().push(listener);
        Box::new(|| {})
    }

    fn supports_revocations(&self) -> bool {
        self.0.with_revocations
    }

    fn publish_revocation(
        &self,
        selector: ResourceUpdateAudienceDescriptor,
    ) -> Result<(), ResourceSubscriptionError> {
        if !self.0.with_revocations {
            return Err(ResourceSubscriptionError::BusRevocationUnsupported(
                "no revocations".to_owned(),
            ));
        }
        let listeners = self.0.revoke_listeners.lock().unwrap().clone();
        for l in listeners {
            l(selector.clone());
        }
        Ok(())
    }

    fn subscribe_revocations(
        &self,
        listener: Arc<dyn Fn(ResourceUpdateAudienceDescriptor) + Send + Sync>,
    ) -> Option<BusUnsubscribe> {
        if !self.0.with_revocations {
            return None;
        }
        self.0.revoke_listeners.lock().unwrap().push(listener);
        Some(Box::new(|| {}))
    }
}

#[tokio::test]
async fn custom_bus_rejects_closure_predicates_and_strips_audience_on_wire() {
    let bus_no_rev = TestBus::new(false);
    let server = McpServer::new(empty_registry(), "bus-test", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(
            ResourceSubscriptionOptions::new().with_bus(SharedBusHandle(Arc::clone(&bus_no_rev))),
        )
        .unwrap();

    // Closure predicates MUST fail closed synchronously on a custom bus (RS4, RS5).
    assert!(matches!(
        server.notify_resource_updated(
            "doc://shared/1",
            ResourceUpdateOptions::new()
                .with_audience(ResourceAudienceSelector::predicate(|_| true)),
        ),
        Err(ResourceSubscriptionError::UnsupportedPredicateOnCustomBus(
            _
        ))
    ));
    assert!(bus_no_rev.published_events.lock().unwrap().is_empty());

    assert!(matches!(
        server.revoke_resource_subscriptions(ResourceAudienceSelector::predicate(|_| true)),
        Err(ResourceSubscriptionError::UnsupportedPredicateOnCustomBus(
            _
        ))
    ));

    // Custom bus without revocation support fails closed on descriptor revocation too.
    let desc = ResourceUpdateAudienceDescriptor::new().with_scopes(["doc:read"]);
    assert!(matches!(
        server.revoke_resource_subscriptions(ResourceAudienceSelector::descriptor(desc.clone())),
        Err(ResourceSubscriptionError::BusRevocationUnsupported(_))
    ));

    // Loopback delivery strips `audience` from wire notification.
    let svc = server.streamable_http_service(HttpOptions::default());
    let req = listen_http_request(
        json!(1),
        json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
    );
    let resp = svc.oneshot(req).await.unwrap();
    let mut body = resp.into_body();
    let _ack = next_sse_json(&mut body).await.unwrap();

    server
        .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
        .unwrap();
    let upd = next_sse_json(&mut body).await.unwrap();
    assert_eq!(upd["params"]["uri"], "doc://shared/1");
    assert!(upd["params"].get("audience").is_none());
    drop(body);
    wait_for_slots(&server, 0).await;
}

#[test]
fn serde_rejects_explicit_null_audience_fields_on_descriptor_and_bus_event() {
    assert!(
        serde_json::from_str::<ResourceUpdateAudienceDescriptor>(
            r#"{"principals":null,"scopes":["todo:read"]}"#
        )
        .is_err(),
        "explicit null principals must be rejected instead of widening to scopes-only"
    );
    assert!(
        serde_json::from_str::<ResourceUpdateAudienceDescriptor>(
            r#"{"principals":[{"issuer":"https://auth.example","subject":"alice"}],"scopes":null}"#
        )
        .is_err(),
        "explicit null scopes must be rejected"
    );
    assert!(
        serde_json::from_str::<ResourceSubscriptionBusEvent>(
            r#"{"uri":"doc://shared/1","audience":null}"#
        )
        .is_err(),
        "explicit null audience on bus event must not widen a targeted update to broadcast"
    );
    assert!(
        serde_json::from_str::<afd::server::ResourceAudiencePrincipal>(
            r#"{"issuer":"https://auth.example","subject":null,"clientId":"c"}"#
        )
        .is_err(),
        "explicit null subject on principal must be rejected"
    );
}

#[test]
fn empty_audience_descriptor_matches_fails_closed() {
    let creds = Credentials::new(
        "https://auth.example",
        "alice",
        "client-a",
        "https://api.example/mcp",
        1000,
        2000,
    )
    .with_scopes(["todo:read"]);
    assert!(
        !ResourceUpdateAudienceDescriptor::new().matches(Some(&creds)),
        "unvalidated empty descriptor must fail closed"
    );
}

#[tokio::test]
async fn http_listen_origin_matching_supports_wildcards_and_rejects_duplicates() {
    let server = McpServer::new(empty_registry(), "origin-test", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    let http_opts = HttpOptions {
        allowed_origins: vec![
            "http://localhost:*".to_owned(),
            "https://app.example.com:443".to_owned(),
        ],
        ..HttpOptions::default()
    };
    let svc = server.streamable_http_service(http_opts);

    // Wildcard port origin matches.
    let mut req = listen_http_request(
        json!(1),
        json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
    );
    req.headers_mut()
        .insert("origin", "http://localhost:5173".parse().unwrap());
    let resp = svc.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), 200);
    drop(resp);
    wait_for_slots(&server, 0).await;

    // Normalized uppercase host with omitted default port 443 matches explicit `:443`.
    let mut req = listen_http_request(
        json!(2),
        json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
    );
    req.headers_mut()
        .insert("origin", "https://APP.EXAMPLE.COM".parse().unwrap());
    let resp = svc.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), 200);
    drop(resp);
    wait_for_slots(&server, 0).await;

    // Duplicate Origin headers (first allowlisted, second disallowed) must be rejected 403.
    let mut req = listen_http_request(
        json!(3),
        json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
    );
    req.headers_mut()
        .append("origin", "http://localhost:5173".parse().unwrap());
    req.headers_mut()
        .append("origin", "https://evil.example".parse().unwrap());
    let resp = svc.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), 403);
}

#[tokio::test]
async fn http_listen_returns_h2_negotiation_and_header_mismatch_errors() {
    let server = McpServer::new(empty_registry(), "h2-errors", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();
    let svc = server.streamable_http_service(HttpOptions::default());

    // Unsupported MCP-Protocol-Version -> HTTP 400 / JSON-RPC -32022 with data.supported.
    let mut req = listen_http_request(
        json!(10),
        json!({
            "notifications": { "resourceSubscriptions": ["doc://shared/1"] },
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2099-01-01",
                "io.modelcontextprotocol/clientCapabilities": {},
            },
        }),
    );
    req.headers_mut()
        .insert("mcp-protocol-version", "2099-01-01".parse().unwrap());
    let resp = svc.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["error"]["code"], json!(-32022), "{body}");
    assert!(
        body["error"]["data"]["supported"]
            .as_array()
            .is_some_and(|s| s.iter().any(|v| v == "2026-07-28")),
        "expected data.supported to list supported versions: {body}"
    );

    // Mismatched Mcp-Method header vs JSON-RPC body method -> HTTP 400 / JSON-RPC -32020.
    let body_bytes = serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": 11,
        "method": "tools/list",
        "params": {
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
            },
        },
    }))
    .unwrap();
    let req = http::Request::builder()
        .method("POST")
        .uri("/mcp")
        .header("host", "localhost")
        .header("content-type", "application/json")
        .header("accept", "text/event-stream, application/json")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "subscriptions/listen")
        .body(Full::new(Bytes::from(body_bytes)))
        .unwrap();
    let resp = svc.clone().oneshot(req).await.unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["error"]["code"], json!(-32020), "{body}");

    // Unexpected Mcp-Name header on subscriptions/listen -> HTTP 400 / JSON-RPC -32020.
    let mut req = listen_http_request(
        json!(12),
        json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
    );
    req.headers_mut()
        .insert("mcp-name", "doc://shared/1".parse().unwrap());
    let resp = svc.oneshot(req).await.unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["error"]["code"], json!(-32020), "{body}");
}

#[tokio::test]
async fn direct_rmcp_modern_discover_does_not_advertise_unserved_subscriptions() {
    use rmcp::ServiceExt;

    let server = McpServer::new(empty_registry(), "direct-modern", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    let (mut client_w, server_r) = tokio::io::duplex(1 << 16);
    let (server_w, client_r) = tokio::io::duplex(1 << 16);
    let task = tokio::spawn(async move {
        let running = server.serve((server_r, server_w)).await.unwrap();
        let _ = running.waiting().await;
    });
    let mut reader = BufReader::new(client_r);

    let discover = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "server/discover",
        "params": { "_meta": serde_json::from_str::<Value>(common::META).unwrap() },
    });
    client_w
        .write_all(format!("{discover}\n").as_bytes())
        .await
        .unwrap();
    client_w.flush().await.unwrap();

    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    let resp: Value = serde_json::from_str(&line).unwrap();
    assert!(
        resp["result"]["capabilities"]["resources"]
            .get("subscribe")
            .is_none(),
        "direct rmcp modern serve cannot serve subscriptions/listen and must not advertise subscribe: {resp}"
    );
    assert!(
        resp["result"]["_meta"][CONTRACT_META_KEY]["profiles"]
            .get("resource-subscriptions")
            .is_none(),
        "direct rmcp modern serve must not advertise resource-subscriptions profile: {resp}"
    );

    drop(client_w);
    drop(reader);
    let _ = tokio::time::timeout(Duration::from_secs(3), task).await;
}

#[tokio::test]
async fn modern_stdio_rejects_legacy_resources_subscribe_and_unsubscribe() {
    let server = McpServer::new(empty_registry(), "modern-rejects-legacy", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    let mut client = LiveStdio::connect_modern(server.clone());
    // Lock connection into Modern era via a modern subscriptions/listen.
    client
        .request_with_id(
            json!(1),
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://shared/1"] },
                "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
            }),
        )
        .await;
    let ack = client.read_next().await.unwrap();
    assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");

    // Sending legacy `resources/subscribe` (even without `_meta`) on a modern connection -> -32601.
    let sub_no_meta = client
        .request("resources/subscribe", json!({ "uri": "doc://shared/1" }))
        .await;
    assert_eq!(sub_no_meta["error"]["code"], json!(-32601), "{sub_no_meta}");

    let unsub_no_meta = client
        .request("resources/unsubscribe", json!({ "uri": "doc://shared/1" }))
        .await;
    assert_eq!(
        unsub_no_meta["error"]["code"],
        json!(-32601),
        "{unsub_no_meta}"
    );

    // Sending `resources/subscribe` with modern `_meta` also returns -32601.
    let sub_with_meta = client
        .request(
            "resources/subscribe",
            json!({
                "uri": "doc://shared/1",
                "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
            }),
        )
        .await;
    assert_eq!(
        sub_with_meta["error"]["code"],
        json!(-32601),
        "{sub_with_meta}"
    );

    client.close().await;
    wait_for_slots(&server, 0).await;
}

#[tokio::test]
async fn stdio_intercepted_requests_enforce_per_request_protocol_and_lifecycle() {
    let server = McpServer::new(empty_registry(), "stdio-validation", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    // Part 1: Modern connection validates _meta on EVERY subsequent subscriptions/listen.
    let mut client = LiveStdio::connect_modern(server.clone());
    client
        .request_with_id(
            json!(1),
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://shared/1"] },
                "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
            }),
        )
        .await;
    assert_eq!(
        client.read_next().await.unwrap()["method"],
        "notifications/subscriptions/acknowledged"
    );

    // Subsequent listen with unsupported protocolVersion -> -32022 with data.supported.
    let bad_ver = client
        .request(
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://shared/1"] },
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2099-01-01",
                    "io.modelcontextprotocol/clientCapabilities": {},
                },
            }),
        )
        .await;
    assert_eq!(bad_ver["error"]["code"], json!(-32022), "{bad_ver}");
    assert!(
        bad_ver["error"]["data"]["supported"].is_array(),
        "{bad_ver}"
    );

    // Subsequent listen missing clientCapabilities -> -32602.
    let missing_caps = client
        .request(
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://shared/1"] },
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                },
            }),
        )
        .await;
    assert_eq!(
        missing_caps["error"]["code"],
        json!(-32602),
        "{missing_caps}"
    );

    // Subsequent listen omitting _meta entirely -> -32602.
    let no_meta = client
        .request(
            "subscriptions/listen",
            json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
        )
        .await;
    assert_eq!(no_meta["error"]["code"], json!(-32602), "{no_meta}");
    assert_eq!(server.active_resource_subscription_slots(), 1);
    client.close().await;
    wait_for_slots(&server, 0).await;

    // Part 2: Uninitialized stdio connection sending `resources/subscribe` first must NOT be
    // admitted by the bridge before `initialize` succeeds.
    let mut uninit = LiveStdio::connect_modern(server.clone());
    uninit
        .send(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "resources/subscribe",
            "params": { "uri": "doc://shared/1" },
        }))
        .await;
    // Wait briefly or read error/EOF; crucially, NO slot may be admitted before `initialize`.
    let maybe_resp = uninit
        .try_read_next_within(Duration::from_millis(200))
        .await;
    if let Some(resp) = maybe_resp {
        assert!(
            resp.get("error").is_some(),
            "pre-initialize resources/subscribe must not succeed: {resp}"
        );
    }
    assert_eq!(server.active_resource_subscription_slots(), 0);
    drop(uninit.writer);
    drop(uninit.reader);
    let _ = tokio::time::timeout(Duration::from_secs(3), uninit.handle).await;
}

#[tokio::test]
async fn stdio_drops_oversized_line_past_16mib_and_keeps_connection_healthy() {
    let server = McpServer::new(empty_registry(), "stdio-cap", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    let mut client = LiveStdio::connect_modern(server.clone());
    // Send a > 16 MiB valid JSON `subscriptions/listen` line (exceeding rmcp's 16 MiB cap).
    // Without bounded framing in the bridge, this intercepted request would be buffered and
    // admitted; with bounded framing it is discarded and never opens a subscription slot.
    let prefix = r#"{"jsonrpc":"2.0","id":99,"method":"subscriptions/listen","params":{"notifications":{"resourceSubscriptions":["doc://shared/1"]},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"pad":""#;
    let suffix = "\"}}}\n";
    let pad_len = 16 * 1024 * 1024 + 1024;
    client.writer.write_all(prefix.as_bytes()).await.unwrap();
    let chunk = vec![b'a'; 64 * 1024];
    let mut written = 0;
    while written < pad_len {
        let n = (pad_len - written).min(chunk.len());
        client.writer.write_all(&chunk[..n]).await.unwrap();
        written += n;
    }
    client.writer.write_all(suffix.as_bytes()).await.unwrap();
    client.writer.flush().await.unwrap();

    // Connection remains alive and answers a normal modern request cleanly, while the oversized
    // `subscriptions/listen` was dropped (0 active slots, no ack).
    let disc = client
        .request(
            "server/discover",
            json!({ "_meta": serde_json::from_str::<Value>(common::META).unwrap() }),
        )
        .await;
    assert!(disc["result"]["capabilities"].is_object(), "{disc}");
    assert_eq!(server.active_resource_subscription_slots(), 0);
    client.close().await;
}

#[tokio::test]
async fn stdio_intercepted_subscriptions_enforce_and_hold_request_guard() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct CountingGuard(Arc<AtomicUsize>);
    impl Drop for CountingGuard {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    let accepting = Arc::new(AtomicBool::new(true));
    let active_guards = Arc::new(AtomicUsize::new(0));
    let accepting_c = Arc::clone(&accepting);
    let active_guards_c = Arc::clone(&active_guards);

    let server = McpServer::new(empty_registry(), "stdio-guard", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap()
        .with_request_guard(move || {
            if !accepting_c.load(Ordering::SeqCst) {
                return None;
            }
            active_guards_c.fetch_add(1, Ordering::SeqCst);
            Some(Box::new(CountingGuard(Arc::clone(&active_guards_c))))
        });

    // Modern stdio holds the request guard until the subscription is cancelled.
    let mut client = LiveStdio::connect_modern(server.clone());
    client
        .request_with_id(
            json!("g-1"),
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://shared/1"] },
                "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
            }),
        )
        .await;
    assert_eq!(
        client.read_next().await.unwrap()["method"],
        "notifications/subscriptions/acknowledged"
    );
    assert_eq!(
        active_guards.load(Ordering::SeqCst),
        1,
        "modern stdio subscription must hold request guard while active"
    );

    client
        .send(json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": "g-1" },
        }))
        .await;
    wait_for_slots(&server, 0).await;
    assert_eq!(
        active_guards.load(Ordering::SeqCst),
        0,
        "request guard must be released when modern stdio subscription ends"
    );

    // Once the guard signals shutdown, intercepted modern subscriptions/listen is refused -32603.
    accepting.store(false, Ordering::SeqCst);
    let refused = client
        .request(
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://shared/1"] },
                "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
            }),
        )
        .await;
    assert_eq!(refused["error"]["code"], json!(-32603), "{refused}");
    assert_eq!(server.active_resource_subscription_slots(), 0);
    client.close().await;

    // Legacy stdio also honors request guard refusal during drain.
    accepting.store(true, Ordering::SeqCst);
    let mut legacy = LiveStdio::connect_legacy(server.clone()).await;
    accepting.store(false, Ordering::SeqCst);
    let legacy_refused = legacy
        .request("resources/subscribe", json!({ "uri": "doc://shared/1" }))
        .await;
    assert_eq!(
        legacy_refused["error"]["code"],
        json!(-32603),
        "{legacy_refused}"
    );
    assert_eq!(server.active_resource_subscription_slots(), 0);
    legacy.close().await;
}

#[tokio::test]
async fn stdio_slow_reader_overflow_closes_subscription_and_releases_slot() {
    let long_uri = format!("doc://slow/{}", "x".repeat(160));
    let server = McpServer::new(empty_registry(), "stdio-slow", "1.0.0")
        .with_resources(ListedProvider::new([long_uri.as_str()]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new().with_max_pending_events(2))
        .unwrap();

    // Small 64-byte outbound buffer ensures `write_all` blocks when the client stops reading.
    let (mut client_w, server_r) = tokio::io::duplex(1 << 16);
    let (server_w, client_r) = tokio::io::duplex(64);
    let server_c = server.clone();
    let task = tokio::spawn(async move { server_c.serve_io(server_r, server_w).await });
    let mut reader = BufReader::new(client_r);

    let listen = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "subscriptions/listen",
        "params": {
            "notifications": { "resourceSubscriptions": [long_uri] },
            "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
        },
    });
    client_w
        .write_all(format!("{listen}\n").as_bytes())
        .await
        .unwrap();
    client_w.flush().await.unwrap();

    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    let ack: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");
    assert_eq!(server.active_resource_subscription_slots(), 1);

    // Stop reading `reader` so `writer_task` stalls in `write_all` on update #1.
    server
        .notify_resource_updated(&long_uri, ResourceUpdateOptions::new())
        .unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    // Updates #2 and #3 exceed `max_pending_events = 2` while update #1 is blocked in stdout.
    server
        .notify_resource_updated(&long_uri, ResourceUpdateOptions::new())
        .unwrap();
    server
        .notify_resource_updated(&long_uri, ResourceUpdateOptions::new())
        .unwrap();

    // Overflow MUST abort the subscription and release its slot even though stdout is still blocked.
    wait_for_slots(&server, 0).await;

    drop(client_w);
    drop(reader);
    let _ = tokio::time::timeout(Duration::from_secs(3), task).await;
}

#[tokio::test]
async fn direct_rmcp_legacy_stdio_slow_reader_overflow_releases_slot() {
    use rmcp::ServiceExt;

    let long_uri = format!("doc://direct-slow/{}", "y".repeat(160));
    let server = McpServer::new(empty_registry(), "direct-slow", "1.0.0")
        .with_resources(ListedProvider::new([long_uri.as_str()]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new().with_max_pending_events(2))
        .unwrap();

    let (mut client_w, server_r) = tokio::io::duplex(1 << 16);
    let (server_w, client_r) = tokio::io::duplex(64);
    let server_c = server.clone();
    let task = tokio::spawn(async move {
        let running = server_c.serve((server_r, server_w)).await.unwrap();
        let _ = running.waiting().await;
    });
    let mut reader = BufReader::new(client_r);

    let init = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": { "name": "slow-direct", "version": "0" },
        },
    });
    client_w
        .write_all(format!("{init}\n").as_bytes())
        .await
        .unwrap();
    client_w.flush().await.unwrap();
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    client_w
        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
        .await
        .unwrap();
    client_w.flush().await.unwrap();

    let sub = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "resources/subscribe",
        "params": { "uri": long_uri },
    });
    client_w
        .write_all(format!("{sub}\n").as_bytes())
        .await
        .unwrap();
    client_w.flush().await.unwrap();
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    assert_eq!(server.active_resource_subscription_slots(), 1);

    // Stop reading `reader`; emit updates to fill and overflow the bounded PeerLegacySink queue.
    for _ in 0..5 {
        server
            .notify_resource_updated(&long_uri, ResourceUpdateOptions::new())
            .unwrap();
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    wait_for_slots(&server, 0).await;

    drop(client_w);
    drop(reader);
    let _ = tokio::time::timeout(Duration::from_secs(3), task).await;
}

#[tokio::test]
async fn stdio_writer_failure_and_future_drop_release_subscriptions() {
    let server = McpServer::new(empty_registry(), "stdio-fail", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap();

    // Part A: Dropping ONLY stdout reader (keeping stdin writer open) + publishing triggers a
    // write error that releases all subscriptions and stops `serve_io`.
    let (mut client_w, server_r) = tokio::io::duplex(1 << 16);
    let (server_w, client_r) = tokio::io::duplex(1 << 16);
    let server_c = server.clone();
    let task = tokio::spawn(async move { server_c.serve_io(server_r, server_w).await });
    let mut reader = BufReader::new(client_r);

    let listen = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "subscriptions/listen",
        "params": {
            "notifications": { "resourceSubscriptions": ["doc://shared/1"] },
            "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
        },
    });
    client_w
        .write_all(format!("{listen}\n").as_bytes())
        .await
        .unwrap();
    client_w.flush().await.unwrap();
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    assert_eq!(server.active_resource_subscription_slots(), 1);

    // Close stdout reader while KEEPING `client_w` (stdin) open!
    drop(reader);
    server
        .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
        .unwrap();

    wait_for_slots(&server, 0).await;
    let res = tokio::time::timeout(Duration::from_secs(3), task)
        .await
        .expect("serve_io must exit when stdout write fails even while stdin stays open")
        .unwrap();
    assert!(res.is_err(), "expected transport write error, got {res:?}");
    drop(client_w);

    // Part B: Aborting/dropping the `serve_io` future immediately releases all active slots.
    let (mut client_w2, server_r2) = tokio::io::duplex(1 << 16);
    let (server_w2, client_r2) = tokio::io::duplex(1 << 16);
    let server_c2 = server.clone();
    let task2 = tokio::spawn(async move { server_c2.serve_io(server_r2, server_w2).await });
    let mut reader2 = BufReader::new(client_r2);

    client_w2
        .write_all(format!("{listen}\n").as_bytes())
        .await
        .unwrap();
    client_w2.flush().await.unwrap();
    line.clear();
    reader2.read_line(&mut line).await.unwrap();
    assert_eq!(server.active_resource_subscription_slots(), 1);

    task2.abort();
    let _ = task2.await;
    wait_for_slots(&server, 0).await;
    drop(client_w2);
    drop(reader2);
}

#[tokio::test]
async fn synchronous_panic_in_can_subscribe_fails_closed() {
    let errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let errors_c = Arc::clone(&errors);
    let server = McpServer::new(empty_registry(), "sync-panic-can-sub", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(
            ResourceSubscriptionOptions::new()
                .with_on_error(move |msg| {
                    errors_c.lock().unwrap().push(msg);
                })
                .with_can_subscribe(|_uri, _caller| {
                    // Synchronous panic BEFORE returning a future!
                    panic!("sync can_subscribe boom");
                    #[allow(unreachable_code)]
                    async {
                        true
                    }
                }),
        )
        .unwrap();

    let svc = server.streamable_http_service(HttpOptions::default());
    let resp = svc
        .oneshot(listen_http_request(
            json!(1),
            json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
        ))
        .await
        .unwrap();
    let body: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["error"]["code"], json!(-32602), "{body}");
    assert_eq!(server.active_resource_subscription_slots(), 0);
    assert!(errors
        .lock()
        .unwrap()
        .iter()
        .any(|e| e.contains("sync can_subscribe boom")));
}

#[tokio::test]
async fn stdio_close_resource_subscriptions_releases_request_guard() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingGuard(Arc<AtomicUsize>);
    impl Drop for CountingGuard {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }

    let active_guards = Arc::new(AtomicUsize::new(0));
    let active_guards_c = Arc::clone(&active_guards);
    let server = McpServer::new(empty_registry(), "stdio-close-guard", "1.0.0")
        .with_resources(ListedProvider::new(["doc://shared/1"]))
        .with_resource_subscriptions(ResourceSubscriptionOptions::new())
        .unwrap()
        .with_request_guard(move || {
            active_guards_c.fetch_add(1, Ordering::SeqCst);
            Some(Box::new(CountingGuard(Arc::clone(&active_guards_c))))
        });

    let mut client = LiveStdio::connect_modern(server.clone());
    client
        .request_with_id(
            json!("dispose-1"),
            "subscriptions/listen",
            json!({
                "notifications": { "resourceSubscriptions": ["doc://shared/1"] },
                "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
            }),
        )
        .await;
    assert_eq!(
        client.read_next().await.unwrap()["method"],
        "notifications/subscriptions/acknowledged"
    );
    assert_eq!(active_guards.load(Ordering::SeqCst), 1);

    // Server-side `close_resource_subscriptions()` must emit graceful `complete` AND drop the
    // held request lifecycle guard immediately while stdin remains open.
    server.close_resource_subscriptions();
    let done = client.read_next().await.unwrap();
    assert_eq!(done["result"]["resultType"], "complete");
    assert_eq!(server.active_resource_subscription_slots(), 0);
    assert_eq!(
        active_guards.load(Ordering::SeqCst),
        0,
        "close_resource_subscriptions must release modern stdio request guard while stdin is open"
    );
    client.close().await;
}

// ─── `server-auth` tests: opt-out, audience isolation, revocation, expiry, M8, stdio M1 ──────

#[cfg(feature = "server-auth")]
mod server_auth_tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use afd::server::{ResourceAudiencePrincipal, ResourceAuthorizerDecision};

    use super::*;
    use common::auth::*;

    fn token_for(sub: &str, client_id: &str, scope: &str, exp: i64) -> String {
        let mut c = claims();
        c["sub"] = json!(sub);
        c["client_id"] = json!(client_id);
        c["scope"] = json!(scope);
        c["exp"] = json!(exp);
        c["iat"] = json!(NOW - 60);
        sign(&header("ES256", "ec256"), &c, ec256())
    }

    fn authed_listen_req(
        id: Value,
        params: Value,
        token: Option<&str>,
    ) -> http::Request<Full<Bytes>> {
        let mut req = listen_http_request(id, params);
        if let Some(tok) = token {
            req.headers_mut()
                .insert("authorization", format!("Bearer {tok}").parse().unwrap());
        }
        req
    }

    #[tokio::test]
    async fn opt_out_under_server_auth_advertises_no_subscriptions_and_returns_32601() {
        let server = McpServer::new(empty_registry(), "auth-opt-out", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let tok = token_for("alice", "client-a", "todo:read", NOW + 300);

        let discover = send(&server, post("server/discover", json!({}), Some(&tok))).await;
        assert_eq!(discover.status, 200);
        assert_eq!(
            discover.body["result"]["capabilities"]["resources"],
            json!({})
        );
        assert!(
            discover.body["result"]["_meta"][CONTRACT_META_KEY]["profiles"]
                .get("resource-subscriptions")
                .is_none()
        );

        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(1),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&tok),
            ))
            .await
            .unwrap();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], json!(-32601), "{body}");
    }

    #[tokio::test]
    async fn protected_http_enforces_401_403_expired_token_and_stdio_m1_exemption() {
        let server = McpServer::new(empty_registry(), "auth-gates", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_resource_subscriptions(ResourceSubscriptionOptions::new())
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        // Missing token -> HTTP 401 before opening stream.
        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(1),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                None,
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), 401);

        // Missing required scope -> HTTP 403 before opening stream.
        let unscoped = token_for("alice", "client-a", "other:read", NOW + 300);
        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(2),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&unscoped),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), 403);

        // Token 10s past `exp` (inside M3 60s clock-skew window) -> HTTP 401 invalid_token (RS5).
        let skewed_expired = token_for("alice", "client-a", "todo:read", NOW - 10);
        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(3),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&skewed_expired),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), 401);
        assert!(resp
            .headers()
            .get("www-authenticate")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("invalid_token"));
        assert_eq!(server.active_resource_subscription_slots(), 0);

        // Trusted stdio is M1-exempt even with HTTP authorization configured!
        let mut stdio = LiveStdio::connect_modern(server.clone());
        stdio
            .request_with_id(
                json!(4),
                "subscriptions/listen",
                json!({
                    "notifications": { "resourceSubscriptions": ["doc://unlisted/99"] },
                    "_meta": serde_json::from_str::<Value>(common::META).unwrap(),
                }),
            )
            .await;
        let ack = stdio.read_next().await.unwrap();
        assert_eq!(ack["method"], "notifications/subscriptions/acknowledged");
        assert_eq!(
            ack["params"]["notifications"]["resourceSubscriptions"],
            json!(["doc://unlisted/99"])
        );
        stdio.close().await;
        wait_for_slots(&server, 0).await;
    }

    #[tokio::test]
    async fn audience_isolation_and_explicit_revocation_across_two_authenticated_readers() {
        let server = McpServer::new(empty_registry(), "auth-iso", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/me"]))
            .with_resource_subscriptions(ResourceSubscriptionOptions::new())
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let alice_tok = token_for("alice", "client-a", "todo:read proj:a", NOW + 300);
        let bob_tok = token_for("bob", "client-b", "todo:read proj:b", NOW + 300);

        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp_a = svc
            .clone()
            .oneshot(authed_listen_req(
                json!("a-1"),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/me"] } }),
                Some(&alice_tok),
            ))
            .await
            .unwrap();
        let resp_b = svc
            .oneshot(authed_listen_req(
                json!("b-1"),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/me"] } }),
                Some(&bob_tok),
            ))
            .await
            .unwrap();

        let mut body_a = resp_a.into_body();
        let mut body_b = resp_b.into_body();
        assert_eq!(
            next_sse_json(&mut body_a).await.unwrap()["method"],
            "notifications/subscriptions/acknowledged"
        );
        assert_eq!(
            next_sse_json(&mut body_b).await.unwrap()["method"],
            "notifications/subscriptions/acknowledged"
        );
        assert_eq!(server.active_resource_subscription_slots(), 2);

        // Notify Alice only via descriptor.
        let alice_desc = ResourceUpdateAudienceDescriptor::new()
            .with_principals([ResourceAudiencePrincipal::new(ISSUER).with_subject("alice")]);
        server
            .notify_resource_updated(
                "doc://shared/me",
                ResourceUpdateOptions::new().with_audience(alice_desc.clone()),
            )
            .unwrap();
        let msg_a = next_sse_json(&mut body_a).await.unwrap();
        assert_eq!(msg_a["method"], "notifications/resources/updated");
        assert_eq!(msg_a["params"]["uri"], "doc://shared/me");
        assert!(msg_a["params"].get("audience").is_none());

        // Notify Bob only via in-process closure predicate.
        server
            .notify_resource_updated(
                "doc://shared/me",
                ResourceUpdateOptions::new().with_audience(ResourceAudienceSelector::predicate(
                    |caller| {
                        caller
                            .credentials
                            .as_deref()
                            .is_some_and(|c| c.subject == "bob")
                    },
                )),
            )
            .unwrap();
        let msg_b = next_sse_json(&mut body_b).await.unwrap();
        assert_eq!(msg_b["method"], "notifications/resources/updated");
        assert_eq!(
            msg_b["params"]["_meta"][SUBSCRIPTION_ID_META_KEY],
            json!("b-1")
        );

        // Explicitly revoke Alice's subscription: Alice receives graceful SubscriptionsListenResult
        // and slot drops to 1; Bob stays open and receives subsequent updates!
        server
            .revoke_resource_subscriptions(ResourceAudienceSelector::descriptor(alice_desc))
            .unwrap();
        assert_eq!(server.active_resource_subscription_slots(), 1);

        let complete_a = next_sse_json(&mut body_a).await.unwrap();
        assert_eq!(complete_a["id"], json!("a-1"));
        assert_eq!(complete_a["result"]["resultType"], json!("complete"));
        assert!(next_sse_json(&mut body_a).await.is_none());

        // Further update goes to Bob only.
        server
            .notify_resource_updated("doc://shared/me", ResourceUpdateOptions::new())
            .unwrap();
        let msg_b2 = next_sse_json(&mut body_b).await.unwrap();
        assert_eq!(msg_b2["method"], "notifications/resources/updated");

        drop(body_b);
        wait_for_slots(&server, 0).await;
    }

    #[tokio::test]
    async fn authorizer_admission_refusal_delivery_revocation_and_panic_suppression() {
        let allow_alice = Arc::new(AtomicBool::new(true));
        let panic_alice = Arc::new(AtomicBool::new(false));
        let errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

        let allow_c = Arc::clone(&allow_alice);
        let panic_c = Arc::clone(&panic_alice);
        let errors_c = Arc::clone(&errors);

        let server = McpServer::new(empty_registry(), "authz-hook", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_resource_subscriptions(
                ResourceSubscriptionOptions::new()
                    .with_authorizer(move |creds| {
                        let allow = allow_c.load(Ordering::SeqCst);
                        let should_panic = panic_c.load(Ordering::SeqCst);
                        async move {
                            if creds.subject == "banned" {
                                return ResourceAuthorizerDecision::refuse(
                                    "MEMBERSHIP_REVOKED",
                                    "Access revoked",
                                );
                            }
                            if should_panic {
                                panic!("authorizer outage");
                            }
                            if allow {
                                ResourceAuthorizerDecision::Allow
                            } else {
                                ResourceAuthorizerDecision::refuse(
                                    "MEMBERSHIP_REVOKED",
                                    "Access revoked",
                                )
                            }
                        }
                    })
                    .with_on_error(move |msg| {
                        errors_c.lock().unwrap().push(msg);
                    }),
            )
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();

        // Admission refusal runs BEFORE Step 2 invalid params (-32600 ahead of -32602).
        let banned_tok = token_for("banned", "client-x", "todo:read", NOW + 300);
        let resp_banned = svc
            .clone()
            .oneshot(authed_listen_req(
                json!(1),
                json!({ "notifications": { "resourceSubscriptions": [] } }),
                Some(&banned_tok),
            ))
            .await
            .unwrap();
        let bytes = resp_banned.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], json!(-32600), "{body}");
        assert_eq!(body["error"]["data"]["code"], json!("MEMBERSHIP_REVOKED"));

        // Alice connects, then authorizer revokes before update -> update suppressed, stream
        // gracefully completes and releases slot.
        let alice_tok = token_for("alice", "client-a", "todo:read", NOW + 300);
        let resp1 = svc
            .clone()
            .oneshot(authed_listen_req(
                json!("rev-1"),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&alice_tok),
            ))
            .await
            .unwrap();
        let mut body1 = resp1.into_body();
        assert_eq!(
            next_sse_json(&mut body1).await.unwrap()["method"],
            "notifications/subscriptions/acknowledged"
        );

        allow_alice.store(false, Ordering::SeqCst);
        server
            .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
            .unwrap();
        let msg = next_sse_json(&mut body1).await.unwrap();
        assert_eq!(
            msg["result"]["resultType"],
            json!("complete"),
            "update must be suppressed and stream terminated gracefully: {msg}"
        );
        assert!(next_sse_json(&mut body1).await.is_none());
        wait_for_slots(&server, 0).await;

        // Reconnect Alice, then authorizer panics during delivery -> update suppressed, stream
        // closes gracefully, slot released, and error reported.
        allow_alice.store(true, Ordering::SeqCst);
        let resp2 = svc
            .oneshot(authed_listen_req(
                json!("rev-2"),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&alice_tok),
            ))
            .await
            .unwrap();
        let mut body2 = resp2.into_body();
        assert_eq!(
            next_sse_json(&mut body2).await.unwrap()["method"],
            "notifications/subscriptions/acknowledged"
        );

        panic_alice.store(true, Ordering::SeqCst);
        server
            .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
            .unwrap();
        let msg2 = next_sse_json(&mut body2).await.unwrap();
        assert_eq!(msg2["result"]["resultType"], json!("complete"), "{msg2}");
        assert!(next_sse_json(&mut body2).await.is_none());
        wait_for_slots(&server, 0).await;
        assert!(errors
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.contains("authorizer outage")));
    }

    #[tokio::test]
    async fn slow_authorizer_pending_queue_bounded_by_max_pending_events() {
        let calls = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new(tokio::sync::Notify::new());
        let calls_c = Arc::clone(&calls);
        let gate_c = Arc::clone(&gate);

        let server = McpServer::new(empty_registry(), "authz-bounded", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_resource_subscriptions(
                ResourceSubscriptionOptions::new()
                    .with_max_pending_events(2)
                    .with_authorizer(move |_creds| {
                        let n = calls_c.fetch_add(1, Ordering::SeqCst);
                        let gate = Arc::clone(&gate_c);
                        async move {
                            if n == 0 {
                                return ResourceAuthorizerDecision::Allow;
                            }
                            gate.notified().await;
                            ResourceAuthorizerDecision::Allow
                        }
                    }),
            )
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let tok = token_for("alice", "client-a", "todo:read", NOW + 300);
        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(1),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&tok),
            ))
            .await
            .unwrap();
        let mut body = resp.into_body();
        assert_eq!(
            next_sse_json(&mut body).await.unwrap()["method"],
            "notifications/subscriptions/acknowledged"
        );

        // Emit 3 updates while delivery authorize is blocked (`maxPendingEvents = 2`).
        server
            .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
            .unwrap();
        server
            .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
            .unwrap();
        server
            .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
            .unwrap();

        // Overflow aborts immediately without graceful result and releases slot.
        wait_for_slots(&server, 0).await;
        assert!(next_sse_json(&mut body).await.is_none());
        gate.notify_waiters();
    }

    #[tokio::test]
    async fn host_admitted_unbindable_credentials_and_list_for_panic_fail_closed() {
        // M8: credentials missing subject fail closed with -32603 whose message names no one.
        let unbindable = Credentials::new(ISSUER, "", "client-a", RESOURCE, NOW - 10, NOW + 300);
        let server_m8 = McpServer::new(empty_registry(), "m8-test", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_resource_subscriptions(ResourceSubscriptionOptions::new())
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_context_hook(move |_req, mut ctx| {
                let creds = unbindable.clone();
                async move {
                    ctx.credentials = Some(Arc::new(creds));
                    Ok(ctx)
                }
            });

        let svc = server_m8.streamable_http_service(HttpOptions::default());
        let resp = svc
            .oneshot(listen_http_request(
                json!(1),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
            ))
            .await
            .unwrap();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], json!(-32603), "{body}");
        assert!(!body["error"]["message"]
            .as_str()
            .unwrap()
            .contains("client-a"));

        // Decision S2: provider.list_for panic fails closed with -32603 and reports to on_error.
        let errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let errors_c = Arc::clone(&errors);
        let server_s2 = McpServer::new(empty_registry(), "s2-panic", "1.0.0")
            .with_resources(ListedProvider {
                uris: vec!["doc://shared/1".to_owned()],
                panic_on_list_for: true,
            })
            .with_resource_subscriptions(ResourceSubscriptionOptions::new().with_on_error(
                move |msg| {
                    errors_c.lock().unwrap().push(msg);
                },
            ))
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let tok = token_for("alice", "client-a", "todo:read", NOW + 300);
        let svc = server_s2
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(1),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&tok),
            ))
            .await
            .unwrap();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], json!(-32603), "{body}");
        assert!(errors
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.contains("provider list_for outage")));
    }

    #[tokio::test]
    async fn host_admitted_non_bearer_expired_token_returns_jsonrpc_32602() {
        let auth = authorization();
        let expired = Credentials::new(ISSUER, "alice", "client-a", RESOURCE, NOW - 100, NOW - 5)
            .with_scopes(["todo:read"]);
        let server = McpServer::new(empty_registry(), "host-lane", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_resource_subscriptions(ResourceSubscriptionOptions::new())
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(auth.clone());

        let svc = server.streamable_http_service(HttpOptions::default());
        let mut req = listen_http_request(
            json!(1),
            json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
        );
        // Host admits credentials directly (without BearerLayer -> non-bearer lane, RS5).
        auth.admit(req.extensions_mut(), expired);
        let resp = svc.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), 200);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], json!(-32602), "{body}");
    }

    #[tokio::test]
    async fn authorizer_rechecked_for_every_queued_update() {
        let gate = Arc::new(tokio::sync::Notify::new());
        let gate_c = Arc::clone(&gate);
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_c = Arc::clone(&calls);

        let server = McpServer::new(empty_registry(), "per-update-authz", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1", "doc://shared/2"]))
            .with_resource_subscriptions(
                ResourceSubscriptionOptions::new()
                    .with_max_pending_events(4)
                    .with_authorizer(move |_creds| {
                        let n = calls_c.fetch_add(1, Ordering::SeqCst);
                        let gate = Arc::clone(&gate_c);
                        async move {
                            match n {
                                0 => ResourceAuthorizerDecision::Allow, // admission
                                1 => {
                                    // First queued update pauses so update #2 queues behind it,
                                    // then allows update #1.
                                    gate.notified().await;
                                    ResourceAuthorizerDecision::Allow
                                }
                                _ => {
                                    // Second queued update MUST be checked individually and refused!
                                    ResourceAuthorizerDecision::refuse("REVOKED", "Access revoked")
                                }
                            }
                        }
                    }),
            )
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let tok = token_for("alice", "client-a", "todo:read", NOW + 300);
        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(1),
                json!({
                    "notifications": {
                        "resourceSubscriptions": ["doc://shared/1", "doc://shared/2"],
                    },
                }),
                Some(&tok),
            ))
            .await
            .unwrap();
        let mut body = resp.into_body();
        assert_eq!(
            next_sse_json(&mut body).await.unwrap()["method"],
            "notifications/subscriptions/acknowledged"
        );

        // Publish 2 updates back-to-back while the first authorizer call is paused.
        server
            .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
            .unwrap();
        tokio::task::yield_now().await;
        server
            .notify_resource_updated("doc://shared/2", ResourceUpdateOptions::new())
            .unwrap();

        gate.notify_waiters();

        // Update #1 is delivered, update #2 is refused and triggers graceful complete!
        let f1 = next_sse_json(&mut body).await.unwrap();
        assert_eq!(f1["method"], "notifications/resources/updated");
        assert_eq!(f1["params"]["uri"], "doc://shared/1");

        let f2 = next_sse_json(&mut body).await.unwrap();
        assert_eq!(
            f2["result"]["resultType"], "complete",
            "update #2 must not be delivered under update #1's authorizer verdict: {f2}"
        );
        assert!(next_sse_json(&mut body).await.is_none());
        wait_for_slots(&server, 0).await;
        assert!(calls.load(Ordering::SeqCst) >= 3);
    }

    #[tokio::test]
    async fn http_authorizer_accepts_max_pending_events_burst_without_premature_overflow() {
        let server = McpServer::new(empty_registry(), "exact-burst", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1", "doc://shared/2"]))
            .with_resource_subscriptions(
                ResourceSubscriptionOptions::new()
                    .with_max_pending_events(2)
                    .with_authorizer(|_creds| async { ResourceAuthorizerDecision::Allow }),
            )
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let tok = token_for("alice", "client-a", "todo:read", NOW + 300);
        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(1),
                json!({
                    "notifications": {
                        "resourceSubscriptions": ["doc://shared/1", "doc://shared/2"],
                    },
                }),
                Some(&tok),
            ))
            .await
            .unwrap();
        let mut body = resp.into_body();
        assert_eq!(
            next_sse_json(&mut body).await.unwrap()["method"],
            "notifications/subscriptions/acknowledged"
        );

        // Two synchronous publications with `max_pending_events = 2` MUST BOTH succeed.
        server
            .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
            .unwrap();
        server
            .notify_resource_updated("doc://shared/2", ResourceUpdateOptions::new())
            .unwrap();

        let u1 = next_sse_json(&mut body)
            .await
            .expect("first update must not be dropped by premature overflow");
        assert_eq!(u1["params"]["uri"], "doc://shared/1");
        let u2 = next_sse_json(&mut body)
            .await
            .expect("second update must not be dropped by premature overflow");
        assert_eq!(u2["params"]["uri"], "doc://shared/2");
        assert_eq!(server.active_resource_subscription_slots(), 1);
        drop(body);
        wait_for_slots(&server, 0).await;
    }

    #[tokio::test]
    async fn credential_expiring_during_async_admission_is_refused() {
        use std::sync::atomic::AtomicI64;

        struct SteppableClock(Arc<AtomicI64>);
        impl afd::Clock for SteppableClock {
            fn now(&self) -> i64 {
                self.0.load(Ordering::SeqCst)
            }
        }

        let now_ms = Arc::new(AtomicI64::new(NOW * 1000));
        let now_for_hook = Arc::clone(&now_ms);
        let auth = authorization();
        // Credential has 1 second left when Step 1 begins, then expires during `can_subscribe`.
        let short_lived =
            Credentials::new(ISSUER, "alice", "client-a", RESOURCE, NOW - 10, NOW + 1)
                .with_scopes(["todo:read"]);

        let server = McpServer::new(empty_registry(), "expire-during-admit", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_resource_subscriptions(ResourceSubscriptionOptions::new().with_can_subscribe(
                move |_uri, _caller| {
                    let clock = Arc::clone(&now_for_hook);
                    async move {
                        clock.store((NOW + 5) * 1000, Ordering::SeqCst);
                        true
                    }
                },
            ))
            .unwrap()
            .with_clock(SteppableClock(Arc::clone(&now_ms)))
            .with_authorization(auth.clone());

        let svc = server.streamable_http_service(HttpOptions::default());
        let mut req = listen_http_request(
            json!(1),
            json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
        );
        auth.admit(req.extensions_mut(), short_lived);
        let resp = svc.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), 200);
        let body: Value =
            serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(
            body["error"]["code"],
            json!(-32602),
            "credential that expired during async admission must be refused: {body}"
        );
        assert_eq!(server.active_resource_subscription_slots(), 0);
    }

    #[tokio::test]
    async fn synchronous_panic_in_authorizer_admission_and_delivery_fails_closed() {
        // Admission synchronous panic -> -32603, reported to on_error.
        let errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let errors_c = Arc::clone(&errors);
        let server_admit = McpServer::new(empty_registry(), "sync-panic-authz-admit", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_resource_subscriptions(
                ResourceSubscriptionOptions::new()
                    .with_on_error(move |msg| errors_c.lock().unwrap().push(msg))
                    .with_authorizer(|_creds| {
                        panic!("sync admit authorizer boom");
                        #[allow(unreachable_code)]
                        async {
                            ResourceAuthorizerDecision::Allow
                        }
                    }),
            )
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let tok = token_for("alice", "client-a", "todo:read", NOW + 300);
        let svc = server_admit
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(1),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&tok),
            ))
            .await
            .unwrap();
        let body: Value =
            serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(body["error"]["code"], json!(-32603), "{body}");
        assert!(errors
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.contains("sync admit authorizer boom")));

        // Delivery synchronous panic -> graceful termination, reported to on_error, slot released.
        let deliv_errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let deliv_errors_c = Arc::clone(&deliv_errors);
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_c = Arc::clone(&calls);
        let server_deliv = McpServer::new(empty_registry(), "sync-panic-authz-deliv", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_resource_subscriptions(
                ResourceSubscriptionOptions::new()
                    .with_on_error(move |msg| deliv_errors_c.lock().unwrap().push(msg))
                    .with_authorizer(move |_creds| {
                        let n = calls_c.fetch_add(1, Ordering::SeqCst);
                        if n >= 1 {
                            panic!("sync delivery authorizer boom");
                        }
                        async { ResourceAuthorizerDecision::Allow }
                    }),
            )
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let svc2 = server_deliv
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp2 = svc2
            .oneshot(authed_listen_req(
                json!(2),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&tok),
            ))
            .await
            .unwrap();
        let mut body2 = resp2.into_body();
        assert_eq!(
            next_sse_json(&mut body2).await.unwrap()["method"],
            "notifications/subscriptions/acknowledged"
        );

        server_deliv
            .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
            .unwrap();
        let done = next_sse_json(&mut body2)
            .await
            .expect("sync panic in delivery authorizer must terminate stream gracefully");
        assert_eq!(done["result"]["resultType"], "complete");
        assert!(next_sse_json(&mut body2).await.is_none());
        wait_for_slots(&server_deliv, 0).await;
        assert!(deliv_errors
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.contains("sync delivery authorizer boom")));
    }

    #[tokio::test]
    async fn notify_resource_updated_from_non_tokio_thread_with_authorizer_succeeds() {
        let server = McpServer::new(empty_registry(), "non-tokio-publish", "1.0.0")
            .with_resources(ListedProvider::new(["doc://shared/1"]))
            .with_resource_subscriptions(
                ResourceSubscriptionOptions::new()
                    .with_authorizer(|_creds| async { ResourceAuthorizerDecision::Allow }),
            )
            .unwrap()
            .with_clock(fixed_clock(NOW * 1000))
            .with_authorization(authorization().with_required_scopes(["todo:read"]).unwrap());

        let tok = token_for("alice", "client-a", "todo:read", NOW + 300);
        let svc = server
            .authorized_http_service(HttpOptions::default())
            .unwrap();
        let resp = svc
            .oneshot(authed_listen_req(
                json!(1),
                json!({ "notifications": { "resourceSubscriptions": ["doc://shared/1"] } }),
                Some(&tok),
            ))
            .await
            .unwrap();
        let mut body = resp.into_body();
        assert_eq!(
            next_sse_json(&mut body).await.unwrap()["method"],
            "notifications/subscriptions/acknowledged"
        );

        // Publish from a plain OS thread with no entered Tokio runtime.
        let server_bg = server.clone();
        std::thread::spawn(move || {
            server_bg
                .notify_resource_updated("doc://shared/1", ResourceUpdateOptions::new())
                .unwrap();
        })
        .join()
        .expect("notify_resource_updated must not panic outside Tokio runtime");

        let upd = next_sse_json(&mut body).await.unwrap();
        assert_eq!(upd["method"], "notifications/resources/updated");
        assert_eq!(upd["params"]["uri"], "doc://shared/1");
        drop(body);
        wait_for_slots(&server, 0).await;
    }
}
