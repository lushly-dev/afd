//! Person-page assurance rules (the auth profiles specification, sections 5, 6.1, 6.3 and 10;
//! step U3; D185, D187, D237), end to end with the test identity provider:
//! - authorization request `scope`, `claims` (`acr`/`acrs`/`amr`/`auth_time`) and `acr_values`;
//! - standard rule unchanged (D181's cases repeated) and byte-identical without `evidence`;
//! - declared assurance rules (`acr`, `acrs` string and array, `amr_all`, `amr_any`), rule order
//!   (standard first, then declared in configuration order), `acr` absent with an `acrs` rule,
//!   evidence truncation, and refusal codes (`acr` vs `amr`);
//! - `claims_supported_check = "fail"` vs `"warn"` (refusing under `fail`, serving under `warn`
//!   while still checking every ID token's claims);
//! - `evidence` and `declared` across `PersonDecision` (SDK), `humanPresent`, `person-decide`
//!   journal entry, `Assurance` / standing labels, and `verified_only` vs `verified_levels`;
//! - D237: a `declared` login confirming memory at envelope version 4 (kept in `event-list` and
//!   validating against `memory-record.v2`, `event.v4` and `event-view.v1`), changing a
//!   `person`-authority memory, and proving an eraser on `memory-erase`.

use std::sync::{Arc, Mutex};

use afd::ManualClock;
use serde_json::{Value, json};
use umbel::plugins::{MemoryServices, MemoryWriteServices, Services};
use umbel::{Host, HostBuilder};
use umbel_sdk::umbel_store::memory::{Confirm, Invalidate, InvalidationReason};
use umbel_sdk::{EraseCall, MemoryPath, MemoryWriteRequest};
use umbel_store::conformance::samples;
use umbel_testkit_idp::{Client as KitClient, ScriptedLogin, TestIdp};

use crate::support;
use support::hosted::{Client, PUBLIC_URL, Served};
use support::oauth::{Setup, now_ms};
use support::person::{
    ORIGIN, REDIRECT, REST, SECRET, Seen, accepted, asked, call, decide_to, follow, login_at, open,
    plugin as gate_plugin, query_value, result,
};
use support::plugins::{Raw, closure};

/// Start a served `oauth` workspace at `config_version = 9` with `person_block` in place of the
/// default `[auth.namespaces.corp]` person line, optional metadata patch on the IdP, and optional
/// extra TOML appended to the workspace config.
async fn start_gate_workspace(
    person_block: &str,
    metadata_patch: Option<Value>,
) -> (
    TestIdp,
    tempfile::TempDir,
    Host,
    Served,
    Client,
    ManualClock,
    Seen,
) {
    let kit = TestIdp::start().await.unwrap();
    kit.identity_provider().register_client(
        KitClient::confidential("umbel-person-page", SECRET).redirect_uri(REDIRECT),
    );
    if let Some(patch) = metadata_patch {
        kit.identity_provider().set_metadata_patch(Some(patch));
    }
    let setup = Setup {
        rest: REST,
        ..Setup::default()
    };
    let default_person = "person = { issuer = \"idp\", client_id = \"umbel-person-page\", client_secret_env = \"UMBEL_TEST_PERSON_SECRET\", acr_values = [\"phr\"], uv_amr = [\"pin\"] }";
    let text = support::oauth::config(&kit, &setup)
        .replace("config_version = 5", "config_version = 9")
        .replace(default_person, person_block);
    assert!(text.contains(person_block), "{text}");
    let dir = support::workspace(&text);
    let clock = afd::fixed_clock(now_ms());
    follow(&kit, &clock);
    let seen = Seen::default();
    let seen_for_host = seen.clone();
    let host = support::oauth::host_with(
        dir.path(),
        &kit,
        Some(&clock),
        None,
        move |builder: HostBuilder| {
            builder
                .with_compiled(gate_plugin(&seen_for_host))
                .with_auth_secret("UMBEL_TEST_PERSON_SECRET", SECRET)
        },
    );
    host.check_person_logins().await;
    let served = Served::start(&host).await;
    let client = Client::plain(served.address);
    (kit, dir, host, served, client, clock, seen)
}

fn access_token(kit: &TestIdp, clock: &ManualClock, subject: &str, scopes: &[&str]) -> String {
    kit.authorization_server()
        .access_token(PUBLIC_URL)
        .issued_at(afd::Clock::now(clock).div_euclid(1000))
        .lifetime(300)
        .subject(subject)
        .scopes(scopes.iter().copied())
        .sign()
}

/// Complete a scripted login on the person page and post `approve`.
async fn approve_scripted(
    kit: &TestIdp,
    client: &Client,
    path: &str,
    script: ScriptedLogin,
) -> support::hosted::Reply {
    kit.identity_provider().script_login(script);
    let logged = login_at(kit, client, path, ORIGIN).await;
    assert_eq!(logged.page.status, 200, "{}", logged.page.text);
    let (login, csrf) = logged.form.clone().expect("decision form");
    let cookie = logged.opened.cookie_header();
    decide_to(
        client,
        path,
        &format!("login={login}&csrf={csrf}&decision=approve"),
        Some(&cookie),
        Some(ORIGIN),
    )
    .await
}

// ── Section 5: authorization request scopes, claims and acr_values ─────────────────────────────

