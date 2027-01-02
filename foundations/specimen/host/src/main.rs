//! `specimen-host`: the Specimen bench's native runtime. It bundles a bench with Rolldown,
//! serves each generation from memory and renders cases in Chromium over CDP.
//!
//! Protocol: one JSON request per stdin line, one JSON reply per stdout line.
//! - `{"id", "op": "open", "root", "runtime", "modules": [[id, file]], "entries", "defaults", "executable", "work", "network"?: {"allow"}}`
//!   starts Chromium and replies `{"browserPid", "sandbox", "isolation"}`: the browser's process
//!   group, whether Chromium runs in its sandbox, and `ISOLATION`, which a client checks so that
//!   a host built before these rules is refused rather than ignoring `network`. When it does not, stderr says why, in one line
//!   starting `specimen-host: `. Pages reach only the bench's origin and `network.allow`.
//! - `{"id", "op": "render", "entry", "context", "checkpoint", "timeoutMs", "screenshot"}`
//! - `{"id", "op": "index", "root", "base", "stories": [{directory, files, titlePrefix}], "preview"}`
//!   reads story files statically and replies with their Storybook identities; it needs no `open`.
//! - `{"id", "op": "migrate", "root", "base", "stories", "manifest", "files", "apply"}` is the
//!   preview-first codemod over the same files; it writes only with `apply`.
//! - `{"id", "op": "close"}` waits for accepted renders, stops Chromium and exits.
//!
//! Replies are `{"id", "ok": true, "result"}` or `{"id", "ok": false, "error": {"message", "causes", "code"?, "suggestion"?, "details"?}}`.
//! End of input means the owner is gone: Chromium's process group is killed at once.

mod a11y_expect;
mod aria;
mod browser;
mod bundle;
mod cdp;
mod console;
mod csf;
mod gate;
mod glob;
mod isolation;
mod keyboard;
mod navigate;
mod page;
mod point;
mod process;
mod screenshot;
mod serve;

use anyhow::{Result, anyhow};
use browser::{Browser, RenderFailure, RenderRequest};
use bundle::{BenchSource, Generation};
use serde::Deserialize;
use serde_json::{Value, json};
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, mpsc};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenRequest {
    root: PathBuf,
    runtime: String,
    modules: Vec<(String, String)>,
    entries: Value,
    defaults: Value,
    executable: String,
    work: PathBuf,
    #[serde(default)]
    static_dirs: Vec<serve::StaticDir>,
    #[serde(default)]
    network: NetworkConfig,
}

/// The configuration's `network`: origins a page may reach besides the bench's own.
#[derive(Deserialize, Default)]
struct NetworkConfig {
    #[serde(default)]
    allow: Vec<String>,
}

struct Bench {
    source: BenchSource,
    browser: Arc<Browser>,
    generation: Mutex<Option<Arc<Generation>>>,
    renders: serve::Renders,
    origin: String,
    network: isolation::Network,
    work: PathBuf,
}

impl Bench {
    /// The current bundle, rebuilt when any of its source files changed.
    /// The built generation without checking its sources, for a suite that checked them once.
    async fn current_generation(&self) -> Result<Arc<Generation>> {
        if let Some(generation) = self.generation.lock().await.as_ref() {
            return Ok(generation.clone());
        }
        self.generation().await
    }

    async fn generation(&self) -> Result<Arc<Generation>> {
        let mut current = self.generation.lock().await;
        if let Some(generation) = current.as_ref()
            && !generation.stale()
        {
            return Ok(generation.clone());
        }
        let generation = Arc::new(bundle::build(&self.source).await?);
        *current = Some(generation.clone());
        Ok(generation)
    }

    async fn render(&self, request: RenderRequest) -> Result<Value, RenderFailure> {
        let generation = match request.reuse_bundle {
            true => self.current_generation().await?,
            false => self.generation().await?,
        };
        let token = uuid::Uuid::new_v4().to_string();
        self.renders.begin(&token, generation);
        let outcome = self
            .browser
            .render(
                &format!("{}/r/{token}/", self.origin),
                &self.network,
                &request,
            )
            .await;
        let (loaded, loaded_sources) = self.renders.end(&token);
        let outcome = outcome?;
        Ok(json!({
            "captured": outcome.captured,
            "snapshot": outcome.snapshot,
            "screenshot": outcome.screenshot,
            "console": { "errors": outcome.errors, "warnings": outcome.warnings },
            "context": outcome.context,
            "outcome": outcome.outcome,
            "accessibility": outcome.accessibility,
            "profile": outcome.profile,
            "captures": outcome.captures,
            "jobOutcome": outcome.job_outcome,
            "loaded": loaded,
            "loadedSources": loaded_sources,
            "resolvedTargetRef": outcome.resolved_target_ref,
            "elementTexts": outcome.element_texts,
            "slottedParents": outcome.slotted_parents,
            "browser": self.browser.ready().await.unwrap_or_default(),
        }))
    }

