//! Not in the request path, over the hosted surface (phase 5 specification, section 12.3;
//! step 12): phase 4's exit point 7 (`exit_curator.rs`, `not_in_the_request_path`) repeated
//! against the section 14 deployment, two `serve --http` processes behind the balancer, with
//! the curator enabled and ada holding a token with every scope (`umbel:read`, `umbel:write`,
//! `umbel:approve` and `umbel:erase`).
//!
//! No curator command or pipeline, and none of the knowledge plugin's CLI-only decisions, is
//! listed (`tools/list`), discovered (`afd-discover`, `afd-detail`) or run (`afd-call`, a direct
//! `tools/call`, `afd-batch`, `afd-pipe`, or `tools/call` as a task). Phase 5 serves
//! `knowledge-approve` and `knowledge-reject` over MCP only behind the person page (sections
//! 7.1 and 7.3), so where phase 4 held them uncallable this holds that no call of them decides
//! anything without a person. Nothing the agent tried decided, drafted or ran anything: the
//! proposal stays pending, the curator keeps no run, and the journal and event streams are
//! unchanged. At the command line, the same workspace serves the curator.
use std::path::Path;
use std::process::{Command, Stdio};

use crate::support;
use serde_json::{Value, json};
use support::binary::BIN;
use support::hosted::{self, Deployment, call, call_raw, call_with};
use support::leaks;
use support::net::Client;
use umbel_store::{DocumentStore, ReaderFilter};
use umbel_store_embedded::{SqliteStore, StoreOptions};

/// Every scope: each verb, on every space.
const EVERY_SCOPE: &str = "umbel:read umbel:write umbel:approve umbel:erase";

/// Phase 4's point 7 list, less the two decisions phase 5 serves behind the person page, with
/// `knowledge-proposal-feed`, which only an attested pipeline step reaches, and
/// `knowledge-rejection-preview`, which the command line shows before `knowledge-reject`'s
/// prompt (`expose = { mcp = false, agent = false, cli = true }`).
const NEVER_SERVED: [&str; 11] = [
    "curator-candidates",
    "curator-promote",
    "curator-status",
    "curator-plan",
    "curator-finish",
    "curator-run",
    "knowledge-verify",
    "knowledge-auto-approve",
    "knowledge-proposal-preview",
    "knowledge-proposal-feed",
    "knowledge-rejection-preview",
];
/// What the relay journals for each decision it begins: the preview it runs as its check.
const RELAY_PREVIEWS: [(&str, &str); 2] = [
    ("knowledge-approve", "knowledge-proposal-preview"),
    ("knowledge-reject", "knowledge-rejection-preview"),
];

/// An input of `name` that its schema accepts, naming `proposal` where it takes one, so a
/// refusal of it is the command's absence and never its input's.
fn valid_input(name: &str, proposal: &str) -> Value {
    let mut input = match name {
        "curator-candidates"
        | "curator-status"
        | "curator-plan"
        | "curator-run"
        | "knowledge-auto-approve" => json!({}),
        "curator-promote" => {
            json!({ "candidate": "c-0123456789abcdef0123", "contentHash": "0123456789abcdef" })
        }
        "curator-finish" => {
            json!({ "run": "run", "plan": {}, "results": [], "withdrawals": [], "feed": {} })
        }
        "knowledge-verify" => json!({ "doc": "handbook/everyone" }),
        "knowledge-proposal-preview" => json!({ "proposal": proposal }),
        "knowledge-proposal-feed" => json!({ "after": 0 }),
        "knowledge-rejection-preview" => json!({ "proposal": proposal, "reason": "Not needed." }),
        _ => panic!("{name} has no input"),
    };
    input["space"] = json!("alpha");
    input
}

/// The input schema `name`'s plugin manifest (`plugins/<plugin>/umbel-plugin.toml`) gives it, a
/// command's or a pipeline's:
/// a file beside the manifest, or a table of its own.
fn manifest_schema(name: &str) -> Value {
    let plugin = name.split('-').next().unwrap();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../plugins")
        .join(plugin);
    let text = std::fs::read_to_string(dir.join("umbel-plugin.toml")).unwrap();
    let manifest: toml::Value = toml::from_str(&text).unwrap();
    // A command, or a pipeline (`curator-run`).
    let command = ["commands", "pipelines"]
        .iter()
        .filter_map(|list| manifest.get(list).and_then(toml::Value::as_array))
        .flatten()
        .find(|c| c["name"].as_str() == Some(name))
        .unwrap_or_else(|| panic!("{name} is not in the {plugin} manifest"));
    match &command["input_schema"] {
        toml::Value::String(path) => {
            serde_json::from_str(&std::fs::read_to_string(dir.join(path)).unwrap()).unwrap()
        }
        table => serde_json::to_value(table).unwrap(),
    }
}
/// Served over MCP only with a person's decision on the page (sections 7.1 and 7.3).
const PERSON_GATED: [&str; 2] = ["knowledge-approve", "knowledge-reject"];

