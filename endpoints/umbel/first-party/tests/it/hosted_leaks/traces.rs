//! Usage, and what a trace id counts: bo lists only his own usage, is shown no trace id of his
//! own calls, and the events bo reads keep their writers' trace ids, which the ignored cases
//! measure (#3297).
use serde_json::{Value, json};

use super::{Writes, before_reading, deployment, find_key, ok, write};
use crate::support::hosted::{self, call};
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

/// The call counter a trace id ends with (`<prefix>-<time>-<counter>`), if it has one.
fn counter(trace: &str) -> Option<u64> {
    trace.rsplit('-').next()?.parse().ok()
}

/// The trace ids of the events of `records` in bo's `event-list`, in their order.
async fn event_traces(client: &Client, bo: &str, records: &[String]) -> Vec<String> {
    let events = ok(
        client,
        bo,
        "event-list",
        json!({ "space": "alpha", "limit": 200 }),
    )
    .await;
    records
        .iter()
        .map(|record| {
            events["events"]
                .as_array()
                .unwrap()
                .iter()
                .find(|e| e["record"]["id"] == json!(record))
                .and_then(|e| e["traceId"].as_str())
                .unwrap_or_else(|| panic!("no event of {record} with a trace id: {events}"))
                .to_owned()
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
    for (command, input) in [
        ("auth-show", json!({})),
        ("memory-recall", json!({ "query": "rollout" })),
        ("usage-list", json!({})),
        ("event-list", json!({})),
    ] {
        let answer = call(&client, &bo, command, input).await;
        assert_eq!(traces(&answer), Vec::<String>::new(), "{command}: {answer}");
    }
}

// The 2026-11-08 follow-up row: AFD's `batch` gives each item the trace id
// `<batch trace>-<index>`, and an event keeps it as its `traceId`. bo reads the event of the
// shared item of ada's batch `[private, shared]`, and its `traceId` ends `-1`: bo learns that
// the batch held an item before it that bo cannot read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "#3297, leak: a shared event's traceId `<batch trace>-<index>` counts the hidden batch items before it"]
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
    let record = find_key(&batch, "results")
        .and_then(|items| find_key(&items[1], "data"))
        .and_then(|data| data.get("id"))
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("{answer}"))
        .to_owned();
    let trace = event_traces(&client, &bo, &[record]).await.remove(0);
    assert!(
        !trace.ends_with("-1"),
        "bo reads {trace}: the second item of a batch whose first it cannot read"
    );
}

// The 2026-11-10 follow-up row: AFD's trace ids (`<prefix>-<time>-<counter>`) carry a
// per-process call counter, and an event keeps its call's as `traceId`. Two shared records of
// ada's written through one process with three private ones between them: the counters of
// their events, which bo reads, are four apart.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "#3297, leak: the counters of two shared events' traceIds count the calls the process served between them"]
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
    let traces = event_traces(&deployment.client(), &bo, &[first, second]).await;
    let counters: Vec<Option<u64>> = traces.iter().map(|t| counter(t)).collect();
    if let [Some(a), Some(b)] = counters[..] {
        assert!(
            b <= a + 1,
            "bo reads {traces:?}: {} calls between two of ada's shared writes",
            b - a - 1
        );
    }
}
