//! MCP 2026-07-28 on the `http` lane (phase 5 specification, 7.2; #2137, #3583). The era is stateless over Streamable
//! HTTP: each request names its version in `_meta`, and the server also requires the standard request headers
//! (`MCP-Protocol-Version`, `Mcp-Method`, for the methods that mirror a body field `Mcp-Name`, and for `tools/call`
//! any `Mcp-Param-*` headers declared via `x-mcp-header` in `tools/list`). The page builds the message and never a
//! header, so this host derives them from the message itself and the connection's cached `tools/list` schemas, as the
//! MCP SDK's client does: for a request whose `_meta` names the era, and no other. A 2025 message is sent as before,
//! with its session.
use crate::mounts::RESULT_INVALID;
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

/// The era on which AFD accepts an approver's `_meta["dev.afd/approval"]`, and the only one the page names.
pub const MODERN_VERSION: &str = "2026-07-28";
/// Maximum number of tools cached per HTTP connection for `Mcp-Param-*` derivation.
pub const MAX_CACHED_TOOLS: usize = 1024;
/// The `_meta` key a 2026-07-28 request names its version by.
const VERSION_META_KEY: &str = "io.modelcontextprotocol/protocolVersion";
/// The Base64 sentinel of a header value that is not plain ASCII (SEP-2243's value encoding).
const SENTINEL_PREFIX: &str = "=?base64?";
const SENTINEL_SUFFIX: &str = "?=";
/// A method name's longest header value: JSON-RPC methods are short, and a header is not a place for a long one.
const METHOD_MAX: usize = 128;
/// SEP-2243 `x-mcp-header` keyword and `Mcp-Param-` header prefix.
const X_MCP_HEADER_KEY: &str = "x-mcp-header";
const PARAM_HEADER_PREFIX: &str = "Mcp-Param-";
/// Bounds on `x-mcp-header` scanning so untrusted tool schemas cannot exhaust memory or stack.
const HEADER_NAME_MAX: usize = 128;
const X_MCP_HEADER_MAX_NODES: usize = 10_000;
const X_MCP_HEADER_MAX_DEPTH: usize = 64;
const MAX_PARAM_HEADERS: usize = 64;
/// IEEE-754 / JavaScript `Number.MAX_SAFE_INTEGER` (SEP-2243 integer header conversion bound).
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// JSON Schema keywords whose subschemas SEP-2243 excludes from the `properties`-only reachability chain.
const NON_REACHABLE_SUBSCHEMA_KEYWORDS: &[&str] = &[
    "items",
    "prefixItems",
    "contains",
    "additionalProperties",
    "unevaluatedProperties",
    "unevaluatedItems",
    "propertyNames",
    "patternProperties",
    "dependentSchemas",
    "oneOf",
    "anyOf",
    "allOf",
    "not",
    "if",
    "then",
    "else",
    "$defs",
    "definitions",
];

/// Subschema-carrying keywords whose value is a `name -> subschema` object rather than a single subschema or array.
fn is_object_valued_subschema_keyword(keyword: &str) -> bool {
    matches!(
        keyword,
        "patternProperties" | "dependentSchemas" | "$defs" | "definitions"
    )
}

/// One validated SEP-2243 `x-mcp-header` declaration on a tool's `inputSchema`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParamHeaderDecl {
    /// Property-key chain from `arguments` root to the primitive argument value.
    pub path: Vec<String>,
    /// Validated RFC 9110 token suffix (emitted as `Mcp-Param-{header_name}`).
    pub header_name: String,
}

/// The body field `Mcp-Name` mirrors for `method`, as the SDK's `MCP_NAME_HEADER_SOURCE` lists them.
fn name_source(method: &str) -> Option<&'static str> {
    match method {
        "tools/call" | "prompts/get" => Some("name"),
        "resources/read" => Some("uri"),
        "tasks/get" | "tasks/update" | "tasks/cancel" => Some("taskId"),
        _ => None,
    }
}

/// Whether `value` is a valid RFC 9110 `token` (1*tchar) within our length bound.
fn is_rfc9110_token(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= HEADER_NAME_MAX
        && value.bytes().all(|byte| {
            matches!(
                byte,
                b'!' | b'#'
                    | b'$'
                    | b'%'
                    | b'&'
                    | b'\''
                    | b'*'
                    | b'+'
                    | b'-'
                    | b'.'
                    | b'^'
                    | b'_'
                    | b'`'
                    | b'|'
                    | b'~'
                    | b'0'..=b'9'
                    | b'A'..=b'Z'
                    | b'a'..=b'z'
            )
        })
}

