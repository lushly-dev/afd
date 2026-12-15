//! Public HTTP discovery routes for `auth.mode = "oauth"` (phase 7 specification, sections 4.2
//! and 4.3; D267):
//!
//! - `<http.path>/server-card` (`application/mcp-server-card+json`): configured on AFD's
//!   [`McpServer::with_server_card`](afd::server::McpServer::with_server_card); AFD renders and
//!   serves the card directly inside [`BearerLayer`](afd::server::auth::BearerLayer).
//! - `/.well-known/ai-catalog.json` (`application/ai-catalog+json`): served at the origin's root
//!   with the same CORS, caching, `Host` validation, and body limits as the Server Card.

#[cfg(feature = "auth")]
use afd::server::{
    PublicDocument, SERVER_CARD_MEDIA_TYPE, ServerCard, ServerCardRepository,
    reject_disallowed_host_strict, reject_oversized_body,
};
#[cfg(feature = "auth")]
use axum::body::Body;
#[cfg(feature = "auth")]
use axum::extract::Request;
#[cfg(feature = "auth")]
use axum::response::Response;
#[cfg(feature = "auth")]
use serde_json::json;

#[cfg(feature = "auth")]
use crate::host::HostError;
#[cfg(feature = "auth")]
use crate::workspace::WorkspaceError;

/// Reverse-DNS registry and Server Card name for Umbel (phase 7 spec, sections 4.1 and 4.2).
#[cfg(feature = "auth")]
pub(crate) const SERVER_CARD_NAME: &str = "io.github.lushly-dev/umbel";
/// Human-readable title shared by the Server Card and `server.json`.
#[cfg(feature = "auth")]
pub(crate) const SERVER_CARD_TITLE: &str = "AFD Umbel";
/// Fixed description shared by the Server Card, `server.json`, and the Containerfile label.
#[cfg(feature = "auth")]
pub(crate) const SERVER_CARD_DESCRIPTION: &str =
    "AFD Umbel first-party binary with the seven first-party plugins compiled in";
/// Repository hosting source for the Server Card and `server.json`.
#[cfg(feature = "auth")]
pub(crate) const SERVER_CARD_REPO_SOURCE: &str = "github";
/// Repository URL for the Server Card and `server.json`.
#[cfg(feature = "auth")]
pub(crate) const SERVER_CARD_REPO_URL: &str = "https://github.com/lushly-dev/afd";
/// Monorepo subfolder for the Server Card and `server.json`.
#[cfg(feature = "auth")]
pub(crate) const SERVER_CARD_REPO_SUBFOLDER: &str = "endpoints/umbel";

/// Path of the AI Catalog document at the origin's root (phase 7 spec, section 4.3).
#[cfg(feature = "auth")]
pub(crate) const AI_CATALOG_PATH: &str = "/.well-known/ai-catalog.json";
/// Media type of the AI Catalog document (phase 7 spec, section 4.3).
#[cfg(feature = "auth")]
pub(crate) const AI_CATALOG_MEDIA_TYPE: &str = "application/ai-catalog+json";
/// AI Catalog specification version (one constant until 1.0 is published; section 4.3).
#[cfg(feature = "auth")]
pub(crate) const AI_CATALOG_SPEC_VERSION: &str = "0.9";
/// URN identifier of Umbel's entry in the AI Catalog (section 4.3).
#[cfg(feature = "auth")]
pub(crate) const AI_CATALOG_IDENTIFIER: &str = "urn:air:lushly-dev:umbel:mcp";

/// Build Umbel's AFD [`ServerCard`] for `public_url` (`http.public_url`).
///
/// Leaves `version` and `supportedProtocolVersions` unset so AFD's `McpServer::with_server_card`
/// fills `version` from `serverInfo.version` and `supportedProtocolVersions` from the server's
/// negotiated MCP protocol versions.
#[cfg(feature = "auth")]
pub(crate) fn build_server_card(public_url: &str) -> Result<ServerCard, HostError> {
    let repo = ServerCardRepository::new(SERVER_CARD_REPO_SOURCE, SERVER_CARD_REPO_URL)
        .and_then(|repo| repo.with_subfolder(SERVER_CARD_REPO_SUBFOLDER))
        .map_err(|err| {
            HostError::from(WorkspaceError::config_invalid(
                "discovery.server_card",
                format!("cannot construct Server Card repository metadata: {err}"),
            ))
        })?;
    ServerCard::new(SERVER_CARD_NAME, SERVER_CARD_DESCRIPTION, public_url)
        .and_then(|card| card.with_title(SERVER_CARD_TITLE))
        .map(|card| card.with_repository(repo))
        .map_err(|err| {
            HostError::from(WorkspaceError::config_invalid(
                "http.public_url",
                format!("cannot serve Server Card: {err}"),
            ))
        })
}

