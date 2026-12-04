//! Step F7h (the app's amendment, E7): `mail-outbound-settle` is a local
//! mutation, listed at the command line and over MCP with its description,
//! never held for approval and never destructive; the mount package lists
//! it as a `store-write` tool, which Loam leaves unnamed until F7i.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;

use afd::ExposeOptions;
use loam_mail::serve::router;
use serde_json::json;
use support::settle::http::{CLI_TOKEN, PORT, make_token, mcp};
use support::settle::{SETTLE, world};
use support::synced::Fixture;

const DESCRIPTION: &str = "Settle a send of unknown outcome: the person says whether it went";

#[test]
fn it_is_a_local_mutation_listed_over_mcp_with_its_description() {
    let fixture = Fixture::new(world);
    let definition = fixture.registry.get(SETTLE).unwrap();
    assert_eq!(definition.description, DESCRIPTION);
    assert_eq!(definition.mutation, Some(true));
    assert_ne!(definition.destructive, Some(true));
    assert!(definition.approval.is_none());
    assert_eq!(
        serde_json::to_value(&definition.expose).unwrap(),
        serde_json::to_value(ExposeOptions::new().with_cli(true).with_mcp(true)).unwrap(),
    );

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let listed = runtime.block_on(async {
        let agent = make_token(&fixture.registry, "claude", "agent").await;
        let app = router(
            &fixture.registry,
            Arc::clone(&fixture.engine),
            PORT,
            CLI_TOKEN,
        )
        .unwrap();
        mcp(&app, &agent, "tools/list", json!({})).await
    });
    let tools = listed["result"]["tools"].as_array().unwrap();
    let tool = tools
        .iter()
        .find(|tool| tool["name"] == SETTLE)
        .unwrap_or_else(|| panic!("{SETTLE} is not listed: {listed}"));
    assert_eq!(tool["description"], DESCRIPTION, "{tool}");
    let schema = &tool["inputSchema"];
    let mut required: Vec<&str> = schema["required"]
        .as_array()
        .unwrap()
        .iter()
        .map(|name| name.as_str().unwrap())
        .collect();
    required.sort_unstable();
    assert_eq!(required, ["outbound", "went"], "{schema}");
    assert_eq!(schema["properties"]["went"]["type"], "boolean", "{schema}");

    // The mount package names it a store write.
    let mount = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../mount/loam-app.toml"),
    )
    .unwrap();
    let row = format!("tool = \"{SETTLE}\"\neffects = [\"store-write\"]");
    assert!(mount.replace("\r\n", "\n").contains(&row), "{mount}");
}

/// From the review: `went` is the outcome the person has verified, and
/// while unsure they leave the attempt unsettled; a copy in the sent mail is
/// not the test, since a one-click unsubscribe leaves none.
#[test]
fn went_is_the_outcome_the_person_has_verified() {
    let fixture = Fixture::new(world);
    let definition = fixture.registry.get(SETTLE).unwrap();
    let went = definition
        .parameters
        .iter()
        .find(|parameter| parameter.name == "went")
        .unwrap();
    assert!(
        went.description
            .starts_with("The outcome the person has verified"),
        "{}",
        went.description
    );
    assert!(
        went.description
            .contains("While unsure, leave it unsettled"),
        "{}",
        went.description
    );
    assert!(
        !went.description.contains("sent mail"),
        "{}",
        went.description
    );
}
