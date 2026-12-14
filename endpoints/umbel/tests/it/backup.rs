//! Live-backup reporting, strict `requireQuiet: true`, copy ordering, unjournaled-change counting,
//! restore cross-check, and shared-deployment behavior (D270, #4251; `docs/live-backup.spec.md`
//! tests 1–4 and 6–9; tests 5–6 unit tests live in `umbel-store-embedded::state::presence`).

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::time::{Duration, Instant};

use afd::{Actor, ActorKind, CommandResult, fixed_clock};
use serde_json::{Value, json};
use umbel::plugins::sdk;
use umbel::testkit::{BackupHookPoint, set_backup_hook};
use umbel::{Host, HostBuilder, JournalPolicies, JournalPolicy};
use umbel_store_embedded::state::{
    ServerPresence, acquire_single_serve_guard, probe_servers, set_probe_shared_lock_hook,
    try_lock_no_single_serve,
};

use crate::support;
use crate::support::memory::{MemoryProbe, NOW as MEM_NOW, config as memory_config};
use crate::support::store::{ALLOW_ALL, StoreProbe, config as store_config};
use crate::support::{Scripted, agent, call, cli_with, needs_approval};

const T0: i64 = 1_767_225_600_000; // 2026-01-01T00:00:00Z

/// RAII cleaner that clears every per-`state_dir` backup/probe hook on drop.
struct ScopedHooks {
    state_dir: PathBuf,
}

impl ScopedHooks {
    fn for_workspace(workspace: &Path) -> Self {
        let state_dir = workspace.join("state");
        clear_hooks(&state_dir);
        Self { state_dir }
    }

    fn set(&self, point: BackupHookPoint, hook: Option<umbel::testkit::BackupHook>) {
        set_backup_hook(&self.state_dir, point, hook);
    }

    fn set_probe_shared_lock(&self, hook: Option<umbel_store_embedded::state::PresenceHook>) {
        set_probe_shared_lock_hook(&self.state_dir, hook);
    }

    fn clear(&self) {
        clear_hooks(&self.state_dir);
    }
}

impl Drop for ScopedHooks {
    fn drop(&mut self) {
        clear_hooks(&self.state_dir);
    }
}

fn clear_hooks(state_dir: &Path) {
    set_backup_hook(state_dir, BackupHookPoint::AfterStartProbe, None);
    set_backup_hook(state_dir, BackupHookPoint::BeforeCutCopy, None);
    set_backup_hook(state_dir, BackupHookPoint::AfterCut, None);
    set_backup_hook(state_dir, BackupHookPoint::AfterStores, None);
    set_probe_shared_lock_hook(state_dir, None);
}

fn human() -> Actor {
    Actor::new(ActorKind::Human).with_id("local")
}

fn ada() -> Actor {
    Actor::new(ActorKind::Human).with_id("ada")
}

/// A real `umbel serve --http` child process that is always terminated and reaped on drop.
struct ServeChild {
    child: Child,
}

