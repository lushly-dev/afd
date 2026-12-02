//! A proposal applied to a store-held collection (phase 6 section 5.8, D146): the document is the
//! source, so the apply checks the proposal against the document and writes it under
//! compare-and-set, and no file is read or written.
use crate::support;
use afd::{Actor, ActorKind};
use serde_json::{Value, json};
use support::*;

const RUNBOOK: &str =
    "---\ntitle: Rolling back\ntype: runbook\n---\n# Rolling back\n\nUse the previous tag.\n";
const UPDATED: &str = "---\ntitle: Rolling back\ntype: runbook\n---\n# Rolling back\n\nUse the previous release tag, then verify.\n";
const OTHER: &str =
    "---\ntitle: Rolling back\ntype: runbook\n---\n# Rolling back\n\nAsk the on-call first.\n";

const AREA: &str = r#"
[plugins.knowledge.config.areas.handbook]
space = "main"
collection = "handbook"
"#;

/// `CONFIG` at version 9 with `handbook` held in the store, the sources plugin allowed to write
/// its sidecar, and the knowledge plugin's `content_write` withheld for it.
fn store_config() -> String {
    format!(
        "{}\n[principal]\nlocal_id = \"ada\"\n{AREA}",
        CONFIG
            .replace("config_version = 3", "config_version = 9")
            .replacen(
                "root = \"spaces/main/handbook\"",
                "root = \"spaces/main/handbook\"\nsource = \"store\"",
                1,
            )
            .replace(
                "[plugins.knowledge.grants.content_write]\nallow = [\"main/*\", \"beta/*\"]",
                "[plugins.knowledge.grants.content_write]\nallow = [\"beta/*\"]",
            )
            .replace(
                "[plugins.sources.grants.records_write]",
                "[plugins.sources.grants.content_write]\nallow = [\"main/handbook\"]\n[plugins.sources.grants.records_write]",
            )
    )
}

fn agent_of(id: &str) -> Actor {
    Actor::new(ActorKind::Agent)
        .with_id(id)
        .with_on_behalf_of(id)
}

async fn import(fx: &Fx, force: &[&str]) {
    let imported = fx
        .cli(
            "sources-import",
            json!({ "collection": "handbook", "force": force }),
        )
        .await;
    assert_eq!(imported["success"], true, "{imported}");
    let index = fx.cli("knowledge-index", json!({ "space": "main" })).await;
    assert_eq!(index["success"], true, "{index}");
}

async fn hash_of(fx: &Fx) -> String {
    let listed = fx
        .as_actor(
            member(),
            "knowledge-list",
            json!({ "prefix": "handbook/runbook" }),
        )
        .await;
    data(&listed)["documents"][0]["contentHash"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn propose(fx: &Fx, base: &str, key: &str) -> String {
    let result = fx
        .as_actor(
            agent_of("ada"),
            "knowledge-propose",
            json!({
                "idempotency_key": key,
                "change": { "op": "update", "doc": "handbook/runbook", "baseHash": base, "content": UPDATED },
                "rationale": "The procedure changed.",
                "evidence": [{ "kind": "text", "ref": "release notes" }],
            }),
        )
        .await;
    assert_eq!(result["success"], true, "{result}");
    data(&result)["proposal"]["id"].as_str().unwrap().to_owned()
}

fn file(fx: &Fx) -> String {
    std::fs::read_to_string(fx.path("spaces/main/handbook/runbook.md")).unwrap()
}

#[tokio::test]
async fn an_approved_proposal_changes_the_document_and_no_file() {
    let fx = Fx::with(&store_config());
    fx.handbook("runbook.md", RUNBOOK);
    import(&fx, &[]).await;
    let base = hash_of(&fx).await;
    let id = propose(&fx, &base, "store-held/1").await;

    let applied = fx
        .at_terminal("knowledge-approve", json!({ "proposal": id }))
        .await;
    assert_eq!(applied["success"], true, "{applied}");
    let after = hash_of(&fx).await;
    assert_ne!(after, base, "the document changed");
    // The folder is untouched: its file is what was imported, and no content_write was needed.
    assert_eq!(file(&fx), RUNBOOK);
}

#[tokio::test]
async fn a_proposal_against_a_document_that_moved_on_is_a_conflict() {
    let fx = Fx::with(&store_config());
    fx.handbook("runbook.md", RUNBOOK);
    import(&fx, &[]).await;
    let base = hash_of(&fx).await;
    let id = propose(&fx, &base, "store-held/2").await;

    // The document moves on in the store before the approval.
    fx.handbook("runbook.md", OTHER);
    import(&fx, &["runbook.md"]).await;
    let moved = hash_of(&fx).await;
    assert_ne!(moved, base);

    let refused = fx
        .at_terminal("knowledge-approve", json!({ "proposal": id }))
        .await;
    assert_eq!(code(&refused), "PROPOSAL_CONFLICT", "{refused}");
    assert_eq!(hash_of(&fx).await, moved, "nothing was written");
    let _: &Value = &refused;
}
