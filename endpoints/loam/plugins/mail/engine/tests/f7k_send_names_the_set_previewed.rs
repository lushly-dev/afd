//! #4453 (F7k's findings 277 and 7 of its review): once Mail's database file
//! is replaced from outside, a different set can sit under an id the app
//! previewed, even at the very revision previewed. A send, part send, their
//! previews and `mail-replyset-show` name the `createdAt` they read as well,
//! checked with the revision, and the send's transaction checks it, so a send
//! confirmed for one set never delivers another's replies.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use afd::CommandMiddleware;
use serde_json::{Value, json};
use support::parts::{
    PART_PREVIEW, PART_SEND, PREVIEW, SEND, Set, held, sent_to, show, with_token, world, written,
};
use support::synced::Fixture;

/// Puts a different set under `id` at the same revision, as a database file
/// replaced from outside can: only its `createdAt` tells it apart.
fn replace(fixture: &Fixture, id: i64) {
    replace_in(fixture.directory.path(), id);
}

/// [`replace`], in the engine whose files are under `directory`.
fn replace_in(directory: &Path, id: i64) {
    let database = directory.join("data").join("mail.sqlite3");
    let connection = rusqlite::Connection::open(database).unwrap();
    let changed = connection
        .execute(
            "UPDATE replyset SET created_at = created_at + 60000 WHERE id = ?1",
            [id],
        )
        .unwrap();
    assert_eq!(changed, 1);
}

/// The input of a send or preview of `set`'s replies to Ada and Bea, or the
/// whole set without `part`, naming `made`.
fn named(set: &Set, made: i64, part: bool) -> Value {
    let mut input = json!({ "replyset": set.id, "revision": set.revision, "createdAt": made });
    if part {
        input["replies"] = json!([set.ada, set.bea]);
    }
    input
}

/// Asserts `refused` is the `PREVIEW_CHANGED` another set under the id gets,
/// naming the set's `createdAt` now and suggesting a read again.
fn replaced(refused: &Value, now: i64) {
    assert_eq!(refused["success"], false, "{refused}");
    assert_eq!(refused["error"]["code"], "PREVIEW_CHANGED", "{refused}");
    assert_eq!(refused["error"]["details"]["createdAt"], now, "{refused}");
    assert!(
        refused["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("mail-replyset-show"),
        "{refused}"
    );
}

#[test]
fn a_part_send_confirmed_for_the_set_previewed_sends_nothing_of_another() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    let made = show(&fixture, set.id)["createdAt"].as_i64().unwrap();
    let input = named(&set, made, true);
    let token = held(&fixture, &input);
    replace(&fixture, set.id);

    let sent = with_token(&fixture, input, &token);
    replaced(&sent, made + 60000);
    assert!(sent_to(&fixture).is_empty(), "{sent}");
    let now = show(&fixture, set.id);
    assert_eq!(now["revision"], set.revision);
    assert_eq!(now["state"], "open");
}

#[test]
fn a_whole_send_confirmed_for_the_set_previewed_sends_nothing_of_another() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    let made = show(&fixture, set.id)["createdAt"].as_i64().unwrap();
    let input = named(&set, made, false);
    let token = held(&fixture, &input);
    replace(&fixture, set.id);

    let sent = with_token(&fixture, input, &token);
    replaced(&sent, made + 60000);
    assert!(sent_to(&fixture).is_empty(), "{sent}");
}

#[test]
fn every_preview_and_show_refuses_another_set_under_the_id() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    let made = show(&fixture, set.id)["createdAt"].as_i64().unwrap();
    for (command, part) in [
        (PART_PREVIEW, true),
        (PREVIEW, false),
        ("mail-replyset-show", false),
    ] {
        let read = fixture.person(command, named(&set, made, part));
        assert_eq!(read["success"], true, "{command}: {read}");
    }
    replace(&fixture, set.id);
    for (command, part) in [
        (PART_PREVIEW, true),
        (PREVIEW, false),
        ("mail-replyset-show", false),
        (PART_SEND, true),
    ] {
        replaced(
            &fixture.person(command, named(&set, made, part)),
            made + 60000,
        );
    }
}

#[test]
fn a_send_or_preview_without_created_at_checks_the_revision_alone() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    replace(&fixture, set.id);
    // Callers that name no `createdAt`, such as an agent's, keep the
    // revision check they had.
    let preview = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "revision": set.revision, "replies": [set.ada] }),
    );
    assert_eq!(preview["success"], true, "{preview}");
    let stale = fixture.person(
        PART_PREVIEW,
        json!({ "replyset": set.id, "revision": set.revision - 1, "replies": [set.ada] }),
    );
    assert_eq!(stale["error"]["code"], "PREVIEW_CHANGED", "{stale}");
    assert!(
        stale["error"]["details"].get("createdAt").is_none(),
        "{stale}"
    );
}

/// Review of #4453's second commit, finding 22: a set replaced after every
/// check before the send's handler (the hold, the approval, the gate) is
/// refused by the send itself, which names its `createdAt` to the
/// transaction, as `PREVIEW_CHANGED` with `details.createdAt`, and nothing
/// is sent.
#[test]
fn a_set_replaced_after_every_check_is_refused_by_the_send_itself() {
    for part in [true, false] {
        let fixture = Fixture::new(world);
        let set = written(&fixture, "Thursday works.");
        let made = show(&fixture, set.id)["createdAt"].as_i64().unwrap();
        let input = named(&set, made, part);
        let token = held(&fixture, &input);
        // Innermost, so it runs after every middleware, right before the
        // handler.
        let directory: PathBuf = fixture.directory.path().to_path_buf();
        let (id, send) = (set.id, if part { PART_SEND } else { SEND });
        let hook: CommandMiddleware = Arc::new(move |name, _input, context, next| {
            if name == send && context.approval.is_some() {
                replace_in(&directory, id);
            }
            Box::pin(async move { next(context).await })
        });
        fixture.registry.add_middleware(hook);

        let sent = with_token(&fixture, input, &token);
        replaced(&sent, made + 60000);
        assert!(sent_to(&fixture).is_empty(), "{sent}");
        assert_eq!(show(&fixture, set.id)["state"], "open");
    }
}
