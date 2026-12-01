//! Step F7d (the app's amendment, E4, Q3 (b)) over the server's HTTP `/mcp`,
//! as Loam calls it: a token made with the `approver` role dismisses another
//! agent's proposal and suggestion; a token made with the `agent` role is
//! refused `FORBIDDEN` for both, and the `/cli` route's script is refused too.
//! Neither command is held for approval or changes its exposure.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;

use afd::ExposeOptions;
use axum::body::Body;
use http_body_util::BodyExt;
use loam_mail::cli::{Local, Runner};
use loam_mail::serve::router;
use loam_mail::store::{Policy, sender_id};
use serde_json::{Value, json};
use support::imap::World;
use support::synced::{Fixture, mail};
use tower::ServiceExt;

const PORT: u16 = 4337;
const CLI_TOKEN: &str = "lmail_cli_f7d_test";
const GOOD_HOST: &str = "127.0.0.1:4337";
const PROTOCOL: &str = "2026-07-28";
const MODERN_META: &str = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}"#;
const STRANGER: &str = "stranger@example.biz";

fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Archive", &["\\Archive"]);
    world.add(
        "INBOX",
        mail(&format!("Stranger <{STRANGER}>"), "s1", ""),
        &[],
    );
}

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

async fn call(app: &axum::Router, secret: &str, name: &str, arguments: Value) -> Value {
    let mut params = json!({ "name": name, "arguments": arguments });
    params["_meta"] = serde_json::from_str(MODERN_META).unwrap();
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params });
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
    let json: Value = serde_json::from_str(&text).unwrap_or_else(|_| {
        text.lines()
            .find_map(|line| line.strip_prefix("data: "))
            .and_then(|data| serde_json::from_str(data).ok())
            .unwrap_or(Value::String(text))
    });
    json["result"]["structuredContent"].clone()
}

async fn cli(app: &axum::Router, name: &str, input: Value) -> Value {
    let request = axum::http::Request::post("/cli")
        .header("host", GOOD_HOST)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {CLI_TOKEN}"))
        .body(Body::from(
            json!({ "command": name, "input": input, "terminal": false }).to_string(),
        ))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

#[test]
fn an_approver_token_dismisses_over_http_and_an_agent_token_does_not() {
    let fixture = Fixture::new(world);
    fixture
        .engine
        .with_store(|store| {
            store
                .set_policy(
                    &Policy {
                        change_per_call: 0,
                        trash_per_call: 0,
                        trash_per_day: 0,
                        ask_above: 200,
                    },
                    1,
                )
                .map(|_| ())
        })
        .unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let proposer = make_token(&fixture.registry, "claude", "agent").await;
        let other = make_token(&fixture.registry, "other", "agent").await;
        let loam = make_token(&fixture.registry, "Loam", "approver").await;
        let app = router(
            &fixture.registry,
            Arc::clone(&fixture.engine),
            PORT,
            CLI_TOKEN,
        )
        .unwrap();

        let found = call(&app, &proposer, "mail-search", json!({ "query": "s1" })).await;
        let message = found["data"]["hits"][0]["message"].as_i64().unwrap();
        let proposed = call(
            &app,
            &proposer,
            "mail-archive",
            json!({ "messages": [message] }),
        )
        .await;
        assert_eq!(proposed["data"]["state"], "proposed", "{proposed}");
        let operation = proposed["data"]["operation"].as_i64().unwrap();
        let suggested = call(
            &app,
            &proposer,
            "mail-sender-suggest",
            json!({ "sender": sender_id(STRANGER), "decision": "out" }),
        )
        .await;
        let suggestion = suggested["data"]["suggestion"].as_i64().unwrap();

        // Another agent's token, and the `/cli` route's script: refused.
        for (name, input) in [
            ("mail-operation-dismiss", json!({ "operation": operation })),
            ("mail-sender-dismiss", json!({ "suggestion": suggestion })),
        ] {
            let refused = call(&app, &other, name, input.clone()).await;
            assert_eq!(refused["error"]["code"], "FORBIDDEN", "{name}: {refused}");
            let by_script = cli(&app, name, input).await;
            assert_eq!(
                by_script["error"]["code"], "FORBIDDEN",
                "{name}: {by_script}"
            );
        }

        // Loam's approver token: dismissed, with no approval asked.
        let dismissed = call(
            &app,
            &loam,
            "mail-operation-dismiss",
            json!({ "operation": operation }),
        )
        .await;
        assert_eq!(dismissed["success"], true, "{dismissed}");
        assert_eq!(dismissed["data"]["state"], "dismissed", "{dismissed}");
        let dropped = call(
            &app,
            &loam,
            "mail-sender-dismiss",
            json!({ "suggestion": suggestion }),
        )
        .await;
        assert_eq!(dropped["success"], true, "{dropped}");
        assert_eq!(dropped["data"]["state"], "dismissed", "{dropped}");
    });

    // Each command's definition is as before: a local mutation, listed at
    // the command line and over MCP, never held and never destructive.
    for name in ["mail-operation-dismiss", "mail-sender-dismiss"] {
        let definition = fixture.registry.get(name).unwrap();
        assert_eq!(definition.mutation, Some(true), "{name}");
        assert_ne!(definition.destructive, Some(true), "{name}");
        assert!(definition.approval.is_none(), "{name}");
        assert_eq!(
            serde_json::to_value(&definition.expose).unwrap(),
            serde_json::to_value(ExposeOptions::new().with_cli(true).with_mcp(true)).unwrap(),
            "{name}"
        );
    }
}
