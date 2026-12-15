//! MCP Server Card (`spec/server-card.md`, SEP-2127, `server-card` profile `1.0`) and shared
//! public-document HTTP helpers.
//!
//! Opt-in and off by default. Configure a [`ServerCard`] on [`McpServer::with_server_card`] to
//! serve `GET`, `HEAD`, and `OPTIONS` at `<mcp-path>/server-card` with
//! `application/mcp-server-card+json`, CORS headers (`Access-Control-Allow-Origin: *`),
//! `Cache-Control: public, max-age=3600`, a deterministic SHA-256 `ETag`, and `304 Not Modified`
//! on matching `If-None-Match` headers.
//!
//! Sibling public discovery routes (such as `/.well-known/ai-catalog.json`) can reuse
//! [`PublicDocument`], [`reject_disallowed_host`], [`reject_disallowed_host_strict`],
//! [`reject_oversized_body`], [`compute_etag`], [`etag_matches`], [`etag_matches_bytes`],
//! [`apply_public_cors_headers`], and [`plain_text_error`].
//!
//! [`McpServer::with_server_card`]: super::McpServer::with_server_card

use std::error::Error as StdError;
use std::fmt::Write as _;
use std::net::Ipv6Addr;

use bytes::Bytes;
use http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_EXPOSE_HEADERS, ALLOW, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, ETAG, HOST,
    IF_NONE_MATCH, X_CONTENT_TYPE_OPTIONS,
};
use http::{HeaderMap, HeaderValue, Method, Response, StatusCode, Uri, Version};
use http_body::Body;
use http_body_util::{BodyExt as _, Full, LengthLimitError, Limited};
use rmcp::model::ProtocolVersion;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::ServerError;

/// The SEP-2127 v1 Server Card JSON Schema URL emitted in `$schema`.
pub const SERVER_CARD_SCHEMA_URL: &str =
    "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";

/// Media type of an MCP Server Card response (`spec/server-card.md`, SC3).
pub const SERVER_CARD_MEDIA_TYPE: &str = "application/mcp-server-card+json";

/// `Cache-Control` header sent on Server Card responses (`spec/server-card.md`, SC5).
pub const SERVER_CARD_CACHE_CONTROL: &str = "public, max-age=3600";

const CORS_ALLOW_METHODS: &str = "GET, HEAD, OPTIONS";
const CORS_ALLOW_HEADERS: &str = "Content-Type, If-None-Match";
const CORS_EXPOSE_HEADERS: &str = "ETag";
const MAX_NAME_CHARS: usize = 200;
const MIN_NAME_CHARS: usize = 3;
const MAX_DESCRIPTION_CHARS: usize = 100;
const MAX_TITLE_CHARS: usize = 100;
const MAX_VERSION_CHARS: usize = 255;

/// Optional repository metadata included in a [`ServerCard`] (`spec/server-card.md`, SC2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerCardRepository {
    source: String,
    url: String,
    id: Option<String>,
    subfolder: Option<String>,
}

