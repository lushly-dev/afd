//! Step F7h (the app's amendment, E7): the person says a draft's send of
//! unknown outcome did not go. The attempt is `failed` and the draft is open
//! again at a new revision, so the approval of the send before no longer
//! matches (`PREVIEW_CHANGED`) and a new send needs a new approval.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::OutboundState;
use serde_json::json;
use support::settle::{SETTLE, approved, attempt, unknown_draft, world};
use support::synced::Fixture;

#[test]
fn it_did_not_go_reopens_the_draft_at_a_new_revision() {
    let fixture = Fixture::new(world);
    let unknown = unknown_draft(&fixture);

    let settled = fixture.person(
        SETTLE,
        json!({ "outbound": unknown.outbound, "went": false }),
    );
    assert_eq!(settled["success"], true, "{settled}");
    assert_eq!(settled["data"]["state"], "failed", "{settled}");
    assert_eq!(settled["data"]["draft"]["state"], "open", "{settled}");
    let revision = settled["data"]["draft"]["revision"].as_i64().unwrap();
    assert!(revision > unknown.revision, "{settled}");
    assert_eq!(attempt(&fixture, unknown.outbound), OutboundState::Failed);
    let shown = fixture.person("mail-draft-show", json!({ "draft": unknown.draft }));
    assert_eq!(shown["data"]["state"], "open", "{shown}");
    assert_eq!(shown["data"]["revision"], revision, "{shown}");

    // The send the person approved before names its old revision: refused
    // before any hold, and nothing reaches the SMTP server.
    for old in [unknown.approved, unknown.revision] {
        let stale = fixture.person(
            "mail-draft-send",
            json!({ "draft": unknown.draft, "revision": old }),
        );
        assert_eq!(stale["error"]["code"], "PREVIEW_CHANGED", "{stale}");
        assert!(stale.pointer("/error/details/approvalToken").is_none());
    }
    assert_eq!(fixture.smtp.received().len(), 1);

    // A new send at the new revision asks the person again, then sends.
    let sent = approved(
        &fixture,
        "mail-draft-send",
        json!({ "draft": unknown.draft, "revision": revision }),
    );
    assert_eq!(sent["success"], true, "{sent}");
    assert_eq!(fixture.smtp.received().len(), 2);
}
