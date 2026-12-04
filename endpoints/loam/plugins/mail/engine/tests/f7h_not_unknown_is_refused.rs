//! Step F7h (the app's amendment, E7): only an attempt of unknown outcome is
//! settled. One already settled, one that went, and an id no attempt has
//! are `INVALID_INPUT`, pointing at `mail-status`, and nothing changes.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::OutboundState;
use serde_json::json;
use support::settle::{SEE_STATUS, SETTLE, approved, attempt, unknown_draft, world};
use support::synced::Fixture;

#[test]
fn an_attempt_not_of_unknown_outcome_is_refused() {
    let fixture = Fixture::new(world);
    let unknown = unknown_draft(&fixture);
    let settled = fixture.person(
        SETTLE,
        json!({ "outbound": unknown.outbound, "went": false }),
    );
    assert_eq!(settled["success"], true, "{settled}");
    let revision = settled["data"]["draft"]["revision"].as_i64().unwrap();

    // The same draft sent, and this time it went.
    let sent = approved(
        &fixture,
        "mail-draft-send",
        json!({ "draft": unknown.draft, "revision": revision }),
    );
    assert_eq!(sent["success"], true, "{sent}");
    let went = sent["data"]["outbound"].as_i64().unwrap();
    let after = fixture.person("mail-draft-show", json!({ "draft": unknown.draft }));

    for outbound in [unknown.outbound, went, 9_999] {
        for answer in [true, false] {
            let refused = fixture.person(SETTLE, json!({ "outbound": outbound, "went": answer }));
            assert_eq!(refused["error"]["code"], "INVALID_INPUT", "{refused}");
            assert_eq!(refused["error"]["suggestion"], SEE_STATUS, "{refused}");
        }
    }
    assert_eq!(attempt(&fixture, unknown.outbound), OutboundState::Failed);
    assert_eq!(attempt(&fixture, went), OutboundState::Sent);
    assert_eq!(
        fixture.person("mail-draft-show", json!({ "draft": unknown.draft }))["data"],
        after["data"]
    );
}
