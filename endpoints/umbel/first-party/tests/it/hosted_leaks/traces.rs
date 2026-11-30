//! Usage, and what a trace id counts: bo lists only his own usage, is shown no trace id of his
//! own calls, and is shown no trace id of the events of ada's he reads, whose ids count no batch
//! item and no call (#3297).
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

/// Whether `trace` ends with AFD's opaque suffix, 32 lowercase hex digits after the prefix,
/// rather than a clock and a call counter (`<prefix>-<time>-<counter>`, before #3297).
fn opaque(trace: &str) -> bool {
    trace.rsplit_once('-').is_some_and(|(prefix, digits)| {
        !prefix.contains('-')
            && digits.len() == 32
            && digits
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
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

// The 2026-11-08 follow-up row (#3297): AFD's `batch` gives each item the trace id
// `<batch trace>-<index>`, and an event kept it as its `traceId`, so bo, reading the event of the
// shared item of ada's batch `[private, shared]`, learned that an item he cannot read came
// before it. bo is now shown no trace id of an event he did not write; ada still is of hers.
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
    let record = find_key(&batch, "results")
        .and_then(|items| find_key(&items[1], "data"))
        .and_then(|data| data.get("id"))
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("{answer}"))
        .to_owned();
    let bos = event_traces(&client, &bo, std::slice::from_ref(&record)).await;
    assert_eq!(
        bos,
        vec![Vec::<String>::new()],
        "bo reads ada's batch item's trace id"
    );
    let adas = event_traces(&client, &ada, &[record]).await.remove(0);
    assert!(!adas.is_empty(), "ada is shown her own event's trace id");
}

// The 2026-11-10 follow-up row (#3297): AFD's trace ids were `<prefix>-<time>-<counter>`, a
// per-process call counter, and an event kept its call's as `traceId`. Two shared records of
// ada's written through one process with three private ones between them: bo is shown no trace
// id of either event, and ada's own carry no counter (AFD's are now opaque).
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