impl ServeChild {
    fn spawn(workspace: &Path) -> Self {
        let bin = env!("CARGO_BIN_EXE_umbel");
        let mut child = Command::new(bin)
            .current_dir(workspace)
            .env("UMBEL_WORKSPACE", workspace)
            .args(["serve", "--http", "--bind", "127.0.0.1:0", "--print-token"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn umbel serve --http");

        let stderr = child.stderr.take().expect("stderr piped");
        let stdout = child.stdout.take().expect("stdout piped");

        // Wait for the listening line on stderr and token on stdout so the server is fully
        // admitted and holding `SingleServeGuard` + its presence lock file.
        let mut err_reader = BufReader::new(stderr);
        let mut line = String::new();
        let read_err = err_reader.read_line(&mut line).expect("read stderr line");
        assert!(
            read_err > 0 && line.contains("http://127.0.0.1:"),
            "unexpected serve stderr: {line:?}"
        );
        let mut out_reader = BufReader::new(stdout);
        let mut token = String::new();
        let read_out = out_reader.read_line(&mut token).expect("read stdout token");
        assert!(read_out > 0 && token.trim().len() == 64, "token: {token:?}");

        // Wait briefly for presence file to be visible (it is created before listening).
        let state_dir = workspace.join("state");
        let deadline = Instant::now() + Duration::from_secs(5);
        while probe_servers(&state_dir) != ServerPresence::Running(1) {
            assert!(
                Instant::now() < deadline,
                "serve --http did not register presence lock in time: {:?}",
                probe_servers(&state_dir)
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        Self { child }
    }

    fn stop(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for ServeChild {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn run_umbel_bin(workspace: &Path, args: &[&str]) -> (i32, Value) {
    let bin = env!("CARGO_BIN_EXE_umbel");
    let output = Command::new(bin)
        .current_dir(workspace)
        .env("UMBEL_WORKSPACE", workspace)
        .args(args)
        .output()
        .expect("run umbel binary");
    let code = output.status.code().unwrap_or(-1);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let json: Value = serde_json::from_str(&stdout).unwrap_or_else(|err| {
        panic!("umbel {args:?} did not print JSON ({err}): stdout={stdout:?} stderr={stderr:?}")
    });
    (code, json)
}

fn store_host(dir: &Path, clock: i64) -> Host {
    HostBuilder::open(dir)
        .unwrap()
        .with_compiled(sdk(StoreProbe::new()))
        .with_clock(fixed_clock(clock))
        .seal()
        .unwrap()
}

async fn put_doc(host: &Host, space: &str, id: &str, text: &str) -> CommandResult<Value> {
    let mut args = json!({
        "op": "doc-put",
        "args": { "id": id, "text": text, "access": ["space"] }
    });
    if space != "main" {
        args["space"] = json!(space);
    }
    let outcome = call(host, agent("writer"), "sp-write", args).await;
    assert!(outcome.success, "{outcome:?}");
    outcome
}

fn warning_codes(body: &Value) -> Vec<&str> {
    body["warnings"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|w| w["code"].as_str())
        .collect()
}

fn warning_message<'a>(body: &'a Value, code: &str) -> &'a str {
    body["warnings"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|w| w["code"].as_str() == Some(code))
        .and_then(|w| w["message"].as_str())
        .unwrap_or_else(|| panic!("missing warning {code} in {body}"))
}

// ── Test 1: Server running ─────────────────────────────────────────────────────────────────────

#[cfg(feature = "cli")]
#[tokio::test]
async fn test_1_server_running_reports_live_and_strict_mode_and_migrate_refuse() {
    let dir = support::workspace(&store_config("", "", ALLOW_ALL));
    let host = store_host(dir.path(), T0);
    put_doc(&host, "main", "notes/seed", "disposable seed doc").await;
    drop(host);
    // Replace umbel.toml with a stock-binary config (no compiled test fixture plugin `sp`) while
    // keeping the seeded `main` store and journal intact for the real `umbel serve --http` child.
    std::fs::write(
        dir.path().join("umbel.toml"),
        "config_version = 10\ndefault_space = \"main\"\n\n[spaces.main]\ntitle = \"Main\"\n",
    )
    .unwrap();

    // Start a real `umbel serve --http` child on the disposable workspace.
    let server = ServeChild::spawn(dir.path());

    // 1. `workspace backup` succeeds, reports running=1 at start/end, warns without "during",
    //    and keeps workspace-backup.v1 manifest unchanged (no `live` key).
    let (code, ws_body) = run_umbel_bin(dir.path(), &["workspace", "backup", "path=backups/live"]);
    assert_eq!(code, 0, "{ws_body}");
    assert_eq!(ws_body["success"], json!(true), "{ws_body}");
    assert_eq!(
        ws_body["data"]["live"]["servers"]["atStart"],
        json!({ "state": "running", "count": 1 }),
        "{ws_body}"
    );
    assert_eq!(
        ws_body["data"]["live"]["servers"]["atEnd"],
        json!({ "state": "running", "count": 1 }),
        "{ws_body}"
    );
    let warn_msg = warning_message(&ws_body, "BACKUP_SERVERS_RUNNING");
    assert!(
        !warn_msg.to_ascii_lowercase().contains("during"),
        "BACKUP_SERVERS_RUNNING must never say 'during': {warn_msg}"
    );
    let ws_manifest: Value = serde_json::from_slice(
        &std::fs::read(dir.path().join("backups/live/manifest.json")).unwrap(),
    )
    .unwrap();
    assert!(
        ws_manifest.get("live").is_none(),
        "workspace-backup.v1 manifest must remain unchanged: {ws_manifest}"
    );
    crate::schemas::validator("workspace-backup.v1")
        .validate(&ws_manifest)
        .expect("workspace-backup.v1 schema validation");

    // 2. `store backup` succeeds, reports running=1 at start/end with NO `unjournaled` key, warns
    //    without "during", and keeps space-archive.v1 manifest unchanged (no `live` key).
    let (code, st_body) = run_umbel_bin(
        dir.path(),
        &["store", "backup", "space=main", "path=backups/live-store"],
    );
    assert_eq!(code, 0, "{st_body}");
    assert_eq!(st_body["success"], json!(true), "{st_body}");
    assert_eq!(
        st_body["data"]["live"]["servers"]["atStart"],
        json!({ "state": "running", "count": 1 }),
        "{st_body}"
    );
    assert_eq!(
        st_body["data"]["live"]["servers"]["atEnd"],
        json!({ "state": "running", "count": 1 }),
        "{st_body}"
    );
    assert!(
        st_body["data"]["live"].get("unjournaled").is_none(),
        "store-backup must not emit unjournaled: {st_body}"
    );
    let st_warn = warning_message(&st_body, "BACKUP_SERVERS_RUNNING");
    assert!(
        !st_warn.to_ascii_lowercase().contains("during"),
        "store-backup BACKUP_SERVERS_RUNNING must never say 'during': {st_warn}"
    );
    let st_manifest: Value = serde_json::from_slice(
        &std::fs::read(dir.path().join("backups/live-store/manifest.json")).unwrap(),
    )
    .unwrap();
    assert!(
        st_manifest.get("live").is_none(),
        "space-archive.v1 manifest must remain unchanged: {st_manifest}"
    );
    crate::schemas::validator("space-archive.v1")
        .validate(&st_manifest)
        .expect("space-archive.v1 schema validation");

    // 3. `requireQuiet=true` refuses both with retryable `WORKSPACE_LIVE` and leaves no directory.
    let (code, strict_ws) = run_umbel_bin(
        dir.path(),
        &[
            "workspace",
            "backup",
            "path=backups/strict-ws",
            "requireQuiet=true",
        ],
    );
    assert_ne!(code, 0, "{strict_ws}");
    assert_eq!(strict_ws["error"]["code"], "WORKSPACE_LIVE", "{strict_ws}");
    assert_eq!(strict_ws["error"]["retryable"], json!(true), "{strict_ws}");
    assert!(
        !dir.path().join("backups/strict-ws").exists(),
        "refused strict workspace backup must leave no directory"
    );

    let (code, strict_st) = run_umbel_bin(
        dir.path(),
        &[
            "store",
            "backup",
            "space=main",
            "path=backups/strict-store",
            "requireQuiet=true",
        ],
    );
    assert_ne!(code, 0, "{strict_st}");
    assert_eq!(strict_st["error"]["code"], "WORKSPACE_LIVE", "{strict_st}");
    assert_eq!(strict_st["error"]["retryable"], json!(true), "{strict_st}");
    assert!(
        !dir.path().join("backups/strict-store").exists(),
        "refused strict store backup must leave no directory"
    );

    // 4. `workspace migrate` on a current workspace with nothing to migrate still succeeds with
    //    `backup: null` before calling backup.
    let (code, noop_mig) = run_umbel_bin(
        dir.path(),
        &["workspace", "migrate", "backup=backups/migrate-noop"],
    );
    assert_eq!(code, 0, "{noop_mig}");
    assert_eq!(noop_mig["data"]["backup"], Value::Null, "{noop_mig}");
    assert!(!dir.path().join("backups/migrate-noop").exists());

    // 5. `workspace migrate` on a `config_version = 10` workspace carrying a retired v0 cursor
    //    file (named by its 64-hex cursor key) refuses with retryable `WORKSPACE_LIVE`, leaves the
    //    cursor unchanged, and leaves no backup directory.
    let cursors_dir = dir.path().join("state/spaces/main/cursors");
    std::fs::create_dir_all(&cursors_dir).unwrap();
    let v0_cursor_path = cursors_dir.join(format!("{}.json", "a".repeat(64)));
    let v0_cursor_bytes = serde_json::to_vec_pretty(&json!({
        "version": 0,
        "actor": { "kind": "agent", "id": "reader" },
        "consumer": "reader",
        "cursor": "v0:main:0",
        "updatedAt": "2026-01-01T00:00:00Z"
    }))
    .unwrap();
    std::fs::write(&v0_cursor_path, &v0_cursor_bytes).unwrap();

    let (code, live_mig) = run_umbel_bin(
        dir.path(),
        &["workspace", "migrate", "backup=backups/migrate-live"],
    );
    assert_ne!(code, 0, "{live_mig}");
    assert_eq!(live_mig["error"]["code"], "WORKSPACE_LIVE", "{live_mig}");
    assert_eq!(live_mig["error"]["retryable"], json!(true), "{live_mig}");
    assert!(
        !dir.path().join("backups/migrate-live").exists(),
        "refused live workspace migrate must leave no backup directory"
    );
    assert_eq!(
        std::fs::read(&v0_cursor_path).unwrap(),
        v0_cursor_bytes,
        "refused migration must leave v0 cursor file unchanged"
    );

    // 6. Once the server stops, strict backups and migration succeed cleanly.
    server.stop();
    // Stale presence file (since `kill` terminated the child abruptly) counts as `none`!
    assert_eq!(
        probe_servers(&dir.path().join("state")),
        ServerPresence::None
    );

    let (code, quiet_ws) = run_umbel_bin(
        dir.path(),
        &[
            "workspace",
            "backup",
            "path=backups/quiet-ws",
            "requireQuiet=true",
        ],
    );
    assert_eq!(code, 0, "{quiet_ws}");
    assert_eq!(
        quiet_ws["data"]["live"]["servers"]["atStart"],
        json!({ "state": "none" })
    );
    assert_eq!(
        quiet_ws["data"]["live"]["servers"]["atEnd"],
        json!({ "state": "none" })
    );
    assert_eq!(quiet_ws["data"]["live"]["unjournaled"], json!({}));
    assert!(!warning_codes(&quiet_ws).contains(&"BACKUP_SERVERS_RUNNING"));

    let (code, quiet_st) = run_umbel_bin(
        dir.path(),
        &[
            "store",
            "backup",
            "space=main",
            "path=backups/quiet-store",
            "requireQuiet=true",
        ],
    );
    assert_eq!(code, 0, "{quiet_st}");
    assert_eq!(
        quiet_st["data"]["live"]["servers"]["atStart"],
        json!({ "state": "none" })
    );
    assert_eq!(
        quiet_st["data"]["live"]["servers"]["atEnd"],
        json!({ "state": "none" })
    );

    let (code, quiet_mig) = run_umbel_bin(
        dir.path(),
        &["workspace", "migrate", "backup=backups/migrate-quiet"],
    );
    assert_eq!(code, 0, "{quiet_mig}");
    assert_eq!(quiet_mig["success"], json!(true), "{quiet_mig}");
}

// ── Test 2: Unjournaled writes ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_2_unjournaled_writes_counted_and_refused_in_strict_mode() {
    // 2a–2c: pre-H0 write is 0; AfterCut CLI document write counts as 1; requireQuiet refuses and
    // removes directory.
    {
        let dir = support::workspace(&store_config("", "", ALLOW_ALL));
        let host = store_host(dir.path(), T0);
        put_doc(&host, "main", "notes/before-h0", "before H0").await;
        let hooks = ScopedHooks::for_workspace(dir.path());

        // Baseline: write before H0 -> unjournaled = {}
        let clean = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/clean" }),
        )
        .await;
        assert!(clean.success, "{clean:?}");
        let clean_data = clean.data.unwrap();
        assert_eq!(clean_data["live"]["unjournaled"], json!({}));
        assert_eq!(
            clean_data["live"]["servers"]["atStart"],
            json!({ "state": "none" })
        );
        assert_eq!(
            clean_data["live"]["servers"]["atEnd"],
            json!({ "state": "none" })
        );

        // Hook after C writes 1 document through the host (CLI writer, no server running).
        let ws_path = dir.path().to_path_buf();
        let counter = Arc::new(AtomicUsize::new(0));
        let counter_hook = Arc::clone(&counter);
        hooks.set(
            BackupHookPoint::AfterCut,
            Some(Arc::new(move || {
                let n = counter_hook.fetch_add(1, Ordering::SeqCst);
                let p = ws_path.clone();
                std::thread::spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    rt.block_on(async move {
                        let h = store_host(&p, T0);
                        put_doc(&h, "main", &format!("notes/after-cut-{n}"), "cli write").await;
                    });
                })
                .join()
                .unwrap();
            })),
        );

        let live = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/after-cut" }),
        )
        .await;
        assert!(live.success, "{live:?}");
        let live_data = live.data.unwrap();
        assert_eq!(
            live_data["live"]["unjournaled"],
            json!({ "main": { "documents": 1 } }),
            "{live_data}"
        );
        assert!(
            live.warnings
                .as_ref()
                .is_some_and(|w| w.iter().any(|x| x.code == "BACKUP_CHANGES_UNJOURNALED")),
            "expected BACKUP_CHANGES_UNJOURNALED warning: {:?}",
            live.warnings
        );

        // With requireQuiet: true, fails with retryable WORKSPACE_LIVE and removes its directory.
        let refused = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/after-cut-strict", "requireQuiet": true }),
        )
        .await;
        assert!(!refused.success, "{refused:?}");
        let err = refused.error.unwrap();
        assert_eq!(err.code, "WORKSPACE_LIVE");
        assert_eq!(err.retryable, Some(true));
        assert!(
            !dir.path().join("backups/after-cut-strict").exists(),
            "requireQuiet failure at end must remove backup directory"
        );
        hooks.clear();
    }

    // 2d: Write committed between H0 and C whose journal append is held on workspace.lock until
    // the cut finishes -> counted as unjournaled = 1.
    {
        let dir = support::workspace(&store_config("", "", ALLOW_ALL));
        let host = store_host(dir.path(), T0);
        put_doc(&host, "main", "notes/base", "base").await;
        let hooks = ScopedHooks::for_workspace(dir.path());
        let db_path = dir.path().join("state/spaces/main/store/store.sqlite3");
        let base_head = umbel_store_embedded::read_changes_head_readonly(&db_path, 5000).unwrap();

        let ws_path = dir.path().to_path_buf();
        let db_for_hook = db_path.clone();
        let writer_handle: Arc<Mutex<Option<std::thread::JoinHandle<()>>>> =
            Arc::new(Mutex::new(None));
        let handle_slot = Arc::clone(&writer_handle);
        hooks.set(
            BackupHookPoint::BeforeCutCopy,
            Some(Arc::new(move || {
                // Spawn writer while cut holds workspace.lock(). The writer commits its SQLite
                // store write immediately, then blocks on workspace.lock() when appending to the
                // journal until the cut releases the lock!
                let p = ws_path.clone();
                let jh = std::thread::spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    rt.block_on(async move {
                        let h = store_host(&p, T0);
                        put_doc(&h, "main", "notes/held-append", "between H0 and C").await;
                    });
                });
                // Wait until the store write has committed to SQLite (head advanced) before
                // letting the cut copy journal.jsonl (which still lacks this write's entry).
                let deadline = Instant::now() + Duration::from_secs(5);
                while umbel_store_embedded::read_changes_head_readonly(&db_for_hook, 5000).unwrap()
                    <= base_head
                {
                    assert!(
                        Instant::now() < deadline,
                        "store write did not commit while cut held workspace.lock()"
                    );
                    std::thread::sleep(Duration::from_millis(10));
                }
                *handle_slot.lock().unwrap() = Some(jh);
            })),
        );

        let result = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/held-append" }),
        )
        .await;
        hooks.clear();
        if let Some(jh) = writer_handle.lock().unwrap().take() {
            jh.join().unwrap();
        }
        assert!(result.success, "{result:?}");
        assert_eq!(
            result.data.unwrap()["live"]["unjournaled"],
            json!({ "main": { "documents": 1 } })
        );
    }

    // 2e: D66 fail-open journal append drop during backup -> counted as unjournaled = 1.
    {
        let dir = support::workspace(&store_config(
            "\n[journal]\nlock_timeout_ms = 100\n",
            "",
            ALLOW_ALL,
        ));
        let host = store_host(dir.path(), T0);
        put_doc(&host, "main", "notes/seed", "seed").await;
        let hooks = ScopedHooks::for_workspace(dir.path());

        let ws_path = dir.path().to_path_buf();
        hooks.set(
            BackupHookPoint::AfterCut,
            Some(Arc::new(move || {
                // Hold the workspace lock so the host write's D66 journal append times out (100ms)
                // and drops, while the store write commits.
                let ws = umbel::Workspace::open(&ws_path).unwrap();
                let _lock = ws.lock().unwrap();
                let p = ws_path.clone();
                std::thread::spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    rt.block_on(async move {
                        let h = store_host(&p, T0);
                        put_doc(&h, "main", "notes/d66-dropped", "dropped journal").await;
                    });
                })
                .join()
                .unwrap();
            })),
        );

        let result = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/d66" }),
        )
        .await;
        hooks.clear();
        assert!(result.success, "{result:?}");
        assert_eq!(
            result.data.unwrap()["live"]["unjournaled"],
            json!({ "main": { "documents": 1 } })
        );
    }

    // 2f: Memory write after C counts as unjournaled["main"]["memory"] == 1.
    {
        let dir = support::workspace(&memory_config("", ""));
        let host = HostBuilder::open(dir.path())
            .unwrap()
            .with_compiled(sdk(MemoryProbe::new()))
            .with_clock(fixed_clock(MEM_NOW))
            .seal()
            .unwrap();
        let seed = call(
            &host,
            ada(),
            "mem-remember",
            json!({ "space": "main", "args": { "n": 1, "text": "seed memory" } }),
        )
        .await;
        assert!(seed.success, "{seed:?}");
        let hooks = ScopedHooks::for_workspace(dir.path());

        let ws_path = dir.path().to_path_buf();
        hooks.set(
            BackupHookPoint::AfterCut,
            Some(Arc::new(move || {
                let p = ws_path.clone();
                std::thread::spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    rt.block_on(async move {
                        let h = HostBuilder::open(&p)
                            .unwrap()
                            .with_compiled(sdk(MemoryProbe::new()))
                            .with_clock(fixed_clock(MEM_NOW))
                            .seal()
                            .unwrap();
                        let res = call(
                            &h,
                            ada(),
                            "mem-remember",
                            json!({ "space": "main", "args": { "n": 2, "text": "after cut memory" } }),
                        )
                        .await;
                        assert!(res.success, "{res:?}");
                    });
                })
                .join()
                .unwrap();
            })),
        );

        let result = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/mem" }),
        )
        .await;
        hooks.clear();
        assert!(result.success, "{result:?}");
        assert_eq!(
            result.data.unwrap()["live"]["unjournaled"],
            json!({ "main": { "memory": 1 } })
        );
    }

    // 2g: A space whose stores first appear after H0 has H0 = 0 and is checked in full.
    {
        let dir = support::workspace(&store_config("", "", ALLOW_ALL));
        let host = store_host(dir.path(), T0);
        put_doc(&host, "main", "notes/main-seed", "main only").await;
        assert!(
            !dir.path()
                .join("state/spaces/beta/store/store.sqlite3")
                .exists(),
            "beta space stores must not exist at H0"
        );
        let hooks = ScopedHooks::for_workspace(dir.path());

        let ws_path = dir.path().to_path_buf();
        hooks.set(
            BackupHookPoint::AfterCut,
            Some(Arc::new(move || {
                let p = ws_path.clone();
                std::thread::spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    rt.block_on(async move {
                        let h = store_host(&p, T0);
                        put_doc(&h, "beta", "notes/new-space-doc", "created after H0").await;
                    });
                })
                .join()
                .unwrap();
            })),
        );

        let result = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/new-space" }),
        )
        .await;
        hooks.clear();
        assert!(result.success, "{result:?}");
        assert_eq!(
            result.data.unwrap()["live"]["unjournaled"],
            json!({ "beta": { "documents": 1 } })
        );
    }
}

