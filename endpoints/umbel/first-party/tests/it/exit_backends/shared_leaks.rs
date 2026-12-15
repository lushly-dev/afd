//! Exit point 5 (part B): PostgreSQL `instances = "shared"` port of phase 5's `hosted_leaks`
//! probe suite (every space and `@state` on PostgreSQL, every collection `source = "store"`, two
//! separate machine workspaces behind phase 5's balancer, all 7 plugins enabled: `sources`,
//! `knowledge`, `memory`, `context`, `components`, `ideas`, `hold`).
//!
//! Shares [`crate::hosted_leaks::inputs::PROBED`], [`crate::hosted_leaks::inputs::inputs`],
//! [`crate::hosted_leaks::inputs::unexpected`], and the exact document/hidden-write fixtures from
//! `hosted_leaks`, and ports all non-legacy probe modules (`differential` including the `#3295`
//! sync-signal bound and `beta` `sources-status` invariance, `absent` direct & non-direct
//! including `memory-forget` confirmation and post-probe liveness, `oracle` both ways including
//! hidden-space mutations, mixed `afd-batch`, readable-space 403 challenge, and space-less
//! listings, and `traces` including batch-item independence/opacity, `shared_events_count_no_calls`,
//! cross-principal `knowledge-changes` `trace` filter, and `usage-list` isolation).
//!
//! Differences from embedded `hosted_leaks`: (1) hidden documents are imported via CLI
//! `sources-import` rather than written to disk for `sources-sync` because every collection under
//! `shared` is store-held (D146); (2) `hosted_leaks::legacy` is embedded-only because pre-D233 v3
//! `events.jsonl` files do not exist on a fresh PostgreSQL `@state` schema.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use umbel_testkit_idp::ScriptedLogin;

use super::fixture::{SharedPgDeployment, run_with_isolated_softhsm};
use crate::hosted_leaks::inputs::{PROBED, inputs, unexpected};
use crate::hosted_leaks::{
    IDEA, MEMORY, PLANTED, PLUGINS, SHARING, TABLES, documents, hidden_documents,
};
use crate::support;
use crate::support::hosted::{self, accepted, asked, call, call_with};
use crate::support::leaks::{self, Served, comparable, differences};
use crate::support::net::Client;

const APPROVE_SCOPES: &str = "umbel:read umbel:write umbel:approve";
const ALL_SCOPES_WITH_ERASE: &str = "umbel:read umbel:write umbel:approve umbel:erase";
const LIMITS: &str = "\n[limits]\nip_requests_per_minute = 100000\ncalls_per_minute = 100000\n";

#[derive(Debug, Clone)]
struct Probe {
    command: String,
    input: Value,
    direct: bool,
    expect: Option<&'static str>,
}

impl Probe {
    fn label(&self) -> String {
        format!(
            "{} {} via {}",
            self.command,
            self.input,
            if self.direct {
                "tools/call"
            } else {
                "afd-call"
            }
        )
    }
}

