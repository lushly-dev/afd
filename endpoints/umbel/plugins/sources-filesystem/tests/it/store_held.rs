//! Store-held collections (phase 6 section 5.8, D146, and the amendments from step 10):
//! `sources-sync` refuses one; `sources-import` reads its folder into the store under
//! compare-and-set and refuses a document changed since the folder's last import or export
//! unless `force` names it; `sources-export` writes its documents and a sidecar to its root. Both
//! run at the operator's command line alone.
use crate::support;
use serde_json::{Value, json};
use support::*;

/// `CONFIG` at version 9 with `handbook` held in the store, and `content_write` allowed for it.
fn store_config() -> String {
    CONFIG.replacen(
        "root = \"spaces/main/handbook\"",
        "root = \"spaces/main/handbook\"\nsource = \"store\"",
        1,
    ) + "[plugins.sources.grants.content_write]\nallow = [\"main/handbook\"]\n"
}

fn ok(result: &afd::CommandResult<Value>) -> Value {
    assert!(result.success, "{result:?}");
    result.data.clone().unwrap()
}

fn sidecar(fx: &Fx) -> Value {
    let text = std::fs::read_to_string(fx.path("spaces/main/handbook/.umbel-export.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

#[tokio::test]
async fn sync_refuses_a_store_held_collection_and_leaves_it_out_of_a_whole_space() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n");
    fx.write("spaces/main/code/lib.rs", b"fn main() {}\n");
    let named = fx
        .cli("sources-sync", json!({ "collection": "handbook" }))
        .await;
    assert_eq!(failure_code(&named), "SOURCES_STORE_HELD");
    let suggestion = named.error.as_ref().unwrap().suggestion.clone().unwrap();
    assert!(suggestion.contains("sources-import"), "{suggestion}");
    let whole = fx.sync(json!({})).await;
    assert!(
        data(&whole)["collections"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["collection"] != "handbook"),
        "{whole}"
    );
    assert!(fx.ids("main").iter().all(|id| !id.starts_with("handbook/")));
    // sources-status leaves it out the same way.
    let status = fx
        .cli("sources-status", json!({ "collection": "handbook" }))
        .await;
    assert_eq!(failure_code(&status), "SOURCES_STORE_HELD");
}

#[tokio::test]
async fn an_import_writes_new_and_changed_files_and_records_them_in_the_sidecar() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n\nfirst\n");
    fx.handbook("b.md", "# B\n");
    let first = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(first["added"], 2, "{first}");
    assert_eq!(first["refused"], json!([]));
    assert_eq!(first["remaining"], false, "{first}");
    assert_eq!(fx.ids("main"), ["handbook/a", "handbook/b"]);
    let recorded = sidecar(&fx);
    assert_eq!(recorded["version"], 1);
    assert_eq!(recorded["space"], "main");
    assert_eq!(recorded["collection"], "handbook");
    assert_eq!(recorded["documents"]["a.md"]["id"], "handbook/a");
    assert!(recorded["documents"]["a.md"]["rev"].as_u64().unwrap() > 0);
    // The sidecar is never read as a document.
    assert!(!fx.ids("main").iter().any(|id| id.contains("umbel-export")));

    let again = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(again["added"], 0);
    assert_eq!(again["updated"], 0);
    assert_eq!(again["unchanged"], 2, "{again}");

    fx.handbook("a.md", "# A\n\nsecond\n");
    fx.touch("spaces/main/handbook/a.md", 1_700_000_000);
    let changed = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(changed["updated"], 1, "{changed}");
    assert_eq!(
        sidecar(&fx)["documents"]["a.md"]["contentHash"],
        fx.record("main", "handbook/a")["contentHash"]
    );
}

#[tokio::test]
async fn an_import_refuses_a_document_changed_since_the_folder_last_agreed_unless_forced() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n\nfirst\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    // As if the document moved on in the store since the folder last agreed with it: the sidecar
    // records an older revision.
    let mut recorded = sidecar(&fx);
    recorded["documents"]["a.md"]["rev"] = json!(0);
    fx.write(
        "spaces/main/handbook/.umbel-export.json",
        recorded.to_string().as_bytes(),
    );
    fx.handbook("a.md", "# A\n\nmine\n");
    fx.touch("spaces/main/handbook/a.md", 1_700_000_000);
    let before = fx.record("main", "handbook/a")["contentHash"].clone();

    let refused = fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await;
    let data = ok(&refused);
    assert_eq!(data["refused"], json!(["a.md"]), "{data}");
    assert_eq!(data["updated"], 0);
    let result = serde_json::to_value(&refused).unwrap();
    let warned = warning(&result, "SOURCES_IMPORT_CHANGED").unwrap();
    assert_eq!(warned["details"]["paths"], json!(["a.md"]), "{warned}");
    assert_eq!(fx.record("main", "handbook/a")["contentHash"], before);

    let forced = ok(&fx
        .cli(
            "sources-import",
            json!({ "collection": "handbook", "force": ["a.md"] }),
        )
        .await);
    assert_eq!(forced["updated"], 1, "{forced}");
    assert_eq!(forced["refused"], json!([]));
    assert_ne!(fx.record("main", "handbook/a")["contentHash"], before);
}

