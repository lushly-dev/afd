//! The one proposal record version, 5 (phase 4 specification, section 2.1, D92; phase 5 sections
//! 2.4 and 7.3, D116; the auth profiles specification section 12; D259): every new proposal is
//! version 5, with `drafter`, `conflictSet`, `withdrawal` and `redacted`, `decision.channel` and,
//! on a person's decision, `decision.assurance`, and envelope version 5, each stored record valid
//! against `schemas/proposal.v5.json`. A version 5 record `umbel workspace migrate` made from a
//! version 1 or 2 one (a decision with no channel or assurance) is read, listed, previewed,
//! retried by key, decided, withdrawn and applied; a record of any other version is not read.
//! `knowledge-propose` never takes memory evidence, which needs a drafter's attestation.
use crate::support;
use afd::{Actor, ActorKind, CommandInterface};
use serde_json::{Value, json};
use support::records::{self, Draft, assert_valid};
use support::*;

const RUNBOOK: &str =
    "---\ntitle: Rolling back\ntype: runbook\n---\n# Rolling back\n\nUse the previous tag.\n";
const UPDATED: &str = "---\ntitle: Rolling back\ntype: runbook\n---\n# Rolling back\n\nUse the previous release tag, then verify.\n";
const NEW_DOC: &str =
    "---\ntitle: Canary checks\ntype: runbook\n---\n# Canary checks\n\nWatch the canary.\n";
const DRAFT_KEYS: [&str; 4] = ["drafter", "conflictSet", "withdrawal", "redacted"];

const AREA: &str = r#"
[plugins.knowledge.config.areas.handbook]
space = "main"
collection = "handbook"
"#;

fn agent_of(id: &str) -> Actor {
    Actor::new(ActorKind::Agent)
        .with_id(id)
        .with_on_behalf_of(id)
}

async fn fixture() -> Fx {
    let fx = Fx::with(&format!(
        "{CONFIG}\n[principal]\nlocal_id = \"ada\"\n{AREA}"
    ));
    fx.handbook("runbook.md", RUNBOOK);
    fx.refresh("main").await;
    fx
}

