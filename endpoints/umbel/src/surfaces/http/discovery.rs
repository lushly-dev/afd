//! Public HTTP discovery routes for `auth.mode = "oauth"` (phase 7 specification, sections 4.2
//! and 4.3; D267):
//!
//! - `<http.path>/server-card` (`application/mcp-server-card+json`): configured on AFD's
//!   [`McpServer::with_server_card`](afd::server::McpServer::with_server_card); AFD renders and
//!   serves the card directly inside [`BearerLayer`](afd::server::auth::BearerLayer).
//! - `/.well-known/ai-catalog.json` (`application/ai-catalog+json`): served at the origin's root
//!   with the same CORS, caching, `Host` validation, and body limits as the Server Card.

#[cfg(feature = "auth")]
use std::fmt::Write as _;
#[cfg(feature = "auth")]
use std::net::Ipv6Addr;

#[cfg(feature = "auth")]
use afd::server::{
    SERVER_CARD_CACHE_CONTROL, SERVER_CARD_MEDIA_TYPE, ServerCard, ServerCardRepository,
};
#[cfg(feature = "auth")]
use axum::body::{Body, Bytes};
#[cfg(feature = "auth")]
use axum::extract::Request;
#[cfg(feature = "auth")]
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_EXPOSE_HEADERS, ALLOW, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG, HOST,
    IF_NONE_MATCH, X_CONTENT_TYPE_OPTIONS,
};
#[cfg(feature = "auth")]
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, Version};
#[cfg(feature = "auth")]
use axum::response::Response;
#[cfg(feature = "auth")]
use http_body_util::{BodyExt as _, LengthLimitError, Limited};
#[cfg(feature = "auth")]
use serde_json::json;
#[cfg(feature = "auth")]
use sha2::{Digest, Sha256};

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

#[cfg(feature = "auth")]
const CORS_ALLOW_METHODS: &str = "GET, HEAD, OPTIONS";
#[cfg(feature = "auth")]
const CORS_ALLOW_HEADERS: &str = "Content-Type, If-None-Match";
#[cfg(feature = "auth")]
const CORS_EXPOSE_HEADERS: &str = "ETag";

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
    bytes: Bytes,
    etag: String,
    etag_header: HeaderValue,
    content_length: HeaderValue,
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
        let bytes = Bytes::from(rendered);
        let etag = compute_etag(&bytes);
        let etag_header = HeaderValue::from_str(&etag).map_err(|err| {
            HostError::from(WorkspaceError::config_invalid(
                "discovery.catalog",
                format!("cannot encode AI Catalog ETag header: {err}"),
            ))
        })?;
        let content_length = HeaderValue::from_str(&bytes.len().to_string()).map_err(|err| {
            HostError::from(WorkspaceError::config_invalid(
                "discovery.catalog",
                format!("cannot encode AI Catalog Content-Length header: {err}"),
            ))
        })?;
        Ok(Self {
            bytes,
            etag,
            etag_header,
            content_length,
            allowed_hosts,
            max_body_bytes,
        })
    }

    /// Serve `GET`, `HEAD`, or `OPTIONS` for `/.well-known/ai-catalog.json`, enforcing `Host`
    /// validation and the request body size cap with the same headers and caching as the Server
    /// Card.
    pub(crate) async fn handle(&self, request: Request) -> Response {
        let (parts, body) = request.into_parts();
        if let Some(err) = reject_disallowed_host(
            parts.version,
            &parts.uri,
            &parts.headers,
            &self.allowed_hosts,
        ) {
            return err;
        }
        // Drain the request body up to the configured cap using typed `LengthLimitError`
        // (matching AFD's `reject_oversized_body` and layer 2).
        for value in parts.headers.get_all(CONTENT_LENGTH) {
            if let Ok(text) = value.to_str()
                && let Ok(len) = text.trim().parse::<u64>()
                && len > self.max_body_bytes as u64
            {
                return plain_error(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large\n");
            }
        }
        if let Err(err) = Limited::new(body, self.max_body_bytes).collect().await {
            if err.is::<LengthLimitError>() {
                return plain_error(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large\n");
            }
            return plain_error(
                StatusCode::BAD_REQUEST,
                "Bad Request: unreadable request body\n",
            );
        }
        self.respond(&parts.method, &parts.headers)
    }

    fn respond(&self, method: &Method, headers: &HeaderMap) -> Response {
        if method == Method::OPTIONS {
            let mut response = Response::new(Body::empty());
            *response.status_mut() = StatusCode::NO_CONTENT;
            apply_cors_headers(response.headers_mut());
            response.headers_mut().insert(
                CACHE_CONTROL,
                HeaderValue::from_static(SERVER_CARD_CACHE_CONTROL),
            );
            response
                .headers_mut()
                .insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            return response;
        }

        if method != Method::GET && method != Method::HEAD {
            let mut response = Response::new(Body::from("Method Not Allowed\n"));
            *response.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
            let hdrs = response.headers_mut();
            hdrs.insert(ALLOW, HeaderValue::from_static(CORS_ALLOW_METHODS));
            hdrs.insert(
                CONTENT_TYPE,
                HeaderValue::from_static("text/plain; charset=utf-8"),
            );
            hdrs.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            hdrs.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            return response;
        }

        let matched = headers
            .get_all(IF_NONE_MATCH)
            .iter()
            .any(|v| etag_matches_bytes(v.as_bytes(), &self.etag));

        if matched {
            let mut response = Response::new(Body::empty());
            *response.status_mut() = StatusCode::NOT_MODIFIED;
            let hdrs = response.headers_mut();
            hdrs.insert(ETAG, self.etag_header.clone());
            hdrs.insert(
                CACHE_CONTROL,
                HeaderValue::from_static(SERVER_CARD_CACHE_CONTROL),
            );
            hdrs.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            apply_cors_headers(hdrs);
            return response;
        }

        let body = if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(self.bytes.clone())
        };
        let mut response = Response::new(body);
        *response.status_mut() = StatusCode::OK;
        let hdrs = response.headers_mut();
        hdrs.insert(
            CONTENT_TYPE,
            HeaderValue::from_static(AI_CATALOG_MEDIA_TYPE),
        );
        hdrs.insert(CONTENT_LENGTH, self.content_length.clone());
        hdrs.insert(ETAG, self.etag_header.clone());
        hdrs.insert(
            CACHE_CONTROL,
            HeaderValue::from_static(SERVER_CARD_CACHE_CONTROL),
        );
        hdrs.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
        apply_cors_headers(hdrs);
        response
    }
}

