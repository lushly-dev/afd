//! MCP resources and the Skills extension's methods (`spec/mcp-resources.md`).
//!
//! [`McpServer::with_resources`](super::McpServer::with_resources) serves a
//! [`ResourceProvider`]'s entries; [`McpServer::with_skills`](super::McpServer::with_skills)
//! serves a [`SkillCatalog`](super::SkillCatalog) through `skills/list`, `skills/get` and the
//! skill files as resources. A server given either declares the `resources` capability (never
//! `subscribe` or `listChanged`: AFD servers push nothing), and one given a catalog also declares
//! `io.modelcontextprotocol/skills`.
//!
//! `rmcp` routes the Skills extension's methods itself (SEP-2640): `skills/list`, `skills/get`
//! and `resources/directory/read` reach [`ServerHandler::list_skills`](rmcp::ServerHandler::list_skills),
//! [`get_skill`](rmcp::ServerHandler::get_skill) and
//! [`read_resource_directory`](rmcp::ServerHandler::read_resource_directory) only when the
//! server declares the extension (and `directoryRead` for the last), and answer `-32601`
//! otherwise. Before `get_skill`, `rmcp` refuses a URI that is not a `SKILL.md` URI with
//! `-32602` and no `data`. A request whose params do not parse as the method's reaches
//! [`ServerHandler::on_custom_request`](rmcp::ServerHandler::on_custom_request), which answers
//! from the same catalog.
//!
//! A read runs no command, middleware, confirmation, approval or journal entry, and the context
//! hook does not run for it; failures are JSON-RPC errors, never `CommandResult`s. An unknown URI
//! is `-32602` with `data.uri` on both MCP eras.

use std::sync::Arc;

use async_trait::async_trait;
use rmcp::model::{
    CacheScope, CustomRequest, CustomResult, GetSkillResult, ListResourceTemplatesResult,
    ListResourcesResult, ListSkillsResult, PaginatedRequestParams, ReadResourceDirectoryResult,
    ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer};
use serde_json::{json, Map, Value};

use super::encoding::{base64, sha256_digest};
use super::{confirmations, internal, panic_guard, McpServer, SkillCatalog};
use crate::meta_keys::check_meta_entry;

/// The `_meta` key a resource's digest goes under, set by the server (R6).
pub const DIGEST_META_KEY: &str = "dev.afd/digest";

/// The MIME type MCP Apps requires of a `ui://` resource.
pub const MCP_APP_MIME_TYPE: &str = "text/html;profile=mcp-app";

const SKILLS_LIST: &str = "skills/list";
const SKILLS_GET: &str = "skills/get";
const DIRECTORY_READ: &str = "resources/directory/read";

/// One item of `resources/list` (`spec/mcp-resources.md`, R2).
///
/// A provider hands the server its entries; the server checks them when it starts serving
/// ([`McpServer::validate`]) and each time it lists them, and refuses the whole list with
/// `-32603` when one breaks a rule.
#[derive(Debug, Clone)]
pub struct ResourceEntry {
    uri: String,
    name: String,
    title: Option<String>,
    description: Option<String>,
    icons: Option<Value>,
    annotations: Option<Value>,
    mime_type: Option<String>,
    size: Option<u64>,
    meta: Map<String, Value>,
    content: Option<ResourceBytes>,
}

#[derive(Debug, Clone)]
struct ResourceBytes {
    bytes: Arc<[u8]>,
    digest: String,
}

