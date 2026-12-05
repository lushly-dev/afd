//! `knowledge-approve` and `knowledge-reject` over MCP after a login a deployer's declared
//! assurance rule proved (the auth profiles specification 6.1 and 6.3, section 12; #3953): the
//! decision is a person's, recorded in proposal version 4 as `declared` with its evidence; a
//! version 3 proposal, which cannot hold `declared`, is never decided under such a login.
use crate::relay_kit;
use crate::support;
use relay_kit::{RUNBOOK, Relay, UPDATED, accepted, asked, asks, declared_script, result, stored};
use serde_json::{Value, json};
use support::records::assert_valid;
use umbel_store::DocumentStore;

/// `decision.assurance` of a decision under [`relay_kit::declared_login`]'s rule, its `authTime`
/// aside (the login's, which the clock sets).
fn assert_declared(assurance: &Value) {
    assert_eq!(assurance["level"], "declared", "{assurance}");
    assert_eq!(assurance["method"], "person-page", "{assurance}");
    assert_eq!(assurance["namespace"], "corp", "{assurance}");
    assert_eq!(assurance["acr"], "c1", "{assurance}");
    assert!(assurance["authTime"].is_string(), "{assurance}");
    assert_eq!(
        assurance["evidence"],
        json!({ "rule": "entra-passkey", "acrClaim": "acrs", "amr": ["fido", "mfa"] }),
        "{assurance}"
    );
}

/// The decision's input, and the answer to the client's retry once the person decided `decision`
/// on the page as [`declared_script`] logs in.
async fn decided(r: &Relay, command: &str, input: Value) -> Value {
    let prompt = asked(
        &r.call("ada", "ada-agent", command, input.clone(), json!({}))
            .await,
    );
    let (_, page) = r
        .decide_scripted(&prompt.path(), declared_script("ada"), "approve")
        .await;
    assert_eq!(page.status, 200, "{}", page.text);
    r.call("ada", "ada-agent", command, input, accepted(&prompt.state))
        .await
}

#[tokio::test]
async fn a_declared_login_approves_over_mcp_and_version_4_records_it_with_its_evidence() {
    let r = Relay::start_declared().await;
    let id = r.propose("bo", "bo-agent", "k1").await;
    let ran = result(
        &decided(
            &r,
            "knowledge-approve",
            json!({ "space": "alpha", "proposal": id }),
        )
        .await,
    );
    assert_eq!(ran["success"], true, "{ran}");
    assert_eq!(ran["data"]["applied"], true, "{ran}");
    assert_eq!(r.file("alpha/handbook/runbook.md"), UPDATED);

    let body = stored(r.dir(), "alpha", &id).body;
    assert_valid("proposal.v4", &body);
    assert_eq!(body["version"], 4);
    assert_eq!(body["state"], "applied");
    let decision = &body["decision"];
    assert_eq!(decision["channel"], "mcp-elicitation", "{body}");
    assert_eq!(decision["by"], json!({ "kind": "human", "id": "corp/ada" }));
    assert_declared(&decision["assurance"]);
    // The envelope stays version 3 (section 12).
    assert_eq!(body["provenance"]["version"], 3);
}

#[tokio::test]
async fn a_declared_login_rejects_over_mcp_and_the_rejection_records_it() {
    let r = Relay::start_declared().await;
    let id = r.propose("bo", "bo-agent", "k1").await;
    let ran = result(
        &decided(
            &r,
            "knowledge-reject",
            json!({ "space": "alpha", "proposal": id, "reason": "The tag procedure did not change." }),
        )
        .await,
    );
    assert_eq!(ran["success"], true, "{ran}");
    assert_eq!(r.file("alpha/handbook/runbook.md"), RUNBOOK);

    let body = stored(r.dir(), "alpha", &id).body;
    assert_valid("proposal.v4", &body);
    assert_eq!(body["state"], "rejected");
    assert_eq!(body["decision"]["reasonSource"], "client");
    assert_declared(&body["decision"]["assurance"]);
}

#[tokio::test]
async fn a_version_3_proposal_is_never_decided_under_a_declared_rule() {
    let r = Relay::start_declared().await;
    let id = r.propose("bo", "bo-agent", "k1").await;
    // A version 3 proposal stored before the plugin wrote version 4, read as before.
    let record = stored(r.dir(), "alpha", &id);
    let mut body = record.body;
    body["version"] = json!(3);
    assert_valid("proposal.v3", &body);
    let mut envelope = record.envelope;
    envelope.content_hash = Some(
        umbel_store::ContentHash::of(umbel_store::canonical_json(&body).as_bytes()).to_string(),
    );
    umbel_store::blocking::in_blocking(|| {
        umbel_store_embedded::SqliteStore::open(
            &r.dir().join("state/spaces/alpha"),
            "alpha",
            umbel_store_embedded::StoreOptions::default(),
        )
        .unwrap()
        .put_record(
            "knowledge",
            "proposal",
            &id,
            body.clone(),
            envelope,
            umbel_store::Expect::Any,
        )
        .unwrap()
    });

    for (command, input) in [
        (
            "knowledge-approve",
            json!({ "space": "alpha", "proposal": id }),
        ),
        (
            "knowledge-reject",
            json!({ "space": "alpha", "proposal": id, "reason": "Not needed." }),
        ),
    ] {
        let answer = decided(&r, command, input).await;
        assert!(!asks(&answer), "{answer}");
        let refused = result(&answer);
        assert_eq!(refused["success"], false, "{refused}");
        assert_eq!(
            refused["error"]["code"], "PROPOSAL_STATE_INVALID",
            "{refused}"
        );
        assert_eq!(
            refused["error"]["details"]["reason"], "proposal-version",
            "{refused}"
        );
        let message = refused["error"]["message"].as_str().unwrap();
        assert!(message.contains("declared assurance rule"), "{message}");
    }
    // Nothing was written: still a pending version 3 proposal, the file as it was.
    let after = stored(r.dir(), "alpha", &id).body;
    assert_eq!(after["version"], 3);
    assert_eq!(after["state"], "pending");
    assert_eq!(after["decision"], Value::Null);
    assert_eq!(r.file("alpha/handbook/runbook.md"), RUNBOOK);

    // A login the standard rule proves still decides it, and it stays version 3.
    let input = json!({ "space": "alpha", "proposal": id });
    let prompt = asked(
        &r.call(
            "ada",
            "ada-agent",
            "knowledge-approve",
            input.clone(),
            json!({}),
        )
        .await,
    );
    let (_, page) = r.decide(&prompt.path(), "ada", "approve").await;
    assert_eq!(page.status, 200, "{}", page.text);
    let ran = result(
        &r.call(
            "ada",
            "ada-agent",
            "knowledge-approve",
            input,
            accepted(&prompt.state),
        )
        .await,
    );
    assert_eq!(ran["success"], true, "{ran}");
    let applied = stored(r.dir(), "alpha", &id).body;
    assert_valid("proposal.v3", &applied);
    assert_eq!(applied["version"], 3);
    assert_eq!(applied["state"], "applied");
    assert_eq!(applied["decision"]["assurance"]["level"], "verified");
    assert_eq!(r.file("alpha/handbook/runbook.md"), UPDATED);
}
