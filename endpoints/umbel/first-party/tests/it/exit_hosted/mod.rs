//! The phase 5 exit (specification section 14; step 12): two real `umbel-first-party serve
//! --http` processes on one `oauth` workspace, with TLS, behind a TCP round-robin balancer,
//! trusting `umbel-testkit-idp` in its three roles. Each numbered section below is one point of
//! section 14; points 5 and 9, which go through the person page, are in [`person`].
mod gateway;
mod ideas;
mod local;
mod person;
mod tasks;

use crate::support;
use serde_json::{Value, json};
use support::hosted::{self, Deployment, PUBLIC_URL, call_raw, data, rpc};
use umbel_testkit_idp::{Break, RequiredClaim};

/// The documents of `alpha`'s handbook: one per reader of section 14's setup.
pub(super) fn documents() -> Vec<(&'static str, String)> {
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

// ─── 1. Discovery; 3. token rules ────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn discovery_and_token_rules() {
    let deployment = Deployment::start("", &documents()).await;
    let client = deployment.client();

    // 1. No token: 401 with `resource_metadata`, through either process.
    for _ in 0..2 {
        let reply = rpc(
            &client,
            None,
            "tools/list",
            None,
            json!({ "_meta": hosted::meta(false) }),
        )
        .await;
        assert_eq!(reply.status, 401, "{}", reply.text);
        let challenge = reply.headers["www-authenticate"].to_str().unwrap();
        assert!(challenge.contains("resource_metadata="), "{challenge}");
    }
    assert!(deployment.balancer.served(0) >= 1 && deployment.balancer.served(1) >= 1);
    // Both RFC 9728 URIs serve the same document.
    let inserted = client
        .get("/.well-known/oauth-protected-resource/mcp", &[])
        .await;
    let appended = client
        .get("/.well-known/oauth-protected-resource", &[])
        .await;
    assert_eq!(inserted.status, 200, "{}", inserted.text);
    assert_eq!(inserted.json(), appended.json());
    assert_eq!(inserted.json()["resource"], json!(PUBLIC_URL));

    // A real token works, from both processes.
    let ada = deployment.login_token("ada").await;
    for _ in 0..2 {
        let shown = data(&client, &ada, "auth-show", json!({})).await;
        assert_eq!(
            shown["principal"]["onBehalfOf"],
            json!("idp/ada"),
            "{shown}"
        );
    }

    // 3. Each broken token is 401, and nothing runs.
    let issuer = deployment.kit.authorization_server();
    let builder = || {
        issuer
            .access_token(PUBLIC_URL)
            .subject("ada")
            .client_id(hosted::APP)
            .scope_text(hosted::ALL_SCOPES)
    };
    let mut broken: Vec<(&str, String)> = vec![
        (
            "another resource",
            builder().break_rule(Break::Audience).sign(),
        ),
        (
            "two audiences",
            builder().break_rule(Break::MultipleAudiences).sign(),
        ),
        ("expired", builder().break_rule(Break::Expired).sign()),
        (
            "no iat",
            builder()
                .break_rule(Break::Missing(RequiredClaim::Iat))
                .sign(),
        ),
        (
            "no jti",
            builder()
                .break_rule(Break::Missing(RequiredClaim::Jti))
                .sign(),
        ),
        (
            "HS256 with the public key",
            builder().break_rule(Break::Hs256).sign(),
        ),
        ("alg none", builder().break_rule(Break::AlgNone).sign()),
        (
            "unknown issuer",
            builder().break_rule(Break::UnknownIssuer).sign(),
        ),
        ("a crit header", builder().break_rule(Break::Crit).sign()),
    ];
    let before = journal_lines(&deployment);
    for (label, token) in broken.drain(..) {
        let reply = call_raw(&client, &token, "memory-remember", remembered(), json!({})).await;
        assert_eq!(reply.status, 401, "{label}: {}", reply.text);
    }
    // A token in the query is no token: the same mutation, with ada's valid token in the query
    // and none in the header, is a 401.
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
        "name": "memory-remember", "arguments": remembered(), "_meta": hosted::meta(false),
    } });
    let reply = client
        .send(client.request(
            "POST",
            &format!("/mcp?access_token={ada}"),
            &[
                ("content-type", "application/json"),
                ("accept", "application/json, text/event-stream"),
                ("mcp-protocol-version", "2026-07-28"),
                ("mcp-method", "tools/call"),
                ("mcp-name", "memory-remember"),
            ],
            body.to_string(),
        ))
        .await;
    assert_eq!(reply.status, 401, "{}", reply.text);
    assert_eq!(journal_lines(&deployment), before, "nothing ran");
    // The control: the same mutation with ada's token in its header runs and is journaled.
    data(&client, &ada, "memory-remember", remembered()).await;
    assert!(
        journal_lines(&deployment).len() > before.len(),
        "a valid call reaches the journal"
    );
}

