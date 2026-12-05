//! Step F7j (the app's amendment, E1): `mail-replyset-list` is scoped as
//! `mail-replyset-show` is: every caller that may read is given every set,
//! and each set it lists, `mail-replyset-show` shows the same caller. It is
//! a read for the command line and MCP, and the copilot gains nothing by it.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use serde_json::json;
use support::parts::{LIST, world, written};
use support::synced::Fixture;

#[test]
fn each_caller_lists_the_sets_show_shows_it() {
    let fixture = Fixture::new(world);
    let made = written(&fixture, "");
    let by_agent = fixture.agent(
        "tok_agent",
        "mail-replyset-create",
        json!({ "messages": [support::settle::find_message(&fixture, "bea0")] }),
    );
    assert_eq!(by_agent["success"], true, "{by_agent}");
    let agents = by_agent["data"]["replyset"]["id"].as_i64().unwrap();

    let person = fixture.person(LIST, json!({}));
    let agent = fixture.agent("tok_other", LIST, json!({}));
    let stdio = fixture.stdio(LIST, json!({}));
    assert_eq!(person["success"], true, "{person}");
    assert_eq!(agent["data"], person["data"], "{agent}");
    assert_eq!(stdio["data"], person["data"], "{stdio}");
    let ids: Vec<i64> = person["data"]["replysets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|set| set["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, [agents, made.id], "{person}");
    for id in ids {
        let shown = fixture.agent("tok_other", "mail-replyset-show", json!({ "replyset": id }));
        assert_eq!(shown["success"], true, "{shown}");
    }
}

#[test]
fn it_is_a_read_exposed_as_show_is() {
    let engine = std::sync::Arc::new(loam_mail::engine::Engine::new(None));
    let registry = loam_mail::registry(&engine).unwrap();
    let find = |name: &str| {
        registry
            .list()
            .into_iter()
            .find(|command| command.name == name)
            .unwrap()
    };
    let (list, show) = (find(LIST), find("mail-replyset-show"));
    assert!(!list.is_mutation());
    assert!(list.expose.cli && list.expose.mcp);
    assert_eq!(list.expose, show.expose);
}
