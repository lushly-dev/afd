//! Step F7h (the app's amendment, E7), from its second review: with two
//! reply sets each left `unknown` by a lost reply to the same people, each
//! set's refusal names its own attempt, through the registry and at the
//! terminal, and `mail-status` names each attempt's set and reply, so the
//! person never tells the two apart by their recipients.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::cli::EXIT_FAILED;
use serde_json::{Value, json};
use support::settle::{UnknownReply, names_its_attempt, unknown_reply, world};
use support::synced::Fixture;

fn two_sets(fixture: &Fixture) -> [UnknownReply; 2] {
    let first = unknown_reply(fixture);
    let second = unknown_reply(fixture);
    assert_ne!(first.outbound, second.outbound);
    [first, second]
}

#[test]
fn each_sets_refusal_names_its_own_attempt() {
    let fixture = Fixture::new(world);
    for set in two_sets(&fixture) {
        let update = fixture.person(
            "mail-replyset-update",
            json!({ "replyset": set.replyset, "revision": set.revision, "reply": set.reply, "text": "x" }),
        );
        names_its_attempt(&update, set.outbound);
        let send = fixture.person(
            "mail-replyset-send",
            json!({ "replyset": set.replyset, "revision": set.revision }),
        );
        names_its_attempt(&send, set.outbound);
    }
}

#[test]
fn the_terminal_names_each_sets_own_attempt() {
    let fixture = Fixture::new(world);
    for set in two_sets(&fixture) {
        let input = json!({ "replyset": set.replyset }).to_string();
        let (status, out, err, asked) = fixture.terminal(&["mail-replyset-send", &input], true);
        assert_eq!(status, EXIT_FAILED, "{out}{err}");
        assert!(asked.is_empty(), "{asked:?}");
        let refused: Value = serde_json::from_str(&out).unwrap();
        names_its_attempt(&refused, set.outbound);
    }
}

#[test]
fn unknown_sends_name_each_attempts_set_and_reply() {
    let fixture = Fixture::new(world);
    let sets = two_sets(&fixture);
    let status = fixture.person("mail-status", json!({}));
    let rows = status["data"]["outbound"]["unknownSends"]
        .as_array()
        .unwrap();
    for set in sets {
        let row = rows
            .iter()
            .find(|row| row["outbound"] == set.outbound)
            .unwrap();
        assert_eq!(row["kind"], "replyset", "{row}");
        assert_eq!(row["replyset"], set.replyset, "{row}");
        assert_eq!(row["reply"], set.reply, "{row}");
    }
}
