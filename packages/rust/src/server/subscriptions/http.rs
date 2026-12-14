//! Streamable HTTP SSE transport binding for modern `2026-07-28` MCP resource subscriptions
//! (`spec/resource-subscriptions.md`, RS2–RS5).

use std::collections::VecDeque;
use std::convert::Infallible;
use std::error::Error as StdError;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use futures_util::stream;
use http::header::{ACCEPT, CACHE_CONTROL, CONTENT_TYPE, ORIGIN, WWW_AUTHENTICATE};
use http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode};
use http_body::{Body, Frame};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt as _, Full, LengthLimitError, Limited, StreamBody};
use rmcp::model::NumberOrString;
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::server::card::reject_disallowed_host;
use crate::server::McpServer;

use super::hub::{
    AdmittedListenHandle, ListenAdmissionInput, ResourceSubscriptionHub,
    SubscriptionAdmissionRefusal, SubscriptionDeliverySink, SubscriptionTransport,
};
use super::wire::{
    ack_message, json_rpc_error_value, listen_complete_message, modern_update_message,
    parse_json_rpc_id, supported_protocol_versions, validate_modern_meta_envelope,
    PROTOCOL_VERSION_META_KEY,
};

const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(30);

fn sse_frame(payload: &Value) -> String {
    format!("event: message\ndata: {payload}\n\n")
}

fn boxed_full(response: Response<Full<Bytes>>) -> Response<BoxBody<Bytes, Infallible>> {
    response.map(|body| body.map_err(|never: Infallible| match never {}).boxed())
}

fn json_http_response(
    status: StatusCode,
    payload: &Value,
    challenge: Option<&str>,
) -> Response<BoxBody<Bytes, Infallible>> {
    let mut response = Response::new(Full::new(Bytes::from(payload.to_string())));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Some(challenge) = challenge {
        if let Ok(value) = HeaderValue::from_str(challenge) {
            response.headers_mut().insert(WWW_AUTHENTICATE, value);
        }
    }
    boxed_full(response)
}

fn json_rpc_http_error(
    status: StatusCode,
    id: Option<&NumberOrString>,
    code: i32,
    message: &str,
    data: Option<&Value>,
) -> Response<BoxBody<Bytes, Infallible>> {
    json_http_response(status, &json_rpc_error_value(id, code, message, data), None)
}

fn refusal_to_http_response(
    id: &NumberOrString,
    refusal: SubscriptionAdmissionRefusal,
) -> Response<BoxBody<Bytes, Infallible>> {
    match refusal {
        SubscriptionAdmissionRefusal::HttpAuth {
            status,
            challenge,
            body,
        } => json_http_response(status, &body, challenge.as_deref()),
        SubscriptionAdmissionRefusal::RpcError {
            code,
            message,
            data,
        } => json_rpc_http_error(StatusCode::OK, Some(id), code, &message, data.as_ref()),
    }
}