/// Scans a tool's `inputSchema` for SEP-2243 `x-mcp-header` declarations (iterative, bounded).
///
/// Returns `Some(declarations)` when all declarations are valid (possibly empty), or `None` if any
/// `x-mcp-header` declaration violates SEP-2243 (unreachable path, root placement, invalid RFC 9110
/// token, non-primitive type, case-insensitive duplicate, or schema/declaration bounds exceeded).
pub fn scan_param_headers(input_schema: Option<&Value>) -> Option<Vec<ParamHeaderDecl>> {
    let Some(root) = input_schema.filter(|value| value.is_object()) else {
        return Some(Vec::new());
    };
    let mut declarations = Vec::new();
    let mut seen_lower = HashSet::new();
    let mut nodes = 0usize;
    let mut stack: Vec<(&Value, Vec<String>, usize, bool)> = vec![(root, Vec::new(), 0, true)];

    while let Some((node, path, depth, reachable)) = stack.pop() {
        let Some(schema) = node.as_object() else {
            continue;
        };
        nodes += 1;
        if nodes > X_MCP_HEADER_MAX_NODES || depth > X_MCP_HEADER_MAX_DEPTH {
            return None;
        }
        if let Some(raw_val) = schema.get(X_MCP_HEADER_KEY) {
            if !reachable || path.is_empty() {
                return None;
            }
            let raw = raw_val.as_str()?;
            if !is_rfc9110_token(raw) {
                return None;
            }
            let schema_type = schema.get("type").and_then(Value::as_str)?;
            if !matches!(schema_type, "string" | "integer" | "boolean") {
                return None;
            }
            if !seen_lower.insert(raw.to_ascii_lowercase()) {
                return None;
            }
            if declarations.len() >= MAX_PARAM_HEADERS {
                return None;
            }
            declarations.push(ParamHeaderDecl {
                path: path.clone(),
                header_name: raw.to_owned(),
            });
        }
        if let Some(props) = schema.get("properties").and_then(Value::as_object) {
            for (key, child) in props {
                let mut child_path = Vec::with_capacity(path.len() + 1);
                child_path.extend(path.iter().cloned());
                child_path.push(key.clone());
                stack.push((child, child_path, depth + 1, reachable));
            }
        }
        for keyword in NON_REACHABLE_SUBSCHEMA_KEYWORDS {
            let Some(sub) = schema.get(*keyword) else {
                continue;
            };
            if let Some(arr) = sub.as_array() {
                for branch in arr {
                    stack.push((branch, Vec::new(), depth + 1, false));
                }
            } else if is_object_valued_subschema_keyword(keyword)
                && let Some(map) = sub.as_object()
            {
                for branch in map.values() {
                    stack.push((branch, Vec::new(), depth + 1, false));
                }
            } else {
                stack.push((sub, Vec::new(), depth + 1, false));
            }
        }
    }
    Some(declarations)
}

/// Updates `cache` from a modern `tools/list` JSON-RPC response and excludes tools with invalid
/// SEP-2243 `x-mcp-header` declarations from `response["result"]["tools"]`, matching the MCP SDK's
/// `excludeInvalidXMcpHeaderTools`.
///
/// Clears the cache when `request` has no `params.cursor` (first page of a fresh listing), then
/// records each tool's valid `x-mcp-header` declarations (up to [`MAX_CACHED_TOOLS`]) and removes
/// any tool whose declarations are empty or invalid.
pub fn record_tools_list(
    cache: &mut HashMap<String, Vec<ParamHeaderDecl>>,
    request: &Value,
    response: &mut Value,
) {
    if request.get("method").and_then(Value::as_str) != Some("tools/list") {
        return;
    }
    let Some(tools) = response
        .get_mut("result")
        .and_then(|result| result.get_mut("tools"))
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    let has_cursor = request
        .get("params")
        .and_then(|params| params.get("cursor"))
        .is_some_and(|cursor| !cursor.is_null());
    if !has_cursor {
        cache.clear();
    }
    tools.retain(|tool| {
        let Some(name) = tool.get("name").and_then(Value::as_str) else {
            return true;
        };
        match scan_param_headers(tool.get("inputSchema")) {
            Some(decls) => {
                if decls.is_empty() {
                    cache.remove(name);
                } else if cache.contains_key(name) || cache.len() < MAX_CACHED_TOOLS {
                    cache.insert(name.to_owned(), decls);
                }
                true
            }
            None => {
                cache.remove(name);
                false
            }
        }
    });
}