#[tokio::test]
async fn authorization_request_sends_configured_scopes_claims_and_acr_values() {
    // 1. Declared `acrs`-only login with custom `scopes`: omits `acr_values` and `claims.id_token.acr`.
    let acrs_only = r#"[auth.namespaces.corp.person]
issuer = "idp"
client_id = "umbel-person-page"
client_secret_env = "UMBEL_TEST_PERSON_SECRET"
scopes = ["openid", "profile"]
claims_supported_check = "warn"

[[auth.namespaces.corp.person.assurance]]
name = "entra-passkey"
acr_claim = "acrs"
acr_values = ["c1"]
amr_all = ["fido", "mfa"]
"#;
    let (kit, _dir, _host, _served, client, clock, _seen) =
        start_gate_workspace(acrs_only, None).await;
    let ada = access_token(
        &kit,
        &clock,
        "ada",
        &["umbel:read", "umbel:write", "umbel:approve"],
    );
    let prompt = asked(
        &call(
            &client,
            &ada,
            "gate-approve",
            json!({ "proposal": "p-req" }),
            json!({}),
            true,
        )
        .await,
    );
    let opened = open(&client, &prompt.path()).await;
    assert_eq!(
        query_value(&opened.location, "scope").as_deref(),
        Some("openid profile")
    );
    assert_eq!(query_value(&opened.location, "acr_values"), None);
    let claims: Value =
        serde_json::from_str(&query_value(&opened.location, "claims").unwrap()).unwrap();
    assert_eq!(
        claims,
        json!({
            "id_token": {
                "acrs": { "essential": true, "values": ["c1"] },
                "amr": { "essential": true },
                "auth_time": { "essential": true },
            }
        })
    );

    // 2. Mixed standard + declared `acr` + declared `acrs`: `acr_values` deduplicates `acr` values
    //    in order and leaves `acrs` out; `claims.id_token` requests both `acr` and `acrs`.
    let mixed = r#"[auth.namespaces.corp.person]
issuer = "idp"
client_id = "umbel-person-page"
client_secret_env = "UMBEL_TEST_PERSON_SECRET"
acr_values = ["phr"]
uv_amr = ["pin"]
claims_supported_check = "warn"

[[auth.namespaces.corp.person.assurance]]
name = "custom-acr"
acr_claim = "acr"
acr_values = ["phr", "custom"]
amr_all = ["mfa"]

[[auth.namespaces.corp.person.assurance]]
name = "entra-passkey"
acr_claim = "acrs"
acr_values = ["c1", "c2"]
amr_all = ["fido"]
"#;
    let (kit2, _dir2, _host2, _served2, client2, clock2, _seen2) = start_gate_workspace(
        mixed,
        Some(json!({ "acr_values_supported": ["phr", "custom"] })),
    )
    .await;
    let ada2 = access_token(
        &kit2,
        &clock2,
        "ada",
        &["umbel:read", "umbel:write", "umbel:approve"],
    );
    let prompt2 = asked(
        &call(
            &client2,
            &ada2,
            "gate-approve",
            json!({ "proposal": "p-mix" }),
            json!({}),
            true,
        )
        .await,
    );
    let opened2 = open(&client2, &prompt2.path()).await;
    assert_eq!(
        query_value(&opened2.location, "scope").as_deref(),
        Some("openid")
    );
    assert_eq!(
        query_value(&opened2.location, "acr_values").as_deref(),
        Some("phr custom")
    );
    let claims2: Value =
        serde_json::from_str(&query_value(&opened2.location, "claims").unwrap()).unwrap();
    assert_eq!(
        claims2,
        json!({
            "id_token": {
                "acr": { "essential": true, "values": ["phr", "custom"] },
                "acrs": { "essential": true, "values": ["c1", "c2"] },
                "amr": { "essential": true },
                "auth_time": { "essential": true },
            }
        })
    );
}

// ── Section 6.1 & 6.3: standard rule unchanged, declared rules, order, refusals, evidence ──────

#[tokio::test]
async fn standard_rule_is_unchanged_and_records_no_evidence() {
    // D181: `phr` + `mfa` passes the standard rule and records no `evidence`.
    let standard = r#"[auth.namespaces.corp.person]
issuer = "idp"
client_id = "umbel-person-page"
client_secret_env = "UMBEL_TEST_PERSON_SECRET"
acr_values = ["phr"]
uv_amr = ["pin", "mfa"]
"#;
    let (kit, dir, _host, _served, client, clock, seen) =
        start_gate_workspace(standard, None).await;
    let ada = access_token(
        &kit,
        &clock,
        "ada",
        &["umbel:read", "umbel:write", "umbel:approve"],
    );
    let input = json!({ "proposal": "p-std" });
    let prompt = asked(
        &call(
            &client,
            &ada,
            "gate-approve",
            input.clone(),
            json!({}),
            true,
        )
        .await,
    );
    let decided = approve_scripted(
        &kit,
        &client,
        &prompt.path(),
        ScriptedLogin::user("ada").acr(Some("phr")).amr(["mfa"]),
    )
    .await;
    assert_eq!(decided.status, 200, "{}", decided.text);
    let ran = result(
        &call(
            &client,
            &ada,
            "gate-approve",
            input,
            accepted(&prompt.state),
            true,
        )
        .await,
    );
    assert_eq!(ran["success"], json!(true), "{ran}");
    let run = seen.of("gate-approve").pop().unwrap();
    let mut normalized_present = run["principal"]["humanPresent"].clone();
    normalized_present["at"] = json!("<at>");
    normalized_present["authTime"] = json!("<authTime>");
    assert_eq!(
        serde_json::to_string(&normalized_present).unwrap(),
        r#"{"acr":"phr","at":"<at>","authTime":"<authTime>","level":"verified","method":"person-page"}"#,
    );
    let mut normalized_mark = run["mark"].clone();
    normalized_mark["id"] = json!("<id>");
    normalized_mark["at"] = json!("<at>");
    normalized_mark["authTime"] = json!("<authTime>");
    let expected_digest = afd::input_digest(&json!({ "proposal": "p-std" })).unwrap();
    assert_eq!(
        serde_json::to_string(&normalized_mark).unwrap(),
        format!(
            r#"{{"acr":"phr","at":"<at>","authTime":"<authTime>","command":"gate-approve","id":"<id>","inputDigest":"{expected_digest}","level":"verified","method":"person-page","namespace":"corp","surface":"mcp"}}"#
        ),
    );
    assert!(support::schema_validator("principal.v1").is_valid(&run["principal"]));

    // A standard `verified` confirmation envelope serializes byte-identically to base v3 bytes
    // (version 3, no `evidence` key, no `null` placeholders).
    let standard_envelope = umbel_store::Envelope {
        version: umbel_store::MEMORY_ENVELOPE_VERSION,
        origin: umbel_store::Origin::AgentInferred,
        space: "main".to_owned(),
        plugin: Some("memory".to_owned()),
        agent: None,
        principal: Some("human:corp/ada".to_owned()),
        session: None,
        trace_id: Some("tr-std".to_owned()),
        observed_at: "2026-12-03T08:00:00.000Z".to_owned(),
        valid_from: None,
        valid_until: None,
        confidence: None,
        authority: Some("person".to_owned()),
        sources: None,
        generated: None,
        content_hash: None,
        derived_from: None,
        access: vec!["space".to_owned()],
        sensitivity: Some(umbel_store::Sensitivity::Internal),
        redactions: None,
        constraints: None,
        confirmation: Some(umbel_store::Confirmation {
            by: "human:corp/ada".to_owned(),
            at: "2026-12-03T08:01:00.000Z".to_owned(),
            prior_authority: umbel_store::Authority::Agent,
            assurance: Some(umbel_store::Assurance::verified(
                "corp",
                "2026-12-03T08:00:00.000Z",
                "phr",
            )),
        }),
        delegation_chain: Some(Vec::new()),
    };
    let expected_v3_bytes = concat!(
        r#"{"version":3,"origin":"agent-inferred","space":"main","plugin":"memory","#,
        r#""agent":null,"principal":"human:corp/ada","session":null,"traceId":"tr-std","#,
        r#""observedAt":"2026-12-03T08:00:00.000Z","validFrom":null,"validUntil":null,"#,
        r#""confidence":null,"authority":"person","sources":null,"generated":null,"#,
        r#""contentHash":null,"derivedFrom":null,"access":["space"],"sensitivity":"internal","#,
        r#""redactions":null,"constraints":null,"confirmation":{"by":"human:corp/ada","#,
        r#""at":"2026-12-03T08:01:00.000Z","priorAuthority":"agent","assurance":{"#,
        r#""level":"verified","method":"person-page","namespace":"corp","#,
        r#""authTime":"2026-12-03T08:00:00.000Z","acr":"phr"}},"delegationChain":[]}"#,
    );
    assert_eq!(
        serde_json::to_string(&standard_envelope).unwrap(),
        expected_v3_bytes,
    );

    let journal = std::fs::read_to_string(dir.path().join("state/journal.jsonl")).unwrap();
    let entry: Value = journal
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .find(|entry| entry["command"] == "person-decide")
        .expect("person-decide entry");
    assert_eq!(entry["input"]["level"], "verified");
}

