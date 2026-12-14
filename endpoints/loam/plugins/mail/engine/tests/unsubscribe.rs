//! Unsubscribing at the terminal and its preview (step D3, third part; the
//! specification's 9.5, 11, 13, M18 and M29), on scripted HTTPS and SMTP
//! doubles.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;
use std::time::Duration;

use afd::{ActorKind, ApprovalPolicy, CommandContext, CommandInterface, canonical_json};
use async_trait::async_trait;
use loam_mail::cli::{Caller, EXIT_FAILED, EXIT_OK, run};
use loam_mail::engine::Engine;
use loam_mail::home::Home;
use loam_mail::provider::http::HttpsPoster;
use loam_mail::provider::imap::{Credentials, Endpoint, ICLOUD_NAMES, ImapConnector};
use loam_mail::provider::smtp::{SmtpEndpoint, SmtpSender};
use loam_mail::provider::{Connector, Provider, ProviderError};
use loam_mail::secrets::InMemory;
use loam_mail::store::{AccountRow, OutboundState};
use loam_mail::sync::{Options, sync_account};
use serde_json::{Value, json};
use support::http::{HttpBehavior, HttpServer};
use support::imap::{PASSWORD, Server, USER, World};
use support::smtp::{SmtpFault, SmtpServer};
use support::synced::{Fixture, assert_labelled, mail};

const CONTENT_WORDS: &[&str] = &[
    "lists.example.com",
    "unsub-secret-token",
    "leave@lists.example.com",
    "news.lists.example.com",
    "SecretServerReplyBody",
    "Newsletter Sender",
    "About oneclick",
    "About mailtoonly",
];

fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Sent Messages", &["\\Sent"]);

    // 1. One-click HTTPS POST + mailto (prefers one-click HTTPS POST).
    world.add(
        "INBOX",
        mail(
            "Newsletter Sender <news@lists.example.com>",
            "oneclick",
            concat!(
                "List-Id: <news.lists.example.com>\r\n",
                "List-Unsubscribe: <mailto:leave@lists.example.com>, <https://lists.example.com/u/41?k=unsub-secret-token>\r\n",
                "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
            ),
        ),
        &[],
    );

    // 2. HTTPS link WITHOUT List-Unsubscribe-Post, plus mailto -> falls back to mailto.
    world.add(
        "INBOX",
        mail(
            "Digest <digest@lists.example.com>",
            "mailtoonly",
            concat!(
                "List-Id: <digest.lists.example.com>\r\n",
                "List-Unsubscribe: <https://lists.example.com/browser-only>, <mailto:leave@lists.example.com?subject=Leave%20Digest&body=Remove+me>\r\n",
            ),
        ),
        &[],
    );

    // 3. Browser-only HTTPS link (no List-Unsubscribe-Post, no mailto) -> refused.
    world.add(
        "INBOX",
        mail(
            "Shop <shop@lists.example.com>",
            "browseronly",
            "List-Unsubscribe: <https://lists.example.com/browser-only>\r\n",
        ),
        &[],
    );

    // 4. Plain HTTP link even with List-Unsubscribe-Post -> refused.
    world.add(
        "INBOX",
        mail(
            "Insecure <plain@lists.example.com>",
            "httponly",
            concat!(
                "List-Unsubscribe: <http://lists.example.com/u/plain>\r\n",
                "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
            ),
        ),
        &[],
    );

    // 5. No List-Unsubscribe header at all -> refused.
    world.add(
        "INBOX",
        mail("Plain Person <friend@example.org>", "noheader", ""),
        &[],
    );

    // 6. Poisoned mailto with bcc query parameter -> refused.
    world.add(
        "INBOX",
        mail(
            "Poison <poison@lists.example.com>",
            "poisoned",
            "List-Unsubscribe: <mailto:leave@lists.example.com?bcc=victim@example.org>\r\n",
        ),
        &[],
    );

    // 7. Loopback SSRF target -> refused.
    world.add(
        "INBOX",
        mail(
            "Ssrf <ssrf@lists.example.com>",
            "ssrf",
            concat!(
                "List-Unsubscribe: <https://127.0.0.1:8443/internal>\r\n",
                "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
            ),
        ),
        &[],
    );

    // 8. Overlong target (> 2048 chars) -> refused.
    let long_path = "x".repeat(2050);
    world.add(
        "INBOX",
        mail(
            "Long <long@lists.example.com>",
            "overlong",
            &format!(
                "List-Unsubscribe: <https://lists.example.com/{long_path}>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n"
            ),
        ),
        &[],
    );

    // 9. Malformed mailto with authority -> refused.
    world.add(
        "INBOX",
        mail(
            "Auth <auth@lists.example.com>",
            "authoritymailto",
            "List-Unsubscribe: <mailto://evil.example.com/leave@lists.example.com>\r\n",
        ),
        &[],
    );

    // 10. Unencoded RFC 3986 illegal character in HTTPS query -> refused before connecting.
    world.add(
        "INBOX",
        mail(
            "Brace <brace@lists.example.com>",
            "badquery",
            concat!(
                "List-Unsubscribe: <https://lists.example.com/u?x={bad}>\r\n",
                "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
            ),
        ),
        &[],
    );
}

