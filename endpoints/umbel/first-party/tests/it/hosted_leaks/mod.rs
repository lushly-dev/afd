//! The hosted leak probes (phase 5 specification, section 14's `hosted_leaks.rs` row; sections
//! 5.4 and 9; step 12): phase 3's leak probes (`support/probes.rs`), over HTTP, against the
//! section 14 deployment with every plugin the binary serves over MCP enabled (sources,
//! knowledge, memory, context, components, ideas and the test build's `hold`).
//!
//! - **Differential probes for every read command** ([`differential`]). bo reads, ada writes
//!   what bo may not read, and bo reads again through each process in turn: every answer, by
//!   `afd-call` and by its own tool where `tools/list` gives it one, is equal as JSON once the
//!   response's own trace id, timing and `dev.umbel/journal-ref` are left out, and none names a
//!   hidden id, title or text. Each input's first reading answers what [`inputs`] says (a
//!   success, or the exact error for a hidden or absent name). One differential for each kind
//!   of write (documents written and indexed; private memory and a batch; a private idea and
//!   review; a proposal on a hidden page), so a signal is told apart. The read commands are
//!   every one the deployment serves, to ada, bo and cy, whose annotations say read-only, whose
//!   detail says it does not mutate, or whose manifest gives `effects = ["inspect"]`; a served
//!   read command without a probe, or a probed one no longer served, fails
//!   [`every_served_read_command_has_a_probe`].
//! - **Hidden ids answer as absent ones** ([`absent`], phase 3's probe 3): show, invalidate,
//!   forget, open, withdraw and the graph reads of ada's ids give bo what an id that never
//!   existed gives, through any confirmation to the final answer.
//! - **The space oracle both ways** ([`oracle`], section 5.4). For every read command with a
//!   `space`, an unreadable space and an undeclared one answer identically (status, challenge
//!   and body) to ada, cy and bo with a token for `alpha` alone, over the registry path and the
//!   403 path; a readable space never answers as a hidden one; and the space-less listings name
//!   `beta` only to bo.
//! - **Usage and trace ids** ([`traces`]). bo lists only his own usage, is shown no trace id
//!   of his own calls, and none of the events of ada's he reads (#3297).
//!
//! The four leaks this file found are fixed (#3296, #3297) or accepted in an exact form (#3295,
//! the sync's signals, which `bo_is_shown_only_that_a_sync_ran_and_when` holds to). The passing
//! differentials mask only that accepted signal, and say where.
mod absent;
mod differential;
pub(crate) mod inputs;
mod legacy;
mod oracle;
mod traces;

use std::collections::BTreeSet;

use crate::support;
use inputs::{PROBED, inputs};
use serde_json::{Value, json};
use support::hosted::{self, Deployment, call, call_with};
use support::leaks::{self, Served};
use support::net::Client;

/// Terms in ada's hidden writes alone.
pub(crate) const PLANTED: &str = "qxvplanted";
pub(crate) const MEMORY: &str = "qxvmemory";
pub(crate) const IDEA: &str = "qxvidea";
/// The instant `context-bundle` reads memory at, after every write: its digest covers it.
pub(crate) const AS_OF: &str = "2030-01-01T00:00:00Z";
/// The plugins enabled, in order.
pub(crate) const PLUGINS: [&str; 7] = [
    "sources",
    "knowledge",
    "memory",
    "context",
    "components",
    "ideas",
    "hold",
];
/// Their tables, beside the harness's.
pub(crate) const TABLES: &str = r#"
[plugins.context]
source = "compiled:context"

[plugins.components]
source = "compiled:components"

[plugins.ideas]
source = "compiled:ideas"
[plugins.ideas.grants.records_write]
allow = ["alpha", "beta"]
"#;

/// ada's agent may share a memory record with the space (memory section 3.2's sharing writer).
pub(crate) const SHARING: (&str, &str) = (
    "[plugins.memory.grants.memory_write]\nallow = [\"alpha\", \"beta\"]\n",
    "[plugins.memory.grants.memory_write]\nallow = [\"alpha\", \"beta\"]\nwriters = [\"principal:human:idp/ada\"]\nagents_may_share = true\n",
);

/// The documents written at the start: in `alpha`, one anyone reads, a plan it links to, and
/// bo's own; in `beta`, a note.
pub(crate) fn documents() -> Vec<(&'static str, String)> {
    vec![
        (
            "spaces/alpha/handbook/everyone.md",
            hosted::document(
                "Shared rollout",
                &[],
                "The rollout glossary anyone may read, with the canary steps. See [the plan](plan.md).",
            ),
        ),
        (
            "spaces/alpha/handbook/plan.md",
            hosted::document(
                "Rollout plan",
                &[],
                "The rollout plan: canary, then the fleet.",
            ),
        ),
        (
            "spaces/alpha/handbook/bo.md",
            hosted::document(
                "Bo rollout",
                &["principal:human:idp/bo"],
                "Bo's rollout checklist. See [the glossary](everyone.md).",
            ),
        ),
        (
            "spaces/beta/handbook/beta.md",
            hosted::document("Beta notes", &[], "Notes of the beta space."),
        ),
    ]
}