// ── Test 1b: store-backup end-of-run requireQuiet refusal removes directory ─────────────────────

#[cfg(feature = "cli")]
#[tokio::test]
async fn test_1b_store_backup_require_quiet_refuses_at_end_and_removes_dir() {
    let dir = support::workspace(&store_config("", "", ALLOW_ALL));
    let host = store_host(dir.path(), T0);
    put_doc(&host, "main", "notes/seed", "seed").await;
    let hooks = ScopedHooks::for_workspace(dir.path());

    // Keep the server guard alive until after `store-backup` finishes its `atEnd` probe.
    let held_guard: Arc<Mutex<Option<umbel_store_embedded::state::SingleServeGuard>>> =
        Arc::new(Mutex::new(None));
    let guard_slot = Arc::clone(&held_guard);
    let state_dir = dir.path().join("state");
    hooks.set(
        BackupHookPoint::AfterStores,
        Some(Arc::new(move || {
            let guard = acquire_single_serve_guard(&state_dir)
                .expect("start server before store-backup atEnd probe");
            *guard_slot.lock().unwrap() = Some(guard);
        })),
    );

    let out = cli_with(
        dir.path(),
        &[
            "call",
            "store-backup",
            "space=main",
            "path=backups/st-end-refused",
            "requireQuiet=true",
        ],
        Scripted::no_terminal(),
        |b| {
            b.with_compiled(sdk(StoreProbe::new()))
                .with_clock(fixed_clock(T0))
        },
    )
    .await;
    hooks.clear();
    drop(held_guard.lock().unwrap().take());

    assert_ne!(out.code, 0, "expected end-of-run refusal: {}", out.stdout);
    let json = out.json();
    assert_eq!(json["error"]["code"], "WORKSPACE_LIVE", "{json}");
    assert_eq!(json["error"]["retryable"], json!(true), "{json}");
    assert!(
        !dir.path().join("backups/st-end-refused").exists(),
        "end-of-run strict store-backup refusal must remove the archive directory"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn test_post_store_copies_skip_symlinks() {
    use std::os::unix::fs::symlink;

    // 1. Symlinked `state/journal.ahead.jsonl` and symlinked `state/shared/nonces.sqlite3` must
    //    be skipped, not followed into the backup archive.
    {
        let dir = support::workspace(&store_config("", "", ALLOW_ALL));
        let host = store_host(dir.path(), T0);
        put_doc(&host, "main", "notes/a", "hello").await;

        let outside = tempfile::tempdir().unwrap();
        let secret_ahead = outside.path().join("secret-ahead.txt");
        let secret_nonce = outside.path().join("secret-nonce.sqlite3");
        std::fs::write(&secret_ahead, "{\"kind\":\"intent\",\"secret\":true}\n").unwrap();
        std::fs::write(&secret_nonce, b"not-for-backup").unwrap();

        let state_dir = dir.path().join("state");
        std::fs::create_dir_all(state_dir.join("shared")).unwrap();
        symlink(&secret_ahead, state_dir.join("journal.ahead.jsonl")).unwrap();
        symlink(&secret_nonce, state_dir.join("shared/nonces.sqlite3")).unwrap();

        let result = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/no-symlink-leaf" }),
        )
        .await;
        assert!(result.success, "{result:?}");
        assert!(
            !dir.path()
                .join("backups/no-symlink-leaf/state/journal.ahead.jsonl")
                .exists(),
            "symlinked state/journal.ahead.jsonl must not be copied"
        );
        assert!(
            !dir.path()
                .join("backups/no-symlink-leaf/state/shared/nonces.sqlite3")
                .exists(),
            "symlinked state/shared/nonces.sqlite3 must not be copied"
        );
    }

    // 2. Symlinked `state/shared` directory itself must not be followed for post-store copies.
    {
        let dir = support::workspace(&store_config("", "", ALLOW_ALL));
        let host = store_host(dir.path(), T0);
        put_doc(&host, "main", "notes/b", "hello").await;

        let outside = tempfile::tempdir().unwrap();
        let outside_shared = outside.path().join("ext-shared");
        std::fs::create_dir_all(&outside_shared).unwrap();
        std::fs::write(outside_shared.join("nonces.sqlite3"), b"secret").unwrap();

        let state_shared = dir.path().join("state/shared");
        if state_shared.exists() {
            std::fs::remove_dir_all(&state_shared).unwrap();
        }
        symlink(&outside_shared, &state_shared).unwrap();

        let result = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/no-symlink-dir" }),
        )
        .await;
        assert!(result.success, "{result:?}");
        assert!(
            !dir.path()
                .join("backups/no-symlink-dir/state/shared/nonces.sqlite3")
                .exists(),
            "symlinked state/shared directory must not be traversed for post-store copies"
        );
    }
}

