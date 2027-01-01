//! Sending from a Gmail account through its API (the specification's 9.5;
//! #6081), on the scripted Gmail API: `mail-draft-send`, `mail-replyset-send`
//! and `mail-unsubscribe`'s mail, the sign-in a send needs, what Gmail
//! refuses, and a send whose outcome is not known.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;
use std::time::Duration;

use afd::{ActorKind, CommandContext, CommandInterface, CommandRegistry};
use loam_mail::engine::Engine;
use loam_mail::home::Home;
use loam_mail::provider::gmail::{
    BackoffConfig, GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, GmailConnector, GmailCredential,
    GmailEndpoint,
};
use loam_mail::provider::{ProviderError, RouterConnector, RouterSender};
use loam_mail::sync::Options;
use serde_json::{Value, json};
use support::gmail::{
    ApiFault, CLIENT_ID, CLIENT_SECRET, GmailServer, GmailWorld, REFRESH_TOKEN, SendFault,
    USER_EMAIL,
};

const SEND: &str = "/gmail/v1/users/me/messages/send";

fn raw(from: &str, id: &str, fields: &str) -> Vec<u8> {
    format!(
        "From: {from}\r\nTo: {USER_EMAIL}\r\nSubject: About {id}\r\n\
         Date: Tue, 01 Dec 2026 10:00:00 +0000\r\nMessage-ID: <{id}@example.org>\r\n{fields}\
         Content-Type: text/plain\r\n\r\nWords of {id}.\r\n"
    )
    .into_bytes()
}

/// Mail from Ada and Bea, each in a Gmail thread of its own, and from a list
/// that takes an unsubscribe by mail.
fn world(world: &mut GmailWorld) {
    for (number, from, id, fields) in [
        (1, "Ada <ada@example.com>", "ada0", ""),
        (2, "Bea <bea@example.org>", "bea0", ""),
        (
            3,
            "List <list@example.net>",
            "list0",
            "List-Unsubscribe: <mailto:leave@example.net?subject=Leave>\r\n",
        ),
    ] {
        world.add_message(
            &format!("m{number}"),
            &format!("thread-{id}"),
            &["INBOX", "UNREAD"],
            1_764_000_000_000 + number,
            raw(from, id, fields),
        );
    }
}

struct Fixture {
    _directory: tempfile::TempDir,
    server: GmailServer,
    engine: Arc<Engine>,
    registry: Arc<CommandRegistry>,
}

impl Fixture {
    fn new() -> Self {
        Self::signed_in_with(GMAIL_MODIFY_SCOPE)
    }

    fn signed_in_with(scope: &str) -> Self {
        Self::with(scope, |gmail| gmail)
    }

    fn with(scope: &str, set: impl FnOnce(GmailConnector) -> GmailConnector) -> Self {
        Self::seeded(scope, set, world)
    }