impl ServerCardRepository {
    /// Construct repository metadata with its hosting `source` (for example `"github"`) and
    /// browsing/clone `url` (`http://` or `https://`).
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidServerCard`] when `source` is blank or `url` is not a valid
    /// `http` or `https` URI.
    pub fn new(source: impl Into<String>, url: impl Into<String>) -> Result<Self, ServerError> {
        let source = source.into();
        let url = url.into();
        if source.trim().is_empty() {
            return Err(ServerError::InvalidServerCard(
                "[AFD] server card repository source must not be empty".to_owned(),
            ));
        }
        validate_http_uri("repository url", &url)?;
        Ok(Self {
            source,
            url,
            id: None,
            subfolder: None,
        })
    }

    /// Set the hosting service's immutable repository identifier.
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidServerCard`] when `id` is empty or whitespace-only.
    pub fn with_id(mut self, id: impl Into<String>) -> Result<Self, ServerError> {
        let id = id.into();
        if id.trim().is_empty() {
            return Err(ServerError::InvalidServerCard(
                "[AFD] server card repository id must not be empty".to_owned(),
            ));
        }
        self.id = Some(id);
        Ok(self)
    }

    /// Set the clean relative subfolder path inside a monorepo (for example `"endpoints/umbel"`).
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidServerCard`] when `subfolder` is blank, absolute, contains
    /// backslashes, or traverses parent directories (`..`).
    pub fn with_subfolder(mut self, subfolder: impl Into<String>) -> Result<Self, ServerError> {
        let subfolder = subfolder.into();
        if subfolder.trim().is_empty()
            || subfolder.starts_with('/')
            || subfolder.contains('\\')
            || subfolder
                .split('/')
                .any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return Err(ServerError::InvalidServerCard(format!(
                "[AFD] server card repository subfolder {subfolder:?} must be a clean relative path"
            )));
        }
        self.subfolder = Some(subfolder);
        Ok(self)
    }

    /// Hosting service identifier (for example `"github"`).
    #[must_use]
    pub fn source(&self) -> &str {
        &self.source
    }

    /// Repository URL.
    #[must_use]
    pub fn url(&self) -> &str {
        &self.url
    }

    /// Optional repository identifier from the hosting service.
    #[must_use]
    pub fn id(&self) -> Option<&str> {
        self.id.as_deref()
    }

    /// Optional monorepo subfolder path.
    #[must_use]
    pub fn subfolder(&self) -> Option<&str> {
        self.subfolder.as_deref()
    }

    fn to_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("source".to_owned(), Value::String(self.source.clone()));
        obj.insert("url".to_owned(), Value::String(self.url.clone()));
        if let Some(id) = &self.id {
            obj.insert("id".to_owned(), Value::String(id.clone()));
        }
        if let Some(subfolder) = &self.subfolder {
            obj.insert("subfolder".to_owned(), Value::String(subfolder.clone()));
        }
        Value::Object(obj)
    }
}

/// Configuration for an opt-in MCP Server Card (`spec/server-card.md`, SEP-2127).
///
/// Validated at construction so an invalid card can never be served. Attach it to an
/// [`McpServer`](super::McpServer) with
/// [`McpServer::with_server_card`](super::McpServer::with_server_card).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerCard {
    name: String,
    description: String,
    remote_url: String,
    path: String,
    version: Option<String>,
    title: Option<String>,
    repository: Option<ServerCardRepository>,
    website_url: Option<String>,
    supported_protocol_versions: Option<Vec<String>>,
}

impl ServerCard {
    /// Construct a validated [`ServerCard`] with its reverse-DNS `name` (`namespace/server`),
    /// human-readable `description` (1 to 100 characters), and public Streamable HTTP `remote_url`
    /// (for example `"https://umbel.example.com/mcp"`).
    ///
    /// When [`Self::with_version`] is not called before attaching the card to an
    /// [`McpServer`](super::McpServer), the server fills `version` from its `serverInfo.version`.
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidServerCard`] when `name`, `description`, or `remote_url`
    /// violates `spec/server-card.md` (SC2).
    pub fn new(
        name: impl Into<String>,
        description: impl Into<String>,
        remote_url: impl Into<String>,
    ) -> Result<Self, ServerError> {
        let name = name.into();
        let description = description.into();
        let remote_url = remote_url.into();

        validate_name(&name)?;
        validate_description(&description)?;
        let path = validate_remote_url_and_derive_path(&remote_url)?;

        Ok(Self {
            name,
            description,
            remote_url,
            path,
            version: None,
            title: None,
            repository: None,
            website_url: None,
            supported_protocol_versions: None,
        })
    }

    /// Set the card's `version` string explicitly. Pass `""` to omit version disclosure while
    /// still satisfying SEP-2127's required `version: string` field.
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidServerCard`] when `version` exceeds 255 characters or is a
    /// version range (for example `"^1.2.3"`, `"~1.2.3"`, `">=1.0.0"`, `"1.x"`, `"1.*"`).
    pub fn with_version(mut self, version: impl Into<String>) -> Result<Self, ServerError> {
        let version = version.into();
        validate_version(&version)?;
        self.version = Some(version);
        Ok(self)
    }

    /// Set an optional human-readable display `title` (1 to 100 characters).
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidServerCard`] when `title` is empty, whitespace-only, or
    /// longer than 100 characters.
    pub fn with_title(mut self, title: impl Into<String>) -> Result<Self, ServerError> {
        let title = title.into();
        validate_title(&title)?;
        self.title = Some(title);
        Ok(self)
    }

    /// Set optional source repository metadata.
    #[must_use]
    pub fn with_repository(mut self, repository: ServerCardRepository) -> Self {
        self.repository = Some(repository);
        self
    }

    /// Set an optional homepage or documentation URL (`http://` or `https://`).
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidServerCard`] when `url` is not a valid `http` or `https` URI.
    pub fn with_website_url(mut self, url: impl Into<String>) -> Result<Self, ServerError> {
        let url = url.into();
        validate_http_uri("websiteUrl", &url)?;
        self.website_url = Some(url);
        Ok(self)
    }

    /// Override the `supportedProtocolVersions` advertised on the Streamable HTTP remote.
    ///
    /// When unset, attaching the card to an [`McpServer`](super::McpServer) populates this field
    /// from the server's negotiated protocol versions (`server/discover`'s `supportedVersions`).
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidServerCard`] when the list is empty, contains blank or
    /// duplicate protocol versions, or names a version this server cannot negotiate.
    pub fn with_supported_protocol_versions<I, S>(
        mut self,
        versions: I,
    ) -> Result<Self, ServerError>
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut out = Vec::new();
        for version in versions {
            let version = version.into();
            if version.is_empty() || !version.bytes().all(|b| b.is_ascii_graphic()) {
                return Err(ServerError::InvalidServerCard(format!(
                    "[AFD] server card protocol version {version:?} must be non-empty visible ASCII"
                )));
            }
            if !ProtocolVersion::KNOWN_VERSIONS
                .iter()
                .any(|known| known.as_str() == version)
            {
                return Err(ServerError::InvalidServerCard(format!(
                    "[AFD] server card protocol version {version:?} is not supported by this server"
                )));
            }
            if out.contains(&version) {
                return Err(ServerError::InvalidServerCard(format!(
                    "[AFD] server card protocol version {version:?} is listed more than once"
                )));
            }
            out.push(version);
        }
        if out.is_empty() {
            return Err(ServerError::InvalidServerCard(
                "[AFD] server card supportedProtocolVersions must not be empty".to_owned(),
            ));
        }
        self.supported_protocol_versions = Some(out);
        Ok(self)
    }

    /// Reverse-DNS server name (`namespace/server`).
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Human-readable server description.
    #[must_use]
    pub fn description(&self) -> &str {
        &self.description
    }

    /// Configured version string, or `None` if defaulting to the server's `serverInfo.version`.
    #[must_use]
    pub fn version(&self) -> Option<&str> {
        self.version.as_deref()
    }

    /// Optional display title.
    #[must_use]
    pub fn title(&self) -> Option<&str> {
        self.title.as_deref()
    }

    /// Public Streamable HTTP endpoint URL advertised in `remotes[0].url`.
    #[must_use]
    pub fn remote_url(&self) -> &str {
        &self.remote_url
    }

    /// HTTP route path at which this card is served (`<mcp-path>/server-card`).
    #[must_use]
    pub fn path(&self) -> &str {
        &self.path
    }

    /// Optional repository metadata.
    #[must_use]
    pub fn repository(&self) -> Option<&ServerCardRepository> {
        self.repository.as_ref()
    }

    /// Optional website URL.
    #[must_use]
    pub fn website_url(&self) -> Option<&str> {
        self.website_url.as_deref()
    }

    /// MCP protocol versions advertised in `remotes[0].supportedProtocolVersions`, or `None` if
    /// defaulting to the server's negotiated protocol versions.
    #[must_use]
    pub fn supported_protocol_versions(&self) -> Option<&[String]> {
        self.supported_protocol_versions.as_deref()
    }

    /// Render the card as a JSON value matching SEP-2127 (`spec/schema/server-card.schema.json`).
    /// If `version` was not set on this card, `""` is used; when attached to an [`McpServer`],
    /// [`McpServer::server_card`] already carries the resolved `serverInfo.version`.
    ///
    /// [`McpServer`]: super::McpServer
    /// [`McpServer::server_card`]: super::McpServer::server_card
    #[must_use]
    pub fn to_json(&self) -> Value {
        let mut obj = Map::new();
        obj.insert(
            "$schema".to_owned(),
            Value::String(SERVER_CARD_SCHEMA_URL.to_owned()),
        );
        obj.insert("name".to_owned(), Value::String(self.name.clone()));
        if let Some(title) = &self.title {
            obj.insert("title".to_owned(), Value::String(title.clone()));
        }
        obj.insert(
            "description".to_owned(),
            Value::String(self.description.clone()),
        );
        obj.insert(
            "version".to_owned(),
            Value::String(self.version.clone().unwrap_or_default()),
        );
        if let Some(website_url) = &self.website_url {
            obj.insert("websiteUrl".to_owned(), Value::String(website_url.clone()));
        }
        if let Some(repository) = &self.repository {
            obj.insert("repository".to_owned(), repository.to_json());
        }
        let mut remote = Map::new();
        remote.insert(
            "type".to_owned(),
            Value::String("streamable-http".to_owned()),
        );
        remote.insert("url".to_owned(), Value::String(self.remote_url.clone()));
        let versions: Vec<Value> = match &self.supported_protocol_versions {
            Some(versions) => versions.iter().cloned().map(Value::String).collect(),
            None => ProtocolVersion::KNOWN_VERSIONS
                .iter()
                .map(|v| Value::String(v.as_str().to_owned()))
                .collect(),
        };
        remote.insert(
            "supportedProtocolVersions".to_owned(),
            Value::Array(versions),
        );
        obj.insert(
            "remotes".to_owned(),
            Value::Array(vec![Value::Object(remote)]),
        );
        Value::Object(obj)
    }

    /// Serialize the card to deterministic pretty-printed UTF-8 JSON with a trailing newline.
    #[must_use]
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut json =
            serde_json::to_string_pretty(&self.to_json()).expect("ServerCard JSON is infallible");
        json.push('\n');
        json.into_bytes()
    }

    /// Compute the strong `ETag` (`"<first 32 lowercase hex chars of SHA-256>"`) over
    /// [`Self::to_bytes`].
    #[must_use]
    pub fn etag(&self) -> String {
        compute_etag(&self.to_bytes())
    }

    /// Resolve an unset `version` and `supportedProtocolVersions` from the server's own metadata,
    /// validate every configured protocol version against `negotiated_versions`, and freeze the
    /// serialized bytes and headers for zero-allocation serving.
    pub(crate) fn prepare(
        mut self,
        fallback_version: &str,
        negotiated_versions: &[String],
    ) -> Result<PreparedServerCard, ServerError> {
        if self.version.is_none() {
            validate_version(fallback_version)?;
            self.version = Some(fallback_version.to_owned());
        }
        match &self.supported_protocol_versions {
            Some(configured) => {
                for version in configured {
                    if !negotiated_versions.iter().any(|v| v == version) {
                        return Err(ServerError::InvalidServerCard(format!(
                            "[AFD] server card protocol version {version:?} is not negotiated by this server"
                        )));
                    }
                }
            }
            None => {
                if negotiated_versions.is_empty() {
                    return Err(ServerError::InvalidServerCard(
                        "[AFD] server negotiates no MCP protocol versions for server card"
                            .to_owned(),
                    ));
                }
                self.supported_protocol_versions = Some(negotiated_versions.to_vec());
            }
        }
        let document = PublicDocument::new(self.to_bytes(), SERVER_CARD_MEDIA_TYPE)?;
        Ok(PreparedServerCard {
            card: self,
            document,
        })
    }
}

