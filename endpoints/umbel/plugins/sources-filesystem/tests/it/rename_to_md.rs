//! A file renamed to a path with the same document id keeps its document (#5709).

use serde_json::json;

use crate::support::{CONFIG, Fx, collection};

const TEXT: &str = "# Read me\n\nHow to start.\n";

/// A handbook that takes every file, so `README` and `README.md` are both documents.
fn every_file() -> Fx {
    Fx::with(&CONFIG.replace(
        "root = \"spaces/main/handbook\"",
        "root = \"spaces/main/handbook\"\ninclude = [\"**/*\"]",
    ))
}

#[tokio::test]
async fn control_a_rename_to_another_id_keeps_one_document() {
    let fx = every_file();
    fx.handbook("README", TEXT);
    fx.sync(json!({})).await;
    assert_eq!(fx.ids("main"), ["handbook/README"]);
    fx.remove("spaces/main/handbook/README");
    fx.handbook("GUIDE.md", TEXT);
    fx.sync(json!({})).await;
    assert_eq!(fx.ids("main"), ["handbook/GUIDE"]);
}

#[tokio::test]
async fn a_rename_that_keeps_the_id_keeps_the_document() {
    let fx = every_file();
    fx.handbook("README", TEXT);
    fx.sync(json!({})).await;
    assert_eq!(fx.ids("main"), ["handbook/README"]);
    fx.remove("spaces/main/handbook/README");
    fx.handbook("README.md", TEXT);
    fx.sync(json!({})).await;
    fx.sync(json!({})).await;
    assert_eq!(
        fx.ids("main"),
        ["handbook/README"],
        "the renamed file lost its document"
    );
}

#[tokio::test]
async fn a_rename_that_keeps_the_id_stores_the_new_file() {
    // The same text under a rule tightened meanwhile, then changed text.
    for text in [TEXT, "# Read me\n\nHow to start again.\n"] {
        let fx = every_file();
        fx.handbook("README", TEXT);
        fx.sync(json!({})).await;
        assert_eq!(fx.access("main", "handbook/README"), ["space"]);
        fx.remove("spaces/main/handbook/README");
        fx.handbook("README.md", text);
        fx.handbook(".umbel-access.toml", "access = [\"group:platform\"]\n");

        // A dry run counts what the sync then does.
        for dry_run in [true, false] {
            let result = fx.sync(json!({ "dry_run": dry_run })).await;
            let handbook = collection(&result, "handbook");
            assert_eq!(handbook["updated"], 1, "{result}");
            assert_eq!(handbook["added"], 0, "{result}");
            assert_eq!(handbook["deleted"], 0, "{result}");
        }
        let record = fx.record("main", "handbook/README");
        assert_eq!(record["path"], "README.md");
        assert_eq!(record["size"], text.len());
        assert_eq!(fx.access("main", "handbook/README"), ["group:platform"]);
        let again = fx.sync(json!({})).await;
        assert_eq!(collection(&again, "handbook")["unchanged"], 1);
        assert_eq!(fx.ids("main"), ["handbook/README"]);
    }
}

#[tokio::test]
async fn a_file_added_beside_one_with_its_id_takes_the_document_and_gives_it_back() {
    let fx = every_file();
    fx.handbook("a.md", "# From a.md\n");
    fx.sync(json!({})).await;
    fx.handbook("a", "# From a\n");
    fx.sync(json!({})).await;
    fx.sync(json!({})).await;
    assert_eq!(fx.ids("main"), ["handbook/a"]);
    assert_eq!(fx.record("main", "handbook/a")["title"], "From a");
    fx.remove("spaces/main/handbook/a");
    fx.sync(json!({})).await;
    fx.sync(json!({})).await;
    assert_eq!(fx.ids("main"), ["handbook/a"]);
    assert_eq!(fx.record("main", "handbook/a")["title"], "From a.md");
}

#[tokio::test]
async fn a_rename_to_a_file_that_is_skipped_deletes_the_document() {
    let fx = every_file();
    fx.handbook("README", TEXT);
    fx.sync(json!({})).await;
    fx.remove("spaces/main/handbook/README");
    fx.handbook(
        "README.md",
        "---\naccess: 7\n---\nNo longer for everyone.\n",
    );
    let result = fx.sync(json!({})).await;
    let handbook = collection(&result, "handbook");
    assert_eq!(handbook["skipped"]["reasons"]["ACCESS_INVALID"], 1);
    assert_eq!(handbook["deleted"], 1);
    assert!(fx.ids("main").is_empty());

    // Renamed back and readable, it is stored, and the skipped path is forgotten.
    fx.remove("spaces/main/handbook/README.md");
    fx.handbook("README", TEXT);
    fx.sync(json!({})).await;
    assert_eq!(fx.ids("main"), ["handbook/README"]);
    let status = fx.cli("sources-status", json!({})).await;
    let status = serde_json::to_value(status).unwrap();
    assert_eq!(collection(&status, "handbook")["changedSinceLastSync"], 0);
}

#[tokio::test]
async fn a_run_that_stops_after_the_new_file_is_finished_by_the_next() {
    // `a` takes the document of `a.md`, the run stops, and `a` is gone again: `a.md` is read anew.
    let fx = every_file();
    fx.handbook("a.md", "# From a.md\n");
    fx.sync(json!({})).await;
    fx.handbook("a", "# From a\n");
    fx.handbook("b.md", "# B\n");
    let stopped = fx.sync(json!({ "limit": 1 })).await;
    assert_eq!(collection(&stopped, "handbook")["remaining"], true);
    assert_eq!(fx.record("main", "handbook/a")["title"], "From a");
    fx.remove("spaces/main/handbook/a");
    fx.sync(json!({})).await;
    assert_eq!(fx.ids("main"), ["handbook/a", "handbook/b"]);
    assert_eq!(fx.record("main", "handbook/a")["title"], "From a.md");

    // The new file is skipped and the run stops: the next one still deletes the document.
    let fx = every_file();
    fx.handbook("a.md", "# From a.md\n");
    fx.sync(json!({})).await;
    fx.handbook("a", "---\naccess: 7\n---\nNo longer for everyone.\n");
    fx.handbook("b.md", "# B\n");
    fx.sync(json!({ "limit": 1 })).await;
    fx.sync(json!({ "limit": 1 })).await;
    assert_eq!(fx.ids("main"), ["handbook/b"]);
}
