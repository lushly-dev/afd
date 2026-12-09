//! Pass 14 whole-diff review regression tests:
//! - `#233`: When `abort_target_and_thaw_source` commits the durable aborted retirement mark on an
//!   embedded target and then hits `handle.lock` `Busy` during physical cleanup, it MUST thaw the
//!   PostgreSQL source immediately (leaving physical cleanup pending) instead of trapping the
//!   source frozen past `max_freeze_minutes`.
//! - `#234`: If a transition lock wait (`move.lock` on embedded or `RotationLease` on PostgreSQL)
//!   crosses `max_freeze_minutes`, the post-lock clock check inside `persist_switch_move_record_cas`
//!   MUST roll back without committing `switched`, auto-abort the target, and thaw the source.
//! - `#235`: If `umbel_meta.moves.mac` is tampered mid-verification while `state = 'verified'`,
//!   PostgreSQL's locked `FOR UPDATE` row authentication in `transition_move_record_cas_checked`
//!   MUST fail closed with `STORE_CORRUPT` instead of overwriting the tampered row with `switched`
//!   and retiring the frozen source.

use std::fs::OpenOptions;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use afd::Clock;
use serde_json::json;
use umbel::HostBuilder;
use umbel::plugins::sdk;
use umbel_store::conformance::CertificationScope;
use umbel_store_embedded::{StoreOptions, inspect_embedded_move_state};
use umbel_store_postgres::{
    ATTEST_KEY, FilesKeyring, Keyring, NAMING_KEY, RotationLease, SchemaName, StoredMoveRecord,
    attest_mac, rotation_lease_lock_key, space_lookup_bytes,
};
use umbel_testkit_pg::PgCluster;

use super::{
    HANDLE_LOCK_PG_TIMEOUT_MS, MoveTomlOpts, T0, call, certify_cluster_with_scope,
    doctor_moves_check, human, render_move_toml, run_umbel_json_at, seal_probes_at,
    seed_rich_space, spawn_umbel_paused, write_toml,
};
use crate::backends_pg::{
    assert_no_secrets_leaked, collect_secrets, runtime_pool, write_workspace,
};
use crate::support::memory::MemoryProbe;
use crate::support::store::StoreProbe;

