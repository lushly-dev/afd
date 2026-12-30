//! The migrator's fixtures (phase 7 specification section 1.3; D213 (2), D234 F2; #1931): one
//! frozen workspace or file per old version of each shape the collapse retires, and the
//! workspace a released preview wrote, under `tests/fixtures/migrate/`. Each test here holds them
//! to what this host, the last one before the collapse, reads of them:
//!
//! - every shape `SCHEMA_SURFACES` lists has one version: step 1's collapse is complete (D259),
//!   and a shape that gains a second version fails here. Each collapsed shape's version is the
//!   number after its highest retired one, and `index.json` names a fixture of each retired
//!   version;
//! - each fixture's reads equal its `reads.json`, the oracle, after `workspace-migrate` or
//!   `plugin-manifest-upgrade` (the phase 7 specification, sections 1.4 and 1.7; the fixtures'
//!   README says what a migrated read may differ in), and a cursor a client held from before the
//!   collapse is refused (section 1.6).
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
use umbel::plugins::Manifest;
use umbel::positions::{Kind, Positions};
use umbel::workspace::Workspace;
use umbel::{
    CONFIG_VERSION, CURSOR_FILE_VERSION, CURSOR_VERSION, EVENT_VERSION, LOCATOR_VERSION,
    MANIFEST_VERSION, MEMORY_VERSION, PRINCIPAL_VERSION, PROPOSAL_VERSION, PROVENANCE_VERSION,
    RETIRED_CONFIG_VERSIONS, RETIRED_CURSOR_FILE_VERSIONS, RETIRED_CURSOR_VERSIONS,
    RETIRED_ENVELOPE_VERSIONS, RETIRED_EVENT_VERSIONS, RETIRED_LOCATOR_VERSIONS,
    RETIRED_MANIFEST_VERSIONS, RETIRED_MEMORY_VERSIONS, RETIRED_PRINCIPAL_VERSIONS,
    RETIRED_PROPOSAL_VERSIONS, SCHEMA_SURFACES,
};
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, ReadFlags};
use umbel_store::{
    Assurance, ContentHash, DocumentStore, Envelope, Expect, MemoryStore, ReaderFilter,
    canonical_json,
};
use umbel_store_embedded::{SqliteMemoryStore, SqliteStore, StoreOptions};

/// The fixtures' directory.
pub(crate) fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/migrate")
}

