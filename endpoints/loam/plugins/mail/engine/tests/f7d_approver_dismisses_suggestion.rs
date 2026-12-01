//! Step F7d (the app's amendment, E4, Q3 (b)): an approver dismisses any
//! open sender suggestion with `mail-sender-dismiss`, as the person at the
//! terminal does. Every other caller dismisses its own alone: an agent token,
//! stdio's one caller, a script, and an approver's token id presented anywhere
//! but over HTTP MCP as an agent. A revoked approver is an approver no longer.
//! The journal records the approver's dismissal under its token id, and the
//! dismissal changes no class.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use afd::{Actor, ActorKind, CommandContext, CommandInterface};
use loam_mail::store::{TokenRole, TokenRow, sender_id};
use serde_json::{Value, json};
use support::imap::World;
use support::synced::{Fixture, mail};

const APPROVER: &str = "loam";
const AGENT: &str = "other";
const STRANGER: &str = "stranger@example.biz";

fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.add(
        "INBOX",
        mail(&format!("Stranger <{STRANGER}>"), "s1", ""),
        &[],
    );
}

fn token(id: &str, role: TokenRole) -> TokenRow {
    TokenRow {
        id: id.to_string(),
        name: id.to_string(),
        hash: [0; 32],
        created_at: 0,
        role,
    }
}

fn fixture() -> Fixture {
    let fixture = Fixture::new(world);
    fixture.engine.set_agent_tokens(vec![
        token(APPROVER, TokenRole::Approver),
        token(AGENT, TokenRole::Agent),
    ]);
    fixture
}

fn suggest(fixture: &Fixture, by: &str) -> i64 {
    let made = fixture.agent(
        by,
        "mail-sender-suggest",
        json!({ "sender": sender_id(STRANGER), "decision": "out" }),
    );
    assert_eq!(made["success"], true, "{made}");
    made["data"]["suggestion"].as_i64().unwrap()
}

/// The open suggestions' ids for the stranger.
fn open(fixture: &Fixture) -> Vec<i64> {
    let shown = fixture.person("mail-sender-show", json!({ "sender": sender_id(STRANGER) }));
    assert_eq!(shown["success"], true, "{shown}");
    shown["data"]["suggestions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["state"] == "open")
        .map(|row| row["suggestion"].as_i64().unwrap())
        .collect()
}

fn dismiss(suggestion: i64) -> Value {
    json!({ "suggestion": suggestion })
}

#[test]
fn an_approver_dismisses_another_callers_suggestion_and_no_one_else_does() {
    let fixture = fixture();
    let by_a = suggest(&fixture, "a");

    // Not the proposer and not an approver: refused, and it stays open.
    let by_agent = fixture.agent(AGENT, "mail-sender-dismiss", dismiss(by_a));
    assert_eq!(by_agent["error"]["code"], "FORBIDDEN", "{by_agent}");
    let by_stdio = fixture.stdio("mail-sender-dismiss", dismiss(by_a));
    assert_eq!(by_stdio["error"]["code"], "FORBIDDEN", "{by_stdio}");
    let by_script = fixture.cli("mail-sender-dismiss", dismiss(by_a));
    assert_eq!(by_script["error"]["code"], "FORBIDDEN", "{by_script}");
    // The approver's token id is an approver over MCP as an agent alone.
    for context in [
        CommandContext::new()
            .with_interface(CommandInterface::Cli)
            .with_actor(Actor::new(ActorKind::Agent).with_id(APPROVER)),
        CommandContext::new()
            .with_interface(CommandInterface::Mcp)
            .with_actor(Actor::new(ActorKind::Script).with_id(APPROVER)),
        CommandContext::new()
            .with_interface(CommandInterface::Mcp)
            .with_actor(Actor::new(ActorKind::Human).with_id(APPROVER)),
    ] {
        let refused = fixture.execute("mail-sender-dismiss", dismiss(by_a), context);
        assert_eq!(refused["error"]["code"], "FORBIDDEN", "{refused}");
    }
    assert_eq!(open(&fixture), [by_a]);

    // The approver dismisses it, and no class changes.
    let unknown_before = fixture.person("mail-message-list", json!({ "class": "unknown" }));
    let by_approver = fixture.agent(APPROVER, "mail-sender-dismiss", dismiss(by_a));
    assert_eq!(by_approver["success"], true, "{by_approver}");
    assert_eq!(by_approver["data"]["state"], "dismissed", "{by_approver}");
    let row = fixture
        .engine
        .with_store(|store| store.suggestion(by_a))
        .unwrap()
        .unwrap();
    assert_eq!(
        row.proposer.kind, "agent",
        "the suggestion keeps its proposer"
    );
    assert_eq!(row.proposer.id.as_deref(), Some("a"));
    assert!(open(&fixture).is_empty());
    let unknown_after = fixture.person("mail-message-list", json!({ "class": "unknown" }));
    assert_eq!(
        unknown_before["data"]["messages"], unknown_after["data"]["messages"],
        "dismissing decides nothing"
    );
    let again = fixture.agent(APPROVER, "mail-sender-dismiss", dismiss(by_a));
    assert_eq!(again["error"]["code"], "PROPOSAL_NOT_OPEN", "{again}");
    let none = fixture.agent(APPROVER, "mail-sender-dismiss", dismiss(999));
    assert_eq!(none["error"]["code"], "PROPOSAL_NOT_OPEN", "{none}");

    // A script's suggestion is the approver's too.
    let made = fixture.cli(
        "mail-sender-suggest",
        json!({ "sender": sender_id(STRANGER), "decision": "in" }),
    );
    let by_script = made["data"]["suggestion"].as_i64().unwrap();
    let dismissed = fixture.agent(APPROVER, "mail-sender-dismiss", dismiss(by_script));
    assert_eq!(dismissed["data"]["state"], "dismissed", "{dismissed}");
}

#[test]
fn a_revoked_approver_cannot_dismiss_another_callers_suggestion() {
    let fixture = fixture();
    let by_a = suggest(&fixture, "a");
    fixture.engine.remove_agent_token(APPROVER);
    let refused = fixture.agent(APPROVER, "mail-sender-dismiss", dismiss(by_a));
    assert_eq!(refused["error"]["code"], "FORBIDDEN", "{refused}");
    assert_eq!(open(&fixture), [by_a]);
}

#[test]
fn the_journal_records_the_approvers_dismissal_under_its_token() {
    let fixture = fixture();
    let by_a = suggest(&fixture, "a");
    let refused = fixture.agent(AGENT, "mail-sender-dismiss", dismiss(by_a));
    assert_eq!(refused["error"]["code"], "FORBIDDEN", "{refused}");
    let done = fixture.agent(APPROVER, "mail-sender-dismiss", dismiss(by_a));
    assert_eq!(done["data"]["state"], "dismissed", "{done}");

    let journal =
        std::fs::read_to_string(loam_mail::journal::path(fixture.engine.home().unwrap())).unwrap();
    let entries: Vec<Value> = journal
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .filter(|entry: &Value| entry["command"] == "mail-sender-dismiss")
        .collect();
    assert_eq!(entries.len(), 2, "{journal}");
    assert_eq!(entries[0]["actor"]["id"], AGENT, "{journal}");
    assert_eq!(entries[0]["result"]["error"]["code"], "FORBIDDEN");
    assert_eq!(entries[1]["actor"]["kind"], "agent", "{journal}");
    assert_eq!(entries[1]["actor"]["id"], APPROVER, "{journal}");
    assert_eq!(entries[1]["input"]["suggestion"], by_a);
    assert_eq!(entries[1]["result"]["success"], true, "{journal}");
}