/// Every plugin the binary compiles in, and the test build's `hold`.
const PLUGINS: [&str; 8] = [
    "sources",
    "knowledge",
    "memory",
    "context",
    "components",
    "curator",
    "ideas",
    "hold",
];

/// The tables of the plugins [`hosted::config`] does not configure: the curator as
/// `exit_curator.rs` sets it up, drafting into `alpha`'s handbook.
const TABLES: &str = r#"
[plugins.knowledge.config.drafters.curator.targets.alpha]
collection = "handbook"
prefix = "learned"

[plugins.context]
source = "compiled:context"

[plugins.components]
source = "compiled:components"

[plugins.curator]
source = "compiled:curator"
[plugins.curator.grants.records_write]
allow = ["alpha"]
[plugins.curator.config.spaces.alpha]
collection = "handbook"
prefix = "learned"

[plugins.ideas]
source = "compiled:ideas"
[plugins.ideas.grants.records_write]
allow = ["alpha", "beta"]
"#;

fn documents() -> Vec<(&'static str, String)> {
    vec![(
        "spaces/alpha/handbook/everyone.md",
        hosted::document(
            "Shared rollout",
            &[],
            "The rollout glossary anyone may read.",
        ),
    )]
}

/// The lines of the files at `paths` in the workspace.
fn lines(deployment: &Deployment, paths: &[&str]) -> Vec<String> {
    let mut lines = Vec::new();
    for path in paths {
        if let Ok(text) = std::fs::read_to_string(deployment.path(path)) {
            lines.extend(text.lines().map(str::to_owned));
        }
    }
    lines
}

/// Every space's events: one for each write.
fn events(deployment: &Deployment) -> Vec<String> {
    lines(
        deployment,
        &[
            "state/spaces/alpha/events.jsonl",
            "state/spaces/beta/events.jsonl",
        ],
    )
}

/// The journal's entries.
fn journaled(deployment: &Deployment) -> Vec<Value> {
    lines(deployment, &["state/journal.jsonl"])
        .iter()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect()
}

/// How many run records the curator keeps in `alpha` (as `exit_curator.rs` counts them).
fn runs(deployment: &Deployment) -> usize {
    let _blocking = umbel_store::blocking::enter();
    let store = SqliteStore::open(
        &deployment.path("state/spaces/alpha"),
        "alpha",
        StoreOptions::default(),
    )
    .unwrap();
    store
        .list_records("curator", "run", None, 500, &ReaderFilter::derivation())
        .unwrap()
        .items
        .len()
}