/// The shapes the collapse retired (phase 7 step 1, its three pull requests; D259): each read in
/// one version, the number after its highest retired one, whose fixtures stay as the migrator's
/// inputs (principals and locators, on the wire only, as schema examples).
const COLLAPSED: &[(&str, &[u32], u32)] = &[
    ("workspace-config", RETIRED_CONFIG_VERSIONS, CONFIG_VERSION),
    (
        "plugin-manifest",
        RETIRED_MANIFEST_VERSIONS,
        MANIFEST_VERSION,
    ),
    (
        "provenance-envelope",
        RETIRED_ENVELOPE_VERSIONS,
        PROVENANCE_VERSION,
    ),
    ("event", RETIRED_EVENT_VERSIONS, EVENT_VERSION),
    ("proposal", RETIRED_PROPOSAL_VERSIONS, PROPOSAL_VERSION),
    ("memory-record", RETIRED_MEMORY_VERSIONS, MEMORY_VERSION),
    ("principal", RETIRED_PRINCIPAL_VERSIONS, PRINCIPAL_VERSION),
    ("cursor", RETIRED_CURSOR_VERSIONS, CURSOR_VERSION),
    (
        "cursor-file",
        RETIRED_CURSOR_FILE_VERSIONS,
        CURSOR_FILE_VERSION,
    ),
    ("locator", RETIRED_LOCATOR_VERSIONS, LOCATOR_VERSION),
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
pub(crate) struct Copied {
    _temp: tempfile::TempDir,
    root: PathBuf,
}

impl Copied {
    pub(crate) fn path(&self) -> &Path {
        &self.root
    }
}

pub(crate) fn copy_tree(from: &Path) -> Copied {
    let temp = support::tempdir();
    let root = temp.path().join("workspace");
    copy_into(from, &root);
    Copied { _temp: temp, root }
}

pub(crate) fn copy_into(from: &Path, to: &Path) {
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
fn every_shape_has_one_version_and_each_retired_one_a_fixture() {
    let index = read_json(&root().join("index.json"));
    let shapes = index["shapes"].as_object().expect("index.json's shapes");
    // Step 1's collapse is complete: no shape is read in more than one version. A shape that gains
    // a second version collapses too, with fixtures and the migrator (phase 7 specification,
    // section 1.1).
    let multiple: Vec<&str> = SCHEMA_SURFACES
        .iter()
        .filter(|(_, versions)| versions.len() > 1)
        .map(|(stem, _)| *stem)
        .collect();
    assert!(
        multiple.is_empty(),
        "{multiple:?} read more than one version: collapse each to the number after its highest (D259), keeping a fixture of each old version"
    );
    for preview in index["previews"].as_array().expect("index.json's previews") {
        let path = root().join(preview["fixture"].as_str().unwrap());
        assert!(
            path.join("umbel.toml").exists(),
            "{} is missing",
            path.display()
        );
    }
    // A collapsed shape reads one version, the number after its highest retired one (D259), and
    // keeps a fixture of each retired version for the migrator.
    for (stem, retired, current) in COLLAPSED {
        let versions = SCHEMA_SURFACES
            .iter()
            .find(|(name, _)| name == stem)
            .unwrap_or_else(|| panic!("{stem} is not in SCHEMA_SURFACES"))
            .1;
        assert_eq!(versions, &[*current], "{stem} reads one version");
        assert_eq!(
            Some(current - 1),
            retired.iter().copied().max(),
            "{stem}'s version is the number after its highest retired one (D259)"
        );
        let held = shapes
            .get(*stem)
            .unwrap_or_else(|| panic!("index.json names no fixture for {stem}"));
        for version in retired.iter() {
            let path = root().join(
                held[version.to_string()]["fixture"]
                    .as_str()
                    .unwrap_or_else(|| panic!("index.json names no fixture for {stem} {version}")),
            );
            assert!(
                path.exists(),
                "{stem} {version}: {} is missing",
                path.display()
            );
        }
    }
    // And nothing more: a shape the index names that has not collapsed is stale.
    for stem in shapes.keys() {
        assert!(
            COLLAPSED.iter().any(|(name, _, _)| name == stem),
            "index.json names {stem}, which did not collapse"
        );
    }
}

// ── Reads ───────────────────────────────────────────────────────────────────────────────────────

/// [`hold`] for a migrated fixture: `reads` equal `reads.json` but where the collapse changes them
/// by design ([`umbel::testkit::migrated::differences`]).
#[track_caller]
fn hold_migrated(fixture: &Path, reads: &Value) {
    let mut held = read_json(&fixture.join("reads.json"));
    // The cursor strings a client held, which the collapsed host refuses rather than reads
    // (section 1.6; [`old_cursors_are_refused`]).
    if let Some(held) = held.as_object_mut() {
        held.remove("cursors");
    }
    let out = umbel::testkit::migrated::differences(&held, reads);
    assert!(
        out.is_empty(),
        "{}: the migrated reads differ from reads.json other than by design:\n{}",
        fixture.display(),
        out.join("\n")
    );
}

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

/// `workspace-migrate` on the workspace at `dir`, backing it up into `backup`: its `data`, or the
/// failed result.
pub(crate) async fn migrate(dir: &Path, backup: &str) -> Value {
    let arg = format!("backup={backup}");
    cli(dir, &["workspace", "migrate", &arg]).await.json()
}

/// Every file under `dir` but `skip`, by its relative path, with its bytes.
pub(crate) fn snapshot(dir: &Path, skip: &[&str]) -> BTreeMap<String, Vec<u8>> {
    fn walk(base: &Path, dir: &Path, skip: &[&str], out: &mut BTreeMap<String, Vec<u8>>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            let relative = path
                .strip_prefix(base)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            if skip.iter().any(|prefix| relative.starts_with(prefix)) {
                continue;
            }
            if entry.file_type().unwrap().is_dir() {
                walk(base, &path, skip, out);
            } else {
                out.insert(relative, fs::read(&path).unwrap());
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, dir, skip, &mut out);
    out
}

/// Migrate the copy at `dir` from configuration `version`: it succeeds, takes its backup first
/// into `backup` with the old `umbel.toml` beside it, changes `config_version` alone, and a
/// second run changes nothing and copies nothing.
async fn migrate_config(dir: &Path, version: u32) {
    migrate_config_into(dir, version, "backup").await;
}

/// [`migrate_config`] backing up into `backup`.
async fn migrate_config_into(dir: &Path, version: u32, backup: &str) {
    let before = fs::read_to_string(dir.join("umbel.toml")).unwrap();
    let migrated = migrate(dir, backup).await;
    assert_eq!(migrated["success"], true, "version {version}: {migrated}");
    assert_eq!(
        migrated["data"]["migrated"],
        json!([{ "shape": "workspace-config", "file": "umbel.toml", "from": version, "to": CONFIG_VERSION }]),
        "version {version}"
    );
    assert!(
        dir.join(backup).join("manifest.json").is_file(),
        "version {version}"
    );
    assert_eq!(
        fs::read_to_string(dir.join(backup).join("umbel.toml")).unwrap(),
        before,
        "version {version}: the backup keeps the old umbel.toml"
    );
    // Every key and table as it was, `config_version` alone changed: the plugin instances'
    // sources, grants and limits too, which the copy the host reads leaves out.
    let after = fs::read_to_string(dir.join("umbel.toml")).unwrap();
    let mut old: toml::Table = before.parse().unwrap();
    old.insert(
        "config_version".into(),
        toml::Value::Integer(CONFIG_VERSION.into()),
    );
    assert_eq!(
        old,
        after.parse::<toml::Table>().unwrap(),
        "version {version}"
    );
    assert_eq!(
        before.lines().count(),
        after.lines().count(),
        "version {version}: one line changed"
    );
    // A second run is a no-op: byte for byte, and no backup taken.
    let first = snapshot(dir, &[]);
    let again = migrate(dir, "backup-again").await;
    assert_eq!(again["success"], true, "version {version}: {again}");
    assert_eq!(again["data"]["migrated"], json!([]), "version {version}");
    assert_eq!(again["data"]["backup"], Value::Null, "version {version}");
    assert_eq!(
        first,
        snapshot(dir, &[]),
        "version {version}: the second run changed nothing"
    );
    assert!(!dir.join("backup-again").exists(), "version {version}");
}

#[tokio::test]
async fn each_configuration_version_migrates_and_reads_as_it_did() {
    for version in RETIRED_CONFIG_VERSIONS.iter().copied() {
        let fixture = root().join(format!("config/v{version}"));
        let dir = copy_tree(&fixture.join("workspace"));
        // The host refuses the old version and names the command.
        let refused = cli(dir.path(), &["call", "workspace-show"]).await.json();
        assert_eq!(
            refused["error"]["code"], "WORKSPACE_MIGRATION_REQUIRED",
            "version {version}: {refused}"
        );
        assert!(
            refused["error"]["suggestion"]
                .as_str()
                .unwrap()
                .contains("umbel workspace migrate backup=<dir>"),
            "{refused}"
        );
        if fs::read_to_string(dir.path().join("umbel.toml"))
            .unwrap()
            .contains("kind = \"postgres\"")
        {
            // `workspace-backup` copies embedded spaces only, so the migrator refuses a workspace
            // with a PostgreSQL space, naming it, and changes nothing (phase 7 section 1 item 10).
            // The copy is moved by hand as the migrator would, to hold its reads.
            let before = snapshot(dir.path(), &[]);
            let refused = migrate(dir.path(), "backup").await;
            assert_eq!(refused["success"], false, "version {version}: {refused}");
            assert!(
                refused["error"]["message"]
                    .as_str()
                    .unwrap()
                    .contains("on PostgreSQL"),
                "{refused}"
            );
            assert!(
                refused["error"]["suggestion"]
                    .as_str()
                    .unwrap()
                    .contains("store-move"),
                "{refused}"
            );
            assert_eq!(
                before,
                snapshot(dir.path(), &[]),
                "version {version}: untouched"
            );
            let path = dir.path().join("umbel.toml");
            let text = fs::read_to_string(&path).unwrap().replacen(
                &format!("config_version = {version}\n"),
                &format!("config_version = {CONFIG_VERSION}\n"),
                1,
            );
            fs::write(&path, text).unwrap();
        } else {
            migrate_config(dir.path(), version).await;
        }
        // Versions 2 to 6 enable plugins this test host does not link (`compiled:hello`,
        // `compiled:memory`) or cannot reach (a remote server, a plugin directory), and a host
        // refuses to open a workspace with a plugin it cannot find. The migrated copy it reads
        // leaves out the `[plugins]` tables, which `migrate_config` compared; the reads name the
        // instances left out.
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
        // A space's `head` is cursor version 2's now (D259), at the same position.
        hold_migrated(&fixture, &reads);
    }
}

#[tokio::test]
async fn an_unknown_or_newer_version_is_refused_and_nothing_changes() {
    for config in [
        "config_version = 11\n",
        "config_version = 0\n",
        "config_version = \"nine\"\n",
        "name = \"no version\"\n",
    ] {
        let dir = support::workspace(config);
        fs::create_dir_all(dir.path().join("state")).unwrap();
        fs::write(dir.path().join("state/journal.jsonl"), "").unwrap();
        let before = snapshot(dir.path(), &[]);
        let refused = migrate(dir.path(), "backup").await;
        assert_eq!(
            refused["error"]["code"], "WORKSPACE_VERSION_UNKNOWN",
            "{config}: {refused}"
        );
        assert!(
            !refused["error"]["suggestion"].as_str().unwrap().is_empty(),
            "{refused}"
        );
        assert_eq!(before, snapshot(dir.path(), &[]), "{config}: untouched");
    }
    // An old file its own version refuses is refused with that version's reason, and left too.
    let dir = support::workspace("config_version = 4\n[auth]\nmode = \"none\"\n");
    let before = snapshot(dir.path(), &[]);
    let refused = migrate(dir.path(), "backup").await;
    assert_eq!(
        refused["error"]["code"], "WORKSPACE_CONFIG_INVALID",
        "{refused}"
    );
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("needs config_version = 5"),
        "{refused}"
    );
    assert_eq!(before, snapshot(dir.path(), &[]));
}

/// A key reserved at the old version has no effect there; version 10 reading it would change
/// what the file means, so the migrator names it and changes nothing until it goes.
#[tokio::test]
async fn a_reserved_key_that_version_10_reads_is_refused_until_it_goes() {
    let text = "config_version = 2\n[plugins]\nenabled = [\"notes\"]\n[plugins.notes]\n[plugins.notes.grants.documents_write]\nallow = [\"main/*\"]\n";
    let dir = support::workspace(text);
    let before = snapshot(dir.path(), &[]);
    let refused = migrate(dir.path(), "backup").await;
    assert_eq!(
        refused["error"]["code"], "WORKSPACE_CONFIG_INVALID",
        "{refused}"
    );
    let message = refused["error"]["message"].as_str().unwrap();
    assert!(message.contains("plugins.notes.grants"), "{message}");
    assert!(
        message.contains("reserved at configuration version 2"),
        "{message}"
    );
    assert_eq!(before, snapshot(dir.path(), &[]));
    assert!(!dir.path().join("backup").exists());
}

#[tokio::test]
async fn a_current_workspace_is_left_as_it_is() {
    let dir = support::minimal();
    let before = snapshot(dir.path(), &[]);
    let migrated = migrate(dir.path(), "backup").await;
    assert_eq!(migrated["success"], true, "{migrated}");
    assert_eq!(migrated["data"]["migrated"], json!([]));
    assert_eq!(before, snapshot(dir.path(), &[]));
    assert!(!dir.path().join("backup").exists());
    // On the command line only: an agent cannot run it, and a batch refuses it.
    let listed = cli(dir.path(), &["help", "workspace-migrate"]).await;
    assert_eq!(listed.code, 0, "{}", listed.stdout);
}

#[tokio::test]
async fn a_backup_that_cannot_be_taken_leaves_the_workspace_as_it_was() {
    let fixture = root().join("config/v4");
    let dir = copy_tree(&fixture.join("workspace"));
    fs::create_dir_all(dir.path().join("taken")).unwrap();
    let before = snapshot(dir.path(), &[]);
    let refused = migrate(dir.path(), "taken").await;
    assert_eq!(refused["success"], false, "{refused}");
    assert_eq!(refused["error"]["code"], "STORE_BACKUP_EXISTS", "{refused}");
    assert_eq!(
        before,
        without_lock(&before, snapshot(dir.path(), &[])),
        "nothing migrated without the backup"
    );
}

/// `after` without `state/lock` when `before` had none: `workspace-backup` takes the workspace
/// lock, which leaves its file.
fn without_lock(
    before: &BTreeMap<String, Vec<u8>>,
    mut after: BTreeMap<String, Vec<u8>>,
) -> BTreeMap<String, Vec<u8>> {
    if !before.contains_key("state/lock") {
        after.remove("state/lock");
    }
    after
}

/// The migrator opens a workspace without the host's checks on `state/`, so it makes them
/// itself before the backup writes there: a `state` that is not a real directory, and a
/// host-state move begun or finished, are refused with nothing changed.
#[tokio::test]
async fn a_state_the_backup_must_not_write_is_refused_and_nothing_changes() {
    let fixture = root().join("config/v4");
    let elsewhere = tempfile::tempdir().unwrap();
    for case in ["link", "state-move.json", "state-moved.json"] {
        let dir = copy_tree(&fixture.join("workspace"));
        if case == "link" {
            #[cfg(unix)]
            std::os::unix::fs::symlink(elsewhere.path(), dir.path().join("state")).unwrap();
            #[cfg(not(unix))]
            continue;
        } else {
            fs::create_dir_all(dir.path().join("state")).unwrap();
            fs::write(dir.path().join("state").join(case), "{}").unwrap();
        }
        // The link's target is checked below: a snapshot would follow it.
        let skip: &[&str] = if case == "link" { &["state"] } else { &[] };
        let before = snapshot(dir.path(), skip);
        let refused = migrate(dir.path(), "backup").await;
        assert_eq!(refused["success"], false, "{case}: {refused}");
        assert!(
            !refused["error"]["suggestion"].as_str().unwrap().is_empty(),
            "{refused}"
        );
        assert_eq!(before, snapshot(dir.path(), skip), "{case}: untouched");
        assert_eq!(fs::read_dir(elsewhere.path()).unwrap().count(), 0, "{case}");
    }
}

/// A rewrite that fails after the copy takes the copy away too, so the same command runs again
/// once the cause is gone.
#[cfg(unix)]
#[tokio::test]
async fn a_rewrite_that_fails_after_the_backup_leaves_no_backup_behind() {
    use std::os::unix::fs::PermissionsExt as _;
    let fixture = root().join("config/v4");
    let dir = copy_tree(&fixture.join("workspace"));
    fs::create_dir_all(dir.path().join("state")).unwrap();
    fs::create_dir_all(dir.path().join("held")).unwrap();
    let before = fs::read_to_string(dir.path().join("umbel.toml")).unwrap();
    let mode = |m: u32| fs::set_permissions(dir.path(), fs::Permissions::from_mode(m)).unwrap();
    mode(0o555);
    // A user the mode does not hold back (root) cannot see this failure.
    if fs::write(dir.path().join("probe"), "").is_ok() {
        mode(0o755);
        return;
    }
    let refused = migrate(dir.path(), "held/backup").await;
    mode(0o755);
    assert_eq!(refused["success"], false, "{refused}");
    assert_eq!(
        refused["error"]["code"], "WORKSPACE_STATE_UNWRITABLE",
        "{refused}"
    );
    assert!(!dir.path().join("held/backup").exists());
    assert_eq!(
        fs::read_to_string(dir.path().join("umbel.toml")).unwrap(),
        before
    );
    migrate_config_into(dir.path(), 4, "held/backup").await;
}

/// `plugin-manifest-upgrade` of the plugin directory `dir`, run in the workspace `ws`.
async fn upgrade(ws: &Path, dir: &Path, write: bool) -> Value {
    let path = format!("path={}", dir.display());
    let mut args = vec!["plugin", "manifest-upgrade", path.as_str()];
    if write {
        args.push("write=true");
    }
    cli(ws, &args).await.json()
}

/// The rewrite's temporary file is made new: one already there, even a link, is never followed
/// or removed, and the migration is refused with its copy taken away.
#[cfg(unix)]
#[tokio::test]
async fn a_temporary_file_already_there_is_never_followed() {
    let fixture = root().join("config/v4");
    let dir = copy_tree(&fixture.join("workspace"));
    let elsewhere = tempfile::tempdir().unwrap();
    let target = elsewhere.path().join("kept");
    fs::write(&target, "kept").unwrap();
    let temp = dir.path().join(".umbel.toml.migrating");
    std::os::unix::fs::symlink(&target, &temp).unwrap();
    let before = fs::read_to_string(dir.path().join("umbel.toml")).unwrap();
    let refused = migrate(dir.path(), "backup").await;
    assert_eq!(refused["success"], false, "{refused}");
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains(".umbel.toml.migrating is left from an interrupted run"),
        "{refused}"
    );
    assert_eq!(fs::read_to_string(&target).unwrap(), "kept");
    assert!(
        fs::symlink_metadata(&temp)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert!(!dir.path().join("backup").exists());
    assert_eq!(
        fs::read_to_string(dir.path().join("umbel.toml")).unwrap(),
        before
    );
}

/// A workspace that enables a plugin with a retired manifest does not open, so the upgrade the
/// refusal names runs without a host, from that workspace, at the path the migrator printed.
#[tokio::test]
async fn a_plugin_the_host_refuses_is_upgraded_from_its_own_workspace() {
    let dir = support::workspace(
        "config_version = 3\n[plugins]\nenabled = [\"review\"]\n[plugins.review]\nsource = \"plugins/review\"\n",
    );
    let plugin = dir.path().join("plugins/review");
    copy_into(&root().join("manifest/v4"), &plugin);
    let migrated = migrate(dir.path(), "backup").await;
    assert_eq!(migrated["success"], true, "{migrated}");
    // The migrator names the plugin's canonical directory: on macOS a temporary directory under
    // `/var` resolves to `/private/var`.
    let shown = fs::canonicalize(&plugin).unwrap().display().to_string();
    let warning = migrated["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["code"] == "MANIFEST_VERSION_RETIRED")
        .unwrap_or_else(|| panic!("{migrated}"));
    assert!(
        warning["message"]
            .as_str()
            .unwrap()
            .contains(&format!("path={shown}`")),
        "{warning}"
    );
    let refused = cli(dir.path(), &["call", "workspace-show"]).await.json();
    assert_eq!(
        refused["error"]["code"], "MANIFEST_VERSION_RETIRED",
        "{refused}"
    );
    // A relative path is the caller's, from where the command runs.
    let written = cli(
        dir.path(),
        &[
            "plugin",
            "manifest-upgrade",
            "path=plugins/review",
            "write=true",
        ],
    )
    .await
    .json();
    assert_eq!(written["data"]["written"], true, "{written}");
    let text = fs::read_to_string(plugin.join("umbel-plugin.toml")).unwrap();
    assert!(
        text.contains(&format!("manifest_version = {MANIFEST_VERSION}\n")),
        "{text}"
    );
}

#[tokio::test]
async fn each_manifest_version_upgrades_and_parses_as_it_did() {
    let ws = support::minimal();
    for &version in RETIRED_MANIFEST_VERSIONS {
        let fixture = root().join(format!("manifest/v{version}"));
        let text = fs::read_to_string(fixture.join("umbel-plugin.toml")).unwrap();
        // The loader's reader refuses the retired version and names the command.
        let refused = Manifest::parse(&text, "umbel-plugin.toml").unwrap_err();
        assert_eq!(
            refused.code(),
            "MANIFEST_VERSION_RETIRED",
            "version {version}"
        );
        assert!(
            refused
                .suggestion()
                .contains("umbel plugin manifest-upgrade path=<dir>"),
            "{}",
            refused.suggestion()
        );
        let dir = copy_tree(&fixture);
        // Without write=true the difference is shown and nothing is written.
        let shown = upgrade(ws.path(), dir.path(), false).await;
        assert_eq!(shown["success"], true, "version {version}: {shown}");
        assert_eq!(shown["data"]["written"], false);
        let line = text
            .lines()
            .position(|line| line.starts_with("manifest_version"))
            .unwrap()
            + 1;
        assert_eq!(
            shown["data"]["difference"],
            format!(
                "@@ line {line}\n-manifest_version = {version}\n+manifest_version = {MANIFEST_VERSION}"
            )
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("umbel-plugin.toml")).unwrap(),
            text
        );
        let written = upgrade(ws.path(), dir.path(), true).await;
        assert_eq!(
            written["data"]["written"], true,
            "version {version}: {written}"
        );
        // Versions 1 to 3 left a pipeline's exposure unchecked; version 9 checks it at seal.
        let warned = written["warnings"]
            .as_array()
            .is_some_and(|warnings| !warnings.is_empty());
        assert_eq!(
            warned,
            version <= 3 && text.contains("[[pipelines]]"),
            "version {version}: {written}"
        );
        let upgraded = fs::read_to_string(dir.path().join("umbel-plugin.toml")).unwrap();
        let manifest = Manifest::parse(&upgraded, "umbel-plugin.toml")
            .unwrap_or_else(|e| panic!("manifest version {version}: {e}"));
        assert_eq!(manifest.manifest_version, MANIFEST_VERSION);
        // The same manifest as its own version read, the version alone changed.
        let mut old = Manifest::parse_retired(&text, "umbel-plugin.toml").unwrap();
        old.manifest_version = MANIFEST_VERSION;
        assert_eq!(old, manifest, "version {version}");
        let reads = json!({
            "manifestVersion": version,
            "id": manifest.plugin.id,
            "commands": manifest.commands.iter().map(|c| c.name.clone()).collect::<Vec<_>>(),
        });
        hold(&fixture, &reads);
        // Once current, it is left as it is.
        let again = upgrade(ws.path(), dir.path(), true).await;
        assert_eq!(again["data"]["changed"], false, "{again}");
        assert_eq!(
            fs::read_to_string(dir.path().join("umbel-plugin.toml")).unwrap(),
            upgraded
        );
    }
}

/// The reads of a workspace holding events, proposals, memory and a cursor file in space `main`.
async fn space_reads(dir: &Path, extra: Map<String, Value>) -> Value {
    let mut reads = Map::new();
    reads.insert(
        "event-list".into(),
        call(dir, &["event-list", "after=v2:main:0"]).await,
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

/// The reads of the shapes workspace at `dir`: events, proposals, memory and D233's writer. The
/// cursor strings a client held (`reads.json`'s `cursors`) are refused after the collapse instead
/// ([`old_cursors_are_refused`]).
async fn shapes_reads(dir: &Path) -> Value {
    let space_dir = dir.join("state/spaces").join(SPACE);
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
        call_as(dir, "bob", "event-list", json!({ "after": "v2:main:0" })).await,
    );
    space_reads(dir, extra).await
}

#[tokio::test]
async fn the_shapes_workspace_migrates_and_reads_as_it_did() {
    let fixture = root().join("shapes");
    let dir = copy_tree(&fixture.join("workspace"));
    let before = snapshot(dir.path(), &[]);
    let migrated = migrate(dir.path(), "backup").await;
    assert_eq!(migrated["success"], true, "{migrated}");
    // What moved, each from its own version: the configuration, the journal's and the stream's
    // events of versions 0 to 4, the stored envelopes, proposals 1 to 4, memory and the store
    // traits.
    let moved = migrated["data"]["migrated"].as_array().unwrap();
    let from = |shape: &str, file: &str| -> Vec<u64> {
        moved
            .iter()
            .filter(|m| m["shape"] == shape && m["file"].as_str().unwrap().starts_with(file))
            .filter_map(|m| m["from"].as_u64())
            .collect()
    };
    assert_eq!(from("workspace-config", "umbel.toml"), [9], "{migrated}");
    assert_eq!(
        from("event", "state/journal"),
        [0, 1, 2, 3, 4],
        "{migrated}"
    );
    assert_eq!(
        from("event", "state/spaces/main/events.jsonl"),
        [0, 1, 2, 3, 4],
        "{migrated}"
    );
    assert_eq!(
        from("proposal", "state/spaces/main"),
        [1, 2, 3, 4],
        "{migrated}"
    );
    assert!(
        !from("provenance-envelope", "state/spaces/main").is_empty(),
        "{migrated}"
    );
    assert_eq!(
        from("store-traits", "state/spaces/main"),
        [4, 4],
        "{migrated}"
    );
    assert!(
        moved.iter().any(|m| m["shape"] == "memory-record"),
        "{migrated}"
    );
    // The host's own cursors: every stream line's (0 -> 2) and the cursor file's (0 -> 1).
    assert_eq!(
        from("cursor", "state/spaces/main/events.jsonl"),
        [0],
        "{migrated}"
    );
    assert_eq!(
        from("cursor-file", "state/spaces/main/cursors"),
        [0],
        "{migrated}"
    );
    // The backup holds the workspace as it was: its journal and stream byte for byte.
    for file in ["state/journal.jsonl", "state/spaces/main/events.jsonl"] {
        assert_eq!(
            fs::read(dir.path().join("backup").join(file)).unwrap(),
            before[file],
            "{file}"
        );
    }
    // A second run is a no-op: byte for byte, and no backup taken.
    let first = snapshot(dir.path(), &[]);
    let again = migrate(dir.path(), "backup-again").await;
    assert_eq!(again["success"], true, "{again}");
    assert_eq!(again["data"]["migrated"], json!([]), "{again}");
    assert_eq!(again["data"]["backup"], Value::Null);
    let second = snapshot(dir.path(), &[]);
    let changed: Vec<&String> = first
        .keys()
        .chain(second.keys())
        .filter(|key| first.get(*key) != second.get(*key))
        .collect();
    assert!(changed.is_empty(), "the second run changed {changed:?}");
    assert!(!dir.path().join("backup-again").exists());
    // Every line now reads at the one version.
    let journal = fs::read_to_string(dir.path().join("state/journal.jsonl")).unwrap();
    for line in journal.lines() {
        let entry: Value = serde_json::from_str(line).unwrap();
        if entry["result"]["metadata"]["dev.umbel/mutation"] == true {
            assert_eq!(
                entry["result"]["metadata"]["dev.umbel/event-version"],
                json!(EVENT_VERSION),
                "{line}"
            );
        }
    }
    let stream = fs::read_to_string(dir.path().join("state/spaces/main/events.jsonl")).unwrap();
    for line in stream.lines() {
        let event: Value = serde_json::from_str(line).unwrap();
        assert_eq!(event["version"], json!(EVENT_VERSION), "{line}");
        assert_eq!(
            event["cursor"],
            json!(format!("v2:{SPACE}:{}", event["seq"])),
            "{line}"
        );
        assert_eq!(
            event["provenance"]["version"],
            json!(PROVENANCE_VERSION),
            "{line}"
        );
    }
    // D233 is explicit now: the version 3 plugin events open to the space are bob's alone, and
    // the one with no principal no caller's.
    let d233: Vec<Value> = stream
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|event| {
            event["command"] != "memory-confirm" && !event["provenance"]["plugin"].is_null()
        })
        .map(|event| event["provenance"]["access"].clone())
        .collect();
    assert!(d233.contains(&json!(["principal:human:bob"])), "{d233:?}");
    assert!(d233.contains(&json!([])), "{d233:?}");
    let cursor_files: Vec<Value> = fs::read_dir(dir.path().join("state/spaces/main/cursors"))
        .unwrap()
        .map(|entry| read_json(&entry.unwrap().path()))
        .collect();
    assert_eq!(cursor_files.len(), 1);
    assert_eq!(cursor_files[0]["cursor"], "v2:main:2", "{cursor_files:?}");
    assert_eq!(
        cursor_files[0]["version"], CURSOR_FILE_VERSION,
        "the cursor file moved to version 1"
    );
    assert!(
        support::schema_validator("cursor-file.v1").is_valid(&cursor_files[0]),
        "{cursor_files:?}"
    );
    hold_migrated(&fixture, &shapes_reads(dir.path()).await);
    old_cursors_are_refused(dir.path()).await;
    // The stream the migrator wrote is the one the journal projects: a rebuild leaves it as it is.
    let rebuilt = call(dir.path(), &["event-rebuild", "space=main"]).await;
    assert!(rebuilt.get("error").is_none(), "{rebuilt}");
    assert_eq!(
        stream,
        fs::read_to_string(dir.path().join("state/spaces/main/events.jsonl")).unwrap(),
        "a rebuild from the moved journal writes the moved stream"
    );
    // The moved stores pass the store's own check: every proposal's change log names its new hash.
    let checked = call(dir.path(), &["store-check", "space=main"]).await;
    assert!(
        checked["checks"]
            .as_array()
            .is_some_and(|checks| checks.iter().all(|check| check["status"] != "fail")),
        "{checked}"
    );
}

/// A workspace holding a version this umbel does not know (newer, or none) is refused, naming
/// the line or row, and nothing is copied or changed.
#[tokio::test]
async fn an_unknown_event_or_envelope_version_is_refused_and_nothing_changes() {
    let fixture = root().join("shapes/workspace");
    // A journal line stamped with a newer event version.
    let dir = copy_tree(&fixture);
    let path = dir.path().join("state/journal.jsonl");
    let journal = fs::read_to_string(&path).unwrap();
    let last_seq = journal
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|entry| entry["seq"].as_u64())
        .max()
        .unwrap();
    let mutation = journal
        .lines()
        .rev()
        .find(|line| line.contains("\"dev.umbel/mutation\":true"))
        .unwrap();
    let mut entry: Value = serde_json::from_str(mutation).unwrap();
    entry["seq"] = json!(last_seq + 1);
    entry["result"]["metadata"]["dev.umbel/event-version"] = json!(EVENT_VERSION + 1);
    fs::write(
        &path,
        format!("{journal}{}\n", serde_json::to_string(&entry).unwrap()),
    )
    .unwrap();
    let before = snapshot(dir.path(), &[]);
    let refused = migrate(dir.path(), "backup").await;
    assert_eq!(
        refused["error"]["code"], "WORKSPACE_VERSION_UNKNOWN",
        "{refused}"
    );
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("newer than this umbel reads"),
        "{refused}"
    );
    assert_eq!(before, snapshot(dir.path(), &[]), "untouched");
    assert!(!dir.path().join("backup").exists());
    // A stored envelope of a version this umbel does not know.
    let dir = copy_tree(&fixture);
    {
        let conn =
            rusqlite::Connection::open(dir.path().join("state/spaces/main/store/store.sqlite3"))
                .unwrap();
        conn.execute(
            "UPDATE records SET envelope = json_set(envelope, '$.version', 9) WHERE id = (SELECT id FROM records LIMIT 1)",
            [],
        )
        .unwrap();
    }
    let before = snapshot(dir.path(), &[]);
    let refused = migrate(dir.path(), "backup").await;
    assert_eq!(
        refused["error"]["code"], "WORKSPACE_VERSION_UNKNOWN",
        "{refused}"
    );
    assert_eq!(before, snapshot(dir.path(), &[]), "untouched");
    assert!(!dir.path().join("backup").exists());
    // A cursor file of a version this umbel does not know.
    let dir = copy_tree(&fixture);
    let cursors = dir.path().join("state/spaces/main/cursors");
    let file = fs::read_dir(&cursors)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let mut record = read_json(&file);
    record["version"] = json!(CURSOR_FILE_VERSION + 1);
    write_json(&file, &record);
    let before = snapshot(dir.path(), &[]);
    let refused = migrate(dir.path(), "backup").await;
    assert_eq!(
        refused["error"]["code"], "WORKSPACE_VERSION_UNKNOWN",
        "{refused}"
    );
    assert_eq!(before, snapshot(dir.path(), &[]), "untouched");
    assert!(!dir.path().join("backup").exists());
    // A cursor a newer umbel wrote, in a cursor file and on an event line.
    for newer in ["cursor file", "event line"] {
        let dir = copy_tree(&fixture);
        if newer == "cursor file" {
            let cursors = dir.path().join("state/spaces/main/cursors");
            let file = fs::read_dir(&cursors)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let mut record = read_json(&file);
            record["cursor"] = json!("v3:main:2");
            write_json(&file, &record);
        } else {
            let path = dir.path().join("state/spaces/main/events.jsonl");
            let stream = fs::read_to_string(&path).unwrap();
            let (first, rest) = stream.split_once('\n').unwrap();
            let mut line: Value = serde_json::from_str(first).unwrap();
            line["cursor"] = json!(format!("v3:main:{}", line["seq"]));
            fs::write(
                &path,
                format!("{}\n{rest}", serde_json::to_string(&line).unwrap()),
            )
            .unwrap();
        }
        let before = snapshot(dir.path(), &[]);
        let refused = migrate(dir.path(), "backup").await;
        assert_eq!(
            refused["error"]["code"], "WORKSPACE_VERSION_UNKNOWN",
            "{newer}: {refused}"
        );
        assert_eq!(before, snapshot(dir.path(), &[]), "{newer}: untouched");
        assert!(!dir.path().join("backup").exists());
    }
}

