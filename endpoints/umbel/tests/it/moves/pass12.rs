//! Pass 13 whole-diff review regression tests:
//! - `#222`: Dual-backend open refuses an empty PostgreSQL target when the local embedded `store/`
//!   directory is inaccessible (`PermissionDenied`), rather than treating it as empty.
//! - `#217` / `#223`: Frozen-source recovery after `move-after-switched` AND reverted embedded
//!   config with `[backends]` removed both answer `SPACE_MOVED` (never `STORE_BUSY`) when an old
//!   embedded snapshot holds `handle.lock` after the durable retirement mark is committed.
//! - `#224`: If pre-switch verification crosses `max_freeze_minutes`, target open re-checks the
//!   authoritative clock immediately before committing `verified -> switched` and auto-aborts +
//!   thaws instead of switching past the freeze deadline.

use std::fs::OpenOptions;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use afd::Clock;
use serde_json::json;
use umbel::HostBuilder;
use umbel::plugins::sdk;
use umbel_store::conformance::CertificationScope;
use umbel_store_embedded::{StoreOptions, inspect_embedded_move_state};
use umbel_store_postgres::{FilesKeyring, Keyring};
use umbel_testkit_pg::PgCluster;

use super::{
    HANDLE_LOCK_PG_TIMEOUT_MS, MoveTomlOpts, T0, call, certify_cluster_with_scope, human,
    render_move_toml, run_umbel_json_at, seal_probes_at, seed_rich_space, spawn_umbel_crash,
    write_toml,
};
use crate::backends_pg::{
    assert_no_secrets_leaked, collect_secrets, runtime_pool, write_workspace,
};
use crate::support::memory::MemoryProbe;
use crate::support::store::StoreProbe;

/// `#222`: In a dual-backend (`store-embedded` + `store-postgres`) build, a populated embedded
/// `store/` directory with `chmod 000` MUST cause opening an empty configured PostgreSQL backend
/// to fail closed instead of mistaking the unreadable embedded store for empty.
#[cfg(unix)]
#[tokio::test]
async fn dual_backend_open_refuses_empty_pg_when_embedded_store_dir_unreadable() {
    use std::os::unix::fs::PermissionsExt as _;

    if std::env::var("USER").ok().as_deref() == Some("root") {
        return;
    }

    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: false,
        }),
    );
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    // Populate embedded `main`, remove `index/` so only `store/` carries data, and `chmod 000`
    // on `store/`.
    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: true,
        }),
    );
    let host_emb = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_emb, "main").await;
    drop(host_emb);

    let space_dir = ws.path().join("state/spaces/main");
    let store_dir = space_dir.join("store");
    let _ = std::fs::remove_dir_all(space_dir.join("index"));

    struct RestoreMode(std::path::PathBuf);
    impl Drop for RestoreMode {
        fn drop(&mut self) {
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
        }
    }
    std::fs::set_permissions(&store_dir, std::fs::Permissions::from_mode(0o000)).unwrap();
    let _restore = RestoreMode(store_dir.clone());
    if std::fs::symlink_metadata(store_dir.join("store.sqlite3")).is_ok() {
        return;
    }

    // Reconfigure `main` to the empty `pg1` backend without moving: opening `main` MUST fail
    // closed (never admitting empty `pg1`)!
    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "pg1",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: true,
        }),
    );
    let host_pg = seal_probes_at(ws.path(), T0 + 100);
    let res = call(
        &host_pg,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_UNAVAILABLE"),
        "dual-backend open MUST refuse empty pg1 with STORE_UNAVAILABLE when populated embedded store/ is unreadable (#222/#228): {res:?}"
    );
}

