//! Dual-era stdio NDJSON transport bridge and direct `rmcp::ServerHandler` fallback sink for
//! MCP resource subscriptions (`spec/resource-subscriptions.md`, RS2–RS5).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use rmcp::ServiceExt;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, watch};

use crate::server::{McpServer, ServerError};

use super::hub::{
    AdmittedListenHandle, LegacyStdioConnection, ListenAdmissionInput, ResourceSubscriptionHub,
    SubscriptionAdmissionRefusal, SubscriptionDeliverySink, SubscriptionTransport,
};
use super::wire::{
    ack_message, has_modern_envelope, id_key, json_rpc_error_value, legacy_update_message,
    listen_complete_message, modern_update_message, parse_json_rpc_id,
    validate_modern_meta_envelope,
};

/// Default incoming NDJSON line cap matching `rmcp::transport::async_rw::DEFAULT_MAX_LINE_LENGTH`.
const DEFAULT_MAX_STDIO_LINE_BYTES: usize = 16 * 1024 * 1024;

// ─── Dual-era stdio subscription bridge ──────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StdioEra {
    Unknown,
    Probe,
    Modern,
    Legacy,
}

struct StdioOutFrame {
    line: String,
    done: Option<oneshot::Sender<()>>,
}

fn send_stdio_line(tx: &mpsc::UnboundedSender<StdioOutFrame>, line: String) -> bool {
    tx.send(StdioOutFrame { line, done: None }).is_ok()
}

enum LineRead {
    Line,
    Oversized,
    Eof,
    Io,
}

/// Bounded NDJSON reader matching `rmcp::transport::async_rw::AsyncRwTransport`'s 16 MiB line cap.
///
/// Cancellation-safe across `tokio::select!`: bytes are only consumed after checking the cap, and
/// lines exceeding `max_line_length` are discarded without growing `line_buf`.
struct BoundedLineReader<R> {
    read: BufReader<R>,
    line_buf: Vec<u8>,
    max_line_length: usize,
    discarding: bool,
}

impl<R: AsyncRead + Unpin> BoundedLineReader<R> {
    fn new(read: R, max_line_length: usize) -> Self {
        Self {
            read: BufReader::new(read),
            line_buf: Vec::new(),
            max_line_length,
            discarding: false,
        }
    }

    async fn read_line(&mut self) -> LineRead {
        enum Step {
            Line,
            More,
            EndDiscard,
            Oversized,
            OversizedNeedsDiscard,
        }

        loop {
            let (consumed, step) = {
                let available = match self.read.fill_buf().await {
                    Ok(available) => available,
                    Err(_) => return LineRead::Io,
                };
                if available.is_empty() {
                    if !self.discarding && !self.line_buf.is_empty() {
                        return LineRead::Line;
                    }
                    return LineRead::Eof;
                }

                let newline = available.iter().position(|b| *b == b'\n');
                let take = newline.map_or(available.len(), |idx| idx + 1);

                if self.discarding {
                    (
                        take,
                        newline.map(|_| Step::EndDiscard).unwrap_or(Step::More),
                    )
                } else if self.line_buf.len().saturating_add(take) > self.max_line_length {
                    self.line_buf.clear();
                    (
                        take,
                        if newline.is_some() {
                            Step::Oversized
                        } else {
                            Step::OversizedNeedsDiscard
                        },
                    )
                } else {
                    self.line_buf.extend_from_slice(&available[..take]);
                    (
                        take,
                        if newline.is_some() {
                            Step::Line
                        } else {
                            Step::More
                        },
                    )
                }
            };
            self.read.consume(consumed);

            match step {
                Step::Line => return LineRead::Line,
                Step::More => {}
                Step::EndDiscard => self.discarding = false,
                Step::Oversized => return LineRead::Oversized,
                Step::OversizedNeedsDiscard => {
                    self.discarding = true;
                    return LineRead::Oversized;
                }
            }
        }
    }

    fn take_line(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.line_buf)
    }
}

struct StdioSinkInner {
    closed: bool,
    pending_count: usize,
}

