//! `umbel-first-party --version`, `umbel-hook` version parity, and `serverInfo` identity
//! (first-hosted-release.spec.md section 2; phase 7 spec section 2.1, D261, D262).

use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

use crate::support::binary::{BIN, scrub};

#[test]
fn version_flags_report_first_party_name_and_crate_version() {
    let expected = format!("umbel-first-party {}", env!("CARGO_PKG_VERSION"));
    for flag in ["--version", "-V"] {
        let output = Command::new(BIN)
            .arg(flag)
            .output()
            .expect("spawn umbel-first-party");
        assert!(
            output.status.success(),
            "{flag} exited with {:?}: {}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout).expect("utf-8 stdout");
        assert_eq!(stdout.trim(), expected, "for {flag}");
        assert!(
            output.stderr.is_empty(),
            "unexpected stderr for {flag}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn umbel_hook_cargo_version_matches_first_party() {
    let hook_manifest_path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../adapters/hook/Cargo.toml");
    let hook_manifest: toml::Value = toml::from_str(
        &std::fs::read_to_string(&hook_manifest_path).expect("read hook Cargo.toml"),
    )
    .expect("parse hook Cargo.toml");
    let hook_version = hook_manifest["package"]["version"]
        .as_str()
        .expect("umbel-hook package.version");
    assert_eq!(
        hook_version,
        env!("CARGO_PKG_VERSION"),
        "umbel-hook Cargo version must match umbel-first-party (D261)"
    );
}

#[test]
fn server_info_names_first_party_and_its_version() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let ws = tmp.path().join("ws");
    let mut cmd = Command::new(BIN);
    scrub(&mut cmd);
    let mut child = cmd
        .arg("--workspace")
        .arg(&ws)
        .args(["serve", "--stdio", "--init-if-empty"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn umbel-first-party serve");
    {
        let mut stdin = child.stdin.take().expect("stdin");
        let init = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "version-test", "version": "0" },
            }
        });
        writeln!(stdin, "{init}").expect("write initialize");
        stdin.flush().expect("flush");
    }
    let output = child.wait_with_output().expect("wait");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8(output.stdout).expect("utf-8");
    let reply: Value =
        serde_json::from_str(stdout.lines().next().expect("initialize reply")).expect("json");
    assert_eq!(reply["result"]["serverInfo"]["name"], "umbel-first-party");
    assert_eq!(
        reply["result"]["serverInfo"]["version"],
        env!("CARGO_PKG_VERSION")
    );
    assert!(ws.join("umbel.toml").is_file());
}

#[test]
fn plugin_new_from_first_party_pins_its_release_tag_outside_a_workspace() {
    let empty = tempfile::tempdir().expect("tempdir");
    let target = empty.path().join("fpnotes");
    let mut cmd = Command::new(BIN);
    scrub(&mut cmd);
    let output = cmd
        .current_dir(empty.path())
        .args([
            "plugin",
            "new",
            "kind=compiled",
            "id=fpnotes",
            &format!("dir={}", target.display()),
        ])
        .output()
        .expect("run umbel-first-party plugin new");
    assert!(
        output.status.success(),
        "stdout: {}\nstderr: {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let expected_tag = format!("umbel-v{}", env!("CARGO_PKG_VERSION"));
    let cargo: toml::Value = toml::from_str(
        &std::fs::read_to_string(target.join("Cargo.toml")).expect("read Cargo.toml"),
    )
    .expect("parse Cargo.toml");
    assert_eq!(
        cargo["dependencies"]["umbel-sdk"]["tag"].as_str(),
        Some(expected_tag.as_str())
    );
    let host_main =
        std::fs::read_to_string(target.join("host/src/main.rs")).expect("read host/src/main.rs");
    assert!(
        host_main.contains(&format!(".with_release_tag(\"{expected_tag}\")")),
        "generated host must carry forward first-party's release tag: {host_main}"
    );
}