/// Pre-rendered `/.well-known/ai-catalog.json` document (phase 7 spec, section 4.3).
#[cfg(feature = "auth")]
#[derive(Clone)]
pub(crate) struct AiCatalog {
    document: PublicDocument,
    allowed_hosts: Vec<String>,
    max_body_bytes: usize,
}

#[cfg(feature = "auth")]
impl AiCatalog {
    /// Construct the single-entry AI Catalog pointing at `<public_url>/server-card`.
    ///
    /// # Errors
    /// `WORKSPACE_CONFIG_INVALID` if serializing the document or its HTTP headers fails.
    pub(crate) fn new(
        public_url: &str,
        allowed_hosts: Vec<String>,
        max_body_bytes: usize,
    ) -> Result<Self, HostError> {
        let card_url = format!("{}/server-card", public_url.trim_end_matches('/'));
        let payload = json!({
            "specVersion": AI_CATALOG_SPEC_VERSION,
            "entries": [
                {
                    "identifier": AI_CATALOG_IDENTIFIER,
                    "type": SERVER_CARD_MEDIA_TYPE,
                    "url": card_url,
                }
            ]
        });
        let mut rendered = serde_json::to_string_pretty(&payload).map_err(|err| {
            HostError::from(WorkspaceError::config_invalid(
                "discovery.catalog",
                format!("cannot render AI Catalog JSON: {err}"),
            ))
        })?;
        rendered.push('\n');
        let document = PublicDocument::new(rendered, AI_CATALOG_MEDIA_TYPE).map_err(|err| {
            HostError::from(WorkspaceError::config_invalid(
                "discovery.catalog",
                format!("cannot prepare AI Catalog document: {err}"),
            ))
        })?;
        Ok(Self {
            document,
            allowed_hosts,
            max_body_bytes,
        })
    }

    /// Serve `GET`, `HEAD`, or `OPTIONS` for `/.well-known/ai-catalog.json`, enforcing strict
    /// `Host` validation (failing closed on an empty `allowed_hosts` list in Umbel OAuth mode)
    /// and the request body size cap with the same headers and caching as the Server Card.
    pub(crate) async fn handle(&self, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        if let Some(err) = reject_disallowed_host_strict(
            parts.version,
            &parts.uri,
            &parts.headers,
            &self.allowed_hosts,
        ) {
            return err.map(Body::new);
        }
        if let Some(err) = reject_oversized_body(&parts.headers, body, self.max_body_bytes).await {
            return err.map(Body::new);
        }
        self.document
            .respond(&parts.method, &parts.headers)
            .map(Body::new)
    }
}

#[cfg(all(test, feature = "auth"))]
mod tests {
    use super::*;
    use axum::http::header::{ACCESS_CONTROL_ALLOW_ORIGIN, HOST, IF_NONE_MATCH};
    use axum::http::{HeaderValue, Method, StatusCode, Version};

    fn catalog_with_hosts(hosts: &[&str], cap: usize) -> AiCatalog {
        match AiCatalog::new(
            "https://[::1]/mcp",
            hosts.iter().map(|h| (*h).to_owned()).collect(),
            cap,
        ) {
            Ok(catalog) => catalog,
            Err(err) => panic!("catalog init failed: {err}"),
        }
    }

    fn build_request(builder: axum::http::request::Builder, body: Body) -> Request {
        match builder.body(body) {
            Ok(req) => req,
            Err(err) => panic!("request build failed: {err}"),
        }
    }