struct StdioQueuedSink {
    out_tx: mpsc::UnboundedSender<StdioOutFrame>,
    max_pending_events: usize,
    format_update: Arc<dyn Fn(&str) -> Value + Send + Sync>,
    format_complete: Option<Arc<dyn Fn() -> Value + Send + Sync>>,
    on_overflow: Arc<dyn Fn() + Send + Sync>,
    on_terminate: Arc<dyn Fn() + Send + Sync>,
    state: Arc<Mutex<StdioSinkInner>>,
    /// Dedicated bounded channel to pace writes and enforce `max_pending_events` accurately through
    /// transport write completion.
    queue_tx: mpsc::Sender<String>,
}

impl StdioQueuedSink {
    fn new(
        out_tx: mpsc::UnboundedSender<StdioOutFrame>,
        max_pending_events: usize,
        format_update: impl Fn(&str) -> Value + Send + Sync + 'static,
        format_complete: Option<Arc<dyn Fn() -> Value + Send + Sync>>,
        on_overflow: impl Fn() + Send + Sync + 'static,
        on_terminate: impl Fn() + Send + Sync + 'static,
    ) -> Arc<Self> {
        let (queue_tx, mut queue_rx) = mpsc::channel::<String>(max_pending_events.max(1));
        let state = Arc::new(Mutex::new(StdioSinkInner {
            closed: false,
            pending_count: 0,
        }));
        let state_bg = Arc::clone(&state);
        let out_bg = out_tx.clone();
        tokio::spawn(async move {
            while let Some(line) = queue_rx.recv().await {
                if state_bg
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .closed
                {
                    break;
                }
                let (done_tx, done_rx) = oneshot::channel();
                if out_bg
                    .send(StdioOutFrame {
                        line,
                        done: Some(done_tx),
                    })
                    .is_err()
                {
                    break;
                }
                // Retain the notification's queue permit until `writer_task` finishes
                // `write_all` + `flush` so a stalled reader trips `max_pending_events` (RS5).
                let written = done_rx.await.is_ok();
                let closed = {
                    let mut st = state_bg.lock().unwrap_or_else(PoisonError::into_inner);
                    st.pending_count = st.pending_count.saturating_sub(1);
                    st.closed
                };
                if !written || closed {
                    break;
                }
            }
        });
        Arc::new(Self {
            out_tx,
            max_pending_events,
            format_update: Arc::new(format_update),
            format_complete,
            on_overflow: Arc::new(on_overflow),
            on_terminate: Arc::new(on_terminate),
            state,
            queue_tx,
        })
    }

    fn close_local(&self) {
        let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        st.closed = true;
    }
}

impl SubscriptionDeliverySink for StdioQueuedSink {
    fn send_update(&self, uri: &str) {
        let line = (self.format_update)(uri).to_string();
        let overflowed = {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if st.closed {
                return;
            }
            if st.pending_count >= self.max_pending_events {
                st.closed = true;
                true
            } else {
                match self.queue_tx.try_send(line) {
                    Ok(()) => {
                        st.pending_count += 1;
                        false
                    }
                    Err(_) => {
                        st.closed = true;
                        true
                    }
                }
            }
        };
        if overflowed {
            (self.on_overflow)();
        }
    }

    fn terminate(&self, graceful: bool) {
        let (transitioned, should_send) = {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if st.closed {
                (false, false)
            } else {
                st.closed = true;
                (true, graceful)
            }
        };
        if should_send {
            if let Some(format_complete) = &self.format_complete {
                let _ = send_stdio_line(&self.out_tx, format_complete().to_string());
            }
        }
        if transitioned {
            // Release bridge entry (and any held `_request_guard`) when terminated server-side.
            (self.on_terminate)();
        }
    }

    fn pending_count(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pending_count
    }
}

struct ModernStdioEntry {
    handle: AdmittedListenHandle,
    sink: Arc<StdioQueuedSink>,
    _request_guard: Option<Arc<dyn std::any::Any + Send + Sync>>,
}