/// The schema-valid mutation point 3's broken tokens try.
fn remembered() -> Value {
    json!({ "space": "alpha", "class": "semantic", "subject": "Canary", "text": "written only with a valid token" })
}

/// The journal's lines, every space.
fn journal_lines(deployment: &Deployment) -> Vec<String> {
    let mut lines = Vec::new();
    if let Ok(text) = std::fs::read_to_string(deployment.path("state/journal.jsonl")) {
        lines.extend(text.lines().map(str::to_owned));
    }
    for space in ["alpha", "beta"] {
        let path = deployment.path(&format!("state/spaces/{space}/events.jsonl"));
        if let Ok(text) = std::fs::read_to_string(path) {
            lines.extend(text.lines().map(str::to_owned));
        }
    }
    lines
}

/// `value` without what differs between any two calls: trace ids, timings and the journal's
/// random reference.
pub(super) fn comparable(mut value: Value) -> Value {
    fn walk(value: &mut Value) {
        match value {
            Value::Object(members) => {
                for key in [
                    "traceId",
                    "executionTimeMs",
                    "durationMs",
                    "timing",
                    "dev.umbel/journal-ref",
                ] {
                    members.remove(key);
                }
                members.values_mut().for_each(walk);
            }
            Value::Array(items) => items.iter_mut().for_each(walk),
            _ => {}
        }
    }
    walk(&mut value);
    value
}

/// Sync and index `space` as `token`'s caller, inline.
pub(super) async fn refresh(deployment: &Deployment, token: &str, space: &str) {
    let client = deployment.client();
    data(
        &client,
        token,
        "knowledge-refresh",
        json!({ "space": space }),
    )
    .await;
}

/// The document ids of a `knowledge-search` answer.
fn hits(result: &Value) -> Vec<String> {
    let mut ids: Vec<String> = result["data"]["hits"]
        .as_array()
        .unwrap_or_else(|| panic!("{result}"))
        .iter()
        .map(|hit| hit["doc"].as_str().unwrap().to_owned())
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// What `token`'s caller is shown: `knowledge-search` and `knowledge-open` of every document.
async fn shown(deployment: &Deployment, token: &str) -> (Vec<String>, Vec<Value>) {
    let client = deployment.client();
    let mut answers = Vec::new();
    let search = hosted::result(
        &hosted::call(
            &client,
            token,
            "knowledge-search",
            json!({ "space": "alpha", "query": "rollout", "format": "detailed", "limit": 50 }),
        )
        .await,
    );
    assert_eq!(search["success"], json!(true), "{search}");
    let found = hits(&search);
    answers.push(comparable(search));
    for doc in [
        "handbook/ada",
        "handbook/bo",
        "handbook/eng",
        "handbook/everyone",
    ] {
        let opened = hosted::result(
            &hosted::call(
                &client,
                token,
                "knowledge-open",
                json!({ "space": "alpha", "doc": doc }),
            )
            .await,
        );
        answers.push(comparable(opened));
    }
    (found, answers)
}

// ─── 2. Results filtered for their users ────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn results_are_filtered_for_their_users() {
    let deployment = Deployment::start("", &documents()).await;
    let ada = deployment.login_token("ada").await;
    let bo = deployment.login_token("bo").await;
    let cy = deployment.enterprise_token("cy", hosted::ALL_SCOPES).await;
    refresh(&deployment, &ada, "alpha").await;

    let (ada_sees, _) = shown(&deployment, &ada).await;
    let (bo_sees, bo_before) = shown(&deployment, &bo).await;
    let (cy_sees, _) = shown(&deployment, &cy).await;
    assert_eq!(
        ada_sees,
        ["handbook/ada", "handbook/eng", "handbook/everyone"]
    );
    assert_eq!(bo_sees, ["handbook/bo", "handbook/everyone"]);
    assert_eq!(
        cy_sees,
        ["handbook/eng", "handbook/everyone"],
        "cy's group from the claim"
    );
    // Each opens exactly the documents it may read.
    for (token, readable) in [
        (&ada, ["ada", "eng", "everyone"].as_slice()),
        (&bo, ["bo", "everyone"].as_slice()),
        (&cy, ["eng", "everyone"].as_slice()),
    ] {
        let (_, answers) = shown(&deployment, token).await;
        for (answer, name) in answers[1..].iter().zip(["ada", "bo", "eng", "everyone"]) {
            assert_eq!(
                answer["success"],
                json!(readable.contains(&name)),
                "{name}: {answer}"
            );
        }
    }

    // Ada's hidden documents, with the same words many times over, written and indexed.
    for n in 0..8 {
        std::fs::write(
            deployment.path(&format!("spaces/alpha/handbook/ada-{n}.md")),
            hosted::document(
                &format!("Ada secret {n}"),
                &["principal:human:idp/ada"],
                &"The rollout of the rollout, rollout again. ".repeat(n + 1),
            ),
        )
        .unwrap();
    }
    refresh(&deployment, &ada, "alpha").await;
    let (ada_after, _) = shown(&deployment, &ada).await;
    assert_eq!(ada_after.len(), 3 + 8, "{ada_after:?}");
    // bo's answers are byte-identical, scores and sealed positions included, through either
    // process.
    for _ in 0..2 {
        let (_, bo_after) = shown(&deployment, &bo).await;
        assert_eq!(bo_after, bo_before);
    }
    // No hidden id, count or title appears.
    let text = serde_json::to_string(&bo_before).unwrap();
    for hidden in [
        "handbook/ada",
        "Ada rollout",
        "Ada secret",
        "handbook/eng",
        "Engineering rollout",
        "canary fleet",
    ] {
        assert!(!text.contains(hidden), "{hidden} in {text}");
    }
}

