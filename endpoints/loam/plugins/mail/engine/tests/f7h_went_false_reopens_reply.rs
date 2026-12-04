//! Step F7h (the app's amendment, E7): the person says a reply set's reply
//! of unknown outcome did not go. The attempt is `failed`, the reply is to
//! be sent by the set's next send, and the set is open again at a new
//! revision, so the approval of the send before no longer matches.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::OutboundState;
use serde_json::json;
use support::settle::{SETTLE, approved, attempt, unknown_reply, world};
use support::synced::Fixture;

#[test]
fn it_did_not_go_reopens_the_reply_set_at_a_new_revision() {
    let fixture = Fixture::new(world);
    let unknown = unknown_reply(&fixture);

    let settled = fixture.person(
        SETTLE,
        json!({ "outbound": unknown.outbound, "went": false }),
    );
    assert_eq!(settled["success"], true, "{settled}");
    assert_eq!(settled["data"]["state"], "failed", "{settled}");
    let set = &settled["data"]["replyset"];
    assert_eq!(set["replyState"], "failed", "{settled}");
    assert_eq!(set["state"], "open", "{settled}");
    let revision = set["revision"].as_i64().unwrap();
    assert_eq!(revision, unknown.revision + 1, "{settled}");
    assert_eq!(attempt(&fixture, unknown.outbound), OutboundState::Failed);

    let stale = fixture.person(
        "mail-replyset-send",
        json!({ "replyset": unknown.replyset, "revision": unknown.revision }),
    );
    assert_eq!(stale["error"]["code"], "PREVIEW_CHANGED", "{stale}");
    assert_eq!(fixture.smtp.received().len(), 1);

    // A new send at the new revision sends both replies, under a new approval.
    let sent = approved(
        &fixture,
        "mail-replyset-send",
        json!({ "replyset": unknown.replyset, "revision": revision }),
    );
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(sent["data"]["sent"], 2, "{sent}");
}
