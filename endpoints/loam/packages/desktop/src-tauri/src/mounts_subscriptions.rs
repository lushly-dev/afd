//! Acknowledgment-based resource subscription lifecycle for desktop mounts (phase 5 §9.3, #4861).
//!
//! Modern `2026-07-28` `subscriptions/listen` requests reserve a cancellable slot before network
//! I/O, settle `mount_send` as soon as the server emits `notifications/subscriptions/acknowledged`
//! (or returns an immediate JSON-RPC error/result), then continue delivering
//! `notifications/resources/updated` over `loam:mount` indefinitely without hitting
//! `ANSWER_TIMEOUT` and without blocking concurrent `mount_send` calls.
//! Teardown runs via `notifications/cancelled` (cancelling both pending and active HTTP streams or
//! forwarded to stdio) or on `mount_close` / `refresh_bearer`.

use super::proof::{LoopbackTarget, connect_and_verify};
use super::{
    LIMIT, Notify, RESPONSE_MAX, RESULT_INVALID, TOO_LARGE, UNAUTHORIZED, UNREACHABLE, event_data,
    next_event, response_id,
};
use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::{BodyExt, Full};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::Duration;
use tokio::sync::{Mutex, oneshot, watch};
use tokio::task::AbortHandle;

/// Maximum concurrent pending + active subscriptions per open mount handle.
pub(super) const SUBSCRIPTIONS_PER_HANDLE: usize = 8;
/// Maximum bytes buffered for a single SSE event on a long-lived subscription stream (64 KiB).
pub(super) const SUBSCRIPTION_EVENT_MAX: usize = 64 * 1024;
/// Connect timeout for long-lived plain HTTP subscription streams (no total response timeout).
pub(super) const STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|&cancelled| cancelled).await;
}

enum TrackedState {
    Pending(watch::Sender<bool>),
    Active(AbortHandle),
}

struct TrackedHttpSubscription {
    token: u64,
    id: Value,
    state: TrackedState,
}

impl TrackedHttpSubscription {
    fn cancel(&self) -> bool {
        match &self.state {
            TrackedState::Pending(tx) => {
                let _ = tx.send_replace(true);
                false
            }
            TrackedState::Active(abort) => {
                abort.abort();
                true
            }
        }
    }
}

#[derive(Default)]
pub(super) struct HttpSubscriptionState {
    closed: bool,
    bearer_generation: u64,
    next_token: u64,
    entries: HashMap<String, TrackedHttpSubscription>,
}

pub(super) type ActiveHttpSubscriptions = Arc<StdMutex<HttpSubscriptionState>>;
pub(super) type ActiveStdioSubscriptions = Arc<Mutex<HashSet<String>>>;

/// Remove `id_key` only if the stored reservation still carries `token`.
/// Returns `true` when this call removed the active entry (preventing duplicate close notices).
fn remove_if_token_matches(
    subscriptions: &ActiveHttpSubscriptions,
    id_key: &str,
    token: u64,
) -> bool {
    let mut state = subscriptions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if state
        .entries
        .get(id_key)
        .is_some_and(|entry| entry.token == token)
    {
        state.entries.remove(id_key);
        true
    } else {
        false
    }
}

/// RAII reservation guard that releases a pending HTTP slot on early error/cancellation.
struct PendingGuard<'a> {
    subscriptions: &'a ActiveHttpSubscriptions,
    id_key: String,
    token: u64,
    armed: bool,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            remove_if_token_matches(self.subscriptions, &self.id_key, self.token);
        }
    }
}