fn find_message(fixture: &Fixture, word: &str) -> i64 {
    let found = fixture.person("mail-search", json!({ "query": word }));
    found["data"]["hits"][0]["message"].as_i64().unwrap()
}

fn approved_unsubscribe(fixture: &Fixture, input: Value) -> Value {
    let held = fixture.person("mail-unsubscribe", input.clone());
    assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
    assert_labelled(&held, CONTENT_WORDS);
    let token = held["error"]["details"]["approvalToken"]
        .as_str()
        .unwrap()
        .to_string();
    let context = CommandContext::new()
        .with_interface(CommandInterface::Cli)
        .with_actor(ActorKind::Human)
        .with_approval(token);
    fixture.execute("mail-unsubscribe", input, context)
}

#[test]
fn one_click_https_preview_approval_and_post_at_terminal() {
    let fixture = Fixture::new(world);
    let msg = find_message(&fixture, "oneclick");

    // 1. Preview contacts nothing and returns labelled content + 43-char digest.
    let shown = fixture.person("mail-unsubscribe-show", json!({ "message": msg }));
    assert_eq!(shown["success"], true, "{shown}");
    assert_labelled(&shown, CONTENT_WORDS);
    assert!(fixture.http.received().is_empty());
    assert!(fixture.smtp.received().is_empty());

    let unsub = &shown["data"]["unsubscribe"];
    assert_eq!(unsub["message"], msg);
    assert_eq!(unsub["account"]["id"], fixture.account.id.0);
    assert_eq!(unsub["method"], "one-click");
    assert_eq!(unsub["content"]["trust"], "content");
    assert_eq!(
        unsub["content"]["target"],
        "https://lists.example.com/u/41?k=unsub-secret-token"
    );
    assert_eq!(unsub["content"]["listId"], "news.lists.example.com");
    let digest = unsub["digest"].as_str().unwrap().to_string();
    assert_eq!(digest.len(), 43);

    // Determinism: two reads of an unchanged target match in canonical JSON.
    let shown2 = fixture.person(
        "mail-unsubscribe-show",
        json!({ "message": msg, "digest": digest }),
    );
    assert_eq!(
        canonical_json(&shown["data"]).unwrap(),
        canonical_json(&shown2["data"]).unwrap()
    );

    // 2. Saying "no" at the terminal prints exact labelled target and contacts nothing.
    let arg = json!({ "message": msg }).to_string();
    let (status, _out, err, _) = fixture.terminal(&["mail-unsubscribe", &arg], false);
    assert_eq!(status, EXIT_FAILED);
    assert!(
        err.contains("https://lists.example.com/u/41?k=unsub-secret-token"),
        "{err}"
    );
    assert!(err.contains("one-click HTTPS POST"), "{err}");
    assert!(err.contains("news.lists.example.com"), "{err}");
    assert!(fixture.http.received().is_empty());
    assert!(fixture.smtp.received().is_empty());

    // 3. Saying "yes" at the terminal fills in digest, sends exact RFC 8058 POST.
    let (status, out, err, _) = fixture.terminal(&["mail-unsubscribe", &arg], true);
    assert_eq!(status, EXIT_OK, "out={out}\nerr={err}");
    let parsed: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(parsed["success"], true, "{parsed}");
    assert_labelled(&parsed, CONTENT_WORDS);
    assert_eq!(parsed["data"]["method"], "one-click");
    assert_eq!(parsed["data"]["state"], "sent");
    assert_eq!(parsed["data"]["status"], 200);
    let outbound_id = parsed["data"]["outbound"].as_i64().unwrap();

    // Verify exact HTTP wire request.
    let requests = fixture.http.received();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].target, "/u/41?k=unsub-secret-token");
    assert_eq!(requests[0].host.as_deref(), Some("lists.example.com"));
    assert_eq!(
        requests[0].content_type.as_deref(),
        Some("application/x-www-form-urlencoded")
    );
    assert_eq!(requests[0].body, b"List-Unsubscribe=One-Click");
    assert!(fixture.smtp.received().is_empty());

    // Verify outbound record stored cleanly.
    let row = fixture
        .engine
        .with_store(|s| s.outbound(outbound_id))
        .unwrap()
        .unwrap();
    assert_eq!(row.kind, "unsubscribe");
    assert_eq!(row.state, OutboundState::Sent);
}

