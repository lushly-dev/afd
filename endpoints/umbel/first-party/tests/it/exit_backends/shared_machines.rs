//! Exit point 5 (part A): two workspace directories standing for two machines, one configuration,
//! `instances = "shared"`, every collection store-held, behind phase 5's balancer in mode `oauth`:
//! - Phase 5 points 2 (filtered results byte-identical before & after hidden writes), 5 (approval
//!   through the person page on instance 0, retry through instance 1), 6 (tasks across instances
//!   and `TASK_LOST` when the running instance dies), and 7 (usage in PostgreSQL `@state`).
//! - Approval nonce spent on one machine is refused on the other.
//! - Third machine refuses to start with leftover local state, with another configuration digest,
//!   or behind a real PostgreSQL v3 transaction-pooling proxy.
//! - Journal head row throughput with 64 concurrent callers over the two instances recorded and,
//!   on Linux, checked against the `>= 200` journaled commands per second CI floor; under the
//!   `>= 300` target (section 5.3) it prints a CI warning instead (D243, #4390, #4476).

use std::any::Any;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use umbel_store::state::{
    EventLog as _, EventView, JournalEntryView, LineError, NonceStore as _, Projection,
};
use umbel_store_postgres::{
    Keyring, NAMING_KEY, PgEventLog, PgNonceStore, PgStateContext, Pkcs11Config, Pkcs11KeyService,
    PostgresKeyring, STATE_SPACE_NAME, SchemaName,
};
use umbel_testkit_idp::ScriptedLogin;
use zeroize::Zeroizing;

/// Minimal JSON projection used to inspect raw journal entries in `@state`.
struct RawJsonEntry(Value);

impl JournalEntryView for RawJsonEntry {
    fn seq(&self) -> u64 {
        self.0["seq"].as_u64().unwrap_or(0)
    }
    fn timestamp_ms(&self) -> Option<i64> {
        None
    }
    fn trace_id(&self) -> Option<&str> {
        self.0["traceId"].as_str()
    }
    fn space(&self) -> Option<String> {
        None
    }
    fn event(&self, _space: &str, _seq: u64) -> Result<String, LineError> {
        Err(LineError::Damaged("read-only journal inspector".into()))
    }
    fn into_any(self: Box<Self>) -> Box<dyn Any + Send> {
        self
    }
}

struct RawJsonProjection;

impl Projection for RawJsonProjection {
    fn entry(&self, line: &[u8]) -> Result<Box<dyn JournalEntryView>, String> {
        let v: Value = serde_json::from_slice(line).map_err(|e| e.to_string())?;
        Ok(Box::new(RawJsonEntry(v)))
    }
    fn event(&self, _line: &[u8]) -> Result<Box<dyn EventView>, LineError> {
        Err(LineError::UpgradeRequired("unused".into()))
    }
}

use super::fixture::{
    KeepAliveClient, SharedPgDeployment, TransactionPoolingProxy, run_with_isolated_softhsm,
    spawn_expect_startup_failure, write_tls_and_trust,
};
use super::journal_report::{self, Phases, now_ms};
use crate::support::hosted::{
    self, PUBLIC_URL, accepted, asked, call, call_with, data, eventually, result, rpc,
};
use crate::support::leaks::comparable;

const SHARED_PLUGINS: [&str; 4] = ["sources", "knowledge", "memory", "hold"];
const APPROVE_SCOPES: &str = "umbel:read umbel:write umbel:approve";

fn handbook_documents() -> Vec<(&'static str, String)> {
    vec![
        (
            "spaces/alpha/handbook/ada.md",
            hosted::document(
                "Ada rollout",
                &["principal:human:idp/ada"],
                "The rollout runbook for the canary fleet, ada's alone.",
            ),
        ),
        (
            "spaces/alpha/handbook/bo.md",
            hosted::document(
                "Bo rollout",
                &["principal:human:idp/bo"],
                "The rollout checklist for the staging fleet, bo's alone.",
            ),
        ),
        (
            "spaces/alpha/handbook/eng.md",
            hosted::document(
                "Engineering rollout",
                &["group:eng"],
                "The rollout calendar the engineering group keeps.",
            ),
        ),
        (
            "spaces/alpha/handbook/everyone.md",
            hosted::document(
                "Shared rollout",
                &[],
                "The rollout glossary anyone may read.",
            ),
        ),
        (
            "spaces/beta/handbook/beta.md",
            hosted::document("Beta notes", &[], "Notes of the beta space."),
        ),
    ]
}

