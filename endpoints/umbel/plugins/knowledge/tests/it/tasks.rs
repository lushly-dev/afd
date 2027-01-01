//! `knowledge-index` as an MCP task (phase 5 sections 12.2 and 14, point 6; step 8), end to end
//! with the kit over real sockets: for a sealed caller its result is the inline call's, and
//! reveals no document it cannot read; cancelled while it waits for the index writer, it commits
//! nothing, because every host service it asks for afterwards is refused.
use crate::relay_kit;
use std::time::Duration;

use afd::ManualClock;
use relay_kit::{Client, PUBLIC_URL, Reply, SCOPES, Served, human, library, run};
use serde_json::{Value, json};
use umbel_store::SearchIndex;
use umbel_store_embedded::{StoreOptions, TantivyIndex};
use umbel_testkit_idp::TestIdp;

const EXTENSION: &str = "io.modelcontextprotocol/tasks";

struct Workspace {
    dir: tempfile::TempDir,
    _host: umbel::Host,
    _served: Served,
    client: Client,
}

/// A served `oauth` workspace with the relay kit's spaces and files, `alpha`'s sources synced by
/// the operator and not yet indexed; `private` (bo's alone) left out when `hidden` is false.
async fn workspace(kit: &TestIdp, clock: &ManualClock, hidden: bool) -> Workspace {
    let dir = tempfile::tempdir().unwrap();
    // `settled` polls `tasks/get` every 10 ms for up to 30 s, which a slow `knowledge-refresh` on
    // a busy host takes past the default per-token and per-IP limits (#4378). No test here checks
    // a rate limit, so lift both out of the suite's reach.
    std::fs::write(
        dir.path().join("umbel.toml"),
        format!(
            "{}\n[limits]\ncalls_per_minute = 1000000\nip_requests_per_minute = 1000000\n",
            relay_kit::oauth_config(kit, "")
        ),
    )
    .unwrap();
    relay_kit::write_files(dir.path());
    if !hidden {
        std::fs::remove_file(dir.path().join("spaces/alpha/private/salaries.md")).unwrap();
    }
    // One seal key for every workspace, so their sealed positions compare.
    let keys = dir.path().join("state/keys");
    std::fs::create_dir_all(&keys).unwrap();
    std::fs::write(keys.join("cursor.key"), [7u8; 32]).unwrap();
    let host = relay_kit::host(dir.path(), kit, clock);
    let synced = relay_kit::hosted::setup_through_limits_timeout(|| {
        run(
            &host,
            library(&host, human("corp/ada")),
            "sources-sync",
            json!({ "space": "alpha" }),
        )
    })
    .await;
    assert_eq!(synced["success"], true, "{synced}");
    let served = Served::start(&host).await;
    let client = Client::plain(served.address);
    Workspace {
        dir,
        _host: host,
        _served: served,
        client,
    }
}

fn token(kit: &TestIdp, clock: &ManualClock) -> String {
    kit.authorization_server()
        .access_token(PUBLIC_URL)
        .issued_at(afd::Clock::now(clock).div_euclid(1000))
        .lifetime(300)
        .subject("ada")
        .client_id("app")
        .scopes(SCOPES)
        .sign()
}

async fn rpc(client: &Client, token: &str, method: &str, mut params: Value, tasks: bool) -> Reply {
    let mut meta = umbel::testkit::mcp::modern_meta();
    if tasks {
        meta["io.modelcontextprotocol/clientCapabilities"] =
            json!({ "extensions": { EXTENSION: {} } });
    }
    params["_meta"] = meta;
    let name = params["name"]
        .as_str()
        .or(params["taskId"].as_str())
        .unwrap()
        .to_owned();
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let bearer = format!("Bearer {token}");
    let headers = [
        ("content-type", "application/json"),
        ("accept", "application/json, text/event-stream"),
        ("mcp-protocol-version", "2026-07-28"),
        ("mcp-method", method),
        ("mcp-name", name.as_str()),
        ("authorization", bearer.as_str()),
    ];
    // `settled` polls `tasks/get` with one token while an index runs, which a slow machine
    // (Windows) can keep up long enough to reach the token's rate limit (#4130): wait as the
    // 429's `Retry-After` says, as a client would, then ask again, for two minutes at most.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
    while tokio::time::Instant::now() < deadline {
        let reply = client
            .send(client.request("POST", "/mcp", &headers, body.to_string()))
            .await;
        if reply.status != 429 {
            assert_eq!(reply.status, 200, "{}", reply.text);
            return reply;
        }
        let seconds = reply
            .headers
            .get("retry-after")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(1);
        let wake = tokio::time::Instant::now() + Duration::from_secs(seconds);
        tokio::time::sleep_until(wake.min(deadline)).await;
    }
    panic!("{method} stayed rate limited");
}