/// Pre-serialized static public HTTP document (`GET`, `HEAD`, `OPTIONS`) with a deterministic
/// strong SHA-256 `ETag`, `304 Not Modified` handling, `Cache-Control`,
/// `X-Content-Type-Options: nosniff`, and public read-only CORS headers.
///
/// Used internally by [`ServerCard`] and exported for sibling public discovery routes such as
/// `/.well-known/ai-catalog.json`. Callers MUST enforce `Host` validation
/// ([`reject_disallowed_host`] or [`reject_disallowed_host_strict`]) and request body caps
/// ([`reject_oversized_body`]) before calling [`Self::respond`].
#[derive(Debug, Clone)]
pub struct PublicDocument {
    bytes: Bytes,
    media_type: HeaderValue,
    cache_control: HeaderValue,
    etag: String,
    etag_header: HeaderValue,
    content_length: HeaderValue,
}

impl PublicDocument {
    /// Construct a pre-serialized public document with `media_type` and the default
    /// [`SERVER_CARD_CACHE_CONTROL`] (`public, max-age=3600`) caching policy.
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidPublicDocument`] when `media_type` is empty, has leading or
    /// trailing whitespace, or is not a valid HTTP header value.
    pub fn new(bytes: impl Into<Bytes>, media_type: &str) -> Result<Self, ServerError> {
        let media_type = parse_public_header_value("media type", media_type)?;
        let bytes = bytes.into();
        let etag = compute_etag(&bytes);
        let etag_header = HeaderValue::from_str(&etag).expect("hex ETag is valid ASCII");
        let content_length =
            HeaderValue::from_str(&bytes.len().to_string()).expect("length is valid ASCII");
        Ok(Self {
            bytes,
            media_type,
            cache_control: HeaderValue::from_static(SERVER_CARD_CACHE_CONTROL),
            etag,
            etag_header,
            content_length,
        })
    }

    /// Override the `Cache-Control` header value sent on `200`, `204`, and `304` responses.
    ///
    /// # Errors
    /// Returns [`ServerError::InvalidPublicDocument`] when `cache_control` is empty, has leading
    /// or trailing whitespace, or is not a valid HTTP header value.
    pub fn with_cache_control(mut self, cache_control: &str) -> Result<Self, ServerError> {
        self.cache_control = parse_public_header_value("Cache-Control", cache_control)?;
        Ok(self)
    }

    /// Raw document bytes returned on `200 OK` `GET` responses.
    #[must_use]
    pub fn bytes(&self) -> &Bytes {
        &self.bytes
    }

    /// Strong `ETag` (`"<first 32 lowercase hex chars of SHA-256>"`) of [`Self::bytes`].
    #[must_use]
    pub fn etag(&self) -> &str {
        &self.etag
    }

    /// `Content-Type` header value returned on `200 OK` responses.
    #[must_use]
    pub fn media_type(&self) -> &str {
        self.media_type
            .to_str()
            .expect("validated ASCII header value")
    }

    /// `Cache-Control` header value returned on `200`, `204`, and `304` responses.
    #[must_use]
    pub fn cache_control(&self) -> &str {
        self.cache_control
            .to_str()
            .expect("validated ASCII header value")
    }

    /// Build the HTTP response for `method` and `headers` (`spec/server-card.md`, SC3 to SC5).
    ///
    /// - `OPTIONS` returns `204 No Content` with CORS headers, `Cache-Control`, and `nosniff`.
    /// - Methods other than `GET`, `HEAD`, and `OPTIONS` return `405 Method Not Allowed` with
    ///   `Allow: GET, HEAD, OPTIONS`, `Cache-Control: no-store`, and no CORS headers.
    /// - `GET` and `HEAD` return `304 Not Modified` when any `If-None-Match` header matches
    ///   [`Self::etag`] under [`etag_matches_bytes`], or `200 OK` with `Content-Type`,
    ///   `Content-Length`, `ETag`, `Cache-Control`, `nosniff`, and CORS headers (with an empty
    ///   body for `HEAD`).
    ///
    /// Callers MUST enforce `Host` validation ([`reject_disallowed_host`] or
    /// [`reject_disallowed_host_strict`]) and request body size limits
    /// ([`reject_oversized_body`]) before calling this.
    #[must_use]
    pub fn respond(&self, method: &Method, headers: &HeaderMap) -> Response<Full<Bytes>> {
        if method == Method::OPTIONS {
            let mut response = Response::new(Full::new(Bytes::new()));
            *response.status_mut() = StatusCode::NO_CONTENT;
            apply_public_cors_headers(response.headers_mut());
            response
                .headers_mut()
                .insert(CACHE_CONTROL, self.cache_control.clone());
            response
                .headers_mut()
                .insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            return response;
        }

        if method != Method::GET && method != Method::HEAD {
            let mut response =
                plain_text_error(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed\n");
            response
                .headers_mut()
                .insert(ALLOW, HeaderValue::from_static(CORS_ALLOW_METHODS));
            return response;
        }

        let matched = headers
            .get_all(IF_NONE_MATCH)
            .iter()
            .any(|v| etag_matches_bytes(v.as_bytes(), &self.etag));

        if matched {
            let mut response = Response::new(Full::new(Bytes::new()));
            *response.status_mut() = StatusCode::NOT_MODIFIED;
            let hdrs = response.headers_mut();
            hdrs.insert(ETAG, self.etag_header.clone());
            hdrs.insert(CACHE_CONTROL, self.cache_control.clone());
            hdrs.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
            apply_public_cors_headers(hdrs);
            return response;
        }

        let body = if method == Method::HEAD {
            Bytes::new()
        } else {
            self.bytes.clone()
        };
        let mut response = Response::new(Full::new(body));
        *response.status_mut() = StatusCode::OK;
        let hdrs = response.headers_mut();
        hdrs.insert(CONTENT_TYPE, self.media_type.clone());
        hdrs.insert(CONTENT_LENGTH, self.content_length.clone());
        hdrs.insert(ETAG, self.etag_header.clone());
        hdrs.insert(CACHE_CONTROL, self.cache_control.clone());
        hdrs.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
        apply_public_cors_headers(hdrs);
        response
    }
}

fn parse_public_header_value(what: &str, value: &str) -> Result<HeaderValue, ServerError> {
    if value.trim().is_empty() || value != value.trim() || !value.is_ascii() {
        return Err(ServerError::InvalidPublicDocument(format!(
            "[AFD] public document {what} {value:?} must be non-empty ASCII without leading or trailing whitespace"
        )));
    }
    let header = HeaderValue::from_str(value).map_err(|err| {
        ServerError::InvalidPublicDocument(format!(
            "[AFD] public document {what} {value:?} is not a valid HTTP header value: {err}"
        ))
    })?;
    header.to_str().map_err(|err| {
        ServerError::InvalidPublicDocument(format!(
            "[AFD] public document {what} {value:?} is not valid visible ASCII: {err}"
        ))
    })?;
    Ok(header)
}

/// Pre-serialized [`ServerCard`] cached on [`McpServer`](super::McpServer) for HTTP serving.
#[derive(Debug, Clone)]
pub(crate) struct PreparedServerCard {
    card: ServerCard,
    document: PublicDocument,
}

impl PreparedServerCard {
    pub(crate) fn card(&self) -> &ServerCard {
        &self.card
    }

    /// Whether `request_path` targets this card. When `allow_nested` is `true` (for
    /// `McpHttpService` mounted behind a prefix-stripping router such as
    /// `axum::Router::nest_service("/mcp", ...)`), `/server-card` also matches.
    pub(crate) fn matches_path(&self, request_path: &str, allow_nested: bool) -> bool {
        request_path == self.card.path || (allow_nested && request_path == "/server-card")
    }

    /// Build the HTTP response for `method` and `headers` (`spec/server-card.md`, SC3 to SC5).
    /// Callers MUST enforce `Host` validation ([`reject_disallowed_host`]) before calling this.
    pub(crate) fn respond(&self, method: &Method, headers: &HeaderMap) -> Response<Full<Bytes>> {
        self.document.respond(method, headers)
    }
}

/// Apply the public read-only discovery CORS headers (`spec/server-card.md`, SC4):
/// `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`,
/// `Access-Control-Allow-Headers: Content-Type, If-None-Match`, and
/// `Access-Control-Expose-Headers: ETag`.
///
/// Only apply to public, unauthenticated read-only discovery documents (never to MCP JSON-RPC
/// routes or error responses).
pub fn apply_public_cors_headers(headers: &mut HeaderMap) {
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

/// Compute the strong `ETag` (`"<first 32 lowercase hex chars of SHA-256>"`) of `body`
/// (`spec/server-card.md`, SC5).
#[must_use]
pub fn compute_etag(body: &[u8]) -> String {
    let digest = Sha256::digest(body);
    let mut out = String::with_capacity(34);
    out.push('"');
    for byte in &digest[..16] {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out.push('"');
    out
}

/// RFC 9110 §13.1.2 weak comparison of an `If-None-Match` header value against `etag`
/// (`spec/server-card.md`, SC5).
///
/// Matches `*`, an exact quoted tag (`"..."`), a weak tag (`W/"..."`), or any tag in a
/// comma-separated list. Unquoted tags and lowercase `w/` prefixes do not match.
#[must_use]
pub fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    etag_matches_bytes(if_none_match.as_bytes(), etag)
}

/// Raw-byte RFC 9110 §13.1.2 weak comparison of an `If-None-Match` header value against `etag`.
///
/// Preserves valid matches even when another entity-tag in the same list contains non-ASCII
/// `obs-text` bytes (`0x80..=0xFF`, RFC 9110 §8.8.3).
#[must_use]
pub fn etag_matches_bytes(if_none_match: &[u8], etag: &str) -> bool {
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

fn strip_weak_prefix_bytes(tag: &[u8]) -> &[u8] {
    tag.strip_prefix(b"W/").unwrap_or(tag)
}

fn is_quoted_etag_bytes(tag: &[u8]) -> bool {
    tag.len() >= 2
        && tag[0] == b'"'
        && tag[tag.len() - 1] == b'"'
        && !tag[1..tag.len() - 1].contains(&b'"')
}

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

/// Enforce `Host` / `:authority` validation (`spec/server-card.md`, SC6; RFC 9112 §§3.2–3.2.2;
/// RFC 9113 §8.3.1).
///
/// Returns `Some(400 Bad Request)` on missing, repeated, malformed, or conflicting `Host` /
/// target authority, and `Some(403 Forbidden)` when `allowed_hosts` is non-empty and does not
/// admit the effective host. When `allowed_hosts` is empty, any syntactically valid host is
/// admitted (matching [`HttpOptions::allowed_hosts`](super::HttpOptions::allowed_hosts)); use
/// [`reject_disallowed_host_strict`] to fail closed on an empty allowlist. Error responses carry
/// no CORS headers.
#[must_use]
pub fn reject_disallowed_host(
    version: Version,
    uri: &Uri,
    headers: &HeaderMap,
    allowed_hosts: &[String],
) -> Option<Response<Full<Bytes>>> {
    reject_disallowed_host_impl(version, uri, headers, allowed_hosts, true)
}

/// Enforce `Host` / `:authority` validation like [`reject_disallowed_host`], failing closed with
/// `403 Forbidden` when `allowed_hosts` is empty (after syntax validation so missing, repeated,
/// malformed, or conflicting `Host` / target authority still returns `400 Bad Request`).
///
/// Error responses carry no CORS headers.
#[must_use]
pub fn reject_disallowed_host_strict(
    version: Version,
    uri: &Uri,
    headers: &HeaderMap,
    allowed_hosts: &[String],
) -> Option<Response<Full<Bytes>>> {
    reject_disallowed_host_impl(version, uri, headers, allowed_hosts, false)
}

fn reject_disallowed_host_impl(
    version: Version,
    uri: &Uri,
    headers: &HeaderMap,
    allowed_hosts: &[String],
    admit_empty_allowlist: bool,
) -> Option<Response<Full<Bytes>>> {
    let (host, port) = match parse_request_host(version, uri, headers) {
        Ok(parsed) => parsed,
        Err((status, body)) => return Some(plain_text_error(status, body)),
    };
    if allowed_hosts.is_empty() {
        return if admit_empty_allowlist {
            None
        } else {
            Some(plain_text_error(
                StatusCode::FORBIDDEN,
                "Forbidden: Host header is not allowed\n",
            ))
        };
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
        Some(plain_text_error(
            StatusCode::FORBIDDEN,
            "Forbidden: Host header is not allowed\n",
        ))
    }
}

/// Enforce `max_body_bytes` on public HTTP document requests (`spec/server-card.md`, SC6;
/// `spec/http.md`, H5), including streamed bodies without `Content-Length`.
///
/// Returns `Some(413 Payload Too Large)` when a `Content-Length` header or the streamed body
/// exceeds `max_body_bytes`, `Some(400 Bad Request)` if the body stream fails to read, and
/// `None` once the body has been drained within the limit. Error responses carry no CORS headers.
#[must_use]
pub async fn reject_oversized_body<B>(
    headers: &HeaderMap,
    body: B,
    max_body_bytes: usize,
) -> Option<Response<Full<Bytes>>>
where
    B: Body,
    B::Error: Into<Box<dyn StdError + Send + Sync>>,
{
    for value in headers.get_all(CONTENT_LENGTH) {
        if let Ok(text) = value.to_str() {
            if let Ok(len) = text.trim().parse::<u64>() {
                if len > max_body_bytes as u64 {
                    return Some(plain_text_error(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "Payload Too Large\n",
                    ));
                }
            }
        }
    }
    match Limited::new(body, max_body_bytes).collect().await {
        Ok(_) => None,
        Err(error) if error.is::<LengthLimitError>() => Some(plain_text_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Payload Too Large\n",
        )),
        Err(_) => Some(plain_text_error(
            StatusCode::BAD_REQUEST,
            "Bad Request: unreadable request body\n",
        )),
    }
}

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

    // RFC 9112 §3.2: HTTP/1.1 requires a Host header even on absolute-form requests.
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

/// Strictly parse `host[:port]` (no userinfo, valid bracketed IPv6, numeric `u16` port when a
/// `:` port delimiter is present).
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
    let authority = http::uri::Authority::try_from(raw).map_err(|_| invalid)?;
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

fn parse_strict_port(port_str: &str) -> Option<u16> {
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    port_str.parse::<u16>().ok()
}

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

/// Build a plain-text HTTP error response with `Content-Type: text/plain; charset=utf-8`,
/// `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and no CORS headers.
#[must_use]
pub fn plain_text_error(status: StatusCode, body: &'static str) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(Bytes::from_static(body.as_bytes())));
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

fn validate_name(name: &str) -> Result<(), ServerError> {
    let len = name.chars().count();
    if !(MIN_NAME_CHARS..=MAX_NAME_CHARS).contains(&len) {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card name {name:?} must be between {MIN_NAME_CHARS} and {MAX_NAME_CHARS} characters"
        )));
    }
    let Some((namespace, server)) = name.split_once('/') else {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card name {name:?} must match reverse-DNS format <namespace>/<name>"
        )));
    };
    if namespace.is_empty()
        || server.is_empty()
        || server.contains('/')
        || !namespace
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
        || !server
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card name {name:?} must match ^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$"
        )));
    }
    Ok(())
}

