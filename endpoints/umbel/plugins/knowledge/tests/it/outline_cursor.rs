//! `knowledge-outline` over a collection with more reserved files (`index.md`, `log.md`) than one
//! tree reads: following `truncatedAt` reaches every document, and then ends (#5860).
use crate::support::*;
use serde_json::{Value, json};

/// The most documents one tree reads (`MAX_ENTRIES` in `src/outline.rs`).
const CAP: usize = 1000;

/// `CAP` directories that hold only a reserved file each: `a0000/index.md`, `a0001/log.md`, ...
fn reserved_files(fx: &Fx) {
    for at in 0..CAP {
        let name = if at % 2 == 0 { "index" } else { "log" };
        fx.handbook(&format!("a{at:04}/{name}.md"), "# Reserved\n");
    }
}

/// A reserved file that only the group `platform` reads.
fn hidden(fx: &Fx, path: &str) {
    fx.handbook(path, "---\naccess: [group:platform]\n---\n# Hidden\n");
}

/// The document ids in a directory tree, in the order given.
fn documents(tree: &Value, ids: &mut Vec<String>) {
    for entry in tree["entries"].as_array().into_iter().flatten() {
        match entry["kind"].as_str() {
            Some("document") => ids.push(entry["id"].as_str().unwrap().to_owned()),
            _ => documents(entry, ids),
        }
    }
}

/// Every page of the outline, following `truncatedAt` from `after`; each must move past the
/// cursor it was given.
async fn pages(fx: &Fx, after: Option<&str>) -> Vec<Value> {
    pages_as(fx, outsider(), after).await
}

async fn pages_as(fx: &Fx, actor: afd::Actor, after: Option<&str>) -> Vec<Value> {
    let mut cursor = after.map(str::to_owned);
    let mut pages = Vec::new();
    loop {
        let mut input = json!({ "collection": "handbook" });
        if let Some(after) = &cursor {
            input["after"] = json!(after);
        }
        let page = fx.as_actor(actor.clone(), "knowledge-outline", input).await;
        let next = data(&page)["truncatedAt"].as_str().map(str::to_owned);
        pages.push(data(&page).clone());
        let Some(next) = next else { return pages };
        assert!(
            cursor.as_ref().is_none_or(|cursor| next > *cursor),
            "the page after {cursor:?} continues from {next}"
        );
        cursor = Some(next);
    }
}

fn listed(pages: &[Value]) -> Vec<String> {
    let mut ids = Vec::new();
    for page in pages {
        documents(&page["tree"], &mut ids);
    }
    ids
}

#[tokio::test]
async fn a_document_after_a_page_of_reserved_files_is_listed_from_the_start() {
    let fx = Fx::new();
    reserved_files(&fx);
    fx.handbook("z.md", "# Z\n");
    fx.refresh("main").await;
    let pages = pages(&fx, None).await;
    assert_eq!(listed(&pages), ["handbook/z"]);
    assert_eq!(pages[0]["count"], 0);
    assert_eq!(pages[0]["truncatedAt"], "handbook/a0999/log");
}

#[tokio::test]
async fn a_document_after_a_page_of_reserved_files_is_listed_from_a_cursor() {
    let fx = Fx::new();
    fx.handbook("a.md", "# A\n");
    reserved_files(&fx);
    fx.handbook("z.md", "# Z\n");
    fx.refresh("main").await;
    assert_eq!(
        listed(&pages(&fx, None).await),
        ["handbook/a", "handbook/z"]
    );
    assert_eq!(
        listed(&pages(&fx, Some("handbook/a")).await),
        ["handbook/z"]
    );
}

#[tokio::test]
async fn reserved_files_after_the_last_document_end_the_outline() {
    let fx = Fx::new();
    fx.handbook("a.md", "# A\n");
    reserved_files(&fx);
    fx.refresh("main").await;
    assert_eq!(listed(&pages(&fx, None).await), ["handbook/a"]);
    // Exactly the cap is left after `a`, so this page is the last.
    let last = pages(&fx, Some("handbook/a")).await;
    assert_eq!(last.len(), 1);
    assert_eq!(last[0]["count"], 0);
    assert_eq!(last[0]["truncatedAt"], Value::Null);
}

#[tokio::test]
async fn unreadable_reserved_files_do_not_change_the_pages() {
    let fx = Fx::new();
    reserved_files(&fx);
    fx.refresh("main").await;
    let ended = pages(&fx, None).await;
    // Unreadable files alone past the cap are not "more".
    for path in ["a0000/b/index.md", "a0500/b/log.md", "a0999/z/index.md"] {
        hidden(&fx, path);
    }
    fx.refresh("main").await;
    assert_eq!(pages(&fx, None).await, ended);
    // They are there for a caller who can read them: past the cap, so a second page.
    assert_eq!(pages_as(&fx, member(), None).await.len(), 2);

    // With a document after them, the cursor is the last id the caller can read.
    fx.handbook("z.md", "# Z\n");
    fx.refresh("main").await;
    let pages = pages(&fx, None).await;
    assert_eq!(pages[0]["truncatedAt"], "handbook/a0999/log");
    assert_eq!(listed(&pages), ["handbook/z"]);
}