/// A spaces directory, or a space's directory, that is a symbolic link is refused before the
/// backup, which does not follow one, so nothing in it is rewritten without a copy.
#[cfg(unix)]
#[tokio::test]
async fn a_linked_space_directory_is_refused_and_nothing_changes() {
    for linked in ["state/spaces", "state/spaces/main"] {
        let dir = copy_tree(&root().join("shapes/workspace"));
        let elsewhere = tempfile::tempdir().unwrap();
        let path = dir.path().join(linked);
        let outside = elsewhere.path().join("moved");
        fs::rename(&path, &outside).unwrap();
        std::os::unix::fs::symlink(&outside, &path).unwrap();
        let before = snapshot(elsewhere.path(), &[]);
        let refused = migrate(dir.path(), "backup").await;
        assert_eq!(
            refused["error"]["code"], "WORKSPACE_UNHEALTHY",
            "{linked}: {refused}"
        );
        assert!(
            refused["error"]["message"]
                .as_str()
                .unwrap()
                .contains("symbolic link"),
            "{linked}: {refused}"
        );
        assert_eq!(
            before,
            snapshot(elsewhere.path(), &[]),
            "{linked}: untouched"
        );
        assert!(!dir.path().join("backup").exists());
    }
}

/// A space's cursors directory that is a symbolic link is refused before the backup: the backup
/// does not follow a link, so the migrator would write through one with no copy taken.
#[cfg(unix)]
#[tokio::test]
async fn a_linked_cursors_directory_is_refused_and_nothing_changes() {
    let dir = copy_tree(&root().join("shapes/workspace"));
    let elsewhere = tempfile::tempdir().unwrap();
    let cursors = dir.path().join("state/spaces/main/cursors");
    let outside = elsewhere.path().join("cursors");
    fs::rename(&cursors, &outside).unwrap();
    std::os::unix::fs::symlink(&outside, &cursors).unwrap();
    let before = snapshot(elsewhere.path(), &[]);
    let refused = migrate(dir.path(), "backup").await;
    assert_eq!(refused["error"]["code"], "WORKSPACE_UNHEALTHY", "{refused}");
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("symbolic link"),
        "{refused}"
    );
    assert_eq!(before, snapshot(elsewhere.path(), &[]), "untouched");
    assert!(!dir.path().join("backup").exists());
}

