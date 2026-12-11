//! How large one message on a mounted lane may be, each way (phase 6 specification, 10.4; phase 5's 9.3 and its
//! amendments for #4859 and #4860), by its method. The lanes themselves are `mounts.rs`'s.

use serde_json::Value;

/// One JSON-RPC message from the webview, at most 1 MiB, as the web host's.
pub const REQUEST_MAX: usize = 1024 * 1024;
/// A `tools/call`, at most 12 MiB: 8 MiB of a mounted view's files as base64, with room for the rest of the call (phase
/// 5 specification, 9.3's amendment for #4860). The kernel bounds every other argument; any other message keeps
/// [`REQUEST_MAX`].
pub const CALL_REQUEST_MAX: usize = 12 * REQUEST_MAX;
/// A reply, at most 4 MiB, as the web host's `RESPONSE_MAX_BYTES`.
pub const RESPONSE_MAX: usize = 4 * REQUEST_MAX;
/// A `resources/read` reply, at most 12 MiB, as the web host's `RESOURCE_RESPONSE_MAX_BYTES`: an 8 MiB image as
/// base64, with room for its envelope (phase 5 specification, 9.3's amendment for #4859). Every other method keeps
/// [`RESPONSE_MAX`].
pub const RESOURCE_RESPONSE_MAX: usize = 12 * REQUEST_MAX;

/// The most bytes `message` may be: [`CALL_REQUEST_MAX`] for `tools/call`, [`REQUEST_MAX`] otherwise.
pub(crate) fn request_max(message: &Value) -> usize {
    if message.get("method").and_then(Value::as_str) == Some("tools/call") {
        CALL_REQUEST_MAX
    } else {
        REQUEST_MAX
    }
}

/// The most bytes `message`'s reply may be: [`RESOURCE_RESPONSE_MAX`] for `resources/read`, [`RESPONSE_MAX`] otherwise.
pub(crate) fn response_max(message: &Value) -> usize {
    if message.get("method").and_then(Value::as_str) == Some("resources/read") {
        RESOURCE_RESPONSE_MAX
    } else {
        RESPONSE_MAX
    }
}