/// `#233` (D240): Move `pg1 -> embedded` to `verified`, hold shared `handle.lock` on the embedded
/// target, then trigger expired-freeze abort via `pg1` open. Under D240, the embedded target
/// durably commits `move.json` `state = "aborted"` (fencing any switch) and hits `Busy` on
/// `handle.lock`, refusing to thaw `pg1` (`STORE_BUSY`) while embedded keys remain on disk. Once
/// `handle.lock` is released, the first `pg1` write retires the embedded target (destroying keys
/// and publishing `retired`) BEFORE thawing `pg1` and accepting the write.
#[tokio::test]
async fn abort_of_embedded_target_under_handle_lock_blocks_pg_thaw_until_retired() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let render = |main_backend: &str, include_probes: bool| {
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

    write_toml(ws.path(), &render("pg1", false));
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    write_toml(ws.path(), &render("pg1", true));
    let host_src = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_src, "main").await;
    drop(host_src);

    // Move `pg1 -> embedded` to `verified` (source `pg1` is now frozen).
    write_toml(ws.path(), &render("pg1", false));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 100),
    );
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "store-move pg1 -> embedded failed: {mv_json}"
    );
    let move_id = mv_json["data"]["moveId"]
        .as_str()
        .expect("moveId")
        .to_owned();

    // Hold shared `handle.lock` on the embedded target (simulating another process pinning a file).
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

    // D240: advance past `max_freeze_minutes` (60 min) and open `pg1` for a WRITE while
    // `handle.lock` is STILL held. `abort_target_and_thaw_source` commits `move.json`
    // `state = "aborted"` (fencing the target from ever switching), hits `handle.lock` before
    // destroying keys, and MUST fail closed with `STORE_BUSY` — refusing to thaw `pg1` until the
    // embedded target is durably `retired`!
    write_toml(ws.path(), &render("pg1", true));
    let host_after_expiry = seal_probes_at(ws.path(), T0 + 100 + 61 * 60_000);
    let busy_write = call(
        &host_after_expiry,
        human("ada"),
        "sp-write",
        json!({
            "space": "main",
            "op": "doc-put",
            "args": {
                "id": "notes/blocked-while-handle-lock-233",
                "text": "must not thaw before embedded target reaches retired",
                "access": ["space"],
            },
        }),
    )
    .await;
    assert_eq!(
        busy_write.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_BUSY"),
        "D240: pg1 MUST NOT thaw while handle.lock blocks embedded target key destruction (#233): {busy_write:?}"
    );
    drop(host_after_expiry);

    // Verify embedded target durably recorded `state = "aborted"` (fencing any switch) AND `pg1`
    // source is STILL frozen while `handle.lock` is held!
    let mid_raw = std::fs::read_to_string(space_dir.join("move.json")).expect("read move.json");
    let mid_val: serde_json::Value = serde_json::from_str(&mid_raw).expect("parse move.json");
    assert_eq!(
        mid_val["state"],
        json!("aborted"),
        "embedded target must be durably fenced as aborted while handle.lock is held: {mid_val}"
    );
    let pg_frozen_mid = umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open kr"),
        ));
        let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming");
        let schema = SchemaName::for_space(&naming, "main");
        let ctx = umbel_store_postgres::PgSpaceContext::new(
            runtime_pool(&pg1),
            Arc::new(kr),
            "pg1",
            "main",
            schema,
            umbel_store_postgres::DEFAULT_ROTATE_HOURS,
        );
        ctx.read_head_hint()
            .expect("read pg1 head mid")
            .frozen_move_id
    });
    assert_eq!(
        pg_frozen_mid.as_deref(),
        Some(move_id.as_str()),
        "D240: pg1 head must remain frozen while handle.lock prevents embedded target retirement"
    );

    // Drop `handle.lock` and retry `pg1` write: retirement completes (keys destroyed, `move.json`
    // `retired`), `pg1` thaws, and the write succeeds!
    drop(handle_lock);
    let host_thawed = seal_probes_at(ws.path(), T0 + 100 + 61 * 60_000 + 5_000);
    let write_res = call(
        &host_thawed,
        human("ada"),
        "sp-write",
        json!({
            "space": "main",
            "op": "doc-put",
            "args": {
                "id": "notes/thawed-233",
                "text": "pg1 source thawed after embedded target retired",
                "access": ["space"],
            },
        }),
    )
    .await;
    assert!(
        write_res.success,
        "pg1 source MUST thaw and accept writes once handle.lock drops (#233): {write_res:?}"
    );
    drop(host_thawed);

    // Inspect embedded target IMMEDIATELY after the first successful `pg1` write (BEFORE opening
    // embedded!) to prove D240's ordering: `pg1`'s own abort path retired the target and destroyed
    // its keys BEFORE thawing `pg1`.
    let emb_after_write = umbel_store::blocking::in_blocking(|| {
        inspect_embedded_move_state(
            &space_dir,
            StoreOptions {
                lock_timeout_ms: 200,
            },
        )
        .expect("inspect embedded immediately after pg1 thaw write")
    });
    assert!(
        emb_after_write.retired_aborted
            && emb_after_write
                .retired
                .as_ref()
                .is_some_and(|r| r.move_id == move_id && r.completed)
            && !space_dir.join("store/memory.keys").exists()
            && !space_dir.join("store/store.sqlite3").exists(),
        "D240: embedded target must already be retired with keys destroyed before pg1 write succeeded: {emb_after_write:?}"
    );

    // Opening embedded target (configured to embedded) answers `SPACE_BACKEND_UNSYNCED`.
    write_toml(ws.path(), &render("embedded", true));
    let host_emb = seal_probes_at(ws.path(), T0 + 100 + 62 * 60_000);
    let emb_res = call(
        &host_emb,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        emb_res.error.as_ref().map(|e| e.code.as_str()),
        Some("SPACE_BACKEND_UNSYNCED"),
        "aborted embedded target must answer SPACE_BACKEND_UNSYNCED: {emb_res:?}"
    );
    drop(host_emb);
}