// ─── 4. Scopes and spaces ────────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn scopes_and_spaces() {
    let deployment = Deployment::start("", &documents()).await;
    let client = deployment.client();
    let reader = deployment
        .login_token_for("ada", hosted::APP, "umbel:read:alpha")
        .await;
    // `umbel:read:alpha` alone: a mutation in `alpha` is a 403 naming `umbel:write:alpha`.
    let reply = call_raw(
        &client,
        &reader,
        "memory-remember",
        json!({ "space": "alpha", "subject": "s", "text": "t" }),
        json!({}),
    )
    .await;
    assert_eq!(reply.status, 403, "{}", reply.text);
    let challenge = reply.headers["www-authenticate"].to_str().unwrap();
    assert!(challenge.contains("umbel:write:alpha"), "{challenge}");

    // A call in `beta`, which ada cannot read, is `SPACE_NOT_READABLE`, byte-identical to a call
    // in an undeclared space.
    let ada = deployment.login_token("ada").await;
    let beta = hosted::result(
        &hosted::call(
            &client,
            &ada,
            "knowledge-search",
            json!({ "space": "beta", "query": "notes" }),
        )
        .await,
    );
    let undeclared = hosted::result(
        &hosted::call(
            &client,
            &ada,
            "knowledge-search",
            json!({ "space": "gamma", "query": "notes" }),
        )
        .await,
    );
    assert_eq!(beta["error"]["code"], json!("SPACE_NOT_READABLE"), "{beta}");
    assert_eq!(comparable(beta), comparable(undeclared));

    // A mixed `afd-batch` is one 403 naming every missing scope: bo, who reads both spaces,
    // holding their read scopes alone.
    let bo_reader = deployment
        .login_token_for("bo", hosted::APP, "umbel:read:alpha umbel:read:beta")
        .await;
    let reply = call_raw(
        &client,
        &bo_reader,
        "afd-batch",
        json!({ "commands": [
            { "command": "knowledge-search", "input": { "space": "alpha", "query": "rollout" } },
            { "command": "memory-remember", "input": { "space": "alpha", "subject": "s", "text": "t" } },
            { "command": "knowledge-search", "input": { "space": "beta", "query": "notes" } },
            { "command": "memory-remember", "input": { "space": "beta", "subject": "s", "text": "t" } },
        ] }),
        json!({}),
    )
    .await;
    assert_eq!(reply.status, 403, "{}", reply.text);
    let challenge = reply.headers["www-authenticate"].to_str().unwrap();
    for scope in ["umbel:write:alpha", "umbel:write:beta"] {
        assert!(challenge.contains(scope), "{scope}: {challenge}");
    }

    // `tools/list` is filtered: the reader's list holds no mutation of `alpha`'s plugins that it
    // could not call, and ada's full token lists more.
    let list = |token: String| {
        let client = client.clone();
        async move {
            let reply = rpc(
                &client,
                Some(&token),
                "tools/list",
                None,
                json!({ "_meta": hosted::meta(false) }),
            )
            .await;
            assert_eq!(reply.status, 200, "{}", reply.text);
            let mut names: Vec<String> = reply.json()["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["name"].as_str().unwrap().to_owned())
                .collect();
            names.sort();
            names
        }
    };
    let read_only = list(reader.clone()).await;
    let full = list(ada.clone()).await;
    assert!(
        read_only.contains(&"knowledge-search".to_owned()),
        "{read_only:?}"
    );
    assert!(
        !read_only.contains(&"memory-remember".to_owned()),
        "{read_only:?}"
    );
    assert!(full.contains(&"memory-remember".to_owned()), "{full:?}");
    assert!(read_only.len() < full.len());
}