/// One command at the workspace's command line, as its operator: the result.
fn at_the_command_line(deployment: &Deployment, command: &str, input: &Value) -> Value {
    let mut cli = Command::new(BIN);
    for name in [
        "UMBEL_WORKSPACE",
        "UMBEL_LOG",
        "UMBEL_HTTP_BIND",
        "UMBEL_TASK",
        "UMBEL_TEST_HUMAN_PRESENT",
        "UMBEL_TEST_CLOCK",
        "UMBEL_BIN",
        "CLAUDECODE",
        "CLAUDE_CODE_ENTRYPOINT",
        "AI_AGENT",
    ] {
        cli.env_remove(name);
    }
    let output = cli
        .arg("--workspace")
        .arg(deployment.dir.path())
        .args(["--format", "json", "call", command, &input.to_string()])
        .current_dir(deployment.dir.path())
        .stdin(Stdio::null())
        .output()
        .unwrap();
    serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "{command}: stdout is not JSON ({error}): {} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

/// Whether an answer ran nothing: a JSON-RPC error, a tool error, or a result that failed.
fn refused(answer: &Value) -> bool {
    answer.get("error").is_some()
        || answer["result"]["isError"] == json!(true)
        || hosted::result(answer)["success"] == json!(false)
}

/// The states of `alpha`'s proposals, as ada lists them.
async fn proposal_states(client: &Client, token: &str) -> Vec<String> {
    let listed = hosted::data(
        client,
        token,
        "knowledge-proposal-list",
        json!({ "space": "alpha" }),
    )
    .await;
    listed["proposals"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["state"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_curator_is_not_in_the_hosted_request_path() {
    let deployment = leaks::start(&PLUGINS, TABLES, &[], &documents()).await;
    let client = deployment.client();
    let ada = deployment
        .login_token_for("ada", hosted::APP, EVERY_SCOPE)
        .await;
    let bo = deployment.login_token("bo").await;
    hosted::data(
        &client,
        &ada,
        "knowledge-refresh",
        json!({ "space": "alpha" }),
    )
    .await;
    // A pending proposal of bo's in the handbook, which ada approves (kb-owners).
    let proposed = hosted::data(
        &client,
        &bo,
        "knowledge-propose",
        json!({
            "space": "alpha",
            "idempotency_key": "bo-proposal",
            "change": { "op": "create", "doc": "handbook/bo-proposed", "content": hosted::document("Bo proposed", &[], "Bo's proposed page.") },
            "rationale": "Bo's page.",
            "evidence": [{ "kind": "text", "ref": "bo's notes" }],
        }),
    )
    .await;
    let proposal = proposed["proposal"]["id"].as_str().unwrap().to_owned();

    // The command line serves the curator on this workspace, so what MCP leaves out is there.
    let status = at_the_command_line(&deployment, "curator-status", &json!({ "space": "alpha" }));
    assert_eq!(status["success"], json!(true), "{status}");

    let states = proposal_states(&client, &ada).await;
    assert_eq!(states, ["pending"]);
    let runs_before = runs(&deployment);

    let tools = leaks::tool_names(&client, &ada).await;
    let discovered = leaks::discovered(&client, &ada).await;
    assert!(
        discovered.iter().any(|n| n == "knowledge-search"),
        "the listing is real: {discovered:?}"
    );
    // Each input is one the command's schema accepts.
    for name in NEVER_SERVED {
        let schema = manifest_schema(name);
        let input = valid_input(name, &proposal);
        let validator = jsonschema::validator_for(&schema)
            .unwrap_or_else(|error| panic!("{name}: {error}: {schema}"));
        assert!(
            validator.is_valid(&input),
            "{name}: {input} against {schema}"
        );
    }
    let input = json!({ "space": "alpha", "proposal": proposal });
    let journal_before = journaled(&deployment);
    let events_before = events(&deployment);
    for name in NEVER_SERVED {
        let input = valid_input(name, &proposal);
        assert!(!tools.iter().any(|t| t == name), "{name} in tools/list");
        assert!(!discovered.iter().any(|t| t == name), "{name} discovered");
        let detail =
            hosted::result(&call(&client, &ada, "afd-detail", json!({ "command": name })).await);
        assert_ne!(detail["data"][0]["found"], json!(true), "{name}: {detail}");
        let called = hosted::result(
            &call(
                &client,
                &ada,
                "afd-call",
                json!({ "command": name, "input": input }),
            )
            .await,
        );
        assert_eq!(called["success"], json!(false), "{name}: {called}");
        assert_eq!(
            called["error"]["code"],
            json!("COMMAND_NOT_FOUND"),
            "{name}: {called}"
        );
        let direct = call_raw(&client, &ada, name, input.clone(), json!({})).await;
        assert!(
            direct.status != 200 || refused(&direct.json()),
            "{name}: {} {}",
            direct.status,
            direct.text
        );
        let batch = hosted::result(
            &call(
                &client,
                &ada,
                "afd-batch",
                json!({ "commands": [{ "command": name, "input": input }] }),
            )
            .await,
        );
        // AFD's batch answers its items at the root of the structured content.
        let item = &batch["results"][0]["result"];
        assert_eq!(item["success"], json!(false), "{name}: {batch}");
        assert_eq!(
            item["error"]["code"],
            json!("COMMAND_NOT_FOUND"),
            "{name}: {batch}"
        );
        let pipe = hosted::result(
            &call(
                &client,
                &ada,
                "afd-pipe",
                json!({ "steps": [{ "command": name, "input": input }] }),
            )
            .await,
        );
        // And a pipeline its steps.
        let step = &pipe["steps"][0];
        assert_eq!(step["status"], json!("failure"), "{name}: {pipe}");
        assert_eq!(
            step["error"]["code"],
            json!("COMMAND_NOT_FOUND"),
            "{name}: {pipe}"
        );
        // As a task, which the extension would keep running past the request.
        let task = call_raw(&client, &ada, name, input.clone(), json!({ "task": {} })).await;
        assert!(
            task.status != 200
                || (refused(&task.json()) && task.json()["result"]["resultType"] != json!("task")),
            "{name} as a task: {} {}",
            task.status,
            task.text
        );
        let task = call_raw(
            &client,
            &ada,
            "afd-call",
            json!({ "command": name, "input": input }),
            json!({ "task": {} }),
        )
        .await;
        assert_eq!(
            task.status, 200,
            "{name} as a task through afd-call: {}",
            task.text
        );
        let answer = task.json();
        assert_ne!(
            answer["result"]["resultType"],
            json!("task"),
            "{name} as a task through afd-call: {answer}"
        );
        let refusal = hosted::result(&answer);
        assert_eq!(refusal["success"], json!(false), "{name}: {answer}");
        assert_eq!(
            refusal["error"]["code"],
            json!("COMMAND_NOT_FOUND"),
            "{name} as a task through afd-call: {answer}"
        );
    }

    // The person-gated decisions: no call over MCP decides without the page, and none carries
    // the proposal's content (section 7.4: the elicitation names ids only).
    let mut begun: std::collections::BTreeMap<&str, usize> = std::collections::BTreeMap::new();
    for name in PERSON_GATED {
        let mut input = input.clone();
        if name == "knowledge-reject" {
            input["reason"] = json!("Not needed.");
        }
        let routes = [
            call(&client, &ada, name, input.clone()).await,
            call(
                &client,
                &ada,
                "afd-call",
                json!({ "command": name, "input": input }),
            )
            .await,
            call(
                &client,
                &ada,
                "afd-batch",
                json!({ "commands": [{ "command": name, "input": input }] }),
            )
            .await,
            call(
                &client,
                &ada,
                "afd-pipe",
                json!({ "steps": [{ "command": name, "input": input }] }),
            )
            .await,
            call_with(&client, &ada, name, input.clone(), json!({ "task": {} })).await,
        ];
        for answer in routes {
            if answer["result"]["resultType"] == json!("input_required") {
                *begun.entry(name).or_default() += 1;
            }
            assert!(
                !answer.to_string().contains("Bo's proposed page"),
                "{name}: {answer}"
            );
            let result = hosted::result(&answer);
            let decided = result["success"] == json!(true)
                && answer["result"]["resultType"] != json!("input_required");
            assert!(!decided, "{name} decided over MCP: {answer}");
            assert!(
                !answer.to_string().contains("\"applied\":true"),
                "{name}: {answer}"
            );
            assert_ne!(
                answer["result"]["resultType"],
                json!("task"),
                "{name}: {answer}"
            );
        }
    }

    // Nothing the agent tried decided, drafted or ran anything.
    assert_eq!(proposal_states(&client, &ada).await, states);
    assert_eq!(runs(&deployment), runs_before, "no run took place");
    assert_eq!(events(&deployment), events_before, "no write took place");
    // What was journaled is reads alone: ada's proposal lists, and the preview the relay runs as
    // its check for each decision it begins (a digest, never the content): the host's own
    // in-process call, which has no interface, one for each decision begun. A preview an agent
    // ran over MCP would carry the interface `mcp`; no curator command, and no decision.
    let journal_after = journaled(&deployment);
    let new = &journal_after[journal_before.len()..];
    assert_eq!(
        &journal_after[..journal_before.len()],
        journal_before.as_slice()
    );
    let commands: Vec<&str> = new
        .iter()
        .map(|entry| entry["command"].as_str().unwrap())
        .collect();
    for (entry, command) in new.iter().zip(&commands) {
        let preview = RELAY_PREVIEWS.iter().any(|(_, p)| p == command);
        assert!(
            *command == "knowledge-proposal-list" || preview,
            "{command} was journaled: {commands:?}"
        );
        if preview {
            assert_eq!(
                entry["contextDigest"].get("interface"),
                None,
                "{command} was run by a caller, not the relay: {entry}"
            );
        }
    }
    for (decision, preview) in RELAY_PREVIEWS {
        let ran = commands.iter().filter(|c| **c == preview).count();
        let asked = begun.get(decision).copied().unwrap_or(0);
        assert!(asked > 0, "no {decision} began: {begun:?}");
        assert_eq!(ran, asked, "{preview}: {commands:?}, {begun:?}");
    }
    eprintln!(
        "not in the request path: {} commands never served, {} person-gated, {} tools, {} discovered",
        NEVER_SERVED.len(),
        PERSON_GATED.len(),
        tools.len(),
        discovered.len()
    );
}