/// Looks up `path` inside a JSON object hierarchy.
fn value_at_path<'a>(root: &'a Value, path: &[String]) -> Option<&'a Value> {
    let mut node = root;
    for key in path {
        node = node.as_object()?.get(key)?;
    }
    Some(node)
}

/// Converts a JSON primitive to its SEP-2243 header string representation, or `None` if omitted.
fn param_primitive_to_string(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(if *b { "true" } else { "false" }.to_owned()),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER)
                    .contains(&i)
                    .then(|| i.to_string())
            } else if let Some(u) = n.as_u64() {
                (u <= MAX_SAFE_INTEGER as u64).then(|| u.to_string())
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    None
                } else if f.fract() == 0.0 {
                    (f.abs() <= MAX_SAFE_INTEGER as f64).then(|| (f as i64).to_string())
                } else {
                    Some(n.to_string())
                }
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Whether `value` must be sent as the Base64 sentinel: empty, padded with whitespace, holding a byte outside
/// `0x20..=0x7E` and tab, or already shaped like the sentinel (the SDK's `needsBase64`).
fn needs_base64(value: &str) -> bool {
    value.is_empty()
        || (value.starts_with(SENTINEL_PREFIX) && value.ends_with(SENTINEL_SUFFIX))
        || value != value.trim_matches(|c| c == ' ' || c == '\t')
        || !value
            .bytes()
            .all(|byte| byte == b'\t' || (0x20..=0x7e).contains(&byte))
}