    fn seeded(
        scope: &str,
        set: impl FnOnce(GmailConnector) -> GmailConnector,
        seed: impl FnOnce(&mut GmailWorld),
    ) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let server = GmailServer::start();
        seed(&mut server.world());
        let credential = GmailCredential {
            client_id: CLIENT_ID.to_string(),
            client_secret: CLIENT_SECRET.to_string(),
            refresh_token: REFRESH_TOKEN.to_string(),
            scope: scope.to_string(),
        };
        let gmail = GmailConnector::new(GmailEndpoint::loopback(server.address), move |_| {
            Ok::<_, ProviderError>(credential.clone())
        })
        .with_backoff(BackoffConfig {
            initial: Duration::from_millis(1),
            ceiling: Duration::from_millis(2),
            max_total: Duration::from_millis(5),
        });
        let gmail = Arc::new(set(gmail));
        let engine = Arc::new(
            Engine::new(Some(Home::at(directory.path().join("data"))))
                .with_connector(Arc::new(
                    RouterConnector::new().with("gmail", Arc::clone(&gmail) as _),
                ))
                .with_sender(Arc::new(RouterSender::new().with("gmail", gmail)))
                .with_sync_options(Options {
                    backoff: Duration::ZERO,
                    ..Options::default()
                }),
        );
        engine
            .with_store(|store| store.add_account("gmail", USER_EMAIL, 0))
            .unwrap();
        let registry = loam_mail::registry(&engine).unwrap();
        let fixture = Self {
            _directory: directory,
            server,
            engine,
            registry,
        };
        fixture.ok("mail-sync", json!({}));
        fixture.server.take_log();
        fixture
    }

    fn execute(&self, name: &str, input: Value, context: CommandContext) -> Value {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let result = runtime.block_on(self.registry.execute(name, input, Some(context)));
        serde_json::to_value(&result).unwrap()
    }

    fn person(&self, name: &str, input: Value) -> Value {
        let context = CommandContext::new()
            .with_interface(CommandInterface::Cli)
            .with_actor(ActorKind::Human);
        self.execute(name, input, context)
    }

    fn ok(&self, name: &str, input: Value) -> Value {
        let result = self.person(name, input);
        assert_eq!(result["success"], true, "{name}: {result}");
        result["data"].clone()
    }

    /// `name`, held and then approved by the person, in a call that ends as
    /// one through the server does, though sooner.
    fn approved(&self, name: &str, input: Value) -> Value {
        self.approved_with_timeout(name, input, 30_000)
    }

    fn approved_with_timeout(&self, name: &str, input: Value, timeout_ms: u64) -> Value {
        let held = self.person(name, input.clone());
        assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
        let token = held["error"]["details"]["approvalToken"].as_str().unwrap();
        let context = CommandContext::new()
            .with_interface(CommandInterface::Cli)
            .with_actor(ActorKind::Human)
            .with_approval(token.to_string())
            .with_timeout(timeout_ms);
        self.execute(name, input, context)
    }

    fn message(&self, word: &str) -> i64 {
        self.ok("mail-search", json!({ "query": word }))["hits"][0]["message"]
            .as_i64()
            .unwrap()
    }

    /// A reply to Ada, by id.
    fn reply_to_ada(&self) -> i64 {
        self.reply_to("ada0", "ada@example.com")
    }

    /// A reply to the mail `word` names, to its sender `to`, by id.
    fn reply_to(&self, word: &str, to: &str) -> i64 {
        self.ok(
            "mail-draft-create",
            json!({
                "answers": self.message(word),
                "to": [to],
                "subject": format!("Re: About {word}"),
                "body": "Yes.",
            }),
        )["draft"]
            .as_i64()
            .unwrap()
    }

    /// Sends draft `draft` at the revision it has now.
    fn send(&self, draft: i64) -> Value {
        let revision = self.draft(draft)["revision"].clone();
        self.approved(
            "mail-draft-send",
            json!({ "draft": draft, "revision": revision }),
        )
    }

    fn draft(&self, draft: i64) -> Value {
        self.ok("mail-draft-show", json!({ "draft": draft }))
    }

    /// How many times Gmail was asked to send.
    fn asked_to_send(&self) -> usize {
        self.server
            .world()
            .log
            .iter()
            .filter(|request| request.path == SEND)
            .count()
    }

    /// Each message Gmail sent, as text, with the thread it named.
    fn sent(&self) -> Vec<(String, Option<String>)> {
        self.server
            .world()
            .sent
            .iter()
            .map(|sent| {
                let text = String::from_utf8(sent.raw.clone()).unwrap();
                (text, sent.thread.clone())
            })
            .collect()
    }
}