#[test]
fn mailto_fallback_previews_and_sends_over_smtp_with_sent_copy() {
    let fixture = Fixture::new(world);
    let msg = find_message(&fixture, "mailtoonly");

    let shown = fixture.person("mail-unsubscribe-show", json!({ "message": msg }));
    assert_eq!(shown["success"], true, "{shown}");
    assert_labelled(&shown, CONTENT_WORDS);
    let unsub = &shown["data"]["unsubscribe"];
    assert_eq!(unsub["method"], "mail");
    assert_eq!(unsub["content"]["mailto"]["to"], "leave@lists.example.com");
    assert_eq!(unsub["content"]["mailto"]["subject"], "Leave Digest");
    assert_eq!(unsub["content"]["mailto"]["body"], "Remove+me");

    let arg = json!({ "message": msg }).to_string();
    let (status, out, err, _) = fixture.terminal(&["mail-unsubscribe", &arg], true);
    assert_eq!(status, EXIT_OK, "out={out}\nerr={err}");
    assert!(err.contains("leave@lists.example.com"), "{err}");
    assert!(err.contains("Leave Digest"), "{err}");
    assert!(err.contains("Remove+me"), "{err}");

    let parsed: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(parsed["success"], true, "{parsed}");
    assert_labelled(&parsed, CONTENT_WORDS);
    assert_eq!(parsed["data"]["method"], "mail");
    assert_eq!(parsed["data"]["state"], "sent");
    assert_eq!(parsed["data"]["sentCopy"], true);

    // Zero HTTP requests; one SMTP message to leave@lists.example.com.
    assert!(fixture.http.received().is_empty());
    let sent = fixture.smtp.received();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].from, USER);
    assert_eq!(sent[0].to, vec!["leave@lists.example.com".to_string()]);
    let wire = mail_parser::MessageParser::new()
        .parse(&sent[0].data)
        .unwrap();
    assert_eq!(wire.subject(), Some("Leave Digest"));
    assert!(wire.body_text(0).unwrap().contains("Remove+me"));

    // Sent Messages mailbox got the copy with `\Seen`.
    let sent_box = fixture.server.world().find("Sent Messages").clone();
    assert_eq!(sent_box.messages.len(), 1);
    let appended = sent_box.messages.values().next().unwrap();
    assert!(appended.flags.contains(&"\\Seen".to_string()));
}

#[test]
fn refuses_messages_with_no_usable_unsubscribe_header() {
    let fixture = Fixture::new(world);

    for word in [
        "browseronly",
        "httponly",
        "noheader",
        "poisoned",
        "ssrf",
        "overlong",
        "authoritymailto",
        "badquery",
    ] {
        let msg = find_message(&fixture, word);
        let shown = fixture.person("mail-unsubscribe-show", json!({ "message": msg }));
        assert_eq!(
            shown["error"]["code"], "UNSUBSCRIBE_NOT_AVAILABLE",
            "word={word} shown={shown}"
        );
        assert_labelled(&shown, CONTENT_WORDS);

        // Terminal refuses BEFORE asking for confirmation.
        let arg = json!({ "message": msg }).to_string();
        let (status, out, _err, asked) = fixture.terminal(&["mail-unsubscribe", &arg], true);
        assert_eq!(status, EXIT_FAILED, "word={word}");
        assert!(
            asked.is_empty(),
            "word={word} must not prompt when unusable"
        );
        let parsed: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(parsed["error"]["code"], "UNSUBSCRIBE_NOT_AVAILABLE");

        // Direct registry call also refuses BEFORE issuing an approval hold.
        let direct = fixture.person(
            "mail-unsubscribe",
            json!({
                "message": msg,
                "digest": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            }),
        );
        assert_eq!(
            direct["error"]["code"], "UNSUBSCRIBE_NOT_AVAILABLE",
            "word={word} direct={direct}"
        );
    }

    assert!(fixture.http.received().is_empty());
    assert!(fixture.smtp.received().is_empty());
}