/// ada's hidden documents: her own, the group `eng`'s (which bo is not in), and one whose path
/// shares the shared document's prefix. Each links to the documents bo reads and holds the
/// shared words many times over, so statistics, backlinks, paths and prefixes would move.
pub(crate) fn hidden_documents() -> Vec<(&'static str, String)> {
    let words = format!(
        "{PLANTED} {} See [the glossary](everyone.md) and [the plan](plan.md).",
        "The rollout of the canary, rollout again. ".repeat(6)
    );
    vec![
        (
            "spaces/alpha/handbook/ada-secret.md",
            hosted::document("Ada secret", &["principal:human:idp/ada"], &words),
        ),
        (
            "spaces/alpha/handbook/eng-secret.md",
            hosted::document("Eng secret", &["group:eng"], &words),
        ),
        (
            "spaces/alpha/handbook/everyone-ada.md",
            hosted::document("Ada everyone secret", &["principal:human:idp/ada"], &words),
        ),
    ]
}

/// A deployment with every plugin enabled and [`documents`] written.
async fn deployment() -> Deployment {
    leaks::start(&PLUGINS, TABLES, &[SHARING], &documents()).await
}

/// The filter that adds each host service's duration (#4854), and each finished call's, to a
/// process's stderr.
const HOST_CALLS: &str = "info,umbel::host_call=debug,umbel::call=debug";

/// [`deployment`], its processes logging how long each host service and call took: for the tests
/// whose [`write_documents`] syncs under the compiled-plugin deadline.
async fn timed_deployment() -> Deployment {
    leaks::start_logged(&PLUGINS, TABLES, &[SHARING], &documents(), Some(HOST_CALLS)).await
}

/// How many lines each process has written so far, to read only the later ones.
fn log_marks(deployment: &Deployment) -> Vec<usize> {
    deployment.servers.iter().map(|s| s.log().len()).collect()
}

/// Each process's host-service and call timing lines written after `marks`, for a failure
/// message.
fn host_calls(deployment: &Deployment, marks: &[usize]) -> String {
    let mut out = String::new();
    for (index, server) in deployment.servers.iter().enumerate() {
        let from = marks.get(index).copied().unwrap_or_default();
        for line in server.log().iter().skip(from) {
            if line.contains("umbel::host_call") || line.contains("umbel::call") {
                out.push_str(&format!("server {index}: {line}\n"));
            }
        }
    }
    out
}

/// One probe: a command, its input, the route it goes by (`tools/call` of the command, or
/// `afd-call`), and what bo's first reading of it answers (`None` for a success).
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

/// Call `probe` as `token`'s caller with `extra` params (`inputResponses`, `requestState`): the
/// whole JSON-RPC answer.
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

/// Call `probe` as `token`'s caller: the whole JSON-RPC answer.
async fn ask(client: &Client, token: &str, probe: &Probe) -> Value {
    ask_with(client, token, probe, json!({})).await
}