impl ResourceEntry {
    /// An entry with the two required fields: an absolute `uri` with a scheme, unique in the
    /// server, and a non-empty `name`.
    pub fn new(uri: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            uri: uri.into(),
            name: name.into(),
            title: None,
            description: None,
            icons: None,
            annotations: None,
            mime_type: None,
            size: None,
            meta: Map::new(),
            content: None,
        }
    }

    /// The entry's `title`.
    #[must_use]
    pub fn with_title(mut self, title: impl Into<String>) -> Self {
        self.title = Some(title.into());
        self
    }

    /// The entry's `description`.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    /// The entry's `icons`, passed through as MCP defines them.
    #[must_use]
    pub fn with_icons(mut self, icons: Value) -> Self {
        self.icons = Some(icons);
        self
    }

    /// The entry's `annotations`, passed through as MCP defines them.
    #[must_use]
    pub fn with_annotations(mut self, annotations: Value) -> Self {
        self.annotations = Some(annotations);
        self
    }

    /// The entry's `mimeType`. A `ui://` entry must use [`MCP_APP_MIME_TYPE`].
    #[must_use]
    pub fn with_mime_type(mut self, mime_type: impl Into<String>) -> Self {
        self.mime_type = Some(mime_type.into());
        self
    }

    /// The entry's `size`: the byte length of what a read returns. Set it when the provider
    /// knows it; [`Self::with_bytes`] sets it for you.
    #[must_use]
    pub fn with_size(mut self, size: u64) -> Self {
        self.size = Some(size);
        self
    }

    /// Add an extra `_meta` entry under the key rule (`spec/mcp-resources.md`, T2), where `ui` is
    /// not allowed on a resource entry. `dev.afd/digest` is the server's.
    #[must_use]
    pub fn with_meta(mut self, key: impl Into<String>, value: Value) -> Self {
        self.meta.insert(key.into(), value);
        self
    }

    /// Give the content's bytes up front. The server then serves them itself, sets `size` to
    /// their length and adds their digest under `_meta["dev.afd/digest"]`, so the provider's
    /// [`ResourceProvider::read`] is not called for this entry.
    #[must_use]
    pub fn with_bytes(mut self, bytes: impl Into<Vec<u8>>) -> Self {
        let bytes: Arc<[u8]> = bytes.into().into();
        self.size = Some(bytes.len() as u64);
        let digest = sha256_digest(&bytes);
        self.content = Some(ResourceBytes { bytes, digest });
        self
    }

    /// [`Self::with_bytes`] for text.
    #[must_use]
    pub fn with_text(self, text: impl Into<String>) -> Self {
        self.with_bytes(text.into().into_bytes())
    }

    /// The entry's `uri`.
    pub fn uri(&self) -> &str {
        &self.uri
    }

    /// The `resources/list` item, `_meta` included.
    fn to_json(&self) -> Value {
        let mut item = Map::new();
        item.insert("uri".into(), json!(self.uri));
        item.insert("name".into(), json!(self.name));
        for (key, value) in [
            ("title", self.title.as_ref().map(|value| json!(value))),
            (
                "description",
                self.description.as_ref().map(|value| json!(value)),
            ),
            ("icons", self.icons.clone()),
            ("annotations", self.annotations.clone()),
            (
                "mimeType",
                self.mime_type.as_ref().map(|value| json!(value)),
            ),
            ("size", self.size.map(|value| json!(value))),
        ] {
            if let Some(value) = value {
                item.insert(key.into(), value);
            }
        }
        let mut meta = self.meta.clone();
        if let Some(content) = &self.content {
            meta.insert(DIGEST_META_KEY.into(), json!(content.digest));
        }
        if !meta.is_empty() {
            item.insert("_meta".into(), Value::Object(meta));
        }
        Value::Object(item)
    }
}

/// One item of `resources/templates/list` (`spec/mcp-resources.md`, R5): the form of URIs a
/// [`ResourceProvider`] reads without listing each one.
#[derive(Debug, Clone)]
pub struct ResourceTemplate {
    uri_template: String,
    name: String,
    title: Option<String>,
    description: Option<String>,
    icons: Option<Value>,
    annotations: Option<Value>,
    mime_type: Option<String>,
    meta: Map<String, Value>,
}

impl ResourceTemplate {
    /// A template with the two required fields: an RFC 6570 `uri_template` starting with a literal
    /// scheme, unique in the server, and a non-empty `name`.
    pub fn new(uri_template: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            uri_template: uri_template.into(),
            name: name.into(),
            title: None,
            description: None,
            icons: None,
            annotations: None,
            mime_type: None,
            meta: Map::new(),
        }
    }

    /// The template's `title`.
    #[must_use]
    pub fn with_title(mut self, title: impl Into<String>) -> Self {
        self.title = Some(title.into());
        self
    }

    /// The template's `description`.
    #[must_use]
    pub fn with_description(mut self, description: impl Into<String>) -> Self {
        self.description = Some(description.into());
        self
    }

    /// The template's `icons`, passed through as MCP defines them.
    #[must_use]
    pub fn with_icons(mut self, icons: Value) -> Self {
        self.icons = Some(icons);
        self
    }

    /// The template's `annotations`, passed through as MCP defines them.
    #[must_use]
    pub fn with_annotations(mut self, annotations: Value) -> Self {
        self.annotations = Some(annotations);
        self
    }

    /// The template's `mimeType`, set only when every URI of this form has that type. A `ui://`
    /// template must use [`MCP_APP_MIME_TYPE`].
    #[must_use]
    pub fn with_mime_type(mut self, mime_type: impl Into<String>) -> Self {
        self.mime_type = Some(mime_type.into());
        self
    }

    /// Add an extra `_meta` entry under the key rule (`spec/mcp-resources.md`, T2), where `ui` is
    /// not allowed on a resource template.
    #[must_use]
    pub fn with_meta(mut self, key: impl Into<String>, value: Value) -> Self {
        self.meta.insert(key.into(), value);
        self
    }

    /// The template's `uriTemplate`.
    pub fn uri_template(&self) -> &str {
        &self.uri_template
    }

    /// The `resources/templates/list` item, `_meta` included.
    fn to_json(&self) -> Value {
        let mut item = Map::new();
        item.insert("uriTemplate".into(), json!(self.uri_template));
        item.insert("name".into(), json!(self.name));
        for (key, value) in [
            ("title", self.title.as_ref().map(|value| json!(value))),
            (
                "description",
                self.description.as_ref().map(|value| json!(value)),
            ),
            ("icons", self.icons.clone()),
            ("annotations", self.annotations.clone()),
            (
                "mimeType",
                self.mime_type.as_ref().map(|value| json!(value)),
            ),
        ] {
            if let Some(value) = value {
                item.insert(key.into(), value);
            }
        }
        if !self.meta.is_empty() {
            item.insert("_meta".into(), Value::Object(self.meta.clone()));
        }
        Value::Object(item)
    }
}

