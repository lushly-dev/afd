//! The space oracle both ways (section 5.4): for every read command with a `space`, an
//! unreadable space and an undeclared one answer identically to a caller who may not read it,
//! a readable space never answers as a hidden one, and the space-less listings name `beta` only
//! to bo.
use serde_json::{Value, json};

use super::{PLUGINS, SHARING, TABLES, before_reading, documents, probes};
use crate::support::hosted::{self, Deployment, call};
use crate::support::leaks::{self, Served, comparable, differences};
use crate::support::{self, net::Client};

/// Calls a minute for one caller's client: each of the oracle's callers makes several calls of
/// every probe, past the default 600, and the oracle measures what a space answers, not the
/// rate limit.
const LIMITS: &str = "\n[limits]\ncalls_per_minute = 100000\n";

/// [`super::deployment`], with [`LIMITS`].
async fn deployment() -> Deployment {
    leaks::start(
        &PLUGINS,
        &format!("{TABLES}{LIMITS}"),
        &[SHARING],
        &documents(),
    )
    .await
}

/// A reply as the oracle compares it: the status, the challenge and the comparable body.
fn reply_shape(reply: &support::net::Reply) -> Value {
    let challenge = reply
        .headers
        .get("www-authenticate")
        .map(|h| h.to_str().unwrap().to_owned());
    let body =
        serde_json::from_str::<Value>(&reply.text).map_or_else(|_| json!(reply.text), comparable);
    json!({ "status": reply.status, "challenge": challenge, "body": body })
}

/// The `CommandResult` error code of a reply's body, or "" for a success or a non-200.
fn reply_code(reply: &support::net::Reply) -> String {
    if reply.status != 200 {
        return String::new();
    }
    let body: Value = reply.json();
    let result = hosted::result(&body);
    result["error"]["code"].as_str().unwrap_or("").to_owned()
}

/// `command` with `input` in `space`, as `token`'s caller, by `afd-call` or directly.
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