async fn hash_of(fx: &Fx, doc: &str) -> String {
    let listed = fx
        .as_actor(member(), "knowledge-list", json!({ "prefix": doc }))
        .await;
    data(&listed)["documents"][0]["contentHash"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn propose(fx: &Fx, actor: Actor, key: &str, change: Value) -> String {
    let result = fx
        .as_actor(
            actor,
            "knowledge-propose",
            json!({
                "idempotency_key": key,
                "change": change,
                "rationale": "The procedure changed in October.",
                "evidence": [{ "kind": "text", "ref": "release notes" }],
            }),
        )
        .await;
    data(&result)["proposal"]["id"].as_str().unwrap().to_owned()
}

/// `knowledge-proposal-preview` of `proposal` at the command line, where it is exposed.
async fn preview(fx: &Fx, proposal: impl serde::Serialize) -> Value {
    json_of(
        fx.call(
            human("local"),
            CommandInterface::Cli,
            "knowledge-proposal-preview",
            json!({ "proposal": proposal }),
        )
        .await,
    )
}

/// The stored body, checked against `proposal.v5.json`.
fn stored(fx: &Fx, id: &str) -> Value {
    let record = records::read(fx, id);
    assert_eq!(record.body["version"], 5, "{}", record.body);
    assert_valid("proposal.v5", &record.body);
    record.body
}

#[tokio::test]
async fn a_new_proposal_is_version_5_with_its_fields_null() {
    let fx = fixture().await;
    let base = hash_of(&fx, "handbook/runbook").await;
    let ops = [
        json!({ "op": "update", "doc": "handbook/runbook", "baseHash": base, "content": UPDATED }),
        json!({ "op": "create", "doc": "handbook/canary", "content": NEW_DOC }),
        json!({ "op": "deprecate", "doc": "handbook/runbook", "baseHash": base }),
        json!({ "op": "verify", "doc": "handbook/runbook", "baseHash": base }),
    ];
    for (n, change) in ops.into_iter().enumerate() {
        let id = propose(&fx, agent_of("ada"), &format!("k{n}"), change).await;
        let body = stored(&fx, &id);
        // Version 5 (D259): every earlier version's fields, envelope version 5.
        assert_eq!(body["version"], 5, "{body}");
        for key in DRAFT_KEYS {
            assert_eq!(body[key], Value::Null, "{key}: {body}");
        }
        let provenance = &body["provenance"];
        assert_eq!(provenance["version"], 5);
        // No token, so no chain: the library's caller is not delegated.
        assert_eq!(provenance["delegationChain"], json!([]), "{provenance}");
        for key in [
            "authority",
            "derivedFrom",
            "redactions",
            "constraints",
            "confirmation",
        ] {
            assert!(
                provenance.get(key).is_some_and(Value::is_null),
                "{key}: {provenance}"
            );
        }
        // The provenance's contentHash is the change hash, as in version 1.
        assert_eq!(provenance["contentHash"], body["changeHash"]);
        assert_eq!(body["policy"]["rule"], "person");
        // The store's envelope is the version the body nests (D36), its chain the host's.
        let envelope = records::read(&fx, &id).envelope;
        assert_eq!(envelope.version, 5);
        assert_eq!(envelope.delegation_chain, Some(Vec::new()));
        // knowledge-proposal-show reads it.
        let shown = fx
            .as_actor(
                member(),
                "knowledge-proposal-show",
                json!({ "proposal": id }),
            )
            .await;
        assert_eq!(data(&shown)["proposal"]["version"], 5, "{shown}");
        assert_eq!(data(&shown)["proposal"]["drafter"], Value::Null);
    }
}

#[tokio::test]
async fn decisions_name_their_channel_and_a_withdrawal_who_withdrew() {
    let fx = fixture().await;
    let base = hash_of(&fx, "handbook/runbook").await;
    let applied = propose(
        &fx,
        agent("x"),
        "k1",
        json!({ "op": "update", "doc": "handbook/runbook", "baseHash": base, "content": UPDATED }),
    )
    .await;
    let rejected = propose(
        &fx,
        agent("x"),
        "k2",
        json!({ "op": "create", "doc": "handbook/canary", "content": NEW_DOC }),
    )
    .await;
    let withdrawn = propose(
        &fx,
        agent("x"),
        "k3",
        json!({ "op": "create", "doc": "handbook/other", "content": NEW_DOC }),
    )
    .await;

    let result = fx
        .at_terminal("knowledge-approve", json!({ "proposal": applied }))
        .await;
    assert_eq!(data(&result)["applied"], true, "{result}");
    let body = stored(&fx, &applied);
    assert_eq!(body["state"], "applied");
    assert_eq!(body["decision"]["channel"], "terminal", "{body}");
    assert_eq!(body["decision"]["by"]["kind"], "human");
    // The decision records how the person was proven: the terminal's check (phase 5 section 7.3).
    assert_eq!(
        body["decision"]["assurance"],
        json!({ "level": "terminal", "method": "cli-terminal" }),
        "{body}"
    );
    assert_eq!(body["withdrawal"], Value::Null);
    assert_eq!(body["result"]["path"], "runbook.md");
    // Each later save keeps envelope version 5.
    assert_eq!(records::read(&fx, &applied).envelope.version, 5);

    let result = fx
        .at_terminal(
            "knowledge-reject",
            json!({ "proposal": rejected, "reason": "Not needed." }),
        )
        .await;
    assert_eq!(data(&result)["rejected"], true, "{result}");
    let body = stored(&fx, &rejected);
    assert_eq!(body["decision"]["channel"], "terminal");
    assert_eq!(body["decision"]["assurance"]["level"], "terminal");
    assert_eq!(body["decision"]["reason"], "Not needed.");

    let result = fx
        .as_actor(
            agent("x"),
            "knowledge-withdraw",
            json!({ "proposal": withdrawn }),
        )
        .await;
    assert_eq!(data(&result)["withdrawn"], true, "{result}");
    let body = stored(&fx, &withdrawn);
    assert_eq!(body["state"], "withdrawn");
    assert_eq!(
        body["withdrawal"],
        json!({ "by": "proposer", "reason": "retracted", "at": body["updatedAt"] }),
        "{body}"
    );
    assert_eq!(body["redacted"], Value::Null);
    assert_eq!(body["decision"], Value::Null);
}

#[tokio::test]
async fn a_proposal_migrated_from_version_1_is_read_and_takes_every_decision_in_version_5() {
    let fx = fixture().await;
    let base = hash_of(&fx, "handbook/runbook").await;
    let approve_me = records::from_version_1("x", "v1-approve", &base, UPDATED);
    let reject_me = records::from_version_1("x", "v1-reject", &base, UPDATED);
    let withdraw_me = records::from_version_1("x", "v1-withdraw", &base, UPDATED);
    for body in [&approve_me, &reject_me, &withdraw_me] {
        assert_valid("proposal.v5", body);
        records::seed(&fx, body);
    }
    let id = |body: &Value| body["id"].as_str().unwrap().to_owned();

    // Read, listed, previewed and retried by key: the same change returns it, another is refused.
    let shown = fx
        .as_actor(
            member(),
            "knowledge-proposal-show",
            json!({ "proposal": id(&approve_me) }),
        )
        .await;
    assert_eq!(data(&shown)["proposal"]["version"], 5, "{shown}");
    assert_eq!(data(&shown)["proposal"]["drafter"], Value::Null, "{shown}");
    let listed = fx
        .as_actor(member(), "knowledge-proposal-list", json!({}))
        .await;
    assert_eq!(data(&listed)["count"], 3, "{listed}");
    let previewed = preview(&fx, id(&approve_me)).await;
    let text = data(&previewed)["preview"].as_str().unwrap();
    assert!(text.contains(&id(&approve_me)), "{text}");
    let retry = fx
        .as_actor(
            agent("x"),
            "knowledge-propose",
            json!({
                "idempotency_key": "v1-approve",
                "change": approve_me["change"],
                "rationale": approve_me["rationale"],
                "evidence": approve_me["evidence"],
            }),
        )
        .await;
    assert_eq!(data(&retry)["created"], false, "{retry}");
    assert_eq!(data(&retry)["proposal"]["id"], approve_me["id"]);
    let reused = fx
        .as_actor(
            agent("x"),
            "knowledge-propose",
            json!({
                "idempotency_key": "v1-approve",
                "change": { "op": "update", "doc": "handbook/runbook", "baseHash": base, "content": RUNBOOK },
                "rationale": "Another change.",
                "evidence": [{ "kind": "text", "ref": "elsewhere" }],
            }),
        )
        .await;
    assert_eq!(code(&reused), "PROPOSAL_KEY_REUSED");

    // Approved and applied at a terminal, through the preview.
    let result = fx
        .at_terminal("knowledge-approve", json!({ "proposal": id(&approve_me) }))
        .await;
    assert_eq!(data(&result)["applied"], true, "{result}");
    assert_eq!(
        std::fs::read_to_string(fx.path("spaces/main/handbook/runbook.md")).unwrap(),
        UPDATED
    );
    // Rejected, and withdrawn by its proposer.
    let result = fx
        .at_terminal(
            "knowledge-reject",
            json!({ "proposal": id(&reject_me), "reason": "No." }),
        )
        .await;
    assert_eq!(data(&result)["rejected"], true, "{result}");
    let result = fx
        .as_actor(
            agent("x"),
            "knowledge-withdraw",
            json!({ "proposal": id(&withdraw_me) }),
        )
        .await;
    assert_eq!(data(&result)["withdrawn"], true, "{result}");

    // Each stays version 5 and records what version 5 records: the channel and the person's
    // assurance on a decision, who withdrew on a withdrawal.
    for (body, state) in [
        (&approve_me, "applied"),
        (&reject_me, "rejected"),
        (&withdraw_me, "withdrawn"),
    ] {
        let now = stored(&fx, &id(body));
        assert_eq!(now["state"], state);
        if state == "withdrawn" {
            assert_eq!(now["withdrawal"]["by"], "proposer", "{now}");
            assert_eq!(now["decision"], Value::Null, "{now}");
        } else {
            assert_eq!(now["decision"]["channel"], "terminal", "{now}");
            assert_eq!(now["decision"]["assurance"]["level"], "terminal", "{now}");
            assert_eq!(now["withdrawal"], Value::Null, "{now}");
        }
        assert_eq!(now["drafter"], Value::Null);
        assert_eq!(now["redacted"], Value::Null);
        assert_eq!(records::read(&fx, &id(body)).envelope.version, 5);
    }
}

#[tokio::test]
async fn a_decision_migrated_from_version_1_or_2_reads_without_its_channel_or_assurance() {
    let fx = fixture().await;
    let base = hash_of(&fx, "handbook/runbook").await;
    // As `umbel workspace migrate` leaves a rejection decided before version 2: no channel, no
    // assurance, no reason source.
    let mut from_v1 = records::from_version_1("x", "v1-rejected", &base, UPDATED);
    from_v1["state"] = json!("rejected");
    from_v1["decision"] = json!({
        "by": { "kind": "human", "id": "ada" },
        "principal": "human:ada",
        "at": "2026-01-01T01:00:00.000Z",
        "reason": "Not needed.",
        "traceId": "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
        "proposerKind": "agent",
    });
    // And one decided at a terminal before version 3: a channel, no assurance.
    let mut from_v2 = records::drafted(&Draft {
        candidate: "7d4e5f60718293041526",
        canary: "bilby",
        promoted_by: None,
        conflict_set: None,
    });
    from_v2["state"] = json!("rejected");
    from_v2["decision"] = json!({
        "by": { "kind": "human", "id": "local" },
        "principal": "human:local",
        "at": "2026-01-01T01:00:00.000Z",
        "reason": "Not now.",
        "traceId": records::RUN,
        "proposerKind": "human",
        "channel": "terminal",
    });
    for body in [&from_v1, &from_v2] {
        assert_valid("proposal.v5", body);
        records::seed(&fx, body);
    }
    for body in [&from_v1, &from_v2] {
        let shown = fx
            .as_actor(
                member(),
                "knowledge-proposal-show",
                json!({ "proposal": body["id"] }),
            )
            .await;
        let proposal = &data(&shown)["proposal"];
        assert_eq!(proposal["state"], "rejected", "{shown}");
        assert_eq!(proposal["decision"]["reason"], body["decision"]["reason"]);
        assert!(proposal["decision"].get("assurance").is_none(), "{shown}");
        assert_eq!(
            proposal["decision"].get("channel"),
            body["decision"].get("channel"),
            "{shown}"
        );
        let previewed = preview(&fx, &body["id"]).await;
        let text = data(&previewed)["preview"].as_str().unwrap();
        assert!(text.contains(body["id"].as_str().unwrap()), "{text}");
    }
    let listed = fx
        .as_actor(
            member(),
            "knowledge-proposal-list",
            json!({ "state": "rejected" }),
        )
        .await;
    assert_eq!(data(&listed)["count"], 2, "{listed}");
}

#[tokio::test]
async fn memory_evidence_needs_a_drafter_and_a_version_other_than_5_is_not_read() {
    let fx = fixture().await;
    let base = hash_of(&fx, "handbook/runbook").await;
    let refused = fx
        .as_actor(
            agent_of("ada"),
            "knowledge-propose",
            json!({
                "idempotency_key": "k-memory",
                "change": { "op": "update", "doc": "handbook/runbook", "baseHash": base, "content": UPDATED },
                "rationale": "From memory.",
                "evidence": [{ "kind": "memory", "ref": format!("{}@1", records::SOURCE_ID) }],
            }),
        )
        .await;
    assert!(
        matches!(
            code(&refused),
            "VALIDATION_ERROR" | "PROPOSAL_EVIDENCE_INVALID"
        ),
        "{refused}"
    );
    let listed = fx
        .as_actor(member(), "knowledge-proposal-list", json!({}))
        .await;
    assert_eq!(data(&listed)["count"], 0, "nothing stored: {listed}");

    // A drafted record, as the curator's batch stores, reads with its drafter; a record of any
    // version but 5, an older one `umbel workspace migrate` did not rewrite or a newer one, is
    // reported as absent.
    let drafted = records::drafted(&Draft {
        candidate: "4a1b2c3d4e5f60718293",
        canary: "quokka",
        promoted_by: None,
        conflict_set: Some("0123456789abcdef0123"),
    });
    assert_valid("proposal.v5", &drafted);
    records::seed(&fx, &drafted);
    let shown = fx
        .as_actor(
            member(),
            "knowledge-proposal-show",
            json!({ "proposal": drafted["id"] }),
        )
        .await;
    let proposal = &data(&shown)["proposal"];
    assert_eq!(proposal["drafter"], drafted["drafter"], "{shown}");
    assert_eq!(proposal["conflictSet"], "k-0123456789abcdef0123");
    assert_eq!(proposal["evidence"], drafted["evidence"]);

    // An older version is the migrator's to move; a newer one is not this host's to read.
    for (version, id, expected) in [
        (4, "p-eeeeeeeeeeeeeeeeeeee", "WORKSPACE_MIGRATION_REQUIRED"),
        (6, "p-ffffffffffffffffffff", "PROPOSAL_NOT_FOUND"),
    ] {
        let mut other = records::drafted(&Draft {
            candidate: "ffffffffffffffffffff",
            canary: "quokka",
            promoted_by: None,
            conflict_set: None,
        });
        other["version"] = json!(version);
        other["id"] = json!(id);
        records::seed(&fx, &other);
        let shown = fx
            .as_actor(
                member(),
                "knowledge-proposal-show",
                json!({ "proposal": id }),
            )
            .await;
        assert_eq!(code(&shown), expected, "version {version}: {shown}");
    }
    let listed = fx
        .as_actor(member(), "knowledge-proposal-list", json!({}))
        .await;
    assert_eq!(
        data(&listed)["count"],
        1,
        "only version 5 is listed: {listed}"
    );
}
