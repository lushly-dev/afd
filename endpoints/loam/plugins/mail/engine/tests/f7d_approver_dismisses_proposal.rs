//! Step F7d (the app's amendment, E4, Q3 (b)): an approver dismisses any
//! open proposal with `mail-operation-dismiss`, as the person at the terminal
//! does. Every other caller dismisses its own alone: an agent token, stdio's
//! one caller, a script, and an approver's token id presented anywhere but
//! over HTTP MCP as an agent. A revoked approver is an approver no longer. The
//! journal records the approver's dismissal under its token id.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use afd::{Actor, ActorKind, CommandContext, CommandInterface};
use loam_mail::store::{Policy, TokenRole, TokenRow};
use serde_json::{Value, json};
use support::imap::World;
use support::synced::{Fixture, mail};

const APPROVER: &str = "loam";
const AGENT: &str = "other";

fn world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Archive", &["\\Archive"]);
    world.add("INBOX", mail("Ada <ada@example.org>", "m1", ""), &[]);
}

/// A policy under which an agent may change nothing alone.
const NOTHING_ALONE: Policy = Policy {
    change_per_call: 0,
    trash_per_call: 0,
    trash_per_day: 0,
    ask_above: 200,
};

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
    fixture
        .engine
        .with_store(|store| store.set_policy(&NOTHING_ALONE, 1).map(|_| ()))
        .unwrap();
    fixture.engine.set_agent_tokens(vec![
        token(APPROVER, TokenRole::Approver),
        token(AGENT, TokenRole::Agent),
    ]);
    fixture
}

fn propose(fixture: &Fixture, by: &str) -> i64 {
    let found = fixture.person("mail-search", json!({ "query": "m1" }));
    let message = found["data"]["hits"][0]["message"].as_i64().unwrap();
    let made = fixture.agent(by, "mail-archive", json!({ "messages": [message] }));
    assert_eq!(made["data"]["state"], "proposed", "{made}");
    made["data"]["operation"].as_i64().unwrap()
}

fn state(fixture: &Fixture, operation: i64) -> Value {
    let shown = fixture.person("mail-operation-show", json!({ "operation": operation }));
    shown["data"]["state"].clone()
}

fn dismiss(operation: i64) -> Value {
    json!({ "operation": operation })
}

#[test]
fn an_approver_dismisses_another_callers_proposal_and_no_one_else_does() {
    let fixture = fixture();
    let by_a = propose(&fixture, "a");

    // Not the proposer and not an approver: refused, and the proposal waits.
    let by_agent = fixture.agent(AGENT, "mail-operation-dismiss", dismiss(by_a));
    assert_eq!(by_agent["error"]["code"], "FORBIDDEN", "{by_agent}");
    let by_stdio = fixture.stdio("mail-operation-dismiss", dismiss(by_a));
    assert_eq!(by_stdio["error"]["code"], "FORBIDDEN", "{by_stdio}");
    let by_script = fixture.cli("mail-operation-dismiss", dismiss(by_a));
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
        let refused = fixture.execute("mail-operation-dismiss", dismiss(by_a), context);
        assert_eq!(refused["error"]["code"], "FORBIDDEN", "{refused}");
    }
    assert_eq!(state(&fixture, by_a), "proposed");

    // The approver dismisses it.
    let by_approver = fixture.agent(APPROVER, "mail-operation-dismiss", dismiss(by_a));
    assert_eq!(by_approver["success"], true, "{by_approver}");
    assert_eq!(by_approver["data"]["state"], "dismissed", "{by_approver}");
    assert_eq!(
        by_approver["data"]["proposal"]["proposer"]["token"], "a",
        "the proposal keeps its proposer: {by_approver}"
    );
    assert_eq!(state(&fixture, by_a), "dismissed");
    let again = fixture.agent(APPROVER, "mail-operation-dismiss", dismiss(by_a));
    assert_eq!(again["error"]["code"], "PROPOSAL_NOT_OPEN", "{again}");

    // A script's proposal is the approver's too.
    let script_made = {
        let found = fixture.person("mail-search", json!({ "query": "m1" }));
        let message = found["data"]["hits"][0]["message"].as_i64().unwrap();
        let made = fixture.cli("mail-archive", json!({ "messages": [message] }));
        assert_eq!(made["data"]["state"], "proposed", "{made}");
        made["data"]["operation"].as_i64().unwrap()
    };
    let dismissed = fixture.agent(APPROVER, "mail-operation-dismiss", dismiss(script_made));
    assert_eq!(dismissed["data"]["state"], "dismissed", "{dismissed}");

    // An id with no operation stays `PROPOSAL_NOT_OPEN`, not `FORBIDDEN`.
    let none = fixture.agent(APPROVER, "mail-operation-dismiss", dismiss(999));
    assert_eq!(none["error"]["code"], "PROPOSAL_NOT_OPEN", "{none}");
}

#[test]
fn a_revoked_approver_cannot_dismiss_another_callers_proposal() {
    let fixture = fixture();
    let by_a = propose(&fixture, "a");
    fixture.engine.remove_agent_token(APPROVER);
    let refused = fixture.agent(APPROVER, "mail-operation-dismiss", dismiss(by_a));
    assert_eq!(refused["error"]["code"], "FORBIDDEN", "{refused}");
    assert_eq!(state(&fixture, by_a), "proposed");
}

#[test]
fn the_journal_records_the_approvers_dismissal_under_its_token() {
    let fixture = fixture();
    let by_a = propose(&fixture, "a");
    let refused = fixture.agent(AGENT, "mail-operation-dismiss", dismiss(by_a));
    assert_eq!(refused["error"]["code"], "FORBIDDEN", "{refused}");
    let done = fixture.agent(APPROVER, "mail-operation-dismiss", dismiss(by_a));
    assert_eq!(done["data"]["state"], "dismissed", "{done}");

    let journal =
        std::fs::read_to_string(loam_mail::journal::path(fixture.engine.home().unwrap())).unwrap();
    let entries: Vec<Value> = journal
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .filter(|entry: &Value| entry["command"] == "mail-operation-dismiss")
        .collect();
    assert_eq!(entries.len(), 2, "{journal}");
    assert_eq!(entries[0]["actor"]["id"], AGENT, "{journal}");
    assert_eq!(entries[0]["result"]["success"], false, "{journal}");
    assert_eq!(entries[0]["result"]["error"]["code"], "FORBIDDEN");
    assert_eq!(entries[1]["actor"]["kind"], "agent", "{journal}");
    assert_eq!(entries[1]["actor"]["id"], APPROVER, "{journal}");
    assert_eq!(entries[1]["input"]["operation"], by_a);
    assert_eq!(entries[1]["result"]["success"], true, "{journal}");
}
