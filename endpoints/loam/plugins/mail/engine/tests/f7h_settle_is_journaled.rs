//! Step F7h (the app's amendment, E7): settling is a mutation, so the
//! journal keeps it as it keeps every other, with its input, who called and
//! its outcome; and a caller refused `FORBIDDEN` is journaled too. Neither
//! entry holds anything from mail.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::{Value, json};
use support::settle::{SETTLE, unknown_draft, world};
use support::synced::Fixture;

fn entries(fixture: &Fixture) -> Vec<Value> {
    std::fs::read_to_string(loam_mail::journal::path(fixture.engine.home().unwrap()))
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .filter(|entry: &Value| entry["command"] == SETTLE)
        .collect()
}

#[test]
fn a_settle_and_a_refused_one_are_journaled() {
    let fixture = Fixture::new(world);
    let unknown = unknown_draft(&fixture);
    let input = json!({ "outbound": unknown.outbound, "went": true });

    let refused = fixture.agent("tok_a", SETTLE, input.clone());
    assert_eq!(refused["error"]["code"], "FORBIDDEN", "{refused}");
    let settled = fixture.person(SETTLE, input.clone());
    assert_eq!(settled["success"], true, "{settled}");

    let entries = entries(&fixture);
    assert_eq!(entries.len(), 2, "{entries:?}");
    let (first, second) = (&entries[0], &entries[1]);
    assert_eq!(first["input"], input, "{first}");
    assert_eq!(first["result"]["success"], false, "{first}");
    assert_eq!(first["result"]["error"]["code"], "FORBIDDEN", "{first}");
    assert_eq!(second["input"], input, "{second}");
    assert_eq!(second["result"]["success"], true, "{second}");
    assert_eq!(second["result"]["data"]["state"], "sent", "{second}");
    assert_eq!(second["result"]["data"]["draft"]["draft"], unknown.draft);
    // Nothing from the draft or its mail.
    let text = serde_json::to_string(&entries).unwrap();
    for word in ["ada@example.com", "Words.", "\"Hi\""] {
        assert!(!text.contains(word), "{word}: {text}");
    }
}