async fn index(client: &Client, token: &str, tasks: bool) -> Value {
    rpc(
        client,
        token,
        "tools/call",
        json!({ "name": "afd-call", "arguments": { "command": "knowledge-index", "input": { "space": "alpha" } } }),
        tasks,
    )
    .await
    .json()["result"]
        .clone()
}

async fn task_get(client: &Client, token: &str, id: &str) -> Value {
    rpc(client, token, "tasks/get", json!({ "taskId": id }), true)
        .await
        .json()["result"]
        .clone()
}

/// Poll until the task leaves `working`. Bounded by elapsed time, waits included: polls start
/// for two minutes, and one that is rate limited waits two minutes at most (`rpc`).
async fn settled(client: &Client, token: &str, id: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
    while tokio::time::Instant::now() < deadline {
        let task = task_get(client, token, id).await;
        if task["status"] != json!("working") {
            return task;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the task never left working");
}

async fn eventually(mut condition: impl FnMut() -> bool) {
    for _ in 0..3000 {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the condition never held");
}

/// A `CommandResult` without what differs between two runs (its trace id and timing).
fn comparable(mut result: Value) -> Value {
    if let Some(metadata) = result["metadata"].as_object_mut() {
        metadata.remove("traceId");
        metadata.remove("executionTimeMs");
        // The journal entry's own reference, random per call.
        metadata.remove("dev.umbel/journal-ref");
    }
    result
}

/// The two scenarios share the process's task-service counters, so they run in turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn knowledge_index_as_a_task() {
    let kit = TestIdp::start().await.unwrap();
    let clock = afd::fixed_clock(relay_kit::now_ms() / 1000 * 1000);
    let token = token(&kit, &clock);

    // ── For a sealed caller, the task's result is the inline call's, and reveals nothing hidden.
    let as_task = workspace(&kit, &clock, true).await;
    let inline = workspace(&kit, &clock, true).await;
    let unhidden = workspace(&kit, &clock, false).await;
    let mut results = Vec::new();
    for space in [&as_task, &unhidden] {
        let created = index(&space.client, &token, true).await;
        assert_eq!(created["resultType"], json!("task"), "{created}");
        let id = created["taskId"].as_str().unwrap();
        let done = settled(&space.client, &token, id).await;
        assert_eq!(done["status"], json!("completed"), "{done}");
        let result = done["result"]["structuredContent"].clone();
        assert_eq!(result["success"], json!(true), "{result}");
        results.push(comparable(result));
    }
    let answer = index(&inline.client, &token, false).await;
    assert_eq!(answer["resultType"], json!("complete"), "{answer}");
    let inline_result = comparable(answer["structuredContent"].clone());
    assert_eq!(
        results[0], inline_result,
        "the task's result is the inline call's"
    );
    assert_eq!(
        results[0], results[1],
        "a document the caller cannot read changes nothing it is told"
    );
    assert!(
        !results[0].to_string().contains("salaries"),
        "{}",
        results[0]
    );

    // ── Cancelled while it waits for the index writer, it commits nothing.
    let cancelled = workspace(&kit, &clock, true).await;
    let index_dir = cancelled.dir.path().join("state/spaces/alpha");
    let (held, writer) = umbel_store::blocking::in_blocking(|| {
        let held = TantivyIndex::open(&index_dir, "alpha", StoreOptions::default()).unwrap();
        let writer = held.writer().unwrap();
        (held, writer)
    });
    let (given, refused) = umbel::testkit::task_services("knowledge-index");
    let created = index(&cancelled.client, &token, true).await;
    let id = created["taskId"].as_str().unwrap().to_owned();
    // The handler has started: it asked for a host service, then waits for the writer.
    eventually(|| umbel::testkit::task_services("knowledge-index").0 > given).await;
    rpc(
        &cancelled.client,
        &token,
        "tasks/cancel",
        json!({ "taskId": id }),
        true,
    )
    .await;
    let done = settled(&cancelled.client, &token, &id).await;
    assert_eq!(done["status"], json!("cancelled"), "{done}");
    // The writer is free again: the handler takes it, and its next host service is refused.
    drop(writer);
    eventually(|| umbel::testkit::task_services("knowledge-index").1 > refused).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        umbel_store::blocking::in_blocking(|| held.applied()).unwrap(),
        0,
        "nothing was committed"
    );
}

async fn call_as_task(client: &Client, token: &str, command: &str, input: Value) -> Value {
    let created = rpc(
        client,
        token,
        "tools/call",
        json!({ "name": "afd-call", "arguments": { "command": command, "input": input } }),
        true,
    )
    .await
    .json()["result"]
        .clone();
    assert_eq!(created["resultType"], json!("task"), "{created}");
    let id = created["taskId"].as_str().unwrap().to_owned();
    settled(client, token, &id).await
}

/// #3010 & #3401: `knowledge-refresh` as a task keeps its sync and index counts (never document
/// body text or hidden document ids), and a failure keeps only its code, never the call's input.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_task_keeps_no_content_and_no_input() {
    let kit = TestIdp::start().await.unwrap();
    let clock = afd::fixed_clock(relay_kit::now_ms() / 1000 * 1000);
    let token = token(&kit, &clock);
    let space = workspace(&kit, &clock, true).await;

    // Add a readable file carrying a body canary so `knowledge-refresh` has fresh work to sync
    // and index, and verify neither the body canary nor the hidden `salaries` document reaches the
    // task result or `tasks.sqlite3`.
    std::fs::write(
        space.dir.path().join("spaces/alpha/handbook/canary.md"),
        "# Canary\n\nsecret-refresh-body-canary\n",
    )
    .unwrap();

    // `knowledge-refresh` runs `sources-sync` then `knowledge-index`; since #3401 `sources-sync`
    // carries no content label when returning only counts and readable ids, so the task keeps both
    // steps' counts.
    let refreshed = call_as_task(
        &space.client,
        &token,
        "knowledge-refresh",
        json!({ "space": "alpha" }),
    )
    .await;
    assert_eq!(refreshed["status"], json!("completed"), "{refreshed}");
    let kept = &refreshed["result"]["structuredContent"];
    assert_eq!(kept["success"], json!(true), "{refreshed}");
    assert!(
        kept["metadata"].get("dev.umbel/trust").is_none(),
        "refresh task result must not carry content trust label: {kept}"
    );
    let steps = kept["data"]["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 2, "{kept}");
    assert_eq!(steps[0]["command"], json!("sources-sync"));
    assert_eq!(steps[0]["data"]["totals"]["added"], json!(1), "{kept}");
    assert_eq!(steps[0]["data"]["remaining"], json!(false), "{kept}");
    assert_eq!(steps[1]["command"], json!("knowledge-index"));
    assert!(
        steps[1]["data"]["documents"]["indexed"]
            .as_u64()
            .is_some_and(|n| n >= 1),
        "{kept}"
    );
    assert_eq!(steps[1]["data"]["remaining"], json!(false), "{kept}");
    let refreshed_text = refreshed.to_string();
    assert!(
        !refreshed_text.contains("secret-refresh-body-canary"),
        "task result leaked document body text: {refreshed}"
    );
    assert!(
        !refreshed_text.contains("salaries"),
        "task result leaked hidden document id: {refreshed}"
    );

    // A limited `sources-sync` task keeps its counts and omits raw stoppedAfter paths.
    std::fs::write(
        space
            .dir
            .path()
            .join("spaces/alpha/handbook/a-secret-stop-path.md"),
        "# Stop path canary\n\nBody.\n",
    )
    .unwrap();
    std::fs::write(
        space
            .dir
            .path()
            .join("spaces/alpha/handbook/z-after-stop.md"),
        "# Second file\n\nBody.\n",
    )
    .unwrap();
    let partial = call_as_task(
        &space.client,
        &token,
        "sources-sync",
        json!({ "space": "alpha", "limit": 1 }),
    )
    .await;
    assert_eq!(partial["status"], json!("completed"), "{partial}");
    let partial_res = &partial["result"]["structuredContent"];
    assert_eq!(partial_res["success"], json!(true), "{partial}");
    assert_eq!(partial_res["data"]["remaining"], json!(true), "{partial}");
    assert_eq!(
        partial_res["data"]["collections"][0]["stoppedAfter"],
        json!(null),
        "sealed limited sync task must omit raw stoppedAfter path: {partial}"
    );
    assert!(
        !partial.to_string().contains("a-secret-stop-path.md"),
        "partial sync task leaked raw stoppedAfter filename: {partial}"
    );

    // A failure that names the call's input keeps its code, not its words.
    let missing = call_as_task(
        &space.client,
        &token,
        "sources-sync",
        json!({ "space": "alpha", "collection": "canary-collection" }),
    )
    .await;
    let error = &missing["result"]["structuredContent"]["error"];
    assert_eq!(error["code"], json!("COLLECTION_NOT_FOUND"), "{missing}");
    assert!(
        !missing.to_string().contains("canary-collection"),
        "{missing}"
    );

    // Nothing of the failure's input, document body content, raw stop paths, or hidden docs is in the store's files.
    let shared = space.dir.path().join("state/shared");
    let database = std::fs::read(shared.join("tasks.sqlite3")).unwrap();
    let log = std::fs::read(shared.join("tasks.sqlite3-wal")).unwrap_or_default();
    for (name, bytes) in [("tasks.sqlite3", database), ("tasks.sqlite3-wal", log)] {
        let text = String::from_utf8_lossy(&bytes);
        assert!(!text.contains("canary-collection"), "{name}");
        assert!(!text.contains("secret-refresh-body-canary"), "{name}");
        assert!(!text.contains("a-secret-stop-path.md"), "{name}");
        assert!(!text.contains("salaries"), "{name}");
    }
}
