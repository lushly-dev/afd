//! #4453, review of its second commit, finding 15: another set under an id
//! is refused with `PREVIEW_CHANGED` by a send, its preview and
//! `mail-replyset-show` alike, but in words that fit each. A send's says
//! nothing was sent; a read's, which sends nothing, says only which set now
//! has the id; and a part command's suggestion names
//! `mail-replyset-part-preview`, as its other `PREVIEW_CHANGED` does.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::{Value, json};
use support::parts::{PART_PREVIEW, PART_SEND, PREVIEW, SEND, show, world, written};
use support::synced::Fixture;

/// The refusal of `command`, naming `set`'s revision and the `createdAt` it
/// had before another set took its id, as a database file replaced from
/// outside can put there.
fn refused(command: &str, part: bool) -> Value {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    let made = show(&fixture, set.id)["createdAt"].as_i64().unwrap();
    let database = fixture.directory.path().join("data").join("mail.sqlite3");
    rusqlite::Connection::open(database)
        .unwrap()
        .execute(
            "UPDATE replyset SET created_at = created_at + 60000 WHERE id = ?1",
            [set.id],
        )
        .unwrap();
    let mut input = json!({ "replyset": set.id, "revision": set.revision, "createdAt": made });
    if part {
        input["replies"] = json!([set.ada]);
    }
    let refused = fixture.person(command, input);
    assert_eq!(refused["error"]["code"], "PREVIEW_CHANGED", "{refused}");
    assert_eq!(refused["error"]["details"]["createdAt"], made + 60000);
    refused
}

fn said(refused: &Value, key: &str) -> String {
    refused["error"][key].as_str().unwrap().to_string()
}

#[test]
fn a_read_of_another_set_says_nothing_of_a_send() {
    for (command, part) in [
        ("mail-replyset-show", false),
        (PREVIEW, false),
        (PART_PREVIEW, true),
    ] {
        let read = refused(command, part);
        let message = said(&read, "message");
        assert!(message.contains("not the set named by createdAt"), "{read}");
        assert!(!message.contains("sent"), "{read}");
        assert!(!message.contains("previewed"), "{read}");
    }
}

#[test]
fn a_send_of_another_set_says_nothing_was_sent() {
    for (command, part) in [(SEND, false), (PART_SEND, true)] {
        let sent = refused(command, part);
        assert!(
            said(&sent, "message").contains("Nothing was sent"),
            "{sent}"
        );
    }
}

#[test]
fn a_part_command_of_another_set_suggests_the_part_preview() {
    for command in [PART_PREVIEW, PART_SEND] {
        let part = refused(command, true);
        let suggestion = said(&part, "suggestion");
        assert!(suggestion.contains("mail-replyset-part-preview"), "{part}");
        assert!(suggestion.contains("mail-replyset-show"), "{part}");
    }
    let whole = refused(PREVIEW, false);
    assert!(
        !said(&whole, "suggestion").contains("part-preview"),
        "{whole}"
    );
}