// ── Test 3: A server inside the window ─────────────────────────────────────────────────────────

#[tokio::test]
async fn test_3_server_inside_window_caught_by_unjournaled_count() {
    let dir = support::workspace(&store_config("", "", ALLOW_ALL));
    let host = store_host(dir.path(), T0);
    put_doc(&host, "main", "notes/seed", "seed").await;
    let hooks = ScopedHooks::for_workspace(dir.path());

    let ws_path = dir.path().to_path_buf();
    hooks.set(
        BackupHookPoint::AfterCut,
        Some(Arc::new(move || {
            // Start a server (acquiring the real single-serve guard and presence file) after
            // `atStart` and after C, verify presence is `Running(1)`, perform a write, and stop
            // cleanly before `atEnd`.
            let state_dir = ws_path.join("state");
            let serve_guard =
                acquire_single_serve_guard(&state_dir).expect("start server inside backup window");
            assert_eq!(probe_servers(&state_dir), ServerPresence::Running(1));
            let p = ws_path.clone();
            std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                rt.block_on(async move {
                    let h = store_host(&p, T0);
                    put_doc(&h, "main", "notes/mid-window", "server inside window").await;
                });
            })
            .join()
            .unwrap();
            drop(serve_guard);
            assert_eq!(probe_servers(&state_dir), ServerPresence::None);
        })),
    );

    let result = call(
        &host,
        human(),
        "workspace-backup",
        json!({ "path": "backups/window" }),
    )
    .await;
    hooks.clear();
    assert!(result.success, "{result:?}");
    let data = result.data.unwrap();
    assert_eq!(
        data["live"]["servers"]["atStart"],
        json!({ "state": "none" })
    );
    assert_eq!(data["live"]["servers"]["atEnd"], json!({ "state": "none" }));
    assert_eq!(
        data["live"]["unjournaled"],
        json!({ "main": { "documents": 1 } })
    );
    let codes: Vec<&str> = result
        .warnings
        .as_ref()
        .into_iter()
        .flatten()
        .map(|w| w.code.as_str())
        .collect();
    assert!(codes.contains(&"BACKUP_CHANGES_UNJOURNALED"), "{codes:?}");
    assert!(!codes.contains(&"BACKUP_SERVERS_RUNNING"), "{codes:?}");
}