/// `#234` / `#246` / `#257`: Deadline crossed specifically during the transition lock wait
/// (`move.lock` on embedded and `RotationLease` on PostgreSQL) MUST cancel `verified -> switched`,
/// auto-abort the target, and thaw the source instead of committing `switched` with a pre-lock
/// timestamp. Uses the deterministic `move-before-switch-cas` pause hook (firing strictly right
/// before `persist_switch_move_record_cas`) and matches the exact `(classid, objid)` lock key and
/// `pg_advisory_xact_lock` query in `pg_locks JOIN pg_stat_activity`.
#[tokio::test]
async fn switch_lock_wait_crossing_freeze_deadline_aborts_on_embedded_and_pg() {
    struct FlagClock {
        before_ms: i64,
        after_ms: i64,
        expired: Arc<AtomicBool>,
    }
    impl Clock for FlagClock {
        fn now(&self) -> i64 {
            if self.expired.load(Ordering::SeqCst) {
                self.after_ms
            } else {
                self.before_ms
            }
        }
    }

    // --- Case 1: PostgreSQL target (`embedded -> pg1`), deadline crossed while waiting on
    // `RotationLease` specifically inside `transition_move_record_cas_checked` (`#234`/`#257`). ---
    {
        let pg1 = PgCluster::start().expect("start pg1");
        let secrets = collect_secrets(&pg1, None, None);
        let ws = write_workspace("");
        let render = |main_backend: &str, include_probes: bool| {
            render_move_toml(&MoveTomlOpts {
                main_backend,
                pg1: &pg1,
                pg1_port_override: None,
                pg2: None,
                pg_keyring: None,
                max_freeze_minutes: 60,
                include_probes,
            })
        };
        write_toml(ws.path(), &render("embedded", false));
        let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
        assert_no_secrets_leaked(&init_out, &secrets);
        assert!(init_out.status.success());
        let schema = umbel_store::blocking::in_blocking(|| {
            let kr = Keyring::new(Arc::new(
                FilesKeyring::open(ws.path().join("state/keys/keyring"))
                    .expect("open files keyring"),
            ));
            certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
            let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
            SchemaName::for_space(&naming, "main")
        });

        write_toml(ws.path(), &render("embedded", true));
        let host_src = seal_probes_at(ws.path(), T0 + 10);
        let _ = seed_rich_space(&host_src, "main").await;
        drop(host_src);

        write_toml(ws.path(), &render("embedded", false));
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

        // Synchronize strictly at `move-before-switch-cas` (right before
        // `persist_switch_move_record_cas`), acquire `RotationLease`, wait until `pg_locks` JOIN
        // `pg_stat_activity` shows the exact `(classid, objid)` waiter inside
        // `pg_advisory_xact_lock`, THEN advance the clock past `max_freeze_minutes` and release
        // `RotationLease` (`#257`).
        let (hook_tx, hook_rx) = std::sync::mpsc::channel();
        let (ack_tx, ack_rx) = std::sync::mpsc::channel();
        umbel::register_move_pause_hook(
            ws.path(),
            "move-before-switch-cas",
            Box::new(move || {
                let _ = hook_tx.send(());
                let _ = ack_rx.recv_timeout(Duration::from_secs(30));
            }),
        );
        let expired = Arc::new(AtomicBool::new(false));
        let expired_bg = Arc::clone(&expired);
        let (pg_pool, pg_probe) =
            umbel_store::blocking::in_blocking(|| (runtime_pool(&pg1), runtime_pool(&pg1)));
        let schema_bg = schema.clone();
        let holder = std::thread::spawn(move || {
            hook_rx
                .recv_timeout(Duration::from_secs(30))
                .expect("must reach move-before-switch-cas");
            let lease = RotationLease::acquire(&pg_pool, &schema_bg).expect("acquire lease");
            ack_tx.send(()).unwrap();
            let observed_waiter =
                wait_for_xact_advisory_lock_waiter(&pg_probe, &schema_bg, Duration::from_secs(10));
            expired_bg.store(true, Ordering::SeqCst);
            lease.release();
            observed_waiter
        });

        write_toml(ws.path(), &render("pg1", true));
        let clock = Arc::new(FlagClock {
            before_ms: T0 + 100 + 59 * 60_000,
            after_ms: T0 + 100 + 61 * 60_000,
            expired,
        });
        let host_pg = HostBuilder::open(ws.path())
            .expect("open ws")
            .with_compiled(sdk(StoreProbe::new()))
            .with_compiled(sdk(MemoryProbe::new()))
            .with_clock(clock)
            .seal()
            .expect("seal host");
        let res = call(
            &host_pg,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-list" }),
        )
        .await;
        let observed_waiter = holder.join().expect("lease holder thread");
        assert!(
            observed_waiter,
            "PG switch transaction MUST actually block on pg_advisory_xact_lock(RotationLease) before expiry (#257)"
        );
        assert_eq!(
            res.error.as_ref().map(|e| e.code.as_str()),
            Some("SPACE_BACKEND_UNSYNCED"),
            "PG lock wait crossing freeze deadline MUST abort instead of switching (#234): {res:?}"
        );
        let pg_row = umbel_store::blocking::in_blocking(|| {
            umbel_store_postgres::load_move_record(&runtime_pool(&pg1), &move_id)
                .expect("load move")
                .expect("row")
        });
        assert_eq!(
            pg_row.state, "aborted",
            "PG move row must be aborted, never switched (#234)"
        );
    }

    // --- Case 2: Embedded target (`pg1 -> embedded`), deadline crossed while waiting on
    // `move.lock` inside `transition_embedded_move_record_cas_with`. ---
    {
        let pg1 = PgCluster::start().expect("start pg1");
        let secrets = collect_secrets(&pg1, None, None);
        let ws = write_workspace("");
        let render = |main_backend: &str, include_probes: bool| {
            render_move_toml(&MoveTomlOpts {
                main_backend,
                pg1: &pg1,
                pg1_port_override: None,
                pg2: None,
                pg_keyring: None,
                max_freeze_minutes: 60,
                include_probes,
            })
        };
        write_toml(ws.path(), &render("pg1", false));
        let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
        assert_no_secrets_leaked(&init_out, &secrets);
        assert!(init_out.status.success());
        umbel_store::blocking::in_blocking(|| {
            let kr = Keyring::new(Arc::new(
                FilesKeyring::open(ws.path().join("state/keys/keyring"))
                    .expect("open files keyring"),
            ));
            certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
        });

        write_toml(ws.path(), &render("pg1", true));
        let host_src = seal_probes_at(ws.path(), T0 + 10);
        let _ = seed_rich_space(&host_src, "main").await;
        drop(host_src);

        write_toml(ws.path(), &render("pg1", false));
        let (mv_out, mv_json) = run_umbel_json_at(
            ws.path(),
            &["store", "move", "main", "--to", "embedded"],
            Some(T0 + 100),
        );
        assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));

        let (hook_tx, hook_rx) = std::sync::mpsc::channel();
        let (ack_tx, ack_rx) = std::sync::mpsc::channel();
        umbel::register_move_pause_hook(
            ws.path(),
            "move-before-switch-cas",
            Box::new(move || {
                let _ = hook_tx.send(());
                let _ = ack_rx.recv_timeout(Duration::from_secs(30));
            }),
        );
        let expired = Arc::new(AtomicBool::new(false));
        let expired_bg = Arc::clone(&expired);
        let lock_path = ws.path().join("state/spaces/main/move.lock");
        let holder = std::thread::spawn(move || {
            hook_rx
                .recv_timeout(Duration::from_secs(30))
                .expect("must reach move-before-switch-cas");
            let f = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(&lock_path)
                .expect("open move.lock");
            f.lock().expect("lock move.lock exclusive");
            ack_tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(150));
            expired_bg.store(true, Ordering::SeqCst);
            drop(f);
        });

        write_toml(ws.path(), &render("embedded", true));
        let clock = Arc::new(FlagClock {
            before_ms: T0 + 100 + 59 * 60_000,
            after_ms: T0 + 100 + 61 * 60_000,
            expired,
        });
        let host_emb = HostBuilder::open(ws.path())
            .expect("open ws")
            .with_compiled(sdk(StoreProbe::new()))
            .with_compiled(sdk(MemoryProbe::new()))
            .with_clock(clock)
            .seal()
            .expect("seal host");
        let res = call(
            &host_emb,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-list" }),
        )
        .await;
        holder.join().expect("move.lock holder thread");
        assert_eq!(
            res.error.as_ref().map(|e| e.code.as_str()),
            Some("SPACE_BACKEND_UNSYNCED"),
            "embedded lock wait crossing freeze deadline MUST abort instead of switching (#234): {res:?}"
        );
        let emb_after = umbel_store::blocking::in_blocking(|| {
            inspect_embedded_move_state(
                &ws.path().join("state/spaces/main"),
                StoreOptions {
                    lock_timeout_ms: 500,
                },
            )
            .expect("inspect embedded")
        });
        assert!(
            emb_after.retired_aborted,
            "embedded target must be aborted/retired, never switched (#234): {emb_after:?}"
        );
    }
}