fn validate_description(description: &str) -> Result<(), ServerError> {
    let len = description.chars().count();
    if description.trim().is_empty() || len > MAX_DESCRIPTION_CHARS {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card description must be 1 to {MAX_DESCRIPTION_CHARS} non-blank characters"
        )));
    }
    Ok(())
}

fn validate_title(title: &str) -> Result<(), ServerError> {
    let len = title.chars().count();
    if title.trim().is_empty() || len > MAX_TITLE_CHARS {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card title must be 1 to {MAX_TITLE_CHARS} non-blank characters"
        )));
    }
    Ok(())
}

fn validate_version(version: &str) -> Result<(), ServerError> {
    if version.chars().count() > MAX_VERSION_CHARS {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card version must be at most {MAX_VERSION_CHARS} characters"
        )));
    }
    if version.is_empty() {
        return Ok(());
    }
    let core = version.split(['-', '+']).next().unwrap_or("");
    let invalid_range = version.starts_with(['^', '~', '>', '<', '='])
        || version.contains('*')
        || version.chars().any(char::is_whitespace)
        || (core.contains('.')
            && core
                .split('.')
                .any(|segment| segment.eq_ignore_ascii_case("x")));
    if invalid_range {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card version {version:?} must not be a version range or contain whitespace"
        )));
    }
    Ok(())
}