/// What [`ResourceProvider::read`] returns: the bytes of one resource.
///
/// The server sends them as `text` when they are valid UTF-8 and as `blob` (standard base64)
/// otherwise.
#[derive(Debug, Clone, Default)]
pub struct ResourceContents {
    bytes: Vec<u8>,
    mime_type: Option<String>,
    meta: Map<String, Value>,
}

impl ResourceContents {
    /// The content's bytes.
    pub fn new(bytes: impl Into<Vec<u8>>) -> Self {
        Self {
            bytes: bytes.into(),
            ..Self::default()
        }
    }

    /// Text content.
    pub fn text(text: impl Into<String>) -> Self {
        Self::new(text.into().into_bytes())
    }

    /// The `mimeType` of the item, used only when the resource has no listed entry (the entry's
    /// is used otherwise).
    #[must_use]
    pub fn with_mime_type(mut self, mime_type: impl Into<String>) -> Self {
        self.mime_type = Some(mime_type.into());
        self
    }

    /// Add `_meta` to the content item under the key rule, where `ui` is allowed so an MCP Apps
    /// view can carry its `_meta.ui` (`csp`, `permissions`, `domain`, `prefersBorder`).
    #[must_use]
    pub fn with_meta(mut self, key: impl Into<String>, value: Value) -> Self {
        self.meta.insert(key.into(), value);
        self
    }
}

/// Why [`ResourceProvider::read`] gave no content.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum ResourceReadError {
    /// The provider serves no resource at that URI: `-32602` with `data.uri`.
    NotFound,
    /// The provider failed: `-32603`, with a generic message (the detail stays with the host).
    Failed(String),
}

/// What a server is given to serve resources (`spec/mcp-resources.md`, "Terms").
///
/// [`Self::list`] is called each time the server lists, so a provider may change its entries
/// while the server runs; the list MUST NOT vary by caller, connection or context, and an AFD
/// provider is given no request input. An entry with its bytes up front
/// ([`ResourceEntry::with_bytes`]) is served by the server; any other is read through
/// [`Self::read`]. A `Vec<ResourceEntry>` is a provider of such static entries.
#[async_trait]
pub trait ResourceProvider: Send + Sync {
    /// The entries, in the order `resources/list` returns them.
    fn list(&self) -> Vec<ResourceEntry>;

    /// The resource templates `resources/templates/list` answers, in this order
    /// (`spec/mcp-resources.md`, R5). Read and checked once when the provider is attached to
    /// [`McpServer::with_resources`], and the same for every caller: name nothing in them that a
    /// caller may not know. Default: empty.
    fn templates(&self) -> Vec<ResourceTemplate> {
        Vec::new()
    }

    /// The content at `uri`. A server MAY serve a URI it does not list, so this is called for
    /// every URI that is not a skill file and not an entry with its bytes up front. Default:
    /// [`ResourceReadError::NotFound`].
    async fn read(&self, uri: &str) -> Result<ResourceContents, ResourceReadError> {
        let _ = uri;
        Err(ResourceReadError::NotFound)
    }

    /// The entries `caller` may see. The server calls this for `resources/list` and to find an
    /// entry on `resources/read`; override it to list per caller (for example by
    /// [`ResourceCaller::credentials`] on a server with authorization). Default: [`Self::list`].
    /// [`Self::list`] alone is what the server checks when it starts.
    fn list_for(&self, caller: &ResourceCaller) -> Vec<ResourceEntry> {
        let _ = caller;
        self.list()
    }

    /// The content at `uri` for `caller`. The server calls this for every read it does not serve
    /// from listed bytes; override it to gate reads per caller, answering
    /// [`ResourceReadError::NotFound`] for a resource the caller may not read, so that it looks
    /// absent. Default: [`Self::read`].
    async fn read_for(
        &self,
        uri: &str,
        caller: &ResourceCaller,
    ) -> Result<ResourceContents, ResourceReadError> {
        let _ = caller;
        self.read(uri).await
    }
}

/// Who is listing or reading resources: what a [`ResourceProvider`] may gate on. Fields can be
/// added without breaking providers.
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct ResourceCaller {
    /// The verified credentials of the request, on a server configured with authorization (the
    /// `server-auth` feature); `None` otherwise, and over stdio.
    pub credentials: Option<std::sync::Arc<crate::Credentials>>,
}

impl ResourceCaller {
    /// A caller with these credentials.
    pub fn new(credentials: Option<std::sync::Arc<crate::Credentials>>) -> Self {
        Self { credentials }
    }
}

#[async_trait]
impl ResourceProvider for Vec<ResourceEntry> {
    fn list(&self) -> Vec<ResourceEntry> {
        self.clone()
    }
}