#[derive(Debug, Default)]
struct Ids {
    bo_idea: String,
    bo_proposal: String,
    bo_record: String,
    bo_review: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Writes {
    Documents,
    Memory,
    Ideas,
    Proposal,
}

#[derive(Debug, Default)]
struct Hidden {
    record: Option<String>,
    batch: Vec<String>,
    idea: Option<String>,
    proposal: Option<String>,
}

impl Hidden {
    fn needles(&self) -> Vec<String> {
        let mut out: Vec<String> = [
            PLANTED,
            MEMORY,
            IDEA,
            "handbook/ada-secret",
            "handbook/eng-secret",
            "handbook/everyone-ada",
            "Ada secret",
            "Eng secret",
            "Ada everyone secret",
            "Ada private rollout",
            "Ada batch",
            "Ada review",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
        out.extend(
            [&self.record, &self.idea, &self.proposal]
                .into_iter()
                .flatten()
                .cloned(),
        );
        out.extend(self.batch.iter().cloned());
        out
    }
}

async fn ok(client: &Client, token: &str, command: &str, input: Value) -> Value {
    let answer = call(client, token, command, input).await;
    let res = hosted::result(&answer);
    assert_eq!(res["success"], json!(true), "{command}: {answer}");
    res["data"].clone()
}

fn first_id(data: &Value) -> String {
    fn walk(value: &Value) -> Option<String> {
        match value {
            Value::Object(members) => {
                if let Some(id) = members.get("id").and_then(Value::as_str) {
                    return Some(id.to_owned());
                }
                members.values().find_map(walk)
            }
            Value::Array(items) => items.iter().find_map(walk),
            _ => None,
        }
    }
    walk(data).unwrap_or_else(|| panic!("no id in {data}"))
}

fn find_key<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value {
        Value::Object(members) => members
            .get(key)
            .or_else(|| members.values().find_map(|v| find_key(v, key))),
        Value::Array(items) => items.iter().find_map(|v| find_key(v, key)),
        _ => None,
    }
}

async fn ask_with(client: &Client, token: &str, probe: &Probe, extra: Value) -> Value {
    if probe.direct {
        call_with(client, token, &probe.command, probe.input.clone(), extra).await
    } else {
        call_with(
            client,
            token,
            "afd-call",
            json!({ "command": probe.command, "input": probe.input }),
            extra,
        )
        .await
    }
}

async fn ask(client: &Client, token: &str, probe: &Probe) -> Value {
    ask_with(client, token, probe, json!({})).await
}

/// Build probes from `hosted_leaks::inputs`, adjusting only the single store-held collection
/// expectation (`sources-status { space: "alpha", collection: "handbook" }` refuses a store-held
/// collection with `SOURCES_STORE_HELD` per step 10, while `sources-status {}` succeeds).
fn probes_for_store_held(commands: &[&str], listed: &[String], ids: &Ids) -> Vec<Probe> {
    let mut out = Vec::new();
    for command in commands {
        for (input, expect) in inputs(command) {
            let text = input
                .to_string()
                .replace("<bo's idea>", &ids.bo_idea)
                .replace("<bo's proposal>", &ids.bo_proposal)
                .replace("<bo's record>", &ids.bo_record)
                .replace("<bo's review>", &ids.bo_review);
            let input: Value = serde_json::from_str(&text).unwrap();
            let expect = if *command == "sources-status" && input.get("collection").is_some() {
                Some("SOURCES_STORE_HELD")
            } else {
                expect
            };
            for direct in [false, true] {
                if direct && !listed.iter().any(|name| name == command) {
                    continue;
                }
                if !direct && leaks::LISTINGS.contains(command) {
                    continue;
                }
                out.push(Probe {
                    command: (*command).to_owned(),
                    input: input.clone(),
                    direct,
                    expect,
                });
            }
        }
    }
    out
}

async fn before_reading(deployment: &SharedPgDeployment, ada: &str, bo: &str) -> Ids {
    let client = deployment.client();
    ok(
        &client,
        ada,
        "knowledge-refresh",
        json!({ "space": "alpha" }),
    )
    .await;
    ok(&client, bo, "knowledge-refresh", json!({ "space": "beta" })).await;
    let bo_record = ok(
        &client,
        bo,
        "memory-remember",
        support::fact(
            "Bo's rollout note",
            "The canary rollout note of bo's own.",
            json!({ "space": "alpha" }),
        ),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_owned();
    ok(
        &client,
        ada,
        "memory-remember",
        support::fact(
            "Shared rollout fact",
            "The rollout fact ada shares with the space.",
            json!({ "space": "alpha", "share": "space" }),
        ),
    )
    .await;
    let captured = ok(
        &client,
        bo,
        "ideas-capture",
        json!({ "space": "alpha", "ideas": [{ "statement": "Roses want morning sun in the garden.", "type": "position" }] }),
    )
    .await;
    let bo_idea = first_id(&captured);
    let staged = ok(
        &client,
        bo,
        "ideas-review-stage",
        json!({ "space": "alpha", "name": "Bo review", "proposals": [{ "decide": "affirm", "idea": bo_idea, "version": 1, "reason": "Bo's own review." }] }),
    )
    .await;
    let bo_review = find_key(&staged, "review")
        .and_then(|r| r.as_str().or_else(|| r["id"].as_str()))
        .unwrap_or_else(|| panic!("no review in {staged}"))
        .to_owned();
    let proposed = ok(
        &client,
        bo,
        "knowledge-propose",
        json!({
            "space": "alpha",
            "idempotency_key": "bo-pg-proposal",
            "change": {
                "op": "create",
                "doc": "handbook/bo-proposed",
                "content": hosted::document("Bo proposed", &["principal:human:idp/bo"], "Bo's proposed page.")
            },
            "rationale": "Bo's page.",
            "evidence": [{ "kind": "text", "ref": "bo's notes" }],
        }),
    )
    .await;
    let bo_proposal = proposed["proposal"]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("{proposed}"))
        .to_owned();
    Ids {
        bo_idea,
        bo_proposal,
        bo_record,
        bo_review,
    }
}

async fn write_hidden_docs(deployment: &SharedPgDeployment, ada: &str) {
    deployment.import_files(&hidden_documents());
    let client = deployment.client();
    ok(
        &client,
        ada,
        "knowledge-refresh",
        json!({ "space": "alpha" }),
    )
    .await;
    let found = ok(
        &client,
        ada,
        "knowledge-search",
        json!({ "space": "alpha", "query": PLANTED }),
    )
    .await;
    assert!(found.to_string().contains("handbook/ada-secret"), "{found}");
}

async fn write_hidden(deployment: &SharedPgDeployment, ada: &str, writes: Writes) -> Hidden {
    let client = deployment.client();
    let mut hidden = Hidden::default();
    match writes {
        Writes::Documents => write_hidden_docs(deployment, ada).await,
        Writes::Memory => {
            let record = ok(
                &client,
                ada,
                "memory-remember",
                support::fact(
                    "Ada private rollout",
                    &format!("{MEMORY} the canary rollout ada keeps to herself."),
                    json!({ "space": "alpha" }),
                ),
            )
            .await["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let answer = call(
                &client,
                ada,
                "afd-batch",
                json!({ "commands": [
                    { "command": "memory-remember", "input": support::fact("Ada batch one", &format!("{MEMORY} one"), json!({ "space": "alpha" })) },
                    { "command": "memory-remember", "input": support::fact("Ada batch two", &format!("{MEMORY} two"), json!({ "space": "alpha" })) },
                ] }),
            )
            .await;
            let batch = hosted::result(&answer);
            assert_eq!(batch["success"], json!(true), "{answer}");
            for item in batch["results"].as_array().unwrap() {
                assert_eq!(item["result"]["success"], json!(true), "{answer}");
                hidden
                    .batch
                    .push(item["result"]["data"]["id"].as_str().unwrap().to_owned());
            }
            hidden.record = Some(record);
        }
        Writes::Ideas => {
            let captured = ok(
                &client,
                ada,
                "ideas-capture",
                json!({ "space": "alpha", "ideas": [{ "statement": format!("{IDEA} gardens want shade in summer."), "type": "position" }] }),
            )
            .await;
            let idea = first_id(&captured);
            ok(
                &client,
                ada,
                "ideas-review-stage",
                json!({ "space": "alpha", "name": "Ada review", "proposals": [{ "decide": "affirm", "idea": idea, "version": 1, "reason": "Ada's own review." }] }),
            )
            .await;
            hidden.idea = Some(idea);
        }
        Writes::Proposal => {
            let opened = ok(
                &client,
                ada,
                "knowledge-open",
                json!({ "space": "alpha", "doc": "handbook/ada-secret" }),
            )
            .await;
            let base = find_key(&opened, "contentHash")
                .and_then(Value::as_str)
                .unwrap()
                .to_owned();
            let proposed = ok(
                &client,
                ada,
                "knowledge-propose",
                json!({
                    "space": "alpha",
                    "idempotency_key": "ada-pg-proposal",
                    "change": {
                        "op": "update",
                        "doc": "handbook/ada-secret",
                        "baseHash": base,
                        "content": hosted::document("Ada secret", &["principal:human:idp/ada"], &format!("{PLANTED} ada's revised secret."))
                    },
                    "rationale": "Ada's page.",
                    "evidence": [{ "kind": "text", "ref": "ada's notes" }],
                }),
            )
            .await;
            hidden.proposal = Some(proposed["proposal"]["id"].as_str().unwrap().to_owned());
        }
    }
    hidden
}

async fn bo_events(client: &Client, bo: &str) -> (Vec<Value>, String) {
    let listed = ok(
        client,
        bo,
        "event-list",
        json!({ "space": "alpha", "limit": 200 }),
    )
    .await;
    let events = listed["events"].as_array().cloned().unwrap_or_default();
    assert_eq!(listed["hasMore"], json!(false), "{listed}");
    (events, listed["head"].as_str().unwrap_or("").to_owned())
}

fn mask_known_doc_run(
    mut answer: Value,
    command: &str,
    run_events: &BTreeSet<String>,
    head: &str,
) -> Value {
    if run_events.is_empty() {
        return answer;
    }
    let apply = |data: &mut Value| {
        let ours = |v: &Value| v.as_str().is_some_and(|id| run_events.contains(id));
        match command {
            "event-list" => {
                if let Some(events) = data.get_mut("events").and_then(Value::as_array_mut) {
                    events.retain(|e| !ours(&e["id"]));
                }
                for key in ["cursor", "head"] {
                    if data.get(key).is_some_and(ours) {
                        data[key] = json!(head);
                    }
                }
            }
            "space-list" => {
                for space in data["spaces"].as_array_mut().into_iter().flatten() {
                    if space.get("head").is_some_and(ours) {
                        space["head"] = json!(head);
                        if let Some(count) = space["events"].as_u64() {
                            space["events"] = json!(count - run_events.len() as u64);
                        }
                    }
                }
            }
            _ => {}
        }
    };
    if let Some(result) = answer.get_mut("result").and_then(Value::as_object_mut) {
        if let Some(sc) = result
            .get_mut("structuredContent")
            .and_then(|v| v.get_mut("data"))
        {
            apply(sc);
        }
        if let Some(items) = result.get_mut("content").and_then(Value::as_array_mut) {
            for item in items {
                if let Some(d) = item.get_mut("text").and_then(|t| t.get_mut("data")) {
                    apply(d);
                }
            }
        }
    }
    answer
}

fn absent_like(id: &str) -> String {
    let (prefix, rest) = id.split_once('-').unwrap_or(("", id));
    let rest: String = rest
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { 'a' } else { c })
        .collect();
    if prefix.is_empty() {
        rest
    } else {
        format!("{prefix}-{rest}")
    }
}

