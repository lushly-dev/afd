//! Reply sets for step F7j's tests (the app's amendment, E1 and E2): a set
//! of three written replies, to Ada, Bea and Cy, and the calls a send makes,
//! each approved by the person at the terminal: `mail-replyset-part-send`
//! for an input that names `replies`, `mail-replyset-send` otherwise.

#![allow(dead_code, clippy::expect_used, clippy::unwrap_used)]

use afd::{ActorKind, CommandContext, CommandInterface};
use serde_json::{Value, json};

use super::imap::{USER, World};
use super::settle::find_message;
use super::synced::{Fixture, mail};

/// The send of the whole set.
pub const SEND: &str = "mail-replyset-send";
/// The whole send's preview.
pub const PREVIEW: &str = "mail-replyset-preview";
/// The send of the named replies alone, apps-only.
pub const PART_SEND: &str = "mail-replyset-part-send";
/// The part send's preview, apps-only.
pub const PART_PREVIEW: &str = "mail-replyset-part-preview";
/// The list.
pub const LIST: &str = "mail-replyset-list";

/// The suggestion for a `replies` that does not name unsent replies.
pub const NAME_UNSENT: &str = "Name unsent replies of this set, from mail-replyset-show.";

/// The replies' texts, in the set's order.
pub const TEXTS: [&str; 3] = ["Words for Ada.", "Words for Bea.", "Words for Cy."];

/// Three people who wrote to the person, and the person's Sent mailbox.
pub fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Sent Messages", &["\\Sent"]);
    world.add(
        "Sent Messages",
        mail(USER, "sent0", "To: ada@example.com\r\n"),
        &["\\Seen"],
    );
    for (from, id) in [
        ("Ada <ada@example.com>", "ada0"),
        ("Bea <bea@example.org>", "bea0"),
        ("Cy <cy@example.net>", "cy0"),
    ] {
        world.add("INBOX", mail(from, id, "To: person@example.com\r\n"), &[]);
    }
}

/// A reply set and what a test needs of it.
#[derive(Debug, Clone, Copy)]
pub struct Set {
    /// Its id.
    pub id: i64,
    /// Its revision once every reply was written.
    pub revision: i64,
    /// Its replies to Ada, Bea and Cy, in that order.
    pub ada: i64,
    /// The reply to Bea.
    pub bea: i64,
    /// The reply to Cy.
    pub cy: i64,
}

/// A set of replies to Ada, Bea and Cy, each written, with `shared` as its
/// shared text.
pub fn written(fixture: &Fixture, shared: &str) -> Set {
    written_of(fixture, shared, TEXTS.len())
}

/// A set of replies to Ada, Bea and Cy of which only the first `count` are
/// written, in the set's order.
pub fn written_of(fixture: &Fixture, shared: &str, count: usize) -> Set {
    let messages: Vec<i64> = ["ada0", "bea0", "cy0"]
        .iter()
        .map(|word| find_message(fixture, word))
        .collect();
    let created = fixture.person(
        "mail-replyset-create",
        json!({ "messages": messages, "sharedText": shared }),
    );
    assert_eq!(created["success"], true, "{created}");
    let id = created["data"]["replyset"]["id"].as_i64().unwrap();
    let mut revision = created["data"]["replyset"]["revision"].as_i64().unwrap();
    for text in TEXTS.into_iter().take(count) {
        let unit = fixture.person("mail-replyset-next", json!({ "replyset": id }));
        let submitted = fixture.person(
            "mail-replyset-submit",
            json!({
                "replyset": id,
                "reply": unit["data"]["reply"],
                "unit": unit["data"]["unit"],
                "claim": unit["data"]["claim"],
                "text": text,
            }),
        );
        assert_eq!(submitted["success"], true, "{submitted}");
        revision = submitted["data"]["revision"].as_i64().unwrap();
    }
    let shown = show(fixture, id);
    let reply_to = |address: &str| {
        shown["replies"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["content"]["recipient"]["address"] == address)
            .unwrap()["reply"]
            .as_i64()
            .unwrap()
    };
    Set {
        id,
        revision,
        ada: reply_to("ada@example.com"),
        bea: reply_to("bea@example.org"),
        cy: reply_to("cy@example.net"),
    }
}

/// `mail-replyset-show`'s reply set.
pub fn show(fixture: &Fixture, id: i64) -> Value {
    let shown = fixture.person("mail-replyset-show", json!({ "replyset": id }));
    assert_eq!(shown["success"], true, "{shown}");
    shown["data"]["replyset"].clone()
}

/// The set's revision now.
pub fn revision(fixture: &Fixture, id: i64) -> i64 {
    show(fixture, id)["revision"].as_i64().unwrap()
}

/// The state of reply `reply` in `mail-replyset-show`.
pub fn reply_state(fixture: &Fixture, id: i64, reply: i64) -> String {
    show(fixture, id)["replies"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["reply"] == reply)
        .unwrap()["state"]
        .as_str()
        .unwrap()
        .to_string()
}

/// The send's input: the set at `revision`, and `replies` when given.
pub fn input(set: &Set, revision: i64, replies: Option<&[i64]>) -> Value {
    let mut input = json!({ "replyset": set.id, "revision": revision });
    if let Some(replies) = replies {
        input["replies"] = json!(replies);
    }
    input
}

/// The send of `input`: the part send when it names `replies`, the whole
/// send otherwise.
pub fn send_of(input: &Value) -> &'static str {
    if input.get("replies").is_some() {
        PART_SEND
    } else {
        SEND
    }
}

/// The approval token the send of `input` is held with.
pub fn held(fixture: &Fixture, input: &Value) -> String {
    let held = fixture.person(send_of(input), input.clone());
    assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
    held["error"]["details"]["approvalToken"]
        .as_str()
        .unwrap()
        .to_string()
}

/// The summary the send of `input` is held with.
pub fn summary(fixture: &Fixture, input: &Value) -> String {
    let held = fixture.person(send_of(input), input.clone());
    assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
    held["error"]["details"]["summary"]
        .as_str()
        .unwrap()
        .to_string()
}

/// The send of `input` run by the person at the terminal with `token`.
pub fn with_token(fixture: &Fixture, input: Value, token: &str) -> Value {
    let context = CommandContext::new()
        .with_interface(CommandInterface::Cli)
        .with_actor(ActorKind::Human)
        .with_approval(token.to_string());
    fixture.execute(send_of(&input), input, context)
}

/// The send of `input`, held and then approved by the person.
pub fn approved(fixture: &Fixture, input: Value) -> Value {
    let token = held(fixture, &input);
    with_token(fixture, input, &token)
}

/// The recipients of every mail the scripted SMTP server took, in order.
pub fn sent_to(fixture: &Fixture) -> Vec<String> {
    fixture
        .smtp
        .received()
        .into_iter()
        .flat_map(|mail| mail.to)
        .collect()
}

/// Asserts that `refused` is the `INVALID_INPUT` a `replies` naming
/// something other than unsent replies of the set gets.
pub fn names_no_unsent(refused: &Value) {
    assert_eq!(refused["success"], false, "{refused}");
    assert_eq!(refused["error"]["code"], "INVALID_INPUT", "{refused}");
    assert_eq!(refused["error"]["suggestion"], NAME_UNSENT, "{refused}");
}
