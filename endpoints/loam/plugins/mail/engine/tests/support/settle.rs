//! Sends of unknown outcome for step F7h's tests (the app's amendment, E7):
//! a draft, a reply set's reply and an unsubscribe, each sent with the
//! person's approval at the terminal while the scripted SMTP server drops
//! the connection after the hand-over.

#![allow(dead_code, clippy::expect_used, clippy::unwrap_used)]

use afd::{ActorKind, CommandContext, CommandInterface};
use loam_mail::store::OutboundState;
use serde_json::{Value, json};

use super::imap::{USER, World};
use super::smtp::SmtpFault;
use super::synced::{Fixture, mail};

/// The command under test.
pub const SETTLE: &str = "mail-outbound-settle";

/// The suggestion every caller but the person gets.
pub const ONLY_THE_PERSON: &str = "Only the person settles a send of unknown outcome.";

/// The suggestion for an attempt that is not of unknown outcome.
pub const SEE_STATUS: &str = "Run mail-status to see the sends of unknown outcome.";

/// A mailbox with two messages a reply set answers and one a list sent,
/// whose only way out is a mail to its address; and a message the person
/// sent Ada, so a draft to her needs no address typed.
pub fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Sent Messages", &["\\Sent"]);
    world.add(
        "Sent Messages",
        mail(USER, "sent0", "To: ada@example.com\r\n"),
        &["\\Seen"],
    );
    world.add(
        "INBOX",
        mail(
            "Ada <ada@example.com>",
            "ada0",
            "To: person@example.com\r\n",
        ),
        &[],
    );
    world.add(
        "INBOX",
        mail(
            "Bea <bea@example.org>",
            "bea0",
            "To: person@example.com\r\n",
        ),
        &[],
    );
    world.add(
        "INBOX",
        mail(
            "Digest <digest@lists.example.com>",
            "digest0",
            "List-Unsubscribe: <mailto:leave@lists.example.com>\r\n",
        ),
        &[],
    );
}

/// The id of the one message `word` finds.
pub fn find_message(fixture: &Fixture, word: &str) -> i64 {
    let found = fixture.person("mail-search", json!({ "query": word }));
    found["data"]["hits"][0]["message"].as_i64().unwrap()
}

/// `name` run by the person at the terminal, who approves it.
pub fn approved(fixture: &Fixture, name: &str, input: Value) -> Value {
    let held = fixture.person(name, input.clone());
    assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
    let token = held["error"]["details"]["approvalToken"]
        .as_str()
        .unwrap()
        .to_string();
    let context = CommandContext::new()
        .with_interface(CommandInterface::Cli)
        .with_actor(ActorKind::Human)
        .with_approval(token);
    fixture.execute(name, input, context)
}

/// `name` approved with the SMTP server dropping after the hand-over: the
/// failure, which must be `SEND_OUTCOME_UNKNOWN`.
pub fn dropped(fixture: &Fixture, name: &str, input: Value) -> Value {
    fixture.smtp.world().fault = Some(SmtpFault::DropAfterHandover);
    let unknown = approved(fixture, name, input);
    fixture.smtp.world().fault = None;
    assert_eq!(
        unknown["error"]["code"], "SEND_OUTCOME_UNKNOWN",
        "{unknown}"
    );
    unknown
}

/// A draft of unknown outcome.
pub struct UnknownDraft {
    /// The draft's id.
    pub draft: i64,
    /// The revision the person approved the send at.
    pub approved: i64,
    /// Its revision now.
    pub revision: i64,
    /// The attempt's id.
    pub outbound: i64,
}

/// A draft the person sends whose outcome is unknown.
pub fn unknown_draft(fixture: &Fixture) -> UnknownDraft {
    let made = fixture.person(
        "mail-draft-create",
        json!({ "to": ["ada@example.com"], "subject": "Hi", "body": "Words." }),
    );
    assert_eq!(made["success"], true, "{made}");
    let draft = made["data"]["draft"].as_i64().unwrap();
    let approved = made["data"]["revision"].as_i64().unwrap();
    let unknown = dropped(
        fixture,
        "mail-draft-send",
        json!({ "draft": draft, "revision": approved }),
    );
    let details = &unknown["error"]["details"];
    UnknownDraft {
        draft,
        approved,
        revision: details["revision"].as_i64().unwrap(),
        outbound: details["outbound"].as_i64().unwrap(),
    }
}

/// A reply set's reply of unknown outcome.
pub struct UnknownReply {
    /// The set's id.
    pub replyset: i64,
    /// The reply's id.
    pub reply: i64,
    /// The set's revision now.
    pub revision: i64,
    /// The attempt's id.
    pub outbound: i64,
}

/// A set of two replies, both written; its send's first reply is of
/// unknown outcome, and the second is not sent.
pub fn unknown_reply(fixture: &Fixture) -> UnknownReply {
    let (replyset, revision) = written_set(fixture);
    let unknown = dropped(
        fixture,
        "mail-replyset-send",
        json!({ "replyset": replyset, "revision": revision }),
    );
    unknown_reply_of(replyset, &unknown)
}

/// A set of two replies, both written; its send's first reply went and the
/// second, the last outstanding, is of unknown outcome.
pub fn unknown_last_reply(fixture: &Fixture) -> UnknownReply {
    let (replyset, revision) = written_set(fixture);
    fixture.smtp.world().faults =
        std::collections::VecDeque::from([None, Some(SmtpFault::DropAfterHandover)]);
    let unknown = approved(
        fixture,
        "mail-replyset-send",
        json!({ "replyset": replyset, "revision": revision }),
    );
    fixture.smtp.world().faults.clear();
    assert_eq!(
        unknown["error"]["code"], "SEND_OUTCOME_UNKNOWN",
        "{unknown}"
    );
    assert_eq!(unknown["error"]["details"]["sent"], 1, "{unknown}");
    unknown_reply_of(replyset, &unknown)
}