#[tokio::test]
async fn an_export_writes_the_documents_and_their_sidecar_to_the_root() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n\nfirst\n");
    fx.handbook("sub/b.md", "# B\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    fx.remove("spaces/main/handbook/a.md");
    fx.remove("spaces/main/handbook/.umbel-export.json");

    let exported = ok(&fx
        .cli("sources-export", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(exported["exported"], 2, "{exported}");
    assert_eq!(
        std::fs::read_to_string(fx.path("spaces/main/handbook/a.md")).unwrap(),
        "# A\n\nfirst\n"
    );
    let recorded = sidecar(&fx);
    assert_eq!(recorded["documents"]["sub/b.md"]["id"], "handbook/sub/b");
    assert!(recorded["documents"]["a.md"]["rev"].as_u64().unwrap() > 0);
    assert_eq!(
        recorded["documents"]["a.md"]["contentHash"],
        fx.record("main", "handbook/a")["contentHash"]
    );

    // A round trip: what was exported imports as unchanged.
    let back = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(back["added"], 0);
    assert_eq!(back["updated"], 0);
    assert_eq!(back["refused"], json!([]), "{back}");
}

#[tokio::test]
async fn import_and_export_are_the_operators_at_the_command_line_and_for_store_held_collections() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n");
    for command in ["sources-import", "sources-export"] {
        let over_mcp = fx.agent(command, json!({ "collection": "handbook" })).await;
        assert!(!over_mcp.success, "{command} over MCP: {over_mcp:?}");
        let files = fx.cli(command, json!({ "collection": "code" })).await;
        assert_eq!(failure_code(&files), "SOURCES_NOT_STORE_HELD", "{command}");
    }
    assert!(fx.ids("main").is_empty());
}

/// Add to the folder's sidecar an entry for `path`, as if its document existed when the folder
/// last agreed with the store and was deleted since.
fn record_gone(fx: &Fx, path: &str, id: &str) {
    let mut recorded = sidecar(fx);
    recorded["documents"][path] = json!({ "id": id, "rev": 7, "contentHash": "sha256:00" });
    fx.write(
        "spaces/main/handbook/.umbel-export.json",
        recorded.to_string().as_bytes(),
    );
}

#[tokio::test]
async fn an_import_removes_no_document_whatever_becomes_of_its_file() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n");
    fx.handbook("sub/b.md", "# B\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    // a.md stops reading as text, and sub's access rule stops reading: in a sync, each would
    // take its documents with it.
    fx.write("spaces/main/handbook/a.md", b"\xff\xfe\xfd\n");
    fx.handbook("sub/.umbel-access.toml", "access = [\n");
    let again = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(fx.ids("main"), ["handbook/a", "handbook/sub/b"], "{again}");
    assert_eq!(again["skipped"]["SOURCE_UNREADABLE"], 1, "{again}");
}

#[tokio::test]
async fn an_import_refuses_a_file_whose_document_was_deleted_unless_forced() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    record_gone(&fx, "c.md", "handbook/c");
    fx.handbook("c.md", "# C\n");
    let refused = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(refused["refused"], json!(["c.md"]), "{refused}");
    assert_eq!(fx.ids("main"), ["handbook/a"]);

    let forced = ok(&fx
        .cli(
            "sources-import",
            json!({ "collection": "handbook", "force": ["c.md"] }),
        )
        .await);
    assert_eq!(forced["added"], 1, "{forced}");
    assert_eq!(fx.ids("main"), ["handbook/a", "handbook/c"]);
}

#[tokio::test]
async fn an_import_reads_a_file_changed_with_its_size_and_time_kept() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n\nfirst\n");
    fx.touch("spaces/main/handbook/a.md", 1_700_000_000);
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    let before = fx.record("main", "handbook/a")["contentHash"].clone();
    // Put back as a person might from version control: other bytes, the same size and time.
    fx.handbook("a.md", "# A\n\nFIRST\n");
    fx.touch("spaces/main/handbook/a.md", 1_700_000_000);
    let again = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(again["updated"], 1, "{again}");
    assert_ne!(fx.record("main", "handbook/a")["contentHash"], before);
}

#[tokio::test]
async fn an_export_keeps_a_file_edited_in_the_folder_unless_forced() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n\nfirst\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    fx.handbook("a.md", "# A\n\nmine, not imported\n");
    let refused = fx
        .cli("sources-export", json!({ "collection": "handbook" }))
        .await;
    let data = ok(&refused);
    assert_eq!(data["refused"], json!(["a.md"]), "{data}");
    assert_eq!(data["exported"], 0);
    let result = serde_json::to_value(&refused).unwrap();
    assert!(
        warning(&result, "SOURCES_EXPORT_CHANGED").is_some(),
        "{result}"
    );
    assert_eq!(
        std::fs::read_to_string(fx.path("spaces/main/handbook/a.md")).unwrap(),
        "# A\n\nmine, not imported\n"
    );
    // The edit still imports: the sidecar still records the revision it was made against.
    let forced = ok(&fx
        .cli(
            "sources-export",
            json!({ "collection": "handbook", "force": ["a.md"] }),
        )
        .await);
    assert_eq!(forced["exported"], 1, "{forced}");
    assert_eq!(
        std::fs::read_to_string(fx.path("spaces/main/handbook/a.md")).unwrap(),
        "# A\n\nfirst\n"
    );
}

#[tokio::test]
async fn an_export_leaves_the_file_of_a_deleted_document_and_says_so() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    record_gone(&fx, "c.md", "handbook/c");
    fx.handbook("c.md", "# C\n");
    let exported = fx
        .cli("sources-export", json!({ "collection": "handbook" }))
        .await;
    let data = ok(&exported);
    assert_eq!(data["gone"], json!(["c.md"]), "{data}");
    let result = serde_json::to_value(&exported).unwrap();
    assert!(
        warning(&result, "SOURCES_EXPORT_GONE").is_some(),
        "{result}"
    );
    assert!(fx.path("spaces/main/handbook/c.md").exists());
    assert_eq!(sidecar(&fx)["documents"]["c.md"]["rev"], 7);
    // So an import still refuses to bring it back.
    let back = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(back["refused"], json!(["c.md"]), "{back}");
}

#[tokio::test]
async fn a_whole_space_sync_with_every_collection_store_held_has_nothing_to_do() {
    let config = store_config().replacen(
        "root = \"spaces/beta/notes\"",
        "root = \"spaces/beta/notes\"\nsource = \"store\"",
        1,
    );
    let fx = Fx::with(&config);
    fx.write("spaces/beta/notes/n.md", b"# N\n");
    let whole = fx.sync(json!({ "space": "beta" })).await;
    assert_eq!(data(&whole)["collections"], json!([]), "{whole}");
    assert!(fx.ids("beta").is_empty());
}

#[tokio::test]
async fn an_import_past_its_limit_continues_after_where_it_stopped() {
    let fx = Fx::with(&store_config());
    for name in ["a", "b", "c"] {
        fx.handbook(&format!("{name}.md"), &format!("# {name}\n"));
    }
    let mut after: Option<String> = None;
    let mut calls = 0;
    loop {
        calls += 1;
        assert!(calls <= 4, "the import never finished");
        let mut input = json!({ "collection": "handbook", "limit": 1 });
        if let Some(after) = &after {
            input["after"] = json!(after);
        }
        let result = fx.cli("sources-import", input).await;
        let data = ok(&result);
        if data["remaining"] == false {
            break;
        }
        let result = serde_json::to_value(&result).unwrap();
        assert!(warning(&result, "SOURCES_REMAINING").is_some(), "{result}");
        after = Some(data["stoppedAfter"].as_str().unwrap().to_owned());
    }
    assert_eq!(fx.ids("main"), ["handbook/a", "handbook/b", "handbook/c"]);
    let recorded = sidecar(&fx);
    for path in ["a.md", "b.md", "c.md"] {
        assert!(
            recorded["documents"][path]["rev"].as_u64().is_some(),
            "{recorded}"
        );
    }
}

#[tokio::test]
async fn an_import_applies_a_tightened_access_rule_to_an_unchanged_file() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(fx.access("main", "handbook/a"), ["space"]);
    fx.handbook(".umbel-access.toml", "access = [\"principal:human:ada\"]\n");
    let again = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(again["updated"], 1, "{again}");
    assert_eq!(fx.access("main", "handbook/a"), ["principal:human:ada"]);
}