/// A journal read through a symbolic link, the segments folder (`state/journal/`), one closed
/// segment or the active file, is refused before the backup (#4872): the backup does not follow a
/// link, so the migrator would rewrite the journal with no copy taken.
#[cfg(unix)]
#[tokio::test]
async fn a_linked_journal_folder_or_file_is_refused_and_nothing_changes() {
    const SEGMENT: &str = "seg-00000000000000000001-00000000000000000009.jsonl";
    for linked in [
        "state/journal",
        "state/journal/segment",
        "state/journal.jsonl",
    ] {
        let dir = copy_tree(&root().join("shapes/workspace"));
        let elsewhere = tempfile::tempdir().unwrap();
        let journal = dir.path().join("state/journal.jsonl");
        // The fixture's journal, retired lines and all, read through the link.
        match linked {
            "state/journal" => {
                let outside = elsewhere.path().join("journal");
                fs::create_dir(&outside).unwrap();
                fs::rename(&journal, outside.join(SEGMENT)).unwrap();
                std::os::unix::fs::symlink(&outside, dir.path().join("state/journal")).unwrap();
            }
            "state/journal/segment" => {
                let outside = elsewhere.path().join(SEGMENT);
                fs::rename(&journal, &outside).unwrap();
                fs::create_dir(dir.path().join("state/journal")).unwrap();
                std::os::unix::fs::symlink(
                    &outside,
                    dir.path().join("state/journal").join(SEGMENT),
                )
                .unwrap();
            }
            _ => {
                let outside = elsewhere.path().join("journal.jsonl");
                fs::rename(&journal, &outside).unwrap();
                std::os::unix::fs::symlink(&outside, &journal).unwrap();
            }
        }
        let before = snapshot(elsewhere.path(), &[]);
        let refused = migrate(dir.path(), "backup").await;
        assert_eq!(
            refused["error"]["code"], "WORKSPACE_UNHEALTHY",
            "{linked}: {refused}"
        );
        assert!(
            refused["error"]["message"]
                .as_str()
                .unwrap()
                .contains("symbolic link"),
            "{linked}: {refused}"
        );
        assert_eq!(
            before,
            snapshot(elsewhere.path(), &[]),
            "{linked}: untouched"
        );
        assert!(!dir.path().join("backup").exists(), "{linked}");
    }
}

