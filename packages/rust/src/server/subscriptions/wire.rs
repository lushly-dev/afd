//! Shared JSON-RPC frame builders and modern envelope validation for resource subscriptions.

use std::sync::Arc;

use rmcp::model::NumberOrString;
use serde_json::{json, Value};

use crate::server::{McpServer, MODERN_PROTOCOL_VERSION};

use super::types::{SERVER_INFO_META_KEY, SUBSCRIPTION_ID_META_KEY};

pub(super) const PROTOCOL_VERSION_META_KEY: &str = "io.modelcontextprotocol/protocolVersion";
pub(super) const CLIENT_CAPABILITIES_META_KEY: &str = "io.modelcontextprotocol/clientCapabilities";

pub(crate) fn ack_message(id: &NumberOrString, uris: &[String]) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "notifications/subscriptions/acknowledged",
        "params": {
            "notifications": {
                "resourceSubscriptions": uris,
            },
            "_meta": {
                SUBSCRIPTION_ID_META_KEY: id,
            },
        },
    })
}

pub(crate) fn modern_update_message(id: &NumberOrString, uri: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "notifications/resources/updated",
        "params": {
            "uri": uri,
            "_meta": {
                SUBSCRIPTION_ID_META_KEY: id,
            },
        },
    })
}

pub(crate) fn legacy_update_message(uri: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "notifications/resources/updated",
        "params": {
            "uri": uri,
        },
    })
}

pub(crate) fn listen_complete_message(id: &NumberOrString, name: &str, version: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "resultType": "complete",
            "_meta": {
                SUBSCRIPTION_ID_META_KEY: id,
                SERVER_INFO_META_KEY: {
                    "name": name,
                    "version": version,
                },
            },
        },
    })
}

pub(super) fn json_rpc_error_value(
    id: Option<&NumberOrString>,
    code: i32,
    message: &str,
    data: Option<&Value>,
) -> Value {
    let mut err = serde_json::Map::new();
    err.insert("code".into(), json!(code));
    err.insert("message".into(), json!(message));
    if let Some(data) = data {
        err.insert("data".into(), data.clone());
    }
    json!({
        "jsonrpc": "2.0",
        "id": id.map_or(Value::Null, |id| json!(id)),
        "error": Value::Object(err),
    })
}

pub(super) fn parse_json_rpc_id(value: Option<&Value>) -> Option<NumberOrString> {
    match value? {
        Value::String(s) => Some(NumberOrString::String(Arc::from(s.as_str()))),
        Value::Number(n) => n.as_i64().map(NumberOrString::Number),
        _ => None,
    }
}

pub(super) fn id_key(id: &NumberOrString) -> String {
    match id {
        NumberOrString::Number(n) => format!("n:{n}"),
        NumberOrString::String(s) => format!("s:{s}"),
    }
}

pub(super) fn has_modern_envelope(params: Option<&Value>) -> bool {
    let Some(meta) = params
        .and_then(Value::as_object)
        .and_then(|obj| obj.get("_meta"))
        .and_then(Value::as_object)
    else {
        return false;
    };
    meta.get(PROTOCOL_VERSION_META_KEY)
        .and_then(Value::as_str)
        .is_some()
        && meta
            .get(CLIENT_CAPABILITIES_META_KEY)
            .is_some_and(Value::is_object)
}

pub(super) fn supported_protocol_versions(server: &McpServer) -> Vec<String> {
    rmcp::ServerHandler::supported_protocol_versions(server)
        .iter()
        .map(|v| v.as_str().to_owned())
        .collect()
}

pub(super) fn validate_modern_meta_envelope(
    server: &McpServer,
    params: Option<&Value>,
) -> Result<&'static str, (i32, String, Option<Value>)> {
    let meta = params
        .and_then(Value::as_object)
        .and_then(|obj| obj.get("_meta"))
        .and_then(Value::as_object);
    let Some(meta) = meta else {
        return Err((
            -32602,
            "Invalid params: request requires protocolVersion in request _meta".to_owned(),
            None,
        ));
    };
    let Some(version) = meta.get(PROTOCOL_VERSION_META_KEY).and_then(Value::as_str) else {
        return Err((
            -32602,
            "Invalid params: request requires protocolVersion in request _meta".to_owned(),
            None,
        ));
    };
    let supported = supported_protocol_versions(server);
    if !supported.iter().any(|v| v == version) {
        return Err((
            -32022,
            "Unsupported protocol version".to_owned(),
            Some(json!({
                "requested": version,
                "supported": supported,
            })),
        ));
    }
    if version != MODERN_PROTOCOL_VERSION {
        return Err((
            -32022,
            "Unsupported protocol version".to_owned(),
            Some(json!({
                "requested": version,
                "supported": [MODERN_PROTOCOL_VERSION],
            })),
        ));
    }
    if !meta
        .get(CLIENT_CAPABILITIES_META_KEY)
        .is_some_and(Value::is_object)
    {
        return Err((
            -32602,
            "Invalid params: request requires clientCapabilities object in request _meta"
                .to_owned(),
            None,
        ));
    }
    Ok(MODERN_PROTOCOL_VERSION)
}