#[test]
fn a_reply_goes_to_every_recipient_in_its_thread_and_gmail_keeps_the_copy() {
    let fixture = Fixture::new();
    let draft = fixture.ok(
        "mail-draft-create",
        json!({
            "answers": fixture.message("ada0"),
            "to": ["ada@example.com"],
            "cc": ["cy@example.net"],
            "bcc": ["dee@example.net"],
            "subject": "Re: About ada0",
            "body": "Yes.",
        }),
    );
    let revision = draft["revision"].clone();
    let sent = fixture.approved(
        "mail-draft-send",
        json!({
            "draft": draft["draft"],
            "revision": revision,
            "typedRecipients": ["cy@example.net", "dee@example.net"],
        }),
    );
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent["data"]["state"], "sent");
    assert_eq!(sent["data"]["recipients"], 3);
    // The copy is Gmail's own, so nothing is missing and nothing is appended.
    assert_eq!(sent["data"]["sentCopy"], true);
    assert!(sent.get("warnings").is_none_or(Value::is_null), "{sent}");

    let went = fixture.sent();
    assert_eq!(went.len(), 1);
    let (text, thread) = &went[0];
    // Gmail reads the recipients from the headers: without `Bcc` here, Dee
    // would silently get nothing.
    for line in [
        "To: ada@example.com\r\n",
        "Cc: cy@example.net\r\n",
        "Bcc: dee@example.net\r\n",
        "In-Reply-To: <ada0@example.org>\r\n",
        "References: <ada0@example.org>\r\n",
    ] {
        assert!(text.contains(line), "{line:?} is not in {text}");
    }
    assert_eq!(thread.as_deref(), Some("thread-ada0"));

    // The next sync finds one copy, in the thread it answers.
    fixture.ok("mail-sync", json!({}));
    let found = |word: &str| fixture.ok("mail-search", json!({ "query": word }))["hits"].clone();
    let copies = found("Yes");
    assert_eq!(copies.as_array().unwrap().len(), 1, "{copies}");
    assert!(copies[0]["thread"].is_i64(), "{copies}");
    let answered = found("Words of ada0");
    assert_eq!(copies[0]["thread"], answered[0]["thread"], "{answered}");
}

#[test]
fn a_new_message_and_a_reply_to_mail_gmail_no_longer_has_name_no_thread() {
    let fixture = Fixture::new();
    let new = fixture.ok(
        "mail-draft-create",
        json!({ "account": 1, "to": [USER_EMAIL], "subject": "Note", "body": "To me." }),
    );
    let sent = fixture.send(new["draft"].as_i64().unwrap());
    assert_eq!(sent["success"], true, "{sent}");

    // Gmail refuses a thread it does not have, so a reply names one only
    // while the last sync still found the message answered.
    let reply = fixture.reply_to_ada();
    fixture.server.world().delete_message("m1");
    fixture.ok("mail-sync", json!({}));
    let sent = fixture.send(reply);
    assert_eq!(sent["success"], true, "{sent}");

    // One gone since the last sync is refused once, and then sent without it.
    let reply = fixture.reply_to("bea0", "bea@example.org");
    fixture.server.world().delete_message("m2");
    let asked = fixture.asked_to_send();
    let sent = fixture.send(reply);
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(fixture.asked_to_send(), asked + 2);

    let threads: Vec<_> = fixture.sent().into_iter().map(|(_, named)| named).collect();
    assert_eq!(threads, [None, None, None]);
}

#[test]
fn a_reply_keeps_its_thread_when_the_mail_was_trashed_and_put_back_since_the_sync() {
    let fixture = Fixture::new();
    let message = fixture.message("ada0");
    let trashed = fixture.ok("mail-trash", json!({ "messages": [message] }));
    fixture.ok(
        "mail-operation-undo",
        json!({ "operation": trashed["operation"] }),
    );
    let sent = fixture.send(fixture.reply_to_ada());
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(fixture.sent()[0].1.as_deref(), Some("thread-ada0"));
}

