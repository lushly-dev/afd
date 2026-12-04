//! Step F7f (the app's amendment, E3): `mail-sender-screen-batch-show` gives
//! each decision in the order asked, with the sender's decision now, how
//! many held messages would change class, how many times the person has
//! written to it, and its address and name labelled as content; and the
//! digest of all of it, the same for an unchanged batch and another for
//! another order. It is a read listed over MCP, which changes nothing.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::sender_id;
use serde_json::json;
use support::batch::{
    FRIEND, FROM_MESSAGES, NEWS, OTHER, SHOW, STRANGER, classes, decision, preview, world,
};
use support::synced::{Fixture, assert_labelled};

#[test]
fn the_preview_shows_each_decision_in_order_with_its_content_labelled() {
    let fixture = Fixture::new(world);
    let before = classes(&fixture);
    let decisions = json!([
        decision(STRANGER, "out"),
        decision(NEWS, "in"),
        decision(FRIEND, "undecided"),
    ]);
    let shown = preview(&fixture, &decisions);
    assert_labelled(&shown, FROM_MESSAGES);
    assert_eq!(
        shown["decisions"],
        json!([
            {
                "sender": sender_id(STRANGER),
                "decision": "out",
                "current": "undecided",
                "changes": 2,
                "written": 0,
                "content": { "trust": "content", "address": STRANGER, "name": "Stranger" },
            },
            {
                "sender": sender_id(NEWS),
                "decision": "in",
                "current": "undecided",
                "changes": 3,
                "written": 0,
                "content": { "trust": "content", "address": NEWS, "name": "News" },
            },
            {
                "sender": sender_id(FRIEND),
                "decision": "undecided",
                "current": "undecided",
                "changes": 0,
                "written": 1,
                "content": { "trust": "content", "address": FRIEND, "name": "Friend" },
            },
        ])
    );
    let digest = shown["digest"].as_str().unwrap();
    assert_eq!(digest.len(), 43, "{digest}");
    assert_eq!(
        shown.as_object().unwrap().len(),
        2,
        "decisions and digest alone: {shown}"
    );

    // Read again, it is the same; the digest binds the order too.
    assert_eq!(preview(&fixture, &decisions), shown);
    let reordered = preview(
        &fixture,
        &json!([
            decision(NEWS, "in"),
            decision(STRANGER, "out"),
            decision(FRIEND, "undecided"),
        ]),
    );
    assert_ne!(reordered["digest"], shown["digest"]);

    // With its digest, the preview is given; with another, PREVIEW_CHANGED.
    let checked = fixture.person(SHOW, json!({ "decisions": decisions, "digest": digest }));
    assert_eq!(checked["data"], shown, "{checked}");
    let stale = fixture.person(
        SHOW,
        json!({ "decisions": decisions, "digest": reordered["digest"] }),
    );
    assert_eq!(stale["error"]["code"], "PREVIEW_CHANGED", "{stale}");
    assert_eq!(stale["error"]["retryable"], false);
    assert_eq!(
        stale["error"]["suggestion"],
        "Read it again with mail-sender-screen-batch-show and ask the person again."
    );

    // An agent reads it over MCP; reading decides nothing.
    let by_agent = fixture.agent("a", SHOW, json!({ "decisions": decisions }));
    assert_eq!(by_agent["data"], shown, "{by_agent}");
    assert_eq!(classes(&fixture), before);

    // Taking back a decision counts what the rules without it would change.
    fixture.person(
        "mail-sender-screen",
        json!({ "sender": sender_id(OTHER), "decision": "out" }),
    );
    let back = preview(&fixture, &json!([decision(OTHER, "undecided")]));
    assert_eq!(back["decisions"][0]["current"], "out", "{back}");
    assert_eq!(back["decisions"][0]["changes"], 1, "{back}");
    let friend_out = preview(&fixture, &json!([decision(FRIEND, "out")]));
    assert_eq!(friend_out["decisions"][0]["changes"], 1, "{friend_out}");
}