// ── Test 4: No contention ──────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_4_no_contention_while_probe_holds_shared_lock() {
    let dir = support::workspace(&store_config("", "", ALLOW_ALL));
    let state_dir = dir.path().join("state");
    let serve_dir = state_dir.join("locks/serve");
    std::fs::create_dir_all(&serve_dir).unwrap();
    // Stale `.lock` file so `probe_servers` takes a shared lock on it and triggers the pause hook.
    std::fs::write(serve_dir.join("999999-stale.lock"), b"").unwrap();
    let hooks = ScopedHooks::for_workspace(dir.path());

    let entered = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let paused_once = Arc::new(AtomicBool::new(false));
    let entered_hook = Arc::clone(&entered);
    let release_hook = Arc::clone(&release);
    let paused_flag = Arc::clone(&paused_once);
    hooks.set_probe_shared_lock(Some(Arc::new(move || {
        if !paused_flag.swap(true, Ordering::SeqCst) {
            entered_hook.wait();
            release_hook.wait();
        }
    })));

    // Start backup #1 on a thread; its `atStart` probe pauses while holding the shared lock.
    let ws1 = dir.path().to_path_buf();
    let backup1 = std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let h = store_host(&ws1, T0);
            call(
                &h,
                human(),
                "workspace-backup",
                json!({ "path": "backups/concurrent-1" }),
            )
            .await
        })
    });

    // Wait until backup #1's probe holds the shared lock.
    entered.wait();

    // 1. A new `serve` guard starts cleanly while the probe holds its shared lock.
    let serve_guard = acquire_single_serve_guard(&state_dir)
        .expect("new serve must not contend with backup probe");
    drop(serve_guard);

    // 2. `store-move --state`'s exclusive single-serve lock succeeds cleanly.
    let move_guard = try_lock_no_single_serve(&state_dir)
        .expect("store-move --state guard must not contend with backup probe");
    drop(move_guard);

    // 3. A second concurrent backup runs and answers `none` while probe #1 holds its shared lock.
    let h2 = store_host(dir.path(), T0);
    let res2 = call(
        &h2,
        human(),
        "workspace-backup",
        json!({ "path": "backups/concurrent-2" }),
    )
    .await;
    assert!(res2.success, "{res2:?}");
    let d2 = res2.data.unwrap();
    assert_eq!(d2["live"]["servers"]["atStart"], json!({ "state": "none" }));
    assert_eq!(d2["live"]["servers"]["atEnd"], json!({ "state": "none" }));

    // Release probe #1 and verify backup #1 also answers `none`.
    release.wait();
    let res1 = backup1.join().unwrap();
    hooks.clear();
    assert!(res1.success, "{res1:?}");
    let d1 = res1.data.unwrap();
    assert_eq!(d1["live"]["servers"]["atStart"], json!({ "state": "none" }));
    assert_eq!(d1["live"]["servers"]["atEnd"], json!({ "state": "none" }));
}

// ── Test 6 (host integration): Unknown presence reported and refused in strict mode ───────────

#[tokio::test]
async fn test_6_unknown_presence_reported_and_refused_in_strict_mode() {
    let dir = support::workspace(&store_config("", "", ALLOW_ALL));
    let host = store_host(dir.path(), T0);
    put_doc(&host, "main", "notes/seed", "seed").await;

    // A directory entry inside `state/locks/serve/` makes the probe fail closed to `unknown`.
    std::fs::create_dir_all(dir.path().join("state/locks/serve/bad-dir")).unwrap();

    let ws_res = call(
        &host,
        human(),
        "workspace-backup",
        json!({ "path": "backups/unknown-ws" }),
    )
    .await;
    assert!(ws_res.success, "{ws_res:?}");
    let ws_data = ws_res.data.unwrap();
    assert_eq!(ws_data["live"]["servers"]["atStart"]["state"], "unknown");
    assert!(ws_data["live"]["servers"]["atStart"]["reason"].is_string());
    assert!(
        ws_res
            .warnings
            .as_ref()
            .is_some_and(|w| w.iter().any(|x| x.code == "BACKUP_PRESENCE_UNKNOWN"))
    );

    let st_run = cli_with(
        dir.path(),
        &[
            "call",
            "store-backup",
            "space=main",
            "path=backups/unknown-st",
        ],
        Scripted::no_terminal(),
        |b| {
            b.with_compiled(sdk(StoreProbe::new()))
                .with_clock(fixed_clock(T0))
        },
    )
    .await;
    assert_eq!(st_run.code, 0, "{}", st_run.stdout);
    let st_json = st_run.json();
    assert_eq!(
        st_json["data"]["live"]["servers"]["atStart"]["state"],
        "unknown"
    );
    assert!(warning_codes(&st_json).contains(&"BACKUP_PRESENCE_UNKNOWN"));

    // Strict mode refuses both with retryable WORKSPACE_LIVE and leaves no directory.
    let ws_strict = call(
        &host,
        human(),
        "workspace-backup",
        json!({ "path": "backups/unknown-ws-strict", "requireQuiet": true }),
    )
    .await;
    assert!(!ws_strict.success);
    assert_eq!(ws_strict.error.as_ref().unwrap().code, "WORKSPACE_LIVE");
    assert_eq!(ws_strict.error.as_ref().unwrap().retryable, Some(true));
    assert!(!dir.path().join("backups/unknown-ws-strict").exists());

    let st_strict = cli_with(
        dir.path(),
        &[
            "call",
            "store-backup",
            "space=main",
            "path=backups/unknown-st-strict",
            "requireQuiet=true",
        ],
        Scripted::no_terminal(),
        |b| {
            b.with_compiled(sdk(StoreProbe::new()))
                .with_clock(fixed_clock(T0))
        },
    )
    .await;
    assert_ne!(st_strict.code, 0, "{}", st_strict.stdout);
    let st_strict_json = st_strict.json();
    assert_eq!(st_strict_json["error"]["code"], "WORKSPACE_LIVE");
    assert_eq!(st_strict_json["error"]["retryable"], json!(true));
    assert!(!dir.path().join("backups/unknown-st-strict").exists());
}

// ── Test 7: Copy order, ahead trimming, nonces, and partial last line ──────────────────────────