/// Standard Base64 with padding, of `bytes`.
fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let triple = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for index in 0..4 {
            if index <= chunk.len() {
                out.push(char::from(
                    ALPHABET[((triple >> (18 - 6 * index)) & 0x3f) as usize],
                ));
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// A header value for `value`: itself when it is a plain field value, otherwise the Base64 sentinel of its UTF-8.
pub fn header_value(value: &str) -> String {
    if needs_base64(value) {
        format!(
            "{SENTINEL_PREFIX}{}{SENTINEL_SUFFIX}",
            base64(value.as_bytes())
        )
    } else {
        value.to_owned()
    }
}

/// Ordered `(name, value)` HTTP headers emitted for an MCP 2026-07-28 request.
pub type EraHeaders = Vec<(Cow<'static, str>, String)>;

/// The era's headers for `message` without `Mcp-Param-*` declarations.
#[cfg(test)]
pub fn headers(message: &Value) -> Result<Option<EraHeaders>, &'static str> {
    headers_with_params(message, None)
}

/// The era's headers for `message`, including any `Mcp-Param-*` headers for `tools/call` from
/// `param_decls`, or `None` for a message the era does not cover: a 2025 message, a notification
/// or a response. A request that names another version, or a method no header may carry, is refused,
/// since the page never builds one: `MOUNT_RESULT_INVALID`, as a message the host cannot send.
pub fn headers_with_params(
    message: &Value,
    param_decls: Option<&[ParamHeaderDecl]>,
) -> Result<Option<EraHeaders>, &'static str> {
    let (Some(method), Some(_)) = (message.get("method"), message.get("id")) else {
        return Ok(None);
    };
    let params = message.get("params");
    let Some(version) = params
        .and_then(|params| params.get("_meta"))
        .and_then(|meta| meta.get(VERSION_META_KEY))
    else {
        return Ok(None);
    };
    if version != MODERN_VERSION {
        return Err(RESULT_INVALID);
    }
    let method = method.as_str().ok_or(RESULT_INVALID)?;
    if method.is_empty()
        || method.len() > METHOD_MAX
        || !method.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
    {
        return Err(RESULT_INVALID);
    }
    let mut headers = vec![
        (
            Cow::Borrowed("MCP-Protocol-Version"),
            MODERN_VERSION.to_owned(),
        ),
        (Cow::Borrowed("Mcp-Method"), method.to_owned()),
    ];
    if let Some(field) = name_source(method)
        && let Some(value) = params
            .and_then(|params| params.get(field))
            .and_then(Value::as_str)
    {
        headers.push((Cow::Borrowed("Mcp-Name"), header_value(value)));
    }
    if method == "tools/call"
        && let Some(decls) = param_decls
        && let Some(args) = params.and_then(|params| params.get("arguments"))
    {
        for decl in decls {
            let Some(raw) = value_at_path(args, &decl.path) else {
                continue;
            };
            if raw.is_null() {
                continue;
            }
            let Some(string_value) = param_primitive_to_string(raw) else {
                continue;
            };
            headers.push((
                Cow::Owned(format!("{PARAM_HEADER_PREFIX}{}", decl.header_name)),
                header_value(&string_value),
            ));
        }
    }
    Ok(Some(headers))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn modern(method: &str, params: Value) -> Value {
        let mut params = params;
        params["_meta"] =
            json!({ VERSION_META_KEY: MODERN_VERSION, "dev.loam/scope": { "workspace": "w" } });
        json!({ "jsonrpc": "2.0", "id": 3, "method": method, "params": params })
    }

    #[test]
    fn a_modern_request_gets_the_eras_headers_from_its_own_body() {
        assert_eq!(
            headers(&modern(
                "tools/call",
                json!({ "name": "mail-draft-send", "arguments": {} })
            )),
            Ok(Some(vec![
                (
                    Cow::Borrowed("MCP-Protocol-Version"),
                    "2026-07-28".to_owned()
                ),
                (Cow::Borrowed("Mcp-Method"), "tools/call".to_owned()),
                (Cow::Borrowed("Mcp-Name"), "mail-draft-send".to_owned()),
            ]))
        );
        assert_eq!(
            headers(&modern("server/discover", json!({}))),
            Ok(Some(vec![
                (
                    Cow::Borrowed("MCP-Protocol-Version"),
                    "2026-07-28".to_owned()
                ),
                (Cow::Borrowed("Mcp-Method"), "server/discover".to_owned()),
            ]))
        );
        assert_eq!(
            headers(&modern(
                "resources/read",
                json!({ "uri": "mail://drafts/1" })
            ))
            .unwrap()
            .unwrap()[2],
            (Cow::Borrowed("Mcp-Name"), "mail://drafts/1".to_owned())
        );
    }

    #[test]
    fn a_2025_message_a_notification_and_a_response_get_none() {
        let legacy = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18" } });
        assert_eq!(headers(&legacy), Ok(None));
        let mut notification = modern("notifications/cancelled", json!({}));
        notification.as_object_mut().unwrap().remove("id");
        assert_eq!(headers(&notification), Ok(None));
        assert_eq!(
            headers(&json!({ "jsonrpc": "2.0", "id": 1, "result": {} })),
            Ok(None)
        );
    }

    #[test]
    fn another_version_or_an_unsendable_method_is_refused() {
        let mut other = modern("tools/list", json!({}));
        other["params"]["_meta"][VERSION_META_KEY] = json!("2026-07-28\r\nX-Injected: 1");
        assert_eq!(headers(&other), Err(RESULT_INVALID));
        other["params"]["_meta"][VERSION_META_KEY] = json!(20260728);
        assert_eq!(headers(&other), Err(RESULT_INVALID));
        assert_eq!(
            headers(&modern("tools/list\r\nX: 1", json!({}))),
            Err(RESULT_INVALID)
        );
        assert_eq!(headers(&modern("", json!({}))), Err(RESULT_INVALID));
        assert_eq!(
            headers(&modern(&"m".repeat(129), json!({}))),
            Err(RESULT_INVALID)
        );
    }

    #[test]
    fn a_name_that_is_not_a_plain_field_value_is_sent_as_the_base64_sentinel() {
        assert_eq!(header_value("hello-greet"), "hello-greet");
        assert_eq!(header_value("a b\tc"), "a b\tc");
        // As the SDK's `utf8ToBase64`: the UTF-8 bytes, standard alphabet, padded.
        assert_eq!(header_value("café"), "=?base64?Y2Fmw6k=?=");
        assert_eq!(header_value(" padded"), "=?base64?IHBhZGRlZA==?=");
        assert_eq!(header_value(""), "=?base64??=");
        assert_eq!(header_value("line\nbreak"), "=?base64?bGluZQpicmVhaw==?=");
        assert_eq!(
            header_value("=?base64?eA==?="),
            "=?base64?PT9iYXNlNjQ/ZUE9PT89?="
        );
        for (input, encoded) in [
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg=="),
        ] {
            assert_eq!(base64(input.as_bytes()), encoded);
        }
    }

    #[test]
    fn scans_valid_x_mcp_header_declarations_and_emits_mcp_param_headers() {
        let schema = json!({
            "type": "object",
            "properties": {
                "tenant": { "type": "string", "x-mcp-header": "Tenant-Id" },
                "limit": { "type": "integer", "x-mcp-header": "Limit" },
                "dryRun": { "type": "boolean", "x-mcp-header": "Dry-Run" },
                "nested": {
                    "type": "object",
                    "properties": {
                        "label": { "type": "string", "x-mcp-header": "Nested-Label" }
                    }
                },
                "optional": { "type": "string", "x-mcp-header": "Optional-Key" }
            }
        });
        let decls = scan_param_headers(Some(&schema)).expect("valid schema");
        assert_eq!(decls.len(), 5);

        let req = modern(
            "tools/call",
            json!({
                "name": "doc-search",
                "arguments": {
                    "tenant": "acme",
                    "limit": 25,
                    "dryRun": true,
                    "nested": { "label": "café" },
                    "optional": null
                }
            }),
        );
        let emitted = headers_with_params(&req, Some(&decls)).unwrap().unwrap();
        let map: HashMap<String, String> = emitted
            .into_iter()
            .map(|(k, v)| (k.into_owned(), v))
            .collect();
        assert_eq!(
            map.get("MCP-Protocol-Version").map(String::as_str),
            Some("2026-07-28")
        );
        assert_eq!(
            map.get("Mcp-Method").map(String::as_str),
            Some("tools/call")
        );
        assert_eq!(map.get("Mcp-Name").map(String::as_str), Some("doc-search"));
        assert_eq!(
            map.get("Mcp-Param-Tenant-Id").map(String::as_str),
            Some("acme")
        );
        assert_eq!(map.get("Mcp-Param-Limit").map(String::as_str), Some("25"));
        assert_eq!(
            map.get("Mcp-Param-Dry-Run").map(String::as_str),
            Some("true")
        );
        assert_eq!(
            map.get("Mcp-Param-Nested-Label").map(String::as_str),
            Some("=?base64?Y2Fmw6k=?=")
        );
        assert!(!map.contains_key("Mcp-Param-Optional-Key"));
    }

    #[test]
    fn rejects_invalid_x_mcp_header_schemas_per_sep_2243() {
        // Root-level x-mcp-header is invalid.
        assert_eq!(
            scan_param_headers(Some(&json!({ "type": "string", "x-mcp-header": "Root" }))),
            None
        );
        // `number` is forbidden (only string/integer/boolean).
        assert_eq!(
            scan_param_headers(Some(&json!({
                "type": "object",
                "properties": { "ratio": { "type": "number", "x-mcp-header": "Ratio" } }
            }))),
            None
        );
        // Non-reachable under `items` / `oneOf` / `$defs`.
        assert_eq!(
            scan_param_headers(Some(&json!({
                "type": "object",
                "properties": {
                    "tags": {
                        "type": "array",
                        "items": { "type": "string", "x-mcp-header": "Tag" }
                    }
                }
            }))),
            None
        );
        assert_eq!(
            scan_param_headers(Some(&json!({
                "type": "object",
                "oneOf": [{ "type": "object", "properties": { "a": { "type": "string", "x-mcp-header": "A" } } }]
            }))),
            None
        );
        // Invalid RFC 9110 token (CRLF / space / colon / empty).
        for bad in ["", "Bad Name", "Bad:Name", "Bad\r\nInject: 1"] {
            assert_eq!(
                scan_param_headers(Some(&json!({
                    "type": "object",
                    "properties": { "x": { "type": "string", "x-mcp-header": bad } }
                }))),
                None,
                "expected {bad:?} to be rejected"
            );
        }
        // Case-insensitive duplicate header name.
        assert_eq!(
            scan_param_headers(Some(&json!({
                "type": "object",
                "properties": {
                    "a": { "type": "string", "x-mcp-header": "Tenant-Id" },
                    "b": { "type": "string", "x-mcp-header": "tenant-id" }
                }
            }))),
            None
        );
    }

    #[test]
    fn record_tools_list_replaces_on_first_page_extends_on_cursor_and_excludes_invalid_tools() {
        let mut cache = HashMap::new();
        let page1_req = modern("tools/list", json!({}));
        let mut page1_res = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "result": {
                "tools": [
                    {
                        "name": "tool-a",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "id": { "type": "string", "x-mcp-header": "Item-Id" } }
                        }
                    },
                    {
                        "name": "tool-plain",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "id": { "type": "string" } }
                        }
                    },
                    {
                        "name": "tool-bad",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "n": { "type": "number", "x-mcp-header": "Bad" } }
                        }
                    }
                ],
                "nextCursor": "c2"
            }
        });
        record_tools_list(&mut cache, &page1_req, &mut page1_res);
        assert!(cache.contains_key("tool-a"));
        assert!(!cache.contains_key("tool-bad"));
        // Invalid SEP-2243 tool is excluded from the returned listing; valid tools stay.
        let names: Vec<&str> = page1_res["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(names, vec!["tool-a", "tool-plain"]);

        let page2_req = modern("tools/list", json!({ "cursor": "c2" }));
        let mut page2_res = json!({
            "jsonrpc": "2.0",
            "id": 4,
            "result": {
                "tools": [
                    {
                        "name": "tool-b",
                        "inputSchema": {
                            "type": "object",
                            "properties": { "flag": { "type": "boolean", "x-mcp-header": "Flag" } }
                        }
                    }
                ]
            }
        });
        record_tools_list(&mut cache, &page2_req, &mut page2_res);
        assert!(cache.contains_key("tool-a"));
        assert!(cache.contains_key("tool-b"));

        // Fresh cursor-less page clears stale tools.
        let mut fresh_res = json!({ "jsonrpc": "2.0", "id": 5, "result": { "tools": [] } });
        record_tools_list(&mut cache, &page1_req, &mut fresh_res);
        assert!(cache.is_empty());
    }

    #[test]
    fn param_primitive_to_string_enforces_safe_integer_bounds_and_omits_non_primitives() {
        assert_eq!(
            param_primitive_to_string(&json!(MAX_SAFE_INTEGER)),
            Some("9007199254740991".to_owned())
        );
        assert_eq!(
            param_primitive_to_string(&json!(-MAX_SAFE_INTEGER)),
            Some("-9007199254740991".to_owned())
        );
        assert_eq!(
            param_primitive_to_string(&json!(MAX_SAFE_INTEGER + 1)),
            None
        );
        assert_eq!(
            param_primitive_to_string(&json!(-MAX_SAFE_INTEGER - 1)),
            None
        );
        assert_eq!(
            param_primitive_to_string(&json!(42.0)),
            Some("42".to_owned())
        );
        // Float-encoded integers beyond Number.MAX_SAFE_INTEGER must be omitted.
        assert_eq!(
            param_primitive_to_string(&json!(9007199254740992.0_f64)),
            None
        );
        assert_eq!(param_primitive_to_string(&json!(1e20_f64)), None);
        assert_eq!(param_primitive_to_string(&json!([1, 2])), None);
        assert_eq!(param_primitive_to_string(&json!({ "a": 1 })), None);
    }

    #[test]
    fn tasks_get_and_cancel_carry_task_id_in_mcp_name_header() {
        for method in ["tasks/get", "tasks/cancel"] {
            let req = modern(method, json!({ "taskId": "up_task_42" }));
            let emitted = headers(&req).unwrap().unwrap();
            let map: HashMap<String, String> = emitted
                .into_iter()
                .map(|(k, v)| (k.into_owned(), v))
                .collect();
            assert_eq!(
                map.get("MCP-Protocol-Version").map(String::as_str),
                Some("2026-07-28")
            );
            assert_eq!(map.get("Mcp-Method").map(String::as_str), Some(method));
            assert_eq!(map.get("Mcp-Name").map(String::as_str), Some("up_task_42"));
        }
    }
}
