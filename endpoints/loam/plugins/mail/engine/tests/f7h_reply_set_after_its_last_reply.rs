//! Step F7h (the app's amendment, E7), from its review: a set whose first
//! reply went and whose last outstanding reply's outcome is unknown. "It
//! went" closes the set, `sent`, and a later send submits nothing; "it did
//! not go" leaves it `partial`, both at a new revision.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::OutboundState;
use serde_json::json;
use support::settle::{SETTLE, attempt, unknown_last_reply, world};
use support::synced::Fixture;

#[test]
fn the_last_reply_that_went_closes_the_set() {
    let fixture = Fixture::new(world);
    let unknown = unknown_last_reply(&fixture);
    assert_eq!(fixture.smtp.received().len(), 2);

    let settled = fixture.person(
        SETTLE,
        json!({ "outbound": unknown.outbound, "went": true }),
    );
    assert_eq!(settled["success"], true, "{settled}");
    let set = &settled["data"]["replyset"];
    assert_eq!(set["state"], "sent", "{settled}");
    assert_eq!(set["revision"], unknown.revision + 1, "{settled}");
    assert_eq!(attempt(&fixture, unknown.outbound), OutboundState::Sent);
    let shown = fixture.person(
        "mail-replyset-show",
        json!({ "replyset": unknown.replyset }),
    );
    assert_eq!(shown["data"]["replyset"]["state"], "sent", "{shown}");

    let again = fixture.person(
        "mail-replyset-send",
        json!({ "replyset": unknown.replyset, "revision": unknown.revision + 1 }),
    );
    assert_eq!(again["error"]["code"], "INVALID_INPUT", "{again}");
    assert_eq!(fixture.smtp.received().len(), 2, "nothing was submitted");
}

#[test]
fn the_last_reply_that_did_not_go_leaves_the_set_partial() {
    let fixture = Fixture::new(world);
    let unknown = unknown_last_reply(&fixture);

    let settled = fixture.person(
        SETTLE,
        json!({ "outbound": unknown.outbound, "went": false }),
    );
    assert_eq!(settled["success"], true, "{settled}");
    let set = &settled["data"]["replyset"];
    assert_eq!(set["replyState"], "failed", "{settled}");
    assert_eq!(set["state"], "partial", "{settled}");
    assert_eq!(set["revision"], unknown.revision + 1, "{settled}");
    let shown = fixture.person(
        "mail-replyset-show",
        json!({ "replyset": unknown.replyset }),
    );
    assert_eq!(shown["data"]["replyset"]["state"], "partial", "{shown}");
    assert_eq!(
        shown["data"]["replyset"]["revision"],
        unknown.revision + 1,
        "{shown}"
    );
}
