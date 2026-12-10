//! The run's refusals and the throwaway instance's checks, with no binary started: options that
//! do not go together, a dirty tree on held-out, the child's environment, the workspace's
//! configuration and a store that is not empty.

use std::ffi::OsString;
use std::path::Path;
use std::process::Command;

use serde_json::{Value, json};
use umbel_bench::driver::{
    check_binary, check_empty, check_no_ideas, child_command, enable_ideas, enable_memory,
};
use umbel_bench::run::{Checkout, RunOptions, Side, check_options, checkout, require_clean};

fn options(side: Side, show_failures: bool, max_questions: Option<usize>) -> RunOptions {
    RunOptions {
        side,
        show_failures,
        max_questions,
    }
}

#[test]
fn options_that_do_not_go_together_are_refused() {
    check_options(&options(Side::Dev, false, None)).unwrap();
    check_options(&options(Side::Dev, false, Some(3))).unwrap();
    check_options(&options(Side::HeldOut, false, None)).unwrap();
    check_options(&options(Side::HeldOut, true, None)).unwrap();
    for refused in [
        options(Side::Dev, true, None),
        options(Side::HeldOut, false, Some(3)),
        options(Side::Dev, false, Some(0)),
    ] {
        assert_eq!(
            check_options(&refused).unwrap_err().code,
            "FLAG_NOT_APPLICABLE",
            "{refused:?}"
        );
    }
}

fn git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args([
            "-c",
            "user.name=Invented",
            "-c",
            "user.email=invented@example.invalid",
        ])
        .args(args)
        .output()
        .unwrap()
        .status;
    assert!(status.success(), "git {args:?}");
}

#[test]
fn held_out_refuses_a_dirty_tree() {
    let dir = tempfile::tempdir().unwrap();
    git(dir.path(), &["init", "-q"]);
    std::fs::write(dir.path().join("a.txt"), "one").unwrap();
    git(dir.path(), &["add", "a.txt"]);
    git(dir.path(), &["commit", "-q", "-m", "invented"]);

    let clean = checkout(dir.path()).unwrap();
    assert!(!clean.dirty);
    assert_eq!(clean.commit.len(), 40);
    require_clean(&clean).unwrap();

    // An untracked file, then a change to a tracked one: each is dirty.
    std::fs::write(dir.path().join("b.txt"), "new").unwrap();
    let untracked = checkout(dir.path()).unwrap();
    assert_eq!(require_clean(&untracked).unwrap_err().code, "TREE_DIRTY");
    std::fs::remove_file(dir.path().join("b.txt")).unwrap();
    std::fs::write(dir.path().join("a.txt"), "two").unwrap();
    let changed = checkout(dir.path()).unwrap();
    assert_eq!(require_clean(&changed).unwrap_err().code, "TREE_DIRTY");

    let outside = tempfile::tempdir().unwrap();
    assert_eq!(
        checkout(outside.path()).unwrap_err().code,
        "CHECKOUT_UNREADABLE"
    );
    let dirty = Checkout {
        commit: "0".repeat(40),
        dirty: true,
    };
    assert!(
        require_clean(&dirty)
            .unwrap_err()
            .suggestion
            .contains("held-out-runs.jsonl")
    );
}

#[test]
fn the_child_inherits_no_umbel_variable() {
    let vars = [
        ("UMBEL_WORKSPACE", "/invented/workspace"),
        ("UMBEL_LOG", "debug"),
        ("UMBEL_METRICS_BIND", "127.0.0.1:9"),
        ("UMBEL_TEST_CLOCK", "1"),
        ("PATH", "/invented/bin"),
        ("TMPDIR", "/invented/tmp"),
        ("NOT_UMBEL_KEPT", "yes"),
        // Windows reads names without regard to case.
        ("umbel_test_clock", "1"),
        ("Umbel_Log", "trace"),
        ("UMBEL", "kept: no underscore"),
    ]
    .map(|(name, value)| (OsString::from(name), OsString::from(value)));
    let command = child_command(Path::new("/invented/umbel-first-party"), vars);
    let set: Vec<(String, Option<String>)> = command
        .get_envs()
        .map(|(name, value)| {
            (
                name.to_string_lossy().into_owned(),
                value.map(|value| value.to_string_lossy().into_owned()),
            )
        })
        .collect();
    let names: Vec<&str> = set.iter().map(|(name, _)| name.as_str()).collect();
    assert!(
        names.iter().all(|name| !name.starts_with("UMBEL_")),
        "{names:?}"
    );
    assert!(
        names
            .iter()
            .all(|name| !name.to_ascii_uppercase().starts_with("UMBEL_")),
        "{names:?}"
    );
    for kept in ["PATH", "TMPDIR", "NOT_UMBEL_KEPT", "UMBEL"] {
        assert!(names.contains(&kept), "{kept} is passed on: {names:?}");
    }
}

/// What `umbel-first-party init` writes, as of config version 10.
const INIT: &str = "config_version = 10\n\n[principal]\non_behalf_of = \"local\"\n";