struct StdioBridgeState {
    closed: bool,
    modern_active: HashMap<String, ModernStdioEntry>,
    modern_pending: HashSet<String>,
    modern_cancelled: HashSet<String>,
    pending_admit_aborts: HashMap<String, tokio::task::AbortHandle>,
    legacy_conn: Option<(Arc<LegacyStdioConnection>, Arc<StdioQueuedSink>)>,
}

impl StdioBridgeState {
    fn release_all(&mut self) {
        self.closed = true;
        self.modern_pending.clear();
        self.modern_cancelled.clear();
        for (_, abort) in self.pending_admit_aborts.drain() {
            abort.abort();
        }
        for (_, entry) in self.modern_active.drain() {
            entry.sink.close_local();
            entry.handle.release();
        }
        if let Some((conn, sink)) = self.legacy_conn.take() {
            sink.close_local();
            conn.close();
        }
    }
}

struct StdioServeCleanupGuard {
    bridge: Arc<Mutex<StdioBridgeState>>,
    shutdown_tx: watch::Sender<bool>,
    task_aborts: Vec<tokio::task::AbortHandle>,
    completed: bool,
}

impl Drop for StdioServeCleanupGuard {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        let _ = self.shutdown_tx.send(true);
        {
            let mut st = self.bridge.lock().unwrap_or_else(PoisonError::into_inner);
            st.release_all();
        }
        for abort in &self.task_aborts {
            abort.abort();
        }
    }
}

async fn wait_for_shutdown(shutdown_rx: &mut watch::Receiver<bool>) {
    if *shutdown_rx.borrow() {
        return;
    }
    while shutdown_rx.changed().await.is_ok() {
        if *shutdown_rx.borrow() {
            return;
        }
    }
}

