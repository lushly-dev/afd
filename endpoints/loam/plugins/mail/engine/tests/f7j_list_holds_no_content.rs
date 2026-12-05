//! Step F7j (the app's amendment, E1): `mail-replyset-list` gives no
//! content: no shared text, recipient, subject or reply text, and nothing
//! in a labelled part.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::json;
use support::parts::{LIST, TEXTS, world, written};
use support::synced::Fixture;

#[test]
fn a_listed_set_carries_no_content() {
    let fixture = Fixture::new(world);
    written(&fixture, "Shared words for everyone.");
    let listed = fixture.person(LIST, json!({}));
    assert_eq!(listed["success"], true, "{listed}");
    let text = listed["data"].to_string();
    for word in [
        "Shared words",
        "ada@example.com",
        "bea@example.org",
        "cy@example.net",
        "Ada",
        "About",
        "trust",
        "content",
    ]
    .into_iter()
    .chain(TEXTS)
    {
        assert!(!text.contains(word), "`{word}` in {text}");
    }
    let set = &listed["data"]["replysets"][0];
    let mut keys: Vec<&str> = set
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "account",
            "createdAt",
            "id",
            "readyReplies",
            "revision",
            "sentReplies",
            "state",
            "story",
            "totalReplies",
            "updatedAt",
        ],
        "{listed}"
    );
}