#[tokio::test]
async fn declared_rules_match_in_order_record_evidence_and_report_refusals() {
    // Standard rule + three declared rules (acrs array/string, amr_any, acr).
    let mixed = r#"[auth.namespaces.corp.person]
issuer = "idp"
client_id = "umbel-person-page"
client_secret_env = "UMBEL_TEST_PERSON_SECRET"
acr_values = ["phr"]
uv_amr = ["pin"]
claims_supported_check = "warn"

[[auth.namespaces.corp.person.assurance]]
name = "entra-passkey"
acr_claim = "acrs"
acr_values = ["c1"]
amr_all = ["fido"]
amr_any = ["mfa"]

[[auth.namespaces.corp.person.assurance]]
name = "entra-hello"
acr_claim = "acrs"
acr_values = ["c1", "c2"]
amr_all = ["hwk"]
amr_any = ["ngcmfa", "pin"]

[[auth.namespaces.corp.person.assurance]]
name = "custom-acr"
acr_claim = "acr"
acr_values = ["custom"]
amr_all = ["mfa"]
"#;
    let (kit, dir, _host, _served, client, clock, seen) = start_gate_workspace(
        mixed,
        Some(json!({ "acr_values_supported": ["phr", "custom"] })),
    )
    .await;
    let ada = access_token(
        &kit,
        &clock,
        "ada",
        &["umbel:read", "umbel:write", "umbel:approve"],
    );

    // 1. Token matching BOTH standard and declared: standard rule wins (`verified`, no evidence).
    let input1 = json!({ "proposal": "p-1" });
    let p1 = asked(
        &call(
            &client,
            &ada,
            "gate-approve",
            input1.clone(),
            json!({}),
            true,
        )
        .await,
    );
    let r1 = approve_scripted(
        &kit,
        &client,
        &p1.path(),
        ScriptedLogin::user("ada")
            .acr(Some("phr"))
            .amr(["pin", "fido", "mfa"])
            .adjust_token(|t| t.claim("acrs", json!(["c1"]))),
    )
    .await;
    assert_eq!(r1.status, 200, "{}", r1.text);
    let ran1 = result(
        &call(
            &client,
            &ada,
            "gate-approve",
            input1,
            accepted(&p1.state),
            true,
        )
        .await,
    );
    assert_eq!(ran1["success"], json!(true), "{ran1}");
    let run1 = seen.of("gate-approve").pop().unwrap();
    assert_eq!(run1["mark"]["level"], "verified");
    assert!(run1["mark"].get("evidence").is_none());

    // 2. Token with NO `acr` claim, `acrs = ["c1"]`, matching rule 1 AND rule 2: first declared
    //    rule (`entra-passkey`) wins, with `evidence` and `humanPresent.level = "declared"`.
    let input2 = json!({ "proposal": "p-2" });
    let p2 = asked(
        &call(
            &client,
            &ada,
            "gate-approve",
            input2.clone(),
            json!({}),
            true,
        )
        .await,
    );
    let r2 = approve_scripted(
        &kit,
        &client,
        &p2.path(),
        ScriptedLogin::user("ada")
            .acr(None)
            .amr(["fido", "hwk", "ngcmfa", "mfa"])
            .adjust_token(|t| t.claim("acrs", json!(["c1"]))),
    )
    .await;
    assert_eq!(r2.status, 200, "{}", r2.text);
    let ran2 = result(
        &call(
            &client,
            &ada,
            "gate-approve",
            input2,
            accepted(&p2.state),
            true,
        )
        .await,
    );
    assert_eq!(ran2["success"], json!(true), "{ran2}");
    let run2 = seen.of("gate-approve").pop().unwrap();
    assert_eq!(run2["principal"]["humanPresent"]["level"], "declared");
    assert_eq!(run2["principal"]["humanPresent"]["method"], "person-page");
    assert_eq!(run2["principal"]["humanPresent"]["acr"], "c1");
    assert!(run2["principal"]["humanPresent"].get("evidence").is_none());
    assert!(support::schema_validator("principal.v1").is_valid(&run2["principal"]));
    assert_eq!(run2["mark"]["level"], "declared");
    assert_eq!(
        run2["mark"]["evidence"],
        json!({
            "rule": "entra-passkey",
            "acrClaim": "acrs",
            "amr": ["fido", "hwk", "ngcmfa", "mfa"]
        })
    );

    // 3. `acrs` as a single string (`"c2"`) matching rule 2 (`entra-hello`) with `amr_any` and
    //    >16 `amr` entries + an invalid entry: evidence keeps only the first 16 valid strings.
    let input3 = json!({ "proposal": "p-3" });
    let p3 = asked(
        &call(
            &client,
            &ada,
            "gate-approve",
            input3.clone(),
            json!({}),
            true,
        )
        .await,
    );
    let mut many_amr: Vec<String> = vec!["hwk".into(), "bad space".into(), "pin".into()];
    for i in 0..20 {
        many_amr.push(format!("m{i:02}"));
    }
    let r3 = approve_scripted(
        &kit,
        &client,
        &p3.path(),
        ScriptedLogin::user("ada")
            .acr(None)
            .amr(many_amr)
            .adjust_token(|t| t.claim("acrs", json!("c2"))),
    )
    .await;
    assert_eq!(r3.status, 200, "{}", r3.text);
    let ran3 = result(
        &call(
            &client,
            &ada,
            "gate-approve",
            input3,
            accepted(&p3.state),
            true,
        )
        .await,
    );
    assert_eq!(ran3["success"], json!(true), "{ran3}");
    let run3 = seen.of("gate-approve").pop().unwrap();
    assert_eq!(run3["mark"]["level"], "declared");
    assert_eq!(run3["mark"]["acr"], "c2");
    assert_eq!(run3["mark"]["evidence"]["rule"], "entra-hello");
    assert_eq!(run3["mark"]["evidence"]["acrClaim"], "acrs");
    let amr_recorded = run3["mark"]["evidence"]["amr"].as_array().unwrap();
    assert_eq!(amr_recorded.len(), 16);
    assert_eq!(amr_recorded[0], "hwk");
    assert_eq!(amr_recorded[1], "pin");
    assert_eq!(amr_recorded[2], "m00");

    // 4. `acr` declared rule (`custom-acr`) matches.
    let input4 = json!({ "proposal": "p-4" });
    let p4 = asked(
        &call(
            &client,
            &ada,
            "gate-approve",
            input4.clone(),
            json!({}),
            true,
        )
        .await,
    );
    let r4 = approve_scripted(
        &kit,
        &client,
        &p4.path(),
        ScriptedLogin::user("ada").acr(Some("custom")).amr(["mfa"]),
    )
    .await;
    assert_eq!(r4.status, 200, "{}", r4.text);
    let ran4 = result(
        &call(
            &client,
            &ada,
            "gate-approve",
            input4,
            accepted(&p4.state),
            true,
        )
        .await,
    );
    assert_eq!(ran4["success"], json!(true), "{ran4}");
    let run4 = seen.of("gate-approve").pop().unwrap();
    assert_eq!(run4["mark"]["level"], "declared");
    assert_eq!(run4["mark"]["evidence"]["rule"], "custom-acr");
    assert_eq!(run4["mark"]["evidence"]["acrClaim"], "acr");

    // 5. Refusals: matching `acrs` with non-matching `amr`, and non-matching `acr`/`acrs`, both
    //    refuse with 403 `PERSON_VERIFICATION_INSUFFICIENT`.
    let input5 = json!({ "proposal": "p-5" });
    let p5 = asked(&call(&client, &ada, "gate-approve", input5, json!({}), true).await);
    kit.identity_provider().script_login(
        ScriptedLogin::user("ada")
            .acr(None)
            .amr(["pwd", "mfa"])
            .adjust_token(|t| t.claim("acrs", json!(["c1"]))),
    );
    let bad_amr = login_at(&kit, &client, &p5.path(), ORIGIN).await;
    assert_eq!(bad_amr.page.status, 403, "{}", bad_amr.page.text);
    assert!(
        bad_amr
            .page
            .text
            .contains("PERSON_VERIFICATION_INSUFFICIENT"),
        "{}",
        bad_amr.page.text
    );

    kit.identity_provider().script_login(
        ScriptedLogin::user("ada")
            .acr(Some("other"))
            .amr(["fido", "mfa"]),
    );
    let bad_acr = login_at(&kit, &client, &p5.path(), ORIGIN).await;
    assert_eq!(bad_acr.page.status, 403, "{}", bad_acr.page.text);
    assert!(
        bad_acr
            .page
            .text
            .contains("PERSON_VERIFICATION_INSUFFICIENT"),
        "{}",
        bad_acr.page.text
    );

    // Journal records `level: "declared"` for the declared decisions.
    let journal = std::fs::read_to_string(dir.path().join("state/journal.jsonl")).unwrap();
    let declared_entries: Vec<Value> = journal
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|entry| {
            entry["command"] == "person-decide" && entry["input"]["level"] == "declared"
        })
        .collect();
    assert_eq!(declared_entries.len(), 3, "{declared_entries:?}");
}

