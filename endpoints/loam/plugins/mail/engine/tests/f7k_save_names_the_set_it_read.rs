//! #4453 (F7k's finding 277): reply-set ids are SQLite `AUTOINCREMENT`, so
//! within one database an id names one set, but once Mail's database file is
//! replaced from outside, as with an older backup, a different set can come
//! back under an id the app has read, even at the very revision it read. A
//! save names the `createdAt` it read as well, checked in the same
//! transaction as the revision, so it never overwrites the replacement.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::json;
use support::parts::{show, world, written};
use support::synced::Fixture;

/// Puts a different set under `id` at the same revision, as a database file
/// replaced from outside can: only its `createdAt` tells it apart.
fn replace(fixture: &Fixture, id: i64) {
    replace_as(fixture, id, "open");
}

/// `replace`, the set now under `id` in `state`.
fn replace_as(fixture: &Fixture, id: i64, state: &str) {
    let database = fixture.directory.path().join("data").join("mail.sqlite3");
    let connection = rusqlite::Connection::open(database).unwrap();
    let changed = connection
        .execute(
            "UPDATE replyset SET created_at = created_at + 60000, shared_text = 'The replacement.',
                 state = ?2
             WHERE id = ?1",
            rusqlite::params![id, state],
        )
        .unwrap();
    assert_eq!(changed, 1);
}

#[test]
fn a_save_from_the_set_read_is_refused_once_another_set_has_its_id() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    let read = show(&fixture, set.id);
    let made = read["createdAt"].as_i64().unwrap();
    replace(&fixture, set.id);

    let saved = fixture.person(
        "mail-replyset-update",
        json!({
            "replyset": set.id,
            "revision": set.revision,
            "createdAt": made,
            "sharedText": "Friday instead.",
        }),
    );
    assert_eq!(saved["success"], false, "{saved}");
    assert_eq!(saved["error"]["code"], "REPLYSET_CHANGED", "{saved}");
    // The set now under the id, so a caller tells it from a revision moved on.
    assert_eq!(
        saved["error"]["details"]["createdAt"],
        made + 60000,
        "{saved}"
    );
    assert!(
        saved["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("mail-replyset-show"),
        "{saved}"
    );

    // Nothing was written: the replacement is as it was.
    let now = show(&fixture, set.id);
    assert_eq!(now["revision"], set.revision);
    assert_eq!(now["content"]["sharedText"], "The replacement.");
    assert_eq!(now["createdAt"], made + 60000);
}

#[test]
fn another_set_under_the_id_is_refused_as_that_whatever_its_state() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    let made = show(&fixture, set.id)["createdAt"].as_i64().unwrap();
    replace_as(&fixture, set.id, "sent");

    let saved = fixture.person(
        "mail-replyset-update",
        json!({
            "replyset": set.id,
            "revision": set.revision,
            "createdAt": made,
            "sharedText": "Friday instead.",
        }),
    );
    assert_eq!(saved["error"]["code"], "REPLYSET_CHANGED", "{saved}");
    assert_eq!(
        saved["error"]["details"]["createdAt"],
        made + 60000,
        "{saved}"
    );
}

#[test]
fn a_save_from_the_set_it_names_still_goes() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    let made = show(&fixture, set.id)["createdAt"].as_i64().unwrap();

    let saved = fixture.person(
        "mail-replyset-update",
        json!({
            "replyset": set.id,
            "revision": set.revision,
            "createdAt": made,
            "sharedText": "Friday instead.",
        }),
    );
    assert_eq!(saved["success"], true, "{saved}");
    let now = show(&fixture, set.id);
    assert_eq!(now["revision"], set.revision + 1);
    assert_eq!(now["content"]["sharedText"], "Friday instead.");
}

#[test]
fn a_save_without_created_at_checks_the_revision_alone() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    replace(&fixture, set.id);

    // Callers that name no `createdAt`, such as an agent's, keep the
    // revision check they had.
    let saved = fixture.person(
        "mail-replyset-update",
        json!({ "replyset": set.id, "revision": set.revision, "sharedText": "Friday instead." }),
    );
    assert_eq!(saved["success"], true, "{saved}");
}