/// Every probe of `commands`, by `afd-call`, and by `tools/call` too for a command in `listed`.
fn probes(commands: &[&str], listed: &[String], ids: &Ids) -> Vec<Probe> {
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
            for direct in [false, true] {
                if direct && !listed.iter().any(|name| name == command) {
                    continue;
                }
                // The listings are tools of their own, which `afd-call` does not route to.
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

/// bo's own records, which bo's probes name.
#[derive(Debug, Default)]
struct Ids {
    bo_idea: String,
    bo_proposal: String,
    bo_record: String,
    bo_review: String,
}

/// How long a setup refresh may run as a task before the test fails: well past the 25 s
/// `limits.compiled_timeout_ms` a direct call has, which a loaded CI runner can pass (#4846).
const REFRESH_SECONDS: u64 = 120;

/// `knowledge-refresh` of `space` as `token`'s caller, which must succeed: run as a task, so
/// a slow `sources-sync` on a loaded runner is waited for, not cut off at the compiled-plugin
/// deadline. Only for a refresh that is setup, before what a test measures ([`before_reading`]).
/// It polls every half second, so its `tasks/get` calls stay far under the default 600 calls a
/// minute. Its data.
async fn refreshed(client: &Client, token: &str, space: &str) -> Value {
    let started = std::time::Instant::now();
    let params = json!({
        "name": "knowledge-refresh",
        "arguments": { "space": space },
        "_meta": hosted::meta(true),
    });
    let reply = hosted::rpc(
        client,
        Some(token),
        "tools/call",
        Some("knowledge-refresh"),
        params,
    )
    .await;
    assert_eq!(reply.status, 200, "knowledge-refresh: {}", reply.text);
    let created = reply.json()["result"].clone();
    assert_eq!(created["resultType"], json!("task"), "{}", reply.text);
    let id = created["taskId"].as_str().unwrap().to_owned();
    let deadline = started + std::time::Duration::from_secs(REFRESH_SECONDS);
    let body = loop {
        let params = json!({ "taskId": id, "_meta": hosted::meta(true) });
        let reply = hosted::rpc(client, Some(token), "tasks/get", Some(&id), params).await;
        assert_eq!(reply.status, 200, "tasks/get: {}", reply.text);
        let body: Value = reply.json();
        if body["result"]["status"] != json!("working") {
            break body;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "knowledge-refresh of {space} still working after {REFRESH_SECONDS} s: {body}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    };
    // A refresh takes about a second unloaded; say so when one ran long. libtest shows it when
    // the test fails, or with `--nocapture`.
    let took = started.elapsed();
    if took > std::time::Duration::from_secs(10) {
        eprintln!("knowledge-refresh of {space} took {took:?}");
    }
    assert_eq!(body["result"]["status"], json!("completed"), "{body}");
    let result = body["result"]["result"]["structuredContent"].clone();
    assert_eq!(result["success"], json!(true), "knowledge-refresh: {body}");
    result["data"].clone()
}

/// The data of a call that must succeed.
async fn ok(client: &Client, token: &str, command: &str, input: Value) -> Value {
    let answer = call(client, token, command, input).await;
    let result = hosted::result(&answer);
    assert_eq!(result["success"], json!(true), "{command}: {answer}");
    result["data"].clone()
}

/// What happens before bo's first reading: alpha and beta synced and indexed, a record of bo's,
/// one ada shares with the space, an idea of bo's and a proposal of bo's.
async fn before_reading(deployment: &Deployment, ada: &str, bo: &str) -> Ids {
    let client = deployment.client();
    refreshed(&client, ada, "alpha").await;
    refreshed(&client, bo, "beta").await;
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
        .and_then(|review| review.as_str().or_else(|| review["id"].as_str()))
        .unwrap_or_else(|| panic!("no review in {staged}"))
        .to_owned();
    let proposed = ok(
        &client,
        bo,
        "knowledge-propose",
        json!({
            "space": "alpha",
            "idempotency_key": "bo-proposal",
            "change": { "op": "create", "doc": "handbook/bo-proposed", "content": hosted::document("Bo proposed", &["principal:human:idp/bo"], "Bo's proposed page.") },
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

/// The first `id` in an answer's data, depth first.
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

/// The first value of `key` in `value`, depth first.
fn find_key<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value {
        Value::Object(members) => members
            .get(key)
            .or_else(|| members.values().find_map(|v| find_key(v, key))),
        Value::Array(items) => items.iter().find_map(|v| find_key(v, key)),
        _ => None,
    }
}

/// What ada writes that bo may not read: one kind for each differential, so a signal one kind
/// gives is told apart from the others'.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Writes {
    /// [`hidden_documents`], written, synced and indexed.
    Documents,
    /// A private record, and a batch of two more.
    Memory,
    /// A private idea, and a review staging it.
    Ideas,
    /// A proposal to change `handbook/ada-secret`, which bo may not read (the documents are
    /// written and indexed before bo's first reading).
    Proposal,
}

/// ada's hidden ids, as far as the writes made them.
#[derive(Debug, Default)]
struct Hidden {
    record: Option<String>,
    /// The two records of ada's batch.
    batch: Vec<String>,
    idea: Option<String>,
    proposal: Option<String>,
}

impl Hidden {
    /// What no answer of bo's may name, unless bo's own input names it.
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

/// ada's hidden documents, written, synced and indexed.
async fn write_documents(deployment: &Deployment, ada: &str) {
    for (path, text) in hidden_documents() {
        std::fs::write(deployment.path(path), text).unwrap();
    }
    let client = deployment.client();
    // A direct call, not [`refreshed`]: in `bo_is_shown_only_that_a_sync_ran_and_when` and the
    // hidden-documents differential this refresh is the write the test measures. So it stays
    // under the compiled-plugin deadline, and a failure prints how long each host service of
    // the sync took (#4854) when the deployment logs them ([`timed_deployment`]).
    let marks = log_marks(deployment);
    let answer = call(
        &client,
        ada,
        "knowledge-refresh",
        json!({ "space": "alpha" }),
    )
    .await;
    assert_eq!(
        hosted::result(&answer)["success"],
        json!(true),
        "knowledge-refresh: {answer}\nhost services:\n{}",
        host_calls(deployment, &marks)
    );
    let found = ok(
        &client,
        ada,
        "knowledge-search",
        json!({ "space": "alpha", "query": PLANTED }),
    )
    .await;
    assert!(found.to_string().contains("handbook/ada-secret"), "{found}");
}

/// ada reads her record `id` back: it is live.
async fn ada_reads_record(client: &Client, ada: &str, id: &str) {
    let shown = ok(
        client,
        ada,
        "memory-show",
        json!({ "space": "alpha", "id": id }),
    )
    .await;
    assert_eq!(shown["state"], json!("live"), "{id}: {shown}");
}

/// ada's `writes`, with the ids they made; each is checked to be ada's to read.
async fn write(deployment: &Deployment, ada: &str, writes: Writes) -> Hidden {
    let client = deployment.client();
    let mut hidden = Hidden::default();
    match writes {
        Writes::Documents => write_documents(deployment, ada).await,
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
            // AFD's batch answers its items' results at the root of the structured content.
            let batch = hosted::result(&answer);
            assert_eq!(batch["success"], json!(true), "{answer}");
            let items = batch["results"]
                .as_array()
                .unwrap_or_else(|| panic!("{answer}"));
            assert_eq!(items.len(), 2, "{answer}");
            for item in items {
                assert_eq!(item["result"]["success"], json!(true), "{answer}");
                let id = item["result"]["data"]["id"]
                    .as_str()
                    .unwrap_or_else(|| panic!("{answer}"))
                    .to_owned();
                hidden.batch.push(id);
            }
            ada_reads_record(&client, ada, &record).await;
            for id in &hidden.batch {
                ada_reads_record(&client, ada, id).await;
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
            ok(
                &client,
                ada,
                "ideas-open",
                json!({ "space": "alpha", "id": idea }),
            )
            .await;
            // ada, who reads her idea and review, reads their events (#3296): what bo does not
            // see is hidden from him, not lost.
            let listed = ok(
                &client,
                ada,
                "event-list",
                json!({ "space": "alpha", "limit": 200 }),
            )
            .await;
            let commands: Vec<&str> = listed["events"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|event| event["command"].as_str())
                .collect();
            for command in ["ideas-capture", "ideas-review-stage"] {
                assert!(
                    commands.contains(&command),
                    "ada's {command} event: {listed}"
                );
            }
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
                .unwrap_or_else(|| panic!("{opened}"))
                .to_owned();
            let proposed = ok(
                &client,
                ada,
                "knowledge-propose",
                json!({
                    "space": "alpha",
                    "idempotency_key": "ada-proposal",
                    "change": { "op": "update", "doc": "handbook/ada-secret", "baseHash": base, "content": hosted::document("Ada secret", &["principal:human:idp/ada"], &format!("{PLANTED} ada's revised secret.")) },
                    "rationale": "Ada's page.",
                    "evidence": [{ "kind": "text", "ref": "ada's notes" }],
                }),
            )
            .await;
            let proposal = proposed["proposal"]["id"]
                .as_str()
                .unwrap_or_else(|| panic!("{proposed}"))
                .to_owned();
            ok(
                &client,
                ada,
                "knowledge-proposal-show",
                json!({ "space": "alpha", "proposal": proposal }),
            )
            .await;
            hidden.proposal = Some(proposal);
        }
    }
    hidden
}

/// The served read commands of `served`.
fn reads(served: &[Served]) -> BTreeSet<String> {
    served
        .iter()
        .filter(|s| s.read)
        .map(|s| s.name.clone())
        .collect()
}

// ─── Every served read command has a probe ─────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_served_read_command_has_a_probe() {
    let deployment = deployment().await;
    let client = deployment.client();
    let probed: BTreeSet<String> = PROBED.iter().map(|s| (*s).to_owned()).collect();
    let every_scope = deployment
        .login_token_for(
            "ada",
            hosted::APP,
            "umbel:read umbel:write umbel:approve umbel:erase",
        )
        .await;
    let bo = deployment.login_token("bo").await;
    for (who, token) in [("ada", every_scope), ("bo", bo)] {
        let reads = reads(&leaks::served(&client, &token).await);
        let unprobed: Vec<&String> = reads.difference(&probed).collect();
        let gone: Vec<&String> = probed.difference(&reads).collect();
        assert!(
            unprobed.is_empty() && gone.is_empty(),
            "{who}: served read commands without a probe: {unprobed:?}; probed but not served: {gone:?}"
        );
    }
    let enterprise = deployment.enterprise_token("cy", hosted::ALL_SCOPES).await;
    let reads = reads(&leaks::served(&client, &enterprise).await);
    assert!(reads.is_subset(&probed), "cy: {reads:?}");
    for command in PROBED {
        // At least one input that reads something, so the probe compares a real answer.
        assert!(
            inputs(command).iter().any(|(_, expect)| expect.is_none()),
            "{command} has no probe input that succeeds"
        );
    }
}