// ── Section 5: claims_supported_check fail vs warn ─────────────────────────────────────────────

#[tokio::test]
async fn claims_supported_check_fail_refuses_and_warn_serves_while_still_checking_tokens() {
    let make_block = |check: &str| {
        format!(
            r#"[auth.namespaces.corp.person]
issuer = "idp"
client_id = "umbel-person-page"
client_secret_env = "UMBEL_TEST_PERSON_SECRET"
claims_supported_check = "{check}"

[[auth.namespaces.corp.person.assurance]]
name = "entra-passkey"
acr_claim = "acrs"
acr_values = ["c1"]
amr_all = ["fido", "mfa"]
"#
        )
    };
    let patch = Some(json!({ "claims_supported": ["acrs"] }));

    // Under `fail`: discovery lacks `amr`, so verified commands are unavailable.
    let (kit_fail, _dir_fail, _host_fail, _served_fail, client_fail, clock_fail, _seen_fail) =
        start_gate_workspace(&make_block("fail"), patch.clone()).await;
    let ada_fail = access_token(
        &kit_fail,
        &clock_fail,
        "ada",
        &["umbel:read", "umbel:write", "umbel:approve"],
    );
    let refused = result(
        &call(
            &client_fail,
            &ada_fail,
            "gate-approve",
            json!({ "proposal": "p-1" }),
            json!({}),
            true,
        )
        .await,
    );
    // Under `fail`: discovery lacks `amr`, so the namespace's verified commands are not served
    // (unlisted from MCP tools/call -> COMMAND_NOT_FOUND).
    assert_eq!(refused["error"]["code"], "COMMAND_NOT_FOUND", "{refused}");

    // Under `warn`: the namespace serves, accepts a token carrying `acrs` + `amr`, and still
    // refuses an ID token missing `amr`.
    let (kit_warn, _dir_warn, _host_warn, _served_warn, client_warn, clock_warn, seen_warn) =
        start_gate_workspace(&make_block("warn"), patch).await;
    let ada_warn = access_token(
        &kit_warn,
        &clock_warn,
        "ada",
        &["umbel:read", "umbel:write", "umbel:approve"],
    );
    let input = json!({ "proposal": "p-warn" });
    let prompt = asked(
        &call(
            &client_warn,
            &ada_warn,
            "gate-approve",
            input.clone(),
            json!({}),
            true,
        )
        .await,
    );
    kit_warn.identity_provider().script_login(
        ScriptedLogin::user("ada")
            .acr(None)
            .adjust_token(|t| t.without_claim("amr").claim("acrs", json!(["c1"]))),
    );
    let missing_amr = login_at(&kit_warn, &client_warn, &prompt.path(), ORIGIN).await;
    assert_eq!(missing_amr.page.status, 403, "{}", missing_amr.page.text);
    assert!(
        missing_amr
            .page
            .text
            .contains("PERSON_VERIFICATION_INSUFFICIENT"),
        "{}",
        missing_amr.page.text
    );

    let ok = approve_scripted(
        &kit_warn,
        &client_warn,
        &prompt.path(),
        ScriptedLogin::user("ada")
            .acr(None)
            .amr(["fido", "mfa"])
            .adjust_token(|t| t.claim("acrs", json!(["c1"]))),
    )
    .await;
    assert_eq!(ok.status, 200, "{}", ok.text);
    let ran = result(
        &call(
            &client_warn,
            &ada_warn,
            "gate-approve",
            input,
            accepted(&prompt.state),
            true,
        )
        .await,
    );
    assert_eq!(ran["success"], json!(true), "{ran}");
    assert_eq!(seen_warn.of("gate-approve")[0]["mark"]["level"], "declared");
}

