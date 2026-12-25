//! `knowledge-list` under a small output budget: a page that has room for no document still says
//! that documents are left.
use crate::support::*;
use serde_json::{Value, json};

/// A short document, one whose title fills the budget on its own, and another short one.
async fn listing() -> Fx {
    let fx = Fx::new();
    fx.handbook("a.md", "# A\n\nshort\n");
    fx.handbook(
        "b.md",
        &format!("---\ntitle: {}\n---\n\nlong title\n", "long ".repeat(200)),
    );
    fx.handbook("c.md", "# C\n\nshort\n");
    fx.refresh("main").await;
    fx
}

async fn call(fx: &Fx, after: Option<&str>, budget: u64) -> Value {
    let mut input = json!({ "collection": "handbook" });
    if let Some(after) = after {
        input["after"] = json!(after);
    }
    fx.with_budget(human("local"), "knowledge-list", input, budget)
        .await
}

async fn page(fx: &Fx, after: Option<&str>, budget: u64) -> Value {
    let result = call(fx, after, budget).await;
    assert_eq!(result["success"], true, "{result}");
    result
}

#[tokio::test]
async fn control_a_page_with_room_for_one_gives_a_cursor() {
    let fx = listing().await;
    let first = page(&fx, None, 750).await;
    assert_eq!(data(&first)["count"], 1, "{first}");
    assert_eq!(data(&first)["nextAfter"], "handbook/a", "{first}");
}

#[tokio::test]
async fn a_page_with_room_for_none_does_not_end_the_list() {
    let fx = listing().await;
    let second = page(&fx, Some("handbook/a"), 750).await;
    assert_eq!(data(&second)["count"], 0, "{second}");
    assert!(warning(&second, "RESULTS_LIMITED").is_some(), "{second}");
    assert!(
        data(&second)["nextAfter"].is_string(),
        "nextAfter is null, so the list reads as finished with two documents left: {second}"
    );
    // The cursor is the one sent, so nothing is skipped: with room, the next page starts at `b`.
    assert_eq!(data(&second)["nextAfter"], "handbook/a", "{second}");
    let roomy = page(&fx, Some("handbook/a"), 16_000).await;
    assert_eq!(data(&roomy)["documents"][0]["id"], "handbook/b", "{roomy}");
}

#[tokio::test]
async fn a_first_page_with_room_for_none_is_refused() {
    let fx = listing().await;
    // `b` alone, from the start: there is no cursor to continue from.
    let input = json!({ "collection": "handbook", "prefix": "handbook/b" });
    refused_for_size(&fx, human("local"), "knowledge-list", input, 750).await;
}

#[tokio::test]
async fn a_stale_page_with_room_for_none_does_not_end_the_list() {
    let fx = listing().await;
    let input = json!({
        "collection": "handbook",
        "reasons": ["never-verified"],
        "after": "handbook/a",
    });
    let result = fx
        .with_budget(human("local"), "knowledge-stale", input, 750)
        .await;
    assert_eq!(result["success"], true, "{result}");
    assert_eq!(data(&result)["count"], 0, "{result}");
    assert!(warning(&result, "RESULTS_LIMITED").is_some(), "{result}");
    assert_eq!(data(&result)["nextAfter"], "handbook/a", "{result}");
}

#[tokio::test]
async fn a_first_stale_or_outline_page_with_room_for_none_is_refused() {
    let fx = Fx::new();
    fx.handbook(
        "b.md",
        &format!("---\ntitle: {}\n---\n\nlong title\n", "long ".repeat(200)),
    );
    fx.refresh("main").await;
    for (command, input) in [
        (
            "knowledge-stale",
            json!({ "collection": "handbook", "reasons": ["never-verified"] }),
        ),
        ("knowledge-outline", json!({ "collection": "handbook" })),
    ] {
        refused_for_size(&fx, human("local"), command, input, 750).await;
    }
}

#[tokio::test]
async fn an_outline_page_with_room_for_none_keeps_its_cursor() {
    let fx = listing().await;
    let input = json!({ "collection": "handbook", "after": "handbook/a" });
    let result = fx
        .with_budget(human("local"), "knowledge-outline", input, 750)
        .await;
    assert_eq!(result["success"], true, "{result}");
    assert_eq!(data(&result)["count"], 0, "{result}");
    assert_eq!(data(&result)["truncatedAt"], "handbook/a", "{result}");
    assert!(warning(&result, "RESULTS_LIMITED").is_some(), "{result}");
}

/// A file whose name fills a 350-byte budget on its own, in one short path (Windows still caps
/// a path at 260 characters).
fn long_name() -> String {
    format!("{}.md", "b".repeat(120))
}

/// A document whose id alone fills the output budget, after a short one.
async fn long_id() -> Fx {
    let fx = Fx::new();
    fx.handbook("a.md", "# A\n\nshort\n");
    fx.handbook(&long_name(), "# B\n\nshort\n");
    fx.refresh("main").await;
    fx
}

#[tokio::test]
async fn a_changes_page_with_room_for_none_asks_for_a_larger_budget() {
    let fx = long_id().await;
    let all = fx
        .as_actor(human("local"), "knowledge-changes", json!({}))
        .await;
    let changes = data(&all)["changes"].as_array().unwrap().clone();
    let a = changes
        .iter()
        .find(|change| change["doc"] == "handbook/a")
        .unwrap_or_else(|| panic!("{all}"));
    let input = json!({ "after_rev": a["rev"], "limit": 1 });
    let result = fx
        .with_budget(human("local"), "knowledge-changes", input, 350)
        .await;
    assert_eq!(result["success"], true, "{result}");
    assert_eq!(data(&result)["count"], 0, "{result}");
    assert_eq!(data(&result)["more"], true, "{result}");
    assert_eq!(data(&result)["nextAfterRev"], a["rev"], "{result}");
    let warned = warning(&result, "RESULTS_LIMITED").unwrap_or_else(|| panic!("{result}"));
    assert!(warned.to_string().contains("larger budget"), "{result}");
}

#[tokio::test]
async fn a_first_changes_page_with_room_for_none_is_refused() {
    let fx = Fx::new();
    fx.handbook(&long_name(), "# B\n\nshort\n");
    fx.refresh("main").await;
    refused_for_size(&fx, human("local"), "knowledge-changes", json!({}), 350).await;
}