/// The lost reply's refusal, which names its attempt in its details and in
/// its suggestion.
fn unknown_reply_of(replyset: i64, unknown: &Value) -> UnknownReply {
    let details = &unknown["error"]["details"];
    let outbound = details["outbound"].as_i64().unwrap();
    names_its_attempt(unknown, outbound);
    UnknownReply {
        replyset,
        reply: details["reply"].as_i64().unwrap(),
        revision: details["revision"].as_i64().unwrap(),
        outbound,
    }
}

/// Asserts that `refused` is a `SEND_OUTCOME_UNKNOWN` naming attempt
/// `outbound` in its details and in its suggestion's settle call.
pub fn names_its_attempt(refused: &Value, outbound: i64) {
    assert_eq!(
        refused["error"]["code"], "SEND_OUTCOME_UNKNOWN",
        "{refused}"
    );
    assert_eq!(
        refused["error"]["details"]["outbound"], outbound,
        "{refused}"
    );
    let suggestion = refused["error"]["suggestion"].as_str().unwrap();
    assert!(
        suggestion.contains(&format!(
            "mail-outbound-settle {{\"outbound\": {outbound}, \"went\": true or false}}"
        )),
        "{refused}"
    );
}

/// A set of two replies to Ada and Bea, both written: its id and revision.
fn written_set(fixture: &Fixture) -> (i64, i64) {
    let messages = vec![find_message(fixture, "ada0"), find_message(fixture, "bea0")];
    let created = fixture.person("mail-replyset-create", json!({ "messages": messages }));
    assert_eq!(created["success"], true, "{created}");
    let replyset = created["data"]["replyset"]["id"].as_i64().unwrap();
    let mut revision = 0;
    for text in ["One.", "Two."] {
        let unit = fixture.person("mail-replyset-next", json!({ "replyset": replyset }));
        let submitted = fixture.person(
            "mail-replyset-submit",
            json!({
                "replyset": replyset,
                "reply": unit["data"]["reply"],
                "unit": unit["data"]["unit"],
                "claim": unit["data"]["claim"],
                "text": text,
            }),
        );
        assert_eq!(submitted["success"], true, "{submitted}");
        revision = submitted["data"]["revision"].as_i64().unwrap();
    }
    (replyset, revision)
}

/// An unsubscribe of unknown outcome: the message and the attempt's id.
pub fn unknown_unsubscribe(fixture: &Fixture) -> (i64, i64) {
    let message = find_message(fixture, "digest0");
    let shown = fixture.person("mail-unsubscribe-show", json!({ "message": message }));
    let digest = shown["data"]["unsubscribe"]["digest"].clone();
    let unknown = dropped(
        fixture,
        "mail-unsubscribe",
        json!({ "message": message, "digest": digest }),
    );
    (
        message,
        unknown["error"]["details"]["outbound"].as_i64().unwrap(),
    )
}

/// The state of the attempt `outbound` in the store.
pub fn attempt(fixture: &Fixture, outbound: i64) -> OutboundState {
    fixture
        .engine
        .with_store(|store| store.outbound(outbound))
        .unwrap()
        .unwrap()
        .state
}

/// How many sends `mail-status` lists as of unknown outcome.
pub fn unknown_sends(fixture: &Fixture) -> u64 {
    let status = fixture.person("mail-status", json!({}));
    status["data"]["outbound"]["unknown"].as_u64().unwrap()
}

/// Over the server's HTTP routes, as Loam and the command line reach it.
pub mod http {
    use axum::body::Body;
    use http_body_util::BodyExt;
    use loam_mail::cli::{Local, Runner};
    use serde_json::{Value, json};
    use tower::ServiceExt;

    /// The port the router is told it serves on.
    pub const PORT: u16 = 4338;
    /// The command line's token on `/cli`.
    pub const CLI_TOKEN: &str = "lmail_cli_f7h_test";
    const GOOD_HOST: &str = "127.0.0.1:4338";
    const PROTOCOL: &str = "2026-07-28";
    const MODERN_META: &str = r#"{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}"#;

    /// A token with `role`, made by the person at the terminal; its secret.
    pub async fn make_token(registry: &afd::CommandRegistry, name: &str, role: &str) -> String {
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

    /// A JSON-RPC request to `/mcp` with `secret`; the response's body.
    pub async fn mcp(app: &axum::Router, secret: &str, method: &str, params: Value) -> Value {
        let mut params = params;
        params["_meta"] = serde_json::from_str(MODERN_META).unwrap();
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let mut request = axum::http::Request::post("/mcp")
            .header("host", GOOD_HOST)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("authorization", format!("Bearer {secret}"))
            .header("mcp-protocol-version", PROTOCOL)
            .header("mcp-method", method);
        if let Some(name) = params["name"].as_str() {
            request = request.header("mcp-name", name);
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

    /// `name` called over `/mcp` with `secret`: the command's result.
    pub async fn call(app: &axum::Router, secret: &str, name: &str, arguments: Value) -> Value {
        let response = mcp(
            app,
            secret,
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        )
        .await;
        response["result"]["structuredContent"].clone()
    }

    /// `name` sent to `/cli` by the command line, with or without a
    /// terminal on its standard input.
    pub async fn cli(app: &axum::Router, name: &str, input: Value, terminal: bool) -> Value {
        let request = axum::http::Request::post("/cli")
            .header("host", GOOD_HOST)
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {CLI_TOKEN}"))
            .body(Body::from(
                json!({ "command": name, "input": input, "terminal": terminal }).to_string(),
            ))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }
}
