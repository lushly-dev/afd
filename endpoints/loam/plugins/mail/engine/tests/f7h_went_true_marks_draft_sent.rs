//! Step F7h (the app's amendment, E7): the person at the terminal says a
//! draft's send of unknown outcome went. The attempt and the draft are
//! `sent`, at a new revision, and `mail-status` lists it no more.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::OutboundState;
use serde_json::json;
use support::settle::{SETTLE, attempt, unknown_draft, unknown_sends, world};
use support::synced::Fixture;

#[test]
fn it_went_marks_the_attempt_and_its_draft_sent() {
    let fixture = Fixture::new(world);
    let unknown = unknown_draft(&fixture);
    assert_eq!(unknown_sends(&fixture), 1);

    let settled = fixture.person(
        SETTLE,
        json!({ "outbound": unknown.outbound, "went": true }),
    );
    assert_eq!(settled["success"], true, "{settled}");
    assert_eq!(settled["data"]["state"], "sent", "{settled}");
    assert_eq!(settled["data"]["kind"], "draft", "{settled}");
    assert_eq!(
        settled["data"]["draft"]["draft"], unknown.draft,
        "{settled}"
    );
    assert_eq!(settled["data"]["draft"]["state"], "sent", "{settled}");
    assert_eq!(
        settled["data"]["draft"]["revision"],
        unknown.revision + 1,
        "{settled}"
    );

    assert_eq!(attempt(&fixture, unknown.outbound), OutboundState::Sent);
    let shown = fixture.person("mail-draft-show", json!({ "draft": unknown.draft }));
    assert_eq!(shown["data"]["state"], "sent", "{shown}");
    assert_eq!(unknown_sends(&fixture), 0);
    // Nothing more reached the SMTP server.
    assert_eq!(fixture.smtp.received().len(), 1);
}