// ── Section 6.3: standing assurance and `verified_only` vs `spaces.<id>.verified_levels` ───────

#[tokio::test]
async fn verified_only_refuses_declared_by_default_and_admits_it_when_listed() {
    let notes_rest = r#"[plugins]
enabled = ["notes"]

[plugins.notes]
source = "compiled:notes"

[plugins.notes.grants.records_write]
allow = ["main"]
default_access = "space"

[plugins.notes.grants.documents_write]
allow = ["main/*"]
"#;
    let declared_person = r#"[auth.namespaces.corp.person]
issuer = "idp"
client_id = "umbel-person-page"
client_secret_env = "UMBEL_TEST_PERSON_SECRET"
claims_supported_check = "warn"

[[auth.namespaces.corp.person.assurance]]
name = "entra-passkey"
acr_claim = "acrs"
acr_values = ["c1"]
amr_all = ["fido", "mfa"]
"#;
    let default_person = "person = { issuer = \"idp\", client_id = \"umbel-person-page\", client_secret_env = \"UMBEL_TEST_PERSON_SECRET\", acr_values = [\"phr\"], uv_amr = [\"pin\"] }";

    for allow_declared in [false, true] {
        let kit = TestIdp::start().await.unwrap();
        kit.identity_provider().register_client(
            KitClient::confidential("umbel-person-page", SECRET).redirect_uri(REDIRECT),
        );
        let setup = Setup {
            rest: notes_rest,
            ..Setup::default()
        };
        let space_section = if allow_declared {
            "[spaces.main]\nperson = \"human:corp/ada\"\nverified_levels = [\"terminal\", \"verified\", \"declared\"]\n"
        } else {
            "[spaces.main]\nperson = \"human:corp/ada\"\n"
        };
        let config = support::oauth::config(&kit, &setup)
            .replace("config_version = 5", "config_version = 9")
            .replace(default_person, declared_person)
            .replace("[spaces.main]\n", space_section);
        let dir = support::workspace(&config);
        let clock = afd::fixed_clock(now_ms());
        follow(&kit, &clock);
        let host = support::oauth::host_with(
            dir.path(),
            &kit,
            Some(&clock),
            None,
            |builder: HostBuilder| {
                builder
                    .with_compiled(support::standing::plugin())
                    .with_auth_secret("UMBEL_TEST_PERSON_SECRET", SECRET)
            },
        );
        host.check_person_logins().await;
        let served = Served::start(&host).await;
        let client = Client::plain(served.address);
        let ada = access_token(
            &kit,
            &clock,
            "ada",
            &["umbel:read", "umbel:write", "umbel:approve"],
        );

        let put = result(
            &call(
                &client,
                &ada,
                "notes-write",
                json!({
                    "op": "put",
                    "args": { "id": "n1", "body": { "statement": "Prune roses in late winter.", "bed": "north" } }
                }),
                json!({}),
                true,
            )
            .await,
        );
        assert_eq!(put["success"], true, "{put}");

        let verify_input = json!({ "op": "affirm", "id": "n1" });
        let prompt = asked(
            &call(
                &client,
                &ada,
                "notes-verify",
                verify_input.clone(),
                json!({}),
                true,
            )
            .await,
        );
        let ok = approve_scripted(
            &kit,
            &client,
            &prompt.path(),
            ScriptedLogin::user("ada")
                .acr(None)
                .amr(["fido", "mfa"])
                .adjust_token(|t| t.claim("acrs", json!(["c1"]))),
        )
        .await;
        assert_eq!(ok.status, 200, "{}", ok.text);
        let affirmed = result(
            &call(
                &client,
                &ada,
                "notes-verify",
                verify_input,
                accepted(&prompt.state),
                true,
            )
            .await,
        );
        assert_eq!(affirmed["success"], true, "{affirmed}");
        let assurance = &affirmed["data"]["result"]["affirmed"]["assurance"];
        assert_eq!(assurance["level"], "declared");
        assert_eq!(assurance["method"], "person-page");
        assert_eq!(assurance["namespace"], "corp");
        assert_eq!(assurance["acr"], "c1");
        assert_eq!(
            assurance["evidence"],
            json!({
                "rule": "entra-passkey",
                "acrClaim": "acrs",
                "amr": ["fido", "mfa"]
            })
        );

        // `verified_only: true` (`verifiedOnly` in the `notes` fixture) refuses `declared` by
        // default and admits it when listed in `spaces.main.verified_levels` (on both `read` and
        // `find`).
        let read_verified = result(
            &call(
                &client,
                &ada,
                "notes-read",
                json!({ "op": "read", "args": { "id": "n1", "verifiedOnly": true } }),
                json!({}),
                true,
            )
            .await,
        );
        assert_eq!(read_verified["success"], true, "{read_verified}");
        let found = result(
            &call(
                &client,
                &ada,
                "notes-read",
                json!({ "op": "find", "args": { "verifiedOnly": true } }),
                json!({}),
                true,
            )
            .await,
        );
        assert_eq!(found["success"], true, "{found}");
        let items = found["data"]["result"]["items"].as_array().unwrap();
        if allow_declared {
            assert_eq!(read_verified["data"]["result"]["id"], "n1");
            assert_eq!(items.len(), 1, "verified_levels listed declared: {items:?}");
            assert_eq!(items[0]["id"], "n1");
        } else {
            assert!(
                read_verified["data"]["result"].is_null(),
                "default verified_levels must hide declared on read: {read_verified}"
            );
            assert!(
                items.is_empty(),
                "default verified_levels must exclude declared: {items:?}"
            );
        }
    }
}

