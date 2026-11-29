//! Chrome DevTools Protocol over Chromium's `--remote-debugging-pipe`: commands are written to
//! the child's fd 3 and replies and events read from its fd 4, each a NUL-terminated JSON value.
//! The child inherits only those two descriptors, so if the host dies Chromium sees its
//! command pipe close and exits. On Windows the descriptors reach Chromium's C runtime through
//! `STARTUPINFO`, as Node's `stdio` array passes them for Playwright, with the null device as its
//! standard streams, and a Job Object stops it with the host (see `process.rs`).

use crate::process::Child;
use anyhow::{Context, Result, anyhow};
use serde_json::{Value, json};
use std::collections::HashMap;
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
#[cfg(unix)]
use tokio::net::unix::pipe;
use tokio::sync::{mpsc, oneshot};

#[derive(Debug, Clone)]
pub struct Event {
    pub method: String,
    pub params: Value,
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>;
type Subscribers = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Event>>>>;
/// A session that auto-attaches its targets: the commands each attached worker or frame receives
/// before it runs, and the session that attached it (`None` for a page).
#[derive(Clone)]
struct Attaching {
    commands: Vec<(String, Value)>,
    parent: Option<String>,
}
type WorkerSetup = Arc<Mutex<HashMap<String, Attaching>>>;

/// What `Target.setAutoAttach` attaches: dedicated workers, and out-of-process frames, whose
/// own workers would otherwise be missed. Service and shared workers are left alone, as before:
/// a service worker paused at its start stalls the page's `register()`.
fn auto_attach() -> Value {
    json!({
        "autoAttach": true,
        "waitForDebuggerOnStart": true,
        "flatten": true,
        "filter": [{ "type": "worker" }, { "type": "iframe" }],
    })
}

/// Drop a session and every session it attached, however deep: Chromium may not report the
/// detach of a nested worker when its page's context goes.
fn forget(setup: &WorkerSetup, session: &str) {
    let mut setup = setup.lock().unwrap();
    let mut gone = vec![session.to_string()];
    while let Some(session) = gone.pop() {
        setup.remove(&session);
        gone.extend(
            setup
                .iter()
                .filter(|(_, entry)| entry.parent.as_deref() == Some(session.as_str()))
                .map(|(child, _)| child.clone()),
        );
    }
}

/// What the reader sends when a session that auto-attaches its targets reports a new one, as
/// Playwright 1.65 does for a page's workers: the target gets the session's setup commands,
/// auto-attaches its own targets, and is then resumed. A frame gets the same, so a worker it
/// starts gets them too. Any other target is resumed and let go. The commands are written in
/// order on one pipe, and Chromium applies a session's commands in order, so a target runs only
/// after its setup.
fn attach_replies(
    parent: &str,
    params: &Value,
    setup: &WorkerSetup,
) -> Vec<(Option<String>, String, Value)> {
    let Some(child) = params.get("sessionId").and_then(Value::as_str) else {
        return Vec::new();
    };
    let child = child.to_string();
    let attached = matches!(
        params.pointer("/targetInfo/type").and_then(Value::as_str),
        Some("worker" | "iframe")
    );
    // One lock from the parent's lookup to the child's entry, so a page forgotten meanwhile
    // (`forget`) cannot leave the child behind.
    let commands = {
        let mut setup = setup.lock().unwrap();
        let Some(commands) = setup.get(parent).map(|entry| entry.commands.clone()) else {
            return Vec::new();
        };
        if attached {
            setup.insert(
                child.clone(),
                Attaching {
                    commands: commands.clone(),
                    parent: Some(parent.to_string()),
                },
            );
        }
        commands
    };
    let resume = (
        Some(child.clone()),
        "Runtime.runIfWaitingForDebugger".to_string(),
        json!({}),
    );
    if !attached {
        return vec![
            resume,
            (
                (!parent.is_empty()).then(|| parent.to_string()),
                "Target.detachFromTarget".to_string(),
                json!({ "sessionId": child }),
            ),
        ];
    }
    let mut replies: Vec<_> = commands
        .into_iter()
        .map(|(method, params)| (Some(child.clone()), method, params))
        .collect();
    replies.push((
        Some(child.clone()),
        "Target.setAutoAttach".to_string(),
        auto_attach(),
    ));
    replies.push(resume);
    replies
}

pub struct Cdp {
    writer: mpsc::UnboundedSender<Vec<u8>>,
    pending: Pending,
    subscribers: Subscribers,
    /// Calls from the page to a `Runtime.addBinding` name, which a play waits on, so they must
    /// be handled while it runs rather than collected with its console messages.
    bindings: Subscribers,
    workers: WorkerSetup,
    closed: Arc<AtomicBool>,
    /// Command ids, shared with the reader for the commands it sends itself: Chromium refuses an
    /// id past its integer range (`2^52` fails), so both take the next one from one sequence.
    next: Arc<AtomicU64>,
}

#[cfg(unix)]
fn set_flag(fd: RawFd, get: libc::c_int, set: libc::c_int, flag: libc::c_int) -> Result<()> {
    let flags = unsafe { libc::fcntl(fd, get) };
    if flags < 0 || unsafe { libc::fcntl(fd, set, flags | flag) } < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

/// A pipe whose ends close on exec: only descriptors placed deliberately reach the child.
#[cfg(unix)]
fn pipe_pair() -> Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let ends = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    for fd in fds {
        set_flag(fd, libc::F_GETFD, libc::F_SETFD, libc::FD_CLOEXEC)?;
    }
    Ok(ends)
}

/// Strings Chromium escapes as lone UTF-16 surrogates, which strict JSON parsers reject,
/// become U+FFFD so the message still parses.
pub fn repair_surrogates(text: &str) -> String {
    let bytes = text.as_bytes();
    let hex = |at: usize| -> Option<u32> {
        let digits = text.get(at..at + 4)?;
        u32::from_str_radix(digits, 16).ok()
    };
    let mut repaired = String::with_capacity(text.len());
    let mut index = 0;
    let mut last = 0;
    while index + 1 < bytes.len() {
        if bytes[index] != b'\\' {
            index += 1;
            continue;
        }
        if bytes[index + 1] != b'u' {
            index += 2;
            continue;
        }
        let Some(unit) = hex(index + 2) else {
            index += 2;
            continue;
        };
        let paired = (0xD800..0xDC00).contains(&unit)
            && text.get(index + 6..index + 8) == Some("\\u")
            && hex(index + 8).is_some_and(|low| (0xDC00..0xE000).contains(&low));
        if paired {
            index += 12;
        } else if (0xD800..0xE000).contains(&unit) {
            repaired.push_str(&text[last..index]);
            repaired.push_str("\\ufffd");
            index += 6;
            last = index;
        } else {
            index += 6;
        }
    }
    repaired.push_str(&text[last..]);
    repaired
}

/// Parse one JSON value, repairing lone surrogates if the strict parse fails.
pub fn parse_lossy(bytes: &[u8]) -> Option<Value> {
    if let Ok(value) = serde_json::from_slice(bytes) {
        return Some(value);
    }
    let text = String::from_utf8_lossy(bytes);
    serde_json::from_str(&repair_surrogates(&text)).ok()
}

/// Launch `executable` with `args` and a CDP pipe on fds 3 and 4.
#[cfg(unix)]
pub fn launch(executable: &str, args: &[String]) -> Result<(Child, Cdp)> {
    let (child_read, host_write) = pipe_pair()?;
    let (host_read, child_write) = pipe_pair()?;
    let (child_read_fd, child_write_fd) = (child_read.as_raw_fd(), child_write.as_raw_fd());
    let mut command = Command::new(executable);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // In the child only: copy both ends above 3 and 4 first, so placing one cannot overwrite
    // the other, then place them. `dup2` clears close-on-exec on the copies it makes. The
    // browser gets its own process group, so the host can stop every descendant.
    unsafe {
        command.pre_exec(move || {
            let read = libc::fcntl(child_read_fd, libc::F_DUPFD, 10);
            let write = libc::fcntl(child_write_fd, libc::F_DUPFD, 10);
            if read < 0 || write < 0 || libc::dup2(read, 3) < 0 || libc::dup2(write, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::close(read);
            libc::close(write);
            libc::setpgid(0, 0);
            Ok(())
        });
    }
    let child = command
        .spawn()
        .with_context(|| format!("launching {executable}"))?;
    drop(child_read);
    drop(child_write);
    set_flag(
        host_write.as_raw_fd(),
        libc::F_GETFL,
        libc::F_SETFL,
        libc::O_NONBLOCK,
    )?;
    set_flag(
        host_read.as_raw_fd(),
        libc::F_GETFL,
        libc::F_SETFL,
        libc::O_NONBLOCK,
    )?;
    let sender = pipe::Sender::from_owned_fd(host_write)?;
    let receiver = pipe::Receiver::from_owned_fd(host_read)?;
    Ok((child.into(), connect(receiver, sender)))
}

/// Launch `executable` with `args` and a CDP pipe on fds 3 and 4.
#[cfg(windows)]
pub fn launch(executable: &str, args: &[String]) -> Result<(Child, Cdp)> {
    let (child, host_write, host_read) = crate::process::spawn_with_pipes(executable, args)?;
    let (receiver, sender) = threaded::pipe(host_read, host_write)?;
    Ok((child, connect(receiver, sender)))
}

/// Anonymous pipes have no overlapped I/O on Windows, so each end is read or written by a
/// thread of its own. Not Tokio's blocking pool: a read blocked there would hold the runtime's
/// shutdown until the browser wrote again, and these threads end with the process instead.
#[cfg(windows)]
mod threaded {
    use anyhow::Result;
    use std::io::{Read, Write};
    use std::pin::Pin;
    use std::task::{Context, Poll, ready};
    use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
    use tokio::sync::mpsc;

    /// The bytes the reading thread received.
    pub struct Receiver {
        chunks: mpsc::UnboundedReceiver<Vec<u8>>,
        chunk: Vec<u8>,
        at: usize,
    }

    impl AsyncRead for Receiver {
        fn poll_read(
            self: Pin<&mut Self>,
            context: &mut Context<'_>,
            buffer: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            let this = self.get_mut();
            if this.at == this.chunk.len() {
                // A closed channel is the end of the pipe: nothing is put in the buffer.
                let Some(chunk) = ready!(this.chunks.poll_recv(context)) else {
                    return Poll::Ready(Ok(()));
                };
                this.chunk = chunk;
                this.at = 0;
            }
            let count = buffer.remaining().min(this.chunk.len() - this.at);
            buffer.put_slice(&this.chunk[this.at..this.at + count]);
            this.at += count;
            Poll::Ready(Ok(()))
        }
    }

    /// Hands each write to the writing thread, in order.
    pub struct Sender(mpsc::UnboundedSender<Vec<u8>>);

    impl AsyncWrite for Sender {
        fn poll_write(
            self: Pin<&mut Self>,
            _: &mut Context<'_>,
            bytes: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Poll::Ready(match self.0.send(bytes.to_vec()) {
                Ok(()) => Ok(bytes.len()),
                Err(_) => Err(std::io::ErrorKind::BrokenPipe.into()),
            })
        }

        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    /// Start both threads. The reader ends when the browser's end closes, which terminating
    /// its job guarantees; the writer ends when the `Sender` is dropped or the pipe breaks.
    pub fn pipe(mut read: std::fs::File, mut write: std::fs::File) -> Result<(Receiver, Sender)> {
        let (received, chunks) = mpsc::unbounded_channel::<Vec<u8>>();
        std::thread::Builder::new()
            .name("cdp-read".into())
            .spawn(move || {
                let mut chunk = vec![0u8; 1 << 16];
                while let Ok(count @ 1..) = read.read(&mut chunk) {
                    if received.send(chunk[..count].to_vec()).is_err() {
                        break;
                    }
                }
            })?;
        let (sender, mut outgoing) = mpsc::unbounded_channel::<Vec<u8>>();
        std::thread::Builder::new()
            .name("cdp-write".into())
            .spawn(move || {
                while let Some(bytes) = outgoing.blocking_recv() {
                    if write.write_all(&bytes).is_err() {
                        break;
                    }
                }
            })?;
        let receiver = Receiver {
            chunks,
            chunk: Vec::new(),
            at: 0,
        };
        Ok((receiver, Sender(sender)))
    }
}

/// Exchange CDP messages over the browser's pipe ends.
fn connect(
    mut receiver: impl AsyncRead + Unpin + Send + 'static,
    mut sender: impl AsyncWrite + Unpin + Send + 'static,
) -> Cdp {
    let pending: Pending = Arc::default();
    let subscribers: Subscribers = Arc::default();
    let bindings: Subscribers = Arc::default();
    let workers: WorkerSetup = Arc::default();
    let closed = Arc::new(AtomicBool::new(false));
    let (writer, mut outgoing) = mpsc::unbounded_channel::<Vec<u8>>();
    let next = Arc::new(AtomicU64::new(1));
    let (reader_writer, reader_workers, reader_next) =
        (writer.clone(), workers.clone(), next.clone());
    tokio::spawn(async move {
        while let Some(mut message) = outgoing.recv().await {
            message.push(0);
            if sender.write_all(&message).await.is_err() {
                break;
            }
        }
    });
    let (reader_pending, reader_subscribers, reader_bindings, reader_closed) = (
        pending.clone(),
        subscribers.clone(),
        bindings.clone(),
        closed.clone(),
    );
    tokio::spawn(async move {
        let mut buffer = Vec::new();
        let mut chunk = vec![0u8; 1 << 16];
        // Bytes before this offset hold no message terminator.
        let mut scanned = 0;
        loop {
            let read = match receiver.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(read) => read,
            };
            buffer.extend_from_slice(&chunk[..read]);
            while let Some(offset) = buffer[scanned..].iter().position(|byte| *byte == 0) {
                let end = scanned + offset;
                let message: Vec<u8> = buffer.drain(..=end).collect();
                scanned = 0;
                let Some(value) = parse_lossy(&message[..message.len() - 1]) else {
                    continue;
                };
                if let Some(id) = value.get("id").and_then(Value::as_u64) {
                    let reply = reader_pending.lock().unwrap().remove(&id);
                    if let Some(reply) = reply {
                        let result = match value.get("error") {
                            Some(error) => Err(anyhow!(
                                "{}",
                                error
                                    .get("message")
                                    .and_then(Value::as_str)
                                    .unwrap_or("CDP error")
                            )),
                            None => Ok(value.get("result").cloned().unwrap_or(Value::Null)),
                        };
                        let _ = reply.send(result);
                    }
                } else if let Some(method) = value.get("method").and_then(Value::as_str) {
                    let session = value.get("sessionId").and_then(Value::as_str).unwrap_or("");
                    if method == "Target.attachedToTarget" {
                        let params = value.get("params").cloned().unwrap_or(Value::Null);
                        for (target, method, params) in
                            attach_replies(session, &params, &reader_workers)
                        {
                            let mut command = json!({ "id": reader_next.fetch_add(1, Ordering::Relaxed), "method": method, "params": params });
                            if let Some(target) = target {
                                command["sessionId"] = Value::String(target);
                            }
                            if let Ok(bytes) = serde_json::to_vec(&command) {
                                let _ = reader_writer.send(bytes);
                            }
                        }
                    } else if method == "Target.detachedFromTarget"
                        && let Some(child) =
                            value.pointer("/params/sessionId").and_then(Value::as_str)
                    {
                        forget(&reader_workers, child);
                    }
                    let subscribers = if method == "Runtime.bindingCalled" {
                        &reader_bindings
                    } else {
                        &reader_subscribers
                    };
                    let subscriber = subscribers.lock().unwrap().get(session).cloned();
                    if let Some(subscriber) = subscriber {
                        let _ = subscriber.send(Event {
                            method: method.to_string(),
                            params: value.get("params").cloned().unwrap_or(Value::Null),
                        });
                    }
                }
            }
            scanned = buffer.len();
        }
        // The browser is gone: fail every outstanding command, and every later one.
        reader_closed.store(true, Ordering::SeqCst);
        for (_, reply) in reader_pending.lock().unwrap().drain() {
            let _ = reply.send(Err(anyhow!("Browser connection closed")));
        }
    });
    Cdp {
        writer,
        pending,
        subscribers,
        bindings,
        workers,
        closed,
        next,
    }
}

impl Cdp {
    pub async fn send(&self, session: Option<&str>, method: &str, params: Value) -> Result<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = Value::String(session.to_string());
        }
        let (reply, response) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, reply);
        // Checked after registering: a reader that closed before this saw no entry to fail.
        if self.closed.load(Ordering::SeqCst) {
            self.pending.lock().unwrap().remove(&id);
            return Err(anyhow!("Browser connection closed")).with_context(|| method.to_string());
        }
        self.writer
            .send(serde_json::to_vec(&message)?)
            .map_err(|_| anyhow!("Browser connection closed"))?;
        response
            .await
            .map_err(|_| anyhow!("Browser connection closed"))?
            .with_context(|| method.to_string())
    }

    /// Receive the events of one session (`""` for the browser target).
    pub fn subscribe(&self, session: &str) -> mpsc::UnboundedReceiver<Event> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.subscribers
            .lock()
            .unwrap()
            .insert(session.to_string(), sender);
        receiver
    }

    /// Calls from the page to its bindings, for one session.
    pub fn subscribe_bindings(&self, session: &str) -> mpsc::UnboundedReceiver<Event> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.bindings
            .lock()
            .unwrap()
            .insert(session.to_string(), sender);
        receiver
    }

    /// Auto-attach the session's dedicated workers and out-of-process frames: each receives
    /// `commands` before it runs, as Playwright 1.65 gives a page's workers its context's
    /// locale (`attach_replies`).
    pub async fn attach_workers(
        &self,
        session: &str,
        commands: Vec<(String, Value)>,
    ) -> Result<()> {
        self.workers.lock().unwrap().insert(
            session.to_string(),
            Attaching {
                commands,
                parent: None,
            },
        );
        self.send(Some(session), "Target.setAutoAttach", auto_attach())
            .await?;
        Ok(())
    }

    pub fn unsubscribe(&self, session: &str) {
        self.bindings.lock().unwrap().remove(session);
        self.subscribers.lock().unwrap().remove(session);
        forget(&self.workers, session);
    }
}