#[test]
fn a_sign_in_that_may_only_read_syncs_and_is_told_to_sign_in_again_to_send() {
    let fixture = Fixture::signed_in_with(GMAIL_READONLY_SCOPE);
    let draft = fixture.reply_to_ada();
    let refused = fixture.send(draft);
    assert_eq!(refused["error"]["code"], "SIGN_IN_REQUIRED", "{refused}");
    let suggestion = refused["error"]["suggestion"].as_str().unwrap();
    assert!(
        suggestion.contains("mail-account-add") && suggestion.contains("send from it"),
        "{suggestion}"
    );
    // Refused before Google was asked anything.
    assert!(fixture.server.take_log().is_empty());
    assert_eq!(fixture.draft(draft)["state"], "open");

    // A grant taken back since is refused by Google, and says the same.
    let fixture = Fixture::new();
    fixture.server.world().refuse_modify_scope = true;
    let draft = fixture.reply_to_ada();
    let refused = fixture.send(draft);
    assert_eq!(refused["error"]["code"], "SIGN_IN_REQUIRED", "{refused}");
    assert_eq!(refused["error"]["suggestion"], suggestion);
    assert_eq!(fixture.draft(draft)["state"], "open");
}

#[test]
fn mail_never_goes_out_from_another_account_than_the_drafts() {
    let fixture = Fixture::new();
    let draft = fixture.reply_to_ada();
    fixture.server.world().email = "someone.else@gmail.com".to_string();
    let refused = fixture.send(draft);
    assert_eq!(refused["error"]["code"], "SIGN_IN_REQUIRED", "{refused}");
    assert_eq!(fixture.asked_to_send(), 0);
    assert_eq!(fixture.draft(draft)["state"], "open");
}

#[test]
fn a_send_whose_answer_is_lost_is_unknown_and_never_asked_again() {
    for fault in [
        SendFault::SentThenDropped,
        SendFault::SentThenStalled,
        SendFault::SentThenError(500),
        SendFault::SentThenError(503),
    ] {
        // Only the stalled one waits this long. Without a limit of its own, the
        // call's would end it with `TIMEOUT`, as if it might be run again.
        let fixture = Fixture::with(GMAIL_MODIFY_SCOPE, |gmail| match fault {
            SendFault::SentThenStalled => gmail.with_send_limit(Duration::from_secs(2)),
            _ => gmail,
        });
        let draft = fixture.reply_to_ada();
        fixture.server.world().send_faults.push_back(fault.clone());
        let lost = fixture.send(draft);
        assert_eq!(
            lost["error"]["code"], "SEND_OUTCOME_UNKNOWN",
            "{fault:?}: {lost}"
        );
        assert_ne!(lost["error"]["retryable"], true, "{fault:?}: {lost}");
        assert_eq!(fixture.asked_to_send(), 1, "{fault:?}");
        assert_eq!(fixture.draft(draft)["state"], "unknown", "{fault:?}");

        // Asked again, the engine refuses and Gmail hears nothing.
        let revision = fixture.draft(draft)["revision"].clone();
        let again = fixture.person(
            "mail-draft-send",
            json!({ "draft": draft, "revision": revision }),
        );
        assert_eq!(
            again["error"]["code"], "SEND_OUTCOME_UNKNOWN",
            "{fault:?}: {again}"
        );
        assert_eq!(fixture.asked_to_send(), 1, "{fault:?}");
        let waiting = fixture.ok("mail-status", json!({}))["outbound"]["unknownSends"].clone();
        assert_eq!(waiting.as_array().unwrap().len(), 1, "{fault:?}");
    }
}