// ── D237: declared login confirms, edits and erases memory at envelope version 4 ───────────────

const MEMORY_MANIFEST: &str = r#"manifest_version = 5
protocol = 1

[plugin]
id = "memory"
title = "Memory test plugin"
version = "0.1.0"
description = "Exercises memory confirm, person-authority edit, and erase on the person page."
kind = "compiled"
domains = ["memory"]

[[grants]]
name = "memory"
reason = "Reads memory."

[[grants]]
name = "memory_write"
reason = "Writes, confirms, edits and erases memory."

[[commands]]
name = "memory-remember"
description = "Remember one record."
effects = ["store-write"]
input_schema = { type = "object", properties = { id = { type = "string" }, text = { type = "string" } }, required = ["id", "text"], additionalProperties = false }
expose = { mcp = true, agent = false, cli = true }
journal = { mode = "digest", keep = ["id"] }

[[commands]]
name = "memory-show"
description = "Read a memory record's latest version."
effects = ["inspect"]
input_schema = { type = "object", properties = { id = { type = "string" } }, required = ["id"], additionalProperties = false }
expose = { mcp = true, agent = false, cli = true }
journal = { mode = "digest", keep = ["id"] }

[[commands]]
name = "memory-confirm"
description = "Confirm a memory record on the person page."
effects = ["store-write"]
input_schema = { type = "object", properties = { id = { type = "string" }, hash = { type = "string" } }, required = ["id", "hash"], additionalProperties = false }
confirm_prompt = "Confirm this memory?"
confirm = "require-human"
person = { cli = "verified", mcp = "verified" }
expose = { mcp = true, agent = false, cli = true }
confirm_preview = "memory-preview"
journal = { mode = "digest", keep = ["id", "hash"] }

[[commands]]
name = "memory-invalidate"
description = "Invalidate a person-authority memory record on the person page."
effects = ["store-write"]
input_schema = { type = "object", properties = { id = { type = "string" } }, required = ["id"], additionalProperties = false }
confirm_prompt = "Invalidate this memory?"
confirm = "require-human"
person = { cli = "verified", mcp = "verified" }
expose = { mcp = true, agent = false, cli = true }
confirm_preview = "memory-preview"
journal = { mode = "digest", keep = ["id"] }

[[commands]]
name = "memory-invalidate-plain"
description = "Invalidate without a person gate (refused on person-authority records)."
effects = ["store-write"]
input_schema = { type = "object", properties = { id = { type = "string" } }, required = ["id"], additionalProperties = false }
expose = { mcp = true, agent = false, cli = true }
journal = { mode = "digest", keep = ["id"] }

[[commands]]
name = "memory-erase"
description = "Erase a principal's memory on the person page."
effects = ["store-write"]
input_schema = { type = "object", properties = { target = { type = "string" }, dry_run = { type = "boolean" }, plan = { type = "string" } }, required = ["target", "dry_run"], additionalProperties = false }
confirm_prompt = "Erase this principal's memory?"
confirm = "require-human"
person = { cli = "verified", mcp = "verified" }
expose = { mcp = true, agent = false, cli = true }
confirm_preview = "memory-preview"
journal = { mode = "digest", keep = ["target", "dry_run", "plan"] }

[[commands]]
name = "memory-preview"
description = "Preview a memory person-page action."
effects = ["inspect"]
input_schema = { type = "object", properties = {}, additionalProperties = false }
expose = { mcp = false, agent = false, cli = true }
journal = { mode = "digest" }
returns = { type = "object", properties = { preview = { type = "string" } }, required = ["preview"], additionalProperties = false }
"#;

