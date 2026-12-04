//! Step F7h (the app's amendment, E7): the person says a reply set's reply
//! of unknown outcome went. The attempt and the reply are `sent`, and the
//! set, whose other reply is not sent, is `partial` at a new revision.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::OutboundState;
use serde_json::json;
use support::settle::{SETTLE, attempt, unknown_reply, unknown_sends, world};
use support::synced::Fixture;

#[test]
fn it_went_marks_the_attempt_and_its_reply_sent() {
    let fixture = Fixture::new(world);
    let unknown = unknown_reply(&fixture);

    let settled = fixture.person(
        SETTLE,
        json!({ "outbound": unknown.outbound, "went": true }),
    );
    assert_eq!(settled["success"], true, "{settled}");
    assert_eq!(settled["data"]["kind"], "replyset", "{settled}");
    assert_eq!(settled["data"]["state"], "sent", "{settled}");
    let set = &settled["data"]["replyset"];
    assert_eq!(set["replyset"], unknown.replyset, "{settled}");
    assert_eq!(set["reply"], unknown.reply, "{settled}");
    assert_eq!(set["replyState"], "sent", "{settled}");
    assert_eq!(set["state"], "partial", "{settled}");
    assert_eq!(set["revision"], unknown.revision + 1, "{settled}");

    assert_eq!(attempt(&fixture, unknown.outbound), OutboundState::Sent);
    assert_eq!(unknown_sends(&fixture), 0);
    let shown = fixture.person(
        "mail-replyset-show",
        json!({ "replyset": unknown.replyset }),
    );
    assert_eq!(shown["data"]["replyset"]["state"], "partial", "{shown}");
    // The next send would send the other reply alone, not this one again.
    let preview = fixture.person(
        "mail-replyset-preview",
        json!({ "replyset": unknown.replyset }),
    );
    assert_eq!(preview["success"], true, "{preview}");
    assert_eq!(
        preview["data"]["replyset"]["replies"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "{preview}"
    );
}