#[test]
fn the_workspace_enables_memory_with_its_write_grant() {
    let config: toml::Table = toml::from_str(&enable_memory(INIT).unwrap()).unwrap();
    assert_eq!(config["config_version"].as_integer(), Some(10));
    assert_eq!(config["principal"]["on_behalf_of"].as_str(), Some("local"));
    let plugins = &config["plugins"];
    assert_eq!(
        plugins["enabled"].as_array().unwrap(),
        &vec![toml::Value::String("memory".into())]
    );
    assert_eq!(
        plugins["memory"]["source"].as_str(),
        Some("compiled:memory")
    );
    assert_eq!(
        plugins["memory"]["grants"]["memory_write"]["allow"]
            .as_array()
            .unwrap(),
        &vec![toml::Value::String("main".into())]
    );

    let configured = format!("{INIT}\n[plugins]\nenabled = [\"ideas\"]\n");
    assert_eq!(
        enable_memory(&configured).unwrap_err().code,
        "WORKSPACE_UNEXPECTED"
    );
    assert_eq!(
        enable_memory("not = [toml").unwrap_err().code,
        "WORKSPACE_UNEXPECTED"
    );
}

#[test]
fn the_workspace_enables_ideas_with_its_write_grant() {
    let config: toml::Table = toml::from_str(&enable_ideas(INIT).unwrap()).unwrap();
    let plugins = &config["plugins"];
    assert_eq!(
        plugins["enabled"].as_array().unwrap(),
        &vec![toml::Value::String("ideas".into())]
    );
    assert_eq!(plugins["ideas"]["source"].as_str(), Some("compiled:ideas"));
    assert_eq!(
        plugins["ideas"]["grants"]["records_write"]["allow"]
            .as_array()
            .unwrap(),
        &vec![toml::Value::String("main".into())]
    );
    assert!(plugins.get("memory").is_none(), "only the plugin measured");
    let configured = format!("{INIT}\n[plugins]\nenabled = [\"memory\"]\n");
    assert_eq!(
        enable_ideas(&configured).unwrap_err().code,
        "WORKSPACE_UNEXPECTED"
    );
}

#[test]
fn an_ideas_store_that_holds_anything_is_refused_before_the_first_write() {
    let found = |total: Value| json!({ "success": true, "data": { "ideas": [], "total": total } });
    check_no_ideas(&found(json!(0)), &found(json!(0))).unwrap();
    for (live, declined) in [
        (found(json!(1)), found(json!(0))),
        (found(json!(0)), found(json!(3))),
        (found(json!(null)), found(json!(0))),
        (json!({ "success": true }), found(json!(0))),
    ] {
        assert_eq!(
            check_no_ideas(&live, &declined).unwrap_err().code,
            "STORE_NOT_EMPTY",
            "{live} {declined}"
        );
    }
}

fn status(provisioned: Value, total: Value, unreadable: Value) -> Value {
    json!({
        "success": true,
        "data": { "counts": { "total": total, "unreadable": unreadable }, "provisioned": provisioned },
    })
}

#[test]
fn a_store_that_holds_anything_is_refused_before_the_first_write() {
    check_empty(&status(json!(false), json!(0), json!(0))).unwrap();
    for refused in [
        status(json!(false), json!(1), json!(0)),
        // Records it cannot read, or another principal's, which no count shows.
        status(json!(false), json!(0), json!(2)),
        status(json!(true), json!(0), json!(0)),
        status(json!(false), json!(null), json!(0)),
        status(json!(null), json!(0), json!(0)),
        json!({ "success": true }),
    ] {
        assert_eq!(
            check_empty(&refused).unwrap_err().code,
            "STORE_NOT_EMPTY",
            "{refused}"
        );
    }
}

#[test]
fn a_missing_binary_is_refused_before_any_instance() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(
        check_binary(&dir.path().join("absent")).unwrap_err().code,
        "UMBEL_NOT_FOUND"
    );
    assert_eq!(
        check_binary(dir.path()).unwrap_err().code,
        "UMBEL_NOT_FOUND"
    );
}

#[test]
fn the_cli_refuses_flags_that_do_not_go_together_before_reading_anything() {
    // No dataset and no binary exist at these paths: the options are refused first.
    for (args, code) in [
        (
            vec![
                "run",
                "--dataset",
                "longmemeval-s",
                "--umbel",
                "/invented/u",
                "--show-failures",
            ],
            "FLAG_NOT_APPLICABLE",
        ),
        (
            vec![
                "run",
                "--dataset",
                "longmemeval-s",
                "--umbel",
                "/invented/u",
                "--split",
                "held-out",
                "--max-questions",
                "2",
            ],
            "FLAG_NOT_APPLICABLE",
        ),
        (
            vec![
                "run",
                "--dataset",
                "longmemeval-s",
                "--umbel",
                "/invented/u",
            ],
            "UMBEL_NOT_FOUND",
        ),
        (
            vec![
                "run",
                "--dataset",
                "longmemeval-s",
                "--workspace",
                "/invented/ws",
                "--umbel",
                "/invented/u",
            ],
            "USAGE_INVALID",
        ),
        (
            vec![
                "run",
                "--dataset",
                "longmemeval-s",
                "--umbel",
                "/invented/u",
                "--model",
                "potion-base-8m",
            ],
            "FLAG_NOT_APPLICABLE",
        ),
        (
            vec![
                "run",
                "--dataset",
                "perspectrum",
                "--umbel",
                "/invented/u",
                "--model",
                "potion-base-8m",
            ],
            "FLAG_NOT_APPLICABLE",
        ),
        (
            vec![
                "run",
                "--dataset",
                "tapaco-en",
                "--umbel",
                "/invented/u",
                "--model",
                "invented",
            ],
            "MODEL_UNKNOWN",
        ),
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_umbel-bench"))
            .args(&args)
            .output()
            .unwrap();
        let body: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert!(!output.status.success(), "{args:?}");
        assert_eq!(body["error"]["code"], code, "{args:?}: {body}");
    }
}
