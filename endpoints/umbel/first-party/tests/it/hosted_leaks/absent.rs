//! ada's ids answer bo as absent ones (phase 3's probe 3): through any confirmation, to the
//! final answer.
use serde_json::{Value, json};

use super::{
    Hidden, PLANTED, Probe, Writes, ask, ask_with, before_reading, ok, timed_deployment, write,
};
use crate::support::leaks::{self, comparable, differences};

/// An id of `id`'s shape that names nothing: its prefix kept, every other letter or digit `a`.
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

/// bo's answer about `id`, with `id` written as `<id>` (phase 3's `about`). A confirmation's
/// `requestState` seals a digest of the input, which names the id, and the time it was asked,
/// so only its presence is compared.
fn about(answer: &Value, id: &str) -> Value {
    let mut answer = comparable(answer.clone());
    if answer["result"].get("requestState").is_some() {
        answer["result"]["requestState"] = json!("<sealed>");
    }
    serde_json::from_str(&answer.to_string().replace(id, "<id>")).unwrap()
}

/// The retry that completes `prompt`, an `input_required` answer whose every request is a
/// client's form confirmation (as `exit_hosted/person.rs` completes `memory-forget`'s): each
/// accepted with `confirm: true`, under the prompt's `requestState`.
fn confirmed(prompt: &Value) -> Value {
    let result = &prompt["result"];
    let requests = result["inputRequests"]
        .as_object()
        .unwrap_or_else(|| panic!("{prompt}"));
    let mut responses = serde_json::Map::new();
    for (name, request) in requests {
        assert_eq!(
            request["params"]["mode"],
            json!("form"),
            "only a form confirmation is completed here: {prompt}"
        );
        responses.insert(
            name.clone(),
            json!({ "action": "accept", "content": { "confirm": true } }),
        );
    }
    json!({ "inputResponses": responses, "requestState": result["requestState"] })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn adas_ids_answer_bo_as_absent_ones() {
    let deployment = timed_deployment().await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    before_reading(&deployment, &ada, &bo).await;
    let mut hidden = Hidden::default();
    for writes in [
        Writes::Documents,
        Writes::Memory,
        Writes::Ideas,
        Writes::Proposal,
    ] {
        let made = write(&deployment, &ada, writes).await;
        hidden.record = hidden.record.or(made.record);
        hidden.idea = hidden.idea.or(made.idea);
        hidden.proposal = hidden.proposal.or(made.proposal);
    }
    let record = hidden.record.clone().unwrap();
    let idea = hidden.idea.clone().unwrap();
    let proposal = hidden.proposal.clone().unwrap();
    let cases: Vec<(&str, Value, String)> = vec![
        ("memory-show", json!({ "id": "<id>" }), record.clone()),
        (
            "memory-show",
            json!({ "id": "<id>", "history": true }),
            record.clone(),
        ),
        (
            "memory-invalidate",
            json!({ "id": "<id>", "reason": "wrong" }),
            record.clone(),
        ),
        ("memory-forget", json!({ "ids": ["<id>"] }), record.clone()),
        ("ideas-open", json!({ "id": "<id>" }), idea.clone()),
        (
            "knowledge-proposal-show",
            json!({ "proposal": "<id>" }),
            proposal.clone(),
        ),
        (
            "knowledge-withdraw",
            json!({ "proposal": "<id>" }),
            proposal.clone(),
        ),
        (
            "knowledge-open",
            json!({ "doc": "<id>" }),
            "handbook/ada-secret".into(),
        ),
        (
            "knowledge-describe",
            json!({ "doc": "<id>" }),
            "handbook/eng-secret".into(),
        ),
        (
            "knowledge-find",
            json!({ "doc": "<id>", "pattern": PLANTED }),
            "handbook/ada-secret".into(),
        ),
        (
            "knowledge-related",
            json!({ "doc": "<id>" }),
            "handbook/ada-secret".into(),
        ),
        (
            "knowledge-neighbors",
            json!({ "doc": "<id>" }),
            "handbook/ada-secret".into(),
        ),
        (
            "knowledge-outline",
            json!({ "doc": "<id>" }),
            "handbook/ada-secret".into(),
        ),
        (
            "knowledge-path",
            json!({ "from": "<id>", "to": "handbook/plan" }),
            "handbook/ada-secret".into(),
        ),
    ];
    let listed = leaks::tool_names(&client, &bo).await;
    let mut failures = Vec::new();
    let mut completed = 0;
    for (command, input, id) in &cases {
        let absent = if id.starts_with("handbook/") {
            "handbook/absent-page".to_owned()
        } else {
            absent_like(id)
        };
        let with = |id: &str| -> Value {
            serde_json::from_str(&input.to_string().replace("<id>", id)).unwrap()
        };
        for direct in [false, true] {
            if direct && !listed.iter().any(|name| name == command) {
                continue;
            }
            let probe = |id: &str| Probe {
                command: (*command).to_owned(),
                input: with(id),
                direct,
                expect: None,
            };
            // The first answer, and, where it asks for a confirmation, the final one.
            let mut answers = Vec::new();
            for asked in [id.as_str(), absent.as_str()] {
                let first = ask(&client, &bo, &probe(asked)).await;
                if *command == "memory-forget" {
                    assert_eq!(
                        first["result"]["resultType"],
                        json!("input_required"),
                        "{}: a forget asks first: {first}",
                        probe(asked).label()
                    );
                }
                let mut both = vec![about(&first, asked)];
                if first["result"]["resultType"] == json!("input_required") {
                    let last = ask_with(&client, &bo, &probe(asked), confirmed(&first)).await;
                    assert_ne!(
                        last["result"]["resultType"],
                        json!("input_required"),
                        "{}: {last}",
                        probe(asked).label()
                    );
                    // The confirmed forget ran: a successful receipt that erased nothing and names
                    // the id asked for as not found, for ada's id as for the absent one.
                    if *command == "memory-forget" {
                        let receipt = &last["result"]["structuredContent"];
                        assert_eq!(receipt["success"], json!(true), "{last}");
                        assert_eq!(receipt["data"]["erased"], json!(0), "{last}");
                        assert!(
                            receipt["data"]["notFound"]
                                .as_array()
                                .is_some_and(|ids| ids.iter().any(|v| v == asked)),
                            "{last}"
                        );
                    }
                    both.push(about(&last, asked));
                    completed += 1;
                }
                answers.push(both);
            }
            let (hidden_about, absent_about) = (&answers[0], &answers[1]);
            if hidden_about != absent_about {
                let steps = hidden_about.len().max(absent_about.len());
                let changed: Vec<String> = (0..steps)
                    .flat_map(|n| {
                        let null = Value::Null;
                        let a = absent_about.get(n).unwrap_or(&null);
                        let h = hidden_about.get(n).unwrap_or(&null);
                        differences(a, h)
                            .into_iter()
                            .map(move |d| format!("answer {n}: {d}"))
                    })
                    .collect();
                failures.push(format!(
                    "{}: ada's {id} answers unlike the absent {absent}:\n  {}",
                    probe(id).label(),
                    changed.join("\n  ")
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
    // memory-forget asks for a confirmation, completed for ada's id and the absent one.
    assert!(completed >= 2, "{completed} confirmations completed");
    // Nothing of ada's changed: bo's invalidate, forget and withdraw were refused as absent.
    let shown = ok(
        &client,
        &ada,
        "memory-show",
        json!({ "space": "alpha", "id": record }),
    )
    .await;
    assert_eq!(shown["state"], json!("live"), "{shown}");
    assert_eq!(shown["record"]["recordVersion"], json!(1), "{shown}");
    let shown = ok(
        &client,
        &ada,
        "knowledge-proposal-show",
        json!({ "space": "alpha", "proposal": proposal }),
    )
    .await;
    assert!(shown.to_string().contains("\"pending\""), "{shown}");
}