/// A per-space folder (`state/spaces/<space>/`) or stream (`state/spaces/<space>/events.jsonl`)
/// read through a symbolic link is refused before the backup with the same error as a linked
/// journal (#5159): neither workspace nor target changes, while an ordinary stream migrates.
#[cfg(unix)]
#[tokio::test]
async fn a_linked_space_folder_or_stream_is_refused_and_nothing_changes() {
    // Capture the journal refusal's error shape so per-space links are held to the exact same code
    // and suggestion.
    let journal_refusal = {
        let dir = copy_tree(&root().join("shapes/workspace"));
        let elsewhere = tempfile::tempdir().unwrap();
        let journal = dir.path().join("state/journal.jsonl");
        let outside = elsewhere.path().join("journal.jsonl");
        fs::rename(&journal, &outside).unwrap();
        std::os::unix::fs::symlink(&outside, &journal).unwrap();
        migrate(dir.path(), "backup").await
    };
    assert_eq!(
        journal_refusal["error"]["code"], "WORKSPACE_UNHEALTHY",
        "{journal_refusal}"
    );
    let journal_suggestion = journal_refusal["error"]["suggestion"]
        .as_str()
        .unwrap()
        .to_owned();

    let cases = [
        ("state/spaces/main", "state/spaces/main"),
        ("state/spaces/extra", "state/spaces/extra"),
        (
            "state/spaces/main/events.jsonl",
            "state/spaces/main/events.jsonl",
        ),
        (
            "state/spaces/extra/events.jsonl",
            "state/spaces/extra/events.jsonl",
        ),
        (
            "state/spaces/main/events.jsonl (dangling)",
            "state/spaces/main/events.jsonl",
        ),
    ];

    for (label, rel_link) in cases {
        let dir = copy_tree(&root().join("shapes/workspace"));
        let elsewhere = tempfile::tempdir().unwrap();
        let link_path = dir.path().join(rel_link);
        let outside = match label {
            "state/spaces/main" => {
                let target = elsewhere.path().join("main");
                fs::rename(&link_path, &target).unwrap();
                target
            }
            "state/spaces/extra" => {
                let target = elsewhere.path().join("extra");
                fs::create_dir(&target).unwrap();
                fs::copy(
                    dir.path().join("state/spaces/main/events.jsonl"),
                    target.join("events.jsonl"),
                )
                .unwrap();
                target
            }
            "state/spaces/main/events.jsonl" => {
                let target = elsewhere.path().join("events.jsonl");
                fs::rename(&link_path, &target).unwrap();
                target
            }
            "state/spaces/extra/events.jsonl" => {
                fs::create_dir_all(link_path.parent().unwrap()).unwrap();
                let target = elsewhere.path().join("extra-events.jsonl");
                fs::copy(dir.path().join("state/spaces/main/events.jsonl"), &target).unwrap();
                target
            }
            "state/spaces/main/events.jsonl (dangling)" => {
                fs::remove_file(&link_path).unwrap();
                elsewhere.path().join("missing-events.jsonl")
            }
            other => unreachable!("{other}"),
        };
        std::os::unix::fs::symlink(&outside, &link_path).unwrap();

        let before_workspace = snapshot(dir.path(), &[rel_link]);
        let before_target = snapshot(elsewhere.path(), &[]);
        let refused = migrate(dir.path(), "backup").await;
        assert_eq!(refused["success"], false, "{label}: {refused}");
        assert_eq!(
            refused["error"]["code"], journal_refusal["error"]["code"],
            "{label}: {refused}"
        );
        let message = refused["error"]["message"].as_str().unwrap();
        assert!(
            message.contains(&link_path.display().to_string())
                && message.contains("is a symbolic link, which the backup does not copy"),
            "{label}: {refused}"
        );
        assert_eq!(
            refused["error"]["suggestion"], journal_suggestion,
            "{label}: {refused}"
        );
        assert_eq!(
            before_workspace,
            snapshot(dir.path(), &[rel_link]),
            "{label}: workspace untouched"
        );
        assert_eq!(
            before_target,
            snapshot(elsewhere.path(), &[]),
            "{label}: target untouched"
        );
        assert!(
            fs::symlink_metadata(&link_path)
                .unwrap()
                .file_type()
                .is_symlink(),
            "{label}: link kept"
        );
        assert_eq!(
            fs::read_link(&link_path).unwrap(),
            outside,
            "{label}: link target unchanged"
        );
        assert!(!dir.path().join("backup").exists(), "{label}: no backup");

        // Passing control: replacing the linked `events.jsonl` with the real file lets the same
        // workspace migrate cleanly and back up the stream.
        if label == "state/spaces/main/events.jsonl" {
            let original_stream = fs::read(&outside).unwrap();
            fs::remove_file(&link_path).unwrap();
            fs::rename(&outside, &link_path).unwrap();
            let migrated = migrate(dir.path(), "backup").await;
            assert_eq!(migrated["success"], true, "ordinary stream: {migrated}");
            assert!(
                migrated["data"]["migrated"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|entry| {
                        entry["shape"] == "event"
                            && entry["file"] == "state/spaces/main/events.jsonl"
                    }),
                "ordinary stream migrated: {migrated}"
            );
            assert_eq!(
                fs::read(dir.path().join("backup/state/spaces/main/events.jsonl")).unwrap(),
                original_stream,
                "ordinary stream backed up"
            );
        }
    }
}