/// Serve `server` over an arbitrary NDJSON stdio pair `(read, write)` with full AFD dual-era
/// resource subscription interception (`subscriptions/listen` + `notifications/cancelled` on
/// modern `2026-07-28`, and `resources/subscribe` + `resources/unsubscribe` on legacy
/// `2025-11-25`).
pub(crate) async fn serve_io_with_subscriptions<R, W>(
    server: McpServer,
    hub: Arc<ResourceSubscriptionHub>,
    read: R,
    mut write: W,
) -> Result<(), ServerError>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (to_rmcp, rmcp_read) = tokio::io::duplex(1 << 20);
    let (rmcp_write, from_rmcp) = tokio::io::duplex(1 << 20);

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<StdioOutFrame>();
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    let bridge = Arc::new(Mutex::new(StdioBridgeState {
        closed: false,
        modern_active: HashMap::new(),
        modern_pending: HashSet::new(),
        modern_cancelled: HashSet::new(),
        pending_admit_aborts: HashMap::new(),
        legacy_conn: None,
    }));

    let legacy_init_req_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let legacy_init_replied = Arc::new(AtomicBool::new(false));
    let writer_failed = Arc::new(AtomicBool::new(false));

    // Task 1: serialized outbound writer to external `write`. Any write or flush failure signals
    // immediate teardown and releases all subscriptions even while inbound `read` stays open.
    let bridge_writer = Arc::clone(&bridge);
    let shutdown_tx_writer = shutdown_tx.clone();
    let writer_failed_bg = Arc::clone(&writer_failed);
    let writer_task = tokio::spawn(async move {
        while let Some(mut frame) = out_rx.recv().await {
            if !frame.line.ends_with('\n') {
                frame.line.push('\n');
            }
            if write.write_all(frame.line.as_bytes()).await.is_err() || write.flush().await.is_err()
            {
                writer_failed_bg.store(true, Ordering::Release);
                let _ = shutdown_tx_writer.send(true);
                let mut st = bridge_writer.lock().unwrap_or_else(PoisonError::into_inner);
                st.release_all();
                break;
            }
            if let Some(done) = frame.done {
                let _ = done.send(());
            }
        }
    });

    // Task 2: forward `rmcp` replies to the serialized outbound writer and observe legacy
    // `initialize` success before enabling legacy `resources/subscribe` interception.
    let out_tx_rmcp = out_tx.clone();
    let legacy_init_req_id_out = Arc::clone(&legacy_init_req_id);
    let legacy_init_replied_out = Arc::clone(&legacy_init_replied);
    let rmcp_out_task = tokio::spawn(async move {
        let mut reader = BufReader::new(from_rmcp);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let trimmed = line.trim_end_matches(['\r', '\n']);
                    if trimmed.is_empty() {
                        continue;
                    }
                    if !legacy_init_replied_out.load(Ordering::Acquire) {
                        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                            if val.get("result").is_some() && val.get("error").is_none() {
                                if let Some(reply_id) = parse_json_rpc_id(val.get("id")) {
                                    let expected = legacy_init_req_id_out
                                        .lock()
                                        .unwrap_or_else(PoisonError::into_inner)
                                        .clone();
                                    if expected.as_deref() == Some(id_key(&reply_id).as_str()) {
                                        legacy_init_replied_out.store(true, Ordering::Release);
                                    }
                                }
                            }
                        }
                    }
                    if !send_stdio_line(&out_tx_rmcp, trimmed.to_owned()) {
                        break;
                    }
                }
            }
        }
    });

    // Task 3: run `rmcp` server on the internal duplex transport.
    let server_for_rmcp = server.clone();
    let rmcp_task =
        tokio::spawn(async move {
            let running = match server_for_rmcp.serve((rmcp_read, rmcp_write)).await {
                Ok(running) => running,
                // When a modern stdio client only uses bridge-intercepted methods (such as
                // `subscriptions/listen`) or `server/discover` and then closes stdin cleanly, `rmcp`
                // observes EOF before receiving a legacy `initialize` or non-discover request.
                Err(rmcp::service::ServerInitializeError::ConnectionClosed(_)) => return Ok(()),
                Err(error) => {
                    return Err(ServerError::Transport(format!(
                        "MCP stdio server failed to start: {error}"
                    )));
                }
            };
            running.waiting().await.map(|_| ()).map_err(|error| {
                ServerError::Transport(format!("MCP stdio server stopped: {error}"))
            })
        });

    let mut cleanup_guard = StdioServeCleanupGuard {
        bridge: Arc::clone(&bridge),
        shutdown_tx: shutdown_tx.clone(),
        task_aborts: vec![
            writer_task.abort_handle(),
            rmcp_out_task.abort_handle(),
            rmcp_task.abort_handle(),
        ],
        completed: false,
    };

    // Inbound loop on external `read` with `rmcp`'s 16 MiB line-length cap.
    let mut era = StdioEra::Unknown;
    let mut bounded_reader = BoundedLineReader::new(read, DEFAULT_MAX_STDIO_LINE_BYTES);
    let mut to_rmcp = to_rmcp;

    loop {
        let read_res = tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown_rx) => break,
            res = bounded_reader.read_line() => res,
        };
        let raw_bytes = match read_res {
            LineRead::Line => bounded_reader.take_line(),
            LineRead::Oversized => {
                // Match `rmcp::transport::async_rw::AsyncRwTransport`: discard oversized line
                // without growing the buffer and keep the connection open.
                continue;
            }
            LineRead::Eof | LineRead::Io => break,
        };

        let Ok(line) = String::from_utf8(raw_bytes) else {
            // Non-UTF-8 lines cannot be valid JSON-RPC; forward or drop cleanly.
            continue;
        };
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            continue;
        }

        let parsed = serde_json::from_str::<Value>(trimmed).ok();
        let is_jsonrpc_2 = parsed
            .as_ref()
            .and_then(|v| v.get("jsonrpc"))
            .and_then(Value::as_str)
            == Some("2.0");
        let method = parsed
            .as_ref()
            .and_then(|v| v.get("method"))
            .and_then(Value::as_str);

        if is_jsonrpc_2 {
            if let (Some(method), Some(raw)) = (method, parsed.as_ref()) {
                let modern = has_modern_envelope(raw.get("params"));
                if method == "initialize" && !modern {
                    if matches!(era, StdioEra::Unknown | StdioEra::Probe) {
                        era = StdioEra::Legacy;
                    }
                    if let Some(init_id) = parse_json_rpc_id(raw.get("id")) {
                        *legacy_init_req_id
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner) = Some(id_key(&init_id));
                    }
                } else if matches!(era, StdioEra::Unknown | StdioEra::Probe) && modern {
                    if method == "server/discover" {
                        era = StdioEra::Probe;
                    } else {
                        era = StdioEra::Modern;
                    }
                }
            }
        }

        if is_jsonrpc_2 {
            if let Some(raw) = parsed.as_ref() {
                if method == Some("subscriptions/listen") && era != StdioEra::Legacy {
                    if let Some(id) = parse_json_rpc_id(raw.get("id")) {
                        if let Err((code, message, data)) =
                            validate_modern_meta_envelope(&server, raw.get("params"))
                        {
                            let _ = send_stdio_line(
                                &out_tx,
                                json_rpc_error_value(Some(&id), code, &message, data.as_ref())
                                    .to_string(),
                            );
                            continue;
                        }
                        era = StdioEra::Modern;

                        let key = id_key(&id);
                        let duplicate = {
                            let mut st = bridge.lock().unwrap_or_else(PoisonError::into_inner);
                            if st.closed
                                || st.modern_active.contains_key(&key)
                                || st.modern_pending.contains(&key)
                            {
                                true
                            } else {
                                st.modern_pending.insert(key.clone());
                                false
                            }
                        };
                        if duplicate {
                            let _ = send_stdio_line(
                                &out_tx,
                                json_rpc_error_value(
                                    Some(&id),
                                    -32602,
                                    "Duplicate active subscriptions/listen request id",
                                    None,
                                )
                                .to_string(),
                            );
                            continue;
                        }

                        let hub_c = Arc::clone(&hub);
                        let server_c = server.clone();
                        let bridge_c = Arc::clone(&bridge);
                        let out_tx_c = out_tx.clone();
                        let params = raw.get("params").cloned().unwrap_or(Value::Null);
                        let key_for_abort = key.clone();
                        let admit_task = tokio::spawn(async move {
                            // Apply the same request lifecycle guards as `run_guarded` and hold
                            // them for the entire lifetime of the listen subscription.
                            let request_guard = match server_c.acquire_subscription_guard() {
                                Ok(guard) => guard,
                                Err(message) => {
                                    let should_send_err = {
                                        let mut st =
                                            bridge_c.lock().unwrap_or_else(PoisonError::into_inner);
                                        st.modern_pending.remove(&key);
                                        st.pending_admit_aborts.remove(&key);
                                        let was_cancelled = st.modern_cancelled.remove(&key);
                                        !st.closed && !was_cancelled
                                    };
                                    if should_send_err {
                                        let _ = send_stdio_line(
                                            &out_tx_c,
                                            json_rpc_error_value(Some(&id), -32603, &message, None)
                                                .to_string(),
                                        );
                                    }
                                    return;
                                }
                            };

                            let id_for_sink = id.clone();
                            let key_for_sink = key.clone();
                            let bridge_for_sink = Arc::clone(&bridge_c);
                            let out_for_sink = out_tx_c.clone();
                            let server_name = server_c.inner.name.clone();
                            let server_version = server_c.inner.version.clone();

                            let outcome = hub_c
                                .admit_listen(
                                    &server_c,
                                    ListenAdmissionInput {
                                        transport: SubscriptionTransport::Stdio,
                                        id: id.clone(),
                                        params,
                                        http_parts: None,
                                    },
                                    move |handle| {
                                        let mut st = bridge_for_sink
                                            .lock()
                                            .unwrap_or_else(PoisonError::into_inner);
                                        if st.closed || st.modern_cancelled.contains(&key_for_sink)
                                        {
                                            return None;
                                        }
                                        let id_upd = id_for_sink.clone();
                                        let id_done = id_for_sink.clone();
                                        let key_ovf = key_for_sink.clone();
                                        let key_term = key_for_sink.clone();
                                        let bridge_ovf = Arc::clone(&bridge_for_sink);
                                        let bridge_term = Arc::clone(&bridge_for_sink);
                                        let handle_ovf = handle.clone();
                                        let sink = StdioQueuedSink::new(
                                            out_for_sink.clone(),
                                            handle.max_pending_events,
                                            move |uri| modern_update_message(&id_upd, uri),
                                            Some(Arc::new(move || {
                                                listen_complete_message(
                                                    &id_done,
                                                    &server_name,
                                                    &server_version,
                                                )
                                            })),
                                            move || {
                                                let mut guard = bridge_ovf
                                                    .lock()
                                                    .unwrap_or_else(PoisonError::into_inner);
                                                let removed = guard.modern_active.remove(&key_ovf);
                                                drop(guard);
                                                drop(removed);
                                                handle_ovf.release();
                                            },
                                            move || {
                                                let mut guard = bridge_term
                                                    .lock()
                                                    .unwrap_or_else(PoisonError::into_inner);
                                                let removed = guard.modern_active.remove(&key_term);
                                                drop(guard);
                                                drop(removed);
                                            },
                                        );
                                        // Emit ack strictly BEFORE the subscriber joins the hub's
                                        // active dispatch set (RS2).
                                        let _ = send_stdio_line(
                                            &out_for_sink,
                                            ack_message(&id_for_sink, &handle.uris).to_string(),
                                        );
                                        st.modern_active.insert(
                                            key_for_sink.clone(),
                                            ModernStdioEntry {
                                                handle: handle.clone(),
                                                sink: Arc::clone(&sink),
                                                _request_guard: request_guard,
                                            },
                                        );
                                        Some(sink)
                                    },
                                )
                                .await;

                            let should_send_err = {
                                let mut st =
                                    bridge_c.lock().unwrap_or_else(PoisonError::into_inner);
                                st.modern_pending.remove(&key);
                                st.pending_admit_aborts.remove(&key);
                                let was_cancelled = st.modern_cancelled.remove(&key);
                                !st.closed && !was_cancelled
                            };
                            if let Err(refusal) = outcome {
                                if should_send_err {
                                    let err_msg = match refusal {
                                        SubscriptionAdmissionRefusal::RpcError {
                                            code,
                                            message,
                                            data,
                                        } => json_rpc_error_value(
                                            Some(&id),
                                            code,
                                            &message,
                                            data.as_ref(),
                                        ),
                                        SubscriptionAdmissionRefusal::HttpAuth { .. } => {
                                            json_rpc_error_value(
                                                Some(&id),
                                                -32600,
                                                "Unauthorized",
                                                None,
                                            )
                                        }
                                    };
                                    let _ = send_stdio_line(&out_tx_c, err_msg.to_string());
                                }
                            }
                        });
                        {
                            let mut st = bridge.lock().unwrap_or_else(PoisonError::into_inner);
                            if st.closed {
                                admit_task.abort();
                            } else if st.modern_pending.contains(&key_for_abort) {
                                st.pending_admit_aborts
                                    .insert(key_for_abort, admit_task.abort_handle());
                            }
                        }
                        continue;
                    }
                }

                if method == Some("notifications/cancelled") {
                    if let Some(req_id) = raw
                        .get("params")
                        .and_then(|p| p.get("requestId"))
                        .and_then(|v| parse_json_rpc_id(Some(v)))
                    {
                        let key = id_key(&req_id);
                        let cancelled_entry = {
                            let mut st = bridge.lock().unwrap_or_else(PoisonError::into_inner);
                            if let Some(entry) = st.modern_active.remove(&key) {
                                Some(entry)
                            } else if st.modern_pending.contains(&key) {
                                st.modern_cancelled.insert(key);
                                drop(st);
                                continue;
                            } else {
                                None
                            }
                        };
                        if let Some(entry) = cancelled_entry {
                            entry.sink.close_local();
                            entry.handle.release();
                            continue;
                        }
                    }
                }

                // Modern `2026-07-28` connections MUST reject legacy `resources/subscribe` and
                // `resources/unsubscribe` with `-32601` even if `_meta` is omitted (RS2).
                if era == StdioEra::Modern
                    && matches!(
                        method,
                        Some("resources/subscribe" | "resources/unsubscribe")
                    )
                {
                    if let Some(id) = parse_json_rpc_id(raw.get("id")) {
                        let _ = send_stdio_line(
                            &out_tx,
                            json_rpc_error_value(
                                Some(&id),
                                -32601,
                                method.unwrap_or("Method not found"),
                                None,
                            )
                            .to_string(),
                        );
                        continue;
                    }
                }

                if era == StdioEra::Legacy
                    && legacy_init_replied.load(Ordering::Acquire)
                    && method == Some("resources/subscribe")
                {
                    if let Some(id) = parse_json_rpc_id(raw.get("id")) {
                        let _req_guard = match server.acquire_subscription_guard() {
                            Ok(guard) => guard,
                            Err(message) => {
                                let _ = send_stdio_line(
                                    &out_tx,
                                    json_rpc_error_value(Some(&id), -32603, &message, None)
                                        .to_string(),
                                );
                                continue;
                            }
                        };
                        let conn = {
                            let mut st = bridge.lock().unwrap_or_else(PoisonError::into_inner);
                            if let Some((ref conn, _)) = st.legacy_conn {
                                Arc::clone(conn)
                            } else {
                                let bridge_ovf = Arc::clone(&bridge);
                                let bridge_term = Arc::clone(&bridge);
                                let sink = StdioQueuedSink::new(
                                    out_tx.clone(),
                                    hub.options.max_pending_events,
                                    legacy_update_message,
                                    None,
                                    move || {
                                        let mut guard = bridge_ovf
                                            .lock()
                                            .unwrap_or_else(PoisonError::into_inner);
                                        if let Some((conn, _)) = guard.legacy_conn.take() {
                                            drop(guard);
                                            conn.close();
                                        }
                                    },
                                    move || {
                                        let mut guard = bridge_term
                                            .lock()
                                            .unwrap_or_else(PoisonError::into_inner);
                                        let removed = guard.legacy_conn.take();
                                        drop(guard);
                                        drop(removed);
                                    },
                                );
                                let conn = hub.create_legacy_connection(
                                    Arc::clone(&sink) as Arc<dyn SubscriptionDeliverySink>
                                );
                                st.legacy_conn = Some((Arc::clone(&conn), sink));
                                conn
                            }
                        };
                        let params = raw.get("params").cloned().unwrap_or(Value::Null);
                        let outcome = hub
                            .admit_legacy_stdio_subscribe(&server, &conn, &id, &params)
                            .await;
                        let reply = match outcome {
                            Ok(()) => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                            Err(SubscriptionAdmissionRefusal::RpcError {
                                code,
                                message,
                                data,
                            }) => json_rpc_error_value(Some(&id), code, &message, data.as_ref()),
                            Err(SubscriptionAdmissionRefusal::HttpAuth { .. }) => {
                                json_rpc_error_value(Some(&id), -32600, "Unauthorized", None)
                            }
                        };
                        let _ = send_stdio_line(&out_tx, reply.to_string());
                        continue;
                    }
                }

                if era == StdioEra::Legacy
                    && legacy_init_replied.load(Ordering::Acquire)
                    && method == Some("resources/unsubscribe")
                {
                    if let Some(id) = parse_json_rpc_id(raw.get("id")) {
                        let _req_guard = match server.acquire_subscription_guard() {
                            Ok(guard) => guard,
                            Err(message) => {
                                let _ = send_stdio_line(
                                    &out_tx,
                                    json_rpc_error_value(Some(&id), -32603, &message, None)
                                        .to_string(),
                                );
                                continue;
                            }
                        };
                        let conn = {
                            let st = bridge.lock().unwrap_or_else(PoisonError::into_inner);
                            st.legacy_conn.as_ref().map(|(c, _)| Arc::clone(c))
                        };
                        let params = raw.get("params").cloned().unwrap_or(Value::Null);
                        let reply = match conn {
                            None => {
                                let valid_uri = params
                                    .as_object()
                                    .and_then(|o| o.get("uri"))
                                    .and_then(Value::as_str)
                                    .is_some();
                                if valid_uri {
                                    json!({ "jsonrpc": "2.0", "id": id, "result": {} })
                                } else {
                                    json_rpc_error_value(
                                        Some(&id),
                                        -32602,
                                        "Invalid params: uri must be a string",
                                        None,
                                    )
                                }
                            }
                            Some(conn) => match hub.legacy_stdio_unsubscribe(&conn, &params) {
                                Ok(()) => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                                Err(SubscriptionAdmissionRefusal::RpcError {
                                    code,
                                    message,
                                    data,
                                }) => {
                                    json_rpc_error_value(Some(&id), code, &message, data.as_ref())
                                }
                                Err(SubscriptionAdmissionRefusal::HttpAuth { .. }) => {
                                    json_rpc_error_value(Some(&id), -32600, "Unauthorized", None)
                                }
                            },
                        };
                        let _ = send_stdio_line(&out_tx, reply.to_string());
                        continue;
                    }
                }
            }
        }

        // Forward everything else to `rmcp`.
        if to_rmcp.write_all(line.as_bytes()).await.is_err() {
            break;
        }
        let _ = to_rmcp.flush().await;
    }

    // Immediate cleanup on EOF / disconnect / write failure (RS2).
    let _ = shutdown_tx.send(true);
    {
        let mut st = bridge.lock().unwrap_or_else(PoisonError::into_inner);
        st.release_all();
    }
    drop(to_rmcp);
    let rmcp_res = rmcp_task.await.unwrap_or(Ok(()));
    let _ = rmcp_out_task.await;
    drop(out_tx);
    let _ = writer_task.await;
    cleanup_guard.completed = true;
    if writer_failed.load(Ordering::Acquire) {
        return Err(ServerError::Transport(
            "MCP stdio transport write failed".to_owned(),
        ));
    }
    rmcp_res
}

