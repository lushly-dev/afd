//! Usage, and what a trace id counts: bo lists only his own usage, his own answers carry only
//! his call's opaque stamped `metadata.traceId` (`spec/dispatch.md` T1) and no trace id in their
//! payload, and he is shown no trace id of the events of ada's he reads (#3297) or of her stored
//! records' provenance (#3406). The trace ids ada is shown of her own writes are opaque and
//! independent (`spec/dispatch.md` T1, T2): they count no batch item and no call.
use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::{Writes, before_reading, deployment, find_key, ok, write};
use crate::support::hosted::{self, call};
use crate::support::leaks;
use crate::support::{self, net::Client};

/// Every string under a `traceId` or `trace` key of `value`, `content` texts parsed.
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bo_lists_only_his_own_usage() {
    let deployment = deployment().await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    before_reading(&deployment, &ada, &bo).await;
    write(&deployment, &ada, Writes::Memory).await;
    let mut rows = Vec::new();
    let settled = hosted::eventually(20, async || {
        let listed = ok(&client, &bo, "usage-list", json!({ "limit": 200 })).await;
        rows = listed["records"].as_array().cloned().unwrap_or_default();
        rows.len() >= 4
    })
    .await;
    assert!(settled, "{rows:?}");
    for row in &rows {
        assert_eq!(row["principal"], json!("human:idp/bo"), "{row}");
    }
    eprintln!("usage: bo sees {} rows; first {}", rows.len(), rows[0]);
}

/// Whether `trace` is an AFD-generated trace id (`spec/dispatch.md` T1): 32 lowercase hex digits,
/// not all zero, with no prefix, clock, call counter or batch index (`<prefix>-<time>-<counter>`
/// and `<batch trace>-<index>` before #3430).
fn opaque(trace: &str) -> bool {
    trace.len() == 32
        && trace
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && trace.bytes().any(|b| b != b'0')
}

/// The trace ids each event of `records` shows `token`'s caller in `event-list`, in order. Each
/// event's trace fields are in one of two exact shapes (#3297): its writer is shown the top-level
/// `traceId` and the envelope's, equal; anyone else neither key at the top level and `null` in the
/// envelope.
async fn event_traces(client: &Client, token: &str, records: &[String]) -> Vec<Vec<String>> {
    let events = ok(
        client,
        token,
        "event-list",
        json!({ "space": "alpha", "limit": 200 }),
    )
    .await;
    records
        .iter()
        .map(|record| {
            let event = events["events"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["record"]["id"] == json!(record))
                .unwrap_or_else(|| panic!("no event of {record}: {events}"));
            let top = event.get("traceId");
            let inner = &event["provenance"]["traceId"];
            assert!(
                event["provenance"]
                    .as_object()
                    .is_some_and(|p| p.contains_key("traceId")),
                "the envelope keeps its traceId key: {event}"
            );
            match top {
                Some(top) => {
                    assert!(top.is_string(), "{event}");
                    assert_eq!(top, inner, "the writer's two trace ids agree: {event}");
                }
                None => assert_eq!(inner, &Value::Null, "{event}"),
            }
            traces(event)
        })
        .collect()
}

/// A record of ada's that bo reads (shared with the space), written through `client`.
async fn shared(client: &Client, ada: &str, subject: &str) -> String {
    ok(
        client,
        ada,
        "memory-remember",
        support::fact(
            subject,
            "a fact ada shares",
            json!({ "space": "alpha", "share": "space" }),
        ),
    )
    .await["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn bos_own_answers_carry_no_trace_id() {
    let deployment = deployment().await;
    let bo = deployment.login_token("bo").await;
    let client = deployment.client();
    let mut seen = BTreeSet::new();
    for (command, input) in [
        ("auth-show", json!({})),
        ("memory-recall", json!({ "query": "rollout" })),
        ("usage-list", json!({})),
        ("event-list", json!({})),
    ] {
        let answer = call(&client, &bo, command, input).await;
        assert_eq!(
            traces(&leaks::comparable(answer.clone())),
            Vec::<String>::new(),
            "{command}: payload carried a trace id: {answer}"
        );
        let stamped = hosted::result(&answer)["metadata"]["traceId"]
            .as_str()
            .unwrap_or_else(|| panic!("{command}: missing stamped metadata.traceId: {answer}"))
            .to_owned();
        assert!(
            opaque(&stamped),
            "{command}: stamped traceId is not opaque: {stamped}: {answer}"
        );
        assert_eq!(
            traces(&answer),
            vec![stamped.clone(), stamped.clone()],
            "{command}: unexpected trace ids outside metadata.traceId: {answer}"
        );
        assert!(
            seen.insert(stamped),
            "{command}: duplicate traceId across calls: {answer}"
        );
    }
}

// The 2026-11-08 follow-up row (#3297): AFD's `batch` gave each item the trace id
// `<batch trace>-<index>`, and an event kept it as its `traceId`, so bo, reading the event of the
// shared item of ada's batch `[private, shared]`, learned that an item he cannot read came
// before it. bo is now shown no trace id of an event he did not write; ada still is of hers, and
// each item's is its own opaque id, independent of the batch's and its index (#3406).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shared_event_counts_no_hidden_batch_item() {
    let deployment = deployment().await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    let answer = call(
        &client,
        &ada,
        "afd-batch",
        json!({ "commands": [
            { "command": "memory-remember", "input": support::fact("Ada batch one", "private one", json!({ "space": "alpha" })) },
            { "command": "memory-remember", "input": support::fact("Ada batch shared", "shared two", json!({ "space": "alpha", "share": "space" })) },
        ] }),
    )
    .await;
    let batch = hosted::result(&answer);
    let item = |index: usize| {
        find_key(&batch, "results")
            .and_then(|items| find_key(&items[index], "data"))
            .and_then(|data| data.get("id"))
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("{answer}"))
            .to_owned()
    };
    let (hidden, record) = (item(0), item(1));
    let bos = event_traces(&client, &bo, std::slice::from_ref(&record)).await;
    assert_eq!(
        bos,
        vec![Vec::<String>::new()],
        "bo reads ada's batch item's trace id"
    );
    // T1, T2 (#3430): what ada is shown of her own items is two opaque ids, unrelated to each
    // other, so even a trace id that does reach someone else counts no item before it.
    let adas = event_traces(&client, &ada, &[hidden, record]).await;
    for traces in &adas {
        assert!(!traces.is_empty(), "ada is shown her own event's trace id");
        for trace in traces {
            assert!(opaque(trace), "{trace} is not opaque: {adas:?}");
        }
    }
    assert_ne!(adas[0][0], adas[1][0], "batch items share a trace id");
    for trace in &adas[1] {
        assert!(
            !trace.starts_with(&adas[0][0]),
            "the second item's trace id derives from the first's: {adas:?}"
        );
    }
}