/// Reserve a pending HTTP subscription slot atomically before any network I/O.
fn reserve_http_slot<'a>(
    subscriptions: &'a ActiveHttpSubscriptions,
    id_val: &Value,
    id_key: &str,
) -> Result<(u64, u64, watch::Receiver<bool>, PendingGuard<'a>), &'static str> {
    let mut state = subscriptions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if state.closed {
        return Err(UNREACHABLE);
    }
    if state.entries.len() >= SUBSCRIPTIONS_PER_HANDLE {
        return Err(LIMIT);
    }
    if state.entries.contains_key(id_key) {
        return Err(RESULT_INVALID);
    }
    state.next_token = state.next_token.wrapping_add(1);
    let token = state.next_token;
    let start_gen = state.bearer_generation;
    let (cancel_tx, cancel_rx) = watch::channel(false);
    state.entries.insert(
        id_key.to_owned(),
        TrackedHttpSubscription {
            token,
            id: id_val.clone(),
            state: TrackedState::Pending(cancel_tx),
        },
    );
    Ok((
        token,
        start_gen,
        cancel_rx,
        PendingGuard {
            subscriptions,
            id_key: id_key.to_owned(),
            token,
            armed: true,
        },
    ))
}

/// Transition a reserved pending HTTP subscription to an active background task atomically,
/// releasing `start_tx` only after the entry is committed so early completion cannot race insertion.
fn activate_http_slot(
    subscriptions: &ActiveHttpSubscriptions,
    id_key: &str,
    token: u64,
    start_gen: u64,
    abort: AbortHandle,
    mut guard: PendingGuard<'_>,
    start_tx: oneshot::Sender<()>,
) -> Result<(), &'static str> {
    let mut state = subscriptions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let valid = !state.closed
        && state.bearer_generation == start_gen
        && matches!(
            state.entries.get(id_key),
            Some(TrackedHttpSubscription {
                token: stored_token,
                state: TrackedState::Pending(_),
                ..
            }) if *stored_token == token
        );
    if !valid {
        abort.abort();
        return Err(UNREACHABLE);
    }
    if let Some(entry) = state.entries.get_mut(id_key) {
        entry.state = TrackedState::Active(abort);
    }
    guard.armed = false;
    drop(state);
    let _ = start_tx.send(());
    Ok(())
}

/// A server-originated JSON-RPC notification safe to forward to `loam:mount`: excludes the
/// host-reserved `dev.loam/` namespace so an untrusted server cannot spoof lifecycle events.
pub(super) fn is_server_notification(value: &Value) -> bool {
    value.is_object()
        && value["method"]
            .as_str()
            .is_some_and(|method| !method.starts_with("dev.loam/"))
        && value.get("id").is_none()
}

pub(super) fn is_subscriptions_listen(message: &Value) -> bool {
    message.get("method").and_then(Value::as_str) == Some("subscriptions/listen")
        && message.get("id").is_some()
}

pub(super) fn cancelled_request_id(message: &Value) -> Option<String> {
    if message.get("method").and_then(Value::as_str) != Some("notifications/cancelled")
        || message.get("id").is_some()
    {
        return None;
    }
    message.pointer("/params/requestId").map(Value::to_string)
}

pub(super) fn ack_subscription_id(value: &Value) -> Option<&Value> {
    if value.get("method").and_then(Value::as_str)
        != Some("notifications/subscriptions/acknowledged")
    {
        return None;
    }
    value.pointer("/params/_meta/io.modelcontextprotocol~1subscriptionId")
}

pub(super) fn synthetic_ack_response(id: &Value, ack_params: &Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": { "acknowledged": ack_params }
    })
}

pub(super) fn subscription_closed_notification(id: Value, graceful: bool) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "dev.loam/subscriptionClosed",
        "params": { "subscriptionId": id, "graceful": graceful }
    })
}

pub(super) fn mount_closed_notification() -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "dev.loam/mountClosed",
        "params": {}
    })
}

/// Cancel a single pending or active HTTP subscription by `requestId` (`notifications/cancelled`).
pub(super) fn cancel_http_subscription(subscriptions: &ActiveHttpSubscriptions, id_key: &str) {
    let removed = subscriptions
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .entries
        .remove(id_key);
    if let Some(tracked) = removed {
        let _ = tracked.cancel();
    }
}

