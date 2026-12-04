//! `init --plugins` across the binaries built on Umbel's CLI (#3700): each plugin
//! `umbel-first-party` compiles in, enabled alone, gives a workspace that opens healthy, so the
//! write grants `init` allows are ones the host accepts (a collection-level grant names
//! `main/*`); and a binary that passes no name of its own, such as `umbel-memory`, names itself
//! and only its own plugins when it refuses one.
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::Value;

use crate::support::binary::BIN;

const MEMORY_BIN: &str = env!("CARGO_BIN_EXE_umbel-memory");
/// The plugins `umbel-first-party` compiles in, as its `main` registers them.
const FIRST_PARTY: [&str; 7] = [
    "sources",
    "knowledge",
    "memory",
    "context",
    "components",
    "curator",
    "ideas",
];

/// `bin` with `args`, in no workspace: its exit code and its one JSON result.
fn run(bin: &str, args: &[&str]) -> (i32, Value) {
    let output = Command::new(bin)
        .args(args)
        .env_remove("UMBEL_WORKSPACE")
        .env_remove("UMBEL_LOG")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let value = serde_json::Deserializer::from_slice(&output.stdout)
        .into_iter::<Value>()
        .next()
        .and_then(Result::ok)
        .unwrap_or_else(|| {
            panic!(
                "{args:?}: {}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            )
        });
    (output.status.code().unwrap(), value)
}

fn path(dir: &Path) -> &str {
    dir.to_str().unwrap()
}

#[test]
fn each_compiled_plugin_alone_opens_healthy() {
    let home = tempfile::tempdir().unwrap();
    for id in FIRST_PARTY {
        let ws = home.path().join(id);
        let (code, written) = run(BIN, &["init", path(&ws), "--plugins", id]);
        assert_eq!(code, 0, "{id}: {written}");
        let (code, doctor) = run(BIN, &["--workspace", path(&ws), "workspace", "doctor"]);
        assert_eq!(code, 0, "{id}: {doctor}");
        assert_eq!(doctor["data"]["healthy"], true, "{id}: {doctor}");
        let (code, listed) = run(BIN, &["--workspace", path(&ws), "plugin", "list"]);
        assert_eq!(code, 0, "{id}: {listed}");
        assert_eq!(
            listed["data"]["plugins"][0]["status"], "loaded",
            "{id}: {listed}"
        );
    }
}

#[test]
fn a_single_plugin_binary_names_itself_and_its_plugins() {
    let home = tempfile::tempdir().unwrap();
    let ws = home.path().join("umbel-ws");
    let (code, refused) = run(
        MEMORY_BIN,
        &["init", path(&ws), "--plugins", "memory,context"],
    );
    assert_eq!(code, 1, "{refused}");
    assert_eq!(refused["error"]["code"], "PLUGIN_NOT_FOUND", "{refused}");
    let suggestion = refused["error"]["suggestion"].as_str().unwrap();
    assert!(
        suggestion.contains("umbel-memory init <dir> --plugins memory"),
        "{suggestion}"
    );
    assert!(!suggestion.contains("context"), "{suggestion}");
    assert!(!ws.exists(), "a refused init wrote {}", ws.display());

    let (code, written) = run(MEMORY_BIN, &["init", path(&ws), "--plugins", "memory"]);
    assert_eq!(code, 0, "{written}");
    let (code, doctor) = run(
        MEMORY_BIN,
        &["--workspace", path(&ws), "workspace", "doctor"],
    );
    assert_eq!(code, 0, "{doctor}");
    assert_eq!(doctor["data"]["healthy"], true, "{doctor}");
}

/// `--grant-access` lands in the grant it names whatever the order of `--plugins` (#4023): with
/// `ideas` between `context` and `memory`, `default_access` is in `ideas`' `records_write` and
/// memory's `memory_write` keeps its default; a grant `ideas` does not declare is refused with
/// the ones it does, and nothing is written.
#[test]
fn grant_access_lands_in_the_named_grant_in_any_order() {
    let home = tempfile::tempdir().unwrap();
    let ws = home.path().join("umbel-ws");
    let (code, dry) = run(
        BIN,
        &[
            "init",
            path(&ws),
            "--plugins",
            "context,ideas,memory",
            "--grant-access",
            "ideas.records_write=space",
            "--dry-run",
        ],
    );
    assert_eq!(code, 0, "{dry}");
    assert!(!ws.exists(), "--dry-run wrote {}", ws.display());
    let config: toml::Table = dry["data"]["toml"].as_str().unwrap().parse().unwrap();
    let plugins = &config["plugins"];
    assert_eq!(
        plugins["ideas"]["grants"]["records_write"]["default_access"].as_str(),
        Some("space"),
        "{config}"
    );
    assert_eq!(
        plugins["memory"]["grants"]["memory_write"].get("default_access"),
        None,
        "{config}"
    );

    let (code, refused) = run(
        BIN,
        &[
            "init",
            path(&ws),
            "--plugins",
            "context,ideas,memory",
            "--grant-access",
            "ideas.memory_write=space",
        ],
    );
    assert_eq!(code, 1, "{refused}");
    assert_eq!(refused["error"]["code"], "INVALID_INPUT", "{refused}");
    assert_eq!(
        refused["error"]["suggestion"],
        "The write grants of ideas that take a default access: records_write."
    );
    assert!(!ws.exists(), "a refused init wrote {}", ws.display());
}

/// A pipeline is a first-class tool only when `--plugins` names every plugin its steps need:
/// `knowledge-refresh` runs `sources-sync`, so with knowledge alone it would not register and
/// the workspace would not open (#4023).
#[test]
fn a_pipeline_is_first_class_only_with_the_plugins_its_steps_need() {
    let home = tempfile::tempdir().unwrap();
    let alone = home.path().join("alone");
    let (code, refused) = run(
        BIN,
        &[
            "init",
            path(&alone),
            "--plugins",
            "knowledge",
            "--first-class-tools",
            "knowledge-refresh",
        ],
    );
    assert_eq!(code, 1, "{refused}");
    assert_eq!(refused["error"]["code"], "INVALID_INPUT", "{refused}");
    let suggestion = refused["error"]["suggestion"].as_str().unwrap();
    assert!(!suggestion.contains("knowledge-refresh"), "{suggestion}");
    assert!(!alone.exists(), "a refused init wrote {}", alone.display());

    let both = home.path().join("both");
    let (code, written) = run(
        BIN,
        &[
            "init",
            path(&both),
            "--plugins",
            "sources,knowledge",
            "--first-class-tools",
            "knowledge-refresh",
        ],
    );
    assert_eq!(code, 0, "{written}");
    let (code, doctor) = run(BIN, &["--workspace", path(&both), "workspace", "doctor"]);
    assert_eq!(code, 0, "{doctor}");
    assert_eq!(doctor["data"]["healthy"], true, "{doctor}");
}
