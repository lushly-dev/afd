//! Step F7f (the app's amendment, E3): a batch is undone by a batch of each
//! sender's `previous`, which puts every class back as it was.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::{Value, json};
use support::batch::{FRIEND, NEWS, OTHER, STRANGER, approved, classes, decision, world};
use support::synced::Fixture;

#[test]
fn a_batch_of_each_previous_undoes_a_batch() {
    let fixture = Fixture::new(world);
    // A decision already made, which the batch changes and the undo puts back.
    let screened = fixture.person(
        "mail-sender-screen",
        json!({ "sender": loam_mail::store::sender_id(OTHER), "decision": "in" }),
    );
    assert_eq!(screened["success"], true, "{screened}");
    let before = classes(&fixture);

    let done = approved(
        &fixture,
        &json!([
            decision(STRANGER, "in"),
            decision(NEWS, "out"),
            decision(OTHER, "out"),
            decision(FRIEND, "out"),
        ]),
    );
    assert_eq!(done["success"], true, "{done}");
    assert_eq!(done["data"]["decisions"][2]["previous"], "in", "{done}");
    assert_eq!(done["data"]["changed"], 2 + 3 + 1 + 1, "{done}");
    assert_ne!(classes(&fixture), before);

    let undo: Vec<Value> = done["data"]["decisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| json!({ "sender": item["sender"], "decision": item["previous"] }))
        .collect();
    let undone = approved(&fixture, &json!(undo));
    assert_eq!(undone["success"], true, "{undone}");
    assert_eq!(
        undone["data"]["changed"], done["data"]["changed"],
        "{undone}"
    );
    let previous: Vec<&Value> = undone["data"]["decisions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| &item["previous"])
        .collect();
    assert_eq!(
        previous,
        [&json!("in"), &json!("out"), &json!("out"), &json!("out")]
    );
    assert_eq!(classes(&fixture), before);
}
