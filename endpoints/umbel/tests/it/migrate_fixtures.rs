//! The migrator's fixtures (phase 7 specification section 1.3; D213 (2), D234 F2; #1931): one
//! frozen workspace or file per old version of each shape the collapse retires, and the
//! workspace a released preview wrote, under `tests/fixtures/migrate/`. Each test here holds them
//! to what this host, the last one before the collapse, reads of them:
//!
//! - every version `SCHEMA_SURFACES` lists for a collapsing shape has a fixture in `index.json`,
//!   so a version added before the collapse cannot be left without one;
//! - each fixture's reads through this host equal its `reads.json`, the oracle the migrator's
//!   tests compare a migrated workspace against.
//!
//! `generate_fixtures` (ignored) wrote every fixture but the preview's, which
//! `make-preview.sh` writes with the released binary; the preview's reads need the compiled
//! `ideas` and `knowledge` plugins the host may not depend on, so `umbel-first-party`'s
//! `migrate_preview.rs` holds them. Neither runs again: a fixture is the bytes
//! an old host left, and regenerating it with a newer host would test nothing.
//! `UMBEL_UPDATE_MIGRATE_READS=1` writes a missing `reads.json`; it never overwrites one.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::support::{self, cli};
use serde_json::{Map, Value, json};
use umbel::SCHEMA_SURFACES;
use umbel::plugins::Manifest;
use umbel::positions::{Kind, Positions};
use umbel::workspace::Workspace;
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, ReadFlags};
use umbel_store::{
    Assurance, ContentHash, DocumentStore, Envelope, Expect, MemoryStore, ReaderFilter,
    canonical_json,
};
use umbel_store_embedded::{SqliteMemoryStore, SqliteStore, StoreOptions};

/// The fixtures' directory.
fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/migrate")
}

/// The shapes the collapse retires (phase 7 specification section 1.1): every shape with more
/// than one version a deployment reads. [`every_collapsing_version_has_a_fixture`] holds the
/// list to exactly the shapes `SCHEMA_SURFACES` lists with more than one version.
const COLLAPSING: &[&str] = &[
    "workspace-config",
    "plugin-manifest",
    "principal",
    "provenance-envelope",
    "event",
    "cursor",
    "locator",
    "proposal",
    "memory-record",
];

/// The schema example each configuration fixture is, version 1 first: the one holding the most
/// of that version's keys that an offline embedded workspace opens.
const CONFIG_EXAMPLES: [&str; 9] = [
    "workspace-config.v1.full",
    "workspace-config.v2.full",
    "workspace-config.v3.full",
    "workspace-config.v4.full",
    "workspace-config.v5.full",
    "workspace-config.v6.records",
    "workspace-config.v7.local",
    "workspace-config.v8.quota",
    "workspace-config.v9.backends",
];

/// The space every generated fixture uses.
const SPACE: &str = "main";
/// The proposals' namespace and kind: the knowledge instance's.
const PROPOSALS: (&str, &str) = ("knowledge", "proposal");
/// The person the CLI acts for in the generated workspaces.
const LOCAL: &str = "principal:human:local";
/// Their position identity: what a sealed position is bound to (`access::position_identity`).
const LOCAL_IDENTITY: &str = "human:local\u{0}";

fn read_json(path: &Path) -> Value {
    let text = fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn write_json(path: &Path, value: &Value) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        path,
        format!("{}\n", serde_json::to_string_pretty(value).unwrap()),
    )
    .unwrap();
}

fn example(name: &str) -> Value {
    read_json(
        &Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("schemas/examples")
            .join(format!("{name}.json")),
    )
}

/// A schema example as TOML (`umbel.toml`, `umbel-plugin.toml`).
fn toml_of(value: &Value) -> String {
    toml::to_string(value).expect("an example TOML can hold")
}

/// A copy of a fixture workspace, so a read never touches the fixture. It is named `workspace`
/// in a temporary directory: a workspace without a `name` is named after its directory.
struct Copied {
    _temp: tempfile::TempDir,
    root: PathBuf,
}

impl Copied {
    fn path(&self) -> &Path {
        &self.root
    }
}