fn is_json_content_type(headers: &HeaderMap) -> bool {
    headers
        .get_all(CONTENT_TYPE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|v| {
            v.split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
}

fn accepts_event_stream(headers: &HeaderMap) -> bool {
    headers
        .get_all(ACCEPT)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|header| {
            header.split(',').any(|part| {
                let media = part.split(';').next().unwrap_or_default().trim();
                media.eq_ignore_ascii_case("text/event-stream")
                    || media.eq_ignore_ascii_case("text/*")
                    || media == "*/*"
            })
        })
}

fn normalize_origin_host(host: &str) -> String {
    host.trim_matches('[')
        .trim_matches(']')
        .to_ascii_lowercase()
}

fn default_origin_port(scheme: &str) -> Option<u16> {
    match scheme {
        "http" => Some(80),
        "https" => Some(443),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum NormalizedOrigin {
    Null,
    Tuple {
        scheme: String,
        host: String,
        port: Option<u16>,
    },
}

fn parse_origin_value(value: &str) -> Option<NormalizedOrigin> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if value.eq_ignore_ascii_case("null") {
        return Some(NormalizedOrigin::Null);
    }
    let uri = http::Uri::try_from(value).ok()?;
    let scheme = uri.scheme_str()?.to_ascii_lowercase();
    let authority = uri.authority()?;
    Some(NormalizedOrigin::Tuple {
        scheme,
        host: normalize_origin_host(authority.host()),
        port: authority.port_u16(),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AllowedOriginPort {
    Any,
    Unspecified,
    Exact(u16),
}

impl AllowedOriginPort {
    fn matches(self, scheme: &str, port: Option<u16>) -> bool {
        match self {
            Self::Any | Self::Unspecified => true,
            Self::Exact(allowed) => port.or_else(|| default_origin_port(scheme)) == Some(allowed),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AllowedOrigin {
    Null,
    Tuple {
        scheme: String,
        host: String,
        port: AllowedOriginPort,
    },
}

fn parse_allowed_origin(value: &str) -> Option<AllowedOrigin> {
    let value = value.trim();
    if let Some(base) = value.strip_suffix(":*") {
        let NormalizedOrigin::Tuple {
            scheme,
            host,
            port: None,
        } = parse_origin_value(base)?
        else {
            return None;
        };
        return Some(AllowedOrigin::Tuple {
            scheme,
            host,
            port: AllowedOriginPort::Any,
        });
    }
    Some(match parse_origin_value(value)? {
        NormalizedOrigin::Null => AllowedOrigin::Null,
        NormalizedOrigin::Tuple { scheme, host, port } => AllowedOrigin::Tuple {
            scheme,
            host,
            port: port.map_or(AllowedOriginPort::Unspecified, AllowedOriginPort::Exact),
        },
    })
}

fn origin_is_allowed(origin: &NormalizedOrigin, allowed_origins: &[String]) -> bool {
    allowed_origins
        .iter()
        .filter_map(|raw| parse_allowed_origin(raw))
        .any(|allowed| match (&allowed, origin) {
            (AllowedOrigin::Null, NormalizedOrigin::Null) => true,
            (
                AllowedOrigin::Tuple {
                    scheme: a_scheme,
                    host: a_host,
                    port: a_port,
                },
                NormalizedOrigin::Tuple { scheme, host, port },
            ) => a_scheme == scheme && a_host == host && a_port.matches(scheme, *port),
            _ => false,
        })
}

fn reject_disallowed_origin(
    headers: &HeaderMap,
    allowed_origins: &[String],
) -> Option<Response<BoxBody<Bytes, Infallible>>> {
    let mut origins = headers.get_all(ORIGIN).iter();
    let first = origins.next()?;
    if origins.next().is_some() {
        let mut response = Response::new(Full::new(Bytes::from_static(
            b"Forbidden: Duplicate Origin header",
        )));
        *response.status_mut() = StatusCode::FORBIDDEN;
        return Some(boxed_full(response));
    }
    let parsed = first.to_str().ok().and_then(parse_origin_value);
    let allowed = parsed
        .as_ref()
        .is_some_and(|origin| origin_is_allowed(origin, allowed_origins));
    if allowed {
        return None;
    }
    let mut response = Response::new(Full::new(Bytes::from_static(
        b"Forbidden: Origin header is not allowed",
    )));
    *response.status_mut() = StatusCode::FORBIDDEN;
    Some(boxed_full(response))
}

/// True when an HTTP request targets modern `subscriptions/listen` via `Mcp-Method`.
pub(crate) fn is_http_listen_request(method: &Method, headers: &HeaderMap) -> bool {
    if method != Method::POST {
        return false;
    }
    headers
        .get_all("mcp-method")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|v| v.trim() == "subscriptions/listen")
}

struct HttpSseInner {
    pending: VecDeque<String>,
    closed: bool,
    aborted: bool,
    send_complete: bool,
}

struct HttpSseState {
    inner: Mutex<HttpSseInner>,
    notify: Notify,
}

struct HttpSseSink {
    state: Arc<HttpSseState>,
    handle: AdmittedListenHandle,
}

impl SubscriptionDeliverySink for HttpSseSink {
    fn send_update(&self, uri: &str) {
        let mut st = self
            .state
            .inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if st.closed || st.aborted {
            return;
        }
        // RS5 slow-reader backpressure: drop overflow, abort stream without graceful result,
        // and release the capacity slot immediately.
        if st.pending.len() >= self.handle.max_pending_events {
            st.pending.clear();
            st.closed = true;
            st.aborted = true;
            drop(st);
            self.handle.release();
            self.state.notify.notify_one();
            return;
        }
        st.pending
            .push_back(sse_frame(&modern_update_message(&self.handle.id, uri)));
        drop(st);
        self.state.notify.notify_one();
    }

    fn terminate(&self, graceful: bool) {
        let mut st = self
            .state
            .inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if st.closed || st.aborted {
            return;
        }
        st.pending.clear();
        st.closed = true;
        if graceful {
            st.send_complete = true;
        } else {
            st.aborted = true;
        }
        drop(st);
        self.state.notify.notify_one();
    }

    fn terminate_drain(&self) {
        let mut st = self
            .state
            .inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if st.closed || st.aborted {
            return;
        }
        st.closed = true;
        st.send_complete = true;
        drop(st);
        self.state.notify.notify_one();
    }

    fn pending_count(&self) -> usize {
        self.state
            .inner
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pending
            .len()
    }
}

struct SseDropGuard {
    handle: AdmittedListenHandle,
    state: Arc<HttpSseState>,
    _request_guard: Option<Arc<dyn std::any::Any + Send + Sync>>,
}

impl Drop for SseDropGuard {
    fn drop(&mut self) {
        {
            let mut st = self
                .state
                .inner
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            st.closed = true;
            st.pending.clear();
        }
        self.handle.release();
    }
}

enum SseStreamStage {
    InitialAck(Option<String>),
    Streaming,
    Done,
}

struct SseStreamDriver {
    stage: SseStreamStage,
    state: Arc<HttpSseState>,
    complete_frame: String,
    _guard: SseDropGuard,
}

/// Handle an intercepted modern `2026-07-28` HTTP `POST /mcp` `subscriptions/listen` request.
pub(crate) async fn handle_http_listen<B>(
    server: McpServer,
    hub: Arc<ResourceSubscriptionHub>,
    req: Request<B>,
    allowed_hosts: &[String],
    allowed_origins: &[String],
    max_body_bytes: usize,
) -> Response<BoxBody<Bytes, Infallible>>
where
    B: Body<Data = Bytes> + Send + 'static,
    B::Error: Into<Box<dyn StdError + Send + Sync>>,
{
    let (parts, body) = req.into_parts();

    if let Some(err) =
        reject_disallowed_host(parts.version, &parts.uri, &parts.headers, allowed_hosts)
    {
        return boxed_full(err);
    }
    if let Some(err) = reject_disallowed_origin(&parts.headers, allowed_origins) {
        return err;
    }

    let method_values: Vec<&HeaderValue> = parts.headers.get_all("mcp-method").iter().collect();
    if method_values.len() > 1 {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            None,
            -32020,
            "Multiple Mcp-Method header values supplied",
            None,
        );
    }
    if parts.headers.contains_key("mcp-name") {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            None,
            -32020,
            "Mcp-Name header is not allowed on subscriptions/listen",
            None,
        );
    }
    if !is_json_content_type(&parts.headers) {
        return json_rpc_http_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            None,
            -32600,
            "Content-Type must be application/json",
            None,
        );
    }
    if !accepts_event_stream(&parts.headers) {
        return json_rpc_http_error(
            StatusCode::NOT_ACCEPTABLE,
            None,
            -32600,
            "Accept header must include text/event-stream for subscriptions/listen",
            None,
        );
    }

    let bytes = match Limited::new(body, max_body_bytes).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(error) if error.is::<LengthLimitError>() => {
            return json_rpc_http_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                None,
                -32000,
                "Request body is too large",
                None,
            );
        }
        Err(_) => {
            return json_rpc_http_error(
                StatusCode::BAD_REQUEST,
                None,
                -32700,
                "Unable to read request body",
                None,
            );
        }
    };

    let parsed: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(_) => {
            return json_rpc_http_error(StatusCode::BAD_REQUEST, None, -32700, "Parse error", None);
        }
    };

    let parsed_id = parse_json_rpc_id(parsed.get("id"));
    let body_obj = parsed.as_object();
    let jsonrpc_ok = body_obj
        .and_then(|obj| obj.get("jsonrpc"))
        .and_then(Value::as_str)
        == Some("2.0");
    let body_method = body_obj
        .and_then(|obj| obj.get("method"))
        .and_then(Value::as_str);
    if !jsonrpc_ok || parsed_id.is_none() || body_method.is_none() {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            parsed_id.as_ref(),
            -32600,
            "Invalid subscriptions/listen JSON-RPC request",
            None,
        );
    }
    let id = parsed_id.expect("checked is_some()");
    let body_method = body_method.expect("checked is_some()");
    if body_method != "subscriptions/listen" {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            Some(&id),
            -32020,
            &format!(
                "Mcp-Method header `subscriptions/listen` does not match body method `{body_method}`"
            ),
            None,
        );
    }

    // Validate `MCP-Protocol-Version` header and request `_meta` per `spec/http.md` H2.
    let mut proto_headers = parts.headers.get_all("mcp-protocol-version").iter();
    let Some(proto_header_val) = proto_headers.next() else {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            Some(&id),
            -32020,
            "Missing MCP-Protocol-Version header",
            None,
        );
    };
    if proto_headers.next().is_some() {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            Some(&id),
            -32020,
            "Multiple MCP-Protocol-Version header values supplied",
            None,
        );
    }
    let Ok(header_version) = proto_header_val.to_str().map(str::trim) else {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            Some(&id),
            -32020,
            "Invalid MCP-Protocol-Version header encoding",
            None,
        );
    };
    let supported = supported_protocol_versions(&server);
    if !supported.iter().any(|v| v == header_version) {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            Some(&id),
            -32022,
            "Unsupported protocol version",
            Some(&json!({
                "requested": header_version,
                "supported": supported,
            })),
        );
    }

    let meta_version = parsed
        .get("params")
        .and_then(Value::as_object)
        .and_then(|obj| obj.get("_meta"))
        .and_then(Value::as_object)
        .and_then(|meta| meta.get(PROTOCOL_VERSION_META_KEY))
        .and_then(Value::as_str);
    let Some(meta_version) = meta_version else {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            Some(&id),
            -32602,
            "Invalid params: request requires protocolVersion in request _meta",
            None,
        );
    };
    if meta_version != header_version {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            Some(&id),
            -32020,
            &format!(
                "MCP-Protocol-Version header ({header_version}) does not match request _meta protocolVersion ({meta_version})"
            ),
            None,
        );
    }
    if let Err((code, message, data)) = validate_modern_meta_envelope(&server, parsed.get("params"))
    {
        return json_rpc_http_error(
            StatusCode::BAD_REQUEST,
            Some(&id),
            code,
            &message,
            data.as_ref(),
        );
    }

    // Acquire configured lifecycle guards (if any) and hold them for the stream's lifetime.
    let request_guard = match server.acquire_subscription_guard() {
        Ok(guard) => guard,
        Err(message) => {
            return json_rpc_http_error(StatusCode::OK, Some(&id), -32603, &message, None);
        }
    };

    let sse_state = Arc::new(HttpSseState {
        inner: Mutex::new(HttpSseInner {
            pending: VecDeque::new(),
            closed: false,
            aborted: false,
            send_complete: false,
        }),
        notify: Notify::new(),
    });

    let params = parsed.get("params").cloned().unwrap_or(Value::Null);
    let state_for_sink = Arc::clone(&sse_state);
    let outcome = hub
        .admit_listen(
            &server,
            ListenAdmissionInput {
                transport: SubscriptionTransport::Http,
                id: id.clone(),
                params,
                http_parts: Some(parts),
            },
            move |handle| {
                Some(Arc::new(HttpSseSink {
                    state: state_for_sink,
                    handle: handle.clone(),
                }))
            },
        )
        .await;

    let handle = match outcome {
        Ok(handle) => handle,
        Err(refusal) => return refusal_to_http_response(&id, refusal),
    };

    let ack_frame = sse_frame(&ack_message(&handle.id, &handle.uris));
    let complete_frame = sse_frame(&listen_complete_message(
        &handle.id,
        &server.inner.name,
        &server.inner.version,
    ));

    let driver = SseStreamDriver {
        stage: SseStreamStage::InitialAck(Some(ack_frame)),
        state: Arc::clone(&sse_state),
        complete_frame,
        _guard: SseDropGuard {
            handle,
            state: sse_state,
            _request_guard: request_guard,
        },
    };

    let sse_stream = stream::unfold(driver, |mut drv| async move {
        match &mut drv.stage {
            SseStreamStage::InitialAck(ack) => {
                let frame = ack.take().expect("initial ack present once");
                drv.stage = SseStreamStage::Streaming;
                return Some((
                    Ok::<Frame<Bytes>, Infallible>(Frame::data(Bytes::from(frame))),
                    drv,
                ));
            }
            SseStreamStage::Done => return None,
            SseStreamStage::Streaming => {}
        }

        loop {
            let state = Arc::clone(&drv.state);
            let notified = state.notify.notified();
            tokio::pin!(notified);
            // Enable waiter BEFORE checking state so no concurrent `notify_one()` is lost.
            notified.as_mut().enable();

            let next_action = {
                let mut st = state.inner.lock().unwrap_or_else(PoisonError::into_inner);
                if st.aborted {
                    Some(None)
                } else if let Some(frame) = st.pending.pop_front() {
                    Some(Some(frame))
                } else if st.send_complete {
                    st.send_complete = false;
                    Some(Some(drv.complete_frame.clone()))
                } else if st.closed {
                    Some(None)
                } else {
                    None
                }
            };

            if let Some(maybe_frame) = next_action {
                match maybe_frame {
                    Some(frame) => {
                        let was_complete = {
                            let st = state.inner.lock().unwrap_or_else(PoisonError::into_inner);
                            st.closed && !st.send_complete && st.pending.is_empty()
                        };
                        if was_complete {
                            drv.stage = SseStreamStage::Done;
                        }
                        return Some((
                            Ok::<Frame<Bytes>, Infallible>(Frame::data(Bytes::from(frame))),
                            drv,
                        ));
                    }
                    None => {
                        return None;
                    }
                }
            }

            tokio::select! {
                () = notified => {}
                () = tokio::time::sleep(KEEPALIVE_INTERVAL) => {
                    return Some((
                        Ok::<Frame<Bytes>, Infallible>(Frame::data(Bytes::from_static(b": keepalive\n\n"))),
                        drv,
                    ));
                }
            }
        }
    });

    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, HeaderValue::from_static("text/event-stream"))
        .header(
            CACHE_CONTROL,
            HeaderValue::from_static("no-cache, no-transform"),
        )
        .header("x-accel-buffering", HeaderValue::from_static("no"))
        .body(StreamBody::new(sse_stream).boxed())
        .expect("valid SSE response")
}
