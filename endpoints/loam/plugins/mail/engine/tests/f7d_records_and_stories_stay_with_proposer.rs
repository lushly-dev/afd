//! Step F7d (the app's amendment, E4, Q3 (b)): records and proposed stories
//! stay with their proposer. An approver, which may dismiss any proposal or
//! sender suggestion, may not withdraw another caller's record or dismiss
//! another caller's proposed story; the person at the terminal and the
//! proposer still may.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use loam_mail::store::{TokenRole, TokenRow};
use serde_json::json;
use support::imap::World;
use support::synced::{Fixture, mail};

const APPROVER: &str = "loam";

fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.add("INBOX", mail("Ada <ada@example.org>", "r1", ""), &[]);
}

fn fixture() -> Fixture {
    let fixture = Fixture::new(world);
    fixture.engine.set_agent_tokens(vec![TokenRow {
        id: APPROVER.to_string(),
        name: "Loam".to_string(),
        hash: [0; 32],
        created_at: 0,
        role: TokenRole::Approver,
    }]);
    fixture
}

fn message(fixture: &Fixture) -> i64 {
    let found = fixture.person("mail-search", json!({ "query": "r1" }));
    found["data"]["hits"][0]["message"].as_i64().unwrap()
}

fn record(fixture: &Fixture, by: &str) -> i64 {
    let made = fixture.agent(
        by,
        "mail-record-propose",
        json!({
            "message": message(fixture),
            "type": "category",
            "fields": { "category": "travel" },
            "passages": ["Words of r1."],
        }),
    );
    assert_eq!(made["success"], true, "{made}");
    made["data"]["record"].as_i64().unwrap()
}

fn story(fixture: &Fixture, by: &str) -> i64 {
    let made = fixture.agent(
        by,
        "mail-story-propose",
        json!({
            "kind": "situation",
            "title": "A trip",
            "members": [{ "message": message(fixture), "answer": "yes", "passage": "Words of r1." }],
        }),
    );
    assert_eq!(made["success"], true, "{made}");
    made["data"]["story"].as_i64().unwrap()
}

#[test]
fn an_approver_withdraws_no_other_callers_record() {
    let fixture = fixture();
    let by_a = record(&fixture, "a");
    let by_approver = fixture.agent(APPROVER, "mail-record-withdraw", json!({ "record": by_a }));
    assert_eq!(by_approver["error"]["code"], "FORBIDDEN", "{by_approver}");
    let by_its_own = fixture.agent("a", "mail-record-withdraw", json!({ "record": by_a }));
    assert_eq!(by_its_own["success"], true, "{by_its_own}");
    // The approver's own is its own to withdraw, and the person's any.
    let own = record(&fixture, APPROVER);
    let withdrawn = fixture.agent(APPROVER, "mail-record-withdraw", json!({ "record": own }));
    assert_eq!(withdrawn["success"], true, "{withdrawn}");
    let by_b = record(&fixture, "b");
    let by_person = fixture.person("mail-record-withdraw", json!({ "record": by_b }));
    assert_eq!(by_person["success"], true, "{by_person}");
}

#[test]
fn an_approver_dismisses_no_other_callers_proposed_story() {
    let fixture = fixture();
    let by_a = story(&fixture, "a");
    let by_approver = fixture.agent(APPROVER, "mail-story-dismiss", json!({ "story": by_a }));
    assert_eq!(by_approver["error"]["code"], "FORBIDDEN", "{by_approver}");
    let by_its_own = fixture.agent("a", "mail-story-dismiss", json!({ "story": by_a }));
    assert_eq!(by_its_own["success"], true, "{by_its_own}");
    let by_b = story(&fixture, "b");
    let by_person = fixture.person("mail-story-dismiss", json!({ "story": by_b }));
    assert_eq!(by_person["success"], true, "{by_person}");
}