#[test]
fn enforces_m18_m29_person_only_and_digest_binding() {
    let fixture = Fixture::new(world);
    let msg = find_message(&fixture, "oneclick");
    let shown = fixture.person("mail-unsubscribe-show", json!({ "message": msg }));
    let digest = shown["data"]["unsubscribe"]["digest"]
        .as_str()
        .unwrap()
        .to_string();

    // Registry metadata check (M18 amended, F2b & M29).
    let def = fixture
        .registry
        .list()
        .into_iter()
        .find(|c| c.name == "mail-unsubscribe")
        .expect("mail-unsubscribe registered");
    assert!(def.is_mutation());
    assert_eq!(def.destructive, Some(true));
    assert!(matches!(def.approval, Some(ApprovalPolicy::Required)));
    assert!(def.expose.cli);
    assert!(def.expose.mcp && !def.expose.agent && !def.expose.palette);

    // Agent over MCP is held (M18 amended, F2b): non-approver gets no token;
    // preview stays open.
    let agent_show = fixture.agent("tok_a", "mail-unsubscribe-show", json!({ "message": msg }));
    assert_eq!(agent_show["success"], true, "{agent_show}");
    let agent_call = fixture.agent(
        "tok_a",
        "mail-unsubscribe",
        json!({ "message": msg, "digest": digest }),
    );
    assert_eq!(
        agent_call["error"]["code"], "APPROVAL_REQUIRED",
        "{agent_call}"
    );
    assert_eq!(agent_call["error"]["retryable"], false, "{agent_call}");
    assert!(
        agent_call["error"]["details"]
            .get("approvalToken")
            .is_none(),
        "non-approver must never receive an approval token: {agent_call}"
    );

    // Script at CLI gets PERSON_REQUIRED.
    let arg = json!({ "message": msg, "digest": digest }).to_string();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let status = run(
        &["mail-unsubscribe".to_string(), arg],
        &fixture.registry,
        Caller::Script,
        &InMemory::default(),
        &mut out,
        &mut err,
    )
    .unwrap();
    assert_eq!(status, EXIT_FAILED);
    let script_out = String::from_utf8(out).unwrap();
    assert!(script_out.contains("PERSON_REQUIRED"), "{script_out}");

    // Missing digest fails schema validation before hold.
    let missing = fixture.person("mail-unsubscribe", json!({ "message": msg }));
    assert_eq!(missing["error"]["code"], "VALIDATION_ERROR", "{missing}");

    // Wrong digest fails PREVIEW_CHANGED on show, direct call (before hold), and terminal.
    let bad = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    let bad_show = fixture.person(
        "mail-unsubscribe-show",
        json!({ "message": msg, "digest": bad }),
    );
    assert_eq!(bad_show["error"]["code"], "PREVIEW_CHANGED", "{bad_show}");

    let bad_direct = fixture.person("mail-unsubscribe", json!({ "message": msg, "digest": bad }));
    assert_eq!(
        bad_direct["error"]["code"], "PREVIEW_CHANGED",
        "{bad_direct}"
    );

    let bad_arg = json!({ "message": msg, "digest": bad }).to_string();
    let (status, out, _err, asked) = fixture.terminal(&["mail-unsubscribe", &bad_arg], true);
    assert_eq!(status, EXIT_FAILED);
    assert!(asked.is_empty());
    let parsed: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(parsed["error"]["code"], "PREVIEW_CHANGED");

    assert!(fixture.http.received().is_empty());
    assert!(fixture.smtp.received().is_empty());
}