// The 2026-11-10 follow-up row (#3297): AFD's trace ids were `<prefix>-<time>-<counter>`, a
// per-process call counter, and an event kept its call's as `traceId`. Two shared records of
// ada's written through one process with three private ones between them: bo is shown no trace
// id of either event, and ada's own are opaque random ids that count no calls.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shared_events_count_no_calls_between_them() {
    let deployment = deployment().await;
    let one = deployment.direct(0);
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    let first = shared(&one, &ada, "Ada shared first").await;
    for n in 0..3 {
        ok(
            &one,
            &ada,
            "memory-remember",
            support::fact(
                &format!("Ada private {n}"),
                "private",
                json!({ "space": "alpha" }),
            ),
        )
        .await;
    }
    let second = shared(&one, &ada, "Ada shared second").await;
    let records = [first, second];
    let bos = event_traces(&deployment.client(), &bo, &records).await;
    assert_eq!(
        bos,
        vec![Vec::<String>::new(); 2],
        "bo reads ada's trace ids"
    );
    let adas = event_traces(&deployment.client(), &ada, &records).await;
    for traces in &adas {
        assert!(
            !traces.is_empty(),
            "ada is shown her own trace ids: {adas:?}"
        );
        for trace in traces {
            assert!(opaque(trace), "{trace} counts calls: {adas:?}");
        }
    }
}

