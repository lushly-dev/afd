//! `knowledge-approve` and `knowledge-reject` over MCP after a login a deployer's declared
//! assurance rule proved (the auth profiles specification 6.1 and 6.3, section 12; #3953): the
//! decision is a person's, recorded in proposal version 5 as `declared` with its evidence, on any
//! version 5 proposal, one `umbel workspace migrate` rewrote from version 3 included; a record of
//! another version is not read, so never decided.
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
async fn a_declared_login_approves_over_mcp_and_version_5_records_it_with_its_evidence() {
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
    assert_valid("proposal.v5", &body);
    assert_eq!(body["version"], 5);
    assert_eq!(body["state"], "applied");
    let decision = &body["decision"];
    assert_eq!(decision["channel"], "mcp-elicitation", "{body}");
    assert_eq!(decision["by"], json!({ "kind": "human", "id": "corp/ada" }));
    assert_declared(&decision["assurance"]);
    // The envelope is version 5 (D259); it never carries the confirmation.
    assert_eq!(body["provenance"]["version"], 5);
    assert_eq!(body["provenance"]["confirmation"], Value::Null);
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
    assert_valid("proposal.v5", &body);
    assert_eq!(body["state"], "rejected");
    assert_eq!(body["decision"]["reasonSource"], "client");
    assert_declared(&body["decision"]["assurance"]);
}

/// Rewrite proposal `id` in `alpha` to `body`, as a library embedder can (D14).
fn put(r: &Relay, id: &str, body: &Value, envelope: &umbel_store::Envelope) {
    let mut envelope = envelope.clone();
    envelope.content_hash = Some(
        umbel_store::ContentHash::of(umbel_store::canonical_json(body).as_bytes()).to_string(),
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
            id,
            body.clone(),
            envelope,
            umbel_store::Expect::Any,
        )
        .unwrap()
    });
}

#[tokio::test]
async fn a_version_3_record_is_not_decided_and_once_migrated_to_version_5_is_under_a_declared_rule()
{
    let r = Relay::start_declared().await;
    let id = r.propose("bo", "bo-agent", "k1").await;
    let record = stored(r.dir(), "alpha", &id);
    let migrated = record.body.clone();
    // A version 3 record `umbel workspace migrate` has not rewritten: not read, so not decided,
    // and the answer names the migrator.
    let mut old = record.body.clone();
    old["version"] = json!(3);
    put(&r, &id, &old, &record.envelope);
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
        let answer = r.call("ada", "ada-agent", command, input, json!({})).await;
        assert!(!asks(&answer), "{answer}");
        let refused = result(&answer);
        assert_eq!(refused["success"], false, "{refused}");
        assert_eq!(
            refused["error"]["code"], "WORKSPACE_MIGRATION_REQUIRED",
            "{refused}"
        );
        assert!(
            refused["error"]["suggestion"]
                .as_str()
                .unwrap()
                .contains("umbel workspace migrate"),
            "{refused}"
        );
    }
    // Nothing was written: still the pending version 3 record, the file as it was.
    let after = stored(r.dir(), "alpha", &id).body;
    assert_eq!(after, old);
    assert_eq!(r.file("alpha/handbook/runbook.md"), RUNBOOK);

    // Rewritten to version 5, as `umbel workspace migrate` leaves it, a login the declared rule
    // proves decides it, and the decision records `declared`.
    put(&r, &id, &migrated, &record.envelope);
    let ran = result(
        &decided(
            &r,
            "knowledge-approve",
            json!({ "space": "alpha", "proposal": id }),
        )
        .await,
    );
    assert_eq!(ran["success"], true, "{ran}");
    let applied = stored(r.dir(), "alpha", &id).body;
    assert_valid("proposal.v5", &applied);
    assert_eq!(applied["version"], 5);
    assert_eq!(applied["state"], "applied");
    assert_declared(&applied["decision"]["assurance"]);
    assert_eq!(r.file("alpha/handbook/runbook.md"), UPDATED);
}