fn hosted_store_config() -> String {
    r#"config_version = 10
default_space = "main"

[principal]
local_id = "corp/ada"

[http]
public_url = "https://umbel.example.com/mcp"
allowed_hosts = ["umbel.example.com"]

[auth]
mode = "oauth"

[auth.namespaces.corp]

[auth.issuers.as]
issuer = "https://as.example.com"
namespace = "corp"

[spaces.main]
title = "Main"

[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["sp"]

[plugins.sp.grants.content_write]
allow = ["main/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*"]
[plugins.sp.grants.records_write]
allow = ["main"]
[plugins.sp.grants.index_write]
allow = ["main"]
[plugins.sp.grants.graph_write]
allow = ["main"]
"#
    .to_owned()
}

#[tokio::test]
async fn test_7_copy_order_ahead_trimming_nonces_and_partial_line() {
    // 7a, 7b, 7d: required calls before L (AfterCut) and after L (AfterStores), plus partial last
    // line in journal.ahead.jsonl.
    {
        let dir = support::workspace(&store_config("", "", ALLOW_ALL));
        let policies = || JournalPolicies::new().with("sp-write", JournalPolicy::Required);
        let open_req = |p: &Path| {
            HostBuilder::open(p)
                .unwrap()
                .with_compiled(sdk(StoreProbe::new()))
                .with_journal_policies(policies())
                .with_clock(fixed_clock(T0))
                .seal()
                .unwrap()
        };

        let host = open_req(dir.path());
        put_doc(&host, "main", "notes/initial", "initial").await;
        let hooks = ScopedHooks::for_workspace(dir.path());

        let ws_after_cut = dir.path().to_path_buf();
        hooks.set(
            BackupHookPoint::AfterCut,
            Some(Arc::new(move || {
                let p = ws_after_cut.clone();
                std::thread::spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    rt.block_on(async move {
                        let h = HostBuilder::open(&p)
                            .unwrap()
                            .with_compiled(sdk(StoreProbe::new()))
                            .with_journal_policies(
                                JournalPolicies::new().with("sp-write", JournalPolicy::Required),
                            )
                            .with_clock(fixed_clock(T0))
                            .seal()
                            .unwrap();
                        put_doc(&h, "main", "notes/before-l", "before store copy").await;
                    });
                })
                .join()
                .unwrap();
            })),
        );

        let ws_after_stores = dir.path().to_path_buf();
        hooks.set(
            BackupHookPoint::AfterStores,
            Some(Arc::new(move || {
                let p = ws_after_stores.clone();
                std::thread::spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    rt.block_on(async move {
                        let h = HostBuilder::open(&p)
                            .unwrap()
                            .with_compiled(sdk(StoreProbe::new()))
                            .with_journal_policies(
                                JournalPolicies::new().with("sp-write", JournalPolicy::Required),
                            )
                            .with_clock(fixed_clock(T0))
                            .seal()
                            .unwrap();
                        put_doc(&h, "main", "notes/after-stores", "after store copy").await;
                    });
                })
                .join()
                .unwrap();
                // Append a partial (unterminated) last line to journal.ahead.jsonl.
                use std::io::Write as _;
                let mut f = std::fs::OpenOptions::new()
                    .append(true)
                    .open(ws_after_stores.join("state/journal.ahead.jsonl"))
                    .unwrap();
                f.write_all(br#"{"v":1,"kind":"intent","partial":true"#)
                    .unwrap();
            })),
        );

        let taken = call(
            &host,
            human(),
            "workspace-backup",
            json!({ "path": "backups/order" }),
        )
        .await;
        hooks.clear();
        assert!(taken.success, "{taken:?}");

        let copied_ahead =
            std::fs::read_to_string(dir.path().join("backups/order/state/journal.ahead.jsonl"))
                .expect("copied journal.ahead.jsonl must exist");
        // Partial last line must NOT be copied.
        assert!(
            !copied_ahead.contains("partial"),
            "partial last line must be stripped: {copied_ahead}"
        );
        assert!(
            copied_ahead.ends_with('\n'),
            "copied ahead file must end on a newline: {copied_ahead}"
        );

        let records: Vec<Value> = copied_ahead
            .lines()
            .map(|l| serde_json::from_str(l).expect("valid JSON line"))
            .collect();
        let intents: Vec<&Value> = records.iter().filter(|r| r["kind"] == "intent").collect();
        let outcomes: Vec<&Value> = records.iter().filter(|r| r["kind"] == "outcome").collect();
        // 3 calls total: initial (before L), after-cut (before L), after-stores (past L).
        // All 3 intents are kept; only the 2 outcomes before L are kept (the 3rd outcome past L is dropped).
        assert_eq!(intents.len(), 3, "expected 3 intents: {records:?}");
        assert_eq!(
            outcomes.len(),
            2,
            "expected 2 outcomes (3rd dropped past L): {records:?}"
        );

        // Restore into a fresh workspace and confirm `JournalHealth::unsettled` reports the 1
        // after-stores call whose outcome was dropped past L!
        let fresh = support::workspace(&store_config("", "", ALLOW_ALL));
        copy_dir_all(
            &dir.path().join("backups/order"),
            &fresh.path().join("backups/order"),
        );
        let fresh_host = store_host(fresh.path(), T0);
        let restored = call(
            &fresh_host,
            human(),
            "workspace-restore",
            json!({ "path": "backups/order" }),
        )
        .await;
        assert!(restored.success, "{restored:?}");
        drop(fresh_host);

        let reopened = open_req(fresh.path());
        let unsettled = reopened.journal_health().unwrap().unsettled().to_vec();
        assert_eq!(
            unsettled.len(),
            1,
            "restored after-stores call must be unsettled: {unsettled:?}"
        );
        assert_eq!(unsettled[0].command, "sp-write");
    }

    // 7c: An approval spent after C whose effect is in the copy restores as spent.
    {
        let dir = support::workspace(&hosted_store_config());
        let runs = Arc::new(AtomicUsize::new(0));
        let tokens = Arc::new(Mutex::new(Vec::<String>::new()));
        let open_hosted = |p: &Path, r: &Arc<AtomicUsize>, t: &Arc<Mutex<Vec<String>>>| {
            let t_obs = Arc::clone(t);
            HostBuilder::open(p)
                .unwrap()
                .with_compiled(sdk(StoreProbe::new()))
                .register(needs_approval("fixture-gated", Arc::clone(r)))
                .with_approval_observer(move |req| {
                    t_obs.lock().unwrap().push(req.approval_token);
                })
                .with_clock(fixed_clock(T0))
                .seal()
                .unwrap()
        };

        let host = open_hosted(dir.path(), &runs, &tokens);
        // Mint two approval tokens BEFORE backup (neither nonce spent yet; nonces.sqlite3 absent at
        // C). `spent_token` will be spent after C; `control_token` stays unspent as a control that
        // the restored workspace accepts valid pre-backup approvals.
        let held1 = call(&host, agent("ada"), "fixture-gated", json!({})).await;
        assert_eq!(held1.error.as_ref().unwrap().code, "APPROVAL_REQUIRED");
        let spent_token = tokens.lock().unwrap().pop().expect("minted spent token");
        let held2 = call(&host, agent("ada"), "fixture-gated", json!({})).await;
        assert_eq!(held2.error.as_ref().unwrap().code, "APPROVAL_REQUIRED");
        let control_token = tokens.lock().unwrap().pop().expect("minted control token");
        assert!(!dir.path().join("state/shared/nonces.sqlite3").exists());
        let hooks = ScopedHooks::for_workspace(dir.path());

        let ws_path = dir.path().to_path_buf();
        let token_for_hook = spent_token.clone();
        hooks.set(
            BackupHookPoint::AfterCut,
            Some(Arc::new(move || {
                let p = ws_path.clone();
                let tok = token_for_hook.clone();
                std::thread::spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .unwrap();
                    rt.block_on(async move {
                        let r = Arc::new(AtomicUsize::new(0));
                        let h = HostBuilder::open(&p)
                            .unwrap()
                            .with_compiled(sdk(StoreProbe::new()))
                            .register(needs_approval("fixture-gated", Arc::clone(&r)))
                            .with_clock(fixed_clock(T0))
                            .seal()
                            .unwrap();
                        let mut ctx = h.context(agent("ada"));
                        ctx.approval = Some(tok);
                        let approved = h
                            .registry()
                            .execute("fixture-gated", json!({}), Some(ctx))
                            .await;
                        assert!(approved.success, "{approved:?}");
                        put_doc(&h, "main", "notes/approved-effect", "after approval").await;
                    });
                })
                .join()
                .unwrap();
            })),
        );

        let taken = cli_with(
            dir.path(),
            &["call", "workspace-backup", "path=backups/nonce-order"],
            Scripted::no_terminal(),
            |b| {
                b.with_compiled(sdk(StoreProbe::new()))
                    .with_clock(fixed_clock(T0))
            },
        )
        .await;
        hooks.clear();
        assert_eq!(taken.code, 0, "{}", taken.stdout);
        assert!(
            dir.path()
                .join("backups/nonce-order/state/shared/nonces.sqlite3")
                .is_file(),
            "shared/nonces.sqlite3 created after C must be copied after stores"
        );

        // Restore into a fresh hosted workspace carrying the same `state/keys/approval.key`.
        let fresh = support::workspace(&hosted_store_config());
        std::fs::create_dir_all(fresh.path().join("state/keys")).unwrap();
        std::fs::copy(
            dir.path().join("state/keys/approval.key"),
            fresh.path().join("state/keys/approval.key"),
        )
        .unwrap();
        copy_dir_all(
            &dir.path().join("backups/nonce-order"),
            &fresh.path().join("backups/nonce-order"),
        );
        let restored = cli_with(
            fresh.path(),
            &["call", "workspace-restore", "path=backups/nonce-order"],
            Scripted::no_terminal(),
            |b| {
                b.with_compiled(sdk(StoreProbe::new()))
                    .with_clock(fixed_clock(T0))
            },
        )
        .await;
        assert_eq!(restored.code, 0, "{}", restored.stdout);

        let fresh_runs = Arc::new(AtomicUsize::new(0));
        let fresh_tokens = Arc::new(Mutex::new(Vec::new()));
        let fresh_host = open_hosted(fresh.path(), &fresh_runs, &fresh_tokens);

        // Presenting the spent token on the restored workspace must be refused specifically as
        // already used (not because of a key/actor/audience mismatch).
        let mut ctx = fresh_host.context(agent("ada"));
        ctx.approval = Some(spent_token);
        let replay = fresh_host
            .registry()
            .execute("fixture-gated", json!({}), Some(ctx))
            .await;
        assert!(
            !replay.success,
            "spent approval token must restore as spent and be refused: {replay:?}"
        );
        let replay_err = replay.error.as_ref().expect("replay error");
        assert_eq!(replay_err.code, "APPROVAL_REQUIRED", "{replay_err:?}");
        assert_eq!(
            replay_err.details.as_ref().and_then(|d| d.get("reason")),
            Some(&json!("already-used")),
            "refusal must specifically be `already-used`, not an unrelated rejection: {replay_err:?}"
        );
        assert_eq!(fresh_runs.load(Ordering::SeqCst), 0);

        // Control: the second token minted before the backup and never spent must succeed on the
        // restored workspace.
        let mut ctrl_ctx = fresh_host.context(agent("ada"));
        ctrl_ctx.approval = Some(control_token);
        let control = fresh_host
            .registry()
            .execute("fixture-gated", json!({}), Some(ctrl_ctx))
            .await;
        assert!(
            control.success,
            "unspent pre-backup approval token must succeed after restore: {control:?}"
        );
        assert_eq!(fresh_runs.load(Ordering::SeqCst), 1);
    }
}

