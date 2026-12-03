//! Pass 17 regression tests covering:
//! - `#267`: `pg -> embedded` move preserves destroyed-key markers in `memory.keys` so
//!   `key_status().destroyed` matches the PostgreSQL source (for forgotten memory records).
//! - `#268`: Pre-prepare PostgreSQL abort tombstone preserves the source's original `frozenAt`,
//!   and crashing between tombstone commit (`abort-after-pg-tombstone`) and source thaw recovers
//!   cleanly via `workspace-doctor` (even before `max_freeze_minutes` expires) without reporting
//!   `STORE_CORRUPT`.
//! - `#269`: Phase C (`copying -> verified`) checks `max_freeze_minutes` and stamps `copiedAt`
//!   strictly AFTER acquiring target transition locks (`RotationLease` on PG, `move.lock` on
//!   embedded), canceling and auto-aborting when the lock wait crosses the freeze deadline.
//! - `#263`: When Phase C rejects a tampered source `frozenAt` with `STORE_CORRUPT`, running
//!   `store-move-abort` gives the operator a clean recovery path that aborts the `copying` target
//!   and thaws the frozen source.

use std::fs::OpenOptions;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use afd::Clock;
use serde_json::{Value, json};
use umbel_store::MemoryStore;
use umbel_store::conformance::CertificationScope;
use umbel_store_embedded::{EmbeddedBackend, StoreOptions, inspect_embedded_move_state};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, FilesKeyring, Keyring, NAMING_KEY, PgMemoryStore, PgSpaceContext,
    RotationLease, SchemaName,
};
use umbel_testkit_pg::PgCluster;

use super::pass13::wait_for_xact_advisory_lock_waiter;
use super::{
    MoveTomlOpts, T0, call, certify_cluster_with_scope, doctor_moves_check, human,
    render_move_toml, run_umbel_json_at, seal_probes_at, seed_rich_space, spawn_umbel_crash,
    spawn_umbel_paused, test_move_record_verifier, write_toml,
};
use crate::backends_pg::{
    assert_no_secrets_leaked, collect_secrets, runtime_pool, write_workspace,
};
use crate::support::{self, Scripted};

/// `#267`: Moving a PostgreSQL space with forgotten memory records to `embedded` MUST carry each
/// tombstone's destruction kind and timestamp into a settled `memory.keys` marker so
/// `store-show` / `key_status().destroyed` matches the PostgreSQL source (1 == 1, not 0).
#[tokio::test]
async fn pg_to_embedded_preserves_destroyed_key_markers_in_key_status() {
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
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    // `seed_rich_space` creates a live memory record AND forgets a second memory record!
    write_toml(ws.path(), &render("pg1", true));
    let host_pg = seal_probes_at(ws.path(), T0 + 10);
    let seeded = seed_rich_space(&host_pg, "main").await;
    drop(host_pg);

    // Check `key_status()` on PostgreSQL source before moving: `destroyed == 1`.
    let pg_status = umbel_store::blocking::in_blocking(|| {
        let kr = Arc::new(Keyring::new(Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        )));
        let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
        let schema = SchemaName::for_space(&naming, "main");
        let ctx = PgSpaceContext::new(
            runtime_pool(&pg1),
            kr,
            "pg1",
            "main",
            schema,
            DEFAULT_ROTATE_HOURS,
        );
        PgMemoryStore::new(ctx).key_status().expect("pg key_status")
    });
    assert_eq!(
        pg_status.destroyed, 1,
        "pg1 source must report 1 destroyed key before move: {pg_status:?}"
    );
    assert_eq!(pg_status.unsettled, 0);
    assert_eq!(pg_status.orphans, 0);
    assert_eq!(pg_status.absent, 0);

    // Move `pg1 -> embedded`, switch `umbel.toml` to `embedded`, and open to complete switch.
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

    write_toml(ws.path(), &render("embedded", true));
    let host_emb = seal_probes_at(ws.path(), T0 + 200);
    let live_read = call(
        &host_emb,
        human("ada"),
        "mem-read",
        json!({ "space": "main", "args": { "op": "show", "id": seeded.mem_shared } }),
    )
    .await;
    assert!(
        live_read.success,
        "live memory record must remain readable on embedded: {live_read:?}"
    );
    let forgotten_read = call(
        &host_emb,
        human("ada"),
        "mem-read",
        json!({ "space": "main", "args": { "op": "show", "id": seeded.mem_forgotten } }),
    )
    .await;
    assert_eq!(
        forgotten_read.data,
        Some(json!({ "result": null })),
        "forgotten memory record must stay absent on embedded: {forgotten_read:?}"
    );
    drop(host_emb);

    // Verify `key_status()` on embedded reports `destroyed == 1`, `unsettled == 0`,
    // `orphans == 0`, `absent == 0` — matching PostgreSQL source key status (`#267`)!
    let emb_status = umbel_store::blocking::in_blocking(|| {
        let backend = EmbeddedBackend::new(
            ws.path().join("state/spaces"),
            StoreOptions {
                lock_timeout_ms: 500,
            },
        )
        .with_move_record_verifier(test_move_record_verifier());
        let opened = backend
            .open_space_in(&ws.path().join("state/spaces/main"), "main")
            .expect("open emb main");
        opened
            .handle
            .memory
            .key_status()
            .expect("embedded key_status")
    });
    assert_eq!(
        emb_status.destroyed, pg_status.destroyed,
        "embedded target MUST preserve destroyed key markers across PG -> embedded move (#267): {emb_status:?}"
    );
    assert_eq!(emb_status.unsettled, 0);
    assert_eq!(emb_status.orphans, 0);
    assert_eq!(emb_status.absent, 0);
}

