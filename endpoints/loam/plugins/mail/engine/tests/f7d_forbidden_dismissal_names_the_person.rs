//! Step F7d's review: a caller refused `FORBIDDEN` for another caller's
//! proposal or suggestion is told who can remove it, the person at the
//! terminal, so an agent knows where to send the person.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::{Policy, sender_id};
use serde_json::json;
use support::imap::World;
use support::synced::{Fixture, mail};

const STRANGER: &str = "stranger@example.biz";

fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Archive", &["\\Archive"]);
    world.add(
        "INBOX",
        mail(&format!("Stranger <{STRANGER}>"), "s1", ""),
        &[],
    );
}

#[test]
fn a_refused_dismissal_names_who_can_remove_it() {
    let fixture = Fixture::new(world);
    fixture
        .engine
        .with_store(|store| {
            store
                .set_policy(
                    &Policy {
                        change_per_call: 0,
                        trash_per_call: 0,
                        trash_per_day: 0,
                        ask_above: 200,
                    },
                    1,
                )
                .map(|_| ())
        })
        .unwrap();
    let found = fixture.person("mail-search", json!({ "query": "s1" }));
    let message = found["data"]["hits"][0]["message"].as_i64().unwrap();
    let proposed = fixture.agent("a", "mail-archive", json!({ "messages": [message] }));
    let operation = proposed["data"]["operation"].as_i64().unwrap();
    let suggested = fixture.agent(
        "a",
        "mail-sender-suggest",
        json!({ "sender": sender_id(STRANGER), "decision": "out" }),
    );
    let suggestion = suggested["data"]["suggestion"].as_i64().unwrap();

    for (name, input) in [
        ("mail-operation-dismiss", json!({ "operation": operation })),
        ("mail-sender-dismiss", json!({ "suggestion": suggestion })),
    ] {
        let refused = fixture.agent("b", name, input);
        assert_eq!(refused["error"]["code"], "FORBIDDEN", "{name}: {refused}");
        let said = refused["error"]["suggestion"].as_str().unwrap_or_default();
        assert!(
            said.contains("the person") && said.contains("terminal"),
            "{name}: {refused}"
        );
    }
}
