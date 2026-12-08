//! The migrator's preview fixture (phase 7 specification section 1.3, D234 F2; #1931): the
//! workspace the released `umbel-first-party 0.1.0-preview.0` wrote, under the host crate's
//! `tests/fixtures/migrate/preview-0.1.0-preview.0/`, read by this binary, the last before the
//! collapse. Its reads must equal that fixture's `reads.json`, the oracle the migrator's tests
//! compare a migrated preview workspace against. The host crate's `migrate_fixtures.rs` holds the
//! other fixtures; this one is here because it enables the compiled `ideas` and `knowledge`
//! plugins, which only this crate links. `UMBEL_UPDATE_MIGRATE_READS=1` writes a missing
//! `reads.json`; it never overwrites one.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};
use umbel_store::{DocumentStore, ReaderFilter};
use umbel_store_embedded::{SqliteStore, StoreOptions};

use crate::support::binary::run_in;

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/migrate/preview-0.1.0-preview.0")
}

fn copy_into(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_into(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).unwrap();
        }
    }
}

/// `value` with `dir` written as `<workspace>` in every string.
fn without_dir(value: Value, dir: &Path) -> Value {
    let prefix = dir.to_string_lossy();
    match value {
        Value::String(text) => Value::String(text.replace(&*prefix, "<workspace>")),
        Value::Array(items) => items.into_iter().map(|v| without_dir(v, dir)).collect(),
        Value::Object(map) => map
            .into_iter()
            .map(|(k, v)| (k, without_dir(v, dir)))
            .collect(),
        other => other,
    }
}

/// The `data` of `umbel-first-party call <args>` on `ws`, or its error code.
fn call(ws: &Path, args: &[&str]) -> Value {
    let mut full = vec!["call"];
    full.extend_from_slice(args);
    let (_, stdout) = run_in(ws, &full);
    let json: Value = serde_json::from_slice(&stdout).unwrap();
    let value = if json["success"] == true {
        json["data"].clone()
    } else {
        json!({ "error": json["error"]["code"] })
    };
    without_dir(value, ws)
}

/// Every record of `ns`/`kind` in `main`, each as its body and its envelope's version.
fn records(ws: &Path, ns: &str, kind: &str) -> Value {
    let _blocking = umbel_store::blocking::enter();
    let store = SqliteStore::open(
        &ws.join("state/spaces/main"),
        "main",
        StoreOptions::default(),
    )
    .unwrap();
    let page = store
        .list_records(ns, kind, None, 100, &ReaderFilter::derivation())
        .unwrap();
    Value::Array(
        page.items
            .into_iter()
            .map(
                |record| json!({ "body": record.body, "envelopeVersion": record.envelope.version }),
            )
            .collect(),
    )
}

#[test]
fn the_preview_workspace_reads_as_it_did() {
    let temp = tempfile::tempdir().unwrap();
    // Named `workspace`, as the fixture is: a workspace's default name is its directory's.
    let ws = temp.path().join("workspace");
    copy_into(&fixture().join("workspace"), &ws);

    let mut shown = call(&ws, &["workspace-show"]);
    // What describes this binary rather than the workspace, which the collapse and any release
    // change by design: the host's name and version, the versions it reads, each plugin's
    // version.
    let map = shown.as_object_mut().unwrap();
    map.remove("host");
    map.remove("versions");
    if let Some(plugins) = map.get_mut("plugins").and_then(Value::as_array_mut) {
        for plugin in plugins {
            if let Some(plugin) = plugin.as_object_mut() {
                plugin.remove("version");
            }
        }
    }

    let mut reads = Map::new();
    reads.insert("workspace-show".into(), shown);
    reads.insert("space-list".into(), call(&ws, &["space-list"]));
    reads.insert(
        "event-list".into(),
        call(&ws, &["event-list", "after=v0:main:0"]),
    );
    // Without `after`, the default consumer resumes after its acknowledged cursor.
    reads.insert("event-list-acknowledged".into(), call(&ws, &["event-list"]));
    reads.insert("ideas-find".into(), call(&ws, &["ideas-find"]));
    reads.insert(
        "knowledge-proposal-list".into(),
        call(&ws, &["knowledge-proposal-list"]),
    );
    reads.insert(
        "knowledge-open".into(),
        call(&ws, &["knowledge-open", "doc=handbook/hello"]),
    );
    reads.insert("ideas".into(), records(&ws, "ideas", "idea"));
    reads.insert("wordings".into(), records(&ws, "ideas", "wording"));
    reads.insert("proposals".into(), records(&ws, "knowledge", "proposal"));
    let reads = Value::Object(reads);

    let path = fixture().join("reads.json");
    if !path.exists() && std::env::var_os("UMBEL_UPDATE_MIGRATE_READS").is_some() {
        fs::write(
            &path,
            format!("{}\n", serde_json::to_string_pretty(&reads).unwrap()),
        )
        .unwrap();
        return;
    }
    let held: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    assert!(
        held == reads,
        "{}: this binary's reads differ from reads.json; a fixture's reads are frozen\n{}",
        path.display(),
        serde_json::to_string_pretty(&reads).unwrap()
    );
}