fn copy_tree(from: &Path) -> Copied {
    let temp = support::tempdir();
    let root = temp.path().join("workspace");
    copy_into(from, &root);
    Copied { _temp: temp, root }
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

// ── Coverage ────────────────────────────────────────────────────────────────────────────────────

#[test]
fn every_collapsing_version_has_a_fixture() {
    let index = read_json(&root().join("index.json"));
    let shapes = index["shapes"].as_object().expect("index.json's shapes");
    for stem in COLLAPSING {
        let versions = SCHEMA_SURFACES
            .iter()
            .find(|(name, _)| name == stem)
            .unwrap_or_else(|| panic!("{stem} is not in SCHEMA_SURFACES"))
            .1;
        assert!(
            versions.len() > 1,
            "{stem} has one version left; take it out of COLLAPSING"
        );
        let held = shapes
            .get(*stem)
            .unwrap_or_else(|| panic!("index.json names no fixture for {stem}"));
        for version in versions.iter() {
            let entry = &held[version.to_string()];
            assert!(
                entry["fixture"].is_string(),
                "index.json names no fixture for {stem} version {version}"
            );
            let path = root().join(entry["fixture"].as_str().unwrap());
            assert!(
                path.exists(),
                "{stem} {version}: {} is missing",
                path.display()
            );
        }
    }
    // Exactly those: a shape that gains a second version collapses too, and needs fixtures.
    let mut multiple: Vec<&str> = SCHEMA_SURFACES
        .iter()
        .filter(|(_, versions)| versions.len() > 1)
        .map(|(stem, _)| *stem)
        .collect();
    let mut listed = COLLAPSING.to_vec();
    multiple.sort_unstable();
    listed.sort_unstable();
    assert_eq!(
        multiple, listed,
        "COLLAPSING must name every shape SCHEMA_SURFACES lists with more than one version"
    );
    for preview in index["previews"].as_array().expect("index.json's previews") {
        let path = root().join(preview["fixture"].as_str().unwrap());
        assert!(
            path.join("umbel.toml").exists(),
            "{} is missing",
            path.display()
        );
    }
    // And nothing more: a shape the index names that the host no longer reads side by side is
    // stale.
    for stem in shapes.keys() {
        assert!(
            COLLAPSING.contains(&stem.as_str()),
            "index.json names {stem}, which does not collapse"
        );
    }
}

// ── Reads ───────────────────────────────────────────────────────────────────────────────────────

/// Compare `reads` with the fixture's `reads.json`, or write it when absent and
/// `UMBEL_UPDATE_MIGRATE_READS=1`.
#[track_caller]
fn hold(fixture: &Path, reads: &Value) {
    let path = fixture.join("reads.json");
    if !path.exists() && std::env::var_os("UMBEL_UPDATE_MIGRATE_READS").is_some() {
        write_json(&path, reads);
        return;
    }
    let held = read_json(&path);
    assert!(
        held == *reads,
        "{}: this host's reads differ from reads.json; a fixture's reads are frozen\n{}",
        fixture.display(),
        serde_json::to_string_pretty(reads).unwrap()
    );
}

/// `value` with `dir` written as `<workspace>` in every string (on the string, not on JSON text,
/// so a Windows path's escaped backslashes do not hide it).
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

/// The `data` of a CLI call in `dir`, or its error code, with `dir` written as `<workspace>`.
async fn call(dir: &Path, args: &[&str]) -> Value {
    let mut full = vec!["call"];
    full.extend_from_slice(args);
    let json = cli(dir, &full).await.json();
    let value = if json["success"] == true {
        json["data"].clone()
    } else {
        json!({ "error": json["error"]["code"] })
    };
    without_dir(value, dir)
}

/// The `data` of `command` run by the library caller `human:<id>`, or its error code.
async fn call_as(dir: &Path, id: &str, command: &str, input: Value) -> Value {
    let host = support::host(dir);
    let actor = afd::Actor::new(afd::ActorKind::Human).with_id(id);
    let result = support::call(&host, actor, command, input).await;
    let value = if result.success {
        result.data.unwrap()
    } else {
        json!({ "error": result.error.unwrap().code })
    };
    without_dir(value, dir)
}

/// `workspace-show` without what describes the host rather than the workspace: its name and
/// version, and the versions it reads, which the collapse changes by design.
async fn workspace_show(dir: &Path) -> Value {
    let mut shown = call(dir, &["workspace-show"]).await;
    if let Some(map) = shown.as_object_mut() {
        map.remove("host");
        map.remove("versions");
        // Whether a backend is certified depends on the build (`store-postgres`) and the
        // server, not the workspace.
        if let Some(backends) = map.get_mut("backends").and_then(Value::as_array_mut) {
            for backend in backends {
                if let Some(backend) = backend.as_object_mut() {
                    backend.remove("certification");
                }
            }
        }
    }
    shown
}

fn store(space_dir: &Path) -> SqliteStore {
    let _blocking = umbel_store::blocking::enter();
    SqliteStore::open(space_dir, SPACE, StoreOptions::default()).unwrap()
}

fn memory(space_dir: &Path) -> std::sync::Arc<SqliteMemoryStore> {
    let _blocking = umbel_store::blocking::enter();
    std::sync::Arc::new(SqliteMemoryStore::open(space_dir, SPACE, StoreOptions::default()).unwrap())
}

/// Every record of `ns`/`kind` in the space, each as its body and its envelope's version.
fn records(space_dir: &Path, ns: &str, kind: &str) -> Value {
    let _blocking = umbel_store::blocking::enter();
    let page = store(space_dir)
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

#[tokio::test]
async fn each_configuration_version_reads_as_it_did() {
    for version in 1..=9 {
        let fixture = root().join(format!("config/v{version}"));
        let dir = copy_tree(&fixture.join("workspace"));
        // Versions 2 to 6 enable plugins this test host does not link (`compiled:hello`,
        // `compiled:memory`) or cannot reach (a remote server, a plugin directory), and a host
        // refuses to open a workspace with a plugin it cannot find. The copy it reads leaves out
        // the `[plugins]` tables; the fixture keeps them, for the migrator's own parse of each
        // version. The reads name the instances left out.
        let path = dir.path().join("umbel.toml");
        let mut config: toml::Table = fs::read_to_string(&path).unwrap().parse().unwrap();
        let removed: Vec<String> = match config.remove("plugins") {
            Some(toml::Value::Table(plugins)) => plugins
                .keys()
                .filter(|key| key.as_str() != "enabled")
                .cloned()
                .collect(),
            _ => Vec::new(),
        };
        fs::write(&path, toml::to_string(&config).unwrap()).unwrap();
        let reads = json!({
            "pluginsLeftOut": removed,
            "workspace-show": workspace_show(dir.path()).await,
            "space-list": call(dir.path(), &["space-list"]).await,
        });
        hold(&fixture, &reads);
    }
}

#[test]
fn each_manifest_version_parses_as_it_did() {
    for version in 1..=8 {
        let fixture = root().join(format!("manifest/v{version}"));
        let text = fs::read_to_string(fixture.join("umbel-plugin.toml")).unwrap();
        let manifest = Manifest::parse(&text, "umbel-plugin.toml")
            .unwrap_or_else(|e| panic!("manifest version {version}: {e}"));
        assert_eq!(manifest.manifest_version, version);
        let reads = json!({
            "manifestVersion": manifest.manifest_version,
            "id": manifest.plugin.id,
            "commands": manifest.commands.iter().map(|c| c.name.clone()).collect::<Vec<_>>(),
        });
        hold(&fixture, &reads);
    }
}

/// The reads of a workspace holding events, proposals, memory and a cursor file in space `main`.
async fn space_reads(dir: &Path, extra: Map<String, Value>) -> Value {
    let mut reads = Map::new();
    reads.insert(
        "event-list".into(),
        call(dir, &["event-list", "after=v0:main:0"]).await,
    );
    // Without `after`, the default consumer resumes after its acknowledged cursor.
    reads.insert(
        "event-list-acknowledged".into(),
        call(dir, &["event-list"]).await,
    );
    reads.extend(extra);
    Value::Object(reads)
}

fn memory_reads(space_dir: &Path, ids: &[String]) -> Value {
    let _blocking = umbel_store::blocking::enter();
    let memory = memory(space_dir);
    let reader = ReaderFilter::tokens([LOCAL, "space"]).unwrap();
    let flags = ReadFlags {
        include_flagged: true,
        include_expired: true,
        now: samples::MEMORY_AT + 10,
    };
    Value::Array(
        ids.iter()
            .map(|id| {
                memory
                    .get(id, AsOf::at(samples::MEMORY_AT + 10), flags, &reader)
                    .unwrap()
                    .map_or(Value::Null, |record| record.to_json())
            })
            .collect(),
    )
}

#[tokio::test]
async fn the_shapes_workspace_reads_as_it_did() {
    let fixture = root().join("shapes");
    let dir = copy_tree(&fixture.join("workspace"));
    let space_dir = dir.path().join("state/spaces").join(SPACE);
    let mut extra = Map::new();
    extra.insert(
        "proposals".into(),
        records(&space_dir, PROPOSALS.0, PROPOSALS.1),
    );
    extra.insert(
        "memory".into(),
        memory_reads(&space_dir, &[memory_id(1), memory_id(2), memory_id(3)]),
    );
    // D233's other half: bob, the writer, still reads his version 3 event at `["space"]`;
    // nobody reads the one with no principal.
    extra.insert(
        "event-list-bob".into(),
        call_as(
            dir.path(),
            "bob",
            "event-list",
            json!({ "after": "v0:main:0" }),
        )
        .await,
    );
    extra.insert("cursors".into(), cursor_reads(dir.path()));
    let reads = space_reads(dir.path(), extra).await;
    hold(&fixture, &reads);
}

/// The cursor strings a client holds, and the position this host reads each as: version 0 by
/// its text, version 1 opened under the workspace's cursor key for `human:local`.
fn cursor_reads(dir: &Path) -> Value {
    let cursors = read_json(&root().join("shapes/cursors.json"));
    let v0 = cursors["0"].as_str().unwrap();
    let v1 = cursors["1"].as_str().unwrap();
    let key = Workspace::open(dir).unwrap().cursor_key().unwrap();
    json!({
        "0": { "cursor": v0, "seq": v0.rsplit(':').next().unwrap().parse::<u64>().unwrap() },
        "1": {
            "cursor": v1,
            "seq": Positions::new(&key).open(Kind::Cursor, SPACE, LOCAL_IDENTITY, v1),
        },
    })
}

#[test]
fn each_wire_shape_is_its_schema_version() {
    // Principals and locators are never stored, so nothing migrates them: the fixture is what a
    // client may still send or hold, valid against its own version's schema.
    for (stem, versions) in [("principal", 0..=1u32), ("locator", 1..=2u32)] {
        for version in versions {
            let name = format!("{stem}.v{version}");
            let value = read_json(&root().join(format!("wire/{name}.json")));
            if let Err(error) = support::schema_validator(&name).validate(&value) {
                panic!("wire/{name}.json: {error}");
            }
        }
    }
}

// ── Generation, once ────────────────────────────────────────────────────────────────────────────

fn memory_id(n: u64) -> String {
    samples::memory_id(n)
}

/// A journal line of `seq` by `actor`, stamped with `metadata`.
fn journal_line(seq: u64, actor: Value, metadata: Value) -> String {
    json!({
        "seq": seq,
        "timestamp": format!("2026-11-02T10:15:0{seq}.000Z"),
        "command": "note-remember",
        "input": {},
        "actor": actor,
        "contextDigest": { "hash": "sha256:00", "interface": "agent" },
        "result": { "success": true, "data": {}, "metadata": metadata },
        "durationMs": 1
    })
    .to_string()
}

/// The journal of the shapes workspace: an event of each version 0 to 4, with the envelope
/// version each implies (0 to 3, and 4 for a declared confirmation), and D233's cases: plugin
/// events of version 3 whose access is exactly `["space"]`, which this host reads as the
/// writer's alone, and as nobody's when there is no writer.
fn shapes_journal() -> String {
    let human = |id: &str| json!({ "kind": "human", "id": id });
    let stamp = |version: u32, plugin: Option<&str>, access: Value| {
        let mut m = json!({
            "dev.umbel/mutation": true,
            "dev.umbel/space": SPACE,
            "dev.umbel/event-version": version,
            "dev.umbel/provenance": {
                "origin": "user-stated",
                "access": access,
                "sensitivity": "internal",
            },
        });
        if let Some(plugin) = plugin {
            m["dev.umbel/plugin"] = json!({ "id": plugin, "kind": "compiled" });
        }
        m
    };
    let lines = [
        // Version 0: no stamp; no access, read by every reader of the space.
        journal_line(
            1,
            human("local"),
            json!({ "dev.umbel/mutation": true, "dev.umbel/space": SPACE }),
        ),
        journal_line(2, human("local"), stamp(1, None, json!(["space"]))),
        journal_line(3, human("local"), stamp(2, Some("notes"), json!(["space"]))),
        journal_line(4, human("local"), stamp(3, Some("notes"), json!([LOCAL]))),
        // D233: bob's plugin event of version 3 at the default access; local does not read it.
        journal_line(5, human("bob"), stamp(3, Some("notes"), json!(["space"]))),
        journal_line(6, human("bob"), stamp(4, Some("notes"), json!(["space"]))),
        // A plugin event of version 3 at `["space"]` with no principal: read by no caller.
        journal_line(7, Value::Null, stamp(3, Some("notes"), json!(["space"]))),
        // Envelope version 4: a version 4 event recording a declared confirmation (D237).
        journal_line(8, human("local"), {
            let mut m = stamp(4, Some("memory"), json!([LOCAL]));
            m["dev.umbel/authority"] = json!({ "confirmation": {
                "by": "human:local",
                "at": "2026-11-02T10:15:08.000Z",
                "priorAuthority": "agent",
                "assurance": example("provenance-envelope.v4.declared")["confirmation"]["assurance"],
            }});
            m
        }),
    ];
    lines.iter().map(|line| format!("{line}\n")).collect()
}

/// Proposal records of versions 1 to 4, from the schema examples, each with its own id.
fn seed_proposals(space_dir: &Path) {
    let _blocking = umbel_store::blocking::enter();
    let store = store(space_dir);
    for (version, name) in [
        (1, "proposal.v1"),
        (2, "proposal.v2"),
        (3, "proposal.v3"),
        (4, "proposal.v4.declared"),
    ] {
        let mut body = example(name);
        assert_eq!(body["version"], version, "{name}");
        let id = format!("p-{version:020x}");
        body["id"] = json!(id);
        let mut envelope = Envelope::from_value(body["provenance"].clone()).unwrap();
        envelope.content_hash = Some(ContentHash::of(canonical_json(&body).as_bytes()).to_string());
        store
            .put_record(
                PROPOSALS.0,
                PROPOSALS.1,
                &id,
                body,
                envelope,
                Expect::Absent,
            )
            .unwrap();
    }
}

/// Memory records: version 1 (envelope version 2), version 2 (envelope version 3), and a
/// version 2 confirmed with a declared login (envelope version 4, D237). This store writes envelope
/// version 3 only, so record 1 is written in it and its stored envelope, which no seal or MAC
/// covers, rewritten as version 2 had it: `version` 2 and no `delegationChain`.
fn seed_memory(space_dir: &Path) {
    let _blocking = umbel_store::blocking::enter();
    let memory = memory(space_dir);
    let entry = |n: u64| {
        let mut e = samples::memory_entry(
            n,
            "human:local",
            &[LOCAL],
            &format!("note {n}"),
            &format!("remembered words number {n}"),
        );
        samples::agree(&mut e);
        e
    };
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![entry(1), entry(2), entry(3)],
        ))
        .unwrap();
    let reader = ReaderFilter::tokens([LOCAL]).unwrap();
    let flags = ReadFlags {
        include_flagged: true,
        include_expired: true,
        now: samples::MEMORY_AT + 1,
    };
    let third = memory
        .get(
            &memory_id(3),
            AsOf::at(samples::MEMORY_AT + 1),
            flags,
            &reader,
        )
        .unwrap()
        .unwrap();
    memory
        .confirm(
            umbel_store::memory::Confirm {
                id: memory_id(3),
                at: samples::MEMORY_AT + 2,
                by: "human:local".into(),
                equivalents: Vec::new(),
                content_hash: third.content_hash.to_string(),
                trace_id: None,
                assurance: Some(Assurance {
                    level: "declared".into(),
                    method: "person-page".into(),
                    namespace: Some("work".into()),
                    auth_time: Some("2026-12-02T09:03:41Z".into()),
                    acr: Some("c1".into()),
                    evidence: Some(umbel_store::Evidence {
                        rule: "entra-passkey".into(),
                        acr_claim: "acrs".into(),
                        amr: vec!["fido".into(), "mfa".into()],
                    }),
                }),
            },
            &reader,
        )
        .unwrap();
    drop(memory);
    let db = rusqlite::Connection::open(space_dir.join("store/memory.sqlite3")).unwrap();
    let text: String = db
        .query_row(
            "SELECT envelope FROM versions WHERE id = ?1",
            [memory_id(1)],
            |row| row.get(0),
        )
        .unwrap();
    let mut envelope: Value = serde_json::from_str(&text).unwrap();
    envelope["version"] = json!(2);
    envelope.as_object_mut().unwrap().remove("delegationChain");
    let changed = db
        .execute(
            "UPDATE versions SET envelope = ?1 WHERE id = ?2",
            rusqlite::params![envelope.to_string(), memory_id(1)],
        )
        .unwrap();
    assert_eq!(changed, 1);
    db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .unwrap();
}