#[test]
fn handles_https_double_faults_redirects_and_unknown_outcomes() {
    let fixture = Fixture::new(world);
    let msg = find_message(&fixture, "oneclick");
    let shown = fixture.person("mail-unsubscribe-show", json!({ "message": msg }));
    let digest = shown["data"]["unsubscribe"]["digest"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. 302 redirect is refused and never followed (only 1 request recorded).
    fixture.http.world().behavior = HttpBehavior::Redirect {
        status: 302,
        location: "https://other.example.com/evil".to_string(),
    };
    let redirected = approved_unsubscribe(&fixture, json!({ "message": msg, "digest": digest }));
    assert_eq!(
        redirected["error"]["code"], "PROVIDER_REFUSED",
        "{redirected}"
    );
    assert_eq!(redirected["error"]["retryable"], false);
    assert_labelled(&redirected, CONTENT_WORDS);
    assert_eq!(fixture.http.received().len(), 1);

    // 2. 429 rate limit -> retryable PROVIDER_LIMIT, response body never echoed.
    fixture.http.world().behavior = HttpBehavior::Status {
        status: 429,
        body: "SecretServerReplyBody retry later".to_string(),
    };
    let limited = approved_unsubscribe(&fixture, json!({ "message": msg, "digest": digest }));
    assert_eq!(limited["error"]["code"], "PROVIDER_LIMIT", "{limited}");
    assert_eq!(limited["error"]["retryable"], true);
    assert_labelled(&limited, CONTENT_WORDS);

    // 3. 403 -> non-retryable PROVIDER_REFUSED.
    fixture.http.world().behavior = HttpBehavior::Status {
        status: 403,
        body: "SecretServerReplyBody forbidden".to_string(),
    };
    let refused = approved_unsubscribe(&fixture, json!({ "message": msg, "digest": digest }));
    assert_eq!(refused["error"]["code"], "PROVIDER_REFUSED", "{refused}");
    assert_eq!(refused["error"]["retryable"], false);
    assert_labelled(&refused, CONTENT_WORDS);

    // 4. 503 -> retryable PROVIDER_UNAVAILABLE.
    fixture.http.world().behavior = HttpBehavior::Status {
        status: 503,
        body: "SecretServerReplyBody down".to_string(),
    };
    let server_err = approved_unsubscribe(&fixture, json!({ "message": msg, "digest": digest }));
    assert_eq!(
        server_err["error"]["code"], "PROVIDER_UNAVAILABLE",
        "{server_err}"
    );
    assert_eq!(server_err["error"]["retryable"], true);
    assert_labelled(&server_err, CONTENT_WORDS);

    // 5. Connection dropped after request written -> SEND_OUTCOME_UNKNOWN, shown in mail-status.
    fixture.http.world().behavior = HttpBehavior::DropAfterRequest;
    let dropped = approved_unsubscribe(&fixture, json!({ "message": msg, "digest": digest }));
    assert_eq!(
        dropped["error"]["code"], "SEND_OUTCOME_UNKNOWN",
        "{dropped}"
    );
    assert_eq!(dropped["error"]["retryable"], false);
    assert_labelled(&dropped, CONTENT_WORDS);

    let status = fixture.person("mail-status", json!({}));
    assert_eq!(status["data"]["outbound"]["unknown"], 1, "{status}");
    assert_eq!(
        status["data"]["outbound"]["unknownSends"][0]["kind"],
        "unsubscribe"
    );
}

#[test]
fn handles_https_timeout_after_request_as_unknown() {
    let directory = tempfile::tempdir().unwrap();
    let server = Server::start(true, true);
    let smtp = SmtpServer::start();
    let http = HttpServer::start();
    http.world().behavior = HttpBehavior::StallAfterRequest;
    world(&mut server.world());

    let connector = ImapConnector::new(
        Endpoint {
            host: "127.0.0.1".to_string(),
            port: server.address.port(),
            tls: false,
        },
        ICLOUD_NAMES,
        |_| {
            Ok(Credentials {
                user: USER.to_string(),
                password: PASSWORD.to_string(),
            })
        },
    );
    let sender = SmtpSender::new(
        SmtpEndpoint::plain("127.0.0.1", smtp.address.port()),
        |_| {
            Ok(Credentials {
                user: USER.to_string(),
                password: PASSWORD.to_string(),
            })
        },
    );
    let poster =
        HttpsPoster::for_test_endpoint(http.address).with_timeout(Duration::from_millis(150));
    let engine = Arc::new(
        Engine::new(Some(Home::at(directory.path().join("data"))))
            .with_connector(Arc::new(connector))
            .with_sender(Arc::new(sender))
            .with_unsubscribe_poster(Arc::new(poster))
            .with_sync_options(Options {
                backoff: Duration::ZERO,
                ..Options::default()
            }),
    );
    let account: AccountRow = engine
        .with_store(|store| {
            store.add_account("icloud", USER, 0)?;
            Ok(store.accounts()?.remove(0))
        })
        .unwrap();
    let registry = loam_mail::registry(&engine).unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(sync_account(
        &engine,
        engine.connector().unwrap().as_ref(),
        &account,
        engine.sync_options(),
        &afd::SystemClock,
        &|_| {},
    ))
    .unwrap();

    let ctx = || {
        CommandContext::new()
            .with_interface(CommandInterface::Cli)
            .with_actor(ActorKind::Human)
    };
    let found = serde_json::to_value(rt.block_on(registry.execute(
        "mail-search",
        json!({ "query": "oneclick" }),
        Some(ctx()),
    )))
    .unwrap();
    let msg = found["data"]["hits"][0]["message"].as_i64().unwrap();
    let shown = serde_json::to_value(rt.block_on(registry.execute(
        "mail-unsubscribe-show",
        json!({ "message": msg }),
        Some(ctx()),
    )))
    .unwrap();
    let digest = shown["data"]["unsubscribe"]["digest"]
        .as_str()
        .unwrap()
        .to_string();

    let input = json!({ "message": msg, "digest": digest });
    let held = serde_json::to_value(rt.block_on(registry.execute(
        "mail-unsubscribe",
        input.clone(),
        Some(ctx()),
    )))
    .unwrap();
    let token = held["error"]["details"]["approvalToken"]
        .as_str()
        .unwrap()
        .to_string();
    let res = serde_json::to_value(rt.block_on(registry.execute(
        "mail-unsubscribe",
        input,
        Some(ctx().with_approval(token)),
    )))
    .unwrap();
    assert_eq!(res["error"]["code"], "SEND_OUTCOME_UNKNOWN", "{res}");
    assert_eq!(http.received().len(), 1);
}

#[test]
fn handles_mailto_smtp_refusal_and_drop_after_handover() {
    let fixture = Fixture::new(world);
    let msg = find_message(&fixture, "mailtoonly");
    let shown = fixture.person("mail-unsubscribe-show", json!({ "message": msg }));
    let digest = shown["data"]["unsubscribe"]["digest"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. Explicit 550 refusal -> PROVIDER_REFUSED, not retryable, unsubscribe-specific suggestion.
    fixture.smtp.world().fault = Some(SmtpFault::RefuseAfterData(550));
    let refused = approved_unsubscribe(&fixture, json!({ "message": msg, "digest": digest }));
    assert_eq!(refused["error"]["code"], "PROVIDER_REFUSED", "{refused}");
    assert_eq!(refused["error"]["retryable"], false);
    assert!(
        !refused["error"]["suggestion"]
            .as_str()
            .unwrap_or_default()
            .contains("draft"),
        "unsubscribe error must not mention draft: {refused}"
    );

    // 2. Drop after handover -> SEND_OUTCOME_UNKNOWN, reported in mail-status.
    fixture.smtp.world().fault = Some(SmtpFault::DropAfterHandover);
    let dropped = approved_unsubscribe(&fixture, json!({ "message": msg, "digest": digest }));
    assert_eq!(
        dropped["error"]["code"], "SEND_OUTCOME_UNKNOWN",
        "{dropped}"
    );
    assert_eq!(dropped["error"]["retryable"], false);

    let status = fixture.person("mail-status", json!({}));
    assert_eq!(status["data"]["outbound"]["unknown"], 1, "{status}");
    assert_eq!(
        status["data"]["outbound"]["unknownSends"][0]["kind"],
        "unsubscribe"
    );
}

#[test]
fn dropping_in_flight_unsubscribe_marks_outbound_unknown_and_aborts_connection() {
    let fixture = Fixture::new(world);
    let msg = find_message(&fixture, "oneclick");
    let shown = fixture.person("mail-unsubscribe-show", json!({ "message": msg }));
    let digest = shown["data"]["unsubscribe"]["digest"]
        .as_str()
        .unwrap()
        .to_string();

    fixture.http.world().behavior = HttpBehavior::StallAfterRequest;
    let input = json!({ "message": msg, "digest": digest });
    let held = fixture.person("mail-unsubscribe", input.clone());
    assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
    let token = held["error"]["details"]["approvalToken"]
        .as_str()
        .unwrap()
        .to_string();

    // Cancel the in-flight future well before HttpsPoster's 30s timeout so
    // `InFlightUnsubscribe::drop` and `AbortOnDrop` both execute.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let ctx = CommandContext::new()
        .with_interface(CommandInterface::Cli)
        .with_actor(ActorKind::Human)
        .with_approval(token);
    let timed_out = rt.block_on(async {
        tokio::time::timeout(
            Duration::from_millis(150),
            fixture
                .registry
                .execute("mail-unsubscribe", input, Some(ctx)),
        )
        .await
    });
    assert!(timed_out.is_err(), "expected outer cancellation timeout");

    // InFlightUnsubscribe::drop must have marked the outbound row `unknown`
    // (never stranded in `sending`).
    let status = fixture.person("mail-status", json!({}));
    assert_eq!(status["data"]["outbound"]["sending"], 0, "{status}");
    assert_eq!(status["data"]["outbound"]["unknown"], 1, "{status}");
    assert_eq!(
        status["data"]["outbound"]["unknownSends"][0]["kind"],
        "unsubscribe"
    );
}

#[test]
fn two_account_unsubscribe_selects_account_matches_digest_and_allows_omitted_account_for_single() {
    const PERSONAL: &str = "personal@example.com";
    const WORK: &str = "work@example.com";

    struct TwoImap {
        personal: ImapConnector,
        work: ImapConnector,
    }

    #[async_trait]
    impl Connector for TwoImap {
        async fn connect(&self, account: &AccountRow) -> Result<Box<dyn Provider>, ProviderError> {
            if account.address == WORK {
                self.work.connect(account).await
            } else {
                self.personal.connect(account).await
            }
        }
    }

    let make_imap = |server: &Server| {
        ImapConnector::new(
            Endpoint {
                host: "127.0.0.1".to_string(),
                port: server.address.port(),
                tls: false,
            },
            ICLOUD_NAMES,
            |_| {
                Ok(Credentials {
                    user: USER.to_string(),
                    password: PASSWORD.to_string(),
                })
            },
        )
    };

    let shared_one_click = mail(
        "Newsletter Sender <news@lists.example.com>",
        "sharedoneclick",
        concat!(
            "List-Id: <news.lists.example.com>\r\n",
            "List-Unsubscribe: <https://lists.example.com/u/shared-4107>\r\n",
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
        ),
    );
    let shared_mailto = mail(
        "Digest <digest@lists.example.com>",
        "sharedmailto",
        concat!(
            "List-Id: <digest.lists.example.com>\r\n",
            "List-Unsubscribe: <mailto:leave@lists.example.com?subject=Leave%20Shared>\r\n",
        ),
    );
    let personal_only = mail(
        "Solo <solo@lists.example.com>",
        "personalonly",
        concat!(
            "List-Id: <solo.lists.example.com>\r\n",
            "List-Unsubscribe: <https://lists.example.com/u/solo-4107>\r\n",
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
        ),
    );

    let personal_imap = Server::start(true, true);
    {
        let mut w = personal_imap.world();
        w.mailbox("INBOX", &[]);
        w.mailbox("Sent Messages", &["\\Sent"]);
        w.add("INBOX", shared_one_click.clone(), &[]);
        w.add("INBOX", shared_mailto.clone(), &[]);
        w.add("INBOX", personal_only, &[]);
        for idx in 0..5 {
            w.add(
                "INBOX",
                mail(
                    "Newsletter Sender <news@lists.example.com>",
                    &format!("issue{idx}"),
                    "List-Id: <news.lists.example.com>\r\n",
                ),
                &[],
            );
        }
    }

    let work_imap = Server::start(true, true);
    {
        let mut w = work_imap.world();
        w.mailbox("INBOX", &[]);
        w.mailbox("Sent Messages", &["\\Sent"]);
        w.add("INBOX", shared_one_click, &[]);
        w.add("INBOX", shared_mailto, &[]);
    }

    let http = HttpServer::start();
    let smtp = SmtpServer::start();
    let directory = tempfile::tempdir().unwrap();
    let sender = SmtpSender::new(
        SmtpEndpoint::plain("127.0.0.1", smtp.address.port()),
        |_| {
            Ok(Credentials {
                user: USER.to_string(),
                password: PASSWORD.to_string(),
            })
        },
    );
    let poster = HttpsPoster::for_test_endpoint(http.address);
    let engine = Arc::new(
        Engine::new(Some(Home::at(directory.path().join("data"))))
            .with_connector(Arc::new(TwoImap {
                personal: make_imap(&personal_imap),
                work: make_imap(&work_imap),
            }))
            .with_sender(Arc::new(sender))
            .with_unsubscribe_poster(Arc::new(poster))
            .with_sync_options(Options {
                backoff: Duration::ZERO,
                ..Options::default()
            }),
    );

    let (personal, work) = engine
        .with_store(|store| {
            let p_id = store.add_account("icloud", PERSONAL, 0)?;
            let w_id = store.add_account("icloud", WORK, 0)?;
            let accounts = store.accounts()?;
            let find = |id| accounts.iter().find(|row| row.id == id).unwrap().clone();
            Ok((find(p_id), find(w_id)))
        })
        .unwrap();

    let registry = loam_mail::registry(&engine).unwrap();
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    for account in [&personal, &work] {
        rt.block_on(sync_account(
            &engine,
            engine.connector().unwrap().as_ref(),
            account,
            engine.sync_options(),
            &afd::SystemClock,
            &|_| {},
        ))
        .unwrap();
    }

    let ctx = || {
        CommandContext::new()
            .with_interface(CommandInterface::Cli)
            .with_actor(ActorKind::Human)
    };
    let run_cmd = |name: &str, input: Value, context: CommandContext| -> Value {
        serde_json::to_value(rt.block_on(registry.execute(name, input, Some(context)))).unwrap()
    };
    let approve = |input: Value| -> Value {
        let held = run_cmd("mail-unsubscribe", input.clone(), ctx());
        assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
        let token = held["error"]["details"]["approvalToken"]
            .as_str()
            .unwrap()
            .to_string();
        run_cmd("mail-unsubscribe", input, ctx().with_approval(token))
    };
    let find_msg = |query: &str| -> i64 {
        let found = run_cmd("mail-search", json!({ "query": query }), ctx());
        found["data"]["hits"][0]["message"].as_i64().unwrap()
    };

    let shared_click_id = find_msg("sharedoneclick");
    let shared_mail_id = find_msg("sharedmailto");
    let solo_id = find_msg("personalonly");

    // 1. V5's story read reports the lowest account showing the shared message.
    let stories = run_cmd("mail-story-list", json!({}), ctx());
    let member = stories["data"]["stories"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|story| {
            let story_id = story["story"].as_i64()?;
            let opened = run_cmd("mail-story-open", json!({ "story": story_id }), ctx());
            opened["data"]["messages"]
                .as_array()?
                .iter()
                .find(|row| row["message"] == shared_click_id)
                .cloned()
        })
        .expect("shared one-click message in story");
    assert_eq!(member["account"], personal.id.0);

    // 2. Omitting `account` on a two-account message refuses preview and held call before hold.
    let omitted_show = run_cmd(
        "mail-unsubscribe-show",
        json!({ "message": shared_click_id }),
        ctx(),
    );
    assert_eq!(
        omitted_show["error"]["code"], "INVALID_INPUT",
        "{omitted_show}"
    );
    assert!(
        omitted_show["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("more than one account"),
        "{omitted_show}"
    );

    // 3. Account selection: each account gets its own preview and distinct account-bound digest.
    let shown_personal = run_cmd(
        "mail-unsubscribe-show",
        json!({ "message": shared_click_id, "account": personal.id.0 }),
        ctx(),
    );
    let shown_work = run_cmd(
        "mail-unsubscribe-show",
        json!({ "message": shared_click_id, "account": work.id.0 }),
        ctx(),
    );
    assert_eq!(shown_personal["success"], true, "{shown_personal}");
    assert_eq!(shown_work["success"], true, "{shown_work}");
    assert_eq!(
        shown_personal["data"]["unsubscribe"]["account"]["id"],
        personal.id.0
    );
    assert_eq!(
        shown_work["data"]["unsubscribe"]["account"]["id"],
        work.id.0
    );
    let digest_personal = shown_personal["data"]["unsubscribe"]["digest"]
        .as_str()
        .unwrap()
        .to_string();
    let digest_work = shown_work["data"]["unsubscribe"]["digest"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(digest_personal, digest_work);

    // Omitting `account` on `mail-unsubscribe` with a valid digest still refuses before hold.
    let omitted_call = run_cmd(
        "mail-unsubscribe",
        json!({ "message": shared_click_id, "digest": digest_personal }),
        ctx(),
    );
    assert_eq!(
        omitted_call["error"]["code"], "INVALID_INPUT",
        "{omitted_call}"
    );

    // 4. Digest matching: personal's digest fails against work on both preview and held call,
    // while matching account + digest succeeds on preview (N6's narrowed preview input).
    let matching_preview = run_cmd(
        "mail-unsubscribe-show",
        json!({
            "message": shared_click_id,
            "account": work.id.0,
            "digest": digest_work,
        }),
        ctx(),
    );
    assert_eq!(matching_preview["success"], true, "{matching_preview}");
    assert_eq!(
        matching_preview["data"]["unsubscribe"]["account"]["id"],
        work.id.0
    );
    let wrong_preview = run_cmd(
        "mail-unsubscribe-show",
        json!({
            "message": shared_click_id,
            "account": work.id.0,
            "digest": digest_personal,
        }),
        ctx(),
    );
    assert_eq!(
        wrong_preview["error"]["code"], "PREVIEW_CHANGED",
        "{wrong_preview}"
    );
    let wrong_call = run_cmd(
        "mail-unsubscribe",
        json!({
            "message": shared_click_id,
            "account": work.id.0,
            "digest": digest_personal,
        }),
        ctx(),
    );
    assert_eq!(
        wrong_call["error"]["code"], "PREVIEW_CHANGED",
        "{wrong_call}"
    );
    assert!(
        http.received().is_empty(),
        "previews and refusals contact nothing"
    );

    // 5. Matching account + digest succeeds and records outbound against the chosen account.
    let unsub_work = approve(json!({
        "message": shared_click_id,
        "account": work.id.0,
        "digest": digest_work,
    }));
    assert_eq!(unsub_work["success"], true, "{unsub_work}");
    assert_eq!(unsub_work["data"]["account"], work.id.0);
    assert_eq!(http.received().len(), 1);

    // 6. Mailto on a two-account message sends from the selected account over scripted SMTP.
    let mailto_work = run_cmd(
        "mail-unsubscribe-show",
        json!({ "message": shared_mail_id, "account": work.id.0 }),
        ctx(),
    );
    assert_eq!(mailto_work["success"], true, "{mailto_work}");
    assert_eq!(
        mailto_work["data"]["unsubscribe"]["account"]["address"],
        WORK
    );
    let mailto_digest = mailto_work["data"]["unsubscribe"]["digest"]
        .as_str()
        .unwrap()
        .to_string();
    let mailto_res = approve(json!({
        "message": shared_mail_id,
        "account": work.id.0,
        "digest": mailto_digest,
    }));
    assert_eq!(mailto_res["success"], true, "{mailto_res}");
    assert_eq!(mailto_res["data"]["account"], work.id.0);
    let sent = smtp.received();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].from, WORK);

    // 7. Single-account message still works with omitted `account`, matches explicit `account`,
    // and refuses an account that does not hold the message before contacting anything.
    let non_holder_reply = run_cmd(
        "mail-unsubscribe-show",
        json!({ "message": solo_id, "account": work.id.0 }),
        ctx(),
    );
    assert_eq!(non_holder_reply["error"]["code"], "INVALID_INPUT");
    assert!(
        non_holder_reply["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("does not hold message"),
        "expected non-holder refusal message"
    );
    assert_eq!(http.received().len(), 1);
    let solo_omitted = run_cmd(
        "mail-unsubscribe-show",
        json!({ "message": solo_id }),
        ctx(),
    );
    let solo_explicit = run_cmd(
        "mail-unsubscribe-show",
        json!({ "message": solo_id, "account": personal.id.0 }),
        ctx(),
    );
    assert_eq!(solo_omitted["success"], true, "{solo_omitted}");
    assert_eq!(solo_explicit["success"], true, "{solo_explicit}");
    let solo_digest = solo_omitted["data"]["unsubscribe"]["digest"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        solo_digest,
        solo_explicit["data"]["unsubscribe"]["digest"]
            .as_str()
            .unwrap()
    );
    let solo_matching = run_cmd(
        "mail-unsubscribe-show",
        json!({ "message": solo_id, "digest": solo_digest }),
        ctx(),
    );
    assert_eq!(solo_matching["success"], true, "{solo_matching}");
    let solo_res = approve(json!({ "message": solo_id, "digest": solo_digest }));
    assert_eq!(solo_res["success"], true, "{solo_res}");
    assert_eq!(solo_res["data"]["account"], personal.id.0);
    assert_eq!(http.received().len(), 2);
}