const DISALLOWED_URI_CHARS: &[char] = &['"', '\'', '\\', '<', '>', '`', '{', '}', '|', '^'];

fn validate_http_uri(what: &str, url: &str) -> Result<(), ServerError> {
    if url.is_empty()
        || !url.bytes().all(|b| b.is_ascii_graphic())
        || url.contains(DISALLOWED_URI_CHARS)
    {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card {what} {url:?} must be a visible-ASCII http or https URI"
        )));
    }
    let Some((scheme, rest)) = url.split_once("://") else {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card {what} {url:?} must start with http:// or https://"
        )));
    };
    if scheme != "http" && scheme != "https" {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card {what} {url:?} must use a lowercase http or https scheme"
        )));
    }
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(authority_end);
    if authority.is_empty() || authority.contains('@') {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card {what} {url:?} must carry a valid host without userinfo"
        )));
    }
    validate_rfc3986_authority(what, url, authority)?;
    validate_rfc3986_tail(what, url, tail, true)?;
    Ok(())
}

fn validate_remote_url_and_derive_path(url: &str) -> Result<String, ServerError> {
    if url.is_empty() || !url.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card remote URL {url:?} must be visible ASCII"
        )));
    }
    if url.contains(['?', '#']) || url.contains(DISALLOWED_URI_CHARS) {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card remote URL {url:?} must not contain query, fragment or disallowed URI characters"
        )));
    }
    let Some((scheme, rest)) = url.split_once("://") else {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card remote URL {url:?} must start with http:// or https://"
        )));
    };
    if scheme != "http" && scheme != "https" {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card remote URL {url:?} must use a lowercase http or https scheme"
        )));
    }
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let (authority, path) = rest.split_at(authority_end);
    if authority.is_empty() || authority.contains('@') {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card remote URL {url:?} must carry a valid host without userinfo"
        )));
    }
    validate_rfc3986_authority("remote URL", url, authority)?;
    validate_rfc3986_tail("remote URL", url, path, false)?;

    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        Ok("/server-card".to_owned())
    } else {
        Ok(format!("{trimmed}/server-card"))
    }
}