fn memory_plugin(decisions_seen: Arc<Mutex<Vec<umbel_sdk::PersonDecision>>>) -> Raw {
    Raw::new(MEMORY_MANIFEST.to_owned(), move |services: Services| {
        let make = |name: &'static str| {
            let services = services.clone();
            let decisions_seen = Arc::clone(&decisions_seen);
            closure(name, move |input, context| {
                let call = services.call_command(name, &input, &context);
                if let Some(decision) = call.person_decision(&input) {
                    decisions_seen.lock().unwrap().push(decision);
                }
                match name {
                    "memory-preview" => {
                        afd::success(json!({ "preview": format!("Preview {input}") }))
                    }
                    "memory-remember" => {
                        let id = input["id"].as_str().unwrap().to_owned();
                        let text = input["text"].as_str().unwrap().to_owned();
                        let mut entry =
                            samples::memory_entry(1, "human:corp/ada", &["space"], "fact", &text);
                        entry.id = id.clone();
                        entry.tags = vec!["test".to_owned()];
                        samples::agree(&mut entry);
                        let batch = samples::memory_batch(samples::MEMORY_AT, vec![entry]);
                        let result = call.memory_write(
                            "main",
                            MemoryWriteRequest {
                                path: MemoryPath::Remember,
                                share: None,
                                batch,
                            },
                        );
                        match result {
                            Ok(written) => {
                                let rec = call.memory_history("main", &id).unwrap().pop().unwrap();
                                afd::success(json!({
                                    "id": written.entries[0].id,
                                    "hash": rec.content_hash.as_str(),
                                }))
                            }
                            Err(e) => afd::failure(afd::CommandError::new(
                                "MEMORY_WRITE_FAILED",
                                e.to_string(),
                            )),
                        }
                    }
                    "memory-show" => {
                        let id = input["id"].as_str().unwrap();
                        match call.memory_history("main", id) {
                            Ok(mut history) => {
                                let latest = history.pop().unwrap();
                                afd::success(latest.to_json())
                            }
                            Err(e) => afd::failure(afd::CommandError::new(
                                "MEMORY_READ_FAILED",
                                e.to_string(),
                            )),
                        }
                    }
                    "memory-confirm" => {
                        let id = input["id"].as_str().unwrap().to_owned();
                        let hash = input["hash"].as_str().unwrap().to_owned();
                        match call.memory_confirm(
                            "main",
                            Confirm {
                                id,
                                at: 0,
                                by: String::new(),
                                equivalents: Vec::new(),
                                content_hash: hash,
                                trace_id: None,
                                assurance: None,
                            },
                        ) {
                            Ok(meta) => {
                                afd::success(json!({ "recordVersion": meta.record_version }))
                            }
                            Err(e) => afd::failure(afd::CommandError::new(
                                "MEMORY_CONFIRM_FAILED",
                                e.to_string(),
                            )),
                        }
                    }
                    "memory-invalidate" | "memory-invalidate-plain" => {
                        let id = input["id"].as_str().unwrap().to_owned();
                        match call.memory_invalidate(
                            "main",
                            Invalidate {
                                id,
                                at: 0,
                                by: String::new(),
                                valid_until: samples::MEMORY_AT + 60_000,
                                reason: InvalidationReason::Outdated,
                                note: None,
                                expect_version: None,
                                trace_id: None,
                            },
                        ) {
                            Ok(meta) => {
                                afd::success(json!({ "recordVersion": meta.record_version }))
                            }
                            Err(e) => afd::failure(afd::CommandError::new(
                                "MEMORY_INVALIDATE_FAILED",
                                e.to_string(),
                            )),
                        }
                    }
                    "memory-erase" => {
                        let target = input["target"].as_str().unwrap().to_owned();
                        let dry_run = input["dry_run"].as_bool().unwrap();
                        let plan = input.get("plan").and_then(Value::as_str).map(str::to_owned);
                        match call.memory_erase(
                            "main",
                            EraseCall {
                                principal: target,
                                ids: None,
                                dry_run,
                                plan,
                                request: None,
                            },
                        ) {
                            Ok(umbel_sdk::EraseAnswer::Planned { count, plan }) => {
                                afd::success(json!({ "count": count, "plan": plan }))
                            }
                            Ok(umbel_sdk::EraseAnswer::Erased {
                                erased, erasers, ..
                            }) => afd::success(json!({ "erased": erased, "erasers": erasers })),
                            Ok(umbel_sdk::EraseAnswer::Awaiting { request, .. }) => {
                                afd::success(json!({ "request": request }))
                            }
                            Err(e) => afd::failure(afd::CommandError::new(
                                "MEMORY_ERASE_FAILED",
                                e.to_string(),
                            )),
                        }
                    }
                    _ => unreachable!(),
                }
            })
        };
        Ok(vec![
            make("memory-remember"),
            make("memory-show"),
            make("memory-confirm"),
            make("memory-invalidate"),
            make("memory-invalidate-plain"),
            make("memory-erase"),
            make("memory-preview"),
        ])
    })
}

