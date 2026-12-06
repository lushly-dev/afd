//! Step F7j (the app's amendment, E2) over the server's HTTP `/mcp`, as Loam
//! calls it: an approver's part send is held with a token bound to the
//! replies it names; the retry carrying it sends those replies alone, and
//! the same token is refused for any other list.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;

use axum::body::Body;
use http_body_util::BodyExt;
use loam_mail::serve::router;
use serde_json::{Value, json};
use support::parts::{input, reply_state, send_of, sent_to, world, written};
use support::settle::http::make_token;
use support::synced::Fixture;
use tower::ServiceExt;

const PORT: u16 = 4342;
const CLI_TOKEN: &str = "lmail_cli_f7j_test";
const GOOD_HOST: &str = "127.0.0.1:4342";
const PROTOCOL: &str = "2026-07-28";

/// `tools/call` of the send of `arguments` (the part send when they name
/// `replies`) and, when given, the approval token in `_meta`, as Loam's
/// retry carries it: the command's result.
async fn send(app: &axum::Router, secret: &str, arguments: Value, approval: Option<&str>) -> Value {
    let name = send_of(&arguments);
    let mut meta = json!({
        "io.modelcontextprotocol/protocolVersion": PROTOCOL,
        "io.modelcontextprotocol/clientCapabilities": {},
    });
    if let Some(approval) = approval {
        meta["dev.afd/approval"] = json!(approval);
    }
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": name, "arguments": arguments, "_meta": meta },
    });
    let request = axum::http::Request::post("/mcp")
        .header("host", GOOD_HOST)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("authorization", format!("Bearer {secret}"))
        .header("mcp-protocol-version", PROTOCOL)
        .header("mcp-method", "tools/call")
        .header("mcp-name", name)
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let text = String::from_utf8_lossy(&bytes).to_string();
    let reply: Value = serde_json::from_str(&text).unwrap_or_else(|_| {
        text.lines()
            .find_map(|line| line.strip_prefix("data: "))
            .and_then(|data| serde_json::from_str(data).ok())
            .unwrap_or(Value::String(text))
    });
    reply["result"]["structuredContent"].clone()
}

#[test]
fn an_approvers_part_send_sends_the_replies_its_approval_named() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let named = input(&set, set.revision, Some(&[set.cy]));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let loam = make_token(&fixture.registry, "Loam", "approver").await;
        let app = router(
            &fixture.registry,
            Arc::clone(&fixture.engine),
            PORT,
            CLI_TOKEN,
        )
        .unwrap();
        let held = send(&app, &loam, named.clone(), None).await;
        assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
        let token = held["error"]["details"]["approvalToken"]
            .as_str()
            .unwrap()
            .to_string();

        let other = send(
            &app,
            &loam,
            input(&set, set.revision, Some(&[set.ada])),
            Some(&token),
        )
        .await;
        assert_ne!(other["success"], true, "{other}");
        let whole = send(&app, &loam, input(&set, set.revision, None), Some(&token)).await;
        assert_ne!(whole["success"], true, "{whole}");

        let sent = send(&app, &loam, named, Some(&token)).await;
        assert_eq!(sent["success"], true, "{sent}");
        assert_eq!(sent["data"]["state"], "partial", "{sent}");
    });
    assert_eq!(sent_to(&fixture), ["cy@example.net"]);
    assert_eq!(reply_state(&fixture, set.id, set.ada), "open");
}