// ── Test 8: Restore and store-check after 61s ──────────────────────────────────────────────────

#[tokio::test]
async fn test_8_restore_and_store_check_after_61s_reports_unjournaled_doc() {
    let dir = support::workspace(&store_config("", "", ALLOW_ALL));
    let host = store_host(dir.path(), T0);
    put_doc(&host, "main", "notes/before", "before cut").await;
    let hooks = ScopedHooks::for_workspace(dir.path());

    let ws_path = dir.path().to_path_buf();
    hooks.set(
        BackupHookPoint::AfterCut,
        Some(Arc::new(move || {
            let p = ws_path.clone();
            std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                rt.block_on(async move {
                    let h = store_host(&p, T0);
                    put_doc(&h, "main", "notes/unjournaled", "written after cut").await;
                });
            })
            .join()
            .unwrap();
        })),
    );

    let taken = call(
        &host,
        human(),
        "workspace-backup",
        json!({ "path": "backups/for-restore" }),
    )
    .await;
    hooks.clear();
    assert!(taken.success, "{taken:?}");
    assert_eq!(
        taken.data.unwrap()["live"]["unjournaled"],
        json!({ "main": { "documents": 1 } })
    );
    let traces_after_cut = umbel_store_embedded::read_change_traces_above_readonly(
        &dir.path()
            .join("backups/for-restore/spaces/main/store.sqlite3"),
        1,
        1_000,
    )
    .unwrap();
    assert_eq!(traces_after_cut.len(), 1, "{traces_after_cut:?}");
    let unjournaled_trace = traces_after_cut[0]
        .clone()
        .expect("unjournaled write must carry a trace id in changes");

    // Restore into a fresh workspace.
    let fresh = support::workspace(&store_config("", "", ALLOW_ALL));
    copy_dir_all(
        &dir.path().join("backups/for-restore"),
        &fresh.path().join("backups/for-restore"),
    );
    let restore_host = store_host(fresh.path(), T0);
    let restored = call(
        &restore_host,
        human(),
        "workspace-restore",
        json!({ "path": "backups/for-restore" }),
    )
    .await;
    assert!(restored.success, "{restored:?}");
    drop(restore_host);

    // Run `store-check` under a host clock moved 61 seconds past the write (T0 + 61_000).
    let later_host = store_host(fresh.path(), T0 + 61_000);
    let checked = call(
        &later_host,
        human(),
        "store-check",
        json!({ "space": "main" }),
    )
    .await;
    let checks_val = checked
        .data
        .as_ref()
        .and_then(|d| d.get("checks"))
        .or_else(|| {
            checked
                .error
                .as_ref()
                .and_then(|e| e.details.as_ref())
                .and_then(|d| d.get("checks"))
        })
        .expect("store-check must return checks");
    let journal_check = checks_val
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "store.journal")
        .expect("store.journal check present");
    assert_ne!(
        journal_check["status"], "pass",
        "store-check 61s after restore must report the unjournaled document change: {journal_check}"
    );
    let msg = journal_check["message"].as_str().unwrap_or("");
    assert!(
        msg.contains("1 store change(s) older than a minute have no journal entry"),
        "expected unjournaled change finding: {journal_check}"
    );
    assert!(
        msg.contains(&unjournaled_trace),
        "expected trace {unjournaled_trace} in store.journal message: {msg}"
    );
}

// ── Test 9: Shared deployment ──────────────────────────────────────────────────────────────────

