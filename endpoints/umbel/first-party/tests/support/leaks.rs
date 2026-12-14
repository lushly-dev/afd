//! What the hosted leak probes share (phase 5 specification, sections 5.4, 9 and 14's
//! `hosted_leaks.rs` and `hosted_not_request_path.rs` rows; step 12): the section 14 deployment
//! of [`super::hosted`] with more plugins enabled, the commands it serves and which of them only
//! read, and a caller's answers in a form that two calls can be compared on.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::balancer::Balancer;
use super::hosted::{self, Deployment, Server, call, rpc};
use super::net::Client;

/// The plugin list [`hosted::config`] writes.
const ENABLED: &str = r#"enabled = ["sources", "knowledge", "memory", "hold"]"#;

/// The meta-tools that route to another command (`afd-call`, `afd-batch`, `afd-pipe`): never
/// read commands of their own, they are the routes a probe goes through.
pub const ROUTES: [&str; 3] = ["afd-call", "afd-batch", "afd-pipe"];
/// The meta-tools that list commands: read commands with no detail of their own.
pub const LISTINGS: [&str; 2] = ["afd-discover", "afd-detail"];

/// Start the section 14 deployment with `plugins` enabled in that order (each of them besides
/// `sources`, `knowledge`, `memory` and `hold` with `tables` giving its configuration), each of
/// `edits` made once (a text of [`hosted::config`] and its replacement, which must be there),
/// and `files` written. The configuration version rises to 7 when `ideas` is enabled, as the
/// Ideas plugin's README writes it.
pub async fn start(
    plugins: &[&str],
    tables: &str,
    edits: &[(&str, &str)],
    files: &[(&str, String)],
) -> Deployment {
    start_logged(plugins, tables, edits, files, None).await
}

