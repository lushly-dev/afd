//! P6-D4's pin on how Tauri refuses `store_open` (phase 6 specification, 11d's deviation (15), as amended for
//! [#3551](https://github.com/lushly-dev/afd/issues/3551)). The shell boots on IndexedDB only when the app's handler
//! does not register `store_open`, and shows a notice in place of the kernel for any other refusal that carries no code
//! of the store's. It tells the two apart by Tauri's exact words, so this test asks Tauri's IPC on its mock runtime,
//! with the app's own configuration, capability and manifest, for each refusal, and requires the words
//! `store-open-refusals.json` lists: `test:store`'s P6-D8 case reads the same file and checks the boot's outcome for
//! each. An upgrade of Tauri that changes a wording fails here and is reviewed.
//!
//! - **Missing, so IndexedDB.** A command the ACL lets through and the handler does not register: `Command store_open
//!   not found`.
//! - **Refused, so the notice.** A debug build's ACL refusal of a command the app's manifest does not name,
//!   `store_open not allowed. Command not found`, which reads the same whether the handler registers it or not. A
//!   capability that does not grant `store_open` to the webview (here, a window other than `main`). And a release
//!   build's ACL refusal, `Command store_open not allowed by ACL`, which reads the same for each of those; a test
//!   runs a debug build, so that wording is pinned in Tauri's source.
//!
//! The IPC answers are a debug build's: a release build answers each with its one ACL refusal, so the file is
//! compiled for debug builds alone.
#![cfg(debug_assertions)]

use serde_json::{Value, json};
use std::borrow::Cow;
use std::path::PathBuf;
use std::process::Command;
use tauri::WebviewWindowBuilder;
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, get_ipc_response, mock_builder};

fn empty() -> tauri::http::Response<Cow<'static, [u8]>> {
    tauri::http::Response::new(Cow::Borrowed(&[][..]))
}

fn cases() -> Value {
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/store-open-refusals.json"
    ))
    .expect("store-open-refusals.json");
    serde_json::from_str(&text).expect("store-open-refusals.json is JSON")
}

fn case(cases: &Value, name: &str) -> String {
    cases["refusals"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == name)
        .and_then(|case| case["text"].as_str())
        .unwrap_or_else(|| panic!("store-open-refusals.json has no {name}"))
        .to_owned()
}

fn tauri_source() -> PathBuf {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let output = Command::new(cargo)
        .args([
            "metadata",
            "--format-version",
            "1",
            "--locked",
            "--manifest-path",
        ])
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml"))
        .output()
        .expect("cargo metadata");
    assert!(output.status.success(), "cargo metadata failed");
    let metadata: Value = serde_json::from_slice(&output.stdout).unwrap();
    let tauri = metadata["packages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|package| package["name"] == "tauri")
        .expect("tauri in the graph");
    PathBuf::from(tauri["manifest_path"].as_str().unwrap())
        .parent()
        .unwrap()
        .join("src")
}

#[test]
fn p6_d4_tauri_refuses_a_missing_store_open_and_a_refused_one_in_the_words_the_boot_reads() {
    let cases = cases();
    // The app's configuration, capabilities and manifest, with no command registered: every command the ACL lets
    // through is one the handler lacks.
    let app = mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol("loam", |_, _| empty())
        .register_uri_scheme_protocol("loam-sandbox", |_, _| empty())
        .register_uri_scheme_protocol("loam-host", |_, _| empty())
        .build(tauri::generate_context!("tauri.conf.json", test = true))
        .expect("a mock app");
    let main = WebviewWindowBuilder::new(&app, loam_desktop::MAIN, Default::default())
        .build()
        .expect("the main webview");
    let other = WebviewWindowBuilder::new(&app, "other", Default::default())
        .build()
        .expect("a webview no capability names");
    let call = |webview: &tauri::WebviewWindow<tauri::test::MockRuntime>, command: &str| {
        let mut headers = tauri::http::HeaderMap::new();
        let origin = loam_desktop::site::shell_origin();
        headers.insert("Origin", origin.parse().expect("a header value"));
        let refused = get_ipc_response(
            webview,
            tauri::webview::InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: origin.parse().expect("a URL"),
                body: InvokeBody::Json(json!({})),
                headers,
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .expect_err("refused");
        // As the webview receives it: the rejection's JSON value, a string.
        refused
            .as_str()
            .unwrap_or_else(|| panic!("{command}: a refusal that is not a string: {refused}"))
            .to_owned()
    };

    // Missing from the handler: granted to `main`, so the ACL lets it through.
    assert_eq!(call(&main, "store_open"), case(&cases, "unregistered"));
    // Missing from the manifest: the debug ACL's words, for a command the manifest does not name. `store_open` is in
    // this app's manifest, so another name stands for it; the boot reads the same template with `store_open`.
    let absent = call(&main, "not_a_command");
    assert_eq!(
        absent,
        case(&cases, "not-in-manifest").replace("store_open", "not_a_command")
    );
    // Not granted: the capability names only `main`.
    assert_eq!(call(&other, "store_open"), case(&cases, "not-granted"));

    // The release build's ACL refusal, which a debug test cannot reach: Tauri's source, read as `acl.rs` reads it.
    let webview = std::fs::read_to_string(tauri_source().join("webview/mod.rs")).unwrap();
    assert!(
        webview.contains(r#".reject(format!("Command {} not allowed by ACL", request.cmd));"#),
        "Tauri's release ACL refusal changed: read it and update store-open-refusals.json and the boot"
    );
    assert_eq!(
        case(&cases, "release-acl"),
        "Command store_open not allowed by ACL"
    );
}
