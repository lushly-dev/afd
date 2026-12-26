//! A reply set checks each recipient again before it is sent (engine.spec.md
//! 10.3): against its source message as the engine reads it now, in the
//! preview, before the hold and in the send's own transaction.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::path::PathBuf;
use std::sync::Arc;

use afd::CommandMiddleware;
use loam_mail::derive_metadata::{MetadataHeader, canonical_metadata_json};
use loam_mail::log::{BlobId, LogError};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use support::parts::{
    PART_PREVIEW, PART_SEND, PREVIEW, SEND, Set, approved, held, input, reply_state, revision,
    sent_to, show, with_token, world, written,
};
use support::settle::find_message;
use support::synced::{Fixture, mail};

const CODE: &str = "RECIPIENT_CHANGED";

fn database(fixture: &Fixture) -> PathBuf {
    fixture.directory.path().join("data").join("mail.sqlite3")
}

/// Stores `address` as the recipient of reply `reply`, whatever its source
/// message gives.
fn stored_as(database: &PathBuf, reply: i64, address: &str) {
    let changed = Connection::open(database)
        .unwrap()
        .execute(
            "UPDATE replyset_reply SET recipient_address = ?2 WHERE id = ?1",
            params![reply, address],
        )
        .unwrap();
    assert_eq!(changed, 1);
}

/// Asserts that `refused` names `replies` alone, says what to do, and
/// repeats no address.
fn names_changed(refused: &Value, set: &Set, replies: &[i64]) {
    assert_eq!(refused["success"], false, "{refused}");
    let error = &refused["error"];
    assert_eq!(error["code"], CODE, "{refused}");
    assert_eq!(error["details"]["replyset"], set.id, "{refused}");
    assert_eq!(error["details"]["replies"], json!(replies), "{refused}");
    assert_eq!(error["retryable"], false, "{refused}");
    let suggestion = error["suggestion"].as_str().unwrap();
    assert!(suggestion.contains("mail-replyset-create"), "{refused}");
    assert!(!refused.to_string().contains('@'), "{refused}");
}

#[test]
fn a_set_whose_recipient_changed_is_not_previewed_held_or_sent() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    stored_as(&database(&fixture), set.bea, "bea@example.com");
    let whole = input(&set, set.revision, None);
    names_changed(&fixture.person(PREVIEW, whole.clone()), &set, &[set.bea]);
    names_changed(&fixture.person(SEND, whole), &set, &[set.bea]);
    let part = input(&set, set.revision, Some(&[set.ada, set.bea]));
    names_changed(
        &fixture.person(PART_PREVIEW, part.clone()),
        &set,
        &[set.bea],
    );
    names_changed(&fixture.person(PART_SEND, part), &set, &[set.bea]);
    assert!(sent_to(&fixture).is_empty());
    // Nothing was swapped or moved: the person makes that reply again.
    assert_eq!(revision(&fixture, set.id), set.revision);
    assert_eq!(show(&fixture, set.id)["state"], "open");
    let shown = show(&fixture, set.id);
    assert_eq!(
        shown["replies"][1]["content"]["recipient"]["address"],
        "bea@example.com"
    );
}

#[test]
fn mail_derived_again_after_an_approval_is_refused_at_the_approved_revision() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    // Its source message and the reply as the derivation before left them.
    let path = database(&fixture);
    stored_as(&path, set.bea, "bea@example.com");
    let sender = |connection: &Connection| -> String {
        connection
            .query_row(
                "SELECT sender_address FROM envelope WHERE message_id =
                     (SELECT message_id FROM replyset_reply WHERE id = ?1)",
                [set.bea],
                |row| row.get(0),
            )
            .unwrap()
    };
    let connection = Connection::open(&path).unwrap();
    connection
        .execute(
            "UPDATE envelope SET parser = 4, sender_address = 'bea@example.com'
             WHERE message_id = (SELECT message_id FROM replyset_reply WHERE id = ?1)",
            [set.bea],
        )
        .unwrap();
    // Refused before that mail is derived again, while its envelope still
    // agrees with the reply, and after.
    let call = input(&set, set.revision, None);
    names_changed(&fixture.person(PREVIEW, call.clone()), &set, &[set.bea]);
    names_changed(&fixture.person(SEND, call), &set, &[set.bea]);
    let again = fixture
        .engine
        .with_store(|store| store.rederive_stale(200, 1))
        .unwrap();
    assert_eq!(again, 1, "mail of the fourth derivation is read again");
    assert_eq!(sender(&connection), "bea@example.org");
    // The reply was written and approved: its set's revision does not move.
    assert_eq!(revision(&fixture, set.id), set.revision);
    names_changed(
        &fixture.person(SEND, input(&set, set.revision, None)),
        &set,
        &[set.bea],
    );
    assert!(sent_to(&fixture).is_empty());
}