#[cfg(test)]
mod tests {
    use super::{Attaching, WorkerSetup, attach_replies, forget, parse_lossy, repair_surrogates};
    use serde_json::json;

    #[test]
    fn a_dedicated_worker_runs_only_after_its_setup_and_other_targets_are_let_go() {
        let setup = WorkerSetup::default();
        let worker = json!({ "sessionId": "w", "targetInfo": { "type": "worker" } });
        // A session that auto-attaches nothing sends nothing.
        assert!(attach_replies("page", &worker, &setup).is_empty());
        setup.lock().unwrap().insert(
            "page".into(),
            Attaching {
                commands: vec![(
                    "Emulation.setUserAgentOverride".into(),
                    json!({ "userAgent": "", "acceptLanguage": "fr-FR" }),
                )],
                parent: None,
            },
        );
        let methods = |replies: Vec<(Option<String>, String, serde_json::Value)>| {
            replies
                .into_iter()
                .map(|(session, method, _)| format!("{}:{method}", session.unwrap_or_default()))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            methods(attach_replies("page", &worker, &setup)),
            [
                "w:Emulation.setUserAgentOverride",
                "w:Target.setAutoAttach",
                "w:Runtime.runIfWaitingForDebugger",
            ]
        );
        // The worker's own workers get the same setup.
        let nested = json!({ "sessionId": "n", "targetInfo": { "type": "worker" } });
        assert_eq!(methods(attach_replies("w", &nested, &setup)).len(), 3);
        // An out-of-process frame gets the setup too, so a worker it starts is attached.
        let frame = json!({ "sessionId": "f", "targetInfo": { "type": "iframe" } });
        assert_eq!(methods(attach_replies("page", &frame, &setup)).len(), 3);
        let framed = json!({ "sessionId": "fw", "targetInfo": { "type": "worker" } });
        assert_eq!(methods(attach_replies("f", &framed, &setup)).len(), 3);
        let other = json!({ "sessionId": "s", "targetInfo": { "type": "service_worker" } });
        assert_eq!(
            methods(attach_replies("page", &other, &setup)),
            [
                "s:Runtime.runIfWaitingForDebugger",
                "page:Target.detachFromTarget"
            ]
        );
        // The page's going takes every session it attached, however deep.
        forget(&setup, "page");
        assert!(setup.lock().unwrap().is_empty());
    }

    #[test]
    fn repairs_lone_surrogates_and_keeps_pairs() {
        assert_eq!(repair_surrogates(r#""a\ud800b""#), r#""a\ufffdb""#);
        assert_eq!(repair_surrogates(r#""\udc00""#), r#""\ufffd""#);
        assert_eq!(repair_surrogates(r#""😀""#), r#""😀""#);
        assert_eq!(repair_surrogates(r#""\\ud800""#), r#""\\ud800""#);
        assert_eq!(
            parse_lossy(br#"{"text":"x\ud800"}"#).unwrap()["text"],
            "x\u{fffd}"
        );
    }
}