/// `#217` / `#223`: After a crash at `move-after-switched` (source embedded still frozen, target
/// `pg1` in `switched`), while an old snapshot holds `handle.lock` on the embedded source:
/// 1. Opening the reverted embedded source with `[backends]` present writes the durable retired
///    mark and answers `SPACE_MOVED` (NOT `STORE_BUSY`), leaving `pg1` in `switched`.
/// 2. Removing `[backends]` from `umbel.toml` while `handle.lock` is STILL held also answers
///    `SPACE_MOVED` (NOT `STORE_BUSY`).
/// 3. Dropping `handle.lock` and opening `pg1` finishes physical cleanup and reaches `retired`.
#[tokio::test]
async fn frozen_source_recovery_after_switched_and_no_backends_return_space_moved_under_handle_lock()
 {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let render_with_timeout = |main_backend: &str, include_probes: bool| {
        render_move_toml(&MoveTomlOpts {
            main_backend,
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes,
        })
        .replacen(
            "[store]\n",
            &format!("[store]\nlock_timeout_ms = {HANDLE_LOCK_PG_TIMEOUT_MS}\n"),
            1,
        )
    };

    write_toml(ws.path(), &render_with_timeout("embedded", false));
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    write_toml(ws.path(), &render_with_timeout("embedded", true));
    let host_src = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_src, "main").await;
    drop(host_src);

    write_toml(ws.path(), &render_with_timeout("embedded", false));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 100),
    );
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));
    let move_id = mv_json["data"]["moveId"]
        .as_str()
        .expect("moveId")
        .to_owned();

    // Switch config to `pg1` and crash right at `move-after-switched` so `pg1` is `switched` while
    // embedded `main` is STILL frozen (unretired)!
    write_toml(ws.path(), &render_with_timeout("pg1", false));
    let _crash_out = spawn_umbel_crash(
        ws.path(),
        &["call", "store-check", "space=main"],
        "move-after-switched",
        Some(T0 + 150),
        &secrets,
    );

    // 0. D240 pre-check: holding `handle.lock` BEFORE `retiring` is written mutates nothing on
    //    the frozen embedded source and fails closed with `STORE_BUSY`.
    let space_dir = ws.path().join("state/spaces/main");
    let handle_lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir.join("handle.lock"))
        .expect("open handle.lock");
    handle_lock
        .lock_shared()
        .expect("acquire shared handle.lock");

    write_toml(ws.path(), &render_with_timeout("embedded", true));
    let host_pre = seal_probes_at(ws.path(), T0 + 180);
    let pre_res = call(
        &host_pre,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        pre_res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_BUSY"),
        "D240 pre-retire handle.lock contention must fail closed with STORE_BUSY: {pre_res:?}"
    );
    drop(host_pre);
    assert!(
        !space_dir.join("move.json").exists(),
        "D240 pre-check handle.lock failure must mutate nothing on frozen embedded source"
    );

    // Release `handle.lock`, crash right after `retire-mark` so `move.json` is durably `retiring`
    // (`completed: false`), then re-acquire `handle.lock` to simulate an old snapshot pinning
    // physical cleanup.
    drop(handle_lock);
    write_toml(ws.path(), &render_with_timeout("embedded", false));
    let _retire_crash = spawn_umbel_crash(
        ws.path(),
        &["call", "store-check", "space=main"],
        "retire-mark",
        Some(T0 + 190),
        &secrets,
    );
    let handle_lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir.join("handle.lock"))
        .expect("reopen handle.lock");
    handle_lock
        .lock_shared()
        .expect("reacquire shared handle.lock");

    // 1. Reverted embedded open WITH `[backends]` hits incomplete retirement under `handle.lock`:
    //    MUST answer `SPACE_MOVED` (not `STORE_BUSY`) while leaving `pg1` in `switched` (`#223`)!
    write_toml(ws.path(), &render_with_timeout("embedded", true));
    let host_rev = seal_probes_at(ws.path(), T0 + 200);
    let rev_res = call(
        &host_rev,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        rev_res.error.as_ref().map(|e| e.code.as_str()),
        Some("SPACE_MOVED"),
        "post-retire-mark recovery under held handle.lock MUST answer SPACE_MOVED (#223): {rev_res:?}"
    );
    drop(host_rev);

    // Confirm durable retired mark was written (`completed: false`) and `pg1` stayed `switched`.
    let (emb_mid, pg_mid) = umbel_store::blocking::in_blocking(|| {
        let emb = inspect_embedded_move_state(
            &space_dir,
            StoreOptions {
                lock_timeout_ms: 200,
            },
        )
        .expect("inspect embedded");
        let pool = runtime_pool(&pg1);
        let row = umbel_store_postgres::load_move_record(&pool, &move_id)
            .expect("load move")
            .expect("move row");
        (emb, row)
    });
    assert!(
        emb_mid
            .retired
            .as_ref()
            .is_some_and(|r| r.move_id == move_id && !r.completed),
        "durable incomplete retired mark must exist on embedded source: {emb_mid:?}"
    );
    assert_eq!(
        pg_mid.state, "switched",
        "target move record must stay switched while cleanup is incomplete"
    );

    // 2. Strip `[backends]` (and `[keyring]`) from `umbel.toml` while `move.json` is still
    //    `retiring` (incomplete with signed `moveRecord`): D144/D238/D240 MUST fail closed with
    //    `STORE_UNAVAILABLE` (refusing unauthenticated key destruction or serving without keyring)!
    let no_backends_toml = r#"config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[store]
