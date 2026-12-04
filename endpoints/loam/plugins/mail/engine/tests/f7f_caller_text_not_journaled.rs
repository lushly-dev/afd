//! Step F7f (the app's amendment, E3), from its review: a batch is a
//! mutation, so a refused one is journaled with its input. Each decision
//! declares its two keys, so any other key a caller adds is dropped before
//! the handler and the journal see it, and a decision word longer than
//! `undecided` is refused by the registry before it is journaled.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::{Value, json};
use support::batch::{BATCH, SHOW, STRANGER, decision, world};
use support::synced::Fixture;

const SECRET: &str = "SECRET_CALLER_TEXT_MUST_NOT_BE_JOURNALED";

fn journal(fixture: &Fixture) -> String {
    std::fs::read_to_string(loam_mail::journal::path(fixture.engine.home().unwrap()))
        .unwrap_or_default()
}

#[test]
fn a_key_a_caller_adds_to_a_decision_is_not_journaled() {
    let fixture = Fixture::new(world);
    let mut item = decision(STRANGER, "maybe");
    item["note"] = Value::String(SECRET.to_string());
    let input = json!({ "decisions": [item], "digest": "A".repeat(43) });

    let refused = fixture.agent("a", BATCH, input.clone());
    assert_eq!(refused["error"]["code"], "INVALID_INPUT", "{refused}");
    let shown = fixture.agent("a", SHOW, json!({ "decisions": input["decisions"] }));
    assert_eq!(shown["error"]["code"], "INVALID_INPUT", "{shown}");

    let journal = journal(&fixture);
    assert!(
        journal.contains(BATCH),
        "the refused batch is journaled: {journal}"
    );
    assert!(!journal.contains(SECRET), "{journal}");
    assert!(!journal.contains("\"note\""), "{journal}");
}

#[test]
fn a_decision_word_past_the_longest_is_refused_before_the_journal() {
    let fixture = Fixture::new(world);
    let input = json!({
        "decisions": [decision(STRANGER, SECRET)],
        "digest": "A".repeat(43),
    });

    let refused = fixture.agent("a", BATCH, input);
    assert_eq!(refused["error"]["code"], "VALIDATION_ERROR", "{refused}");
    assert!(!journal(&fixture).contains(SECRET));
}