/// Whether any key or string value of `value` is `space`, or names it as `<space>/` or
/// `<space>:`.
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_space_oracle_both_ways() {
    let deployment = deployment().await;
    let client = deployment.client();
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    let ids = before_reading(&deployment, &ada, &bo).await;
    // Callers for whom `beta` is hidden: ada and cy, who may not read it, and bo with a token
    // that grants no verb in it. bo's full token reads both spaces.
    let cy = deployment.enterprise_token("cy", hosted::ALL_SCOPES).await;
    let bo_alpha = deployment
        .login_token_for("bo", hosted::APP, "umbel:read:alpha")
        .await;
    let hidden_from: [(&str, &str); 3] =
        [("ada", &ada), ("cy", &cy), ("bo reading alpha", &bo_alpha)];

    let served = leaks::served(&client, &bo).await;
    let spaced: Vec<&Served> = served
        .iter()
        .filter(|s| s.read && s.inputs.contains("space"))
        .collect();
    assert!(spaced.len() >= 30, "{}", spaced.len());
    let listed = leaks::tool_names(&client, &bo).await;
    let mut failures = Vec::new();
    let mut compared = 0;
    for command in &spaced {
        let probes = probes(&[command.name.as_str()], &listed, &ids);
        assert!(!probes.is_empty(), "{} has no probe", command.name);
        for probe in &probes {
            // Hidden: an unreadable and an undeclared space answer alike, and as unreadable.
            for (who, token) in &hidden_from {
                let unreadable = in_space(
                    &client,
                    token,
                    &probe.command,
                    &probe.input,
                    "beta",
                    probe.direct,
                )
                .await;
                let undeclared = in_space(
                    &client,
                    token,
                    &probe.command,
                    &probe.input,
                    "gamma",
                    probe.direct,
                )
                .await;
                let (gamma, beta) = (reply_shape(&undeclared), reply_shape(&unreadable));
                if gamma != beta {
                    failures.push(format!(
                        "{who}: {}: beta unlike gamma:\n  {}",
                        probe.label(),
                        differences(&gamma, &beta).join("\n  ")
                    ));
                }
                if reply_code(&unreadable) != "SPACE_NOT_READABLE" {
                    failures.push(format!(
                        "{who}: {}: beta answered {} {}",
                        probe.label(),
                        unreadable.status,
                        unreadable.text
                    ));
                }
                compared += 1;
            }
            // Readable: never answered as hidden.
            for (who, token, space) in [
                ("bo", bo.as_str(), "beta"),
                ("bo", bo.as_str(), "alpha"),
                ("bo reading alpha", bo_alpha.as_str(), "alpha"),
                ("cy", cy.as_str(), "alpha"),
            ] {
                let readable = in_space(
                    &client,
                    token,
                    &probe.command,
                    &probe.input,
                    space,
                    probe.direct,
                )
                .await;
                let undeclared = in_space(
                    &client,
                    token,
                    &probe.command,
                    &probe.input,
                    "gamma",
                    probe.direct,
                )
                .await;
                if reply_code(&readable) == "SPACE_NOT_READABLE"
                    || reply_shape(&readable) == reply_shape(&undeclared)
                {
                    failures.push(format!(
                        "{who}: {} in {space} answered as hidden: {}",
                        probe.label(),
                        readable.text
                    ));
                }
            }
        }
    }

    // The 403 path: a mutation, and a batch, in a hidden space answer as in an undeclared one
    // (the resolver defers, so the registry answers), never with a challenge naming the space.
    let remember = support::fact("Oracle", "oracle text", json!({}));
    for (who, token) in &hidden_from {
        for direct in [false, true] {
            let unreadable =
                in_space(&client, token, "memory-remember", &remember, "beta", direct).await;
            let undeclared = in_space(
                &client,
                token,
                "memory-remember",
                &remember,
                "gamma",
                direct,
            )
            .await;
            let (gamma, beta) = (reply_shape(&undeclared), reply_shape(&unreadable));
            assert!(
                gamma == beta,
                "{who}: memory-remember: {}",
                differences(&gamma, &beta).join("\n  ")
            );
            assert_eq!(
                reply_code(&unreadable),
                "SPACE_NOT_READABLE",
                "{who}: {}",
                unreadable.text
            );
            assert!(
                !unreadable.text.contains("umbel:write:beta"),
                "{}",
                unreadable.text
            );
        }
        let batch = |space: &str| {
            json!({ "commands": [
                { "command": "knowledge-search", "input": { "space": "alpha", "query": "rollout" } },
                { "command": "memory-remember", "input": { "space": space, "class": "semantic", "subject": "s", "text": "t" } },
            ] })
        };
        let unreadable =
            hosted::call_raw(&client, token, "afd-batch", batch("beta"), json!({})).await;
        let undeclared =
            hosted::call_raw(&client, token, "afd-batch", batch("gamma"), json!({})).await;
        let (gamma, beta) = (reply_shape(&undeclared), reply_shape(&unreadable));
        assert!(
            gamma == beta,
            "{who}: afd-batch: {}",
            differences(&gamma, &beta).join("\n  ")
        );
        compared += 3;
    }
    // A readable space the token grants no write in is the 403 naming it, not a hidden one.
    let reply = in_space(
        &client,
        &bo_alpha,
        "memory-remember",
        &remember,
        "alpha",
        true,
    )
    .await;
    assert_eq!(reply.status, 403, "{}", reply.text);
    let challenge = reply.headers["www-authenticate"].to_str().unwrap();
    assert!(challenge.contains("umbel:write:alpha"), "{challenge}");

    // The space-less listings name `beta` only to a caller who reads it.
    for command in [
        "space-list",
        "workspace-show",
        "plugin-list",
        "skill-list",
        "auth-show",
        "event-list",
    ] {
        for (who, token) in &hidden_from {
            let answer = comparable(call(&client, token, command, json!({})).await);
            if names_space(&answer["result"]["structuredContent"], "beta") {
                failures.push(format!("{who}: {command} names beta: {answer}"));
            }
        }
    }
    for plugin in PLUGINS {
        for (who, token) in &hidden_from {
            let answer =
                comparable(call(&client, token, "plugin-show", json!({ "plugin": plugin })).await);
            if names_space(&answer["result"]["structuredContent"], "beta") {
                failures.push(format!("{who}: plugin-show {plugin} names beta: {answer}"));
            }
        }
    }
    let listed = comparable(call(&client, &bo, "space-list", json!({})).await);
    assert!(
        names_space(&listed["result"]["structuredContent"], "beta"),
        "bo reads beta: {listed}"
    );
    assert!(
        failures.is_empty(),
        "{} failures:\n{}",
        failures.len(),
        failures.join("\n")
    );
    eprintln!(
        "space oracle: {} commands, {compared} hidden comparisons",
        spaced.len()
    );
}