#[cfg(feature = "auth")]
fn apply_cors_headers(headers: &mut HeaderMap) {
    headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    headers.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static(CORS_ALLOW_METHODS),
    );
    headers.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(CORS_ALLOW_HEADERS),
    );
    headers.insert(
        ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(CORS_EXPOSE_HEADERS),
    );
}

#[cfg(feature = "auth")]
fn compute_etag(body: &[u8]) -> String {
    let digest = Sha256::digest(body);
    let mut out = String::with_capacity(34);
    out.push('"');
    for byte in &digest[..16] {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out.push('"');
    out
}

/// Enforce `Host` / `:authority` validation matching AFD's Server Card rules (RFC 9112 §§3.2–3.2.2;
/// RFC 9113 §8.3.1). Error responses carry no CORS headers.
#[cfg(feature = "auth")]
fn reject_disallowed_host(
    version: Version,
    uri: &Uri,
    headers: &HeaderMap,
    allowed_hosts: &[String],
) -> Option<Response> {
    let (host, port) = match parse_request_host(version, uri, headers) {
        Ok(parsed) => parsed,
        Err((status, body)) => return Some(plain_error(status, body)),
    };
    if allowed_hosts.is_empty() {
        return Some(plain_error(
            StatusCode::FORBIDDEN,
            "Forbidden: Host header is not allowed\n",
        ));
    }
    let allowed = allowed_hosts.iter().any(|entry| {
        let Some((allowed_host, allowed_port)) = parse_allowed_host_entry(entry) else {
            return false;
        };
        allowed_host == host
            && match allowed_port {
                Some(expected) => port == Some(expected),
                None => true,
            }
    });
    if allowed {
        None
    } else {
        Some(plain_error(
            StatusCode::FORBIDDEN,
            "Forbidden: Host header is not allowed\n",
        ))
    }
}

#[cfg(feature = "auth")]
fn parse_request_host(
    version: Version,
    uri: &Uri,
    headers: &HeaderMap,
) -> Result<(String, Option<u16>), (StatusCode, &'static str)> {
    let mut host_headers = headers.get_all(HOST).iter();
    let host_header = if let Some(first) = host_headers.next() {
        if host_headers.next().is_some() {
            return Err((
                StatusCode::BAD_REQUEST,
                "Bad Request: multiple Host headers\n",
            ));
        }
        let host_str = first.to_str().map_err(|_| {
            (
                StatusCode::BAD_REQUEST,
                "Bad Request: Invalid Host header encoding\n",
            )
        })?;
        Some(parse_host_and_port(host_str)?)
    } else {
        None
    };

    let uri_authority = match uri.authority() {
        Some(authority) => Some(parse_host_and_port(authority.as_str())?),
        None => None,
    };

    if version == Version::HTTP_11 && host_header.is_none() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Bad Request: missing Host header\n",
        ));
    }

    match (host_header, uri_authority) {
        (Some(hdr), Some(auth)) => {
            if hdr != auth {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "Bad Request: Host header does not match target authority\n",
                ));
            }
            Ok(auth)
        }
        (Some(hdr), None) => Ok(hdr),
        (None, Some(auth)) => Ok(auth),
        (None, None) => Err((
            StatusCode::BAD_REQUEST,
            "Bad Request: missing Host header\n",
        )),
    }
}

