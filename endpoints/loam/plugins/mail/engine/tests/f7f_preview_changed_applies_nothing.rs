//! Step F7f (the app's amendment, E3): when a sender of the batch changes
//! between the preview and the batch, the batch is `PREVIEW_CHANGED`: before
//! its hold when the change came first, and after the person's approval
//! when it came between the hold and the release. Either way nothing is
//! decided, not even the senders that did not change.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::sender_id;
use serde_json::json;
use support::batch::{
    BATCH, NEWS, OTHER, STRANGER, classes, decision, held, person_approving, preview, world,
};
use support::synced::{Fixture, mail};

#[test]
fn a_sender_changed_since_the_preview_leaves_every_decision_unmade() {
    let fixture = Fixture::new(world);
    let decisions = json!([decision(STRANGER, "out"), decision(NEWS, "in")]);
    let digest = preview(&fixture, &decisions)["digest"].clone();
    let input = json!({ "decisions": decisions, "digest": digest });

    // The person decides on one of them at the terminal after the preview.
    fixture.person(
        "mail-sender-screen",
        json!({ "sender": sender_id(NEWS), "decision": "out" }),
    );
    let before = classes(&fixture);
    let refused = fixture.person(BATCH, input.clone());
    assert_eq!(refused["error"]["code"], "PREVIEW_CHANGED", "{refused}");
    assert!(
        refused["error"].get("details").is_none(),
        "refused before its hold: {refused}"
    );
    assert_eq!(classes(&fixture), before);

    // Held and approved against a preview that then changes.
    let decisions = json!([decision(STRANGER, "out"), decision(OTHER, "in")]);
    let digest = preview(&fixture, &decisions)["digest"].clone();
    let input = json!({ "decisions": decisions, "digest": digest });
    let token = held(&fixture, &input);
    fixture.person(
        "mail-sender-screen",
        json!({ "sender": sender_id(OTHER), "decision": "out" }),
    );
    let before = classes(&fixture);
    let released = fixture.execute(BATCH, input, person_approving(&token));
    assert_eq!(released["error"]["code"], "PREVIEW_CHANGED", "{released}");
    assert_eq!(classes(&fixture), before, "the stranger was not blocked");
}

#[test]
fn new_mail_from_a_sender_of_the_batch_changes_its_preview() {
    let fixture = Fixture::new(world);
    let decisions = json!([decision(STRANGER, "out"), decision(OTHER, "out")]);
    let digest = preview(&fixture, &decisions)["digest"].clone();
    let input = json!({ "decisions": decisions, "digest": digest });
    let token = held(&fixture, &input);

    // Mail arrives from the stranger: one more held message would change.
    fixture.server.world().add(
        "INBOX",
        mail(&format!("Stranger <{STRANGER}>"), "s9", ""),
        &[],
    );
    fixture.sync();
    let now = preview(&fixture, &decisions);
    assert_eq!(now["decisions"][0]["changes"], 3, "{now}");
    let before = classes(&fixture);
    let released = fixture.execute(BATCH, input, person_approving(&token));
    assert_eq!(released["error"]["code"], "PREVIEW_CHANGED", "{released}");
    assert_eq!(classes(&fixture), before);
}
