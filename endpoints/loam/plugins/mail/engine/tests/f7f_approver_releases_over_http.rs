//! Step F7f (the app's amendment, E3) over the server's HTTP `/mcp`, as
//! Loam calls it: both commands are listed; an agent's token reads the
//! preview, and its batch is held with no approval token; an approver's
//! token gets one, and its retry carrying it in `_meta` decides once. The
//! token is single-use, and another approver cannot redeem it.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;

use axum::body::Body;
use http_body_util::BodyExt;
use loam_mail::cli::{Local, Runner};
use loam_mail::serve::router;
use serde_json::{Value, json};
use support::batch::{BATCH, FROM_MESSAGES, NEWS, SHOW, STRANGER, decision, senders_of, world};
use support::synced::Fixture;
use tower::ServiceExt;

const PORT: u16 = 4341;
const CLI_TOKEN: &str = "lmail_cli_f7f_test";
const GOOD_HOST: &str = "127.0.0.1:4341";
const PROTOCOL: &str = "2026-07-28";
const MODERN_META: &str = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}"#;

async fn make_token(registry: &afd::CommandRegistry, name: &str, role: &str) -> String {
    let local = Local(registry);
    let input = json!({ "name": name, "role": role });
    let held = local
        .run("mail-token-create", input.clone(), true, None)
        .await;
    let approval = held
        .error
        .as_ref()
        .and_then(|error| error.details.as_ref())
        .and_then(|details| details.get("approvalToken"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap();
    let made = local
        .run("mail-token-create", input, true, Some(approval))
        .await;
    assert!(made.success, "{made:?}");
    made.data.unwrap()["secret"].as_str().unwrap().to_string()
}

async fn post(app: &axum::Router, secret: &str, method: &str, params: Value) -> Value {
    let mut params = params;
    let mut meta: Value = serde_json::from_str(MODERN_META).unwrap();
    if let Some(extra) = params.get("_meta").and_then(Value::as_object).cloned() {
        for (key, value) in extra {
            meta[key] = value;
        }
    }
    params["_meta"] = meta;
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let mut request = axum::http::Request::post("/mcp")
        .header("host", GOOD_HOST)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("authorization", format!("Bearer {secret}"))
        .header("mcp-protocol-version", PROTOCOL)
        .header("mcp-method", method);
    if let Some(name) = params["name"].as_str() {
        request = request.header("mcp-name", name.to_string());
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&bytes).to_string();
    serde_json::from_str(&text).unwrap_or_else(|_| {
        text.lines()
            .find_map(|line| line.strip_prefix("data: "))
            .and_then(|data| serde_json::from_str(data).ok())
            .unwrap_or(Value::String(text))
    })
}

async fn call(app: &axum::Router, secret: &str, name: &str, arguments: Value) -> Value {
    post(
        app,
        secret,
        "tools/call",
        json!({ "name": name, "arguments": arguments }),
    )
    .await["result"]["structuredContent"]
        .clone()
}

async fn release(app: &axum::Router, secret: &str, arguments: &Value, token: &str) -> Value {
    post(
        app,
        secret,
        "tools/call",
        json!({
            "name": BATCH,
            "arguments": arguments,
            "_meta": { "dev.afd/approval": token },
        }),
    )
    .await["result"]["structuredContent"]
        .clone()
}

#[test]
fn an_approver_releases_the_batch_over_http_and_an_agent_does_not() {
    let fixture = Fixture::new(world);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let agent = make_token(&fixture.registry, "claude", "agent").await;
        let loam = make_token(&fixture.registry, "Loam", "approver").await;
        let other = make_token(&fixture.registry, "Loam-2", "approver").await;
        let app = router(
            &fixture.registry,
            Arc::clone(&fixture.engine),
            PORT,
            CLI_TOKEN,
        )
        .unwrap();

        let tools = post(&app, &agent, "tools/list", json!({})).await;
        let listed = tools.to_string();
        for name in [SHOW, BATCH] {
            assert!(listed.contains(&format!("\"{name}\"")), "{name}: {listed}");
            // `decisions` carries its own schema, so its description must be
            // inside it for a client to see it.
            let tool = tools["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap();
            let described = tool["inputSchema"]["properties"]["decisions"]["description"]
                .as_str()
                .unwrap_or_default();
            assert!(described.starts_with("1 to 19 decisions"), "{name}: {tool}");
        }

        let decisions = json!([decision(STRANGER, "out"), decision(NEWS, "in")]);
        let shown = call(&app, &agent, SHOW, json!({ "decisions": decisions })).await;
        assert_eq!(shown["success"], true, "{shown}");
        let arguments = json!({ "decisions": decisions, "digest": shown["data"]["digest"] });

        // An agent's token: held, with no token to present.
        let by_agent = call(&app, &agent, BATCH, arguments.clone()).await;
        assert_eq!(by_agent["error"]["code"], "APPROVAL_REQUIRED", "{by_agent}");
        assert!(by_agent["error"]["details"].get("approvalToken").is_none());

        // Loam's approver token: held with a token, released by it once.
        let by_loam = call(&app, &loam, BATCH, arguments.clone()).await;
        assert_eq!(by_loam["error"]["code"], "APPROVAL_REQUIRED", "{by_loam}");
        let token = by_loam["error"]["details"]["approvalToken"]
            .as_str()
            .unwrap()
            .to_string();
        let cross = release(&app, &other, &arguments, &token).await;
        assert_eq!(cross["success"], false, "{cross}");
        let by_agent_with_token = release(&app, &agent, &arguments, &token).await;
        assert_eq!(
            by_agent_with_token["success"], false,
            "{by_agent_with_token}"
        );
        let decided = fixture
            .engine
            .with_store(|store| store.decision(STRANGER))
            .unwrap();
        assert!(decided.is_none(), "nothing decided yet: {decided:?}");

        let released = release(&app, &loam, &arguments, &token).await;
        assert_eq!(released["success"], true, "{released}");
        assert_eq!(released["data"]["changed"], 5, "{released}");
        assert_eq!(released["data"]["decisions"][0]["previous"], "undecided");
        let replay = release(&app, &loam, &arguments, &token).await;
        assert_eq!(replay["success"], false, "{replay}");
    });
    assert_eq!(
        senders_of(&fixture, "blocked"),
        [STRANGER.to_string(), STRANGER.to_string()]
    );
    assert!(senders_of(&fixture, "bulk").is_empty());

    // The journal records the released batch once, under the approver's
    // token, with the decisions and counts and none of the senders' words.
    let journal =
        std::fs::read_to_string(loam_mail::journal::path(fixture.engine.home().unwrap())).unwrap();
    let decided: Vec<Value> = journal
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .filter(|entry: &Value| entry["command"] == BATCH && entry["result"]["success"] == true)
        .collect();
    assert_eq!(decided.len(), 1, "{journal}");
    let entry = &decided[0];
    assert_eq!(entry["actor"]["kind"], "agent", "{entry}");
    let loam_id = fixture
        .engine
        .with_store(|store| store.tokens())
        .unwrap()
        .into_iter()
        .find(|token| token.name == "Loam")
        .unwrap()
        .id;
    assert_eq!(entry["actor"]["id"], loam_id, "{entry}");
    assert_eq!(entry["input"]["decisions"].as_array().unwrap().len(), 2);
    assert_eq!(entry["result"]["data"]["changed"], 5, "{entry}");
    assert_eq!(
        entry["result"]["data"]["decisions"][0]["previous"], "undecided",
        "{entry}"
    );
    for words in FROM_MESSAGES {
        assert!(!journal.contains(words), "{words}: {journal}");
    }
    // The held calls are journaled without the approval token they were
    // given, and the preview, a read, is not journaled at all.
    let batches: Vec<Value> = journal
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .filter(|entry: &Value| entry["command"] == BATCH)
        .collect();
    assert!(batches.len() > 1, "{journal}");
    for entry in &batches {
        assert!(
            entry["result"]["error"]["details"]
                .get("approvalToken")
                .is_none(),
            "{entry}"
        );
    }
    assert!(!journal.contains(&format!("\"{SHOW}\"")), "{journal}");
}