/// Validate `host [ ":" port ]` against RFC 3986 §3.2.2–§3.2.3 (IPv6 `IP-literal` or
/// `reg-name` allowing `unreserved / pct-encoded / sub-delims` except AFD-disallowed `'`, plus
/// optional numeric `u16` port). Independent of `http::uri::Authority`, which rejects `%` in
/// registered hostnames.
fn validate_rfc3986_authority(what: &str, url: &str, authority: &str) -> Result<(), ServerError> {
    let invalid = || {
        ServerError::InvalidServerCard(format!(
            "[AFD] server card {what} {url:?} has an invalid host or port"
        ))
    };
    if authority.is_empty() || authority.contains('@') {
        return Err(invalid());
    }
    if authority.starts_with('[') {
        let close = authority.find(']').ok_or_else(invalid)?;
        let inner = &authority[1..close];
        if inner.parse::<Ipv6Addr>().is_err() && !is_rfc3986_ipvfuture(inner.as_bytes()) {
            return Err(invalid());
        }
        let after = &authority[close + 1..];
        if !after.is_empty() {
            let port_str = after.strip_prefix(':').ok_or_else(invalid)?;
            parse_strict_port(port_str).ok_or_else(invalid)?;
        }
        return Ok(());
    }
    if authority.contains(']') {
        return Err(invalid());
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, port_str)) => {
            if port_str.contains(':') {
                return Err(invalid());
            }
            (host, Some(port_str))
        }
        None => (authority, None),
    };
    if host.is_empty() || !is_rfc3986_reg_name(host.as_bytes()) {
        return Err(invalid());
    }
    if let Some(port_str) = port {
        parse_strict_port(port_str).ok_or_else(invalid)?;
    }
    Ok(())
}

