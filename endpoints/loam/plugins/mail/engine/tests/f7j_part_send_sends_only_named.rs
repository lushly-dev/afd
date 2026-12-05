//! Step F7j (the app's amendment, E2): `mail-replyset-part-send` sends the
//! replies it names and no other.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use support::parts::{
    PART_SEND, SEND, approved, input, reply_state, sent_to, world, written, written_of,
};
use support::synced::Fixture;

#[test]
fn a_part_send_sends_the_named_replies_alone() {
    let fixture = Fixture::new(world);
    let set = written(&fixture, "");
    let sent = approved(&fixture, input(&set, set.revision, Some(&[set.bea])));
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent_to(&fixture), ["bea@example.org"]);
    let data = &sent["data"];
    assert_eq!(data["sent"], 1, "{sent}");
    assert_eq!(data["total"], 3, "{sent}");
    assert_eq!(data["replies"].as_array().unwrap().len(), 1, "{sent}");
    assert_eq!(data["replies"][0]["reply"], set.bea, "{sent}");
    assert_eq!(data["replies"][0]["state"], "sent", "{sent}");
    assert_eq!(data["revision"], set.revision + 1, "{sent}");
    assert_eq!(reply_state(&fixture, set.id, set.ada), "open");
    assert_eq!(reply_state(&fixture, set.id, set.bea), "sent");
    assert_eq!(reply_state(&fixture, set.id, set.cy), "open");
}

#[test]
fn a_reply_not_named_needs_no_text() {
    let fixture = Fixture::new(world);
    // Ada's and Bea's replies written, Cy's not yet.
    let set = written_of(&fixture, "", 2);
    let whole = fixture.person(SEND, input(&set, set.revision, None));
    assert_eq!(whole["error"]["code"], "REPLYSET_INCOMPLETE", "{whole}");
    let with_cy = fixture.person(
        PART_SEND,
        input(&set, set.revision, Some(&[set.ada, set.cy])),
    );
    assert_eq!(with_cy["error"]["code"], "REPLYSET_INCOMPLETE", "{with_cy}");
    assert!(sent_to(&fixture).is_empty());

    let sent = approved(
        &fixture,
        input(&set, set.revision, Some(&[set.ada, set.bea])),
    );
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent_to(&fixture), ["ada@example.com", "bea@example.org"]);
    assert_eq!(sent["data"]["state"], "partial", "{sent}");
}
