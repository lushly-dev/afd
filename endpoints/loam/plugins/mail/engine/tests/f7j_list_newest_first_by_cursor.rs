//! Step F7j (the app's amendment, E1): `mail-replyset-list` gives the reply
//! sets the newest first, a page at a time by `nextCursor`, each with
//! `mail-replyset-show`'s names for the same facts.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::{Value, json};
use support::parts::{LIST, approved, input, show, world, written};
use support::synced::Fixture;

/// The facts `mail-replyset-show` gives of a set, under the list's names.
fn as_shown(fixture: &Fixture, id: i64) -> Value {
    let shown = show(fixture, id);
    json!({
        "id": shown["id"],
        "revision": shown["revision"],
        "state": shown["state"],
        "account": shown["account"]["id"],
        "story": shown["story"],
        "totalReplies": shown["totalReplies"],
        "readyReplies": shown["readyReplies"],
        "sentReplies": shown["sentReplies"],
        "createdAt": shown["createdAt"],
        "updatedAt": shown["updatedAt"],
    })
}

#[test]
fn the_newest_set_comes_first_and_each_page_follows_the_last() {
    let fixture = Fixture::new(world);
    let first = written(&fixture, "");
    let second = written(&fixture, "");
    let third = written(&fixture, "");
    // One partly sent, so the counts differ from set to set.
    let sent = approved(
        &fixture,
        input(&second, second.revision, Some(&[second.bea])),
    );
    assert_eq!(sent["success"], true, "{sent}");

    let page = fixture.person(LIST, json!({ "limit": 2 }));
    assert_eq!(page["success"], true, "{page}");
    let sets = page["data"]["replysets"].as_array().unwrap();
    assert_eq!(sets.len(), 2, "{page}");
    assert_eq!(sets[0], as_shown(&fixture, third.id), "{page}");
    assert_eq!(sets[1], as_shown(&fixture, second.id), "{page}");
    assert_eq!(sets[1]["state"], "partial", "{page}");
    assert_eq!(sets[1]["sentReplies"], 1, "{page}");
    assert_eq!(sets[1]["readyReplies"], 3, "{page}");
    assert_eq!(sets[1]["totalReplies"], 3, "{page}");
    let cursor = page["data"]["nextCursor"].as_str().unwrap().to_string();
    assert_eq!(
        cursor,
        format!("{}.{}", sets[1]["createdAt"], second.id),
        "{page}"
    );

    let rest = fixture.person(LIST, json!({ "limit": 2, "cursor": cursor }));
    assert_eq!(rest["success"], true, "{rest}");
    let sets = rest["data"]["replysets"].as_array().unwrap();
    assert_eq!(sets.len(), 1, "{rest}");
    assert_eq!(sets[0], as_shown(&fixture, first.id), "{rest}");
    assert_eq!(rest["data"]["nextCursor"], Value::Null, "{rest}");

    // Without a limit, every set on one page.
    let all = fixture.person(LIST, json!({}));
    let ids: Vec<i64> = all["data"]["replysets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|set| set["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, [third.id, second.id, first.id], "{all}");
    assert_eq!(all["data"]["nextCursor"], Value::Null, "{all}");
}

#[test]
fn no_sets_is_an_empty_page() {
    let fixture = Fixture::new(world);
    let listed = fixture.person(LIST, json!({}));
    assert_eq!(listed["success"], true, "{listed}");
    assert_eq!(
        listed["data"],
        json!({ "replysets": [], "nextCursor": null }),
        "{listed}"
    );
}