#[test]
fn a_refusal_leaves_the_draft_open_and_says_what_to_do() {
    // Each refusal of the send itself, and what the person is told.
    for (refused, code) in [
        (
            SendFault::Refused(400, "invalidArgument"),
            "PROVIDER_REFUSED",
        ),
        (SendFault::Refused(403, "domainPolicy"), "PROVIDER_REFUSED"),
        (
            SendFault::Refused(429, "rateLimitExceeded"),
            "PROVIDER_LIMIT",
        ),
        (
            SendFault::Refused(403, "dailyLimitExceeded"),
            "PROVIDER_LIMIT",
        ),
    ] {
        let fixture = Fixture::new();
        let draft = fixture.reply_to_ada();
        // More than the wait lasts, so a refusal for the rate outlives it.
        fixture
            .server
            .world()
            .send_faults
            .extend(vec![refused.clone(); 20]);
        let answer = fixture.send(draft);
        assert_eq!(answer["error"]["code"], code, "{refused:?}: {answer}");
        assert_eq!(fixture.draft(draft)["state"], "open", "{refused:?}");
        assert!(fixture.sent().is_empty(), "{refused:?}");

        // Nothing went, so the same draft may be sent.
        fixture.server.world().send_faults.clear();
        let sent = fixture.send(draft);
        assert_eq!(sent["success"], true, "{refused:?}: {sent}");
        assert_eq!(fixture.sent().len(), 1, "{refused:?}");
    }

    // So does a Gmail that stops answering before the message is handed over,
    // and one past the day's limit there.
    let fixture = Fixture::with(GMAIL_MODIFY_SCOPE, |gmail| {
        gmail.with_send_limit(Duration::from_secs(2))
    });
    let draft = fixture.reply_to_ada();
    fixture.server.world().stall_profile = true;
    let answer = fixture.send(draft);
    assert_eq!(answer["error"]["code"], "PROVIDER_UNAVAILABLE", "{answer}");
    fixture.server.world().stall_profile = false;
    let limited = ApiFault::RateLimit403("dailyLimitExceeded");
    fixture.server.world().api_faults.push_back(limited);
    let answer = fixture.send(draft);
    assert_eq!(answer["error"]["code"], "PROVIDER_LIMIT", "{answer}");
    assert_eq!(fixture.asked_to_send(), 0);
    assert_eq!(fixture.draft(draft)["state"], "open");

    // A few refusals for the rate, and an access token gone stale, are waited
    // out within the send, whether it is signing in or sending: a sync beside
    // it makes both ordinary.
    for (signing_in, sending) in [
        (
            vec![ApiFault::RateLimit403("userRateLimitExceeded"); 2],
            vec![SendFault::Refused(403, "userRateLimitExceeded"); 2],
        ),
        (
            vec![ApiFault::Unauthorized401],
            vec![SendFault::Refused(401, "authError")],
        ),
    ] {
        let fixture = Fixture::new();
        let draft = fixture.reply_to_ada();
        let refused = sending.len();
        fixture.server.world().api_faults.extend(signing_in);
        fixture.server.world().send_faults.extend(sending.clone());
        let sent = fixture.send(draft);
        assert_eq!(sent["success"], true, "{sending:?}: {sent}");
        assert_eq!(fixture.asked_to_send(), refused + 1, "{sending:?}");
        assert_eq!(fixture.sent().len(), 1, "{sending:?}");
    }
}

fn written_set(
    fixture: &Fixture,
    messages: &[i64],
    texts: impl IntoIterator<Item = &'static str>,
) -> Value {
    let made = fixture.ok(
        "mail-replyset-create",
        json!({ "messages": messages, "sharedText": "Thank you." }),
    );
    let set = made["replyset"]["id"].clone();
    for text in texts {
        let unit = fixture.ok("mail-replyset-next", json!({ "replyset": set }));
        fixture.ok(
            "mail-replyset-submit",
            json!({
                "replyset": set,
                "reply": unit["reply"],
                "unit": unit["unit"],
                "claim": unit["claim"],
                "text": text,
            }),
        );
    }
    let shown = fixture.ok("mail-replyset-show", json!({ "replyset": set }));
    json!({ "replyset": set, "revision": shown["replyset"]["revision"] })
}