#[tokio::test]
async fn an_export_overwrites_a_file_unchanged_since_the_folder_last_agreed() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n\nfirst\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    let first = sidecar(&fx)["documents"]["a.md"]["contentHash"].clone();
    // The document moves on to `second`; the folder is put back as the last export left it,
    // `first`, with the sidecar recording that.
    fx.handbook("a.md", "# A\n\nsecond\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    fx.handbook("a.md", "# A\n\nfirst\n");
    let mut recorded = sidecar(&fx);
    recorded["documents"]["a.md"]["contentHash"] = first;
    fx.write(
        "spaces/main/handbook/.umbel-export.json",
        recorded.to_string().as_bytes(),
    );
    let exported = ok(&fx
        .cli("sources-export", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(exported["exported"], 1, "{exported}");
    assert_eq!(exported["refused"], json!([]));
    assert_eq!(
        std::fs::read_to_string(fx.path("spaces/main/handbook/a.md")).unwrap(),
        "# A\n\nsecond\n"
    );
}

#[tokio::test]
async fn an_export_skips_a_reserved_name_and_does_not_call_it_gone() {
    let fx = Fx::with(&store_config());
    fx.handbook("index.md", "# Index\n");
    fx.handbook("a.md", "# A\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert!(fx.ids("main").contains(&"handbook/index".to_owned()));
    let exported = fx
        .cli("sources-export", json!({ "collection": "handbook" }))
        .await;
    let data = ok(&exported);
    assert_eq!(data["gone"], json!([]), "{data}");
    assert_eq!(data["skipped"][0]["path"], "index.md", "{data}");
    assert_eq!(data["skipped"][0]["code"], "SOURCES_PATH_RESERVED");
}

#[tokio::test]
async fn an_export_over_a_sidecar_that_does_not_read_writes_it_anew_and_says_so() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    fx.write("spaces/main/handbook/.umbel-export.json", b"not json");
    let exported = fx
        .cli("sources-export", json!({ "collection": "handbook" }))
        .await;
    let data = ok(&exported);
    // The file equals its document, so nothing is lost.
    assert_eq!(data["exported"], 1, "{data}");
    let result = serde_json::to_value(&exported).unwrap();
    assert!(
        warning(&result, "SOURCES_SIDECAR_REPLACED").is_some(),
        "{result}"
    );
    assert_eq!(sidecar(&fx)["documents"]["a.md"]["id"], "handbook/a");
}

#[tokio::test]
async fn a_sidecar_may_hold_more_than_a_files_max_file_bytes() {
    let config = store_config().replacen(
        "source = \"store\"",
        "source = \"store\"\nmax_file_bytes = 1024",
        1,
    );
    let fx = Fx::with(&config);
    for n in 0..20 {
        fx.handbook(&format!("doc-{n:02}.md"), &format!("# Doc {n}\n"));
    }
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    let text = std::fs::read(fx.path("spaces/main/handbook/.umbel-export.json")).unwrap();
    assert!(text.len() > 1024, "{} bytes", text.len());
    assert_eq!(sidecar(&fx)["documents"].as_object().unwrap().len(), 20);
    ok(&fx
        .cli("sources-export", json!({ "collection": "handbook" }))
        .await);
}

#[tokio::test]
async fn an_export_skips_a_file_it_cannot_read_and_writes_the_rest() {
    let fx = Fx::with(&store_config());
    fx.handbook("a.md", "# A\n");
    fx.handbook("b.md", "# B\n");
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    // a.md grows past the collection's max_file_bytes (1 MiB) in the folder.
    fx.handbook("a.md", &format!("# A\n\n{}\n", "x".repeat(2 * 1024 * 1024)));
    fx.remove("spaces/main/handbook/b.md");
    let exported = fx
        .cli("sources-export", json!({ "collection": "handbook" }))
        .await;
    let data = ok(&exported);
    assert_eq!(data["skipped"][0]["path"], "a.md", "{data}");
    assert_eq!(data["skipped"][0]["code"], "SOURCES_PATH_UNWRITABLE");
    assert_eq!(data["exported"], 1);
    assert!(fx.path("spaces/main/handbook/b.md").exists());
}

#[tokio::test]
async fn an_export_past_the_calls_bytes_continues_after_where_it_stopped() {
    let fx = Fx::with(&store_config());
    // 70 files of about a million bytes: more than the 64 MiB one call reads.
    let body = "y".repeat(999_000);
    for n in 0..70 {
        fx.handbook(&format!("big-{n:02}.md"), &format!("# Big {n}\n\n{body}\n"));
    }
    let mut after: Option<String> = None;
    for _ in 0..6 {
        let mut input = json!({ "collection": "handbook" });
        if let Some(after) = &after {
            input["after"] = json!(after);
        }
        let data = ok(&fx.cli("sources-import", input).await);
        if data["remaining"] == false {
            break;
        }
        after = Some(data["stoppedAfter"].as_str().unwrap().to_owned());
    }
    assert_eq!(fx.ids("main").len(), 70);

    let first = fx
        .cli("sources-export", json!({ "collection": "handbook" }))
        .await;
    let data = ok(&first);
    assert_eq!(data["remaining"], true, "{data}");
    let result = serde_json::to_value(&first).unwrap();
    assert!(warning(&result, "SOURCES_REMAINING").is_some());
    let mut total = data["exported"].as_u64().unwrap();
    let mut after = data["stoppedAfter"].as_str().unwrap().to_owned();
    for _ in 0..4 {
        let data = ok(&fx
            .cli(
                "sources-export",
                json!({ "collection": "handbook", "after": after }),
            )
            .await);
        total += data["exported"].as_u64().unwrap();
        if data["remaining"] == false {
            break;
        }
        after = data["stoppedAfter"].as_str().unwrap().to_owned();
    }
    assert_eq!(total, 70);
    assert_eq!(sidecar(&fx)["documents"].as_object().unwrap().len(), 70);
}

/// `store_config` with the handbook's `max_file_bytes` at `bytes`: what an export charges each
/// file it reads, whatever the file's size, so small files reach the call's 64 MiB.
fn store_config_capped(bytes: u64) -> String {
    store_config().replacen(
        "source = \"store\"",
        &format!("source = \"store\"\nmax_file_bytes = {bytes}"),
        1,
    )
}

/// The most `max_file_bytes` may be: the 64 MiB of a call hold four such files, or the sidecar
/// (32 MiB) and two.
const CAP_16_MIB: u64 = 16 * 1024 * 1024;

/// `sources-export` of the handbook, from the start or `after` a stop.
async fn export(fx: &Fx, after: Option<&str>) -> Value {
    let mut input = json!({ "collection": "handbook" });
    if let Some(after) = after {
        input["after"] = json!(after);
    }
    ok(&fx.cli("sources-export", input).await)
}

/// Delete the documents of these handbook files, as a sync of the collection read from its files
/// does, then hold it in the store again. Their files are left deleted.
async fn delete_documents(fx: &Fx, config: &str, paths: &[&str]) {
    for path in paths {
        let file = fx.path(&format!("spaces/main/handbook/{path}"));
        if file.exists() {
            std::fs::remove_file(file).unwrap();
        }
    }
    fx.write(
        "umbel.toml",
        config.replacen("source = \"store\"\n", "", 1).as_bytes(),
    );
    fx.sync(json!({ "collection": "handbook" })).await;
    fx.write("umbel.toml", config.as_bytes());
}

#[tokio::test]
async fn an_export_crosses_a_page_of_documents_and_resumes_at_its_boundary() {
    // An export lists 500 documents a page. At this cap the sidecar and 500 files fit in a call's
    // 64 MiB and one more does not, so the first call stops before the second page's first
    // document, where the document to resume after is on the page before.
    let fx = Fx::with(&store_config_capped(32 * 1024 * 1024 / 500));
    let path = |n: usize| format!("doc-{n:03}.md");
    for n in 0..503 {
        fx.handbook(&path(n), &format!("# Doc {n}\n"));
    }
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(fx.documents("main"), 503);

    let first = export(&fx, None).await;
    assert_eq!(first["exported"], 500, "{first}");
    assert_eq!(first["remaining"], true, "{first}");
    assert_eq!(first["stoppedAfter"], "handbook/doc-499", "{first}");
    let rest = export(&fx, Some("handbook/doc-499")).await;
    assert_eq!(rest["exported"], 3, "{rest}");
    assert_eq!(rest["remaining"], false, "{rest}");
    assert_eq!(rest["stoppedAfter"], Value::Null, "{rest}");

    // Without the sidecar's charge every file fits, so one call goes across the boundary and
    // writes the second page's documents, whose files are gone.
    for n in 500..503 {
        fx.remove(&format!("spaces/main/handbook/{}", path(n)));
    }
    fx.remove("spaces/main/handbook/.umbel-export.json");
    let whole = export(&fx, None).await;
    assert_eq!(whole["exported"], 503, "{whole}");
    assert_eq!(whole["remaining"], false, "{whole}");
    for n in 500..503 {
        assert_eq!(
            std::fs::read_to_string(fx.path(&format!("spaces/main/handbook/{}", path(n)))).unwrap(),
            format!("# Doc {n}\n")
        );
    }
    assert_eq!(sidecar(&fx)["documents"].as_object().unwrap().len(), 503);
}

#[tokio::test]
async fn an_export_reports_documents_deleted_across_a_stop_when_it_finishes() {
    let config = store_config_capped(CAP_16_MIB);
    let fx = Fx::with(&config.replacen("source = \"store\"\n", "", 1));
    let write = |names: &[&str]| {
        for name in names {
            fx.handbook(&format!("{name}.md"), &format!("# {name}\n"));
        }
    };
    write(&["a", "b", "c", "d", "e", "f"]);
    // Synced from its files first, so that a sync can delete its documents later.
    fx.sync(json!({ "collection": "handbook" })).await;
    fx.write("umbel.toml", config.as_bytes());
    let imported = ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);
    assert_eq!(imported["unchanged"], 6, "{imported}");

    // Deleted before the export starts, its file still there: the call that stops does not say so.
    delete_documents(&fx, &config, &["a.md"]).await;
    write(&["a"]);
    let first = export(&fx, None).await;
    assert_eq!(first["exported"], 2, "{first}");
    assert_eq!(first["stoppedAfter"], "handbook/c", "{first}");
    assert_eq!(first["gone"], json!([]), "{first}");

    // Deleted before the resume: b and c, which the first call exported, and d, which it did not
    // reach. c's file is deleted too.
    delete_documents(&fx, &config, &["a.md", "b.md", "c.md", "d.md"]).await;
    assert_eq!(fx.ids("main"), ["handbook/e", "handbook/f"]);
    write(&["a", "b", "d"]);
    let last = export(&fx, Some("handbook/c")).await;
    assert_eq!(last["exported"], 2, "{last}");
    assert_eq!(last["remaining"], false, "{last}");
    assert_eq!(last["gone"], json!(["a.md", "b.md", "d.md"]), "{last}");
    // A file left in the folder keeps its entry; c has neither file nor document, and loses it.
    let recorded = sidecar(&fx);
    let paths: Vec<&String> = recorded["documents"].as_object().unwrap().keys().collect();
    assert_eq!(paths, ["a.md", "b.md", "d.md", "e.md", "f.md"]);
}

#[tokio::test]
async fn an_export_charges_each_read_at_the_most_the_host_may_count() {
    let fx = Fx::with(&store_config_capped(CAP_16_MIB));
    for name in ["a", "b", "c", "d", "e"] {
        fx.handbook(&format!("{name}.md"), &format!("# {name}\n"));
    }
    ok(&fx
        .cli("sources-import", json!({ "collection": "handbook" }))
        .await);

    // A few hundred bytes in all, but the sidecar counts 32 MiB and each file 16 MiB: two files
    // fill the 64 MiB exactly, and the third might not fit.
    let with_sidecar = export(&fx, None).await;
    assert_eq!(with_sidecar["exported"], 2, "{with_sidecar}");
    assert_eq!(with_sidecar["stoppedAfter"], "handbook/b", "{with_sidecar}");

    // One that does not read is charged too: the host read its bytes all the same.
    fx.handbook(".umbel-export.json", "not a sidecar");
    let unreadable = export(&fx, None).await;
    assert_eq!(unreadable["exported"], 2, "{unreadable}");
    assert_eq!(unreadable["stoppedAfter"], "handbook/b", "{unreadable}");

    // No sidecar, no charge for it: four files fit.
    fx.remove("spaces/main/handbook/.umbel-export.json");
    let without = export(&fx, None).await;
    assert_eq!(without["exported"], 4, "{without}");
    assert_eq!(without["stoppedAfter"], "handbook/d", "{without}");
    // A call that stops saves what it exported.
    assert_eq!(sidecar(&fx)["documents"].as_object().unwrap().len(), 4);

    // A document with no file reads nothing, so it is free: c, d and e are written after the two
    // files that fill the call.
    for name in ["c", "d", "e"] {
        fx.remove(&format!("spaces/main/handbook/{name}.md"));
    }
    let unread = export(&fx, None).await;
    assert_eq!(unread["exported"], 5, "{unread}");
    assert_eq!(unread["remaining"], false, "{unread}");
}

#[tokio::test]
async fn an_import_resumed_after_a_stop_reads_only_what_is_left() {
    let fx = Fx::with(&store_config());
    // In path order, which is not the order of a walk that sorts `sub` before `sub-a.md`.
    let paths = ["a.md", "sub-a.md", "sub.md", "sub/b.md", "z.md"];
    for path in paths {
        fx.handbook(path, &format!("# {path}\n"));
    }
    let recorded = |count: usize| {
        let recorded = sidecar(&fx);
        let found: Vec<&String> = recorded["documents"].as_object().unwrap().keys().collect();
        assert_eq!(found, paths[..count]);
    };
    let import = async |after: Option<&str>| {
        let mut input = json!({ "collection": "handbook", "limit": 2 });
        if let Some(after) = after {
            input["after"] = json!(after);
        }
        ok(&fx.cli("sources-import", input).await)
    };

    let first = import(None).await;
    assert_eq!(first["added"], 2, "{first}");
    assert_eq!(first["remaining"], true, "{first}");
    assert_eq!(first["stoppedAfter"], "sub-a.md", "{first}");
    recorded(2);

    // An edit behind the stop waits for an import from the start.
    fx.handbook("a.md", "# a.md\n\nedited\n");
    let second = import(Some("sub-a.md")).await;
    assert_eq!(second["added"], 2, "{second}");
    assert_eq!(second["updated"], 0, "{second}");
    assert_eq!(second["unchanged"], 0, "{second}");
    assert_eq!(second["remaining"], true, "{second}");
    assert_eq!(second["stoppedAfter"], "sub/b.md", "{second}");
    // What the first call recorded is kept.
    recorded(4);

    let last = import(Some("sub/b.md")).await;
    assert_eq!(last["added"], 1, "{last}");
    assert_eq!(last["unchanged"], 0, "{last}");
    assert_eq!(last["remaining"], false, "{last}");
    assert_eq!(last["stoppedAfter"], Value::Null, "{last}");
    recorded(5);

    let again = import(None).await;
    assert_eq!(again["updated"], 1, "{again}");
}

#[tokio::test]
async fn an_import_skips_a_file_over_64_mib_and_imports_later_files() {
    let fx = Fx::with(&store_config());
    let huge_path = fx.path("spaces/main/handbook/a_huge.md");
    let huge = std::fs::File::create(&huge_path).unwrap();
    huge.set_len(65 * 1024 * 1024).unwrap();
    fx.handbook("b_small.md", "# Small\n");

    // `limit: 1` proves skipping the 65 MiB file spends no file or byte budget.
    let imported = ok(&fx
        .cli(
            "sources-import",
            json!({ "collection": "handbook", "limit": 1 }),
        )
        .await);
    assert_eq!(imported["skipped"]["SOURCE_TOO_LARGE"], 1, "{imported}");
    assert_eq!(imported["added"], 1, "{imported}");
    assert_eq!(imported["remaining"], false, "{imported}");
    assert_eq!(imported["stoppedAfter"], Value::Null, "{imported}");
    assert_eq!(fx.ids("main"), ["handbook/b_small"]);
}

mod race {
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use serde_json::{Value, json};
    use umbel_sdk::{
        CallContext, ClockServices, CollectionInfo, ConfigServices, ContentEntry, ContentServices,
        ContentWriteServices, Cx, DeriveServices, DocumentServices, DocumentWriteServices,
        EventServices, GraphServices, GraphWriteServices, HostError, IndexServices,
        IndexWriteServices, LogServices, MaintenanceServices, MemoryServices, MemoryWriteServices,
        PackServices, Plugin, RandomServices, ReaderServices, RecordServices, RecordWriteServices,
    };
    use umbel_store::{
        AccessSet, ContentHash, DocMeta, Document, DocumentWrite, Envelope, Expect, ListQuery,
        Origin, Page, Rev, Sensitivity, Status, Tier, Verification,
    };

    const FILE_V1: &str = "# A\n\nfirst\n";
    const FILE_V2: &str = "# A\n\nsecond\n";
    const SCHEMA_JSON: &[u8] = include_bytes!("../../packs/frontmatter/data/schema.json");

    struct RacingImportServices {
        stored: Arc<Mutex<Document>>,
        put_attempts: Arc<AtomicUsize>,
        seen_expect: Arc<Mutex<Option<Expect>>>,
        competing_access: Vec<String>,
        injected: Mutex<bool>,
    }

    impl ConfigServices for RacingImportServices {}
    impl LogServices for RacingImportServices {}
    impl PackServices for RacingImportServices {
        fn pack_read(&self, pack: &str, path: &str) -> Result<Vec<u8>, HostError> {
            assert_eq!((pack, path), ("frontmatter", "data/schema.json"));
            Ok(SCHEMA_JSON.to_vec())
        }
    }
    impl EventServices for RacingImportServices {}
    impl ClockServices for RacingImportServices {
        fn now_ms(&self) -> Result<i64, HostError> {
            Ok(1_767_225_600_000)
        }
    }
    impl RandomServices for RacingImportServices {}
    impl ContentServices for RacingImportServices {
        fn content_collections(&self, _space: &str) -> Result<Vec<CollectionInfo>, HostError> {
            Ok(vec![handbook(16 * 1024 * 1024)])
        }

        fn content_list(
            &self,
            _space: &str,
            _collection: &str,
            _after: Option<&str>,
            _limit: u32,
        ) -> Result<Page<ContentEntry>, HostError> {
            Ok(Page {
                items: vec![ContentEntry {
                    path: "a.md".to_owned(),
                    size: FILE_V2.len() as u64,
                    mtime_ms: 1_767_225_600_000,
                }],
                next: None,
            })
        }

        fn content_read(
            &self,
            _space: &str,
            _collection: &str,
            path: &str,
        ) -> Result<Vec<u8>, HostError> {
            match path {
                "a.md" => Ok(FILE_V2.as_bytes().to_vec()),
                _ => Err(HostError::NotFound(path.to_owned())),
            }
        }
    }
    impl ContentWriteServices for RacingImportServices {
        fn content_replace(
            &self,
            _space: &str,
            _collection: &str,
            _path: &str,
            bytes: &[u8],
            _expect: Expect,
        ) -> Result<ContentHash, HostError> {
            Ok(ContentHash::of(bytes))
        }
    }
    impl DocumentServices for RacingImportServices {
        fn doc_metas(
            &self,
            _space: &str,
            ids: &[String],
        ) -> Result<BTreeMap<String, DocMeta>, HostError> {
            let doc = self.stored.lock().unwrap();
            assert_eq!(ids, std::slice::from_ref(&doc.write.id));
            Ok(BTreeMap::from([(
                doc.write.id.clone(),
                doc.write.meta(doc.rev),
            )]))
        }

        fn doc_get(&self, _space: &str, id: &str) -> Result<Option<Document>, HostError> {
            let doc = self.stored.lock().unwrap();
            Ok((doc.write.id == id).then(|| doc.clone()))
        }
    }
    impl DocumentWriteServices for RacingImportServices {
        fn doc_put(
            &self,
            _space: &str,
            doc: DocumentWrite,
            expect: Expect,
        ) -> Result<DocMeta, HostError> {
            self.put_attempts.fetch_add(1, Ordering::SeqCst);
            *self.seen_expect.lock().unwrap() = Some(expect.clone());

            let mut stored = self.stored.lock().unwrap();
            let mut injected = self.injected.lock().unwrap();
            if !*injected {
                // Inject an access-only change (identical bytes/hash, rev bumped +1) right between
                // the metadata read and `doc_put` (#3776).
                *injected = true;
                stored.rev += 1;
                stored.write.access = AccessSet::new(self.competing_access.clone()).unwrap();
                stored.write.envelope.access = stored.write.access.tokens().to_vec();
            }
            match expect {
                Expect::Any => {}
                Expect::Absent => {
                    return Err(HostError::Conflict {
                        current: Some(stored.write.content_hash.to_string()),
                    });
                }
                Expect::Hash(h) if stored.write.content_hash != h => {
                    return Err(HostError::Conflict {
                        current: Some(stored.write.content_hash.to_string()),
                    });
                }
                Expect::Hash(_) => {}
                Expect::Rev(r) if stored.rev != r => {
                    return Err(HostError::Conflict {
                        current: Some(stored.rev.to_string()),
                    });
                }
                Expect::Rev(_) => {}
            }
            stored.rev += 1;
            let rev = stored.rev;
            let meta = doc.meta(rev);
            stored.write = doc;
            Ok(meta)
        }
    }
    impl RecordServices for RacingImportServices {}
    impl RecordWriteServices for RacingImportServices {}
    impl IndexServices for RacingImportServices {}
    impl IndexWriteServices for RacingImportServices {}
    impl GraphServices for RacingImportServices {}
    impl GraphWriteServices for RacingImportServices {}
    impl DeriveServices for RacingImportServices {}
    impl MaintenanceServices for RacingImportServices {
        fn checkpoint(&self, _space: &str) -> Result<(), HostError> {
            Ok(())
        }
    }
    impl ReaderServices for RacingImportServices {}
    impl MemoryServices for RacingImportServices {}
    impl MemoryWriteServices for RacingImportServices {}

    /// The store-held collection both services declare.
    fn handbook(max_file_bytes: u64) -> CollectionInfo {
        CollectionInfo {
            id: "handbook".to_owned(),
            kind: "markdown".to_owned(),
            include: vec!["**/*.md".to_owned()],
            exclude: Vec::new(),
            access: vec!["space".to_owned()],
            sensitivity: "internal".to_owned(),
            default_type: "document".to_owned(),
            strict: false,
            max_file_bytes,
            source: "store".to_owned(),
        }
    }

    /// A person at the command line.
    fn operator(command: &str) -> CallContext {
        CallContext {
            command: command.to_owned(),
            trace_id: "trace-store-held".to_owned(),
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "human".to_owned(),
            actor_id: Some("ada".to_owned()),
            interface: "cli".to_owned(),
            person: true,
            ..CallContext::default()
        }
    }

    fn initial_doc(rev: Rev) -> Document {
        let bytes = FILE_V1.as_bytes().to_vec();
        let hash = ContentHash::of(&bytes);
        let access = AccessSet::new(["space"]).unwrap();
        let envelope = Envelope {
            version: 5,
            origin: Origin::DocumentDerived,
            space: "main".to_owned(),
            plugin: Some("sources".to_owned()),
            agent: None,
            principal: None,
            session: None,
            trace_id: None,
            observed_at: "2026-01-01T00:00:00.000Z".to_owned(),
            valid_from: None,
            valid_until: None,
            confidence: None,
            authority: None,
            sources: None,
            generated: None,
            content_hash: Some(hash.to_string()),
            derived_from: None,
            access: access.tokens().to_vec(),
            sensitivity: Some(Sensitivity::Internal),
            redactions: None,
            constraints: None,
            confirmation: None,
            delegation_chain: None,
        };
        Document {
            rev,
            write: DocumentWrite {
                version: 1,
                id: "handbook/a".to_owned(),
                space: "main".to_owned(),
                collection: "handbook".to_owned(),
                path: "a.md".to_owned(),
                content_hash: hash,
                size: bytes.len() as u64,
                lines: 3,
                bytes,
                frontmatter: serde_json::Map::new(),
                doc_type: "document".to_owned(),
                title: "A".to_owned(),
                description: None,
                tags: Vec::new(),
                aliases: Vec::new(),
                owners: Vec::new(),
                status: Status::Stable,
                stale_after: None,
                superseded_by: None,
                verification: Verification {
                    tier: Tier::Unverified,
                    last: None,
                    count: 0,
                },
                access,
                sensitivity: Sensitivity::Internal,
                flags: Vec::new(),
                envelope,
            },
        }
    }

    #[test]
    fn an_import_detects_a_concurrent_access_only_change_without_retrying() {
        let initial_rev = 5;
        let stored = Arc::new(Mutex::new(initial_doc(initial_rev)));
        let put_attempts = Arc::new(AtomicUsize::new(0));
        let seen_expect = Arc::new(Mutex::new(None));
        let services = RacingImportServices {
            stored: Arc::clone(&stored),
            put_attempts: Arc::clone(&put_attempts),
            seen_expect: Arc::clone(&seen_expect),
            competing_access: vec!["group:sec".to_owned()],
            injected: Mutex::new(false),
        };
        let mut cx = Cx::new(operator("sources-import"), services);
        let outcome = umbel_plugin_sources_filesystem::plugin().handle(
            "sources-import",
            json!({ "collection": "handbook", "force": ["a.md"] }),
            &mut cx,
        );
        let val: Value = outcome.as_value().clone();
        assert_eq!(val["success"], true, "{val}");
        assert_eq!(val["data"]["updated"], 0, "{val}");
        assert_eq!(
            val["data"]["skipped"],
            json!({ "SOURCE_CONFLICT": 1 }),
            "{val}"
        );
        assert_eq!(
            put_attempts.load(Ordering::SeqCst),
            1,
            "sources-import must not retry after a lost compare-and-set race"
        );
        assert_eq!(
            *seen_expect.lock().unwrap(),
            Some(Expect::Rev(initial_rev)),
            "sources-import must condition its write on Expect::Rev"
        );
        let final_doc = stored.lock().unwrap();
        assert_eq!(
            final_doc.write.access.tokens(),
            &["group:sec".to_owned()],
            "competing access-only tightening must be preserved"
        );
        assert_eq!(final_doc.write.bytes, FILE_V1.as_bytes());
    }

    /// A store and a folder in memory, for what the real ones cannot show: a document deleted while
    /// an export runs, and a `max_file_bytes` past the 16 MiB a workspace may declare.
    #[derive(Clone)]
    struct ExportServices {
        opens: Arc<AtomicUsize>,
        meta_batches: Arc<AtomicUsize>,
        existence_batches: Arc<AtomicUsize>,
        stale_listing: bool,
        docs: Arc<Mutex<BTreeMap<String, Document>>>,
        files: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
        max_file_bytes: u64,
        /// Documents a page of `doc_list` holds, whatever the plugin asks for.
        page: usize,
        /// Deleted from the store when a later page is listed.
        deleted_between_pages: Vec<&'static str>,
        /// Optional path whose `content_read` returns `HostError::TooLarge`.
        too_large_path: Option<&'static str>,
    }

    impl ExportServices {
        /// The documents `handbook/<name>` at `<name>.md`, each with a sidecar entry that agrees,
        /// and a file for those in `files`.
        fn new(names: &[&str], files: &[&str]) -> Self {
            let mut docs = BTreeMap::new();
            let mut folder = BTreeMap::new();
            let mut recorded = serde_json::Map::new();
            for name in names {
                let mut doc = initial_doc(5);
                doc.write.id = format!("handbook/{name}");
                doc.write.path = format!("{name}.md");
                recorded.insert(
                    doc.write.path.clone(),
                    json!({
                        "id": doc.write.id,
                        "rev": doc.rev,
                        "contentHash": doc.write.content_hash.to_string(),
                    }),
                );
                if files.contains(name) {
                    folder.insert(doc.write.path.clone(), doc.write.bytes.clone());
                }
                docs.insert(doc.write.id.clone(), doc);
            }
            let sidecar = json!({
                "version": 1, "space": "main", "collection": "handbook", "documents": recorded,
            });
            folder.insert(
                ".umbel-export.json".to_owned(),
                sidecar.to_string().into_bytes(),
            );
            Self {
                opens: Arc::default(),
                meta_batches: Arc::default(),
                existence_batches: Arc::default(),
                stale_listing: false,
                docs: Arc::new(Mutex::new(docs)),
                files: Arc::new(Mutex::new(folder)),
                max_file_bytes: 1024 * 1024,
                page: 100,
                deleted_between_pages: Vec::new(),
                too_large_path: None,
            }
        }

        fn export(&self, after: Option<&str>) -> Value {
            let mut input = json!({ "collection": "handbook" });
            if let Some(after) = after {
                input["after"] = json!(after);
            }
            let mut cx = Cx::new(operator("sources-export"), self.clone());
            let outcome =
                umbel_plugin_sources_filesystem::plugin().handle("sources-export", input, &mut cx);
            let value = outcome.as_value();
            assert_eq!(value["success"], true, "{value}");
            value["data"].clone()
        }

        /// Drops `path`'s entry from the sidecar.
        fn forget(&self, path: &str) {
            let mut files = self.files.lock().unwrap();
            let bytes = files.get_mut(".umbel-export.json").unwrap();
            let mut sidecar: Value = serde_json::from_slice(bytes).unwrap();
            let documents = sidecar["documents"].as_object_mut().unwrap();
            assert!(documents.remove(path).is_some());
            *bytes = sidecar.to_string().into_bytes();
        }

        /// The paths the sidecar records.
        fn recorded(&self) -> Vec<String> {
            let files = self.files.lock().unwrap();
            let sidecar: Value = serde_json::from_slice(&files[".umbel-export.json"]).unwrap();
            let documents = sidecar["documents"].as_object().unwrap();
            documents.keys().cloned().collect()
        }
    }

    impl ConfigServices for ExportServices {}
    impl LogServices for ExportServices {}
    impl PackServices for ExportServices {
        fn pack_read(&self, pack: &str, path: &str) -> Result<Vec<u8>, HostError> {
            assert_eq!((pack, path), ("frontmatter", "data/schema.json"));
            Ok(SCHEMA_JSON.to_vec())
        }
    }
    impl EventServices for ExportServices {}
    impl ClockServices for ExportServices {
        fn now_ms(&self) -> Result<i64, HostError> {
            Ok(1_767_225_600_000)
        }
    }
    impl RandomServices for ExportServices {}
    impl ContentServices for ExportServices {
        fn content_collections(&self, _space: &str) -> Result<Vec<CollectionInfo>, HostError> {
            Ok(vec![handbook(self.max_file_bytes)])
        }

        fn content_list(
            &self,
            _space: &str,
            _collection: &str,
            _after: Option<&str>,
            _limit: u32,
        ) -> Result<Page<ContentEntry>, HostError> {
            let files = self.files.lock().unwrap();
            let items = files.iter().map(|(path, bytes)| ContentEntry {
                path: path.clone(),
                size: bytes.len() as u64,
                mtime_ms: 1_767_225_600_000,
            });
            Ok(Page {
                items: items.collect(),
                next: None,
            })
        }

        fn content_read(
            &self,
            _space: &str,
            _collection: &str,
            path: &str,
        ) -> Result<Vec<u8>, HostError> {
            if self.too_large_path == Some(path) {
                return Err(HostError::TooLarge("call byte cap reached".to_owned()));
            }
            let files = self.files.lock().unwrap();
            let file = files.get(path).cloned();
            file.ok_or_else(|| HostError::NotFound(path.to_owned()))
        }
    }
    impl ContentWriteServices for ExportServices {
        fn content_replace(
            &self,
            _space: &str,
            _collection: &str,
            path: &str,
            bytes: &[u8],
            _expect: Expect,
        ) -> Result<ContentHash, HostError> {
            let mut files = self.files.lock().unwrap();
            files.insert(path.to_owned(), bytes.to_vec());
            Ok(ContentHash::of(bytes))
        }
    }
    impl DocumentServices for ExportServices {
        fn doc_get(&self, _space: &str, id: &str) -> Result<Option<Document>, HostError> {
            self.opens.fetch_add(1, Ordering::Relaxed);
            Ok(self.docs.lock().unwrap().get(id).cloned())
        }

        fn doc_metas(
            &self,
            _space: &str,
            ids: &[String],
        ) -> Result<BTreeMap<String, DocMeta>, HostError> {
            self.meta_batches.fetch_add(1, Ordering::Relaxed);
            let docs = self.docs.lock().unwrap();
            Ok(ids
                .iter()
                .filter_map(|id| docs.get(id).map(|d| (id.clone(), d.write.meta(d.rev))))
                .collect())
        }

        fn doc_exists(
            &self,
            _space: &str,
            ids: &[String],
        ) -> Result<std::collections::BTreeSet<String>, HostError> {
            self.existence_batches.fetch_add(1, Ordering::Relaxed);
            let docs = self.docs.lock().unwrap();
            Ok(ids
                .iter()
                .filter(|id| docs.contains_key(*id))
                .cloned()
                .collect())
        }

        fn doc_list(&self, _space: &str, query: &ListQuery) -> Result<Page<DocMeta>, HostError> {
            let mut docs = self.docs.lock().unwrap();
            if query.after.is_some() {
                for id in &self.deleted_between_pages {
                    docs.remove(*id);
                }
            }
            let mut items: Vec<DocMeta> = docs
                .values()
                .filter(|doc| {
                    query
                        .after
                        .as_ref()
                        .is_none_or(|after| doc.write.id > *after)
                })
                .map(|doc| doc.write.meta(doc.rev))
                .collect();
            if self.stale_listing {
                items[0].path = "previous.md".to_owned();
                items[0].content_hash = ContentHash::of(FILE_V2.as_bytes());
                items[0].rev -= 1;
            }
            let more = items.len() > self.page;
            items.truncate(self.page);
            let next = items.last().filter(|_| more).map(|item| item.id.clone());
            Ok(Page { items, next })
        }
    }
    impl DocumentWriteServices for ExportServices {}
    impl RecordServices for ExportServices {}
    impl RecordWriteServices for ExportServices {}
    impl IndexServices for ExportServices {}
    impl IndexWriteServices for ExportServices {}
    impl GraphServices for ExportServices {}
    impl GraphWriteServices for ExportServices {}
    impl DeriveServices for ExportServices {}
    impl MaintenanceServices for ExportServices {
        fn checkpoint(&self, _space: &str) -> Result<(), HostError> {
            Ok(())
        }
    }
    impl ReaderServices for ExportServices {}
    impl MemoryServices for ExportServices {}
    impl MemoryWriteServices for ExportServices {}

    #[test]
    fn unchanged_files_need_no_full_document_reads() {
        let names: Vec<_> = (0..200).map(|i| format!("file{i:03}")).collect();
        let names: Vec<_> = names.iter().map(String::as_str).collect();
        let services = ExportServices {
            max_file_bytes: 16384,
            ..ExportServices::new(&names, &names)
        };
        assert_eq!(services.export(None)["exported"], 200);
        assert_eq!(services.existence_batches.load(Ordering::Relaxed), 1);
        let export = services.opens.swap(0, Ordering::Relaxed);
        let mut cx = Cx::new(operator("sources-import"), services.clone());
        let result = umbel_plugin_sources_filesystem::plugin()
            .handle("sources-import", json!({"collection":"handbook"}), &mut cx)
            .into_value();
        assert_eq!(result["data"]["unchanged"], 200, "{result}");
        assert_eq!((export, services.opens.load(Ordering::Relaxed)), (0, 0));
        assert_eq!(services.meta_batches.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn export_rechecks_the_opened_path_hash_and_revision() {
        let services = ExportServices {
            stale_listing: true,
            ..ExportServices::new(&["a"], &["a"])
        };
        services.forget("a.md");
        let result = services.export(None);
        assert_eq!(result["exported"], 1, "{result}");
        let files = services.files.lock().unwrap();
        assert!(!files.contains_key("previous.md"));
        let sidecar: Value = serde_json::from_slice(&files[".umbel-export.json"]).unwrap();
        let entry = &sidecar["documents"]["a.md"];
        assert_eq!(entry["rev"], 5);
        assert_eq!(
            entry["contentHash"],
            ContentHash::of(FILE_V1.as_bytes()).to_string()
        );
        drop(files);

        services
            .files
            .lock()
            .unwrap()
            .insert("a.md".to_owned(), b"local edit".to_vec());
        let refused = services.export(None);
        assert_eq!(refused["refused"], json!(["a.md"]));
        assert_eq!(services.files.lock().unwrap()["a.md"], b"local edit");
    }

    #[test]
    fn an_export_reports_documents_deleted_between_its_pages() {
        // The first page is a and b: a has no file, so this call writes it, and b's is equal. c
        // and d are deleted before their page is listed; c has a file and d has none.
        let services = ExportServices {
            page: 2,
            deleted_between_pages: vec!["handbook/a", "handbook/b", "handbook/c", "handbook/d"],
            ..ExportServices::new(&["a", "b", "c", "d", "e"], &["b", "c", "e"])
        };
        // No earlier export recorded a: only this call's own entry says where it was.
        services.forget("a.md");
        let data = services.export(None);
        assert_eq!(data["exported"], 3, "{data}");
        assert_eq!(data["remaining"], false, "{data}");
        // a was not in the folder when the call listed it, but the call wrote it.
        assert_eq!(data["gone"], json!(["a.md", "b.md", "c.md"]), "{data}");
        assert_eq!(services.recorded(), ["a.md", "b.md", "c.md", "e.md"]);
    }

    #[test]
    fn an_export_never_stops_before_its_first_file() {
        // The sidecar's 32 MiB and one file's 40 MiB are past the call's 64 MiB already: each call
        // still takes one file, or the export would never move on. The first call stops inside a
        // page with another after it, whose rest the next call must still read.
        let services = ExportServices {
            max_file_bytes: 40 * 1024 * 1024,
            page: 2,
            ..ExportServices::new(&["a", "b", "c"], &["a", "b", "c"])
        };
        let mut after: Option<String> = None;
        for stopped in [json!("handbook/a"), json!("handbook/b"), Value::Null] {
            let data = services.export(after.as_deref());
            assert_eq!(data["exported"], 1, "{data}");
            assert_eq!(data["stoppedAfter"], stopped, "{data}");
            assert_eq!(data["remaining"], !stopped.is_null(), "{data}");
            after = data["stoppedAfter"].as_str().map(str::to_owned);
        }
    }

    #[test]
    fn a_refused_file_counts_as_the_calls_first() {
        // a was edited since its export, so it is refused, and its read still fills the call.
        let services = ExportServices {
            max_file_bytes: 40 * 1024 * 1024,
            ..ExportServices::new(&["a", "b"], &["a", "b"])
        };
        services
            .files
            .lock()
            .unwrap()
            .insert("a.md".to_owned(), b"# Edited\n".to_vec());
        let data = services.export(None);
        assert_eq!(data["exported"], 0, "{data}");
        assert_eq!(data["refused"], json!(["a.md"]), "{data}");
        assert_eq!(data["stoppedAfter"], "handbook/a", "{data}");
    }

    #[test]
    fn an_import_that_stops_before_its_first_file_keeps_after() {
        let services = ExportServices {
            too_large_path: Some("b.md"),
            ..ExportServices::new(&["a", "b"], &["a", "b"])
        };
        let mut cx = Cx::new(operator("sources-import"), services);
        let outcome = umbel_plugin_sources_filesystem::plugin().handle(
            "sources-import",
            json!({ "collection": "handbook", "after": "a.md" }),
            &mut cx,
        );
        let val = outcome.into_value();
        assert_eq!(val["success"], true, "{val}");
        assert_eq!(val["data"]["added"], 0, "{val}");
        assert_eq!(val["data"]["remaining"], true, "{val}");
        assert_eq!(val["data"]["stoppedAfter"], "a.md", "{val}");
    }
}