// ─── Direct `rmcp::ServerHandler` fallback sink for legacy stdio ─────────────────────────────

pub(crate) struct PeerLegacySink {
    max_pending_events: usize,
    on_overflow: Arc<dyn Fn() + Send + Sync>,
    state: Arc<Mutex<StdioSinkInner>>,
    queue_tx: mpsc::Sender<String>,
}

impl PeerLegacySink {
    pub(crate) fn new(
        peer: rmcp::service::Peer<rmcp::RoleServer>,
        max_pending_events: usize,
        on_overflow: impl Fn() + Send + Sync + 'static,
    ) -> Arc<Self> {
        let (queue_tx, mut queue_rx) = mpsc::channel::<String>(max_pending_events.max(1));
        let state = Arc::new(Mutex::new(StdioSinkInner {
            closed: false,
            pending_count: 0,
        }));
        let state_bg = Arc::clone(&state);
        tokio::spawn(async move {
            while let Some(uri) = queue_rx.recv().await {
                if state_bg
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .closed
                {
                    break;
                }
                let ok = peer
                    .notify_resource_updated(rmcp::model::ResourceUpdatedNotificationParam::new(
                        uri,
                    ))
                    .await
                    .is_ok();
                let closed = {
                    let mut st = state_bg.lock().unwrap_or_else(PoisonError::into_inner);
                    st.pending_count = st.pending_count.saturating_sub(1);
                    st.closed
                };
                if !ok || closed {
                    break;
                }
            }
        });
        Arc::new(Self {
            max_pending_events,
            on_overflow: Arc::new(on_overflow),
            state,
            queue_tx,
        })
    }
}

impl SubscriptionDeliverySink for PeerLegacySink {
    fn send_update(&self, uri: &str) {
        let overflowed = {
            let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if st.closed {
                return;
            }
            if st.pending_count >= self.max_pending_events {
                st.closed = true;
                true
            } else {
                match self.queue_tx.try_send(uri.to_owned()) {
                    Ok(()) => {
                        st.pending_count += 1;
                        false
                    }
                    Err(_) => {
                        st.closed = true;
                        true
                    }
                }
            }
        };
        if overflowed {
            (self.on_overflow)();
        }
    }

    fn terminate(&self, _graceful: bool) {
        let mut st = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        st.closed = true;
    }

    fn pending_count(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .pending_count
    }
}