/// The scheme of an absolute URI, when `uri` has one that RFC 3986 allows.
pub(super) fn scheme_of(uri: &str) -> Option<&str> {
    let (scheme, rest) = uri.split_once(':')?;
    let mut chars = scheme.chars();
    let valid = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    (valid && !rest.chars().any(|c| c.is_control() || c.is_whitespace())).then_some(scheme)
}

/// Parse one RFC 6570 `varchar` (`ALPHA / DIGIT / "_" / pct-encoded`) at `bytes[i]`.
fn parse_varchar(bytes: &[u8], i: usize) -> Option<usize> {
    let b = *bytes.get(i)?;
    if b.is_ascii_alphanumeric() || b == b'_' {
        return Some(i + 1);
    }
    if b == b'%'
        && i + 2 < bytes.len()
        && bytes[i + 1].is_ascii_hexdigit()
        && bytes[i + 2].is_ascii_hexdigit()
    {
        return Some(i + 3);
    }
    None
}

/// Parse one RFC 6570 expression `{ [operator] variable-list }` starting at `bytes[start] == b'{'`.
fn parse_template_expression(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 1;
    if i < bytes.len() && matches!(bytes[i], b'+' | b'#' | b'.' | b'/' | b';' | b'?' | b'&') {
        i += 1;
    }
    loop {
        // varname = varchar *( ["."] varchar )
        i = parse_varchar(bytes, i)?;
        while i < bytes.len() {
            if bytes[i] == b'.' {
                i = parse_varchar(bytes, i + 1)?;
            } else if let Some(next) = parse_varchar(bytes, i) {
                i = next;
            } else {
                break;
            }
        }
        // modifier-level4 = ":" %x31-39 0*3DIGIT / "*"
        if i < bytes.len() && bytes[i] == b'*' {
            i += 1;
        } else if i < bytes.len() && bytes[i] == b':' {
            i += 1;
            if i >= bytes.len() || !matches!(bytes[i], b'1'..=b'9') {
                return None;
            }
            i += 1;
            let mut extra = 0;
            while extra < 3 && i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
                extra += 1;
            }
        }
        match bytes.get(i).copied() {
            Some(b',') => i += 1,
            Some(b'}') => return Some(i + 1),
            _ => return None,
        }
    }
}

/// Validate RFC 6570 URI template grammar with erratum 6937 (allowing `'` in literals).
fn is_valid_uri_template(template: &str) -> bool {
    let bytes = template.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'{' {
            let Some(next) = parse_template_expression(bytes, i) else {
                return false;
            };
            i = next;
        } else if b == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return false;
            }
            i += 3;
        } else if b < 0x80 {
            if b <= 0x20
                || b == 0x7F
                || matches!(
                    b,
                    b'"' | b'<' | b'>' | b'\\' | b'^' | b'`' | b'{' | b'|' | b'}'
                )
            {
                return false;
            }
            i += 1;
        } else {
            let Some(ch) = template[i..].chars().next() else {
                return false;
            };
            if ch.is_control() || ch.is_whitespace() {
                return false;
            }
            i += ch.len_utf8();
        }
    }
    true
}

/// Check the MCP rules on `icons` and `annotations` that rmcp's types leave unchecked, as C++
/// does (#5103): no null value, top-level or in a field MCP defines, a non-empty icon `src`, a
/// `priority` from 0 to 1 and a non-empty `lastModified`. The shape itself is checked by
/// deserializing into rmcp's types.
fn check_mcp_fields(icons: Option<&Value>, annotations: Option<&Value>) -> Result<(), String> {
    // rmcp reads a null in these fields as absent, so a null would be dropped, not refused.
    let null_in = |item: &Value, keys: &[&str]| {
        keys.iter()
            .find(|key| item.get(**key).is_some_and(Value::is_null))
            .map(|key| (*key).to_owned())
    };
    if icons.is_some_and(Value::is_null) {
        return Err("icons must be an array, not null".to_owned());
    }
    if annotations.is_some_and(Value::is_null) {
        return Err("annotations must be an object, not null".to_owned());
    }
    for icon in icons.and_then(Value::as_array).into_iter().flatten() {
        if let Some(key) = null_in(icon, &["src", "mimeType", "sizes", "theme"]) {
            return Err(format!("an icon's {key} must not be null"));
        }
        if icon.get("src").and_then(Value::as_str) == Some("") {
            return Err("each icon's src must not be empty".to_owned());
        }
    }
    if let Some(annotations) = annotations {
        if let Some(key) = null_in(annotations, &["audience", "priority", "lastModified"]) {
            return Err(format!("annotations.{key} must not be null"));
        }
        if let Some(priority) = annotations.get("priority").and_then(Value::as_f64) {
            if !(0.0..=1.0).contains(&priority) {
                return Err("annotations.priority must be from 0 to 1".to_owned());
            }
        }
        if annotations.get("lastModified").and_then(Value::as_str) == Some("") {
            return Err("annotations.lastModified must not be empty".to_owned());
        }
    }
    Ok(())
}