fn about(answer: &Value, id: &str) -> Value {
    let mut answer = comparable(answer.clone());
    if answer["result"].get("requestState").is_some() {
        answer["result"]["requestState"] = json!("<sealed>");
    }
    serde_json::from_str(&answer.to_string().replace(id, "<id>")).unwrap()
}

fn confirmed(prompt: &Value) -> Value {
    let result = &prompt["result"];
    let requests = result["inputRequests"].as_object().unwrap();
    let mut responses = serde_json::Map::new();
    for (name, request) in requests {
        assert_eq!(request["params"]["mode"], json!("form"), "{prompt}");
        responses.insert(
            name.clone(),
            json!({ "action": "accept", "content": { "confirm": true } }),
        );
    }
    json!({ "inputResponses": responses, "requestState": result["requestState"] })
}

fn traces(value: &Value) -> Vec<String> {
    fn walk(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::Object(members) => {
                for (key, member) in members {
                    if (key == "traceId" || key == "trace")
                        && let Some(text) = member.as_str()
                    {
                        out.push(text.to_owned());
                    }
                    walk(member, out);
                }
            }
            Value::Array(items) => items.iter().for_each(|v| walk(v, out)),
            Value::String(text) => {
                if let Ok(parsed) = serde_json::from_str::<Value>(text)
                    && (parsed.is_object() || parsed.is_array())
                {
                    walk(&parsed, out);
                }
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(value, &mut out);
    out
}

fn opaque_trace(trace: &str) -> bool {
    trace.len() == 32
        && trace
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && trace.bytes().any(|b| b != b'0')
}

fn reply_shape(reply: &support::net::Reply) -> Value {
    let challenge = reply
        .headers
        .get("www-authenticate")
        .map(|h| h.to_str().unwrap().to_owned());
    let body =
        serde_json::from_str::<Value>(&reply.text).map_or_else(|_| json!(reply.text), comparable);
    json!({ "status": reply.status, "challenge": challenge, "body": body })
}

fn reply_code(reply: &support::net::Reply) -> String {
    if reply.status != 200 {
        return String::new();
    }
    let body: Value = reply.json();
    hosted::result(&body)["error"]["code"]
        .as_str()
        .unwrap_or("")
        .to_owned()
}

async fn in_space(
    client: &Client,
    token: &str,
    command: &str,
    input: &Value,
    space: &str,
    direct: bool,
) -> support::net::Reply {
    let mut input = input.clone();
    input["space"] = json!(space);
    if direct {
        hosted::call_raw(client, token, command, input, json!({})).await
    } else {
        hosted::call_raw(
            client,
            token,
            "afd-call",
            json!({ "command": command, "input": input }),
            json!({}),
        )
        .await
    }
}

fn names_space(value: &Value, space: &str) -> bool {
    match value {
        Value::Object(members) => members
            .iter()
            .any(|(key, v)| key == space || names_space(v, space)),
        Value::Array(items) => items.iter().any(|v| names_space(v, space)),
        Value::String(text) => {
            text == space
                || text.starts_with(&format!("{space}/"))
                || text.starts_with(&format!("{space}:"))
        }
        _ => false,
    }
}

/// Re-run phase 5's `hosted_leaks` suite with every space and `@state` on PostgreSQL across two
/// `instances = "shared"` machines behind the balancer:
/// 1. `every_served_read_command_has_a_probe`
/// 2. Differential probes for all four `Writes` kinds (`Memory`, `Ideas`, `Documents`, `Proposal`)
///    across all 46 read commands (`afd-call` + direct `tools/call`) on both processes.
/// 3. `absent`: all 14 hidden-id probes answer identically to absent ids through confirmation.
/// 4. `oracle`: space oracle both ways across all `>= 30` spaced read commands, 403 paths, and
///    space-less listings.
/// 5. `traces`: usage isolation, opaque writer trace ids, and zero trace-id leakage to `bo` on
///    events, stored memory history, `knowledge-describe`/`knowledge-changes`, and `ideas-open`.
#[test]
fn point5_hosted_leaks_on_postgres() {
    run_with_isolated_softhsm(
        "exit_backends::shared_leaks::point5_hosted_leaks_on_postgres",
        |hsm| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(4)
                .enable_all()
                .build()
                .expect("tokio runtime");
            rt.block_on(async move {
            let deployment = SharedPgDeployment::start(
                hsm,
                &PLUGINS,
                TABLES,
                LIMITS,
                &[SHARING],
                &documents(),
                None,
            )
            .await;
            let client = deployment.client();
            let ada_all = deployment
                .login_token_for("ada", hosted::APP, ALL_SCOPES_WITH_ERASE)
                .await;
            let ada = deployment
                .login_token_for("ada", hosted::APP, APPROVE_SCOPES)
                .await;
            let bo = deployment.login_token("bo").await;
            let cy = deployment
                .enterprise_token("cy", hosted::ALL_SCOPES)
                .await;
            let bo_alpha = deployment
                .login_token_for("bo", hosted::APP, "umbel:read:alpha")
                .await;

            // ── 0. Payload trace-id absence & opaque stamped metadata (`bos_own_answers_carry_no_trace_id`) ──
            // Run BEFORE `before_reading` writes any events owned by bo so `event-list` (including
            // its raw MCP `content` text) carries zero payload trace ids and only AFD's opaque T1
            // stamped `metadata.traceId`, matching phase 5 verbatim.
            let mut own_traces = BTreeSet::new();
            for (cmd, input) in [
                ("auth-show", json!({})),
                ("memory-recall", json!({ "query": "rollout" })),
                ("usage-list", json!({})),
                ("event-list", json!({})),
            ] {
                let ans = call(&client, &bo, cmd, input).await;
                assert!(
                    traces(&comparable(ans.clone())).is_empty(),
                    "bo's own {cmd} payload leaked a trace id: {ans}"
                );
                let stamped = hosted::result(&ans)["metadata"]["traceId"]
                    .as_str()
                    .unwrap_or_else(|| panic!("bo's own {cmd} missing stamped traceId: {ans}"))
                    .to_owned();
                assert!(
                    opaque_trace(&stamped),
                    "bo's own {cmd} stamped traceId must be opaque: {stamped}: {ans}"
                );
                assert_eq!(
                    traces(&ans),
                    vec![stamped.clone(), stamped.clone()],
                    "bo's own {cmd} carried trace ids outside metadata.traceId: {ans}"
                );
                assert!(
                    own_traces.insert(stamped),
                    "bo's own {cmd} reused a stamped traceId: {ans}"
                );
            }

            // ── 1. Every served read command has a probe ──
            let probed_set: BTreeSet<String> = PROBED.iter().map(|s| (*s).to_owned()).collect();
            for (who, token) in [("ada", &ada_all), ("bo", &bo)] {
                let reads: BTreeSet<String> = leaks::served(&client, token)
                    .await
                    .into_iter()
                    .filter(|s| s.read)
                    .map(|s| s.name)
                    .collect();
                let unprobed: Vec<&String> = reads.difference(&probed_set).collect();
                let gone: Vec<&String> = probed_set.difference(&reads).collect();
                assert!(
                    unprobed.is_empty() && gone.is_empty(),
                    "{who} on PG: unprobed={unprobed:?}, gone={gone:?}"
                );
            }
            let cy_reads: BTreeSet<String> = leaks::served(&client, &cy)
                .await
                .into_iter()
                .filter(|s| s.read)
                .map(|s| s.name)
                .collect();
            assert!(cy_reads.is_subset(&probed_set), "cy on PG: {cy_reads:?}");

            // Seed bo's baseline records/ideas/proposal.
            let ids = before_reading(&deployment, &ada, &bo).await;
            let listed = leaks::tool_names(&client, &bo).await;
            let probes = probes_for_store_held(&PROBED, &listed, &ids);

            // ── 2. Differentials across all 4 write kinds (Memory, Ideas, Documents, Proposal) ──
            let mut all_hidden = Hidden::default();
            for writes in [
                Writes::Memory,
                Writes::Ideas,
                Writes::Documents,
                Writes::Proposal,
            ] {
                let mut before = Vec::with_capacity(probes.len());
                for p in &probes {
                    let ans = comparable(ask(&client, &bo, p).await);
                    if let Some(why) = unexpected(&ans, p.expect) {
                        panic!("{writes:?} before on PG: {}: {why}: {ans}", p.label());
                    }
                    before.push(ans);
                }

                let before_ev = if writes == Writes::Documents {
                    Some(bo_events(&client, &bo).await)
                } else {
                    None
                };

                let beta_status_before = if matches!(writes, Writes::Documents) {
                    Some(
                        ok(
                            &client,
                            &bo,
                            "sources-status",
                            json!({ "space": "beta" }),
                        )
                        .await,
                    )
                } else {
                    None
                };

                let hidden = write_hidden(&deployment, &ada, writes).await;
                if let Some(before_beta) = beta_status_before {
                    let after_beta = ok(
                        &client,
                        &bo,
                        "sources-status",
                        json!({ "space": "beta" }),
                    )
                    .await;
                    assert_eq!(
                        before_beta, after_beta,
                        "refreshing alpha must not change beta's sources-status (including lastSync.at)"
                    );
                }
                if hidden.record.is_some() {
                    all_hidden.record = hidden.record.clone();
                }
                if !hidden.batch.is_empty() {
                    all_hidden.batch = hidden.batch.clone();
                }
                if hidden.idea.is_some() {
                    all_hidden.idea = hidden.idea.clone();
                }
                if hidden.proposal.is_some() {
                    all_hidden.proposal = hidden.proposal.clone();
                }

                let (run_events, head) = if let Some((ev_before, head)) = before_ev {
                    let seen: BTreeSet<String> = ev_before
                        .iter()
                        .filter_map(|e| e["id"].as_str().map(str::to_owned))
                        .collect();
                    let (ev_now, _) = bo_events(&client, &bo).await;
                    let added: Vec<&Value> = ev_now
                        .iter()
                        .filter(|e| e["id"].as_str().is_some_and(|id| !seen.contains(id)))
                        .collect();
                    // Hold the #3295 accepted-signal bound on store-held collections: require at
                    // least one added event (positive control), and verify every event bo sees
                    // from `Writes::Documents` is `sources-sync`, `sources-import` (store-held
                    // equivalent of `sources-sync`), or `knowledge-index`, readable by the space
                    // and carrying no trace id of ada's (with `provenance.traceId` key present).
                    assert!(
                        !added.is_empty(),
                        "the #3295 accepted signal produced zero events on PG"
                    );
                    let mut run = BTreeSet::new();
                    for ev in added {
                        let cmd = ev["command"].as_str().unwrap_or("");
                        assert!(
                            matches!(cmd, "sources-sync" | "sources-import" | "knowledge-index"),
                            "bo saw an event beyond #3295's accepted signal on PG: {ev}"
                        );
                        assert_eq!(ev["provenance"]["access"], json!(["space"]), "{ev}");
                        assert!(
                            ev["provenance"]
                                .as_object()
                                .is_some_and(|p| p.contains_key("traceId")),
                            "the envelope must keep its traceId key: {ev}"
                        );
                        assert!(ev.get("traceId").is_none(), "{ev}");
                        assert_eq!(ev["provenance"]["traceId"], Value::Null, "{ev}");
                        if let Some(id) = ev["id"].as_str() {
                            run.insert(id.to_owned());
                        }
                    }
                    (run, head)
                } else {
                    (BTreeSet::new(), String::new())
                };

                let before_masked: Vec<Value> = probes
                    .iter()
                    .zip(before)
                    .map(|(p, ans)| mask_known_doc_run(ans, &p.command, &run_events, &head))
                    .collect();

                let needles = hidden.needles();
                let mut failures = Vec::new();
                for process in 0..2 {
                    let direct = deployment.direct(process);
                    for (p, was) in probes.iter().zip(&before_masked) {
                        let reply = ask(&direct, &bo, p).await;
                        let raw = reply.to_string();
                        let is = mask_known_doc_run(comparable(reply), &p.command, &run_events, &head);
                        if *was != is {
                            failures.push(format!(
                                "PG process {process}: {} changed:\n  {}",
                                p.label(),
                                differences(was, &is).join("\n  ")
                            ));
                        }
                        let asked_str = p.input.to_string();
                        for needle in &needles {
                            if !asked_str.contains(needle.as_str()) && raw.contains(needle.as_str()) {
                                failures.push(format!(
                                    "PG process {process}: {} leaked `{needle}`",
                                    p.label()
                                ));
                            }
                        }
                    }
                }
                assert!(
                    failures.is_empty(),
                    "PG differential {writes:?} failed ({} issues):\n{}",
                    failures.len(),
                    failures.join("\n")
                );
            }

            // ── 3. Absent: ada's hidden ids answer bo identically to absent ids (direct & afd-call) ──
            let record = all_hidden.record.clone().unwrap();
            let idea = all_hidden.idea.clone().unwrap();
            let proposal = all_hidden.proposal.clone().unwrap();
            let absent_cases: Vec<(&str, Value, String)> = vec![
                ("memory-show", json!({ "id": "<id>" }), record.clone()),
                ("memory-show", json!({ "id": "<id>", "history": true }), record.clone()),
                ("memory-invalidate", json!({ "id": "<id>", "reason": "wrong" }), record.clone()),
                ("memory-forget", json!({ "ids": ["<id>"] }), record.clone()),
                ("ideas-open", json!({ "id": "<id>" }), idea.clone()),
                ("knowledge-proposal-show", json!({ "proposal": "<id>" }), proposal.clone()),
                ("knowledge-withdraw", json!({ "proposal": "<id>" }), proposal.clone()),
                ("knowledge-open", json!({ "doc": "<id>" }), "handbook/ada-secret".into()),
                ("knowledge-describe", json!({ "doc": "<id>" }), "handbook/eng-secret".into()),
                ("knowledge-find", json!({ "doc": "<id>", "pattern": PLANTED }), "handbook/ada-secret".into()),
                ("knowledge-related", json!({ "doc": "<id>" }), "handbook/ada-secret".into()),
                ("knowledge-neighbors", json!({ "doc": "<id>" }), "handbook/ada-secret".into()),
                ("knowledge-outline", json!({ "doc": "<id>" }), "handbook/ada-secret".into()),
                ("knowledge-path", json!({ "from": "<id>", "to": "handbook/plan" }), "handbook/ada-secret".into()),
            ];
            let mut completed_confirmations = 0usize;
            for (cmd, template, hidden_id) in &absent_cases {
                let fake_id = if hidden_id.starts_with("handbook/") {
                    "handbook/absent-page".to_owned()
                } else {
                    absent_like(hidden_id)
                };
                for direct in [false, true] {
                    if direct && !listed.iter().any(|name| name == cmd) {
                        continue;
                    }
                    let mk = |id: &str| {
                        let s = template.to_string().replace("<id>", id);
                        Probe {
                            command: (*cmd).to_owned(),
                            input: serde_json::from_str(&s).unwrap(),
                            direct,
                            expect: None,
                        }
                    };
                    let mut answers = Vec::new();
                    for asked_id in [hidden_id.as_str(), fake_id.as_str()] {
                        let p = mk(asked_id);
                        let first = ask(&client, &bo, &p).await;
                        if *cmd == "memory-forget" {
                            assert_eq!(
                                first["result"]["resultType"],
                                json!("input_required"),
                                "{}: a forget must ask for confirmation first: {first}",
                                p.label()
                            );
                        }
                        let mut both = vec![about(&first, asked_id)];
                        if first["result"]["resultType"] == json!("input_required") {
                            let last = ask_with(&client, &bo, &p, confirmed(&first)).await;
                            assert_ne!(
                                last["result"]["resultType"],
                                json!("input_required"),
                                "{}: confirmed retry asked again: {last}",
                                p.label()
                            );
                            if *cmd == "memory-forget" {
                                let receipt = &last["result"]["structuredContent"];
                                assert_eq!(receipt["success"], json!(true), "{last}");
                                assert_eq!(receipt["data"]["erased"], json!(0), "{last}");
                                assert!(
                                    receipt["data"]["notFound"]
                                        .as_array()
                                        .is_some_and(|ids| ids.iter().any(|v| v == asked_id)),
                                    "{last}"
                                );
                            }
                            both.push(about(&last, asked_id));
                            completed_confirmations += 1;
                        }
                        answers.push(both);
                    }
                    assert_eq!(
                        answers[0], answers[1],
                        "PG absent probe `{cmd}` (direct={direct}) differed between hidden `{hidden_id}` and absent `{fake_id}`"
                    );
                }
            }
            assert!(
                completed_confirmations >= 2,
                "expected at least 2 memory-forget confirmations completed, got {completed_confirmations}"
            );
            // Confirm nothing of ada's changed: bo's invalidate, forget, and withdraw were refused.
            let ada_mem_after = ok(
                &client,
                &ada,
                "memory-show",
                json!({ "space": "alpha", "id": record }),
            )
            .await;
            assert_eq!(ada_mem_after["state"], json!("live"), "{ada_mem_after}");
            assert_eq!(
                ada_mem_after["record"]["recordVersion"],
                json!(1),
                "{ada_mem_after}"
            );
            let ada_prop_after = ok(
                &client,
                &ada,
                "knowledge-proposal-show",
                json!({ "space": "alpha", "proposal": proposal }),
            )
            .await;
            assert!(
                ada_prop_after.to_string().contains("\"pending\""),
                "ada's proposal must remain pending: {ada_prop_after}"
            );

            // ── 4. Space oracle both ways (reads, 403 mutation & mixed batch, space-less listings) ──
            let served = leaks::served(&client, &bo).await;
            let spaced: Vec<&Served> = served
                .iter()
                .filter(|s| s.read && s.inputs.contains("space"))
                .collect();
            assert!(spaced.len() >= 30, "expected >=30 spaced read commands, got {}", spaced.len());
            let hidden_from: [(&str, &str); 3] =
                [("ada", &ada), ("cy", &cy), ("bo reading alpha", &bo_alpha)];
            let mut oracle_failures = Vec::new();
            for cmd in &spaced {
                let cmd_probes = probes_for_store_held(&[cmd.name.as_str()], &listed, &ids);
                for probe in &cmd_probes {
                    for (who, token) in &hidden_from {
                        let unreadable = in_space(&client, token, &probe.command, &probe.input, "beta", probe.direct).await;
                        let undeclared = in_space(&client, token, &probe.command, &probe.input, "gamma", probe.direct).await;
                        if reply_shape(&undeclared) != reply_shape(&unreadable) {
                            oracle_failures.push(format!("{who}: {} beta != gamma", probe.label()));
                        }
                        if reply_code(&unreadable) != "SPACE_NOT_READABLE" {
                            oracle_failures.push(format!("{who}: {} beta code != SPACE_NOT_READABLE", probe.label()));
                        }
                    }
                    for (who, token, space) in [
                        ("bo", bo.as_str(), "beta"),
                        ("bo", bo.as_str(), "alpha"),
                        ("bo reading alpha", bo_alpha.as_str(), "alpha"),
                        ("cy", cy.as_str(), "alpha"),
                    ] {
                        let readable = in_space(&client, token, &probe.command, &probe.input, space, probe.direct).await;
                        let undeclared = in_space(&client, token, &probe.command, &probe.input, "gamma", probe.direct).await;
                        if reply_code(&readable) == "SPACE_NOT_READABLE"
                            || reply_shape(&readable) == reply_shape(&undeclared)
                        {
                            oracle_failures.push(format!("{who}: {} in {space} answered as hidden", probe.label()));
                        }
                    }
                }
            }
            // 403 path: hidden-space mutation and mixed `afd-batch` answer identically to an
            // undeclared space without leaking `umbel:write:beta`.
            let remember_oracle = support::fact("Oracle", "oracle text", json!({}));
            for (who, token) in &hidden_from {
                for direct in [false, true] {
                    let unreadable = in_space(&client, token, "memory-remember", &remember_oracle, "beta", direct).await;
                    let undeclared = in_space(&client, token, "memory-remember", &remember_oracle, "gamma", direct).await;
                    assert_eq!(
                        reply_shape(&undeclared),
                        reply_shape(&unreadable),
                        "{who}: memory-remember (direct={direct}) beta != gamma"
                    );
                    assert_eq!(
                        reply_code(&unreadable),
                        "SPACE_NOT_READABLE",
                        "{who}: {}",
                        unreadable.text
                    );
                    assert!(
                        !unreadable.text.contains("umbel:write:beta"),
                        "{who}: leaked beta scope: {}",
                        unreadable.text
                    );
                }
                let batch = |space: &str| {
                    json!({ "commands": [
                        { "command": "knowledge-search", "input": { "space": "alpha", "query": "rollout" } },
                        { "command": "memory-remember", "input": { "space": space, "class": "semantic", "subject": "s", "text": "t" } },
                    ] })
                };
                let unreadable = hosted::call_raw(&client, token, "afd-batch", batch("beta"), json!({})).await;
                let undeclared = hosted::call_raw(&client, token, "afd-batch", batch("gamma"), json!({})).await;
                assert_eq!(
                    reply_shape(&undeclared),
                    reply_shape(&unreadable),
                    "{who}: mixed afd-batch beta != gamma"
                );
            }
            // Readable space without write scope answers 403 naming `umbel:write:alpha`.
            let no_write = in_space(&client, &bo_alpha, "memory-remember", &remember_oracle, "alpha", true).await;
            assert_eq!(no_write.status, 403, "{}", no_write.text);
            let challenge = no_write.headers["www-authenticate"].to_str().unwrap();
            assert!(challenge.contains("umbel:write:alpha"), "{challenge}");

            // All space-less listings and `plugin-show` must not name `beta` to `hidden_from`.
            for cmd in [
                "space-list",
                "workspace-show",
                "plugin-list",
                "skill-list",
                "auth-show",
                "event-list",
            ] {
                for (who, token) in &hidden_from {
                    let ans = comparable(call(&client, token, cmd, json!({})).await);
                    assert!(
                        !names_space(&ans["result"]["structuredContent"], "beta"),
                        "{who}: {cmd} named beta: {ans}"
                    );
                }
            }
            for plugin in PLUGINS {
                for (who, token) in &hidden_from {
                    let ans = comparable(call(&client, token, "plugin-show", json!({ "plugin": plugin })).await);
                    assert!(
                        !names_space(&ans["result"]["structuredContent"], "beta"),
                        "{who}: plugin-show {plugin} named beta: {ans}"
                    );
                }
            }
            let bo_sp_list = ok(&client, &bo, "space-list", json!({})).await;
            assert!(names_space(&bo_sp_list, "beta"), "bo must see beta in space-list: {bo_sp_list}");
            assert!(
                oracle_failures.is_empty(),
                "PG space oracle failures ({}):\n{}",
                oracle_failures.len(),
                oracle_failures.join("\n")
            );

            // ── 5. Traces & usage isolation on PostgreSQL @state (full `hosted_leaks::traces`) ──
            // 5a. Bo's own answers carry only their own opaque stamped `metadata.traceId` and zero
            //     payload trace ids, and in `event-list` bo sees zero trace ids on any event written
            //     by ada (while his own writes keep opaque ids).
            let mut post_traces = BTreeSet::new();
            for (cmd, input) in [
                ("auth-show", json!({})),
                ("memory-recall", json!({ "query": "rollout" })),
                ("usage-list", json!({})),
            ] {
                let ans = call(&client, &bo, cmd, input).await;
                assert!(
                    traces(&comparable(ans.clone())).is_empty(),
                    "bo's own {cmd} payload leaked a trace id: {ans}"
                );
                let stamped = hosted::result(&ans)["metadata"]["traceId"]
                    .as_str()
                    .unwrap_or_else(|| panic!("bo's own {cmd} missing stamped traceId: {ans}"))
                    .to_owned();
                assert!(
                    opaque_trace(&stamped),
                    "bo's own {cmd} stamped traceId must be opaque: {stamped}: {ans}"
                );
                assert_eq!(
                    traces(&ans),
                    vec![stamped.clone(), stamped.clone()],
                    "bo's own {cmd} carried trace ids outside metadata.traceId: {ans}"
                );
                assert!(
                    post_traces.insert(stamped),
                    "bo's own {cmd} reused a stamped traceId: {ans}"
                );
            }
            let bo_ev_own_check = call(&client, &bo, "event-list", json!({})).await;
            let bo_ev_meta = &bo_ev_own_check["result"]["structuredContent"]["metadata"];
            let bo_ev_trace = bo_ev_meta["traceId"]
                .as_str()
                .unwrap_or_else(|| panic!("bo's event-list missing stamped traceId: {bo_ev_own_check}"))
                .to_owned();
            assert!(
                opaque_trace(&bo_ev_trace),
                "bo's event-list metadata traceId must be opaque: {bo_ev_own_check}"
            );
            assert_eq!(
                traces(bo_ev_meta),
                vec![bo_ev_trace],
                "bo's event-list metadata leaked an extra trace id: {bo_ev_own_check}"
            );
            for ev in bo_ev_own_check["result"]["structuredContent"]["data"]["events"]
                .as_array()
                .expect("events array")
            {
                let principal = ev["provenance"]["principal"].as_str().unwrap_or("");
                if principal != "human:idp/bo" {
                    assert!(
                        traces(ev).is_empty(),
                        "bo's event-list leaked non-bo trace id: {ev}"
                    );
                } else {
                    assert!(
                        traces(ev).iter().all(|t| opaque_trace(t)),
                        "bo's own event trace id must be opaque: {ev}"
                    );
                }
            }

            // 5b. Batch-item trace independence and opacity (#3406/#3430): ada writes
            //     `[private, shared]` in `afd-batch`; bo sees zero trace ids on the shared event
            //     and in `memory-show`, while ada sees two distinct, unrelated opaque trace ids.
            let batch_ans = call(
                &client,
                &ada,
                "afd-batch",
                json!({ "commands": [
                    { "command": "memory-remember", "input": support::fact("Ada PG batch private", "private one", json!({ "space": "alpha" })) },
                    { "command": "memory-remember", "input": support::fact("Ada PG batch shared", "shared two", json!({ "space": "alpha", "share": "space" })) },
                ] }),
            )
            .await;
            let batch_res = hosted::result(&batch_ans);
            let batch_item_id = |index: usize| {
                find_key(&batch_res, "results")
                    .and_then(|items| find_key(&items[index], "data"))
                    .and_then(|data| data.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| panic!("missing batch item {index} id: {batch_ans}"))
                    .to_owned()
            };
            let (batch_hidden_id, batch_shared_id) = (batch_item_id(0), batch_item_id(1));

            let event_traces_for = |events_data: &Value, rec_id: &str| -> Vec<String> {
                let ev = events_data["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|e| e["record"]["id"] == json!(rec_id))
                    .unwrap_or_else(|| panic!("missing event for {rec_id}: {events_data}"));
                assert!(
                    ev["provenance"]
                        .as_object()
                        .is_some_and(|p| p.contains_key("traceId")),
                    "the envelope must keep its traceId key: {ev}"
                );
                match ev.get("traceId") {
                    Some(top) => {
                        assert!(top.is_string(), "{ev}");
                        assert_eq!(top, &ev["provenance"]["traceId"], "{ev}");
                    }
                    None => assert_eq!(ev["provenance"]["traceId"], Value::Null, "{ev}"),
                }
                traces(ev)
            };

            let bo_ev_all = ok(&client, &bo, "event-list", json!({ "space": "alpha", "limit": 200 })).await;
            assert!(
                event_traces_for(&bo_ev_all, &batch_shared_id).is_empty(),
                "bo must see zero trace ids on ada's shared batch event"
            );
            let ada_ev_all = ok(&client, &ada, "event-list", json!({ "space": "alpha", "limit": 200 })).await;
            let ada_t0 = event_traces_for(&ada_ev_all, &batch_hidden_id);
            let ada_t1 = event_traces_for(&ada_ev_all, &batch_shared_id);
            assert!(!ada_t0.is_empty() && ada_t0.iter().all(|t| opaque_trace(t)), "{ada_t0:?}");
            assert!(!ada_t1.is_empty() && ada_t1.iter().all(|t| opaque_trace(t)), "{ada_t1:?}");
            assert_ne!(ada_t0[0], ada_t1[0], "batch items must not share a trace id");
            for t in &ada_t1 {
                assert!(
                    !t.starts_with(&ada_t0[0]),
                    "second batch item trace must not derive from first: {ada_t0:?} vs {ada_t1:?}"
                );
            }

            // Memory-show history on batch shared item: bo sees zero trace ids; ada sees opaque.
            let bo_mem_show = ok(
                &client,
                &bo,
                "memory-show",
                json!({ "space": "alpha", "id": batch_shared_id, "history": true }),
            )
            .await;
            assert!(
                traces(&bo_mem_show).is_empty(),
                "bo must see zero trace ids in memory-show: {bo_mem_show}"
            );
            let ada_mem_show = ok(
                &client,
                &ada,
                "memory-show",
                json!({ "space": "alpha", "id": batch_shared_id, "history": true }),
            )
            .await;
            let ada_mem_traces = traces(&ada_mem_show);
            assert!(
                !ada_mem_traces.is_empty() && ada_mem_traces.iter().all(|t| opaque_trace(t)),
                "ada must see opaque trace id in memory-show: {ada_mem_show}"
            );

            // 5c. `shared_events_count_no_calls_between_them`: two shared records on instance 0
            //     with three private records between them -> bo sees no trace ids, ada's are opaque.
            let one = deployment.direct(0);
            let shared_1 = ok(
                &one,
                &ada,
                "memory-remember",
                support::fact("Ada PG shared first", "shared 1", json!({ "space": "alpha", "share": "space" })),
            )
            .await["id"]
                .as_str()
                .unwrap()
                .to_owned();
            for n in 0..3 {
                ok(
                    &one,
                    &ada,
                    "memory-remember",
                    support::fact(&format!("Ada PG private {n}"), "private", json!({ "space": "alpha" })),
                )
                .await;
            }
            let shared_2 = ok(
                &one,
                &ada,
                "memory-remember",
                support::fact("Ada PG shared second", "shared 2", json!({ "space": "alpha", "share": "space" })),
            )
            .await["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let bo_ev_2 = ok(&client, &bo, "event-list", json!({ "space": "alpha", "limit": 200 })).await;
            for sid in [&shared_1, &shared_2] {
                assert!(
                    event_traces_for(&bo_ev_2, sid).is_empty(),
                    "bo must see zero trace ids on {sid}"
                );
            }
            let ada_ev_2 = ok(&client, &ada, "event-list", json!({ "space": "alpha", "limit": 200 })).await;
            for sid in [&shared_1, &shared_2] {
                let ts = event_traces_for(&ada_ev_2, sid);
                assert!(!ts.is_empty() && ts.iter().all(|t| opaque_trace(t)), "{sid}: {ts:?}");
            }

            // 5d. Shared document created via proposal + person-page approval on store-held
            //     collection: bo's `knowledge-describe` and `knowledge-changes` carry zero trace
            //     ids of ada, AND bo's `knowledge-changes` `trace` filter returns 0 for ada's trace
            //     id while ada's own filter matches >= 1. Also verify `knowledge-proposal-show` on
            //     a batch-proposed doc hides ada's trace id from bo.
            let prop_batch = call(
                &client,
                &ada,
                "afd-batch",
                json!({ "commands": [
                    { "command": "memory-remember", "input": support::fact("Ada before propose", "private before propose", json!({ "space": "alpha" })) },
                    { "command": "knowledge-propose", "input": {
                        "space": "alpha",
                        "idempotency_key": "shared-trace-doc",
                        "change": {
                            "op": "create",
                            "doc": "handbook/trace-shared",
                            "content": hosted::document("Trace shared", &[], "Shared store-held doc for trace check.")
                        },
                        "rationale": "Trace check.",
                        "evidence": [{ "kind": "text", "ref": "notes" }],
                    } },
                ] }),
            )
            .await;
            let doc_prop = find_key(&hosted::result(&prop_batch), "results")
                .and_then(|items| find_key(&items[1], "data"))
                .and_then(|data| data.get("proposal"))
                .and_then(|p| p.get("id"))
                .and_then(Value::as_str)
                .unwrap_or_else(|| panic!("missing proposal id: {prop_batch}"))
                .to_owned();
            let bo_prop_show = ok(
                &client,
                &bo,
                "knowledge-proposal-show",
                json!({ "space": "alpha", "proposal": doc_prop }),
            )
            .await;
            assert!(
                traces(&bo_prop_show).is_empty(),
                "bo must see zero trace ids in knowledge-proposal-show: {bo_prop_show}"
            );
            let ada_prop_show = ok(
                &client,
                &ada,
                "knowledge-proposal-show",
                json!({ "space": "alpha", "proposal": doc_prop }),
            )
            .await;
            let ada_prop_traces = traces(&ada_prop_show);
            assert!(
                !ada_prop_traces.is_empty() && ada_prop_traces.iter().all(|t| opaque_trace(t)),
                "ada must see opaque trace id in knowledge-proposal-show: {ada_prop_show}"
            );

            let prompt = call(&client, &ada, "knowledge-approve", json!({ "space": "alpha", "proposal": doc_prop })).await;
            let ask = asked(&prompt);
            let logged = deployment.browser_login(&client, &ask.path(), ScriptedLogin::user("ada")).await;
            assert_eq!(logged.page.status, 200, "{}", logged.page.text);
            let dec = deployment.browser_decide(&client, &ask.path(), &logged, "approve").await;
            assert_eq!(dec.status, 200, "{}", dec.text);
            let applied = call_with(&client, &ada, "knowledge-approve", json!({ "space": "alpha", "proposal": doc_prop }), accepted(&ask.state)).await;
            assert_eq!(hosted::result(&applied)["success"], json!(true), "{applied}");

            let bo_desc = ok(&client, &bo, "knowledge-describe", json!({ "space": "alpha", "doc": "handbook/trace-shared" })).await;
            assert!(traces(&bo_desc).is_empty(), "bo must see zero trace ids in knowledge-describe: {bo_desc}");
            let ada_desc = ok(&client, &ada, "knowledge-describe", json!({ "space": "alpha", "doc": "handbook/trace-shared" })).await;
            let ada_doc_trace = ada_desc["envelope"]["traceId"]
                .as_str()
                .unwrap_or_else(|| panic!("ada must see her own envelope.traceId: {ada_desc}"))
                .to_owned();
            assert!(opaque_trace(&ada_doc_trace), "expected opaque doc trace: {ada_doc_trace}");
            let bo_changes = ok(&client, &bo, "knowledge-changes", json!({ "space": "alpha", "limit": 200 })).await;
            assert!(traces(&bo_changes).is_empty(), "bo must see zero trace ids in knowledge-changes: {bo_changes}");
            let bo_filtered = ok(
                &client,
                &bo,
                "knowledge-changes",
                json!({ "space": "alpha", "trace": ada_doc_trace, "limit": 200 }),
            )
            .await;
            assert_eq!(
                bo_filtered["count"],
                json!(0),
                "bo's knowledge-changes trace filter must not match ada's trace id: {bo_filtered}"
            );
            let ada_filtered = ok(
                &client,
                &ada,
                "knowledge-changes",
                json!({ "space": "alpha", "trace": ada_doc_trace, "limit": 200 }),
            )
            .await;
            assert!(
                ada_filtered["count"].as_u64().is_some_and(|n| n >= 1),
                "ada's own trace filter must match her change: {ada_filtered}"
            );

            // 5e. Usage isolation: bo sees only his own usage rows in PostgreSQL @state.
            let mut rows = Vec::new();
            let settled = hosted::eventually(20, async || {
                let listed = ok(&client, &bo, "usage-list", json!({ "limit": 200 })).await;
                rows = listed["records"].as_array().cloned().unwrap_or_default();
                rows.len() >= 4
            })
            .await;
            assert!(settled, "bo usage rows did not settle on PG");
            for row in &rows {
                assert_eq!(row["principal"], json!("human:idp/bo"), "{row}");
            }
        });
        },
    );
}