    #[tokio::test]
    async fn host_validation_covers_ipv6_missing_repeated_malformed_and_conflicting() {
        let catalog = catalog_with_hosts(&["[::1]", "Example.Test:8443"], 1024);

        // Valid IPv6 (case/compression normalized) and case-insensitive host with matching port.
        for host in ["[::1]", "[0:0:0:0:0:0:0:1]:9443", "example.test:8443"] {
            let req = build_request(
                Request::builder()
                    .method(Method::GET)
                    .uri(AI_CATALOG_PATH)
                    .header(HOST, host),
                Body::empty(),
            );
            let resp = catalog.handle(req).await;
            assert_eq!(
                resp.status(),
                StatusCode::OK,
                "expected 200 for Host {host}"
            );
        }

        // Wrong port on port-pinned allowlist entry -> 403, no CORS.
        let wrong_port = build_request(
            Request::builder()
                .method(Method::GET)
                .uri(AI_CATALOG_PATH)
                .header(HOST, "example.test:9443"),
            Body::empty(),
        );
        let resp = catalog.handle(wrong_port).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert!(resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // Missing Host on HTTP/1.1 -> 400, no CORS.
        let missing = build_request(
            Request::builder()
                .version(Version::HTTP_11)
                .method(Method::GET)
                .uri(AI_CATALOG_PATH),
            Body::empty(),
        );
        let resp = catalog.handle(missing).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // Repeated Host headers -> 400, no CORS.
        let repeated = build_request(
            Request::builder()
                .method(Method::GET)
                .uri(AI_CATALOG_PATH)
                .header(HOST, "[::1]")
                .header(HOST, "[::1]"),
            Body::empty(),
        );
        let resp = catalog.handle(repeated).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // Conflicting Host header vs absolute-form target authority -> 400, no CORS.
        let conflicting = build_request(
            Request::builder()
                .method(Method::GET)
                .uri("https://example.test:8443/.well-known/ai-catalog.json")
                .header(HOST, "[::1]"),
            Body::empty(),
        );
        let resp = catalog.handle(conflicting).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // Malformed Host (userinfo) -> 400, no CORS.
        let malformed = build_request(
            Request::builder()
                .method(Method::GET)
                .uri(AI_CATALOG_PATH)
                .header(HOST, "user@[::1]"),
            Body::empty(),
        );
        let resp = catalog.handle(malformed).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    }

    #[tokio::test]
    async fn obs_text_if_none_match_and_streamed_body_cap_match_server_card() {
        let catalog = catalog_with_hosts(&["127.0.0.1"], 16);

        // Non-UTF-8 obs-text tag alongside a matching weak ETag -> 304 Not Modified.
        let mut raw_header = b"\"obs-\xff-tag\", W/".to_vec();
        raw_header.extend_from_slice(catalog.document.etag().as_bytes());
        let etag_val = match HeaderValue::from_bytes(&raw_header) {
            Ok(v) => v,
            Err(err) => panic!("invalid header bytes: {err}"),
        };
        let req = build_request(
            Request::builder()
                .method(Method::GET)
                .uri(AI_CATALOG_PATH)
                .header(HOST, "127.0.0.1")
                .header(IF_NONE_MATCH, etag_val),
            Body::empty(),
        );
        let resp = catalog.handle(req).await;
        assert_eq!(resp.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN),
            Some(&HeaderValue::from_static("*"))
        );

        // Oversized body without Content-Length -> 413 via typed LengthLimitError, no CORS.
        let req = build_request(
            Request::builder()
                .method(Method::GET)
                .uri(AI_CATALOG_PATH)
                .header(HOST, "127.0.0.1"),
            Body::from(vec![b'x'; 32]),
        );
        let resp = catalog.handle(req).await;
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert!(resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    }

    #[tokio::test]
    async fn empty_allowed_hosts_fails_closed_in_oauth_mode() {
        let catalog = catalog_with_hosts(&[], 1024);

        // Syntactically valid Host still fails closed with 403 and no CORS when allowlist is empty.
        let req = build_request(
            Request::builder()
                .method(Method::GET)
                .uri(AI_CATALOG_PATH)
                .header(HOST, "127.0.0.1"),
            Body::empty(),
        );
        let resp = catalog.handle(req).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert!(resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());

        // Missing Host on HTTP/1.1 still reports 400 before checking the empty allowlist.
        let req = build_request(
            Request::builder()
                .version(Version::HTTP_11)
                .method(Method::GET)
                .uri(AI_CATALOG_PATH),
            Body::empty(),
        );
        let resp = catalog.handle(req).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(resp.headers().get(ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
    }
}