fn hit_docs(search_result: &Value) -> Vec<String> {
    let mut ids: Vec<String> = search_result["data"]["hits"]
        .as_array()
        .unwrap_or_else(|| panic!("{search_result}"))
        .iter()
        .map(|h| h["doc"].as_str().unwrap().to_owned())
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

async fn shown_on(client: &crate::support::net::Client, token: &str) -> (Vec<String>, Vec<Value>) {
    let mut answers = Vec::new();
    let search_raw = call(
        client,
        token,
        "knowledge-search",
        json!({ "space": "alpha", "query": "rollout", "format": "detailed", "limit": 50 }),
    )
    .await;
    let search = result(&search_raw);
    assert_eq!(search["success"], json!(true), "{search}");
    let found = hit_docs(&search);
    answers.push(comparable(search_raw));
    for doc in [
        "handbook/ada",
        "handbook/bo",
        "handbook/eng",
        "handbook/everyone",
    ] {
        let opened_raw = call(
            client,
            token,
            "knowledge-open",
            json!({ "space": "alpha", "doc": doc }),
        )
        .await;
        answers.push(comparable(opened_raw));
    }
    (found, answers)
}

#[test]
fn point5_shared_machines_hosted_flows_nonces_refusals_and_throughput() {
    run_with_isolated_softhsm(
        "exit_backends::shared_machines::point5_shared_machines_hosted_flows_nonces_refusals_and_throughput",
        |hsm| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(4)
                .enable_all()
                .build()
                .expect("tokio runtime");
            rt.block_on(async move {
                // Raise limits for the 64-caller throughput burst while keeping every real auth,
                // middleware, rate-limit, and PostgreSQL @state journal path active.
                let limits =
                    "\n[journal]\nreads = \"all\"\n\n[limits]\nip_requests_per_minute = 1000000\ncalls_per_minute = 1000000\n";
                let mut deployment = SharedPgDeployment::start_durable(
                    hsm.clone(),
                    &SHARED_PLUGINS,
                    "",
                    limits,
                    &[],
                    &handbook_documents(),
                    None,
                )
                .await;

                // Confirm zero forbidden local state directories were created on either machine.
                for machine in [deployment.machine_a.path(), deployment.machine_b.path()] {
                    let state = machine.join("state");
                    for forbidden in ["keys", "shared", "usage", "journal.jsonl", "spaces"] {
                        assert!(
                            !state.join(forbidden).exists(),
                            "shared machine must not create state/{forbidden}"
                        );
                    }
                }

                let client = deployment.client();
                let ada = deployment.login_token_for("ada", hosted::APP, APPROVE_SCOPES).await;
                let bo = deployment.login_token("bo").await;
                let cy = deployment.enterprise_token("cy", APPROVE_SCOPES).await;

                // Index the store-held `alpha` space over MCP.
                data(&client, &ada, "knowledge-refresh", json!({ "space": "alpha" })).await;

                // ── A. Phase 5 point 2: filtered results byte-identical before & after hidden writes ──
                let (ada_sees, _) = shown_on(&client, &ada).await;
                let (bo_sees, bo_before) = shown_on(&client, &bo).await;
                let (cy_sees, _) = shown_on(&client, &cy).await;
                assert_eq!(ada_sees, ["handbook/ada", "handbook/eng", "handbook/everyone"]);
                assert_eq!(bo_sees, ["handbook/bo", "handbook/everyone"]);
                assert_eq!(cy_sees, ["handbook/eng", "handbook/everyone"]);

                let hidden_files: Vec<(String, String)> = (0..6)
                    .map(|n| {
                        (
                            format!("spaces/alpha/handbook/ada-hidden-{n}.md"),
                            hosted::document(
                                &format!("Ada secret {n}"),
                                &["principal:human:idp/ada"],
                                &"The rollout of the rollout, rollout again. ".repeat(n + 1),
                            ),
                        )
                    })
                    .collect();
                let hidden_refs: Vec<(&str, String)> = hidden_files
                    .iter()
                    .map(|(p, t)| (p.as_str(), t.clone()))
                    .collect();
                deployment.import_files(&hidden_refs);
                data(&client, &ada, "knowledge-refresh", json!({ "space": "alpha" })).await;

                let (ada_after, _) = shown_on(&client, &ada).await;
                assert_eq!(ada_after.len(), 3 + 6, "{ada_after:?}");
                for idx in 0..2 {
                    let (_, bo_after) = shown_on(&deployment.direct(idx), &bo).await;
                    assert_eq!(
                        bo_after, bo_before,
                        "bo's answers on instance {idx} must stay byte-identical after hidden writes"
                    );
                }

                // ── B. Phase 5 point 5 + cross-machine approval nonce replay refusal ──
                let listed = data(
                    &deployment.direct(0),
                    &bo,
                    "knowledge-list",
                    json!({ "space": "alpha", "prefix": "handbook/everyone" }),
                )
                .await;
                let base_hash = listed["documents"][0]["contentHash"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let proposed = data(
                    &deployment.direct(0),
                    &bo,
                    "knowledge-propose",
                    json!({
                        "space": "alpha",
                        "idempotency_key": "shared-pg-proposal-1",
                        "change": {
                            "op": "update",
                            "doc": "handbook/everyone",
                            "baseHash": base_hash,
                            "content": hosted::document(
                                "Shared rollout",
                                &[],
                                "The rollout glossary updated across shared PostgreSQL machines."
                            ),
                        },
                        "rationale": "Shared deployment verification.",
                        "evidence": [{ "kind": "text", "ref": "release notes" }],
                    }),
                )
                .await;
                let prop_id = proposed["proposal"]["id"].as_str().unwrap().to_owned();

                // Ask on instance 0 -> URL-mode elicitation.
                let prompt = call(
                    &deployment.direct(0),
                    &ada,
                    "knowledge-approve",
                    json!({ "space": "alpha", "proposal": prop_id }),
                )
                .await;
                let ask = asked(&prompt);
                // Password-only login (missing user verification) must be refused on the person
                // page with `PERSON_VERIFICATION_INSUFFICIENT` and no approval form.
                let unverified = deployment
                    .browser_login(
                        &deployment.direct(0),
                        &ask.path(),
                        ScriptedLogin::user("ada").amr(["pwd"]),
                    )
                    .await;
                assert_eq!(unverified.page.status, 403, "{}", unverified.page.text);
                assert!(
                    unverified
                        .page
                        .text
                        .contains("PERSON_VERIFICATION_INSUFFICIENT"),
                    "expected PERSON_VERIFICATION_INSUFFICIENT: {}",
                    unverified.page.text
                );
                assert!(
                    unverified.form.is_none(),
                    "unverified login must not render an approval form"
                );
                // Approve through the person page on instance 0 with user verification.
                let logged = deployment
                    .browser_login(&deployment.direct(0), &ask.path(), ScriptedLogin::user("ada"))
                    .await;
                assert_eq!(logged.page.status, 200, "{}", logged.page.text);
                let decided = deployment
                    .browser_decide(&deployment.direct(0), &ask.path(), &logged, "approve")
                    .await;
                assert_eq!(decided.status, 200, "{}", decided.text);

                // Retry on instance 1 -> applies the proposal to PostgreSQL store-held doc!
                let applied = call_with(
                    &deployment.direct(1),
                    &ada,
                    "knowledge-approve",
                    json!({ "space": "alpha", "proposal": prop_id }),
                    accepted(&ask.state),
                )
                .await;
                let applied_res = result(&applied);
                assert_eq!(applied_res["success"], json!(true), "{applied}");
                let opened_on_0 = data(
                    &deployment.direct(0),
                    &bo,
                    "knowledge-open",
                    json!({ "space": "alpha", "doc": "handbook/everyone" }),
                )
                .await;
                assert!(
                    opened_on_0.to_string().contains("shared PostgreSQL machines"),
                    "updated doc must be visible on instance 0: {opened_on_0}"
                );

                // Approval nonce spent on instance 1 is refused when replayed on instance 0!
                let replay_on_0 = call_with(
                    &deployment.direct(0),
                    &ada,
                    "knowledge-approve",
                    json!({ "space": "alpha", "proposal": prop_id }),
                    accepted(&ask.state),
                )
                .await;
                let replay_res = result(&replay_on_0);
                assert_eq!(
                    replay_res["success"],
                    json!(false),
                    "spent approval nonce must be refused on the other machine: {replay_on_0}"
                );
                let replay_code = replay_res["error"]["code"].as_str().unwrap_or("");
                assert_eq!(
                    replay_code, "PROPOSAL_STATE_INVALID",
                    "expected PROPOSAL_STATE_INVALID on proposal replay: {replay_on_0}"
                );
                let prop_decision_id = ask
                    .path()
                    .rsplit('/')
                    .next()
                    .unwrap_or_else(|| panic!("decision id in {}", ask.path()))
                    .to_owned();

                // Enterprise-managed user (`cy`) confirms her own memory record via person page on
                // instance 0 and retries on instance 1.
                let cy_mem_id = data(
                    &deployment.direct(0),
                    &cy,
                    "memory-remember",
                    crate::support::fact(
                        "Cy enterprise confirmation",
                        "Enterprise-managed user confirms memory across shared PG machines.",
                        json!({ "space": "alpha" }),
                    ),
                )
                .await["id"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let cy_mem_hash = data(
                    &deployment.direct(1),
                    &cy,
                    "memory-show",
                    json!({ "space": "alpha", "id": cy_mem_id }),
                )
                .await["record"]["contentHash"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let cy_confirm_input = json!({
                    "space": "alpha",
                    "id": cy_mem_id,
                    "contentHash": cy_mem_hash,
                });
                let cy_prompt = call(
                    &deployment.direct(0),
                    &cy,
                    "memory-confirm",
                    cy_confirm_input.clone(),
                )
                .await;
                let cy_ask = asked(&cy_prompt);
                let cy_logged = deployment
                    .browser_login(&deployment.direct(0), &cy_ask.path(), ScriptedLogin::user("cy"))
                    .await;
                assert_eq!(cy_logged.page.status, 200, "{}", cy_logged.page.text);
                let cy_decided = deployment
                    .browser_decide(&deployment.direct(0), &cy_ask.path(), &cy_logged, "approve")
                    .await;
                assert_eq!(cy_decided.status, 200, "{}", cy_decided.text);
                let cy_applied = call_with(
                    &deployment.direct(1),
                    &cy,
                    "memory-confirm",
                    cy_confirm_input,
                    accepted(&cy_ask.state),
                )
                .await;
                assert_eq!(result(&cy_applied)["success"], json!(true), "{cy_applied}");
                assert_eq!(
                    result(&cy_applied)["data"]["authority"],
                    json!("person"),
                    "{cy_applied}"
                );

                // Also test replaying a spent memory-confirm approval nonce on the other machine
                // where the record itself is still valid (and later verify the @state journal
                // contains exactly one successful execution per confirmed record).
                let mem_id = data(
                    &deployment.direct(0),
                    &ada,
                    "memory-remember",
                    crate::support::fact(
                        "Shared nonce check",
                        "Confirm once, replay on peer machine.",
                        json!({ "space": "alpha" }),
                    ),
                )
                .await["id"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let mem_shown = data(
                    &deployment.direct(0),
                    &ada,
                    "memory-show",
                    json!({ "space": "alpha", "id": mem_id }),
                )
                .await;
                let mem_hash = mem_shown["record"]["contentHash"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let mem_confirm_input = json!({
                    "space": "alpha",
                    "id": mem_id,
                    "contentHash": mem_hash,
                });
                let mem_prompt = call(
                    &deployment.direct(0),
                    &ada,
                    "memory-confirm",
                    mem_confirm_input.clone(),
                )
                .await;
                let mem_ask = asked(&mem_prompt);
                let mem_logged = deployment
                    .browser_login(
                        &deployment.direct(0),
                        &mem_ask.path(),
                        ScriptedLogin::user("ada"),
                    )
                    .await;
                assert_eq!(mem_logged.page.status, 200, "{}", mem_logged.page.text);
                let mem_decided = deployment
                    .browser_decide(&deployment.direct(0), &mem_ask.path(), &mem_logged, "approve")
                    .await;
                assert_eq!(mem_decided.status, 200, "{}", mem_decided.text);
                let mem_applied = call_with(
                    &deployment.direct(0),
                    &ada,
                    "memory-confirm",
                    mem_confirm_input.clone(),
                    accepted(&mem_ask.state),
                )
                .await;
                assert_eq!(result(&mem_applied)["success"], json!(true), "{mem_applied}");
                // Replay the exact same spent approval state on instance 1.
                let mem_replay = call_with(
                    &deployment.direct(1),
                    &ada,
                    "memory-confirm",
                    mem_confirm_input,
                    accepted(&mem_ask.state),
                )
                .await;
                let mem_replay_asks = mem_replay["result"]["resultType"] == json!("input_required");
                if !mem_replay_asks {
                    let mem_replay_res = result(&mem_replay);
                    assert_eq!(
                        mem_replay_res["success"],
                        json!(false),
                        "spent approval nonce must be refused on peer instance 1: {mem_replay}"
                    );
                    let mem_replay_code = mem_replay_res["error"]["code"].as_str().unwrap_or("");
                    assert!(
                        matches!(
                            mem_replay_code,
                            "APPROVAL_REPLAYED"
                                | "APPROVAL_INVALID"
                                | "APPROVAL_EXPIRED"
                                | "MEMORY_CONFIRM_NOT_ALLOWED"
                                | "MEMORY_ALREADY_CONFIRMED"
                                | "MEMORY_CONFLICT"
                        ),
                        "unexpected memory-confirm replay code `{mem_replay_code}`: {mem_replay}"
                    );
                }
                // Re-posting the spent decision form on instance 1 must also be refused with 403.
                let form_replay = deployment
                    .browser_decide(&deployment.direct(1), &mem_ask.path(), &mem_logged, "approve")
                    .await;
                assert_eq!(
                    form_replay.status, 403,
                    "re-posting spent person-page decision on peer must return 403: {}",
                    form_replay.text
                );
                let mem_decision_id = mem_ask
                    .path()
                    .rsplit('/')
                    .next()
                    .unwrap_or_else(|| panic!("decision id in {}", mem_ask.path()))
                    .to_owned();

                // ── C. Phase 5 point 6 (tasks 1.1 capability, cross-instance task completion,
                //        foreign lookup, token expiry) and point 7 (exact usage reconciliation in
                //        PostgreSQL @state) ──
                // Both instances on PostgreSQL `@state` advertise AFD `tasks` 1.1 (#4544) on
                // both modern `server/discover` and legacy `initialize`.
                for idx in 0..2 {
                    let discover = rpc(
                        &deployment.direct(idx),
                        Some(&ada),
                        "server/discover",
                        None,
                        json!({ "_meta": hosted::meta(true) }),
                    )
                    .await;
                    assert_eq!(discover.status, 200, "{}", discover.text);
                    let disc_json = discover.json();
                    assert_eq!(
                        disc_json["result"]["_meta"]["dev.afd/contract"]["profiles"]["tasks"],
                        json!({ "version": "1.1" }),
                        "shared instance {idx} server/discover must advertise tasks 1.1: {disc_json}"
                    );
                    let init = deployment
                        .direct(idx)
                        .post_mcp(
                            &json!({
                                "jsonrpc": "2.0",
                                "id": 1,
                                "method": "initialize",
                                "params": {
                                    "protocolVersion": "2025-11-25",
                                    "capabilities": {},
                                    "clientInfo": { "name": "test", "version": "0" },
                                },
                            }),
                            Some(&ada),
                        )
                        .await;
                    assert_eq!(init.status, 200, "{}", init.text);
                    let init_json = init.json();
                    assert_eq!(
                        init_json["result"]["_meta"]["dev.afd/contract"]["profiles"]["tasks"],
                        json!({ "version": "1.1" }),
                        "shared instance {idx} initialize must advertise tasks 1.1: {init_json}"
                    );
                }
                // Start `knowledge-index` as a task on instance 0, poll to completion on instance 1.
                let idx_create = rpc(
                    &deployment.direct(0),
                    Some(&ada),
                    "tools/call",
                    Some("knowledge-index"),
                    json!({
                        "name": "knowledge-index",
                        "arguments": { "space": "alpha" },
                        "_meta": hosted::meta(true),
                    }),
                )
                .await;
                assert_eq!(idx_create.status, 200, "{}", idx_create.text);
                let idx_task_id = idx_create.json()["result"]["taskId"]
                    .as_str()
                    .unwrap_or_else(|| panic!("expected taskId: {}", idx_create.text))
                    .to_owned();
                let mut idx_final = Value::Null;
                let idx_done = eventually(60, async || {
                    let poll = rpc(
                        &deployment.direct(1),
                        Some(&ada),
                        "tasks/get",
                        Some(&idx_task_id),
                        json!({ "taskId": idx_task_id, "_meta": hosted::meta(true) }),
                    )
                    .await;
                    assert_eq!(poll.status, 200, "{}", poll.text);
                    idx_final = poll.json();
                    idx_final["result"]["status"] != json!("working")
                })
                .await;
                assert!(idx_done, "knowledge-index task never completed: {idx_final}");
                assert_eq!(
                    idx_final["result"]["status"],
                    json!("completed"),
                    "{idx_final}"
                );
                assert_eq!(
                    idx_final["result"]["result"]["structuredContent"]["success"],
                    json!(true),
                    "{idx_final}"
                );

                // Foreign caller (`bo`) looking up `ada`'s task on either instance answers
                // "Task not found" (-32602).
                for idx in 0..2 {
                    let foreign = rpc(
                        &deployment.direct(idx),
                        Some(&bo),
                        "tasks/get",
                        Some(&idx_task_id),
                        json!({ "taskId": idx_task_id, "_meta": hosted::meta(true) }),
                    )
                    .await;
                    assert_eq!(foreign.status, 200, "{}", foreign.text);
                    let fjson = foreign.json();
                    assert_eq!(
                        fjson["error"]["code"],
                        json!(-32602),
                        "foreign task lookup on instance {idx} must hide task: {fjson}"
                    );
                    assert_eq!(
                        fjson["error"]["message"],
                        json!("Task not found"),
                        "foreign task lookup on instance {idx}: {fjson}"
                    );
                }

                // Task whose access token expires mid-run reports `TASK_TOKEN_EXPIRED`.
                let short_ada = deployment
                    .kit
                    .authorization_server()
                    .access_token(PUBLIC_URL)
                    .subject("ada")
                    .client_id(hosted::APP)
                    .scope_text(hosted::ALL_SCOPES)
                    .lifetime(3)
                    .sign();
                let exp_create = rpc(
                    &deployment.direct(1),
                    Some(&short_ada),
                    "tools/call",
                    Some("hold-wait"),
                    json!({
                        "name": "hold-wait",
                        "arguments": { "space": "alpha", "ms": 30_000 },
                        "_meta": hosted::meta(true),
                    }),
                )
                .await;
                assert_eq!(exp_create.status, 200, "{}", exp_create.text);
                let exp_task_id = exp_create.json()["result"]["taskId"]
                    .as_str()
                    .unwrap_or_else(|| panic!("expected taskId: {}", exp_create.text))
                    .to_owned();
                let mut exp_final = Value::Null;
                let exp_done = eventually(40, async || {
                    let poll = rpc(
                        &deployment.direct(0),
                        Some(&ada),
                        "tasks/get",
                        Some(&exp_task_id),
                        json!({ "taskId": exp_task_id, "_meta": hosted::meta(true) }),
                    )
                    .await;
                    assert_eq!(poll.status, 200, "{}", poll.text);
                    exp_final = poll.json();
                    exp_final["result"]["status"] != json!("working")
                })
                .await;
                assert!(exp_done, "expiring task never settled: {exp_final}");
                assert_eq!(
                    exp_final["result"]["result"]["structuredContent"]["error"]["code"],
                    json!("TASK_TOKEN_EXPIRED"),
                    "expected TASK_TOKEN_EXPIRED: {exp_final}"
                );

                // Phase 5 point 7: reconcile Bo's exact usage records in PostgreSQL `@state`
                // against every MCP call and poll Bo issued so far (3x shown_on = 3 search + 12
                // open, plus knowledge-list, knowledge-propose, knowledge-open, plus 2 foreign
                // tasks/get polls = 20 exact non-`usage-list` records, zero lost or duplicated).
                let mut expected_bo: Vec<(String, String, String)> = Vec::new();
                for _ in 0..3 {
                    expected_bo.push(("human:idp/bo".into(), "tools/call".into(), "knowledge-search".into()));
                    for _ in 0..4 {
                        expected_bo.push(("human:idp/bo".into(), "tools/call".into(), "knowledge-open".into()));
                    }
                }
                expected_bo.push(("human:idp/bo".into(), "tools/call".into(), "knowledge-list".into()));
                expected_bo.push(("human:idp/bo".into(), "tools/call".into(), "knowledge-propose".into()));
                expected_bo.push(("human:idp/bo".into(), "tools/call".into(), "knowledge-open".into()));
                expected_bo.push(("human:idp/bo".into(), "tasks/get".into(), String::new()));
                expected_bo.push(("human:idp/bo".into(), "tasks/get".into(), String::new()));
                expected_bo.sort();

                let extract_bo_usage = |records: &[Value]| -> Vec<(String, String, String)> {
                    let mut out: Vec<(String, String, String)> = records
                        .iter()
                        .filter(|r| r["tool"].as_str() != Some("usage-list"))
                        .map(|r| {
                            let method = r["method"].as_str().unwrap_or_default().to_owned();
                            let key = match method.as_str() {
                                "tools/call" => r["tool"].as_str().unwrap_or_default().to_owned(),
                                "tasks/get" => r["task"].as_str().unwrap_or_default().to_owned(),
                                _ => String::new(),
                            };
                            (
                                r["principal"].as_str().unwrap_or_default().to_owned(),
                                method,
                                key,
                            )
                        })
                        .collect();
                    out.sort();
                    out
                };

                let mut bo_usage = Vec::new();
                let usage_settled = eventually(30, async || {
                    let listed = data(
                        &deployment.direct(1),
                        &bo,
                        "usage-list",
                        json!({ "limit": 200 }),
                    )
                    .await;
                    let text = listed.to_string();
                    assert!(
                        !text.contains("idp/ada") && !text.contains("idp/cy"),
                        "bo usage-list must leak neither ada nor cy: {text}"
                    );
                    bo_usage = listed["records"].as_array().cloned().unwrap_or_default();
                    extract_bo_usage(&bo_usage).len() >= expected_bo.len()
                })
                .await;
                assert!(usage_settled, "usage records never settled in PostgreSQL @state");
                // Allow a short window and re-check to prove no duplicate writes landed.
                tokio::time::sleep(Duration::from_millis(200)).await;
                let final_listed = data(
                    &deployment.direct(0),
                    &bo,
                    "usage-list",
                    json!({ "limit": 200 }),
                )
                .await;
                let actual_bo = extract_bo_usage(
                    final_listed["records"].as_array().expect("records array"),
                );
                assert_eq!(
                    actual_bo, expected_bo,
                    "PostgreSQL @state usage store must hold exactly one record per Bo request"
                );

                // ── D. Third-machine startup refusals (local state, config digest, pooling proxy) ──
                // D1: leftover local state.
                {
                    let bad_local = tempfile::tempdir().unwrap();
                    std::fs::write(bad_local.path().join("umbel.toml"), &deployment.config_toml)
                        .unwrap();
                    write_tls_and_trust(
                        bad_local.path(),
                        &deployment.cert_pem,
                        &deployment.key_pem,
                        deployment.kit.ca().certificate_pem(),
                    );
                    let keys_dir = bad_local.path().join("state/keys");
                    std::fs::create_dir_all(&keys_dir).unwrap();
                    std::fs::write(keys_dir.join("cursor.key"), [0u8; 32]).unwrap();
                    let err = spawn_expect_startup_failure(bad_local.path());
                    assert!(
                        err.contains("deployment.local_state"),
                        "expected `deployment.local_state` refusal, got:\n{err}"
                    );
                }

                // D2: mismatched configuration digest.
                {
                    let bad_cfg = tempfile::tempdir().unwrap();
                    let divergent = deployment
                        .config_toml
                        .replacen("calls_per_minute = 1000000", "calls_per_minute = 999999", 1);
                    assert_ne!(divergent, deployment.config_toml);
                    std::fs::write(bad_cfg.path().join("umbel.toml"), &divergent).unwrap();
                    write_tls_and_trust(
                        bad_cfg.path(),
                        &deployment.cert_pem,
                        &deployment.key_pem,
                        deployment.kit.ca().certificate_pem(),
                    );
                    let err = spawn_expect_startup_failure(bad_cfg.path());
                    assert!(
                        err.contains("deployment.config"),
                        "expected `deployment.config` digest mismatch refusal, got:\n{err}"
                    );
                }

                // D3: third machine in `instances = "shared"` (same authoritative `@state = "main"`)
                // with a space backend `[backends.pooled]` routed through a real TCP+TLS PostgreSQL
                // v3 transaction-pooling proxy (`DISCARD ALL`). Keeps `instances = "shared"` and
                // authoritative `@state` binding intact so shared-mode startup reaches
                // `backends.pooling` and refuses the third machine.
                {
                    let proxy = TransactionPoolingProxy::start(&deployment.content).await;
                    let bad_pool = tempfile::tempdir().unwrap();
                    let pooled_backend = super::fixture::render_pg_backend_table(
                        "pooled",
                        &deployment.content,
                        None,
                        24,
                        30,
                    )
                    .replacen(
                        &format!("port = {}", deployment.content.port()),
                        &format!("port = {}", proxy.port),
                        1,
                    );
                    let pooled_toml = format!(
                        "{}\n{pooled_backend}\n",
                        deployment.config_toml.replacen(
                            "[spaces.alpha]\nbackend = \"main\"",
                            "[spaces.alpha]\nbackend = \"pooled\"",
                            1,
                        )
                    );
                    assert!(
                        pooled_toml.contains("instances = \"shared\"")
                            && pooled_toml.contains("state = \"main\"")
                            && pooled_toml.contains("[backends.pooled]"),
                        "D3 must stay in `instances = \"shared\"` with `@state`: {pooled_toml}"
                    );
                    std::fs::write(bad_pool.path().join("umbel.toml"), &pooled_toml).unwrap();
                    write_tls_and_trust(
                        bad_pool.path(),
                        &deployment.cert_pem,
                        &deployment.key_pem,
                        deployment.kit.ca().certificate_pem(),
                    );
                    let err = spawn_expect_startup_failure(bad_pool.path());
                    assert!(
                        err.contains("backends.pooling"),
                        "expected `backends.pooling` refusal in shared mode, got:\n{err}"
                    );
                }

                // ── E. Journal head-row throughput: 64 concurrent callers over two instances ──
                // Verify `@state` journal counts for approvals before starting the burst, and
                // measure PostgreSQL @state `journal_seq` before/after so every counted command is
                // proven journaled through the @state head row lock.
                let content_cfg = umbel_store_postgres::PgConnectConfig::runtime(
                    umbel_store_postgres::PgEndpoint::Tcp {
                        host: deployment.content.host().to_owned(),
                        port: deployment.content.port(),
                    },
                    deployment.content.database(),
                    umbel_store_postgres::PgRoleCredentials::with_password(
                        deployment.content.runtime().user(),
                        deployment.content.runtime().password(),
                    ),
                )
                .with_ca_file(deployment.content.tls().ca_file());
                let keyring_cfg = umbel_store_postgres::PgConnectConfig::runtime(
                    umbel_store_postgres::PgEndpoint::Tcp {
                        host: deployment.keyring.host().to_owned(),
                        port: deployment.keyring.port(),
                    },
                    deployment.keyring.database(),
                    umbel_store_postgres::PgRoleCredentials::with_password(
                        deployment.keyring.runtime().user(),
                        deployment.keyring.runtime().password(),
                    ),
                )
                .with_ca_file(deployment.keyring.tls().ca_file());
                let (pg_version, state_schema, approve_ok, confirm_ok) = tokio::task::spawn_blocking({
                    let hsm_clone = hsm.clone();
                    let prop_dec = prop_decision_id.clone();
                    let mem_dec = mem_decision_id.clone();
                    move || {
                        umbel_store::blocking::in_blocking(|| {
                            let content_pool =
                                umbel_store_postgres::PgPool::connect_runtime(content_cfg)
                                    .expect("connect content pool");
                            let info = content_pool.probe_server_info().expect("probe server info");
                            let pg_version = format!("PostgreSQL {} ({})", info.major, info.version);
                            let kr_pool =
                                umbel_store_postgres::PgPool::connect_runtime(keyring_cfg)
                                    .expect("connect keyring pool");
                            let ks = Pkcs11KeyService::open(Pkcs11Config {
                                module_path: hsm_clone.module_path.clone(),
                                token_label: hsm_clone.token_label.clone(),
                                pin: Zeroizing::new(hsm_clone.pin.clone()),
                                deletion_delay_days: 7,
                            })
                            .expect("open pkcs11");
                            let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                                kr_pool,
                                Arc::new(ks),
                            ))));
                            let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
                            let schema = SchemaName::for_space(&naming, STATE_SPACE_NAME);
                            let state_ctx = PgStateContext::new(
                                content_pool,
                                kr,
                                "main".to_owned(),
                                schema.clone(),
                                24,
                            );
                            // Independently verify both spent decision keys are recorded in
                            // PostgreSQL `@state`'s shared nonce store and reject re-consumption.
                            let nonces = PgNonceStore::new(state_ctx.clone());
                            let now_ms = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .unwrap()
                                .as_millis() as i64;
                            for (label, dec_id) in
                                [("knowledge-approve", &prop_dec), ("memory-confirm", &mem_dec)]
                            {
                                let key = format!("person:{dec_id}");
                                let admitted = nonces
                                    .consume(&key, now_ms + 60_000, now_ms)
                                    .expect("consume spent decision nonce");
                                assert!(
                                    !admitted,
                                    "shared PG nonce store must reject re-consuming spent {label} key `{key}`"
                                );
                            }
                            let ev_log = PgEventLog::new(state_ctx, Arc::new(RawJsonProjection));
                            let mut approve_ok = 0usize;
                            let mut confirm_ok = 0usize;
                            ev_log
                                .read_journal(0, &mut |entry| {
                                    let raw = entry
                                        .into_any()
                                        .downcast::<RawJsonEntry>()
                                        .expect("RawJsonEntry");
                                    if raw.0["result"]["success"] == json!(true) {
                                        match raw.0["command"].as_str() {
                                            Some("knowledge-approve") => approve_ok += 1,
                                            Some("memory-confirm") => confirm_ok += 1,
                                            _ => {}
                                        }
                                    }
                                    Ok(())
                                })
                                .expect("read @state journal entries");
                            (pg_version, schema, approve_ok, confirm_ok)
                        })
                    }
                })
                .await
                .expect("probe server, derive state schema, and inspect @state journal");
                assert_eq!(
                    approve_ok, 1,
                    "expected exactly 1 successful knowledge-approve in @state journal (replays blocked)"
                );
                assert_eq!(
                    confirm_ok, 2,
                    "expected exactly 2 successful memory-confirm in @state journal (cy + ada, replay blocked)"
                );

                let read_journal_seq = || -> u64 {
                    deployment
                        .content
                        .run_sql_tcp(
                            deployment.content.superuser(),
                            &format!(
                                "SELECT journal_seq FROM \"{}\".head WHERE id = 1;",
                                state_schema.as_str()
                            ),
                        )
                        .expect("query journal_seq")
                        .trim()
                        .parse::<u64>()
                        .expect("parse journal_seq")
                };
                let head_before = read_journal_seq();

                // 64 concurrent callers, each holding a persistent TLS HTTP/1.1 connection
                // through the round-robin balancer (32 connections on instance 0, 32 on instance 1),
                // sending 20 journaled `plugin-list` calls each (1,280 total journaled commands).
                const CALLERS: usize = 64;
                const CALLS_PER_CALLER: usize = 20;
                let served_before = (deployment.balancer.served(0), deployment.balancer.served(1));
                let mut clients = Vec::with_capacity(CALLERS);
                for _ in 0..CALLERS {
                    clients.push(
                        KeepAliveClient::connect(
                            deployment.balancer.address,
                            deployment.kit.ca().certificate_pem(),
                        )
                        .await,
                    );
                }
                // Verify the 64 new keep-alive connections landed 32/32 across the two instances.
                let served_delta = (
                    deployment.balancer.served(0) - served_before.0,
                    deployment.balancer.served(1) - served_before.1,
                );
                assert_eq!(
                    served_delta,
                    (32, 32),
                    "expected exactly 32 new connections on each instance, got {served_delta:?}"
                );

                // Phase 1: Warm up all 64 connections concurrently with a bounded timeout before
                // entering any barrier, so a single warmup failure fails fast instead of hanging.
                let mut phases = Phases::starting("warm-up", CALLERS as u64, now_ms());
                let mut warm_set = tokio::task::JoinSet::new();
                for (i, mut ka) in clients.into_iter().enumerate() {
                    let token = ada.clone();
                    warm_set.spawn(async move {
                        let (st, warm) = ka.call_tool(&token, "plugin-list", json!({})).await;
                        if st != 200 || result(&warm)["success"] != json!(true) {
                            return Err(format!("warmup caller {i} failed (HTTP {st}): {warm}"));
                        }
                        Ok((i, ka))
                    });
                }
                let mut warmed = Vec::with_capacity(CALLERS);
                let warm_deadline = tokio::time::timeout(Duration::from_secs(30), async {
                    while let Some(joined) = warm_set.join_next().await {
                        match joined {
                            Ok(Ok(pair)) => warmed.push(pair),
                            Ok(Err(msg)) => {
                                warm_set.abort_all();
                                panic!("{msg}");
                            }
                            Err(err) => {
                                warm_set.abort_all();
                                panic!("warmup task join error: {err}");
                            }
                        }
                    }
                })
                .await;
                if warm_deadline.is_err() {
                    warm_set.abort_all();
                    panic!("warmup phase timed out after 30s");
                }
                assert_eq!(warmed.len(), CALLERS);

                // Phase 2: three timed 64-caller bursts over the same warmed connections (no
                // assertion before each barrier, each bounded at 60s). D243 as amended on
                // 2026-12-05: a shared CI runner's speed varies about twofold between runs, so the
                // floor applies to the best of the three bursts, and every burst's figure is printed.
                const BURSTS: usize = 3;
                let timed_calls = (CALLERS * CALLS_PER_CALLER) as u64;
                let profile = if cfg!(debug_assertions) {
                    "debug"
                } else {
                    "release"
                };
                let mut rates = Vec::with_capacity(BURSTS);
                for burst in 1..=BURSTS {
                    phases.next(format!("burst {burst}"), timed_calls, now_ms());
                    let barrier = Arc::new(tokio::sync::Barrier::new(CALLERS));
                    let start_slot = Arc::new(tokio::sync::Mutex::new(None::<Instant>));
                    let mut burst_set = tokio::task::JoinSet::new();
                    for (i, mut ka) in warmed.drain(..) {
                        let token = ada.clone();
                        let b = Arc::clone(&barrier);
                        let start_slot = Arc::clone(&start_slot);
                        burst_set.spawn(async move {
                            let wait_res = b.wait().await;
                            if wait_res.is_leader() {
                                *start_slot.lock().await = Some(Instant::now());
                            }
                            b.wait().await;
                            for j in 0..CALLS_PER_CALLER {
                                let (status, reply) =
                                    ka.call_tool(&token, "plugin-list", json!({})).await;
                                if status != 200 || result(&reply)["success"] != json!(true) {
                                    return Err(format!(
                                        "burst {burst} caller {i} call {j} failed (HTTP {status}): {reply}"
                                    ));
                                }
                            }
                            Ok((i, ka))
                        });
                    }
                    let mut errors = Vec::new();
                    let burst_deadline = tokio::time::timeout(Duration::from_secs(60), async {
                        while let Some(joined) = burst_set.join_next().await {
                            match joined {
                                Ok(Ok(pair)) => warmed.push(pair),
                                Ok(Err(msg)) => errors.push(msg),
                                Err(err) => errors.push(format!("task join error: {err}")),
                            }
                        }
                    })
                    .await;
                    if burst_deadline.is_err() {
                        burst_set.abort_all();
                        eprintln!("server 0 log: {:?}", deployment.servers[0].log());
                        eprintln!("server 1 log: {:?}", deployment.servers[1].log());
                        panic!("throughput burst {burst} timed out after 60s");
                    }
                    if !errors.is_empty() {
                        eprintln!("server 0 log: {:?}", deployment.servers[0].log());
                        eprintln!("server 1 log: {:?}", deployment.servers[1].log());
                        panic!(
                            "throughput burst {burst} had {} task failures:\n{}",
                            errors.len(),
                            errors.join("\n")
                        );
                    }
                    let elapsed = start_slot
                        .lock()
                        .await
                        .expect("start instant set")
                        .elapsed();
                    let cmd_per_sec = timed_calls as f64 / elapsed.as_secs_f64();
                    eprintln!(
                        "UMBEL_EXIT_BACKENDS_THROUGHPUT: burst={burst}/{BURSTS} callers={CALLERS} calls={timed_calls} elapsed_ms={} cmd_per_sec={cmd_per_sec:.1} pg=\"{pg_version}\" os={} profile={profile}",
                        elapsed.as_millis(),
                        std::env::consts::OS,
                    );
                    rates.push(cmd_per_sec);
                }
                phases.end(now_ms());
                let head_after = read_journal_seq();
                let total_journaled = head_after - head_before;
                let expected = timed_calls * BURSTS as u64 + CALLERS as u64;
                if total_journaled < expected {
                    // #5413: the cause of a short count is only in the servers' logs and the rows,
                    // so report both before the assertion below fails.
                    let evidence = journal_report::collect(
                        &mut deployment.servers,
                        &deployment.content,
                        state_schema.as_str(),
                        phases,
                        head_before,
                        head_after,
                    );
                    eprintln!("{evidence}");
                }
                assert!(
                    total_journaled >= expected,
                    "expected at least {expected} journaled commands (warmup + {BURSTS} bursts), got {total_journaled} (before={head_before}, after={head_after})"
                );
                let best = rates.iter().copied().fold(0.0_f64, f64::max);
                let figures = rates
                    .iter()
                    .map(|r| format!("{r:.1}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                // D243 as the owner decided on 2026-12-06 (#4390): 300 cmd/s is the target and
                // 200 the CI floor. On shared CI runners identical code measures about 280 to 590
                // cmd/s, so a best burst under 300 is the runner and only warns; under 200 is a
                // real slowdown (before #4370 the bursts declined to 193) and fails.
                // `println!`: the isolated-SoftHSM parent re-prints the child's stdout but keeps
                // only `UMBEL_EXIT_BACKENDS_THROUGHPUT:` lines from stderr. The leading newline
                // puts `::warning` at the start of a line for GitHub Actions.
                // Linux only, as the owner decided on 2026-12-10 (#4476): the floor holds on the
                // Linux runners, where every figure recorded cleared 200, but the shared macOS
                // runners' best bursts measure about 140 to 195 cmd/s on the same code, usually
                // under 200, which says nothing about the journal. Other platforms still run the
                // bursts and their checks above, and print their figures, but judge no throughput.
                if cfg!(target_os = "linux") {
                    if best < 300.0 {
                        println!(
                            "\n::warning title=Umbel exit throughput (#4390)::section 5.3 journal head-row throughput below 300 cmd/s: best of {BURSTS} bursts {best:.1} cmd/s ([{figures}], {timed_calls} calls each on {pg_version}, profile={profile})"
                        );
                    }
                    assert!(
                        best >= 200.0,
                        "section 5.3 journal head-row throughput below the 200 cmd/s CI floor (target 300): best of {BURSTS} bursts {best:.1} cmd/s ([{figures}], {timed_calls} calls each on {pg_version}, profile={profile})"
                    );
                }

                // ── F. Phase 5 point 6: tasks across instances + TASK_LOST when runner dies ──
                // Start a long `hold-wait` task on instance 0, poll on instance 1, kill instance 0,
                // and verify instance 1 reports `TASK_LOST` once its lease expires.
                let start_task = rpc(
                    &deployment.direct(0),
                    Some(&ada),
                    "tools/call",
                    Some("hold-wait"),
                    json!({
                        "name": "hold-wait",
                        "arguments": { "space": "alpha", "ms": 30_000 },
                        "_meta": hosted::meta(true),
                    }),
                )
                .await;
                assert_eq!(start_task.status, 200, "{}", start_task.text);
                let task_id = start_task.json()["result"]["taskId"]
                    .as_str()
                    .unwrap_or_else(|| panic!("expected taskId: {}", start_task.text))
                    .to_owned();

                // Instance 1 sees the task working via PostgreSQL @state.
                let poll_on_1 = rpc(
                    &deployment.direct(1),
                    Some(&ada),
                    "tasks/get",
                    Some(&task_id),
                    json!({ "taskId": task_id, "_meta": hosted::meta(true) }),
                )
                .await;
                assert_eq!(poll_on_1.status, 200, "{}", poll_on_1.text);
                assert_eq!(
                    poll_on_1.json()["result"]["status"],
                    json!("working"),
                    "peer instance 1 must see task working: {}",
                    poll_on_1.text
                );

                // Kill instance 0 (SIGKILL) and wait for instance 1 to report TASK_LOST.
                deployment.servers[0].kill();
                let mut final_body = Value::Null;
                let lost = eventually(90, async || {
                    let poll = rpc(
                        &deployment.direct(1),
                        Some(&ada),
                        "tasks/get",
                        Some(&task_id),
                        json!({ "taskId": task_id, "_meta": hosted::meta(true) }),
                    )
                    .await;
                    assert_eq!(poll.status, 200, "{}", poll.text);
                    final_body = poll.json();
                    final_body["result"]["status"] != json!("working")
                })
                .await;
                assert!(lost, "task never transitioned to TASK_LOST: {final_body}");
                assert_eq!(
                    final_body["result"]["result"]["structuredContent"]["error"]["code"],
                    json!("TASK_LOST"),
                    "expected TASK_LOST after runner crash: {final_body}"
                );
            });
        },
    );
}
