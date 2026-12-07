//! Step F7k (V9's Cancel this send, the owner's revision fencing): saving a
//! set's shared text unchanged through `mail-replyset-update` still raises its
//! revision, so a part send held at the old revision is refused with
//! `PREVIEW_CHANGED` and sends nothing. V9's Cancel is exactly that save: an
//! engine that skipped an unchanged write would leave Loam's question live
//! while V9 says it was cancelled (F7k re-check 11, finding 85).

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::json;
use support::parts::{
    held, input, reply_state, revision, sent_to, show, with_token, world, written,
};
use support::synced::Fixture;

#[test]
fn saving_the_shared_text_unchanged_fences_a_held_part_send() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "Thursday works.");
    let named = input(&set, set.revision, Some(&[set.ada]));
    let token = held(&fixture, &named);

    // Cancel this send: the shared text saved again as it is.
    let shared = show(&fixture, set.id)["content"]["sharedText"].clone();
    assert_eq!(shared, "Thursday works.");
    let saved = fixture.person(
        "mail-replyset-update",
        json!({ "replyset": set.id, "revision": set.revision, "sharedText": shared }),
    );
    assert_eq!(saved["success"], true, "{saved}");
    assert!(revision(&fixture, set.id) > set.revision);
    assert_eq!(
        show(&fixture, set.id)["content"]["sharedText"],
        "Thursday works."
    );

    // The send approved at the old revision now sends nothing.
    let sent = with_token(&fixture, named, &token);
    assert_eq!(sent["error"]["code"], "PREVIEW_CHANGED", "{sent}");
    assert!(sent_to(&fixture).is_empty());
    assert_eq!(reply_state(&fixture, set.id, set.ada), "open");
}