lock_timeout_ms = 200

[spaces.main]
[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["sp"]

[plugins.sp]
source = "compiled:sp"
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
"#;
    write_toml(ws.path(), no_backends_toml);
    let host_no_backends = seal_probes_at(ws.path(), T0 + 250);
    let nb_res = call(
        &host_no_backends,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        nb_res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_UNAVAILABLE"),
        "no-backends embedded open on unauthenticated retiring move.json MUST fail closed with STORE_UNAVAILABLE (D240): {nb_res:?}"
    );
    drop(host_no_backends);

    // 3. Drop `handle.lock`, restore `pg1` config, open `pg1` -> cleanup finishes & reaches `retired`.
    drop(handle_lock);
    write_toml(ws.path(), &render_with_timeout("pg1", true));
    let host_pg = seal_probes_at(ws.path(), T0 + 300);
    let ok = call(
        &host_pg,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert!(ok.success, "pg1 open after handle.lock drop failed: {ok:?}");
    drop(host_pg);

    let pg_done = umbel_store::blocking::in_blocking(|| {
        let pool = runtime_pool(&pg1);
        umbel_store_postgres::load_move_record(&pool, &move_id)
            .expect("load move done")
            .expect("move row")
    });
    assert_eq!(pg_done.state, "retired");

    // 4. D238/D240: Once retirement is `completed` (`retired`) with a signed `moveRecord`,
    //    stripping `[backends]`/`[keyring]` MUST fail closed with `STORE_UNAVAILABLE` (refusing
    //    to report move disposition without authenticating `moveRecord`).
    write_toml(ws.path(), no_backends_toml);
    let host_nb_done = seal_probes_at(ws.path(), T0 + 350);
    let nb_done_res = call(
        &host_nb_done,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        nb_done_res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_UNAVAILABLE"),
        "no-backends embedded open on completed signed retired move.json MUST fail closed with STORE_UNAVAILABLE (D238/D240): {nb_done_res:?}"
    );
    drop(host_nb_done);

    // 5. With `[backends]`/`[keyring]` configured on `embedded`, an authentic signed `moveRecord`
    //    answers `SPACE_MOVED`, while tampering with `moveRecord`'s MAC fails closed `STORE_CORRUPT`.
    write_toml(ws.path(), &render_with_timeout("embedded", true));
    let host_emb_auth = seal_probes_at(ws.path(), T0 + 360);
    let auth_res = call(
        &host_emb_auth,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        auth_res.error.as_ref().map(|e| e.code.as_str()),
        Some("SPACE_MOVED"),
        "completed retired embedded space with authentic signed moveRecord MUST answer SPACE_MOVED: {auth_res:?}"
    );
    drop(host_emb_auth);

    let move_json_path = space_dir.join("move.json");
    let mut move_val: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(&move_json_path).expect("read completed move.json"),
    )
    .expect("parse completed move.json");
    let orig_rec = move_val["moveRecord"]
        .as_str()
        .expect("preserved signed moveRecord")
        .to_owned();
    let mut rec_val: serde_json::Value =
        serde_json::from_str(&orig_rec).expect("parse moveRecord JSON");
    rec_val["mac"] = json!(format!("hmac-sha256:{}", "0".repeat(64)));
    move_val["moveRecord"] = json!(rec_val.to_string());
    std::fs::write(
        &move_json_path,
        serde_json::to_vec_pretty(&move_val).expect("serialize tampered move.json"),
    )
    .expect("write tampered move.json");

    let host_emb_tampered = seal_probes_at(ws.path(), T0 + 370);
    let tamper_res = call(
        &host_emb_tampered,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        tamper_res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_CORRUPT"),
        "tampered moveRecord MAC on completed retired move.json MUST fail closed with STORE_CORRUPT: {tamper_res:?}"
    );
    drop(host_emb_tampered);
}