/// Check the fields shared by a resource entry (R2) and a resource template (R5).
fn check_description(
    name: &str,
    mime_type: Option<&str>,
    meta: &Map<String, Value>,
    scheme: &str,
    fail: impl Fn(&str) -> String,
) -> Result<(), String> {
    if name.is_empty() {
        return Err(fail("the name must not be empty"));
    }
    if scheme.eq_ignore_ascii_case("skill") {
        return Err(fail(
            "the skill:// scheme belongs to the skill catalog (McpServer::with_skills)",
        ));
    }
    if scheme.eq_ignore_ascii_case("ui") && mime_type != Some(MCP_APP_MIME_TYPE) {
        return Err(fail(&format!(
            "a ui:// resource must have the mimeType {MCP_APP_MIME_TYPE}"
        )));
    }
    for (key, value) in meta {
        check_meta_entry(key, value, false).map_err(|reason| fail(&reason.to_string()))?;
    }
    Ok(())
}

/// Check a provider's resource templates against R5.
///
/// # Errors
/// A message naming the template.
pub(super) fn check_templates(templates: &[ResourceTemplate]) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for template in templates {
        let fail = |rule: &str| format!("resource template \"{}\": {rule}", template.uri_template);
        if !is_valid_uri_template(&template.uri_template) {
            return Err(fail("the uriTemplate must be an RFC 6570 URI template"));
        }
        let Some(scheme) = scheme_of(&template.uri_template) else {
            return Err(fail("the uriTemplate must start with a literal scheme"));
        };
        if !seen.insert(template.uri_template.as_str()) {
            return Err(fail("the uriTemplate is used by another template"));
        }
        check_description(
            &template.name,
            template.mime_type.as_deref(),
            &template.meta,
            scheme,
            fail,
        )?;
        check_mcp_fields(template.icons.as_ref(), template.annotations.as_ref())
            .map_err(|reason| fail(&format!("invalid MCP resource template fields: {reason}")))?;
    }
    Ok(())
}

/// Validate and snapshot a provider's resource templates when the server is built (R5).
pub(super) fn prepare_templates(templates: &[ResourceTemplate]) -> Result<Vec<Value>, String> {
    check_templates(templates)?;
    let mut items = Vec::with_capacity(templates.len());
    for template in templates {
        let item = template.to_json();
        serde_json::from_value::<rmcp::model::ResourceTemplate>(item.clone()).map_err(|err| {
            format!(
                "resource template \"{}\": invalid MCP resource template fields: {err}",
                template.uri_template
            )
        })?;
        items.push(item);
    }
    Ok(items)
}

/// Check a provider's entries against R2.
///
/// # Errors
/// A message naming the entry.
pub(super) fn check_entries(entries: &[ResourceEntry]) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for entry in entries {
        let fail = |rule: &str| format!("resource \"{}\": {rule}", entry.uri);
        let Some(scheme) = scheme_of(&entry.uri) else {
            return Err(fail("the uri must be an absolute URI with a scheme"));
        };
        if !seen.insert(entry.uri.as_str()) {
            return Err(fail("the uri is used by another entry"));
        }
        check_description(
            &entry.name,
            entry.mime_type.as_deref(),
            &entry.meta,
            scheme,
            fail,
        )?;
        if let Some(content) = &entry.content {
            if entry.size != Some(content.bytes.len() as u64) {
                return Err(fail(
                    "the size must equal the length of the content's bytes",
                ));
            }
        }
        // The other fields are typed; only the free-form icons and annotations can break the shape.
        check_mcp_fields(entry.icons.as_ref(), entry.annotations.as_ref())
            .map_err(|reason| fail(&format!("invalid MCP resource fields: {reason}")))?;
        if entry.icons.is_some() || entry.annotations.is_some() {
            serde_json::from_value::<rmcp::model::Resource>(entry.to_json())
                .map_err(|err| fail(&format!("invalid MCP resource fields: {err}")))?;
        }
    }
    Ok(())
}

/// One `contents` item: `text` when the bytes are valid UTF-8, otherwise `blob`.
fn content_item(
    uri: &str,
    mime_type: Option<&str>,
    bytes: &[u8],
    meta: Option<&Map<String, Value>>,
) -> Value {
    let mut item = Map::new();
    item.insert("uri".into(), json!(uri));
    if let Some(mime_type) = mime_type {
        item.insert("mimeType".into(), json!(mime_type));
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => item.insert("text".into(), json!(text)),
        Err(_) => item.insert("blob".into(), json!(base64(bytes))),
    };
    if let Some(meta) = meta.filter(|meta| !meta.is_empty()) {
        item.insert("_meta".into(), Value::Object(meta.clone()));
    }
    Value::Object(item)
}

fn not_found(uri: &str) -> ErrorData {
    ErrorData::invalid_params("Resource not found", Some(json!({ "uri": uri })))
}