/// `#235` / `#246` / `#257`: If `umbel_meta.moves.mac` is tampered AFTER `inspect_backend_move_state`
/// authenticated the `verified` row and right before `transition_move_record_cas_checked` acquires
/// `pg_advisory_xact_lock(RotationLease)` and locks the row `FOR UPDATE`, the switch MUST fail
/// closed with `STORE_CORRUPT`, leaving the row in `verified` and the frozen embedded source intact.
#[tokio::test]
async fn pg_switch_cas_detects_mid_verification_move_row_tamper() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");
    let render = |main_backend: &str, include_probes: bool| {
        render_move_toml(&MoveTomlOpts {
            main_backend,
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes,
        })
    };

    write_toml(ws.path(), &render("embedded", false));
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    let schema = umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
        let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
        SchemaName::for_space(&naming, "main")
    });

    write_toml(ws.path(), &render("embedded", true));
    let host_src = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_src, "main").await;
    drop(host_src);

    write_toml(ws.path(), &render("embedded", false));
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

    // Synchronize strictly at `move-before-switch-cas`, acquire `RotationLease`, wait until
    // `pg_locks JOIN pg_stat_activity` shows `pg_advisory_xact_lock` blocked on the exact
    // `(classid, objid)` lock key, tamper `umbel_meta.moves.mac`, and release `RotationLease`.
    let (hook_tx, hook_rx) = std::sync::mpsc::channel();
    let (ack_tx, ack_rx) = std::sync::mpsc::channel();
    umbel::register_move_pause_hook(
        ws.path(),
        "move-before-switch-cas",
        Box::new(move || {
            let _ = hook_tx.send(());
            let _ = ack_rx.recv_timeout(Duration::from_secs(30));
        }),
    );
    let (pg_pool, pg_tamper) =
        umbel_store::blocking::in_blocking(|| (runtime_pool(&pg1), runtime_pool(&pg1)));
    let move_id_bg = move_id.clone();
    let schema_bg = schema.clone();
    let tamper_thread = std::thread::spawn(move || {
        hook_rx
            .recv_timeout(Duration::from_secs(30))
            .expect("must reach move-before-switch-cas");
        let lease = RotationLease::acquire(&pg_pool, &schema_bg).expect("acquire lease");
        ack_tx.send(()).unwrap();
        let observed_waiter =
            wait_for_xact_advisory_lock_waiter(&pg_tamper, &schema_bg, Duration::from_secs(10));
        let bad_mac = vec![0xAAu8; 32];
        let pg_tamper_inner = pg_tamper.inner().clone();
        pg_tamper
            .runtime()
            .block_on(async move {
                let mut client = pg_tamper_inner.get().await.unwrap();
                let tx = client.transaction().await.unwrap();
                tx.execute(
                    "SELECT pg_catalog.set_config('umbel.mode', 'admin', true)",
                    &[],
                )
                .await
                .unwrap();
                let updated = tx
                    .execute(
                        "UPDATE umbel_meta.moves SET mac = $2 WHERE move_id = $1 AND state = 'verified'",
                        &[&move_id_bg, &bad_mac],
                    )
                    .await
                    .unwrap();
                assert_eq!(updated, 1, "tamper update must hit verified row");
                tx.commit().await.unwrap();
                Ok::<(), umbel_store::StoreError>(())
            })
            .expect("tamper mac");
        lease.release();
        observed_waiter
    });

    write_toml(ws.path(), &render("pg1", true));
    let host_pg = seal_probes_at(ws.path(), T0 + 200);
    let res = call(
        &host_pg,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    let observed_waiter = tamper_thread.join().expect("tamper thread");
    assert!(
        observed_waiter,
        "PG switch transaction MUST actually block on pg_advisory_xact_lock(RotationLease) before tamper (#257)"
    );

    assert_eq!(
        res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_CORRUPT"),
        "mid-verification MAC tamper MUST fail closed with STORE_CORRUPT (#235): {res:?}"
    );
    let (pg_row, emb_src) = umbel_store::blocking::in_blocking(|| {
        let row = umbel_store_postgres::load_move_record(&runtime_pool(&pg1), &move_id)
            .expect("load move")
            .expect("row");
        let emb = inspect_embedded_move_state(
            &ws.path().join("state/spaces/main"),
            StoreOptions {
                lock_timeout_ms: 500,
            },
        )
        .expect("inspect embedded source");
        (row, emb)
    });
    assert_eq!(
        pg_row.state, "verified",
        "tampered verified row MUST NOT be overwritten with switched (#235)"
    );
    assert!(
        emb_src.frozen.is_some() && emb_src.retired.is_none(),
        "frozen embedded source MUST remain intact and unretired after tamper refusal (#235): {emb_src:?}"
    );
}