/// Cancel every pending and active HTTP subscription on this handle (on `mount_close` or `refresh_bearer`).
pub(super) fn cancel_all_http_subscriptions(
    subscriptions: &ActiveHttpSubscriptions,
    emit_closed: Option<(u64, &Notify)>,
    mark_closed: bool,
    bump_bearer_gen: bool,
) {
    let drained: Vec<TrackedHttpSubscription> = {
        let mut state = subscriptions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if mark_closed {
            state.closed = true;
        }
        if bump_bearer_gen {
            state.bearer_generation = state.bearer_generation.wrapping_add(1);
        }
        state.entries.drain().map(|(_, tracked)| tracked).collect()
    };
    for tracked in drained {
        let was_active = tracked.cancel();
        if was_active && let Some((handle, notify)) = emit_closed {
            notify(handle, subscription_closed_notification(tracked.id, false));
        }
    }
}

enum InitialOutcome {
    Immediate(Value),
    Ack(Value),
}

/// Push a raw SSE network chunk into `bytes` incrementally line-by-line so `SUBSCRIPTION_EVENT_MAX`
/// is enforced strictly per individual SSE event regardless of network chunk boundaries.
/// When `on_event` returns `Some(stop)` mid-chunk, returns `(stop, remaining_chunk_bytes)` so the
/// caller preserves every trailing event in the same TCP chunk.
fn push_chunk_and_drain<T>(
    bytes: &mut Vec<u8>,
    chunk: &[u8],
    max_event_bytes: usize,
    mut on_event: impl FnMut(Vec<u8>) -> Result<Option<T>, &'static str>,
) -> Result<Option<(T, Vec<u8>)>, &'static str> {
    let mut offset = 0;
    while offset < chunk.len() {
        let next_end = chunk[offset..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|pos| offset + pos + 1)
            .unwrap_or(chunk.len());
        let slice = &chunk[offset..next_end];
        if bytes.len().saturating_add(slice.len()) > max_event_bytes {
            return Err(RESULT_INVALID);
        }
        bytes.extend_from_slice(slice);
        offset = next_end;
        while let Some(event) = next_event(bytes) {
            if let Some(stop) = on_event(event)? {
                return Ok(Some((stop, chunk[offset..].to_vec())));
            }
        }
    }
    Ok(None)
}

fn handle_initial_event(
    event: Vec<u8>,
    id_val: &Value,
    id_key: &str,
    handle: u64,
    notify: &Notify,
) -> Result<Option<InitialOutcome>, &'static str> {
    let Some(value) = event_data(&event)? else {
        return Ok(None);
    };
    if response_id(&value).as_deref() == Some(id_key) {
        return Ok(Some(InitialOutcome::Immediate(value)));
    }
    if is_server_notification(&value) {
        if ack_subscription_id(&value) == Some(id_val) {
            let params = value.get("params").cloned().unwrap_or(Value::Null);
            return Ok(Some(InitialOutcome::Ack(params)));
        }
        notify(handle, value);
    }
    Ok(None)
}

fn handle_live_event(
    event: Vec<u8>,
    id_key: &str,
    handle: u64,
    notify: &Notify,
) -> Result<Option<bool>, &'static str> {
    let Some(value) = event_data(&event)? else {
        return Ok(None);
    };
    if response_id(&value).as_deref() == Some(id_key) {
        return Ok(Some(value.get("result").is_some()));
    }
    if is_server_notification(&value) {
        notify(handle, value);
    }
    Ok(None)
}

