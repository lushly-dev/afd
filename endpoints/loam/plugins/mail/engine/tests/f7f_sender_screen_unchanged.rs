//! Step F7f (the app's amendment, E3): `mail-sender-screen` stays the
//! terminal's as it was — exposed to the command line alone, with no
//! approval policy, taking a sender or a typed address and `mine` — and
//! gives the same result. The batch beside it is released over MCP and held
//! every time; its preview is a read.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use afd::{ApprovalPolicy, ExposeOptions};
use loam_mail::rules::RELEASED_OVER_MCP;
use loam_mail::store::sender_id;
use serde_json::json;
use support::batch::{BATCH, SHOW, STRANGER, world};
use support::synced::Fixture;

#[test]
fn mail_sender_screen_is_the_terminals_as_it_was() {
    let fixture = Fixture::new(world);
    let screen = fixture.registry.get("mail-sender-screen").unwrap();
    assert_eq!(screen.mutation, Some(true));
    assert_ne!(screen.destructive, Some(true));
    assert!(screen.approval.is_none());
    assert_eq!(
        serde_json::to_value(&screen.expose).unwrap(),
        serde_json::to_value(
            ExposeOptions::new()
                .with_cli(true)
                .with_agent(false)
                .with_palette(false)
        )
        .unwrap()
    );
    assert!(!RELEASED_OVER_MCP.contains(&"mail-sender-screen"));

    let stranger = sender_id(STRANGER);
    let screened = fixture.person(
        "mail-sender-screen",
        json!({ "sender": stranger, "decision": "out" }),
    );
    assert_eq!(
        screened["data"],
        json!({ "sender": stranger, "decision": "out", "previous": "undecided", "changed": 2 })
    );
    let mine = fixture.person(
        "mail-sender-screen",
        json!({ "address": "Someone@Example.com", "decision": "mine" }),
    );
    assert_eq!(mine["success"], true, "{mine}");
    let own = fixture.person(
        "mail-sender-screen",
        json!({ "address": "person@example.com", "decision": "in" }),
    );
    assert_eq!(own["error"]["code"], "INVALID_INPUT", "{own}");
    assert_eq!(
        own["error"]["suggestion"],
        "Screen a stranger's address; your own mail is never screened."
    );
    let by_agent = fixture.agent(
        "a",
        "mail-sender-screen",
        json!({ "sender": stranger, "decision": "in" }),
    );
    assert_eq!(by_agent["success"], false, "{by_agent}");
    let by_script = fixture.cli(
        "mail-sender-screen",
        json!({ "sender": stranger, "decision": "in" }),
    );
    assert_eq!(by_script["error"]["code"], "PERSON_REQUIRED", "{by_script}");
}

#[test]
fn the_batch_is_released_and_held_and_its_preview_is_a_read() {
    let fixture = Fixture::new(world);
    let batch = fixture.registry.get(BATCH).unwrap();
    assert_eq!(batch.mutation, Some(true));
    assert_ne!(batch.destructive, Some(true), "undone by its `previous`");
    assert!(matches!(batch.approval, Some(ApprovalPolicy::Required)));
    assert!(RELEASED_OVER_MCP.contains(&BATCH));
    assert_eq!(
        serde_json::to_value(&batch.expose).unwrap(),
        serde_json::to_value(
            ExposeOptions::new()
                .with_cli(true)
                .with_mcp(true)
                .with_agent(false)
                .with_palette(false)
        )
        .unwrap()
    );
    let show = fixture.registry.get(SHOW).unwrap();
    assert!(!show.is_mutation());
    assert!(show.approval.is_none());
    assert_eq!(
        serde_json::to_value(&show.expose).unwrap(),
        serde_json::to_value(ExposeOptions::new().with_cli(true).with_mcp(true)).unwrap()
    );
}