pub(super) fn wait_for_xact_advisory_lock_waiter(
    pool: &umbel_store_postgres::PgPool,
    schema: &SchemaName,
    timeout: Duration,
) -> bool {
    let (k1, k2) = rotation_lease_lock_key(schema);
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        let inner = pool.inner().clone();
        let waiting = pool
            .runtime()
            .block_on(async move {
                let client = inner.get().await.unwrap();
                let exists: bool = client
                    .query_one(
                        "SELECT EXISTS( \
                             SELECT 1 \
                             FROM pg_catalog.pg_locks l \
                             JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid \
                             WHERE l.locktype = 'advisory' \
                               AND NOT l.granted \
                               AND l.classid = ((($1::int4::int8) & 4294967295)::oid) \
                               AND l.objid = ((($2::int4::int8) & 4294967295)::oid) \
                               AND a.query LIKE '%pg_advisory_xact_lock%' \
                         )",
                        &[&k1, &k2],
                    )
                    .await
                    .unwrap()
                    .get(0);
                Ok::<bool, umbel_store::StoreError>(exists)
            })
            .unwrap();
        if waiting {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

/// `#244`: A source freeze mark whose `frozenAt` disagrees with the authenticated signed
/// `MoveRecord::frozenAt` (e.g. forged forward to bypass `max_freeze_minutes`), or carries an
/// unparseable timestamp, MUST fail closed with `STORE_CORRUPT`, never switching or retiring the
/// frozen source.
#[tokio::test]
async fn tampered_or_unparseable_source_freeze_timestamp_fails_corrupt_without_switching() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");
    let render = |main_backend: &str, include_probes: bool| {
        render_move_toml(&MoveTomlOpts {
            main_backend,
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes,
        })
    };

    write_toml(ws.path(), &render("embedded", false));
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    write_toml(ws.path(), &render("embedded", true));
    let host_src = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_src, "main").await;
    drop(host_src);

    // Move `embedded -> pg1` to `verified` with signed `frozenAt = T0 + 100`.
    write_toml(ws.path(), &render("embedded", false));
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

    // 1. Forge the source `frozenAt` forward by 50 minutes so at `T0 + 61 min` the forged mark
    //    looks non-expired even though the authenticated signed move record IS expired!
    let space_dir = ws.path().join("state/spaces/main");
    let forged_ts = umbel_store::memory::format_instant(T0 + 100 + 50 * 60_000);
    let forged_mark = json!({
        "moveId": move_id,
        "targetBackend": "pg1",
        "frozenAt": forged_ts,
    });
    std::fs::write(space_dir.join("frozen.json"), forged_mark.to_string()).unwrap();
    let conn = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn.execute(
        "UPDATE meta SET value = ?1 WHERE key = 'move_frozen'",
        [forged_mark.to_string()],
    )
    .unwrap();
    drop(conn);

    write_toml(ws.path(), &render("pg1", true));
    let host_pg = seal_probes_at(ws.path(), T0 + 100 + 61 * 60_000);
    let forged_res = call(
        &host_pg,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        forged_res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_CORRUPT"),
        "forged source frozenAt disagreeing with signed move record MUST fail STORE_CORRUPT (#244): {forged_res:?}"
    );
    drop(host_pg);

    // 2. `#256`: Sub-millisecond drift (`.100500Z` vs signed `.100Z`) MUST ALSO fail
    //    `STORE_CORRUPT` instead of silently truncating to milliseconds.
    let subms_ts = format!(
        "{}.100500Z",
        umbel_store::memory::format_instant(T0 + 100)
            .split('.')
            .next()
            .expect("prefix")
    );
    let subms_mark = json!({
        "moveId": move_id,
        "targetBackend": "pg1",
        "frozenAt": subms_ts,
    });
    std::fs::write(space_dir.join("frozen.json"), subms_mark.to_string()).unwrap();
    let conn_sub = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn_sub
        .execute(
            "UPDATE meta SET value = ?1 WHERE key = 'move_frozen'",
            [subms_mark.to_string()],
        )
        .unwrap();
    drop(conn_sub);
    let host_pg_sub = seal_probes_at(ws.path(), T0 + 100 + 10_000);
    let sub_res = call(
        &host_pg_sub,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        sub_res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_CORRUPT"),
        "sub-millisecond source frozenAt drift MUST fail STORE_CORRUPT (#256): {sub_res:?}"
    );
    drop(host_pg_sub);

    // 3. Write an unparseable `frozenAt` into the source mark -> MUST ALSO fail `STORE_CORRUPT`.
    let bad_mark = json!({
        "moveId": move_id,
        "targetBackend": "pg1",
        "frozenAt": "not-a-timestamp",
    });
    std::fs::write(space_dir.join("frozen.json"), bad_mark.to_string()).unwrap();
    let conn2 = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn2
        .execute(
            "UPDATE meta SET value = ?1 WHERE key = 'move_frozen'",
            [bad_mark.to_string()],
        )
        .unwrap();
    drop(conn2);

    let host_pg2 = seal_probes_at(ws.path(), T0 + 100 + 61 * 60_000);
    let bad_res = call(
        &host_pg2,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        bad_res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_CORRUPT"),
        "unparseable source frozenAt MUST fail STORE_CORRUPT (#244): {bad_res:?}"
    );
    drop(host_pg2);

    // Confirm `pg1` stayed `verified` (never switched) and embedded source stayed unretired.
    let (pg_row, emb_src) = umbel_store::blocking::in_blocking(|| {
        let row = umbel_store_postgres::load_move_record(&runtime_pool(&pg1), &move_id)
            .expect("load move")
            .expect("row");
        let emb = inspect_embedded_move_state(
            &space_dir,
            StoreOptions {
                lock_timeout_ms: 500,
            },
        )
        .expect("inspect embedded");
        (row, emb)
    });
    assert_eq!(pg_row.state, "verified", "target must stay verified (#244)");
    assert!(
        emb_src.frozen.is_some() && emb_src.retired.is_none(),
        "frozen source must stay intact (#244): {emb_src:?}"
    );

    // 4. `#258`: Thaw the embedded source completely (store + memory + frozen.json) while `pg1`
    //    remains `verified`, then run `workspace-doctor`: `spaces.moves` MUST fail (`status:
    //    "fail"`) instead of claiming the verified target will switch on next open.
    std::fs::remove_file(space_dir.join("frozen.json")).unwrap();
    for db in ["store/store.sqlite3", "store/memory.sqlite3"] {
        let p = space_dir.join(db);
        if p.exists() {
            let conn_thaw = rusqlite::Connection::open(&p).unwrap();
            let _ = conn_thaw.execute("DELETE FROM meta WHERE key = 'move_frozen'", []);
        }
    }
    write_toml(ws.path(), &render("pg1", false));
    let moves_check = doctor_moves_check(ws.path(), Some(T0 + 100 + 20_000));
    assert_eq!(
        moves_check["status"],
        json!("fail"),
        "spaces.moves doctor MUST fail when verified target has no matching source freeze (#258): {moves_check}"
    );
}

