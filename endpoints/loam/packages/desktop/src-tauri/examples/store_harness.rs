//! P6-D8's harness (phase 6 specification, 10.5, "Conformance and tests"): the Rust store's own request handlers,
//! on their own thread, served over stdio, one JSON line each, so `test:store` runs `DesktopStoreAdapter` and
//! `DesktopJournalSink` against the real store in Node. Test-only: `cargo build --example store_harness`; the
//! release binary has no harness mode.
//!
//!   store_harness <store dir>
//!
//! In: `{ "id": n, "command": "store_open" | "store_read" | "store_write" | "store_move", "body": {...} }`, or
//! `{ "id": n, "pageLoad": true }` for the main webview's page-load event. Out: `{ "id": n, "ok": value }` or
//! `{ "id": n, "error": value }`, the error exactly as the command answers it over IPC. It takes `store.lock`, as the
//! app does, and makes no automatic backup, which the app's default mode alone does.
use loam_desktop::store::{self, Command, StoreLock};
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::path::PathBuf;

fn main() {
    let Some(dir) = std::env::args_os().nth(1).map(PathBuf::from) else {
        eprintln!("usage: store_harness <store dir>");
        std::process::exit(2);
    };
    let lock = StoreLock::acquire(&dir);
    let handle = match &lock {
        Ok(_) => store::start(&dir, false, false),
        Err(code) => store::StoreHandle::failed(code),
    };
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(&line) {
            Ok(request) => request,
            Err(error) => {
                eprintln!("store_harness: a line that is not JSON ({error})");
                continue;
            }
        };
        let id = request["id"].clone();
        let answer = if request["pageLoad"] == json!(true) {
            handle.page_started();
            json!({ "id": id, "ok": null })
        } else {
            match request["command"].as_str().and_then(Command::parse) {
                Some(command) => {
                    let body = serde_json::to_vec(&request["body"]).unwrap_or_default();
                    match handle.call_blocking(command, body) {
                        Ok(value) => json!({ "id": id, "ok": value }),
                        Err(error) => json!({ "id": id, "error": error.to_value() }),
                    }
                }
                None => json!({ "id": id, "error": "UNKNOWN_COMMAND" }),
            }
        };
        let mut out = stdout.lock();
        if writeln!(out, "{answer}")
            .and_then(|()| out.flush())
            .is_err()
        {
            break;
        }
    }
    handle.close();
    drop(lock);
}