/// #3406: a sealed caller sees a trace id in stored record provenance (and matches a `trace`
/// filter) only for writes by its own effective principal, across `memory-show` (current and
/// history), `knowledge-describe`, `knowledge-changes`, and `knowledge-proposal-show`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn record_provenance_shows_bo_no_trace_id_of_adas_batch_writes() {
    let deployment = deployment().await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;

    // 1. `memory-show` (current + history): ada writes `[private, shared]` in a batch, so the
    //    shared memory record's provenance carries the second item's trace id (once
    //    `<batch trace>-1`, now an opaque id of its own, #3430).
    let mem_batch = call(
        &client,
        &ada,
        "afd-batch",
        json!({ "commands": [
            { "command": "memory-remember", "input": support::fact("Ada hidden batch item", "private item", json!({ "space": "alpha" })) },
            { "command": "memory-remember", "input": support::fact("Ada shared batch item", "shared item", json!({ "space": "alpha", "share": "space" })) },
        ] }),
    )
    .await;
    let mem_id = find_key(&hosted::result(&mem_batch), "results")
        .and_then(|items| find_key(&items[1], "data"))
        .and_then(|data| data.get("id"))
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("{mem_batch}"))
        .to_owned();
    let bo_mem = ok(
        &client,
        &bo,
        "memory-show",
        json!({ "space": "alpha", "id": mem_id, "history": true }),
    )
    .await;
    assert_eq!(
        traces(&bo_mem),
        Vec::<String>::new(),
        "bo's memory-show leaked ada's trace id: {bo_mem}"
    );
    let ada_mem = ok(
        &client,
        &ada,
        "memory-show",
        json!({ "space": "alpha", "id": mem_id, "history": true }),
    )
    .await;
    let ada_mem_traces = traces(&ada_mem);
    assert!(
        !ada_mem_traces.is_empty() && ada_mem_traces.iter().all(|t| opaque(t)),
        "ada must still see her own batch item's opaque trace id in memory-show: {ada_mem}"
    );

    // 2. `knowledge-describe` & `knowledge-changes`: ada writes a new shared handbook file and
    //    runs `[private memory-remember, sources-sync]` in a batch so the document and its change
    //    row carry the second item's trace id.
    std::fs::write(
        deployment
            .dir
            .path()
            .join("spaces/alpha/handbook/batch-shared.md"),
        hosted::document(
            "Batch shared note",
            &[],
            "A shared handbook document synced inside ada's batch.",
        ),
    )
    .unwrap();
    let sync_batch = call(
        &client,
        &ada,
        "afd-batch",
        json!({ "commands": [
            { "command": "memory-remember", "input": support::fact("Ada before sync", "private before sync", json!({ "space": "alpha" })) },
            { "command": "sources-sync", "input": json!({ "space": "alpha", "collection": "handbook" }) },
        ] }),
    )
    .await;
    assert_eq!(
        hosted::result(&sync_batch)["success"],
        json!(true),
        "{sync_batch}"
    );

    let bo_desc = ok(
        &client,
        &bo,
        "knowledge-describe",
        json!({ "space": "alpha", "doc": "handbook/batch-shared" }),
    )
    .await;
    assert_eq!(
        traces(&bo_desc),
        Vec::<String>::new(),
        "bo's knowledge-describe leaked ada's trace id: {bo_desc}"
    );
    let ada_desc = ok(
        &client,
        &ada,
        "knowledge-describe",
        json!({ "space": "alpha", "doc": "handbook/batch-shared" }),
    )
    .await;
    let ada_doc_trace = ada_desc["envelope"]["traceId"]
        .as_str()
        .unwrap_or_else(|| panic!("ada must see her own envelope.traceId: {ada_desc}"))
        .to_owned();
    assert!(
        opaque(&ada_doc_trace),
        "expected the batch item's own opaque trace id: {ada_doc_trace}"
    );

    let bo_changes = ok(
        &client,
        &bo,
        "knowledge-changes",
        json!({ "space": "alpha", "limit": 100 }),
    )
    .await;
    assert_eq!(
        traces(&bo_changes),
        Vec::<String>::new(),
        "bo's knowledge-changes leaked ada's trace id: {bo_changes}"
    );
    let bo_filtered = ok(
        &client,
        &bo,
        "knowledge-changes",
        json!({ "space": "alpha", "trace": ada_doc_trace, "limit": 100 }),
    )
    .await;
    assert_eq!(
        bo_filtered["count"],
        json!(0),
        "bo's knowledge-changes trace filter matched ada's trace id: {bo_filtered}"
    );
    let ada_filtered = ok(
        &client,
        &ada,
        "knowledge-changes",
        json!({ "space": "alpha", "trace": ada_doc_trace, "limit": 100 }),
    )
    .await;
    assert!(
        ada_filtered["count"].as_u64().is_some_and(|n| n >= 1),
        "ada's own trace filter must still match her change: {ada_filtered}"
    );

    // 3. `knowledge-proposal-show`: ada proposes a new shared handbook doc as item 1 of a batch;
    //    bo reads `knowledge-proposal-show` and sees no trace id of hers.
    let prop_batch = call(
        &client,
        &ada,
        "afd-batch",
        json!({ "commands": [
            { "command": "memory-remember", "input": support::fact("Ada before propose", "private before propose", json!({ "space": "alpha" })) },
            { "command": "knowledge-propose", "input": {
                "space": "alpha",
                "idempotency_key": "ada-batch-proposal",
                "change": {
                    "op": "create",
                    "doc": "handbook/batch-proposed",
                    "content": hosted::document("Batch proposed", &[], "A shared handbook page proposed in a batch."),
                },
                "rationale": "Clarify the rollout wording.",
                "evidence": [{ "kind": "text", "ref": "ada's notes" }],
            } },
        ] }),
    )
    .await;
    let prop_id = find_key(&hosted::result(&prop_batch), "results")
        .and_then(|items| find_key(&items[1], "data"))
        .and_then(|data| data.get("proposal"))
        .and_then(|proposal| proposal.get("id"))
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("{prop_batch}"))
        .to_owned();
    let bo_prop = ok(
        &client,
        &bo,
        "knowledge-proposal-show",
        json!({ "space": "alpha", "proposal": prop_id }),
    )
    .await;
    assert_eq!(
        traces(&bo_prop),
        Vec::<String>::new(),
        "bo's knowledge-proposal-show leaked ada's trace id: {bo_prop}"
    );
    let ada_prop = ok(
        &client,
        &ada,
        "knowledge-proposal-show",
        json!({ "space": "alpha", "proposal": prop_id }),
    )
    .await;
    let ada_prop_traces = traces(&ada_prop);
    assert!(
        !ada_prop_traces.is_empty() && ada_prop_traces.iter().all(|t| opaque(t)),
        "ada must still see her own proposal's opaque trace id: {ada_prop}"
    );
}