fn is_rfc3986_ipvfuture(bytes: &[u8]) -> bool {
    let Some((&first, rest)) = bytes.split_first() else {
        return false;
    };
    if first != b'v' && first != b'V' {
        return false;
    }
    let Some(dot) = rest.iter().position(|&b| b == b'.') else {
        return false;
    };
    let (ver, addr) = (&rest[..dot], &rest[dot + 1..]);
    !ver.is_empty()
        && ver.iter().all(u8::is_ascii_hexdigit)
        && !addr.is_empty()
        && addr.iter().all(|&b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'-' | b'.'
                        | b'_'
                        | b'~'
                        | b'!'
                        | b'$'
                        | b'&'
                        | b'('
                        | b')'
                        | b'*'
                        | b'+'
                        | b','
                        | b';'
                        | b'='
                        | b':'
                )
        })
}

fn is_rfc3986_reg_name(bytes: &[u8]) -> bool {
    has_valid_pct_encoding(bytes)
        && bytes.iter().all(|&byte| {
            byte == b'%'
                || byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b'-' | b'.'
                        | b'_'
                        | b'~'
                        | b'!'
                        | b'$'
                        | b'&'
                        | b'('
                        | b')'
                        | b'*'
                        | b'+'
                        | b','
                        | b';'
                        | b'='
                )
        })
}