#[cfg(all(feature = "store-postgres", feature = "cli"))]
#[test]
fn test_9_shared_deployment_workspace_refused_and_store_backup_not_applicable() {
    use std::fmt::Write as _;

    use umbel_store::conformance::CertificationScope;
    use umbel_testkit_pg::PgCluster;

    use crate::backends_pg::{
        run_umbel_json, run_with_isolated_softhsm, seed_signed_certification, toml_str,
        write_workspace,
    };

    run_with_isolated_softhsm(
        "backup::test_9_shared_deployment_workspace_refused_and_store_backup_not_applicable",
        |hsm| {
            let content = PgCluster::start().expect("start content PG cluster");
            let keyring = PgCluster::start().expect("start keyring PG cluster");

            let mut cfg = String::new();
            let _ = writeln!(cfg, "config_version = 10");
            let _ = writeln!(cfg, "default_space = \"main\"");
            let _ = writeln!(cfg, "\n[principal]");
            let _ = writeln!(cfg, "local_id = \"corp/ops\"");
            let _ = writeln!(cfg, "\n[http]");
            let _ = writeln!(cfg, "bind = \"127.0.0.1:0\"");
            let _ = writeln!(cfg, "public_url = \"https://umbel.example.com/mcp\"");
            let _ = writeln!(cfg, "allowed_hosts = [\"umbel.example.com\"]");
            let _ = writeln!(cfg, "\n[auth]");
            let _ = writeln!(cfg, "mode = \"oauth\"");
            let _ = writeln!(cfg, "\n[auth.namespaces.corp]");
            let _ = writeln!(cfg, "\n[auth.issuers.corp-idp]");
            let _ = writeln!(cfg, "issuer = \"https://idp.example.com\"");
            let _ = writeln!(cfg, "access_tokens = true");
            let _ = writeln!(cfg, "namespace = \"corp\"");
            let _ = writeln!(cfg, "\n[deployment]");
            let _ = writeln!(cfg, "instances = \"shared\"");
            let _ = writeln!(cfg, "state = \"pg\"");
            let _ = writeln!(cfg, "\n[spaces.main]");
            let _ = writeln!(cfg, "backend = \"pg\"");
            let _ = writeln!(cfg, "\n[spaces.main.collections.notes]");
            let _ = writeln!(cfg, "root = \"spaces/main/notes\"");
            let _ = writeln!(cfg, "source = \"store\"");
            let _ = writeln!(cfg, "\n[backends.pg]");
            let _ = writeln!(cfg, "kind = \"postgres\"");
            let _ = writeln!(cfg, "host = {}", toml_str(content.host()));
            let _ = writeln!(cfg, "port = {}", content.port());
            let _ = writeln!(cfg, "database = {}", toml_str(content.database()));
            let _ = writeln!(cfg, "user = {}", toml_str(content.runtime().user()));
            let _ = writeln!(
                cfg,
                "password_file = {}",
                toml_str(&content.runtime().password_file().display().to_string())
            );
            let _ = writeln!(cfg, "admin_user = {}", toml_str(content.admin().user()));
            let _ = writeln!(
                cfg,
                "admin_password_file = {}",
                toml_str(&content.admin().password_file().display().to_string())
            );
            let _ = writeln!(
                cfg,
                "ca_file = {}",
                toml_str(&content.tls().ca_file().display().to_string())
            );
            let _ = writeln!(cfg, "\n[keyring]");
            let _ = writeln!(cfg, "kind = \"postgres\"");
            let _ = writeln!(cfg, "host = {}", toml_str(keyring.host()));
            let _ = writeln!(cfg, "port = {}", keyring.port());
            let _ = writeln!(cfg, "database = {}", toml_str(keyring.database()));
            let _ = writeln!(cfg, "user = {}", toml_str(keyring.runtime().user()));
            let _ = writeln!(
                cfg,
                "password_file = {}",
                toml_str(&keyring.runtime().password_file().display().to_string())
            );
            let _ = writeln!(cfg, "admin_user = {}", toml_str(keyring.admin().user()));
            let _ = writeln!(
                cfg,
                "admin_password_file = {}",
                toml_str(&keyring.admin().password_file().display().to_string())
            );
            let _ = writeln!(
                cfg,
                "ca_file = {}",
                toml_str(&keyring.tls().ca_file().display().to_string())
            );
            let _ = writeln!(cfg, "\n[keyring.key_service]");
            let _ = writeln!(cfg, "kind = \"pkcs11\"");
            let _ = writeln!(
                cfg,
                "module = {}",
                toml_str(&hsm.module_path.display().to_string())
            );
            let _ = writeln!(cfg, "token_label = {}", toml_str(&hsm.token_label));
            let _ = writeln!(
                cfg,
                "pin_file = {}",
                toml_str(&hsm.pin_file.display().to_string())
            );
            let _ = writeln!(cfg, "deletion_delay_days = 7");

            let ws = write_workspace(&cfg);
            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "shared store-init failed: {init_json}"
            );
            let now_ms = chrono::Utc::now().timestamp_millis();
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, now_ms);

            // Remove any local `state/` so we prove `workspace backup` / `workspace restore`
            // refuse BEFORE touching `state/`.
            let state_dir = ws.path().join("state");
            if state_dir.exists() {
                std::fs::remove_dir_all(&state_dir).unwrap();
            }

            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .unwrap();

            let assert_no_local_state = || {
                for rel in [
                    "keys",
                    "shared",
                    "usage",
                    "journal",
                    "journal.jsonl",
                    "spaces",
                    "locks/serve",
                ] {
                    let p = state_dir.join(rel);
                    assert!(
                        !p.exists(),
                        "shared workspace command must not create local state path {}",
                        p.display()
                    );
                }
            };

            let ws_bak = rt.block_on(cli_with(
                ws.path(),
                &["call", "workspace-backup", "path=backups/shared-ws"],
                Scripted::no_terminal(),
                |b| b,
            ));
            assert_ne!(ws_bak.code, 0, "{}", ws_bak.stdout);
            let ws_bak_json = ws_bak.json();
            assert_eq!(
                ws_bak_json["error"]["code"],
                afd::error_codes::VALIDATION_ERROR,
                "{ws_bak_json}"
            );
            assert!(
                ws_bak_json["error"]["message"]
                    .as_str()
                    .unwrap_or("")
                    .contains("shared"),
                "{ws_bak_json}"
            );
            assert!(!ws.path().join("backups/shared-ws").exists());
            assert_no_local_state();

            let ws_res = rt.block_on(cli_with(
                ws.path(),
                &["call", "workspace-restore", "path=backups/shared-ws"],
                Scripted::no_terminal(),
                |b| b,
            ));
            assert_ne!(ws_res.code, 0, "{}", ws_res.stdout);
            let ws_res_json = ws_res.json();
            assert_eq!(
                ws_res_json["error"]["code"],
                afd::error_codes::VALIDATION_ERROR,
                "{ws_res_json}"
            );
            assert_no_local_state();

            // `store backup` on a shared deployment reports `notApplicable` and warns
            // `BACKUP_PRESENCE_UNKNOWN`, leaving space-archive.v1 manifest unchanged.
            let st_bak = rt.block_on(cli_with(
                ws.path(),
                &[
                    "call",
                    "store-backup",
                    "space=main",
                    "path=backups/shared-st",
                ],
                Scripted::no_terminal(),
                |b| b,
            ));
            assert_eq!(st_bak.code, 0, "{}", st_bak.stdout);
            let st_json = st_bak.json();
            assert_eq!(
                st_json["data"]["live"]["servers"]["atStart"],
                json!({ "state": "notApplicable" }),
                "{st_json}"
            );
            assert_eq!(
                st_json["data"]["live"]["servers"]["atEnd"],
                json!({ "state": "notApplicable" }),
                "{st_json}"
            );
            assert!(
                warning_codes(&st_json).contains(&"BACKUP_PRESENCE_UNKNOWN"),
                "{st_json}"
            );
            let st_manifest: Value = serde_json::from_slice(
                &std::fs::read(ws.path().join("backups/shared-st/manifest.json")).unwrap(),
            )
            .unwrap();
            assert!(st_manifest.get("live").is_none());
            crate::schemas::validator("space-archive.v1")
                .validate(&st_manifest)
                .expect("space-archive.v1 valid");

            // `store backup requireQuiet=true` refuses with non-retryable `WORKSPACE_LIVE` (presence
            // is always `notApplicable` in a shared deployment) and leaves no backup directory.
            let st_strict = rt.block_on(cli_with(
                ws.path(),
                &[
                    "call",
                    "store-backup",
                    "space=main",
                    "path=backups/shared-strict",
                    "requireQuiet=true",
                ],
                Scripted::no_terminal(),
                |b| b,
            ));
            assert_ne!(st_strict.code, 0, "{}", st_strict.stdout);
            let st_strict_json = st_strict.json();
            assert_eq!(
                st_strict_json["error"]["code"], "WORKSPACE_LIVE",
                "{st_strict_json}"
            );
            assert_eq!(
                st_strict_json["error"]["retryable"],
                json!(false),
                "{st_strict_json}"
            );
            assert!(
                !ws.path().join("backups/shared-strict").exists(),
                "refused strict store-backup must leave no directory"
            );
        },
    );
}

fn copy_dir_all(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).unwrap();
    for entry in std::fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let ty = entry.file_type().unwrap();
        let to = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &to);
        } else {
            std::fs::copy(entry.path(), to).unwrap();
        }
    }
}