fn method_not_found(method: &str) -> ErrorData {
    ErrorData::new(
        rmcp::model::ErrorCode::METHOD_NOT_FOUND,
        method.to_owned(),
        None,
    )
}

fn refuse_cursor(cursor: Option<&String>) -> Result<(), ErrorData> {
    match cursor {
        None => Ok(()),
        Some(_) => Err(ErrorData::invalid_params(
            "This server returns one page and never issues a cursor",
            None,
        )),
    }
}

/// Add the modern era's `resultType`, `ttlMs` and `cacheScope` to a result.
fn with_hints(mut result: Value, modern: bool, ttl_ms: u64, cache_scope: &str) -> Value {
    if modern {
        result["resultType"] = json!("complete");
        result["ttlMs"] = json!(ttl_ms);
        result["cacheScope"] = json!(cache_scope);
    }
    result
}

impl McpServer {
    /// Whether this server was given a resource provider, a skill catalog or both.
    pub(super) fn serves_resources(&self) -> bool {
        self.inner.resources.is_some() || self.inner.skills.is_some()
    }

    /// Whether responses from the resource provider may vary per caller, so `cacheScope` must be
    /// `"private"` rather than `"public"`.
    ///
    /// Fails safe on authorized servers whenever any `ResourceProvider` is installed (including a
    /// static `Vec<ResourceEntry>`), while static `SkillCatalog` reads remain `"public"`.
    fn provider_is_private(&self, caller: &ResourceCaller) -> bool {
        self.inner.resources.is_some()
            && (super::authz::configured(self) || caller.credentials.is_some())
    }

    /// The `ttlMs` of resource results: the `tools/list` option, not lowered by contexts,
    /// because these results do not vary by context.
    fn resources_ttl_ms(&self) -> u64 {
        self.inner
            .tools_list_ttl_ms
            .unwrap_or(super::DEFAULT_TOOLS_LIST_TTL_MS)
    }

    /// Check the provider's entries (R2) and templates (R5). The catalog was checked when built.
    pub(super) fn validate_resources(&self) -> Result<(), String> {
        if let Some(templates) = &self.inner.resource_templates {
            templates.as_ref().as_ref().map_err(Clone::clone)?;
        }
        match &self.inner.resources {
            Some(provider) => check_entries(&provider.list()),
            None => Ok(()),
        }
    }

    /// The provider's entries for `caller` after the check, or `-32603`.
    fn provider_entries(&self, caller: &ResourceCaller) -> Result<Vec<ResourceEntry>, ErrorData> {
        let Some(provider) = &self.inner.resources else {
            return Ok(Vec::new());
        };
        let entries = provider.list_for(caller);
        check_entries(&entries).map_err(internal)?;
        Ok(entries)
    }

    pub(super) async fn serve_list_resources(
        &self,
        request: Option<PaginatedRequestParams>,
        context: &RequestContext<RoleServer>,
        caller: &ResourceCaller,
    ) -> Result<ListResourcesResult, ErrorData> {
        if !self.serves_resources() {
            return Ok(ListResourcesResult::default());
        }
        panic_guard::guard_request(async {
            refuse_cursor(request.as_ref().and_then(|request| request.cursor.as_ref()))?;
            let mut resources: Vec<Value> = self
                .provider_entries(caller)?
                .iter()
                .map(ResourceEntry::to_json)
                .collect();
            if let Some(skills) = &self.inner.skills {
                resources.extend(skills.resources().cloned());
            }
            let cache_scope = if self.provider_is_private(caller) {
                "private"
            } else {
                "public"
            };
            serde_json::from_value(with_hints(
                json!({ "resources": resources }),
                confirmations::is_modern(context),
                self.resources_ttl_ms(),
                cache_scope,
            ))
            .map_err(internal)
        })
        .await
    }