/// Validate `path-abempty [ "?" query ] [ "#" fragment ]` against RFC 3986 Appendix A.
fn validate_rfc3986_tail(
    what: &str,
    url: &str,
    tail: &str,
    allow_query_and_fragment: bool,
) -> Result<(), ServerError> {
    let (before_frag, fragment) = match tail.split_once('#') {
        Some((before, frag)) => (before, Some(frag)),
        None => (tail, None),
    };
    if let Some(frag) = fragment {
        if !allow_query_and_fragment
            || frag.contains('#')
            || !is_rfc3986_query_or_fragment(frag.as_bytes())
        {
            return Err(ServerError::InvalidServerCard(format!(
                "[AFD] server card {what} {url:?} has an invalid URI fragment"
            )));
        }
    }
    let (path, query) = match before_frag.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (before_frag, None),
    };
    if let Some(q) = query {
        if !allow_query_and_fragment || !is_rfc3986_query_or_fragment(q.as_bytes()) {
            return Err(ServerError::InvalidServerCard(format!(
                "[AFD] server card {what} {url:?} has an invalid URI query"
            )));
        }
    }
    if !path.is_empty() && (!path.starts_with('/') || !is_rfc3986_path(path.as_bytes())) {
        return Err(ServerError::InvalidServerCard(format!(
            "[AFD] server card {what} {url:?} has an invalid URI path"
        )));
    }
    Ok(())
}

fn is_rfc3986_pchar_unencoded(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'-' | b'.'
                | b'_'
                | b'~'
                | b'!'
                | b'$'
                | b'&'
                | b'\''
                | b'('
                | b')'
                | b'*'
                | b'+'
                | b','
                | b';'
                | b'='
                | b':'
                | b'@'
        )
}

fn is_rfc3986_path(bytes: &[u8]) -> bool {
    has_valid_pct_encoding(bytes)
        && bytes
            .iter()
            .all(|&b| b == b'/' || b == b'%' || is_rfc3986_pchar_unencoded(b))
}

fn is_rfc3986_query_or_fragment(bytes: &[u8]) -> bool {
    has_valid_pct_encoding(bytes)
        && bytes
            .iter()
            .all(|&b| b == b'/' || b == b'?' || b == b'%' || is_rfc3986_pchar_unencoded(b))
}

fn has_valid_pct_encoding(bytes: &[u8]) -> bool {
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return false;
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    true
}