/// `#251` and `#256` (Phase C):
/// 1. `#251`: When a prepared PG move target's `umbel_meta.moves` row is missing while its live
///    `<schema>.head.store_id` is still `mv:<move_id>:*`, `store-move-abort` MUST fail closed with
///    `STORE_CORRUPT` on EVERY attempt without inserting an `aborted-before-prepare` tombstone or
///    thawing the frozen source — AND even if a signed `aborted-before-prepare` tombstone already
///    exists while `<schema>.head.store_id` is `mv:<move_id>:*`, `store-move-abort` MUST STILL
///    fail closed with `STORE_CORRUPT` and refuse to thaw the source!
/// 2. `#256` (Phase C): If the source freeze mark's `frozenAt` is tampered during Phase B (before
///    Phase C runs), `store-move` MUST fail closed with `STORE_CORRUPT` and leave the target in
///    `copying` (never `verified`).
#[tokio::test]
async fn pg_abort_refuses_tombstone_on_bound_head_and_phase_c_rejects_frozen_at_tamper() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");
    let render = |main_backend: &str, include_probes: bool| {
        render_move_toml(&MoveTomlOpts {
            main_backend,
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes,
        })
    };

    write_toml(ws.path(), &render("embedded", false));
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    let (naming, attest, schema) = umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
        let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming");
        let attest = kr.load_long_lived_key(ATTEST_KEY).expect("attest");
        let schema = SchemaName::for_space(&naming, "main");
        (naming, attest, schema)
    });

    write_toml(ws.path(), &render("embedded", true));
    let host_src = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_src, "main").await;
    drop(host_src);

    // --- Part A (`#256` Phase C): Pause `store-move` right before Phase C, tamper source
    // `frozenAt`, resume -> MUST fail `STORE_CORRUPT` and leave `pg1` in `copying`! ---
    write_toml(ws.path(), &render("embedded", false));
    let pause_dir = tempfile::tempdir().expect("pause dir");
    let (child, go_file) = spawn_umbel_paused(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-before-phase-c",
        pause_dir.path(),
        Some(T0 + 100),
    );
    let space_dir = ws.path().join("state/spaces/main");
    let orig_frozen: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("frozen.json")).unwrap()).unwrap();
    let move_id = orig_frozen["moveId"].as_str().expect("moveId").to_owned();
    let orig_frozen_at = orig_frozen["frozenAt"]
        .as_str()
        .expect("frozenAt")
        .to_owned();
    let tampered_frozen = json!({
        "moveId": move_id,
        "targetBackend": "pg1",
        "frozenAt": umbel_store::memory::format_instant(T0 + 100 + 30 * 60_000),
    });
    std::fs::write(space_dir.join("frozen.json"), tampered_frozen.to_string()).unwrap();
    let conn = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn.execute(
        "UPDATE meta SET value = ?1 WHERE key = 'move_frozen'",
        [tampered_frozen.to_string()],
    )
    .unwrap();
    drop(conn);
    let mut child = child;
    assert!(
        child.try_wait().expect("poll paused child").is_none(),
        "paused move child must still be waiting before releasing .go"
    );
    std::fs::write(&go_file, b"go").unwrap();
    let out = child.wait_with_output().expect("wait paused move");
    assert!(
        !out.status.success(),
        "Phase C MUST reject tampered source frozenAt (#256): {}",
        String::from_utf8_lossy(&out.stdout)
    );
    let phase_c_json: serde_json::Value =
        serde_json::from_slice(&out.stdout).expect("parse phase C json");
    assert_eq!(phase_c_json["success"], json!(false));
    assert_eq!(
        phase_c_json["error"]["code"],
        json!("STORE_CORRUPT"),
        "expected STORE_CORRUPT from Phase C frozenAt check (#256): {phase_c_json}"
    );
    let pg_row_c = umbel_store::blocking::in_blocking(|| {
        umbel_store_postgres::load_move_record(&runtime_pool(&pg1), &move_id)
            .expect("load move")
            .expect("row")
    });
    assert_eq!(
        pg_row_c.state, "copying",
        "Phase C refusal MUST leave target in copying, never verified (#256)"
    );

    // Restore original `frozenAt` so source freeze matches again, then test `#251`!
    std::fs::write(space_dir.join("frozen.json"), orig_frozen.to_string()).unwrap();
    let conn_r = rusqlite::Connection::open(space_dir.join("store/store.sqlite3")).unwrap();
    conn_r
        .execute(
            "UPDATE meta SET value = ?1 WHERE key = 'move_frozen'",
            [orig_frozen.to_string()],
        )
        .unwrap();
    drop(conn_r);

    // --- Part B (`#251`): Delete `umbel_meta.moves` row while `pg1` head is still bound to
    // `mv:<move_id>:*` -> TWO consecutive `store-move-abort` calls MUST BOTH fail `STORE_CORRUPT`,
    // insert NO tombstone, and leave the embedded source frozen! ---
    umbel_store::blocking::in_blocking(|| {
        let pool = runtime_pool(&pg1);
        let inner = pool.inner().clone();
        let mid = move_id.clone();
        pool.runtime()
            .block_on(async move {
                let mut client = inner.get().await.unwrap();
                let tx = client.transaction().await.unwrap();
                tx.execute(
                    "SELECT pg_catalog.set_config('umbel.mode', 'admin', true)",
                    &[],
                )
                .await
                .unwrap();
                let deleted = tx
                    .execute("DELETE FROM umbel_meta.moves WHERE move_id = $1", &[&mid])
                    .await
                    .unwrap();
                assert_eq!(deleted, 1);
                tx.commit().await.unwrap();
                Ok::<(), umbel_store::StoreError>(())
            })
            .expect("delete move row");
    });

    for attempt in 1..=2 {
        let (ab_out, ab_json) = run_umbel_json_at(
            ws.path(),
            &["store", "move-abort", "main"],
            Some(T0 + 200 + attempt * 100),
        );
        assert!(
            !ab_out.status.success(),
            "store-move-abort attempt {attempt} MUST fail when move row is lost on bound head (#251): {ab_json}"
        );
        assert_eq!(
            ab_json["error"]["code"],
            json!("STORE_CORRUPT"),
            "attempt {attempt} must report STORE_CORRUPT (#251): {ab_json}"
        );
        let maybe_row = umbel_store::blocking::in_blocking(|| {
            umbel_store_postgres::load_move_record(&runtime_pool(&pg1), &move_id)
                .expect("load move")
        });
        assert!(
            maybe_row.is_none(),
            "attempt {attempt} MUST NOT insert an aborted-before-prepare tombstone while target head is bound (#251): {maybe_row:?}"
        );
        let emb_state = umbel_store::blocking::in_blocking(|| {
            inspect_embedded_move_state(
                &space_dir,
                StoreOptions {
                    lock_timeout_ms: 500,
                },
            )
            .expect("inspect source")
        });
        assert!(
            emb_state.frozen.is_some(),
            "attempt {attempt} MUST keep source frozen (#251): {emb_state:?}"
        );
    }

    // --- Part C (`#251` defense-in-depth): Even if a signed `aborted-before-prepare` tombstone
    // ALREADY exists in `umbel_meta.moves` while `<schema>.head.store_id` is STILL `mv:<move_id>:*`,
    // `store-move-abort` MUST fail `STORE_CORRUPT` and refuse to thaw the source! ---
    let emb_sid = umbel_store::blocking::in_blocking(|| {
        inspect_embedded_move_state(
            &space_dir,
            StoreOptions {
                lock_timeout_ms: 500,
            },
        )
        .expect("inspect source")
        .store_id
        .expect("source store_id")
    });
    let sl = space_lookup_bytes(&naming, "main");
    let mut tomb_unsigned = json!({
        "version": 1,
        "id": move_id,
        "space": "main",
        "from": { "backend": "embedded", "storeId": emb_sid },
        "to": { "backend": "pg1", "storeId": "aborted-before-prepare" },
        "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        "heads": { "documents": 0, "memory": 0 },
        "state": "aborted",
        "frozenAt": orig_frozen_at,
        "abortedAt": umbel_store::memory::format_instant(T0 + 500),
    });
    let canonical = umbel_store::canonical_json(&tomb_unsigned);
    let mac_bytes = attest_mac(&attest, canonical.as_bytes());
    let mut mac_hex = String::with_capacity(64);
    for b in &mac_bytes {
        use std::fmt::Write as _;
        let _ = write!(mac_hex, "{b:02x}");
    }
    let obj = tomb_unsigned.as_object_mut().unwrap();
    obj.remove("space");
    obj.insert("mac".to_owned(), json!(format!("hmac-sha256:{mac_hex}")));
    let tomb_row = StoredMoveRecord {
        move_id: move_id.clone(),
        space_lookup: sl,
        state: "aborted".to_owned(),
        record_json: serde_json::to_vec(&tomb_unsigned).unwrap(),
        mac: mac_bytes,
        updated_at: T0 + 500,
    };
    umbel_store::blocking::in_blocking(|| {
        let pool = runtime_pool(&pg1);
        umbel_store_postgres::upsert_move_record(&pool, &tomb_row).expect("seed signed tombstone");
        // Verify `<schema>.head.store_id` is still bound to `move_id`.
        let (head, _) = umbel_store_postgres::inspect_pg_head_fast(&pool, &schema)
            .expect("head")
            .expect("present");
        assert_eq!(
            umbel_store_postgres::parse_move_bound_store_id(&head.store_id),
            Some(move_id.as_str())
        );
    });
    let (ab3_out, ab3_json) =
        run_umbel_json_at(ws.path(), &["store", "move-abort", "main"], Some(T0 + 600));
    assert!(
        !ab3_out.status.success() && ab3_json["error"]["code"] == json!("STORE_CORRUPT"),
        "signed aborted-before-prepare tombstone MUST NOT thaw source when target head is bound (#251): {ab3_json}"
    );
    let emb_final = umbel_store::blocking::in_blocking(|| {
        inspect_embedded_move_state(
            &space_dir,
            StoreOptions {
                lock_timeout_ms: 500,
            },
        )
        .expect("inspect final")
    });
    assert!(
        emb_final.frozen.is_some(),
        "source MUST stay frozen when aborted-before-prepare tombstone disagrees with bound head (#251): {emb_final:?}"
    );
}
