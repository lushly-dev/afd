//! Step F7f (the app's amendment, E3): a world of known senders, and the
//! calls the tests of `mail-sender-screen-batch` and its preview make.

#![allow(dead_code, clippy::expect_used, clippy::unwrap_used)]

use afd::{ActorKind, CommandContext, CommandInterface};
use loam_mail::store::sender_id;
use serde_json::{Value, json};

use super::imap::World;
use super::synced::{Fixture, mail};

pub const SHOW: &str = "mail-sender-screen-batch-show";
pub const BATCH: &str = "mail-sender-screen-batch";

/// A sender the person has written to (known), two strangers (unknown) and
/// a list (bulk).
pub const FRIEND: &str = "friend@example.org";
pub const STRANGER: &str = "stranger@example.biz";
pub const OTHER: &str = "other@example.biz";
pub const NEWS: &str = "news@example.net";

/// Every word of the world that came from a message.
pub const FROM_MESSAGES: &[&str] = &[
    "friend", "Friend", "stranger", "Stranger", "other", "Other", "news", "News", "example",
];

/// One message from the friend, whom the person wrote to; two from a
/// stranger, one from another; three from a list.
pub fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Sent Messages", &["\\Sent"]);
    world.add(
        "INBOX",
        mail(
            &format!("Friend <{FRIEND}>"),
            "f1",
            "To: person@example.com\r\n",
        ),
        &[],
    );
    world.add(
        "Sent Messages",
        mail("person@example.com", "p1", &format!("To: {FRIEND}\r\n")),
        &["\\Seen"],
    );
    for number in 0..2 {
        world.add(
            "INBOX",
            mail(&format!("Stranger <{STRANGER}>"), &format!("s{number}"), ""),
            &[],
        );
    }
    world.add("INBOX", mail(&format!("Other <{OTHER}>"), "o1", ""), &[]);
    for number in 0..3 {
        world.add(
            "INBOX",
            mail(
                &format!("News <{NEWS}>"),
                &format!("n{number}"),
                "List-Id: <news.example.net>\r\n",
            ),
            &[],
        );
    }
}

/// `{ sender, decision }` for `address`.
pub fn decision(address: &str, decision: &str) -> Value {
    json!({ "sender": sender_id(address), "decision": decision })
}

/// The context of the person at a terminal, with the approval `token`.
pub fn person_approving(token: &str) -> CommandContext {
    CommandContext::new()
        .with_interface(CommandInterface::Cli)
        .with_actor(ActorKind::Human)
        .with_approval(token.to_string())
}

/// The preview of `decisions`, read by the person; it must succeed.
pub fn preview(fixture: &Fixture, decisions: &Value) -> Value {
    let shown = fixture.person(SHOW, json!({ "decisions": decisions }));
    assert_eq!(shown["success"], true, "{shown}");
    shown["data"].clone()
}

/// The person's held call of the batch `input`, and its approval token.
pub fn held(fixture: &Fixture, input: &Value) -> String {
    let held = fixture.person(BATCH, input.clone());
    assert_eq!(held["error"]["code"], "APPROVAL_REQUIRED", "{held}");
    held["error"]["details"]["approvalToken"]
        .as_str()
        .unwrap()
        .to_string()
}

/// The batch of `decisions` after its preview, approved by the person: the
/// call held, then made again with the person's token.
pub fn approved(fixture: &Fixture, decisions: &Value) -> Value {
    let digest = preview(fixture, decisions)["digest"].clone();
    let input = json!({ "decisions": decisions, "digest": digest });
    let token = held(fixture, &input);
    fixture.execute(BATCH, input, person_approving(&token))
}

/// The addresses of the senders of the messages of `class`.
pub fn senders_of(fixture: &Fixture, class: &str) -> Vec<String> {
    let listed = fixture.person("mail-message-list", json!({ "class": class }));
    assert_eq!(listed["success"], true, "{listed}");
    let mut senders: Vec<String> = listed["data"]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| {
            message["content"]["sender"]["address"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    senders.sort();
    senders
}

/// Each class's senders, as [`senders_of`] gives them.
pub fn classes(fixture: &Fixture) -> Vec<(String, Vec<String>)> {
    ["known", "unknown", "bulk", "blocked"]
        .iter()
        .map(|class| ((*class).to_string(), senders_of(fixture, class)))
        .collect()
}

/// Loam's `valuesIn`: every JSON value, containers counted.
pub fn values_in(value: &Value) -> usize {
    match value {
        Value::Array(items) => 1 + items.iter().map(values_in).sum::<usize>(),
        Value::Object(fields) => 1 + fields.values().map(values_in).sum::<usize>(),
        _ => 1,
    }
}

/// Loam's byte measure: the canonical JSON of the preview's data, as UTF-8.
pub fn bytes_of(value: &Value) -> usize {
    afd::canonical_json(value).unwrap().len()
}
