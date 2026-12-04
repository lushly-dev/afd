//! Step F7f (the app's amendment, E3): the person's batch, approved after
//! its preview, records every decision and returns each with the decision
//! before and how many held messages changed class, and their total; the
//! classes really change, and the result holds nothing from mail. At the
//! terminal the command line reads the preview, fills in its digest, shows
//! each sender and asks; a decline decides nothing.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::cli::{EXIT_FAILED, EXIT_OK};
use loam_mail::store::sender_id;
use serde_json::{Value, json};
use support::batch::{
    BATCH, FRIEND, FROM_MESSAGES, NEWS, OTHER, STRANGER, approved, classes, decision, preview,
    senders_of, world,
};
use support::synced::{Fixture, assert_labelled};

fn strings(addresses: &[&str]) -> Vec<String> {
    addresses.iter().map(ToString::to_string).collect()
}

#[test]
fn an_approved_batch_records_every_decision_and_says_what_changed() {
    let fixture = Fixture::new(world);
    assert_eq!(
        senders_of(&fixture, "unknown"),
        strings(&[OTHER, STRANGER, STRANGER])
    );
    let decisions = json!([
        decision(STRANGER, "out"),
        decision(NEWS, "in"),
        decision(FRIEND, "undecided"),
    ]);
    let shown = preview(&fixture, &decisions);
    let done = approved(&fixture, &decisions);
    assert_eq!(done["success"], true, "{done}");
    assert_labelled(&done, FROM_MESSAGES);
    assert_eq!(
        done["data"],
        json!({
            "decisions": [
                { "sender": sender_id(STRANGER), "decision": "out", "previous": "undecided", "changed": 2 },
                { "sender": sender_id(NEWS), "decision": "in", "previous": "undecided", "changed": 3 },
                { "sender": sender_id(FRIEND), "decision": "undecided", "previous": "undecided", "changed": 0 },
            ],
            "changed": 5,
        })
    );
    // What the preview counted is what changed.
    for (index, item) in shown["decisions"].as_array().unwrap().iter().enumerate() {
        assert_eq!(item["changes"], done["data"]["decisions"][index]["changed"]);
    }
    assert_eq!(
        senders_of(&fixture, "blocked"),
        strings(&[STRANGER, STRANGER])
    );
    assert_eq!(
        senders_of(&fixture, "known"),
        strings(&[FRIEND, NEWS, NEWS, NEWS])
    );
    assert_eq!(senders_of(&fixture, "unknown"), strings(&[OTHER]));
    assert!(senders_of(&fixture, "bulk").is_empty());
    // The senders' decisions are the person's.
    for (address, expected) in [
        (STRANGER, json!("out")),
        (NEWS, json!("in")),
        (FRIEND, Value::Null),
    ] {
        let sender = fixture.person("mail-sender-show", json!({ "sender": sender_id(address) }));
        assert_eq!(
            sender["data"]["decision"]["decision"], expected,
            "{address}: {sender}"
        );
    }
}

#[test]
fn at_the_terminal_the_person_sees_the_preview_and_is_asked() {
    let fixture = Fixture::new(world);
    let before = classes(&fixture);
    let input =
        json!({ "decisions": [decision(STRANGER, "out"), decision(OTHER, "in")] }).to_string();

    // Declined: nothing is decided.
    let (status, _, said, asked) = fixture.terminal(&[BATCH, input.as_str()], false);
    assert_eq!(status, EXIT_FAILED, "{said}");
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert!(
        said.contains(&format!(
            "Sender {}: block it (now undecided); 2 held messages change class. You have never written to it.",
            sender_id(STRANGER)
        )),
        "{said}"
    );
    assert!(
        said.contains(&format!(
            "  Its address, as written in its mail: {STRANGER}"
        )),
        "{said}"
    );
    assert!(
        said.contains("  Its name, as written in its mail: Stranger"),
        "{said}"
    );
    assert!(
        said.contains(&format!(
            "Sender {}: screen it in, so its mail is known (now undecided); 1 held message changes class.",
            sender_id(OTHER)
        )),
        "{said}"
    );
    assert!(
        said.contains(
            "Decide on 2 senders: screen in 1 sender, so its mail is known; block 1 sender; 3 held messages change class."
        ),
        "{said}"
    );
    assert!(said.contains("Nothing was done."), "{said}");
    assert_eq!(classes(&fixture), before);

    // Approved: decided once.
    let (status, out, said, asked) = fixture.terminal(&[BATCH, input.as_str()], true);
    assert_eq!(status, EXIT_OK, "{said}");
    assert_eq!(asked.len(), 1, "{asked:?}");
    let result: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(result["data"]["changed"], 3, "{out}");
    assert_eq!(
        senders_of(&fixture, "blocked"),
        strings(&[STRANGER, STRANGER])
    );
    assert_eq!(senders_of(&fixture, "known"), strings(&[FRIEND, OTHER]));

    // A digest the person names that is not the preview's now: refused
    // before anyone is asked.
    let stale = json!({
        "decisions": [decision(STRANGER, "out")],
        "digest": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    })
    .to_string();
    let (status, out, said, asked) = fixture.terminal(&[BATCH, stale.as_str()], true);
    assert_eq!(status, EXIT_FAILED, "{said}");
    assert!(asked.is_empty(), "{asked:?}");
    assert!(out.contains("PREVIEW_CHANGED"), "{out}");
}