/// [`start`] with each process's stderr filtered by `log` (its `--log`) when given.
pub async fn start_logged(
    plugins: &[&str],
    tables: &str,
    edits: &[(&str, &str)],
    files: &[(&str, String)],
    log: Option<&str>,
) -> Deployment {
    let kit = umbel_testkit_idp::TestIdp::start().await.unwrap();
    hosted::register(&kit);
    let dir = tempfile::tempdir().unwrap();
    let base = hosted::config(&kit, "");
    assert!(base.contains(ENABLED), "the harness's plugin list moved");
    let list = plugins
        .iter()
        .map(|p| format!("\"{p}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let mut text = base.replacen(ENABLED, &format!("enabled = [{list}]"), 1);
    for (from, to) in edits {
        assert!(
            text.contains(from),
            "{from} is not in the harness's configuration"
        );
        text = text.replacen(from, to, 1);
    }
    text.push_str(tables);
    std::fs::write(dir.path().join("umbel.toml"), text).unwrap();
    hosted::write_files(dir.path(), &kit);
    for (path, text) in files {
        let path = dir.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    let servers = vec![
        Server::spawn_logged(dir.path(), log),
        Server::spawn_logged(dir.path(), log),
    ];
    let balancer = Balancer::start(&[servers[0].address, servers[1].address]).await;
    Deployment {
        kit,
        dir,
        servers,
        balancer,
    }
}

/// The names `tools/list` gives `token`'s caller.
pub async fn tool_names(client: &Client, token: &str) -> Vec<String> {
    let reply = rpc(
        client,
        Some(token),
        "tools/list",
        None,
        json!({ "_meta": hosted::meta(false) }),
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.text);
    reply.json()["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap().to_owned())
        .collect()
}

/// Every tool `tools/list` gives `token`'s caller, with its annotations.
pub async fn tools(client: &Client, token: &str) -> Vec<Value> {
    let reply = rpc(
        client,
        Some(token),
        "tools/list",
        None,
        json!({ "_meta": hosted::meta(false) }),
    )
    .await;
    assert_eq!(reply.status, 200, "{}", reply.text);
    reply.json()["result"]["tools"].as_array().unwrap().clone()
}

/// The names `afd-discover` gives `token`'s caller.
pub async fn discovered(client: &Client, token: &str) -> Vec<String> {
    let answer = call(client, token, "afd-discover", json!({ "limit": 500 })).await;
    let found = hosted::result(&answer);
    assert_eq!(found["success"], json!(true), "{answer}");
    found["data"]["commands"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["name"].as_str().unwrap().to_owned())
        .collect()
}

/// A served command and what its detail says of it.
#[derive(Debug, Clone)]
pub struct Served {
    pub name: String,
    /// Read-only: `tools/list`'s `readOnlyHint`, `afd-detail`'s `mutation = false`, or a plugin
    /// manifest's `effects = ["inspect"]`.
    pub read: bool,
    /// Its input schema's properties.
    pub inputs: BTreeSet<String>,
}

/// Every command `token`'s caller is served, through `tools/list` or `afd-discover`, with
/// whether it only reads. The routes are left out; a command with no detail that is not a
/// listing fails the test.
pub async fn served(client: &Client, token: &str) -> Vec<Served> {
    let mut names: BTreeSet<String> = discovered(client, token).await.into_iter().collect();
    let listed = tools(client, token).await;
    let mut read_hint = BTreeSet::new();
    for tool in &listed {
        let name = tool["name"].as_str().unwrap().to_owned();
        if tool["annotations"]["readOnlyHint"] == json!(true) {
            read_hint.insert(name.clone());
        }
        names.insert(name);
    }
    let mut out = Vec::new();
    for name in names {
        if ROUTES.contains(&name.as_str()) {
            continue;
        }
        if LISTINGS.contains(&name.as_str()) {
            out.push(Served {
                name,
                read: true,
                inputs: BTreeSet::new(),
            });
            continue;
        }
        let answer = call(client, token, "afd-detail", json!({ "command": name })).await;
        let detail = hosted::result(&answer)["data"][0].clone();
        assert_eq!(detail["found"], json!(true), "{name}: {answer}");
        let effects = &detail["toolMeta"]["dev.umbel/origin"]["effects"];
        let read = read_hint.contains(&name)
            || detail["mutation"] == json!(false)
            || *effects == json!(["inspect"]);
        let inputs = detail["inputSchema"]["properties"]
            .as_object()
            .map(|p| p.keys().cloned().collect())
            .unwrap_or_default();
        out.push(Served { name, read, inputs });
    }
    out
}

/// The members of a `CommandResult`'s `metadata` that differ between any two calls of one
/// command: the call's own trace id, its timing and the journal's random reference. Never a
/// stored field: a record's or an event's `traceId` is data, and stays.
const VOLATILE_METADATA: [&str; 3] = ["traceId", "executionTimeMs", "dev.umbel/journal-ref"];

/// `value`, a JSON-RPC answer, without what differs between any two calls (the response
/// metadata of [`VOLATILE_METADATA`], a batch's `timing` and its items' `durationMs`), with
/// every `content` text that holds JSON parsed, so the text a client reads is compared as the
/// structured content is. Only those response members go: everything a command answers, stored
/// trace ids included, is compared.
pub fn comparable(mut value: Value) -> Value {
    /// `result`, a `CommandResult` (or a batch's or pipeline's), settled.
    fn settle(result: &mut Value) {
        let Some(members) = result.as_object_mut() else {
            return;
        };
        if let Some(metadata) = members.get_mut("metadata").and_then(Value::as_object_mut) {
            for key in VOLATILE_METADATA {
                metadata.remove(key);
            }
        }
        // A batch's or a pipeline's own timing, and each item's.
        members.remove("timing");
        for list in ["results", "steps"] {
            if let Some(items) = members.get_mut(list).and_then(Value::as_array_mut) {
                for item in items {
                    if let Some(item) = item.as_object_mut() {
                        item.remove("durationMs");
                        item.remove("executionTimeMs");
                        if let Some(inner) = item.get_mut("result") {
                            settle(inner);
                        }
                        if let Some(metadata) =
                            item.get_mut("metadata").and_then(Value::as_object_mut)
                        {
                            for key in VOLATILE_METADATA {
                                metadata.remove(key);
                            }
                        }
                    }
                }
            }
        }
    }
    let Some(result) = value.get_mut("result").and_then(Value::as_object_mut) else {
        return value;
    };
    if let Some(items) = result.get_mut("content").and_then(Value::as_array_mut) {
        for item in items {
            if let Some(mut parsed) = item["text"]
                .as_str()
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
            {
                settle(&mut parsed);
                item["text"] = parsed;
            }
        }
    }
    if let Some(structured) = result.get_mut("structuredContent") {
        settle(structured);
    }
    value
}

/// The paths at which `a` and `b` differ, for a failure's message: an absent member and a
/// present `null` differ. Whether two answers are alike is `a == b`; this only says where not.
pub fn differences(a: &Value, b: &Value) -> Vec<String> {
    fn show(value: Option<&Value>) -> String {
        let Some(value) = value else {
            return "<absent>".to_owned();
        };
        let text = value.to_string();
        if text.len() > 300 {
            format!("{}…", &text[..text.floor_char_boundary(300)])
        } else {
            text
        }
    }
    fn walk(a: Option<&Value>, b: Option<&Value>, at: &str, out: &mut Vec<String>) {
        match (a, b) {
            (Some(Value::Object(x)), Some(Value::Object(y))) => {
                for key in x.keys().chain(y.keys().filter(|key| !x.contains_key(*key))) {
                    walk(x.get(key), y.get(key), &format!("{at}/{key}"), out);
                }
            }
            (Some(Value::Array(x)), Some(Value::Array(y))) if x.len() == y.len() => {
                for (n, (x, y)) in x.iter().zip(y).enumerate() {
                    walk(Some(x), Some(y), &format!("{at}/{n}"), out);
                }
            }
            _ if a != b => out.push(format!("{at}: {} != {}", show(a), show(b))),
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(Some(a), Some(b), "", &mut out);
    out
}