#[test]
fn a_terminal_is_told_before_the_person_is_asked() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    stored_as(&database(&fixture), set.bea, "bea@example.com");
    for (name, call) in [
        (SEND, input(&set, set.revision, None)),
        (PART_SEND, input(&set, set.revision, Some(&[set.bea]))),
    ] {
        let (status, out, err, asked) = fixture.terminal(&[name, &call.to_string()], true);
        assert_ne!(status, 0, "{out}{err}");
        assert!(format!("{out}{err}").contains(CODE), "{out}{err}");
        assert!(asked.is_empty(), "{asked:?}");
    }
    assert!(sent_to(&fixture).is_empty());
}

/// Gives the source message of reply `reply` the header block of the message
/// `word` finds.
fn headers_of(fixture: &Fixture, reply: i64, word: &str) {
    let changed = Connection::open(database(fixture))
        .unwrap()
        .execute(
            "UPDATE held SET blob =
                 (SELECT blob FROM held WHERE part = 'header' AND message_id = ?2)
             WHERE part = 'header' AND message_id =
                 (SELECT message_id FROM replyset_reply WHERE id = ?1)",
            params![reply, find_message(fixture, word)],
        )
        .unwrap();
    assert_eq!(changed, 1);
}

#[test]
fn a_source_that_reads_with_no_address_is_refused() {
    let fixture = Fixture::new(|scripted| {
        world(scripted);
        scripted.add("INBOX", mail("", "none0", ""), &[]);
    });
    let set = written(&fixture, "");
    headers_of(&fixture, set.bea, "none0");
    names_changed(
        &fixture.person(PREVIEW, input(&set, set.revision, None)),
        &set,
        &[set.bea],
    );
    // Nor is a new reply made to the sender its envelope still holds.
    let created = fixture.person(
        "mail-replyset-create",
        json!({ "messages": [find_message(&fixture, "bea0")], "sharedText": "" }),
    );
    assert_eq!(created["error"]["code"], "INVALID_INPUT", "{created}");
}

/// Leaves the source message of reply `reply` with `bytes` for its Gmail
/// metadata headers and no header block.
fn metadata_alone(fixture: &Fixture, reply: i64, bytes: &[u8]) {
    let blob = fixture
        .engine
        .with_store(|store| Ok(store.log().put(bytes).unwrap()))
        .unwrap();
    let changed = Connection::open(database(fixture))
        .unwrap()
        .execute(
            "UPDATE held SET part = 'metadata', blob = ?2
             WHERE part = 'header' AND message_id =
                 (SELECT message_id FROM replyset_reply WHERE id = ?1)",
            params![reply, blob.as_bytes().as_slice()],
        )
        .unwrap();
    assert_eq!(changed, 1);
}

#[test]
fn a_source_held_as_metadata_headers_is_checked_too() {
    let from = |value: &str| {
        canonical_metadata_json(&[MetadataHeader {
            name: "From".to_string(),
            value: value.to_string(),
        }])
    };
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let call = input(&set, set.revision, None);
    metadata_alone(&fixture, set.bea, &from("Bea <bea@example.org>"));
    let shown = fixture.person(PREVIEW, call.clone());
    assert_eq!(shown["success"], true, "{shown}");
    stored_as(&database(&fixture), set.bea, "bea@example.com");
    names_changed(&fixture.person(PREVIEW, call), &set, &[set.bea]);
}

#[test]
fn metadata_headers_that_cannot_be_read_change_no_recipient() {
    for bytes in [&b"[]"[..], &b"not metadata"[..]] {
        let fixture = Fixture::new(world);
        let set = written(&fixture, "");
        metadata_alone(&fixture, set.bea, bytes);
        let shown = fixture.person(PREVIEW, input(&set, set.revision, None));
        assert_eq!(shown["success"], true, "{shown}");
    }
}

#[test]
fn the_other_replies_still_go_in_a_part_send() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    stored_as(&database(&fixture), set.bea, "bea@example.com");
    let named = input(&set, set.revision, Some(&[set.ada, set.cy]));
    let preview = fixture.person(PART_PREVIEW, named.clone());
    assert_eq!(preview["success"], true, "{preview}");
    let sent = approved(&fixture, named);
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent_to(&fixture), ["ada@example.com", "cy@example.net"]);
    // The reply left is still refused, alone and with the set.
    let now = revision(&fixture, set.id);
    names_changed(
        &fixture.person(SEND, input(&set, now, None)),
        &set,
        &[set.bea],
    );
    assert_eq!(reply_state(&fixture, set.id, set.bea), "open");
}

/// Runs the approved send of `named` with Bea's stored recipient changed after
/// every check before the hold and the approval's, right before the send's
/// own transaction, at the revision approved.
fn changed_before_its_transaction(named: Option<fn(&Set) -> Vec<i64>>) {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let replies = named.map(|named| named(&set));
    let call = input(&set, set.revision, replies.as_deref());
    let token = held(&fixture, &call);
    let (path, bea) = (database(&fixture), set.bea);
    let hook: CommandMiddleware = Arc::new(move |name, _input, context, next| {
        let path = path.clone();
        let sending = (name == SEND || name == PART_SEND) && context.approval.is_some();
        Box::pin(async move {
            if sending {
                stored_as(&path, bea, "bea@example.com");
            }
            next(context).await
        })
    });
    fixture.registry.add_middleware(hook);
    let sent = with_token(&fixture, call, &token);
    names_changed(&sent, &set, &[set.bea]);
    assert!(sent_to(&fixture).is_empty());
    // The set is left as it was, not `sending`.
    assert_eq!(revision(&fixture, set.id), set.revision);
    assert_eq!(show(&fixture, set.id)["state"], "open");
    for reply in [set.ada, set.bea, set.cy] {
        assert_eq!(reply_state(&fixture, set.id, reply), "open");
    }
}