#[test]
fn slow_fifty_reply_send_stops_between_gmail_replies() {
    let fixture = Fixture::seeded(
        GMAIL_MODIFY_SCOPE,
        |gmail| gmail,
        |world| {
            for i in 0..50 {
                let id = format!("slow{i:02}");
                world.add_message(
                    &id,
                    &format!("thread-{id}"),
                    &["INBOX"],
                    1_764_000_000_000 + i,
                    raw("Ada <ada@example.com>", &id, ""),
                );
            }
        },
    );
    let messages: Vec<_> = (0..50)
        .map(|i| fixture.message(&format!("slow{i:02}")))
        .collect();
    let input = written_set(&fixture, &messages, ["Thanks."; 50]);
    fixture.server.world().send_faults.extend(vec![
        SendFault::SentThenDelayed(
            Duration::from_millis(150)
        );
        50
    ]);
    let sent = fixture.approved_with_timeout("mail-replyset-send", input.clone(), 2400);
    let shown = fixture.ok("mail-replyset-show", json!({"replyset": input["replyset"]}));
    let set = &shown["replyset"];
    assert_eq!(set["state"], "partial", "{sent}");
    assert_eq!(sent["data"]["state"], "partial");
    assert_eq!(sent["data"]["revision"], set["revision"]);
    let count = fixture.sent().len();
    assert!((1..50).contains(&count));
    assert_eq!(sent["data"]["sent"], count);
    let replies = set["replies"].as_array().unwrap();
    assert_eq!(replies.len(), 50);
    for (index, reply) in replies.iter().enumerate() {
        assert_eq!(reply["state"], if index < count { "sent" } else { "open" });
    }
}

#[test]
fn a_reply_set_answers_each_person_in_their_own_thread() {
    let fixture = Fixture::new();
    let messages = [fixture.message("ada0"), fixture.message("bea0")];
    let input = written_set(&fixture, &messages, ["For Ada.", "For Bea."]);
    let sent = fixture.approved("mail-replyset-send", input);
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent["data"]["state"], "sent", "{sent}");
    assert_eq!(sent["data"]["sentCopies"], 2, "{sent}");
    let mut went: Vec<(String, String)> = fixture
        .sent()
        .into_iter()
        .map(|(text, thread)| {
            let to = text.lines().find(|line| line.starts_with("To: ")).unwrap();
            (to.to_string(), thread.unwrap())
        })
        .collect();
    went.sort();
    assert_eq!(
        went,
        [
            ("To: ada@example.com".into(), "thread-ada0".into()),
            ("To: bea@example.org".into(), "thread-bea0".into()),
        ]
    );
}

#[test]
fn an_unsubscribe_by_mail_goes_through_gmail() {
    let fixture = Fixture::new();
    let message = fixture.message("list0");
    let shown = fixture.ok("mail-unsubscribe-show", json!({ "message": message }));
    let sent = fixture.approved(
        "mail-unsubscribe",
        json!({ "message": message, "digest": shown["unsubscribe"]["digest"] }),
    );
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent["data"]["method"], "mail");
    assert_eq!(sent["data"]["sentCopy"], true);
    let went = fixture.sent();
    assert_eq!(went.len(), 1);
    assert!(
        went[0].0.contains("To: leave@example.net\r\n"),
        "{}",
        went[0].0
    );
    assert!(went[0].0.contains("Subject: Leave\r\n"), "{}", went[0].0);
    assert_eq!(went[0].1, None);
    // One attempt, recorded as iCloud's is.
    let status = fixture.ok("mail-status", json!({}));
    assert_eq!(status["outbound"]["unknown"], 0, "{status}");
    let row = fixture
        .engine
        .with_store(|store| store.outbound(sent["data"]["outbound"].as_i64().unwrap()))
        .unwrap()
        .unwrap();
    assert!(row.sent_copy);
}

#[test]
fn gmail_draft_file_preflight_counts_the_mime_message_against_25_mb() {
    use loam_mail::store::{TokenRole, TokenRow};
    let f = Fixture::new();
    let draft = f.reply_to_ada();
    f.engine.set_agent_tokens(vec![TokenRow {
        id: "loam".into(),
        name: "Loam".into(),
        hash: [1; 32],
        created_at: 1,
        role: TokenRole::Approver,
    }]);
    let preflight =
        |size: usize| {
            f.execute("mail-draft-file-add",json!({
        "draft":draft,"revision":1,"name":"note","type":"","size":size,"from":0,"bytes":""
    }), CommandContext::new().with_interface(CommandInterface::Mcp)
        .with_actor(afd::Actor::new(ActorKind::Agent).with_id("loam")))
        };
    assert_eq!(preflight(18_000_000)["success"], true);
    assert_eq!(preflight(18_500_000)["error"]["code"], "DRAFT_TOO_LARGE");
}