/// `#268`: When a pre-prepare `store-move-abort` crashes right after committing the PostgreSQL
/// `aborted-before-prepare` tombstone (at a timestamp later than `frozenAt`) and BEFORE thawing
/// the frozen embedded source:
/// 1. The committed tombstone preserves the source's original `frozenAt` (not the abort time).
/// 2. `workspace-doctor` cleanly finishes the interrupted abort and thaws the source (even before
///    `max_freeze_minutes` expires) instead of reporting `STORE_CORRUPT` and leaving it frozen.
#[tokio::test]
async fn doctor_finishes_interrupted_pre_prepare_pg_abort_tombstone() {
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

    // 1. Crash `store-move` immediately after source freeze (`move-after-freeze`) at `T0 + 100`.
    write_toml(ws.path(), &render("embedded", false));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-after-freeze",
        Some(T0 + 100),
        &secrets,
    );
    let space_dir = ws.path().join("state/spaces/main");
    let fmark_json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(space_dir.join("frozen.json")).unwrap()).unwrap();
    let move_id = fmark_json["moveId"].as_str().expect("moveId").to_owned();
    let orig_frozen_at = fmark_json["frozenAt"]
        .as_str()
        .expect("frozenAt")
        .to_owned();

    // 2. Crash `store-move-abort` 5 minutes later (`T0 + 100 + 5*60_000`) right after committing
    //    the PG `aborted-before-prepare` tombstone and BEFORE thawing the embedded source.
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move-abort", "main"],
        "abort-after-pg-tombstone",
        Some(T0 + 100 + 5 * 60_000),
        &secrets,
    );
    let tomb_row = umbel_store::blocking::in_blocking(|| {
        umbel_store_postgres::load_move_record(&runtime_pool(&pg1), &move_id)
            .expect("load tombstone")
            .expect("tombstone committed")
    });
    assert_eq!(tomb_row.state, "aborted");
    let tomb_val: serde_json::Value = serde_json::from_slice(&tomb_row.record_json).unwrap();
    assert_eq!(
        tomb_val["frozenAt"].as_str(),
        Some(orig_frozen_at.as_str()),
        "aborted-before-prepare tombstone MUST preserve original source frozenAt (#268): {tomb_val}"
    );
    assert!(
        space_dir.join("frozen.json").exists(),
        "source must still be frozen right after abort-after-pg-tombstone crash"
    );

    // 3. Run `workspace-doctor` at `T0 + 100 + 6*60_000` (well BEFORE 60m `max_freeze_minutes`):
    //    doctor MUST finish thawing the source cleanly without reporting `STORE_CORRUPT` (`#268`)
    //    AND accurately report a pre-prepare abort rather than a deferred handle lock (`#291`).
    let doc1 = doctor_moves_check(ws.path(), Some(T0 + 100 + 6 * 60_000));
    assert_eq!(
        doc1["status"],
        json!("warn"),
        "doctor MUST report warn after finishing interrupted pre-prepare abort (#268/#291): {doc1}"
    );
    let doc1_msg = doc1["message"].as_str().unwrap_or("");
    assert!(
        doc1_msg.contains("no target had been prepared"),
        "doctor message MUST report pre-prepare abort disposition (#291): {doc1}"
    );
    assert!(
        !doc1_msg.contains("handle lock") && !doc1_msg.contains("deferred"),
        "doctor message MUST NOT blame an active handle lock for a pre-prepare PG tombstone (#291): {doc1}"
    );
    assert!(
        !space_dir.join("frozen.json").exists(),
        "doctor must have thawed the embedded source (#268)"
    );
    let doc2 = doctor_moves_check(ws.path(), Some(T0 + 100 + 7 * 60_000));
    assert_eq!(
        doc2["status"],
        json!("pass"),
        "subsequent doctor check must pass cleanly (#268): {doc2}"
    );

    // 4. Confirm thawed embedded source accepts ordinary writes immediately.
    write_toml(ws.path(), &render("embedded", true));
    let host_after = seal_probes_at(ws.path(), T0 + 100 + 8 * 60_000);
    let put = call(
        &host_after,
        human("ada"),
        "sp-write",
        json!({
            "space": "main",
            "op": "doc-put",
            "args": {
                "id": "notes/after-tombstone-doctor-268",
                "text": "writable after doctor recovery",
                "access": ["space"],
            },
        }),
    )
    .await;
    assert!(
        put.success,
        "embedded source must be writable after doctor finishes interrupted abort (#268): {put:?}"
    );
}

