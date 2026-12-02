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