#[cfg(feature = "auth")]
fn parse_host_and_port(raw: &str) -> Result<(String, Option<u16>), (StatusCode, &'static str)> {
    let invalid = (
        StatusCode::BAD_REQUEST,
        "Bad Request: Invalid Host header\n",
    );
    if raw.is_empty()
        || !raw.bytes().all(|b| b.is_ascii_graphic())
        || raw.contains(['@', '/', '?', '#'])
    {
        return Err(invalid);
    }
    let authority = axum::http::uri::Authority::try_from(raw).map_err(|_| invalid)?;
    if authority.as_str().contains('@') {
        return Err(invalid);
    }
    if raw.starts_with('[') {
        let close = raw.find(']').ok_or(invalid)?;
        let inner = &raw[1..close];
        let ipv6 = inner.parse::<Ipv6Addr>().map_err(|_| invalid)?;
        let after = &raw[close + 1..];
        let port = match after {
            "" => None,
            _ => {
                let port_str = after.strip_prefix(':').ok_or(invalid)?;
                Some(parse_strict_port(port_str).ok_or(invalid)?)
            }
        };
        return Ok((ipv6.to_string(), port));
    }
    if raw.contains(']') {
        return Err(invalid);
    }
    match raw.split_once(':') {
        Some((host, port_str)) => {
            if host.is_empty() || port_str.contains(':') {
                return Err(invalid);
            }
            let port = parse_strict_port(port_str).ok_or(invalid)?;
            Ok((host.to_ascii_lowercase(), Some(port)))
        }
        None => Ok((raw.to_ascii_lowercase(), None)),
    }
}

#[cfg(feature = "auth")]
fn parse_strict_port(port_str: &str) -> Option<u16> {
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    port_str.parse::<u16>().ok()
}

#[cfg(feature = "auth")]
fn parse_allowed_host_entry(entry: &str) -> Option<(String, Option<u16>)> {
    let entry = entry.trim();
    if entry.is_empty() {
        return None;
    }
    if let Ok(ipv6) = entry.parse::<Ipv6Addr>() {
        return Some((ipv6.to_string(), None));
    }
    parse_host_and_port(entry).ok()
}

#[cfg(feature = "auth")]
fn plain_error(status: StatusCode, body: &'static str) -> Response {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    let hdrs = response.headers_mut();
    hdrs.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    hdrs.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    hdrs.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response
}

/// Raw-byte RFC 9110 §13.1.2 weak comparison of `If-None-Match` against `etag` (matching AFD's
/// `card::etag_matches_bytes`), preserving valid matches even when another entity-tag in the same
/// header carries non-ASCII `obs-text` bytes (`0x80..=0xFF`).
#[cfg(feature = "auth")]
fn etag_matches_bytes(if_none_match: &[u8], etag: &str) -> bool {
    let trimmed = trim_http_ows(if_none_match);
    if trimmed.is_empty() {
        return false;
    }
    if trimmed == b"*" {
        return true;
    }
    let target = strip_weak_prefix_bytes(etag.as_bytes());
    if !is_quoted_etag_bytes(target) {
        return false;
    }
    split_comma_outside_quotes_bytes(trimmed).any(|candidate| {
        let candidate = trim_http_ows(candidate);
        let bare = strip_weak_prefix_bytes(candidate);
        is_quoted_etag_bytes(bare) && bare == target
    })
}

#[cfg(feature = "auth")]
fn trim_http_ows(mut bytes: &[u8]) -> &[u8] {
    while let Some((&first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    while let Some((&last, rest)) = bytes.split_last() {
        if last.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

#[cfg(feature = "auth")]
fn strip_weak_prefix_bytes(tag: &[u8]) -> &[u8] {
    tag.strip_prefix(b"W/").unwrap_or(tag)
}

#[cfg(feature = "auth")]
fn is_quoted_etag_bytes(tag: &[u8]) -> bool {
    tag.len() >= 2
        && tag[0] == b'"'
        && tag[tag.len() - 1] == b'"'
        && !tag[1..tag.len() - 1].contains(&b'"')
}

#[cfg(feature = "auth")]
fn split_comma_outside_quotes_bytes(input: &[u8]) -> impl Iterator<Item = &[u8]> {
    let mut in_quotes = false;
    input.split(move |&byte| {
        if byte == b'"' {
            in_quotes = !in_quotes;
            false
        } else {
            byte == b',' && !in_quotes
        }
    })
}

#[cfg(all(test, feature = "auth"))]
mod tests {
    use super::*;
    use axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN;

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
        raw_header.extend_from_slice(catalog.etag.as_bytes());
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
}