/// `#269` and `#263`:
/// 1. `#269`: If a target transition lock wait (`RotationLease` on PG or `move.lock` on embedded)
///    specifically inside Phase C (`move-before-verify-cas`) crosses `max_freeze_minutes`,
///    `store-move` MUST cancel without committing `verified`, auto-abort the target, and thaw the
///    source instead of reporting `verified` with a pre-lock timestamp.
/// 2. `#263`: When Phase C rejects a tampered source `frozenAt` with `STORE_CORRUPT` (leaving the
///    source frozen and target `copying`), `store-move-abort` gives the operator a clean recovery
///    path that aborts the target and thaws the source.
#[tokio::test]
async fn phase_c_lock_wait_crossing_freeze_deadline_aborts_and_corrupt_frozen_at_recovers_via_abort()
 {
    struct MoveLockProbe {
        lock_path: std::path::PathBuf,
        /// Set strictly AFTER the test holder thread drops its `move.lock` handle (`#293`).
        holder_released: Arc<AtomicBool>,
        /// Ensures only the FIRST post-expiry `clock.now()` call records the probe result (`#293`).
        probed_once: Arc<AtomicBool>,
        /// Set true iff `try_lock_shared()` returned `WouldBlock` AFTER `holder_released`, proving
        /// `store-move` ITSELF held `move.lock` **exclusively** when `clock.now()` ran (`#293`).
        observed_exclusive_by_mover: Arc<AtomicBool>,
    }
    struct FlagClock {
        before_ms: i64,
        after_ms: i64,
        expired: Arc<AtomicBool>,
        probe_move_lock: Option<MoveLockProbe>,
    }
    impl Clock for FlagClock {
        fn now(&self) -> i64 {
            if self.expired.load(Ordering::SeqCst) {
                if let Some(ref probe) = self.probe_move_lock
                    && !probe.probed_once.swap(true, Ordering::SeqCst)
                {
                    let deadline = std::time::Instant::now() + Duration::from_secs(5);
                    while !probe.holder_released.load(Ordering::SeqCst)
                        && std::time::Instant::now() < deadline
                    {
                        std::thread::yield_now();
                    }
                    if probe.holder_released.load(Ordering::SeqCst)
                        && let Ok(f) = OpenOptions::new()
                            .read(true)
                            .write(true)
                            .open(&probe.lock_path)
                        && matches!(f.try_lock_shared(), Err(std::fs::TryLockError::WouldBlock))
                    {
                        probe
                            .observed_exclusive_by_mover
                            .store(true, Ordering::SeqCst);
                    }
                }
                self.after_ms
            } else {
                self.before_ms
            }
        }
    }

    // --- Case 1 (`#269` PG target): `embedded -> pg1` lock wait at `move-before-verify-cas` ---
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
            let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming");
            SchemaName::for_space(&naming, "main")
        });

        write_toml(ws.path(), &render("embedded", true));
        let host_src = seal_probes_at(ws.path(), T0 + 10);
        let _ = seed_rich_space(&host_src, "main").await;
        drop(host_src);

        let (hook_tx, hook_rx) = std::sync::mpsc::channel();
        let (ack_tx, ack_rx) = std::sync::mpsc::channel();
        umbel::register_move_pause_hook(
            ws.path(),
            "move-before-verify-cas",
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
                .expect("must reach move-before-verify-cas");
            let lease = RotationLease::acquire(&pg_pool, &schema_bg).expect("acquire lease");
            ack_tx.send(()).unwrap();
            let observed_waiter =
                wait_for_xact_advisory_lock_waiter(&pg_probe, &schema_bg, Duration::from_secs(10));
            expired_bg.store(true, Ordering::SeqCst);
            lease.release();
            observed_waiter
        });

        write_toml(ws.path(), &render("embedded", false));
        let clock = Arc::new(FlagClock {
            before_ms: T0 + 100,
            after_ms: T0 + 100 + 61 * 60_000,
            expired,
            probe_move_lock: None,
        });
        let run = support::cli_with(
            ws.path(),
            &["store", "move", "main", "--to", "pg1"],
            Scripted::no_terminal(),
            |b| b.with_clock(clock),
        )
        .await;
        let res: Value = serde_json::from_str(&run.stdout).expect("parse pg1 store-move JSON");
        let observed_waiter = holder.join().expect("lease holder");
        assert!(
            observed_waiter,
            "Phase C PG transition MUST actually block on pg_advisory_xact_lock(RotationLease) (#269)"
        );
        assert_eq!(
            res["error"]["code"],
            json!("SPACE_BACKEND_UNSYNCED"),
            "Phase C PG lock wait crossing deadline MUST abort instead of verifying (#269): {res}"
        );
        let emb_state = umbel_store::blocking::in_blocking(|| {
            inspect_embedded_move_state(
                &ws.path().join("state/spaces/main"),
                StoreOptions {
                    lock_timeout_ms: 500,
                },
            )
            .expect("inspect source")
        });
        assert!(
            emb_state.frozen.is_none(),
            "embedded source must be thawed after Phase C deadline auto-abort (#269): {emb_state:?}"
        );
    }

    // --- Case 2 (`#269` embedded target): `pg1 -> embedded` lock wait at `move-before-verify-cas` ---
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

        let (hook_tx, hook_rx) = std::sync::mpsc::channel();
        let (ack_tx, ack_rx) = std::sync::mpsc::channel();
        umbel::register_move_pause_hook(
            ws.path(),
            "move-before-verify-cas",
            Box::new(move || {
                let _ = hook_tx.send(());
                let _ = ack_rx.recv_timeout(Duration::from_secs(30));
            }),
        );
        let expired = Arc::new(AtomicBool::new(false));
        let expired_bg = Arc::clone(&expired);
        let holder_released = Arc::new(AtomicBool::new(false));
        let holder_released_bg = Arc::clone(&holder_released);
        let lock_path = ws.path().join("state/spaces/main/move.lock");
        let lock_path_probe = lock_path.clone();
        let sampled_under_move_lock = Arc::new(AtomicBool::new(false));
        let holder = std::thread::spawn(move || {
            hook_rx
                .recv_timeout(Duration::from_secs(30))
                .expect("must reach move-before-verify-cas");
            let f = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(&lock_path)
                .expect("open move.lock");
            f.lock().expect("lock move.lock exclusive");
            ack_tx.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(80));
            expired_bg.store(true, Ordering::SeqCst);
            drop(f);
            holder_released_bg.store(true, Ordering::SeqCst);
        });

        write_toml(ws.path(), &render("pg1", false));
        let clock = Arc::new(FlagClock {
            before_ms: T0 + 100,
            after_ms: T0 + 100 + 61 * 60_000,
            expired,
            probe_move_lock: Some(MoveLockProbe {
                lock_path: lock_path_probe,
                holder_released,
                probed_once: Arc::new(AtomicBool::new(false)),
                observed_exclusive_by_mover: Arc::clone(&sampled_under_move_lock),
            }),
        });
        let run = support::cli_with(
            ws.path(),
            &["store", "move", "main", "--to", "embedded"],
            Scripted::no_terminal(),
            |b| b.with_clock(clock),
        )
        .await;
        let res: Value = serde_json::from_str(&run.stdout).expect("parse embedded store-move JSON");
        holder.join().expect("move.lock holder");
        assert!(
            sampled_under_move_lock.load(Ordering::SeqCst),
            "Phase C embedded clock MUST be sampled strictly while holding move.lock exclusively (#269/#282)"
        );
        assert_eq!(
            res["error"]["code"],
            json!("SPACE_BACKEND_UNSYNCED"),
            "Phase C embedded lock wait crossing deadline MUST abort instead of verifying (#269): {res}"
        );
        let emb_after = umbel_store::blocking::in_blocking(|| {
            inspect_embedded_move_state(
                &ws.path().join("state/spaces/main"),
                StoreOptions {
                    lock_timeout_ms: 500,
                },
            )
            .expect("inspect embedded target")
        });
        assert!(
            emb_after.retired_aborted,
            "embedded target must be aborted/retired, never verified (#269): {emb_after:?}"
        );

        // --- Case 3 (`#263`): Tamper source `frozenAt` before Phase C on `pg1 -> embedded`?
        // Reuse the same fresh `pg1` space (which is now thawed!) to verify `store-move-abort`
        // recovers cleanly after a Phase C `STORE_CORRUPT` frozenAt refusal! ---
        let pause_dir = tempfile::tempdir().expect("pause dir");
        let (child, go_file) = spawn_umbel_paused(
            ws.path(),
            &["store", "move", "main", "--to", "embedded"],
            "move-before-phase-c",
            pause_dir.path(),
            Some(T0 + 70 * 60_000),
        );
        let schema = umbel_store::blocking::in_blocking(|| {
            let kr = Keyring::new(Arc::new(
                FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open kr"),
            ));
            let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming");
            SchemaName::for_space(&naming, "main")
        });
        // Tamper `frozen_at` on PG source head while paused before Phase C.
        umbel_store::blocking::in_blocking(|| {
            let pool = runtime_pool(&pg1);
            let inner = pool.inner().clone();
            let s = schema.as_str().to_owned();
            pool.runtime()
                .block_on(async move {
                    let mut c = inner.get().await.unwrap();
                    let tx = c.transaction().await.unwrap();
                    tx.execute(
                        "SELECT pg_catalog.set_config('umbel.mode', 'admin', true)",
                        &[],
                    )
                    .await
                    .unwrap();
                    tx.execute(
                        &format!("UPDATE {s}.head SET frozen_at = frozen_at + 600000 WHERE id = 1"),
                        &[],
                    )
                    .await
                    .unwrap();
                    tx.commit().await.unwrap();
                    Ok::<(), umbel_store::StoreError>(())
                })
                .expect("tamper pg frozen_at");
        });
        let mut child = child;
        assert!(
            child.try_wait().expect("poll paused child").is_none(),
            "paused move child must still be waiting before releasing .go"
        );
        std::fs::write(&go_file, b"go").unwrap();
        let out = child.wait_with_output().expect("wait paused move");
        assert!(
            !out.status.success(),
            "paused move must fail STORE_CORRUPT after frozenAt tamper"
        );
        let json_out: serde_json::Value = serde_json::from_slice(&out.stdout).expect("parse json");
        assert_eq!(json_out["success"], json!(false));
        assert_eq!(json_out["error"]["code"], json!("STORE_CORRUPT"));

        // Operator runs `store-move-abort`: MUST abort the `copying` target and thaw `pg1`!
        let (ab_out, ab_json) = run_umbel_json_at(
            ws.path(),
            &["store", "move-abort", "main"],
            Some(T0 + 71 * 60_000),
        );
        assert!(
            ab_out.status.success()
                && ab_json["data"]["state"] == json!("aborted")
                && ab_json["data"]["sourceThawed"] == json!(true),
            "store-move-abort MUST recover space after Phase C STORE_CORRUPT frozenAt refusal (#263): {ab_json}"
        );
    }
}