    async fn close(&self) {
        self.browser.close().await;
        process::remove_tree(&self.work);
    }
}

async fn open(request: OpenRequest) -> Result<Arc<Bench>> {
    for entry in &request.network.allow {
        isolation::allowed_origin(entry)?;
    }
    let setting = std::env::var(isolation::SANDBOX_VARIABLE).ok();
    let sandbox = isolation::sandbox(setting.as_deref(), &isolation::System::current())?;
    if let Some(reason) = &sandbox.reason {
        eprintln!("specimen-host: Chromium runs without its sandbox: {reason}");
    }
    // The server is the one origin pages reach and the proxy that refuses every other.
    let renders = serve::Renders::new(request.static_dirs);
    let origin = serve::start(renders.clone()).await?;
    let network = isolation::Network::new(&origin, &request.network.allow)?;
    let work = request.work.join(format!("host-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&work)?;
    // Chromium starts while the first bundle builds.
    let mut browser = match Browser::spawn(&request.executable, &work, &sandbox) {
        Ok(browser) => browser,
        Err(error) => {
            process::remove_tree(&work);
            return Err(error);
        }
    };
    // Under a restriction a profile may lift, the sandboxed start is awaited: if Chromium closed
    // its connection, as it does when the sandbox cannot start, it starts once more without.
    if sandbox.fallback.is_some()
        && let Some(unsandboxed) =
            isolation::retry_without_sandbox(&sandbox, browser.start_failure().await)
    {
        browser.close().await;
        if let Some(reason) = &unsandboxed.reason {
            eprintln!("specimen-host: Chromium runs without its sandbox: {reason}");
        }
        browser = match Browser::spawn(&request.executable, &work, &unsandboxed) {
            Ok(browser) => browser,
            Err(error) => {
                process::remove_tree(&work);
                return Err(error);
            }
        };
    }
    Ok(Arc::new(Bench {
        source: BenchSource {
            root: request.root,
            runtime: request.runtime,
            modules: request.modules,
            entries: request.entries,
            defaults: request.defaults,
            work: work.join("bundle"),
        },
        browser,
        generation: Mutex::new(None),
        renders,
        origin,
        network,
        work,
    }))
}

/// The numeric `"id"` of a request line that is not valid JSON, if one can be read.
fn request_id(line: &str) -> Option<u64> {
    let start = line.find("\"id\"")? + 4;
    let rest = line[start..].trim_start().strip_prefix(':')?.trim_start();
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

/// The version of the sandbox and network rules this host applies, which `open` reports. The
/// client refuses a host that reports another, or none.
const ISOLATION: u32 = 1;

fn opened_reply(id: &Value, pid: u32, sandbox: bool) -> Value {
    json!({
        "id": id,
        "ok": true,
        "result": { "browserPid": pid, "sandbox": sandbox, "isolation": ISOLATION }
    })
}

fn failure(id: &Value, error: RenderFailure) -> Value {
    let mut body = json!({ "message": error.message, "causes": error.causes });
    if let Some(structured) = error.structured {
        body["code"] = json!(structured.code);
        body["suggestion"] = json!(structured.suggestion);
        body["details"] = structured.details;
    }
    json!({ "id": id, "ok": false, "error": body })
}

trait HostBench: Send + Sync + 'static {
    fn browser_info(&self) -> (u32, bool);
    fn prepare(&self) -> impl Future<Output = Result<String>> + Send;
    fn stale(&self) -> impl Future<Output = bool> + Send;
    fn render(
        &self,
        request: RenderRequest,
    ) -> impl Future<Output = Result<Value, RenderFailure>> + Send;
    fn kill(&self);
    fn close(&self) -> impl Future<Output = ()> + Send;
}

impl HostBench for Bench {
    fn browser_info(&self) -> (u32, bool) {
        (self.browser.pid, self.browser.sandbox)
    }

    async fn prepare(&self) -> Result<String> {
        Ok(self.generation().await?.digest())
    }

    async fn stale(&self) -> bool {
        match self.generation.lock().await.as_ref() {
            Some(generation) => {
                let generation = generation.clone();
                tokio::task::spawn_blocking(move || generation.stale())
                    .await
                    .unwrap_or(true)
            }
            None => false,
        }
    }

    fn render(
        &self,
        request: RenderRequest,
    ) -> impl Future<Output = Result<Value, RenderFailure>> + Send {
        Bench::render(self, request)
    }

    fn kill(&self) {
        self.browser.kill();
    }

    fn close(&self) -> impl Future<Output = ()> + Send {
        Bench::close(self)
    }
}

fn reap_finished(work: &mut tokio::task::JoinSet<()>) -> bool {
    let mut reaped = false;
    while work.try_join_next().is_some() {
        reaped = true;
    }
    reaped
}

async fn run_requests<R, B, O, OFut>(
    mut lines: tokio::io::Lines<R>,
    replies: mpsc::UnboundedSender<Value>,
    mut open_bench: O,
    mut on_kept_tasks: impl FnMut(usize),
) where
    R: AsyncBufRead + Unpin,
    B: HostBench,
    O: FnMut(OpenRequest) -> OFut,
    OFut: Future<Output = Result<Arc<B>>>,
{
    let mut bench: Option<Arc<B>> = None;
    let mut work = tokio::task::JoinSet::new();
    let mut closed = false;
    loop {
        let line = tokio::select! {
            biased;
            Some(_) = work.join_next(), if !work.is_empty() => {
                reap_finished(&mut work);
                on_kept_tasks(work.len());
                continue;
            }
            next = lines.next_line() => match next {
                Ok(Some(line)) => line,
                _ => break,
            }
        };
        if reap_finished(&mut work) {
            on_kept_tasks(work.len());
        }
        let Some(message) = cdp::parse_lossy(line.as_bytes()) else {
            // Answer what can be answered, so the caller is not left waiting.
            if let Some(id) = request_id(&line) {
                let _ = replies.send(failure(&json!(id), anyhow!("Invalid host request").into()));
            }
            continue;
        };
        let id = message.get("id").cloned().unwrap_or(Value::Null);
        match message.get("op").and_then(Value::as_str) {
            Some("open") if bench.is_none() => {
                let reply = match serde_json::from_value::<OpenRequest>(message) {
                    Ok(request) => match open_bench(request).await {
                        Ok(opened) => {
                            let (pid, sandbox) = opened.browser_info();
                            let reply = opened_reply(&id, pid, sandbox);
                            bench = Some(opened);
                            reply
                        }
                        Err(error) => failure(&id, error.into()),
                    },
                    Err(error) => failure(&id, anyhow!("Invalid open request: {error}").into()),
                };
                let _ = replies.send(reply);
            }
            Some(operation @ ("prepare" | "stale")) => {
                let Some(current) = bench.clone() else {
                    let _ = replies.send(failure(&id, anyhow!("Specimen host is not open").into()));
                    continue;
                };
                let replies = replies.clone();
                let prepare = operation == "prepare";
                work.spawn(async move {
                    // Prepare rebuilds a stale bundle; stale only reports whether it is.
                    let reply = if prepare {
                        match current.prepare().await {
                            Ok(digest) => json!({
                                "id": id,
                                "ok": true,
                                "result": { "bundle": digest }
                            }),
                            Err(error) => failure(&id, error.into()),
                        }
                    } else {
                        let stale = current.stale().await;
                        json!({ "id": id, "ok": true, "result": { "stale": stale } })
                    };
                    let _ = replies.send(reply);
                });
                on_kept_tasks(work.len());
            }
            Some("render") => {
                let Some(current) = bench.clone() else {
                    let _ = replies.send(failure(&id, anyhow!("Specimen host is not open").into()));
                    continue;
                };
                let replies = replies.clone();
                work.spawn(async move {
                    let reply = match serde_json::from_value::<RenderRequest>(message) {
                        Ok(request) => match current.render(request).await {
                            Ok(result) => json!({ "id": id, "ok": true, "result": result }),
                            Err(error) => failure(&id, error),
                        },
                        Err(error) => {
                            failure(&id, anyhow!("Invalid render request: {error}").into())
                        }
                    };
                    let _ = replies.send(reply);
                });
                on_kept_tasks(work.len());
            }
            Some("index") => {
                let replies = replies.clone();
                work.spawn(async move {
                    let reply = match serde_json::from_value::<csf::index::IndexRequest>(message) {
                        Ok(request) => {
                            match tokio::task::spawn_blocking(move || csf::index::index(&request))
                                .await
                            {
                                Ok(index) => json!({ "id": id, "ok": true, "result": index }),
                                Err(error) => {
                                    failure(&id, anyhow!("Indexing failed: {error}").into())
                                }
                            }
                        }
                        Err(error) => {
                            failure(&id, anyhow!("Invalid index request: {error}").into())
                        }
                    };
                    let _ = replies.send(reply);
                });
                on_kept_tasks(work.len());
            }
            Some("migrate") => {
                let replies = replies.clone();
                work.spawn(async move {
                    let reply =
                        match serde_json::from_value::<csf::migrate::MigrateRequest>(message) {
                            Ok(request) => {
                                match tokio::task::spawn_blocking(move || {
                                    csf::migrate::migrate(&request)
                                })
                                .await
                                {
                                    Ok(migration) => {
                                        json!({ "id": id, "ok": true, "result": migration })
                                    }
                                    Err(error) => {
                                        failure(&id, anyhow!("Migration failed: {error}").into())
                                    }
                                }
                            }
                            Err(error) => {
                                failure(&id, anyhow!("Invalid migrate request: {error}").into())
                            }
                        };
                    let _ = replies.send(reply);
                });
                on_kept_tasks(work.len());
            }
            Some("native_bindings") => {
                let replies = replies.clone();
                work.spawn(async move {
                    let reply =
                        match serde_json::from_value::<csf::native::NativeBindingsRequest>(message)
                        {
                            Ok(request) => match tokio::task::spawn_blocking(move || {
                                csf::native::extract_native_bindings(&request)
                            })
                            .await
                            {
                                Ok(result) => json!({ "id": id, "ok": true, "result": result }),
                                Err(error) => failure(
                                    &id,
                                    anyhow!("Native binding extraction failed: {error}").into(),
                                ),
                            },
                            Err(error) => failure(
                                &id,
                                anyhow!("Invalid native_bindings request: {error}").into(),
                            ),
                        };
                    let _ = replies.send(reply);
                });
                on_kept_tasks(work.len());
            }
            Some("close") => {
                on_kept_tasks(work.len());
                // Accepted renders finish first; each is bounded by its own deadline.
                while work.join_next().await.is_some() {}
                if let Some(current) = bench.take() {
                    current.close().await;
                }
                let _ = replies.send(json!({ "id": id, "ok": true, "result": null }));
                closed = true;
                break;
            }
            _ => {
                let _ = replies.send(failure(&id, anyhow!("Unsupported host request").into()));
            }
        }
    }
    if !closed {
        // The owner is gone: nothing can receive a reply, so stop Chromium immediately.
        if let Some(current) = bench.take() {
            current.kill();
            work.abort_all();
            current.close().await;
        } else {
            work.abort_all();
        }
    }
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() -> Result<()> {
    let (replies, mut outgoing) = mpsc::unbounded_channel::<Value>();
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(reply) = outgoing.recv().await {
            let mut line = serde_json::to_vec(&reply).unwrap_or_default();
            line.push(b'\n');
            if stdout.write_all(&line).await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });
    run_requests(
        BufReader::new(tokio::io::stdin()).lines(),
        replies,
        open,
        |_| {},
    )
    .await;
    let _ = writer.await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{HostBench, failure, opened_reply, run_requests};
    use crate::browser::{RenderFailure, RenderRequest};
    use crate::page::TargetError;
    use anyhow::anyhow;
    use serde_json::{Value, json};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::sync::{Mutex, Notify, mpsc, oneshot, watch};

    struct StubBench {
        events: Mutex<Vec<&'static str>>,
        closed: AtomicBool,
        gate: Mutex<Option<(oneshot::Sender<()>, Arc<Notify>)>>,
    }

    impl StubBench {
        fn instant() -> Self {
            Self {
                events: Mutex::new(Vec::new()),
                closed: AtomicBool::new(false),
                gate: Mutex::new(None),
            }
        }

        fn gated() -> (Self, oneshot::Receiver<()>, Arc<Notify>) {
            let (started_tx, started_rx) = oneshot::channel();
            let release = Arc::new(Notify::new());
            let bench = Self {
                events: Mutex::new(Vec::new()),
                closed: AtomicBool::new(false),
                gate: Mutex::new(Some((started_tx, release.clone()))),
            };
            (bench, started_rx, release)
        }
    }

    impl HostBench for StubBench {
        fn browser_info(&self) -> (u32, bool) {
            (42, true)
        }

        async fn prepare(&self) -> anyhow::Result<String> {
            Ok("digest".into())
        }

        async fn stale(&self) -> bool {
            false
        }

        async fn render(&self, _request: RenderRequest) -> Result<Value, RenderFailure> {
            if let Some((started, release)) = self.gate.lock().await.take() {
                let _ = started.send(());
                release.notified().await;
            }
            self.events.lock().await.push("render_done");
            Ok(json!({ "rendered": true }))
        }

        fn kill(&self) {}

        async fn close(&self) {
            self.closed.store(true, Ordering::SeqCst);
            self.events.lock().await.push("bench_closed");
        }
    }

    async fn send_line(writer: &mut tokio::io::DuplexStream, message: Value) {
        let mut line = serde_json::to_vec(&message).expect("valid json");
        line.push(b'\n');
        writer.write_all(&line).await.expect("write request");
        writer.flush().await.expect("flush request");
    }

    async fn recv_reply(outgoing: &mut mpsc::UnboundedReceiver<Value>, label: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(2), outgoing.recv())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {label}"))
            .unwrap_or_else(|| panic!("reply channel closed before {label}"))
    }

    fn open_message(id: u64) -> Value {
        json!({
            "id": id,
            "op": "open",
            "root": ".",
            "runtime": "runtime.js",
            "modules": [],
            "entries": {},
            "defaults": {},
            "executable": "chromium",
            "work": "."
        })
    }

    fn render_message(id: u64) -> Value {
        json!({
            "id": id,
            "op": "render",
            "entry": "button",
            "context": {},
            "checkpoint": "default",
            "timeoutMs": 5000
        })
    }

    #[test]
    fn failure_reply_serializes_structured_target_error_fields() {
        let err: anyhow::Error = TargetError::Ambiguous {
            name: "action".into(),
            target: "role \"button\"".into(),
            count: 2,
        }
        .into();
        let reply = failure(&json!(7), RenderFailure::from(err));
        assert_eq!(reply["id"], json!(7));
        assert_eq!(reply["ok"], json!(false));
        assert_eq!(reply["error"]["code"], json!("TARGET_AMBIGUOUS"));
        assert!(
            reply["error"]["suggestion"]
                .as_str()
                .is_some_and(|s| s.contains("2") && s.contains("name"))
        );
        assert_eq!(
            reply["error"]["details"],
            json!({ "count": 2, "target": "action" })
        );
    }

    #[test]
    fn open_reports_the_isolation_rules_it_applies() {
        assert_eq!(
            opened_reply(&json!(3), 41, true),
            json!({
                "id": 3,
                "ok": true,
                "result": { "browserPid": 41, "sandbox": true, "isolation": 1 }
            })
        );
    }

    #[test]
    fn failure_reply_omits_optional_fields_for_untyped_errors() {
        let reply = failure(&json!(8), RenderFailure::from(anyhow!("plain failure")));
        assert_eq!(
            reply,
            json!({
                "id": 8,
                "ok": false,
                "error": {
                    "message": "plain failure",
                    "causes": []
                }
            })
        );
    }

    #[tokio::test]
    async fn finished_requests_do_not_accumulate_in_work_set() {
        let (mut input, host_stdin) = tokio::io::duplex(64 * 1024);
        let (replies, mut outgoing) = mpsc::unbounded_channel();
        let (kept_tx, mut kept_rx) = watch::channel(0usize);
        let peak_kept = Arc::new(AtomicUsize::new(0));
        let peak_for_loop = peak_kept.clone();
        let bench = Arc::new(StubBench::instant());
        let bench_for_open = bench.clone();

        let host = tokio::spawn(async move {
            run_requests(
                BufReader::new(host_stdin).lines(),
                replies,
                move |_| {
                    let bench = bench_for_open.clone();
                    async move { Ok(bench) }
                },
                move |kept| {
                    peak_for_loop.fetch_max(kept, Ordering::SeqCst);
                    let _ = kept_tx.send(kept);
                },
            )
            .await;
        });

        send_line(&mut input, open_message(1)).await;
        let opened = recv_reply(&mut outgoing, "open reply").await;
        assert_eq!(opened["ok"], json!(true));

        // 64 sequential finished renders: kept task count must not grow with finished count.
        const SEQUENTIAL: u64 = 64;
        for id in 2..(2 + SEQUENTIAL) {
            send_line(&mut input, render_message(id)).await;
            let reply = recv_reply(&mut outgoing, "render reply").await;
            assert_eq!(reply["id"], json!(id));
            assert_eq!(reply["ok"], json!(true));
        }

        let peak = peak_kept.load(Ordering::SeqCst);
        assert!(
            (1..=8).contains(&peak),
            "expected kept tasks to be observed and stay bounded across {SEQUENTIAL} sequential finished requests, saw peak {peak}"
        );

        // Concurrent burst followed by idle stdin: finished tasks must still be released to 0.
        const BURST: u64 = 16;
        for i in 0..BURST {
            send_line(&mut input, render_message(100 + i)).await;
        }
        for _ in 0..BURST {
            let reply = recv_reply(&mut outgoing, "burst render reply").await;
            assert_eq!(reply["ok"], json!(true));
        }

        tokio::time::timeout(Duration::from_secs(2), kept_rx.wait_for(|&kept| kept == 0))
            .await
            .expect("finished burst tasks should be reaped while host remains open and idle")
            .expect("kept watch open");

        send_line(&mut input, json!({ "id": 999, "op": "close" })).await;
        let closed = recv_reply(&mut outgoing, "close reply").await;
        assert_eq!(closed, json!({ "id": 999, "ok": true, "result": null }));
        tokio::time::timeout(Duration::from_secs(2), host)
            .await
            .expect("host task should exit after close")
            .expect("host task exited cleanly");
    }

    #[tokio::test]
    async fn close_waits_for_accepted_in_flight_renders() {
        let (mut input, host_stdin) = tokio::io::duplex(64 * 1024);
        let (replies, mut outgoing) = mpsc::unbounded_channel();
        let (bench, started_rx, release) = StubBench::gated();
        let bench = Arc::new(bench);
        let bench_for_open = bench.clone();

        let host = tokio::spawn(async move {
            run_requests(
                BufReader::new(host_stdin).lines(),
                replies,
                move |_| {
                    let bench = bench_for_open.clone();
                    async move { Ok(bench) }
                },
                |_| {},
            )
            .await;
        });

        send_line(&mut input, open_message(1)).await;
        assert_eq!(
            recv_reply(&mut outgoing, "open reply").await["ok"],
            json!(true)
        );

        send_line(&mut input, render_message(2)).await;
        tokio::time::timeout(Duration::from_secs(2), started_rx)
            .await
            .expect("render started")
            .expect("started sender alive");

        send_line(&mut input, json!({ "id": 3, "op": "close" })).await;

        // While the render is still in flight, close must neither reply nor tear down the bench.
        assert!(
            tokio::time::timeout(Duration::from_millis(50), outgoing.recv())
                .await
                .is_err(),
            "close must wait for accepted render before replying"
        );
        assert!(
            !bench.closed.load(Ordering::SeqCst),
            "bench must not close while an accepted render is still in flight"
        );

        release.notify_one();

        let first = recv_reply(&mut outgoing, "render reply").await;
        let second = recv_reply(&mut outgoing, "close reply").await;

        assert_eq!(first["id"], json!(2));
        assert_eq!(first["ok"], json!(true));
        assert_eq!(second, json!({ "id": 3, "ok": true, "result": null }));
        assert_eq!(
            *bench.events.lock().await,
            vec!["render_done", "bench_closed"]
        );
        tokio::time::timeout(Duration::from_secs(2), host)
            .await
            .expect("host task should exit after close")
            .expect("host task exited cleanly");
    }
}