#[test]
fn a_whole_send_checks_again_in_its_transaction() {
    changed_before_its_transaction(None);
}

#[test]
fn a_part_send_checks_every_reply_again_in_its_transaction() {
    changed_before_its_transaction(Some(|set| vec![set.ada, set.bea]));
}

#[test]
fn an_address_that_differs_only_in_case_is_the_same_recipient() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    stored_as(&database(&fixture), set.bea, "Bea@example.org");
    let sent = approved(&fixture, input(&set, set.revision, None));
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(
        sent_to(&fixture),
        ["ada@example.com", "Bea@example.org", "cy@example.net"]
    );
}

#[test]
fn a_reply_to_address_changes_no_recipient() {
    let fixture = Fixture::new(|scripted| {
        world(scripted);
        scripted.add(
            "INBOX",
            mail(
                "Dee <dee@example.com>",
                "dee0",
                "To: person@example.com\r\nReply-To: desk@example.com\r\n",
            ),
            &[],
        );
    });
    let message = find_message(&fixture, "dee0");
    let created = fixture.person(
        "mail-replyset-create",
        json!({ "messages": [message], "sharedText": "" }),
    );
    let made = &created["data"]["replyset"];
    let id = made["id"].as_i64().unwrap();
    let reply = show(&fixture, id)["replies"][0]["reply"].as_i64().unwrap();
    let written = fixture.person(
        "mail-replyset-update",
        json!({ "replyset": id, "revision": made["revision"], "reply": reply, "text": "Hello." }),
    );
    assert_eq!(written["success"], true, "{written}");
    let set = Set {
        id,
        revision: revision(&fixture, id),
        ada: reply,
        bea: reply,
        cy: reply,
    };
    let sent = approved(&fixture, input(&set, set.revision, None));
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent_to(&fixture), ["dee@example.com"]);
}

/// Sends a set whose reply to Bea has another address stored, after `apply`
/// made its source message one the engine cannot read.
fn sends_with_its_source_unread(apply: &str) {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let path = database(&fixture);
    stored_as(&path, set.bea, "bea@example.com");
    let changed = Connection::open(&path)
        .unwrap()
        .execute(apply, [set.bea])
        .unwrap();
    assert_eq!(changed, 1);
    let sent = approved(&fixture, input(&set, set.revision, None));
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(
        sent_to(&fixture),
        ["ada@example.com", "bea@example.com", "cy@example.net"]
    );
}

#[test]
fn a_reply_with_no_source_message_still_sends() {
    sends_with_its_source_unread("UPDATE replyset_reply SET message_id = NULL WHERE id = ?1");
}

#[test]
fn a_reply_whose_source_headers_are_not_held_still_sends() {
    sends_with_its_source_unread(
        "DELETE FROM held WHERE part = 'header' AND message_id =
             (SELECT message_id FROM replyset_reply WHERE id = ?1)",
    );
}

#[test]
fn a_reply_whose_source_headers_the_file_system_refuses_still_sends() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let path = database(&fixture);
    stored_as(&path, set.bea, "bea@example.com");
    let blob: Vec<u8> = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT blob FROM held WHERE part = 'header' AND message_id =
                 (SELECT message_id FROM replyset_reply WHERE id = ?1)",
            [set.bea],
            |row| row.get(0),
        )
        .unwrap();
    let blob = BlobId::from_bytes(&blob).unwrap();
    // A directory in the file's place: every system refuses to read it.
    let hex = blob.to_hex();
    let file = fixture.directory.path().join("data").join("blobs");
    let file = file.join(&hex[..2]).join(&hex);
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    let read = fixture
        .engine
        .with_store(|store| Ok(store.log().get(blob, 1024)));
    assert!(matches!(read.unwrap(), Err(LogError::Io(_))));

    // The set's own refusals still come first.
    let stale = fixture.person(SEND, input(&set, set.revision - 1, None));
    assert_eq!(stale["error"]["code"], "PREVIEW_CHANGED", "{stale}");
    let sent = approved(&fixture, input(&set, set.revision, None));
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(
        sent_to(&fixture),
        ["ada@example.com", "bea@example.com", "cy@example.net"]
    );
}

#[test]
fn a_reply_whose_source_headers_the_log_cannot_give_still_sends() {
    sends_with_its_source_unread(
        "UPDATE held SET blob = zeroblob(32) WHERE part = 'header' AND message_id =
             (SELECT message_id FROM replyset_reply WHERE id = ?1)",
    );
}