/// Process already-buffered SSE events plus any unconsumed trailing bytes from the ack chunk.
/// Returns `Some(graceful)` if the stream received its terminal JSON-RPC response for `id_key`.
fn drain_live_events(
    bytes: &mut Vec<u8>,
    trailing_chunk: &[u8],
    id_key: &str,
    handle: u64,
    notify: &Notify,
) -> Result<Option<bool>, &'static str> {
    while let Some(event) = next_event(bytes) {
        if let Some(graceful) = handle_live_event(event, id_key, handle, notify)? {
            return Ok(Some(graceful));
        }
    }
    if !trailing_chunk.is_empty()
        && let Some((graceful, _)) =
            push_chunk_and_drain(bytes, trailing_chunk, SUBSCRIPTION_EVENT_MAX, |event| {
                handle_live_event(event, id_key, handle, notify)
            })?
    {
        return Ok(Some(graceful));
    }
    Ok(None)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn listen_http_plain(
    handle: u64,
    client: &reqwest::Client,
    url: &str,
    bearer_lock: &StdRwLock<Option<String>>,
    subscriptions: &ActiveHttpSubscriptions,
    message: &Value,
    encoded: Vec<u8>,
    ack_timeout: Duration,
    notify: Notify,
) -> Result<Value, &'static str> {
    let id_val = message.get("id").cloned().ok_or(RESULT_INVALID)?;
    let id_key = id_val.to_string();
    let modern = crate::era::headers_with_params(message, None)?;
    if modern.is_none() {
        return Err(RESULT_INVALID);
    }

    // Reserve slot and snapshot `bearer_generation` BEFORE reading `bearer_lock` so a concurrent
    // `refresh_bearer` (which writes `bearer_lock` then bumps `bearer_generation`) can never pair
    // an old bearer with the new generation.
    let (token, start_gen, mut cancel_rx, guard) =
        reserve_http_slot(subscriptions, &id_val, &id_key)?;
    let bearer = bearer_lock
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();

    let mut request = client
        .post(url)
        .header("Accept", "text/event-stream, application/json")
        .header("Content-Type", "application/json")
        .body(encoded);
    if let Some(bearer) = bearer.as_deref() {
        request = request.bearer_auth(bearer);
    }
    for (name, value) in modern.into_iter().flatten() {
        request = request.header(name.as_ref(), value);
    }

    let deadline = tokio::time::Instant::now() + ack_timeout;
    let response = tokio::select! {
        _ = wait_cancelled(&mut cancel_rx) => return Err(UNREACHABLE),
        res = tokio::time::timeout_at(deadline, request.send()) => {
            res.map_err(|_| UNREACHABLE)?.map_err(|_| UNREACHABLE)?
        }
    };
    let status = response.status();
    if status == 401 || status == 403 {
        return Err(UNAUTHORIZED);
    }
    if status == 413 {
        return Err(TOO_LARGE);
    }
    if !status.is_success() {
        return Err(UNREACHABLE);
    }
    let content_type = response
        .headers()
        .get("Content-Type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let stream = content_type.starts_with("text/event-stream");
    if !stream && !content_type.is_empty() && !content_type.starts_with("application/json") {
        return Err(RESULT_INVALID);
    }

    let mut body = response.bytes_stream();
    let mut bytes = Vec::new();

    if !stream {
        let read_all = tokio::select! {
            _ = wait_cancelled(&mut cancel_rx) => return Err(UNREACHABLE),
            res = tokio::time::timeout_at(deadline, async {
                while let Some(chunk) = body.next().await {
                    let chunk = chunk.map_err(|_| UNREACHABLE)?;
                    if bytes.len().saturating_add(chunk.len()) > RESPONSE_MAX {
                        return Err(RESULT_INVALID);
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok(())
            }) => res.map_err(|_| UNREACHABLE)?,
        };
        read_all?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| RESULT_INVALID)?;
        return if response_id(&value).as_deref() == Some(id_key.as_str()) {
            Ok(value)
        } else {
            Err(RESULT_INVALID)
        };
    }

    let (outcome, trailing_chunk) = tokio::select! {
        _ = wait_cancelled(&mut cancel_rx) => return Err(UNREACHABLE),
        res = tokio::time::timeout_at(deadline, async {
            while let Some(chunk) = body.next().await {
                let chunk = chunk.map_err(|_| UNREACHABLE)?;
                if let Some(found) = push_chunk_and_drain(
                    &mut bytes,
                    &chunk,
                    SUBSCRIPTION_EVENT_MAX,
                    |event| handle_initial_event(event, &id_val, &id_key, handle, &notify),
                )? {
                    return Ok(found);
                }
            }
            Err(RESULT_INVALID)
        }) => res.map_err(|_| UNREACHABLE)??,
    };

    let ack_params = match outcome {
        InitialOutcome::Immediate(immediate) => return Ok(immediate),
        InitialOutcome::Ack(params) => params,
    };

    let (start_tx, start_rx) = oneshot::channel();
    let subs_clone = subscriptions.clone();
    let id_val_bg = id_val.clone();
    let id_key_bg = id_key.clone();
    let task = tokio::spawn(async move {
        if start_rx.await.is_err() {
            return;
        }
        let mut graceful = false;
        match drain_live_events(&mut bytes, &trailing_chunk, &id_key_bg, handle, &notify) {
            Ok(Some(done_graceful)) => {
                graceful = done_graceful;
            }
            Ok(None) => {
                while let Some(chunk) = body.next().await {
                    let Ok(chunk) = chunk else { break };
                    match push_chunk_and_drain(
                        &mut bytes,
                        &chunk,
                        SUBSCRIPTION_EVENT_MAX,
                        |event| handle_live_event(event, &id_key_bg, handle, &notify),
                    ) {
                        Ok(Some((done_graceful, _))) => {
                            graceful = done_graceful;
                            break;
                        }
                        Ok(None) => {}
                        Err(_) => break,
                    }
                }
            }
            Err(_) => {}
        }
        if remove_if_token_matches(&subs_clone, &id_key_bg, token) {
            notify(
                handle,
                subscription_closed_notification(id_val_bg, graceful),
            );
        }
    });

    activate_http_slot(
        subscriptions,
        &id_key,
        token,
        start_gen,
        task.abort_handle(),
        guard,
        start_tx,
    )?;
    Ok(synthetic_ack_response(&id_val, &ack_params))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn listen_http_verified(
    handle: u64,
    target: &LoopbackTarget,
    proof_key: &str,
    proof_timeout: Duration,
    bearer_lock: &StdRwLock<Option<String>>,
    subscriptions: &ActiveHttpSubscriptions,
    message: &Value,
    encoded: Vec<u8>,
    ack_timeout: Duration,
    notify: Notify,
) -> Result<Value, &'static str> {
    let id_val = message.get("id").cloned().ok_or(RESULT_INVALID)?;
    let id_key = id_val.to_string();
    let modern = crate::era::headers_with_params(message, None)?;
    if modern.is_none() {
        return Err(RESULT_INVALID);
    }

    let (token, start_gen, mut cancel_rx, guard) =
        reserve_http_slot(subscriptions, &id_val, &id_key)?;
    let bearer = bearer_lock
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();

    // Open a dedicated verified TCP connection so the long-lived SSE stream never blocks `conn_slot`.
    let mut verified = tokio::select! {
        _ = wait_cancelled(&mut cancel_rx) => return Err(UNREACHABLE),
        res = connect_and_verify(target, proof_key, proof_timeout) => res?,
    };

    let mut builder = hyper::Request::builder()
        .method(hyper::Method::POST)
        .uri(target.mcp_path.as_str())
        .header(hyper::header::HOST, target.authority.as_str())
        .header(hyper::header::ACCEPT, "text/event-stream, application/json")
        .header(hyper::header::CONTENT_TYPE, "application/json");
    if let Some(bearer) = bearer.as_deref() {
        builder = builder.header(hyper::header::AUTHORIZATION, format!("Bearer {bearer}"));
    }
    for (name, value) in modern.into_iter().flatten() {
        builder = builder.header(name.as_ref(), value);
    }
    let request = builder
        .body(Full::new(Bytes::from(encoded)))
        .map_err(|_| UNREACHABLE)?;

    let deadline = tokio::time::Instant::now() + ack_timeout;
    let response = tokio::select! {
        _ = wait_cancelled(&mut cancel_rx) => return Err(UNREACHABLE),
        res = tokio::time::timeout_at(deadline, verified.sender.send_request(request)) => {
            res.map_err(|_| UNREACHABLE)?.map_err(|_| UNREACHABLE)?
        }
    };
    let status = response.status();
    if status == hyper::StatusCode::UNAUTHORIZED || status == hyper::StatusCode::FORBIDDEN {
        return Err(UNAUTHORIZED);
    }
    if status == hyper::StatusCode::PAYLOAD_TOO_LARGE {
        return Err(TOO_LARGE);
    }
    if !status.is_success() {
        return Err(UNREACHABLE);
    }
    let content_type = response
        .headers()
        .get(hyper::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let stream = content_type.starts_with("text/event-stream");
    if !stream && !content_type.is_empty() && !content_type.starts_with("application/json") {
        return Err(RESULT_INVALID);
    }

    let mut body = response.into_body();
    let mut bytes = Vec::new();

    if !stream {
        let read_all = tokio::select! {
            _ = wait_cancelled(&mut cancel_rx) => return Err(UNREACHABLE),
            res = tokio::time::timeout_at(deadline, async {
                while let Some(frame) = body.frame().await {
                    let frame = frame.map_err(|_| UNREACHABLE)?;
                    let Some(chunk) = frame.data_ref() else {
                        continue;
                    };
                    if bytes.len().saturating_add(chunk.len()) > RESPONSE_MAX {
                        return Err(RESULT_INVALID);
                    }
                    bytes.extend_from_slice(chunk);
                }
                Ok(())
            }) => res.map_err(|_| UNREACHABLE)?,
        };
        read_all?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| RESULT_INVALID)?;
        return if response_id(&value).as_deref() == Some(id_key.as_str()) {
            Ok(value)
        } else {
            Err(RESULT_INVALID)
        };
    }

    let (outcome, trailing_chunk) = tokio::select! {
        _ = wait_cancelled(&mut cancel_rx) => return Err(UNREACHABLE),
        res = tokio::time::timeout_at(deadline, async {
            while let Some(frame) = body.frame().await {
                let frame = frame.map_err(|_| UNREACHABLE)?;
                let Some(chunk) = frame.data_ref() else {
                    continue;
                };
                if let Some(found) = push_chunk_and_drain(
                    &mut bytes,
                    chunk,
                    SUBSCRIPTION_EVENT_MAX,
                    |event| handle_initial_event(event, &id_val, &id_key, handle, &notify),
                )? {
                    return Ok(found);
                }
            }
            Err(RESULT_INVALID)
        }) => res.map_err(|_| UNREACHABLE)??,
    };

    let ack_params = match outcome {
        InitialOutcome::Immediate(immediate) => return Ok(immediate),
        InitialOutcome::Ack(params) => params,
    };

    let (start_tx, start_rx) = oneshot::channel();
    let subs_clone = subscriptions.clone();
    let id_val_bg = id_val.clone();
    let id_key_bg = id_key.clone();
    let task = tokio::spawn(async move {
        // Keep the dedicated verified connection alive for the life of the SSE stream; aborting
        // this task drops `verified` (and its hyper driver), closing the TCP socket immediately.
        let _keep_alive = verified;
        if start_rx.await.is_err() {
            return;
        }
        let mut graceful = false;
        match drain_live_events(&mut bytes, &trailing_chunk, &id_key_bg, handle, &notify) {
            Ok(Some(done_graceful)) => {
                graceful = done_graceful;
            }
            Ok(None) => {
                while let Some(frame) = body.frame().await {
                    let Ok(frame) = frame else { break };
                    let Some(chunk) = frame.data_ref() else {
                        continue;
                    };
                    match push_chunk_and_drain(&mut bytes, chunk, SUBSCRIPTION_EVENT_MAX, |event| {
                        handle_live_event(event, &id_key_bg, handle, &notify)
                    }) {
                        Ok(Some((done_graceful, _))) => {
                            graceful = done_graceful;
                            break;
                        }
                        Ok(None) => {}
                        Err(_) => break,
                    }
                }
            }
            Err(_) => {}
        }
        if remove_if_token_matches(&subs_clone, &id_key_bg, token) {
            notify(
                handle,
                subscription_closed_notification(id_val_bg, graceful),
            );
        }
    });

    activate_http_slot(
        subscriptions,
        &id_key,
        token,
        start_gen,
        task.abort_handle(),
        guard,
        start_tx,
    )?;
    Ok(synthetic_ack_response(&id_val, &ack_params))
}