/// Fold a database's write-ahead log into it, so the fixture is the one file.
fn checkpoint(path: &Path) {
    let db = rusqlite::Connection::open(path).unwrap();
    db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .unwrap();
}

/// Remove what a running host keeps and a fixture does not: locks, SQLite's shared-memory index
/// and an empty write-ahead log (`make-preview.sh` removes the same).
fn remove_runtime_files(dir: &Path) {
    for entry in fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        if entry.file_type().unwrap().is_dir() {
            remove_runtime_files(&path);
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let empty = entry.metadata().unwrap().len() == 0;
        if name == "lock"
            || name.ends_with(".lock")
            || name.ends_with("-shm")
            || (name.ends_with("-wal") && empty)
        {
            fs::remove_file(&path).unwrap();
        }
    }
}

/// Write every fixture but the preview's into an empty `tests/fixtures/migrate/`. Run once, by
/// hand: `cargo test -p umbel --test it migrate_fixtures::generate_fixtures -- --ignored`.
#[tokio::test]
#[ignore = "writes the frozen fixtures; run once, by hand"]
async fn generate_fixtures() {
    let root = root();
    let mut shapes: BTreeMap<&str, BTreeMap<String, Value>> = BTreeMap::new();
    let mut note = |stem: &'static str, version: u32, fixture: &str, made: &str| {
        shapes.entry(stem).or_default().insert(
            version.to_string(),
            json!({ "fixture": fixture, "made": made }),
        );
    };

    // Configuration: each version's schema example as `umbel.toml`.
    for version in 1..=9u32 {
        let dir = root.join(format!("config/v{version}/workspace"));
        assert!(
            !dir.exists(),
            "{} exists; fixtures are frozen",
            dir.display()
        );
        fs::create_dir_all(&dir).unwrap();
        let name = CONFIG_EXAMPLES[version as usize - 1];
        let config = example(name);
        fs::write(dir.join("umbel.toml"), toml_of(&config)).unwrap();
        note(
            "workspace-config",
            version,
            &format!("config/v{version}/workspace/umbel.toml"),
            &format!("schemas/examples/{name}.json as TOML"),
        );
    }

    // Manifests: each version's schema example as `umbel-plugin.toml`.
    for version in 1..=8u32 {
        let dir = root.join(format!("manifest/v{version}"));
        assert!(
            !dir.exists(),
            "{} exists; fixtures are frozen",
            dir.display()
        );
        fs::create_dir_all(&dir).unwrap();
        let manifest = example(&format!("plugin-manifest.v{version}"));
        fs::write(dir.join("umbel-plugin.toml"), toml_of(&manifest)).unwrap();
        note(
            "plugin-manifest",
            version,
            &format!("manifest/v{version}/umbel-plugin.toml"),
            &format!("schemas/examples/plugin-manifest.v{version}.json as TOML"),
        );
    }

    // The shapes workspace: events, envelopes, proposals, memory and a cursor file.
    let ws = root.join("shapes/workspace");
    assert!(!ws.exists(), "{} exists; fixtures are frozen", ws.display());
    fs::create_dir_all(ws.join("state")).unwrap();
    fs::write(
        ws.join("umbel.toml"),
        "config_version = 9\n\n[principal]\nlocal_id = \"local\"\non_behalf_of = \"local\"\n\n[spaces.main]\n",
    )
    .unwrap();
    fs::write(ws.join("state/journal.jsonl"), shapes_journal()).unwrap();
    fs::write(ws.join("state/projection.pending"), "").unwrap();
    // The first open projects the journal, each line in the version its stamp names; the ack
    // writes the default consumer's cursor file.
    let ack = cli(&ws, &["call", "event-ack", "cursor=v0:main:2"]).await;
    assert_eq!(ack.json()["success"], true, "{}", ack.stdout);
    let space_dir = ws.join("state/spaces").join(SPACE);
    seed_proposals(&space_dir);
    seed_memory(&space_dir);
    checkpoint(&space_dir.join("store/store.sqlite3"));
    remove_runtime_files(&ws);
    for version in 0..=4u32 {
        note(
            "event",
            version,
            "shapes/workspace/state/spaces/main/events.jsonl",
            "journal lines stamped with each event version, projected by this host",
        );
    }
    for version in 0..=4u32 {
        note(
            "provenance-envelope",
            version,
            "shapes/workspace/state/spaces/main/events.jsonl",
            "the envelope of each event version as this host projects it, 4 for a declared confirmation; 1 to 3 also in store.sqlite3, 2 to 4 in memory.sqlite3",
        );
    }
    for version in 1..=4u32 {
        note(
            "proposal",
            version,
            "shapes/workspace/state/spaces/main/store/store.sqlite3",
            &format!(
                "schemas/examples/proposal.v{version}{}.json, stored through the store",
                if version == 4 { ".declared" } else { "" }
            ),
        );
    }
    for version in 1..=2u32 {
        note(
            "memory-record",
            version,
            "shapes/workspace/state/spaces/main/store/memory.sqlite3",
            "written through the store; record 1's stored envelope then rewritten to version 2 by hand",
        );
    }

    // Cursor strings, which clients hold: never migrated, refused after the collapse. Version 1
    // is sealed for `human:local` under the shapes workspace's cursor key, as a sealed caller is
    // handed it.
    let key = Workspace::open(&ws).unwrap().cursor_key().unwrap();
    let cursors = json!({
        "0": "v0:main:2",
        "1": Positions::new(&key).seal(Kind::Cursor, SPACE, LOCAL_IDENTITY, 2),
    });
    write_json(&root.join("shapes/cursors.json"), &cursors);
    for version in 0..=1u32 {
        note(
            "cursor",
            version,
            "shapes/cursors.json",
            "a string of each version for `human:local` after event 2, sealed under the shapes workspace's key for version 1",
        );
    }

    // Wire-only shapes: no workspace holds them, so the fixture is the schema example a client
    // may still send or receive.
    for (stem, versions) in [("principal", 0..=1u32), ("locator", 1..=2u32)] {
        for version in versions {
            let name = format!("{stem}.v{version}");
            let path = format!("wire/{name}.json");
            write_json(&root.join(&path), &example(&name));
            note(
                stem,
                version,
                &path,
                &format!("schemas/examples/{name}.json; on the wire only, never stored"),
            );
        }
    }

    // Opening the workspace for its cursor key may leave a lock behind.
    remove_runtime_files(&ws);

    // The previews: each written by make-preview.sh with its released binary (D234 F2).
    let previews = json!([{
        "release": "umbel-v0.1.0-preview.0",
        "fixture": "preview-0.1.0-preview.0/workspace",
        "made": "make-preview.sh with the released umbel-first-party 0.1.0-preview.0 (x86_64 Linux)",
    }]);

    write_json(
        &root.join("index.json"),
        &json!({ "shapes": shapes, "previews": previews }),
    );
}