    pub(super) async fn serve_list_resource_templates(
        &self,
        request: Option<PaginatedRequestParams>,
        context: &RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, ErrorData> {
        if !self.serves_resources() {
            return Ok(ListResourceTemplatesResult::default());
        }
        panic_guard::guard_request(async {
            refuse_cursor(request.as_ref().and_then(|request| request.cursor.as_ref()))?;
            let templates = match &self.inner.resource_templates {
                Some(prepared) => prepared.as_ref().as_ref().map_err(internal)?.clone(),
                None => Vec::new(),
            };
            serde_json::from_value(with_hints(
                json!({ "resourceTemplates": templates }),
                confirmations::is_modern(context),
                self.resources_ttl_ms(),
                "public",
            ))
            .map_err(internal)
        })
        .await
    }

    pub(super) async fn serve_read_resource(
        &self,
        request: ReadResourceRequestParams,
        context: &RequestContext<RoleServer>,
        caller: &ResourceCaller,
    ) -> Result<ReadResourceResponse, ErrorData> {
        if !self.serves_resources() {
            return Err(method_not_found("resources/read"));
        }
        panic_guard::guard_request(async {
            let uri = request.uri.as_str();
            let (item, from_provider) = self.read_item(uri, caller).await?;
            let cache_scope = if from_provider && self.provider_is_private(caller) {
                "private"
            } else {
                "public"
            };
            let result: ReadResourceResult = serde_json::from_value(with_hints(
                json!({ "contents": [item] }),
                confirmations::is_modern(context),
                self.resources_ttl_ms(),
                cache_scope,
            ))
            .map_err(internal)?;
            Ok(ReadResourceResponse::Complete(result))
        })
        .await
    }

    /// The one `contents` item for `uri`, and whether it came from the resource provider rather
    /// than the static skill catalog.
    async fn read_item(
        &self,
        uri: &str,
        caller: &ResourceCaller,
    ) -> Result<(Value, bool), ErrorData> {
        if let Some(file) = self
            .inner
            .skills
            .as_ref()
            .and_then(|skills| skills.file(uri))
        {
            return Ok((
                content_item(uri, Some(file.mime_type), &file.bytes, None),
                false,
            ));
        }
        // The `skill://` scheme is the catalog's alone (R2): a provider is never asked for it.
        let skill_scheme =
            scheme_of(uri).is_some_and(|scheme| scheme.eq_ignore_ascii_case("skill"));
        let Some(provider) = self.inner.resources.as_ref().filter(|_| !skill_scheme) else {
            return Err(not_found(uri));
        };
        let entries = self.provider_entries(caller)?;
        let entry = entries.iter().find(|entry| entry.uri == uri);
        if let Some(content) = entry.and_then(|entry| entry.content.as_ref()) {
            return Ok((
                content_item(
                    uri,
                    entry.and_then(|entry| entry.mime_type.as_deref()),
                    &content.bytes,
                    None,
                ),
                true,
            ));
        }
        let contents = provider
            .read_for(uri, caller)
            .await
            .map_err(|error| match error {
                ResourceReadError::NotFound => not_found(uri),
                ResourceReadError::Failed(_) => {
                    ErrorData::internal_error("The resource could not be read", None)
                }
            })?;
        for (key, value) in &contents.meta {
            check_meta_entry(key, value, true)
                .map_err(|reason| internal(format!("resource \"{uri}\": {reason}")))?;
        }
        if let Some(size) = entry.and_then(|entry| entry.size) {
            if size != contents.bytes.len() as u64 {
                return Err(internal(format!(
                    "resource \"{uri}\": the listed size is {size} but the read returned {} bytes",
                    contents.bytes.len()
                )));
            }
        }
        let mime_type = entry
            .and_then(|entry| entry.mime_type.as_deref())
            .or(contents.mime_type.as_deref());
        Ok((
            content_item(uri, mime_type, &contents.bytes, Some(&contents.meta)),
            true,
        ))
    }

    /// The catalog, or `-32601` for `method` on a server without one.
    fn catalog(&self, method: &str) -> Result<&SkillCatalog, ErrorData> {
        self.inner
            .skills
            .as_ref()
            .ok_or_else(|| method_not_found(method))
    }

    /// The catalog when it serves directory reads, or `-32601`.
    fn directory_catalog(&self) -> Result<&SkillCatalog, ErrorData> {
        match self.inner.skills.as_ref() {
            Some(skills) if skills.directory_read() => Ok(skills),
            _ => Err(method_not_found(DIRECTORY_READ)),
        }
    }

    /// `skills/list` (S3): every entry in catalog order, one page.
    pub(super) fn serve_list_skills(
        &self,
        cursor: Option<&String>,
        context: &RequestContext<RoleServer>,
    ) -> Result<ListSkillsResult, ErrorData> {
        let skills = self.catalog(SKILLS_LIST)?;
        refuse_cursor(cursor)?;
        let mut result = ListSkillsResult::with_all_items(skills.skill_entries());
        if confirmations::is_modern(context) {
            result.ttl_ms = Some(self.resources_ttl_ms());
            result.cache_scope = Some(CacheScope::Public);
        } else {
            result.result_type = None;
        }
        Ok(result)
    }

    /// `skills/get` (S4): the entry whose `uri` is `uri` exactly, or `-32602` with `data.uri`.
    pub(super) fn serve_get_skill(
        &self,
        uri: &str,
        context: &RequestContext<RoleServer>,
    ) -> Result<GetSkillResult, ErrorData> {
        let skills = self.catalog(SKILLS_GET)?;
        let entry = skills.entry(uri).ok_or_else(|| not_found(uri))?;
        let mut result = GetSkillResult::new(entry.clone());
        if confirmations::is_modern(context) {
            result = result
                .with_ttl_ms(self.resources_ttl_ms())
                .with_cache_scope(CacheScope::Public);
        } else {
            result.result_type = None;
        }
        Ok(result)
    }

    /// `resources/directory/read` (S6): the direct children of a skill directory, or `-32602`
    /// with `data.uri`; `-32601` while directory reads are off.
    pub(super) fn serve_read_directory(
        &self,
        uri: &str,
        context: &RequestContext<RoleServer>,
    ) -> Result<ReadResourceDirectoryResult, ErrorData> {
        let children = self
            .directory_catalog()?
            .directory(uri)
            .ok_or_else(|| not_found(uri))?;
        serde_json::from_value(with_hints(
            json!({ "resources": children }),
            confirmations::is_modern(context),
            self.resources_ttl_ms(),
            "public",
        ))
        .map_err(internal)
    }

    /// The Skills extension's methods when their params do not parse as `rmcp`'s typed request
    /// (a missing `uri` or one that is not a string), and any other custom method.
    /// `rmcp` hands these to
    /// [`ServerHandler::on_custom_request`](rmcp::ServerHandler::on_custom_request); they get the
    /// answers the typed methods give.
    pub(super) async fn serve_custom_request(
        &self,
        request: CustomRequest,
        context: &RequestContext<RoleServer>,
    ) -> Result<CustomResult, ErrorData> {
        let method = request.method.as_str();
        let params = request.params.as_ref();
        let uri = || -> Result<&str, ErrorData> {
            params
                .and_then(|params| params.get("uri"))
                .and_then(Value::as_str)
                .ok_or_else(|| ErrorData::invalid_params("params.uri must be a string", None))
        };
        let result = match method {
            SKILLS_LIST => {
                let cursor = params
                    .and_then(|params| params.get("cursor"))
                    .map(|cursor| cursor.as_str().unwrap_or_default().to_owned());
                serde_json::to_value(self.serve_list_skills(cursor.as_ref(), context)?)
            }
            SKILLS_GET => {
                self.catalog(method)?;
                serde_json::to_value(self.serve_get_skill(uri()?, context)?)
            }
            DIRECTORY_READ => {
                self.directory_catalog()?;
                serde_json::to_value(self.serve_read_directory(uri()?, context)?)
            }
            _ => return Err(method_not_found(method)),
        };
        Ok(CustomResult::new(result.map_err(internal)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schemes_need_rfc_3986_syntax() {
        assert_eq!(scheme_of("file:///a"), Some("file"));
        assert_eq!(scheme_of("ui://a/b.html"), Some("ui"));
        assert_eq!(scheme_of("a+b-c.d:x"), Some("a+b-c.d"));
        for bad in [
            "",
            "no-scheme",
            "1a:x",
            ":x",
            "a b:x",
            "a:b c",
            "a:b\nc",
            "/a/b",
        ] {
            assert_eq!(scheme_of(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn entries_are_checked() {
        let ok = |entry: ResourceEntry| check_entries(&[entry]);
        assert!(ok(ResourceEntry::new("file:///a", "a")).is_ok());
        assert!(ok(ResourceEntry::new("file:///a", "a").with_bytes("x")).is_ok());
        assert!(
            ok(ResourceEntry::new("file:///a", "a").with_meta("com.example/k", json!(1))).is_ok()
        );
        assert!(
            ok(ResourceEntry::new("ui://v/a.html", "v").with_mime_type(MCP_APP_MIME_TYPE)).is_ok()
        );
        for (entry, expected) in [
            (ResourceEntry::new("a", "a"), "scheme"),
            (ResourceEntry::new("file:///a", ""), "name"),
            (ResourceEntry::new("skill://a/SKILL.md", "a"), "skill"),
            (ResourceEntry::new("SKILL://a/SKILL.md", "a"), "skill"),
            (ResourceEntry::new("ui://v/a.html", "v"), "mimeType"),
            (
                ResourceEntry::new("ui://v/a.html", "v").with_mime_type("text/html"),
                "mimeType",
            ),
            (
                ResourceEntry::new("file:///a", "a").with_meta("ui", json!({})),
                "ui",
            ),
            (
                ResourceEntry::new("file:///a", "a").with_meta("dev.afd/digest", json!("x")),
                "dev.afd/digest",
            ),
            (
                ResourceEntry::new("file:///a", "a")
                    .with_bytes("xy")
                    .with_size(3),
                "size",
            ),
        ] {
            let error = ok(entry).unwrap_err();
            assert!(error.contains(expected), "{expected}: {error}");
        }
        let twice = [
            ResourceEntry::new("file:///a", "a"),
            ResourceEntry::new("file:///a", "b"),
        ];
        assert!(check_entries(&twice).unwrap_err().contains("another entry"));
    }

    #[test]
    fn static_entries_carry_size_and_digest() {
        let entry = ResourceEntry::new("file:///a", "a")
            .with_mime_type("text/plain")
            .with_text("abc");
        let item = entry.to_json();
        assert_eq!(item["size"], 3);
        assert_eq!(
            item["_meta"][DIGEST_META_KEY],
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn content_is_text_or_blob() {
        assert_eq!(
            content_item("file:///a", Some("text/plain"), b"hi", None),
            json!({ "uri": "file:///a", "mimeType": "text/plain", "text": "hi" })
        );
        assert_eq!(
            content_item("file:///a", None, &[0xff, 0x00, 0xfe], None),
            json!({ "uri": "file:///a", "blob": "/wD+" })
        );
    }
}