#[tokio::test]
async fn declared_login_confirms_edits_and_erases_memory_at_envelope_version_4() {
    let kit = TestIdp::start().await.unwrap();
    kit.identity_provider().register_client(
        KitClient::confidential("umbel-person-page", SECRET).redirect_uri(REDIRECT),
    );
    let mem_rest = r#"[plugins]
enabled = ["memory"]

[plugins.memory]
source = "compiled:memory"

[plugins.memory.grants.memory_write]
allow = ["main"]
default_access = "space"
erasers = ["principal:human:corp/ada"]
"#;
    let declared_person = r#"[auth.namespaces.corp.person]
issuer = "idp"
client_id = "umbel-person-page"
client_secret_env = "UMBEL_TEST_PERSON_SECRET"
claims_supported_check = "warn"

[[auth.namespaces.corp.person.assurance]]
name = "entra-passkey"
acr_claim = "acrs"
acr_values = ["c1"]
amr_all = ["fido", "mfa"]
"#;
    let default_person = "person = { issuer = \"idp\", client_id = \"umbel-person-page\", client_secret_env = \"UMBEL_TEST_PERSON_SECRET\", acr_values = [\"phr\"], uv_amr = [\"pin\"] }";
    let setup = Setup {
        rest: mem_rest,
        ..Setup::default()
    };
    let text = support::oauth::config(&kit, &setup)
        .replace("config_version = 5", "config_version = 9")
        .replace(default_person, declared_person);
    let dir = support::workspace(&text);
    let clock = afd::fixed_clock(now_ms());
    follow(&kit, &clock);
    let decisions_seen = Arc::new(Mutex::new(Vec::new()));
    let seen_for_plugin = Arc::clone(&decisions_seen);
    let host = support::oauth::host_with(
        dir.path(),
        &kit,
        Some(&clock),
        None,
        move |builder: HostBuilder| {
            builder
                .with_compiled(memory_plugin(seen_for_plugin))
                .with_auth_secret("UMBEL_TEST_PERSON_SECRET", SECRET)
        },
    );
    host.check_person_logins().await;
    let served = Served::start(&host).await;
    let client = Client::plain(served.address);
    let ada = access_token(
        &kit,
        &clock,
        "ada",
        &["umbel:read", "umbel:write", "umbel:approve", "umbel:erase"],
    );

    let passkey_script = || {
        ScriptedLogin::user("ada")
            .acr(None)
            .amr(["fido", "mfa"])
            .adjust_token(|t| t.claim("acrs", json!(["c1"])))
    };

    // 1. Write an agent memory record.
    let mem_id = samples::memory_id(1);
    let remembered = result(
        &call(
            &client,
            &ada,
            "memory-remember",
            json!({ "id": mem_id, "text": "Water the tomatoes at dusk." }),
            json!({}),
            true,
        )
        .await,
    );
    assert_eq!(remembered["success"], true, "{remembered}");
    let hash = remembered["data"]["hash"].as_str().unwrap().to_owned();

    // 2. Confirm it with a `declared` login (D237): writes envelope version 4 with `evidence`.
    let confirm_input = json!({ "id": mem_id, "hash": hash });
    let p_confirm = asked(
        &call(
            &client,
            &ada,
            "memory-confirm",
            confirm_input.clone(),
            json!({}),
            true,
        )
        .await,
    );
    let ok_confirm = approve_scripted(&kit, &client, &p_confirm.path(), passkey_script()).await;
    assert_eq!(ok_confirm.status, 200, "{}", ok_confirm.text);
    let confirmed = result(
        &call(
            &client,
            &ada,
            "memory-confirm",
            confirm_input,
            accepted(&p_confirm.state),
            true,
        )
        .await,
    );
    assert_eq!(confirmed["success"], true, "{confirmed}");

    // SDK `PersonDecision` received `level == "declared"` and the rule's `Evidence`.
    let sdk_decision = decisions_seen.lock().unwrap().first().unwrap().clone();
    assert_eq!(sdk_decision.level, "declared");
    assert_eq!(sdk_decision.acr, "c1");
    assert_eq!(
        sdk_decision.evidence.as_deref(),
        Some(&umbel_sdk::Evidence {
            rule: "entra-passkey".into(),
            acr_claim: "acrs".into(),
            amr: vec!["fido".into(), "mfa".into()],
        })
    );

    // Stored memory record validates against `memory-record.v2` with envelope version 4.
    let shown = result(
        &call(
            &client,
            &ada,
            "memory-show",
            json!({ "id": mem_id }),
            json!({}),
            true,
        )
        .await,
    );
    assert_eq!(shown["success"], true, "{shown}");
    let record = &shown["data"];
    assert_eq!(record["version"], 2);
    assert_eq!(record["provenance"]["version"], 4);
    assert_eq!(record["provenance"]["authority"], "person");
    assert_eq!(
        record["provenance"]["confirmation"]["assurance"]["level"],
        "declared"
    );
    assert_eq!(
        record["provenance"]["confirmation"]["assurance"]["evidence"],
        json!({ "rule": "entra-passkey", "acrClaim": "acrs", "amr": ["fido", "mfa"] })
    );
    assert!(
        support::schema_validator("memory-record.v2").is_valid(record),
        "{record}"
    );
    assert!(
        support::schema_validator("provenance-envelope.v4").is_valid(&record["provenance"]),
        "{record}"
    );

    // Event stream and `event-list` preserve the version 4 `declared` confirmation (not dropped
    // to `null`), validating against `event.v4` and `event-view.v1`.
    let events_reply = result(
        &call(
            &client,
            &ada,
            "event-list",
            json!({ "space": "main" }),
            json!({}),
            true,
        )
        .await,
    );
    assert_eq!(events_reply["success"], true, "{events_reply}");
    let confirm_event = events_reply["data"]["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ev| ev["command"] == "memory-confirm")
        .expect("memory-confirm event in event-list");
    assert_eq!(confirm_event["provenance"]["version"], 4);
    assert_eq!(
        confirm_event["provenance"]["confirmation"]["assurance"]["level"],
        "declared"
    );
    assert_eq!(
        confirm_event["provenance"]["confirmation"]["assurance"]["evidence"]["rule"],
        "entra-passkey"
    );
    assert!(
        support::schema_validator("event-view.v1").is_valid(confirm_event),
        "{confirm_event}"
    );
    let raw_events =
        std::fs::read_to_string(dir.path().join("state/spaces/main/events.jsonl")).unwrap();
    let raw_confirm: Value = raw_events
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .find(|ev| ev["command"] == "memory-confirm")
        .expect("raw memory-confirm event");
    assert!(
        support::schema_validator("event.v4").is_valid(&raw_confirm),
        "{raw_confirm}"
    );

    // 3. Changing a `person`-authority memory: refused without a person decision, admitted with
    //    a `declared` login (D237).
    let plain_inv = result(
        &call(
            &client,
            &ada,
            "memory-invalidate-plain",
            json!({ "id": mem_id }),
            json!({}),
            true,
        )
        .await,
    );
    assert_eq!(plain_inv["success"], false, "{plain_inv}");

    let inv_input = json!({ "id": mem_id });
    let p_inv = asked(
        &call(
            &client,
            &ada,
            "memory-invalidate",
            inv_input.clone(),
            json!({}),
            true,
        )
        .await,
    );
    let ok_inv = approve_scripted(&kit, &client, &p_inv.path(), passkey_script()).await;
    assert_eq!(ok_inv.status, 200, "{}", ok_inv.text);
    let invalidated = result(
        &call(
            &client,
            &ada,
            "memory-invalidate",
            inv_input,
            accepted(&p_inv.state),
            true,
        )
        .await,
    );
    assert_eq!(invalidated["success"], true, "{invalidated}");

    // 4. `memory-erase` accepts a `declared` login as a proven eraser (D237).
    let dry_input = json!({ "target": "human:corp/ada", "dry_run": true });
    let p_dry = asked(
        &call(
            &client,
            &ada,
            "memory-erase",
            dry_input.clone(),
            json!({}),
            true,
        )
        .await,
    );
    let ok_dry = approve_scripted(&kit, &client, &p_dry.path(), passkey_script()).await;
    assert_eq!(ok_dry.status, 200, "{}", ok_dry.text);
    let dry = result(
        &call(
            &client,
            &ada,
            "memory-erase",
            dry_input,
            accepted(&p_dry.state),
            true,
        )
        .await,
    );
    assert_eq!(dry["success"], true, "{dry}");
    let plan = dry["data"]["plan"].as_str().unwrap().to_owned();

    let erase_input = json!({ "target": "human:corp/ada", "dry_run": false, "plan": plan });
    let p_erase = asked(
        &call(
            &client,
            &ada,
            "memory-erase",
            erase_input.clone(),
            json!({}),
            true,
        )
        .await,
    );
    let ok_erase = approve_scripted(&kit, &client, &p_erase.path(), passkey_script()).await;
    assert_eq!(ok_erase.status, 200, "{}", ok_erase.text);
    let erased = result(
        &call(
            &client,
            &ada,
            "memory-erase",
            erase_input,
            accepted(&p_erase.state),
            true,
        )
        .await,
    );
    assert_eq!(erased["success"], true, "{erased}");
}