/// A cursor the host keeps that is still version 0 after the rest moved (a cursor file put back
/// from before, or a version 5 stream line an earlier umbel wrote) is refused naming the
/// migrator, which then moves it alone; once moved, a second run is a no-op.
#[tokio::test]
async fn a_cursor_the_host_keeps_at_version_0_needs_the_migrator() {
    let fixture = root().join("shapes/workspace");
    let dir = copy_tree(&fixture);
    assert_eq!(migrate(dir.path(), "backup").await["success"], true);
    let relative = fs::read_dir(fixture.join("state/spaces/main/cursors"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .file_name();
    let file = dir.path().join("state/spaces/main/cursors").join(&relative);
    fs::copy(
        fixture.join("state/spaces/main/cursors").join(&relative),
        &file,
    )
    .unwrap();
    let stream_path = dir.path().join("state/spaces/main/events.jsonl");
    let stream = fs::read_to_string(&stream_path).unwrap();
    let mut lines: Vec<Value> = stream
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    lines[0]["cursor"] = json!(format!("v0:{SPACE}:{}", lines[0]["seq"]));
    let old_line: String = lines
        .iter()
        .map(|line| {
            format!(
                "{}\n",
                serde_json::from_value::<umbel::events::Event>(line.clone())
                    .unwrap()
                    .to_line()
            )
        })
        .collect();
    fs::write(&stream_path, &old_line).unwrap();
    // The host refuses both, naming the migrator.
    let listed = cli(dir.path(), &["call", "event-list"]).await.json();
    assert_eq!(
        listed["error"]["code"], "WORKSPACE_MIGRATION_REQUIRED",
        "{listed}"
    );
    assert!(
        listed.to_string().contains("umbel workspace migrate"),
        "{listed}"
    );
    let moved = migrate(dir.path(), "backup-cursors").await;
    assert_eq!(moved["success"], true, "{moved}");
    assert_eq!(
        moved["data"]["migrated"],
        json!([
            { "shape": "cursor", "file": "state/spaces/main/events.jsonl", "from": 0, "to": CURSOR_VERSION, "count": 1 },
            { "shape": "cursor-file", "file": "state/spaces/main/cursors", "from": 0, "to": CURSOR_FILE_VERSION, "count": 1 },
        ]),
        "{moved}"
    );
    assert_eq!(fs::read_to_string(&stream_path).unwrap(), stream);
    let migrated_cursor = read_json(&file);
    assert_eq!(migrated_cursor["version"], CURSOR_FILE_VERSION);
    assert_eq!(migrated_cursor["cursor"], "v2:main:2");
    let listed = call(dir.path(), &["event-list"]).await;
    assert_eq!(listed["acknowledged"], "v2:main:2", "{listed}");
    let again = migrate(dir.path(), "backup-again").await;
    assert_eq!(again["data"]["migrated"], json!([]), "{again}");
}

/// `sha256:<hex>` of `bytes`, as a backup manifest records a file.
fn sha256(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("sha256:{hex}")
}

/// A `workspace-backup` taken before the collapse is brought forward by restoring it, then
/// migrating (#1931): the restore puts the old stores back and says they need the migrator, and
/// the migrated workspace reads as the shapes fixture does.
#[tokio::test]
async fn a_pre_collapse_workspace_backup_is_restored_then_migrated() {
    let fixture = root().join("shapes");
    let old = fixture.join("workspace");
    // This umbel writes only collapsed backups, so the old one is made from a new one: its
    // journal, stream and stores swapped for the fixture's own, as the umbel before the collapse
    // wrote them, and its manifest made to name them.
    let source = copy_tree(&old);
    assert_eq!(migrate(source.path(), "backup").await["success"], true);
    let taken = call(source.path(), &["workspace-backup", "path=old-backup"]).await;
    assert!(taken.get("error").is_none(), "{taken}");
    let backup = source.path().join("old-backup");
    let manifest_path = backup.join("manifest.json");
    let mut manifest = read_json(&manifest_path);
    let mut swapped = Vec::new();
    for file in manifest["files"].as_array_mut().unwrap() {
        let path = file["path"].as_str().unwrap().to_owned();
        let from = match path.as_str() {
            "state/journal.jsonl" | "state/spaces/main/events.jsonl" => old.join(&path),
            other if other.starts_with("spaces/main/") && other.ends_with(".sqlite3") => old
                .join("state/spaces/main/store")
                .join(other.trim_start_matches("spaces/main/")),
            _ => continue,
        };
        let bytes = fs::read(&from).unwrap();
        fs::write(backup.join(&path), &bytes).unwrap();
        file["bytes"] = json!(bytes.len());
        file["sha256"] = json!(sha256(&bytes));
        swapped.push(path);
    }
    assert_eq!(
        swapped.len(),
        4,
        "journal, stream, store and memory: {swapped:?}"
    );
    let temp = support::tempdir();
    let restore = async |dir: &Path, schema: &str, memory: bool| {
        let store = dir.join("state/spaces/main/store");
        fs::create_dir_all(&store).unwrap();
        fs::copy(source.path().join("umbel.toml"), dir.join("umbel.toml")).unwrap();
        copy_into(&old.join("state/keys"), &dir.join("state/keys"));
        fs::copy(
            old.join("state/spaces/main/store/memory.keys"),
            store.join("memory.keys"),
        )
        .unwrap();

        let copy = dir.join("old-backup");
        copy_into(&backup, &copy);
        let mut variant = manifest.clone();
        let files = variant["files"].as_array_mut().unwrap();
        if !memory {
            let path = "spaces/main/memory.sqlite3";
            files.retain(|file| file["path"] != path);
            fs::remove_file(copy.join(path)).unwrap();
        }
        let path = format!("spaces/main/index/{schema}/segment");
        let bytes = b"fixture index";
        fs::create_dir_all(copy.join(&path).parent().unwrap()).unwrap();
        fs::write(copy.join(&path), bytes).unwrap();
        files.push(json!({"path": path, "bytes": bytes.len(), "sha256": sha256(bytes)}));
        write_json(&copy.join("manifest.json"), &variant);

        let restored = cli(dir, &["call", "workspace-restore", "path=old-backup"])
            .await
            .json();
        assert_eq!(restored["success"], true, "{restored}");
        let space = &restored["data"]["spaces"][0];
        assert_eq!(space["migrationRequired"], true);
        assert_eq!(space["checks"], json!([]));
        assert!(space.get("healthy").is_none());
        assert_eq!(
            space["indexRetired"],
            u64::from(schema != umbel_store_embedded::INDEX_SCHEMA_DIR)
        );
        restored
    };

    let current = restore(
        &temp.path().join("current"),
        umbel_store_embedded::INDEX_SCHEMA_DIR,
        true,
    )
    .await;
    let unused = restore(&temp.path().join("unused"), "retired", false).await;
    let dir = temp.path().join("workspace");
    let restored = restore(&dir, "retired", true).await;
    let codes = |result: &Value| {
        result["warnings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|warning| warning["code"].clone())
            .collect::<Vec<_>>()
    };
    let migration = "WORKSPACE_MIGRATION_REQUIRED";
    let retired = "STORE_RESTORE_INDEX_RETIRED";
    assert_eq!(
        [codes(&current), codes(&unused), codes(&restored)],
        [
            vec![migration],
            vec![migration, "MEMORY_KEYS_MISMATCH", retired],
            vec![migration, retired]
        ]
    );
    // Its warning names the migrator.
    assert!(
        restored
            .to_string()
            .contains("umbel workspace migrate backup="),
        "{restored}"
    );
    // Until it is migrated, the restored space is refused, naming the migrator.
    let refused = call(&dir, &["store-show", "space=main"]).await;
    assert_eq!(refused, json!({ "error": "WORKSPACE_MIGRATION_REQUIRED" }));

    let migrated = migrate(&dir, "migrate-backup").await;
    assert_eq!(migrated["success"], true, "{migrated}");
    let shapes: Vec<&str> = migrated["data"]["migrated"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|moved| moved["shape"].as_str())
        .collect();
    for shape in [
        "event",
        "provenance-envelope",
        "proposal",
        "memory-record",
        "store-traits",
        "cursor",
    ] {
        assert!(shapes.contains(&shape), "{shape}: {migrated}");
    }
    hold_migrated(&fixture, &shapes_reads(&dir).await);
}

/// The collapsed host refuses what the migrator has not moved yet, naming it: an old event
/// stream and old stored rows.
#[tokio::test]
async fn the_collapsed_host_refuses_what_is_not_migrated_naming_the_migrator() {
    let dir = copy_tree(&root().join("shapes/workspace"));
    // The configuration moved by hand, the rest left as it was.
    let path = dir.path().join("umbel.toml");
    let text = fs::read_to_string(&path).unwrap().replacen(
        "config_version = 9\n",
        &format!("config_version = {CONFIG_VERSION}\n"),
        1,
    );
    fs::write(&path, text).unwrap();
    let listed = cli(dir.path(), &["call", "event-list", "after=v2:main:0"])
        .await
        .json();
    assert_eq!(listed["success"], false, "{listed}");
    assert!(
        listed.to_string().contains("umbel workspace migrate"),
        "{listed}"
    );
    let shown = cli(dir.path(), &["call", "store-show", "space=main"])
        .await
        .json();
    assert!(
        shown.to_string().contains("WORKSPACE_MIGRATION_REQUIRED")
            || shown.to_string().contains("umbel workspace migrate"),
        "{shown}"
    );
}

/// The cursor strings a client held before the collapse (`shapes/cursors.json`, and the positions
/// `reads.json`'s `cursors` read them as) are refused by the collapsed host, not translated (the
/// phase 7 specification, section 1.6): version 0 by its prefix, with `INVALID_CURSOR` saying it
/// predates the upgrade; version 1's token opens under neither prefix, the version 2 sealing binds
/// its version. The host's own cursor for each position reads what the old one did.
async fn old_cursors_are_refused(dir: &Path) {
    let held = read_json(&root().join("shapes/reads.json"))["cursors"].clone();
    let cursors = read_json(&root().join("shapes/cursors.json"));
    let (v0, v1) = (
        cursors["0"].as_str().unwrap(),
        cursors["1"].as_str().unwrap(),
    );
    for old in [v0, v1] {
        let refused = cli(dir, &["call", "event-list", &format!("after={old}")])
            .await
            .json();
        assert_eq!(
            refused["error"]["code"], "INVALID_CURSOR",
            "{old}: {refused}"
        );
        assert!(
            refused["error"]["suggestion"]
                .as_str()
                .is_some_and(|text| text.contains("predates")),
            "{old}: {refused}"
        );
    }
    let key = Workspace::open(dir).unwrap().cursor_key().unwrap();
    let positions = Positions::new(&key);
    assert_eq!(
        positions.open(Kind::Cursor, SPACE, LOCAL_IDENTITY, v1),
        None
    );
    let relabelled = format!("v2.{}", &v1[3..]);
    assert_eq!(
        positions.open(Kind::Cursor, SPACE, LOCAL_IDENTITY, &relabelled),
        None,
        "a version 1 token relabelled v2. opens nothing"
    );
    // The position each held cursor named, asked with this host's own cursor: version 2's plain
    // form, and its sealed form opening to the same position.
    let acknowledged =
        read_json(&root().join("shapes/reads.json"))["event-list-acknowledged"].clone();
    for version in ["0", "1"] {
        let seq = held[version]["seq"].as_u64().unwrap();
        let sealed = positions.seal(Kind::Cursor, SPACE, LOCAL_IDENTITY, seq);
        assert!(sealed.starts_with("v2."), "{sealed}");
        assert_eq!(
            positions.open(Kind::Cursor, SPACE, LOCAL_IDENTITY, &sealed),
            Some(seq)
        );
        let after = call(dir, &["event-list", &format!("after=v2:{SPACE}:{seq}")]).await;
        if seq == 2 {
            // The default consumer's acknowledged cursor is 2 too: the same read.
            let out = umbel::testkit::migrated::differences(&acknowledged, &after);
            assert!(out.is_empty(), "{}", out.join("\n"));
        }
        assert_eq!(
            after["events"][0]["seq"],
            json!(seq + 1),
            "{version}: {after}"
        );
    }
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