/// Pass 18 host regression tests (`#274`, `#261/#271`, `#281`):
/// 1. `#274` + `#261/#271`: Opening a valid switched embedded space **memory-first** still
///    attaches the cached move-record verifier to the replacement `EmbeddedSpaceAdmin`, continues
///    serving reads on the warm host even while the keyring directory is temporarily moved aside
///    (proving in-RAM `ATTEST_KEY` caching), and supports `store-backup` (`snapshot()`) and
///    subsequent `store-move` (`freeze()`).
/// 2. `#281`: When an embedded target has an active handle lock during interrupted-abort recovery,
///    `workspace-doctor` reports that target physical cleanup is deferred behind the active handle
///    lock rather than claiming full target retirement.
#[tokio::test]
async fn memory_first_switched_embedded_supports_backup_cached_attest_and_doctor_deferred_cleanup()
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
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    write_toml(ws.path(), &render("pg1", true));
    let host_pg = seal_probes_at(ws.path(), T0 + 10);
    let seeded = seed_rich_space(&host_pg, "main").await;
    drop(host_pg);

    write_toml(ws.path(), &render("pg1", false));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 100),
    );
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));
    write_toml(ws.path(), &render("embedded", false));
    let (sw_out, _) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 200),
    );
    assert!(sw_out.status.success());

    // Open a fresh Host, read memory FIRST (populating `EmbeddedCaches.memories`), then read docs
    // (constructing the replacement `EmbeddedSpaceAdmin`), then move keyring aside to prove
    // in-RAM `ATTEST_KEY` caching (`#261/#271`).
    write_toml(ws.path(), &render("embedded", true));
    let host_emb = seal_probes_at(ws.path(), T0 + 300);
    let first_mem = call(
        &host_emb,
        human("ada"),
        "mem-read",
        json!({ "space": "main", "args": { "op": "show", "id": seeded.mem_shared } }),
    )
    .await;
    assert!(
        first_mem.success,
        "memory-first read on switched embedded space must succeed: {first_mem:?}"
    );
    let doc_res = call(
        &host_emb,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
    )
    .await;
    assert!(
        doc_res.success,
        "doc-get after memory-first open must succeed: {doc_res:?}"
    );
    let kr_path = ws.path().join("state/keys/keyring");
    let kr_aside = ws.path().join("state/keys/keyring-aside");
    std::fs::rename(&kr_path, &kr_aside).expect("move keyring aside");
    let cached_doc = call(
        &host_emb,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/alpha" } }),
    )
    .await;
    let cached_mem = call(
        &host_emb,
        human("ada"),
        "mem-read",
        json!({ "space": "main", "args": { "op": "show", "id": seeded.mem_shared } }),
    )
    .await;
    std::fs::rename(&kr_aside, &kr_path).expect("restore keyring");
    assert!(
        cached_doc.success && cached_mem.success,
        "warm host must verify embedded move_record from cached ATTEST_KEY without keyring I/O (#261/#271): doc={cached_doc:?} mem={cached_mem:?}"
    );
    drop(host_emb);

    // Move back `embedded -> pg1`, then test `#281` deferred target cleanup in `workspace-doctor`.
    write_toml(ws.path(), &render("embedded", false));
    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 400),
    );
    assert!(
        mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"),
        "subsequent embedded -> pg1 move must succeed: {mv2_json}"
    );
    write_toml(ws.path(), &render("pg1", false));
    let (sw2_out, _) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 500),
    );
    assert!(sw2_out.status.success());

    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        "move-after-copy",
        Some(T0 + 1_000),
        &secrets,
    );
    let handle_lock_path = ws.path().join("state/spaces/main/handle.lock");
    let handle_lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&handle_lock_path)
        .expect("open handle.lock");
    handle_lock.lock_shared().expect("lock handle.lock shared");

    // D240: aborting while an external process pins `handle.lock` on the embedded target commits
    // `move.json` `state = "aborted"` (fencing target from switching) and fails closed with
    // `STORE_BUSY` — refusing to thaw `pg1` until the target's keys are destroyed and `move.json`
    // reaches `retired`.
    let (ab_check_out, ab_check_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 1_100),
    );
    assert!(
        !ab_check_out.status.success() && ab_check_json["error"]["code"] == json!("STORE_BUSY"),
        "D240: abort under handle.lock must fail closed with STORE_BUSY before thawing pg1: {ab_check_json}"
    );
    let mid_raw = std::fs::read_to_string(ws.path().join("state/spaces/main/move.json"))
        .expect("read move.json");
    let mid_val: Value = serde_json::from_str(&mid_raw).expect("parse move.json");
    assert_eq!(
        mid_val["state"],
        json!("aborted"),
        "embedded target must be durably fenced as aborted while handle.lock is held: {mid_val}"
    );

    // While `handle.lock` is still held, `workspace-doctor` (`spaces.moves`) must report `fail`
    // because the interrupted abort could not finish retiring the embedded target and thawing `pg1`.
    let doc_blocked = doctor_moves_check(ws.path(), Some(T0 + 1_500));
    assert_eq!(
        doc_blocked["status"],
        json!("fail"),
        "doctor must fail while handle.lock blocks interrupted abort completion: {doc_blocked}"
    );

    // Drop `handle.lock`, re-run `store move-abort`: embedded target reaches `retired` (aborted,
    // keys destroyed), `pg1` thaws, and `workspace-doctor` passes!
    drop(handle_lock);
    let (ab_done_out, ab_done_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 1_600),
    );
    assert!(
        ab_done_out.status.success()
            && ab_done_json["data"]["targetRetired"] == json!(true)
            && ab_done_json["data"]["sourceThawed"] == json!(true),
        "abort after dropping handle.lock must retire target and thaw pg1: {ab_done_json}"
    );
    let emb_done = umbel_store::blocking::in_blocking(|| {
        inspect_embedded_move_state(
            &ws.path().join("state/spaces/main"),
            StoreOptions {
                lock_timeout_ms: 500,
            },
        )
        .expect("inspect emb done")
    });
    assert!(
        emb_done.retired_aborted && emb_done.retired.as_ref().is_some_and(|r| r.completed),
        "embedded target must be durably retired (aborted, completed) after handle.lock drop: {emb_done:?}"
    );
    let doc_ok = doctor_moves_check(ws.path(), Some(T0 + 1_700));
    assert_eq!(
        doc_ok["status"],
        json!("pass"),
        "doctor must pass once interrupted abort finishes: {doc_ok}"
    );
}