/// `#224`: If pre-switch verification crosses `max_freeze_minutes`, target open MUST re-read the
/// authoritative clock immediately before committing `verified -> switched` and auto-abort + thaw
/// the source instead of switching past the freeze deadline.
#[tokio::test]
async fn pre_switch_verification_crossing_freeze_deadline_aborts_instead_of_switching() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 5,
            include_probes: false,
        }),
    );
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 5,
            include_probes: true,
        }),
    );
    let host_src = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_src, "main").await;
    drop(host_src);

    // Run `store-move main --to pg1` at `T0 + 100` (`max_freeze_minutes = 5`, so deadline is
    // `T0 + 100 + 300_000`).
    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 5,
            include_probes: false,
        }),
    );
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 100),
    );
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));
    let move_id = mv_json["data"]["moveId"]
        .as_str()
        .expect("moveId")
        .to_owned();

    // Switch config to `pg1` and install a stepping clock:
    // - Calls 0..=2 (middleware + initial `reconcile_locked` + `aux_now`) return `T0 + 60_000`
    //   (only 1 minute elapsed — NOT expired, so pre-switch verification runs to completion!).
    // - Subsequent calls (the re-check right before committing `verified -> switched`) return
    //   `T0 + 10 * 60_000` (10 minutes > `max_freeze_minutes = 5` — EXPIRED!).
    struct SteppingClock {
        calls: AtomicUsize,
        before_ms: i64,
        after_ms: i64,
        threshold: usize,
    }
    impl Clock for SteppingClock {
        fn now(&self) -> i64 {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            if n < self.threshold {
                self.before_ms
            } else {
                self.after_ms
            }
        }
    }

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "pg1",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 5,
            include_probes: true,
        }),
    );
    let stepping = Arc::new(SteppingClock {
        calls: AtomicUsize::new(0),
        before_ms: T0 + 60_000,
        after_ms: T0 + 10 * 60_000,
        // `reconcile_locked` calls `clock.now()` once at entry (0), once for `aux_now` (1), and
        // then once right before committing `Switched` (call index 2)!
        threshold: 2,
    });
    let host_pg = HostBuilder::open(ws.path())
        .expect("open workspace")
        .with_compiled(sdk(StoreProbe::new()))
        .with_compiled(sdk(MemoryProbe::new()))
        .with_clock(stepping)
        .seal()
        .expect("seal host");

    let res = call(
        &host_pg,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert!(
        !res.success,
        "target open MUST abort instead of switching when verification crosses max_freeze_minutes (#224): {res:?}"
    );
    assert_eq!(
        res.error.as_ref().map(|e| e.code.as_str()),
        Some("SPACE_BACKEND_UNSYNCED"),
        "expected SPACE_BACKEND_UNSYNCED after post-verify freeze expiry abort (#224): {res:?}"
    );
    drop(host_pg);

    // Confirm `pg1` move row is `aborted` and the embedded source was thawed and accepts writes!
    let row = umbel_store::blocking::in_blocking(|| {
        let pool = runtime_pool(&pg1);
        umbel_store_postgres::load_move_record(&pool, &move_id)
            .expect("load move row")
            .expect("move row present")
    });
    assert_eq!(
        row.state, "aborted",
        "target move row MUST be aborted when verification crosses freeze deadline (#224)"
    );

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 5,
            include_probes: true,
        }),
    );
    let host_thawed = seal_probes_at(ws.path(), T0 + 11 * 60_000);
    let wr = call(
        &host_thawed,
        human("ada"),
        "sp-write",
        json!({
            "space": "main",
            "op": "doc-put",
            "args": { "id": "notes/after-abort-224", "text": "thawed cleanly", "access": ["space"] }
        }),
    )
    .await;
    assert!(
        wr.success,
        "embedded source MUST accept writes after post-verify expiry abort (#224): {wr:?}"
    );
}
