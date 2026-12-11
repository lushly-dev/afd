//! Integration tests for `umbel serve`'s background epoch-rotation and post-window destruction
//! scheduler (phase 6 specification, section 4.7; D138, D149; lushly-dev/afd#3316).

#[cfg(unix)]
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;
use umbel::{HostBuilder, RotationSchedulerConfig};
use umbel_store::conformance::{
    Certification, CertificationScope, CertifiedBackend, CertifiedSuite, SUITE_VERSION, samples,
};
use umbel_store::state::{CursorActor, CursorRecord, CursorStore};
use umbel_store::{
    BackendKind, DocumentStore, Expect, ReaderFilter, STORE_TRAITS_VERSION, StoreError,
};
#[cfg(unix)]
use umbel_store_postgres::PgKeyAdmin;
use umbel_store_postgres::{
    ATTEST_KEY, CRATE_NAME, CRATE_VERSION, EpochState, FilesKeyring, Keyring, KeyringBackend,
    NAMING_KEY, PgClock, PgCursorStore, PgDocumentStore, PgPool, PgSpaceContext, PgStateContext,
    Pkcs11Config, Pkcs11KeyService, PostgresKeyring, RotationLease, SCHEMA_VERSION,
    STATE_SPACE_NAME, SchemaName, StoredCertification, TestClock, record_certification,
};
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use crate::backends_pg::{
    PgTomlOptions, render_pg_toml, run_umbel_json, run_with_isolated_softhsm, runtime_pool,
    seed_signed_certification, write_workspace,
};

const MS_PER_HOUR: i64 = 3_600_000;
const MS_PER_DAY: i64 = 86_400_000;

/// Seed a validly MAC-signed `Space`-scope certification row for fast scheduler tests.
fn seed_space_certification(pool: &PgPool, attest_key: &[u8; 32], now_ms: i64) {
    let server = pool.probe_server_info().expect("probe server info");
    let (groups, cases) = CertificationScope::Space.expected_suite_counts();
    let cert = Certification {
        version: 1,
        scope: CertificationScope::Space,
        backend: CertifiedBackend {
            kind: BackendKind::Postgres,
            crate_name: CRATE_NAME.to_owned(),
            crate_version: CRATE_VERSION.to_owned(),
            schema: SCHEMA_VERSION,
        },
        server: Some(server.clone()),
        role: "runtime",
        suite: CertifiedSuite {
            store_traits: STORE_TRAITS_VERSION,
            suite_version: SUITE_VERSION,
            groups,
            cases,
        },
        at: umbel_store::memory::format_instant(now_ms),
        outcome: "passed",
        failures: Vec::new(),
        skipped: Vec::new(),
    };
    let signed = cert.sign(attest_key);
    let mac_hex = signed["mac"]
        .as_str()
        .and_then(|s| s.strip_prefix("hmac-sha256:"))
        .expect("signed certification carries hmac-sha256:<hex>");
    let mut mac_bytes = Vec::with_capacity(32);
    for pair in mac_hex.as_bytes().as_chunks::<2>().0 {
        let hi = (pair[0] as char).to_digit(16).expect("hex") as u8;
        let lo = (pair[1] as char).to_digit(16).expect("hex") as u8;
        mac_bytes.push((hi << 4) | lo);
    }
    let report_json = serde_json::to_vec(&signed).expect("serialize cert report");
    record_certification(
        pool,
        &StoredCertification {
            crate_name: CRATE_NAME.to_owned(),
            crate_version: CRATE_VERSION.to_owned(),
            schema_version: SCHEMA_VERSION,
            server_product: server.product,
            server_major: server.major,
            suite_version: SUITE_VERSION,
            system_identifier: server.system_identifier,
            outcome: "passed".to_owned(),
            report_json,
            mac: mac_bytes,
            recorded_at: now_ms,
        },
    )
    .expect("record signed certification");
}

/// Wait until the keyring holds `epoch` retired with a `retired_at` before the test advances its
/// clock (#4658). The head shows the shrunken `live_epochs` once the retire transaction commits,
/// but the scheduler stamps the keyring's `retired_at` only after that commit, and destruction
/// reads the keyring's stamp (#3939). Advancing the clock in between stamps it at the advanced
/// time, so the recovery window never elapses. Reading the keyring itself, rather than counting
/// a finished tick, also covers a stamp that failed and is made by a later tick's reconcile.
async fn wait_for_keyring_retired(kr: &Arc<Keyring>, schema: &SchemaName, epoch: u64) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let kr_read = Arc::clone(kr);
        let schema_name = schema.as_str().to_owned();
        let epochs = tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| kr_read.backend().list_epochs("pg", &schema_name))
        })
        .await
        .expect("list keyring epochs join")
        .expect("list keyring epochs");
        let entry = epochs.into_iter().find(|e| e.epoch == epoch);
        if entry
            .as_ref()
            .is_some_and(|e| e.state == EpochState::Retired && e.retired_at.is_some())
        {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for the keyring to retire epoch {epoch} (got {entry:?})"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[test]
fn rotation_scheduler_rotates_destroys_respects_lease_and_shuts_down_cleanly() {
    let content = PgCluster::start().expect("start content cluster");
    let toml = render_pg_toml(&PgTomlOptions {
        content: &content,
        pg_keyring: None,
        deletion_delay_days: 0,
        rotate_hours: Some(24),
        recovery_days: Some(30),
        deployment_state: None,
        extra_toml: "",
    });
    let ws = write_workspace(&toml);

    let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
    assert!(init_out.status.success() && init_json["success"] == json!(true));

    let pool = runtime_pool(&content);
    let live_kr_dir = ws.path().join("state").join("keys").join("keyring");
    let files_kr = Arc::new(FilesKeyring::open(&live_kr_dir).expect("open files keyring"));
    let naming_key = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming key");
    let attest_key = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest key");
    let schema = SchemaName::for_space(&naming_key, "main");
    let kr = Arc::new(Keyring::new(files_kr as Arc<dyn KeyringBackend>));

    // Seed a document on epoch 1.
    let ctx = PgSpaceContext::new(
        pool.clone(),
        Arc::clone(&kr),
        "pg",
        "main",
        schema.clone(),
        24,
    );
    let docs = PgDocumentStore::new(ctx);
    let mut doc = samples::document(
        "notes/sched-doc",
        &["space"],
        "scheduler body",
        "trace-sched",
    );
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    docs.put_document(doc, Expect::Any)
        .expect("put initial doc on epoch 1");

    // Start the test clock right at epoch 1's actual creation time (wall clock now) + 25h so
    // epoch 2 is immediately due.
    let t0_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("wall clock")
        .as_millis() as i64;
    let test_clock = Arc::new(TestClock::new(t0_ms + 25 * MS_PER_HOUR));
    let clock_dyn: Arc<dyn PgClock> = Arc::clone(&test_clock) as Arc<dyn PgClock>;

    // Public `Host::start_rotation_scheduler_with` MUST refuse an uncertified backend before
    // spawning any maintenance task.
    let host_uncert = HostBuilder::open(ws.path())
        .expect("open host before certify")
        .seal()
        .expect("seal host before certify");
    let uncert_err = host_uncert
        .start_rotation_scheduler_with(None, RotationSchedulerConfig::default())
        .expect_err("scheduler must refuse uncertified PostgreSQL backend");
    assert_eq!(uncert_err.code(), "STORE_BACKEND_UNCERTIFIED");

    // Record a validly MAC-signed `Space` certification so startup verification succeeds.
    seed_space_certification(&pool, &attest_key, t0_ms);

    // Hold `RotationLease` externally FIRST so the scheduler observes contention and skips!
    let external_lease =
        RotationLease::try_acquire(&pool, &schema).expect("external lease acquired");

    let host = HostBuilder::open(ws.path())
        .expect("open host")
        .seal()
        .expect("seal host");

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("multi-thread tokio runtime");

    rt.block_on(async {
        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let handle = host
            .start_rotation_scheduler_with(
                Some(stop_rx),
                RotationSchedulerConfig {
                    poll_interval: Duration::from_millis(25),
                    max_batches_per_tick: 4,
                    batch_pause: Duration::from_millis(2),
                    clock: Some(Arc::clone(&clock_dyn)),
                },
            )
            .expect("certified backend must start scheduler")
            .expect("scheduler must start for workspace with PostgreSQL space");

        // Hold the external lease until the scheduler has met it at least once (#4103): a fixed
        // sleep let a slow first tick land after the release, recording no contention.
        let contention_deadline = Instant::now() + Duration::from_secs(10);
        while handle.stats().lease_contentions == 0 {
            assert!(
                Instant::now() < contention_deadline,
                "timed out waiting for the scheduler to meet the held lease: {:?}",
                handle.stats()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let ep_while_held = content
            .run_sql_socket(
                content.superuser(),
                content.database(),
                &format!(
                    "SELECT current_epoch FROM {}.head WHERE id = 1",
                    schema.as_str()
                ),
            )
            .expect("read head epoch");
        assert_eq!(
            ep_while_held.trim(),
            "1",
            "scheduler must not rotate while external RotationLease is held"
        );

        // Release external lease -> scheduler rotates to epoch 2 and drains epoch 1.
        tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| external_lease.release())
        })
        .await
        .expect("release external lease join");
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let live_str = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "SELECT current_epoch, array_length(live_epochs, 1) FROM {}.head WHERE id = 1",
                        schema.as_str()
                    ),
                )
                .expect("read head");
            if live_str.trim() == "2|1" {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for scheduler to rotate to epoch 2 (got {live_str:?})"
            );
            tokio::time::sleep(Duration::from_millis(30)).await;
        }

        wait_for_keyring_retired(&kr, &schema, 1).await;

        // Advance TestClock past recovery_days (31 days): scheduler destroys retired epoch 1!
        test_clock.advance_days(31);
        let destroy_deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let state_str = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "SELECT state FROM umbel_meta.epochs WHERE schema_name = '{}' AND epoch = 1",
                        schema.as_str()
                    ),
                )
                .expect("read meta epoch 1");
            if state_str.trim() == "destroyed" {
                break;
            }
            assert!(
                Instant::now() < destroy_deadline,
                "timed out waiting for scheduler to destroy retired epoch 1 (got {state_str:?})"
            );
            tokio::time::sleep(Duration::from_millis(30)).await;
        }

        // Graceful shutdown: signal stop and join within 5 seconds, then prove lease is free.
        let _ = stop_tx.send(true);
        let stats = tokio::time::timeout(Duration::from_secs(5), handle.stop_and_wait())
            .await
            .expect("scheduler must shut down cleanly within timeout")
            .expect("scheduler task must join without panic");
        assert!(
            stats.ticks >= 2,
            "expected multiple scheduler ticks: {stats:?}"
        );
        assert!(
            stats.lease_contentions >= 1,
            "expected lease contention recorded: {stats:?}"
        );
        assert!(
            stats.rotations_started >= 1,
            "expected rotation started: {stats:?}"
        );
        assert!(
            stats.rows_rotated >= 1,
            "expected seeded doc row rewrapped: {stats:?}"
        );
        assert!(
            stats.epochs_destroyed >= 1,
            "expected retired epoch 1 destroyed: {stats:?}"
        );

        // Lease must be immediately acquirable after shutdown.
        let pool_check = pool.clone();
        let schema_check = schema.clone();
        let post_lease = tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| {
                RotationLease::try_acquire(&pool_check, &schema_check)
            })
        })
        .await
        .expect("join")
        .expect("RotationLease must be released after scheduler shutdown");
        let _ = tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| post_lease.release())
        })
        .await;

        // Seeded document remains readable on epoch 2!
        let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
        let docs_for_check = docs.clone();
        let reopened = tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| {
                docs_for_check.get_document("notes/sched-doc", &reader)
            })
        })
        .await
        .expect("join")
        .expect("read doc on epoch 2")
        .expect("doc present");
        assert_eq!(reopened.bytes, b"scheduler body");

        // External watch bridge inter-batch wakeup test:
        // Seed 260 docs (>1 batch of 256) on epoch 2, start a scheduler with a 10-second
        // inter-batch pause, advance the clock to trigger epoch 3, wait until the scheduler holds
        // the lease inside the pause, then trigger ONLY `ext_stop_tx.send(true)` WITHOUT calling
        // `stop_and_wait()`, and verify `RotationLease::try_acquire` succeeds within 2 seconds!
        let docs_seed = docs.clone();
        tokio::task::spawn_blocking(move || {
            umbel_store::blocking::in_blocking(|| {
                for i in 0..260 {
                    let mut d = samples::document(
                        &format!("notes/batch-{i:03}"),
                        &["space"],
                        "batch body",
                        &format!("trace-batch-{i}"),
                    );
                    d.space = "main".to_owned();
                    d.envelope.space = "main".to_owned();
                    docs_seed.put_document(d, Expect::Any).expect("seed batch doc");
                }
            })
        })
        .await
        .expect("seed join");

        test_clock.advance_hours(25);
        let (ext_stop_tx, ext_stop_rx) = tokio::sync::watch::channel(false);
        let pause_handle = host
            .start_rotation_scheduler_with(
                Some(ext_stop_rx),
                RotationSchedulerConfig {
                    poll_interval: Duration::from_millis(20),
                    max_batches_per_tick: 4,
                    batch_pause: Duration::from_secs(10),
                    clock: Some(Arc::clone(&clock_dyn)),
                },
            )
            .expect("start pause scheduler")
            .expect("pause scheduler present");

        // Wait until the scheduler has ACTUALLY committed the first 256-row batch on the new
        // epoch (leaving remaining rows on an older epoch) AND holds the lease inside its 10s
        // inter-batch pause (`Busy`).
        let busy_deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let p = pool.clone();
            let s = schema.clone();
            let got = tokio::task::spawn_blocking(move || {
                umbel_store::blocking::in_blocking(|| RotationLease::try_acquire(&p, &s))
            })
            .await
            .expect("join");
            match got {
                Err(StoreError::Busy) => {
                    let counts = content
                        .run_sql_socket(
                            content.superuser(),
                            content.database(),
                            &format!(
                                "SELECT h.current_epoch, (SELECT count(*) FROM {s}.documents WHERE epoch = h.current_epoch), (SELECT count(*) FROM {s}.documents WHERE epoch < h.current_epoch) FROM {s}.head h WHERE h.id = 1",
                                s = schema.as_str()
                            ),
                        )
                        .expect("read batch progress");
                    let parts: Vec<&str> = counts.trim().split('|').collect();
                    if parts.len() == 3
                        && parts[0].parse::<u64>().unwrap_or(0) >= 3
                        && parts[1].parse::<u64>().unwrap_or(0) >= 256
                        && parts[2].parse::<u64>().unwrap_or(0) > 0
                    {
                        break;
                    }
                    assert!(
                        Instant::now() < busy_deadline,
                        "timed out waiting for first batch commit before inter-batch pause (got {counts:?})"
                    );
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(other) => panic!("unexpected lease probe error: {other}"),
                Ok(l) => {
                    let _ = tokio::task::spawn_blocking(move || {
                        umbel_store::blocking::in_blocking(|| l.release())
                    })
                    .await;
                    assert!(
                        Instant::now() < busy_deadline,
                        "timed out waiting for scheduler to acquire lease during multi-batch pause"
                    );
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            }
        }

        // Send ONLY the external watch signal — do NOT call `stop_and_wait()` yet!
        let _ = ext_stop_tx.send(true);
        let release_deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let p = pool.clone();
            let s = schema.clone();
            let got = tokio::task::spawn_blocking(move || {
                umbel_store::blocking::in_blocking(|| RotationLease::try_acquire(&p, &s))
            })
            .await
            .expect("join");
            match got {
                Ok(l) => {
                    let _ = tokio::task::spawn_blocking(move || {
                        umbel_store::blocking::in_blocking(|| l.release())
                    })
                    .await;
                    break;
                }
                Err(StoreError::Busy) => {
                    assert!(
                        Instant::now() < release_deadline,
                        "external watch bridge did not wake inter-batch pause and release lease within 2s"
                    );
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(other) => panic!("unexpected lease probe error during release: {other}"),
            }
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), pause_handle.stop_and_wait())
            .await
            .expect("pause scheduler join")
            .expect("pause scheduler no panic");
    });
}

#[cfg(unix)]
#[test]
fn scheduler_credits_epoch_in_use_refusal_when_later_destruction_fails() {
    let cluster = PgCluster::start().expect("start pg cluster");
    let toml_cfg = render_pg_toml(&PgTomlOptions {
        content: &cluster,
        pg_keyring: None,
        deletion_delay_days: 0,
        rotate_hours: Some(168),
        recovery_days: Some(1),
        deployment_state: None,
        extra_toml: "",
    });
    let ws = write_workspace(&toml_cfg);
    let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
    assert!(
        init_out.status.success() && init_json["success"] == json!(true),
        "store-init failed: {init_json}"
    );

    let pool = runtime_pool(&cluster);
    let keyring_dir = ws.path().join("state").join("keys").join("keyring");
    let t0_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("wall clock")
        .as_millis() as i64;
    let test_clock = Arc::new(TestClock::new(t0_ms));
    let clock_dyn: Arc<dyn PgClock> = Arc::clone(&test_clock) as Arc<dyn PgClock>;

    let files_kr = Arc::new(
        FilesKeyring::open_with_clock(&keyring_dir, Arc::clone(&clock_dyn))
            .expect("open files keyring"),
    );
    let naming_key = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming key");
    let attest_key = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest key");
    let schema = SchemaName::for_space(&naming_key, "main");
    let kr = Arc::new(Keyring::new(files_kr as Arc<dyn KeyringBackend>));

    // Seed doc on epoch 1, then rotate through epoch 2 -> epoch 3 so BOTH epochs 1 and 2 are
    // retired cleanly and `head.rotation_state = 'idle'`.
    let ctx = PgSpaceContext::new(
        pool.clone(),
        Arc::clone(&kr),
        "pg",
        "main",
        schema.clone(),
        168,
    );
    let docs = PgDocumentStore::new(ctx);
    let mut doc = samples::document(
        "notes/partial-eiu",
        &["space"],
        "partial refusal body",
        "trace-partial-eiu",
    );
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    docs.put_document(doc, Expect::Any)
        .expect("put initial doc on epoch 1");

    let admin = PgKeyAdmin::new(
        pool.clone(),
        Arc::clone(&kr),
        "pg",
        "main",
        schema.clone(),
        168,
    )
    .with_clock(Arc::clone(&clock_dyn));
    test_clock.advance_hours(1);
    admin
        .rekey_on_demand(true, 1, None)
        .expect("rotate to epoch 2");
    test_clock.advance_hours(1);
    admin
        .rekey_on_demand(true, 1, None)
        .expect("rotate to epoch 3");

    // Simulate a stray row still referencing retired epoch 1 so destroying epoch 1 hits
    // `StoreError::EpochInUse`, while retired epoch 2 has zero referencing rows.
    cluster
        .run_sql_tcp(
            cluster.superuser(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; UPDATE {}.documents SET epoch = 1; COMMIT;",
                schema.as_str()
            ),
        )
        .expect("pin document row back to retired epoch 1");

    // Advance past `recovery_days = 1` (while remaining well below `rotate_hours = 168`), so step 3
    // attempts to destroy retired epochs 1 (EpochInUse) and 2 (fails when the leaf epoch directory
    // is read-only).
    test_clock.set_ms(t0_ms + 2 * MS_PER_DAY + MS_PER_HOUR);
    seed_space_certification(&pool, &attest_key, t0_ms);

    let leaf_epochs_dir = keyring_dir.join("epochs").join("pg").join(schema.as_str());
    assert!(
        leaf_epochs_dir.is_dir(),
        "expected leaf epoch directory {}",
        leaf_epochs_dir.display()
    );
    assert!(
        leaf_epochs_dir.join("epoch-2.key").exists(),
        "expected epoch-2.key before scheduler run"
    );
    fs::set_permissions(&leaf_epochs_dir, fs::Permissions::from_mode(0o500))
        .expect("chmod leaf epochs dir read-only to force epoch 2 destruction error");

    let host = HostBuilder::open(ws.path())
        .expect("open host")
        .seal()
        .expect("seal host");
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("multi-thread tokio runtime");

    let state_path = keyring_dir.join("state.json");
    let epoch2_key = format!("pg/{}/2", schema.as_str());
    let stats = rt.block_on(async {
        let handle = host
            .start_rotation_scheduler_with(
                None,
                RotationSchedulerConfig {
                    poll_interval: Duration::from_millis(25),
                    max_batches_per_tick: 4,
                    batch_pause: Duration::from_millis(5),
                    clock: Some(Arc::clone(&clock_dyn)),
                },
            )
            .expect("start scheduler")
            .expect("scheduler handle");
        // Poll durable `state.json` until the scheduler actually reaches epoch 2's destruction
        // attempt (transitioning it to `destroying` before `unlinkat` fails), avoiding any
        // fixed-sleep race on loaded runners.
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(raw) = fs::read_to_string(&state_path)
                && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw)
                && parsed["epochs"][&epoch2_key]["state"] == json!("destroying")
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for scheduler to transition epoch 2 into `destroying`"
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        handle
            .stop_and_wait()
            .await
            .expect("scheduler join cleanly")
    });

    // Restore permissions before inspecting files / tempdir drop.
    let _ = fs::set_permissions(&leaf_epochs_dir, fs::Permissions::from_mode(0o700));

    assert!(
        stats.epoch_in_use_refusals >= 1,
        "scheduler must credit epoch_in_use_refusals even when a subsequent destruction fails: {stats:?}"
    );
    assert_eq!(
        stats.lease_contentions, 0,
        "non-lease destruction failure must not be miscounted as lease contention: {stats:?}"
    );
    assert_eq!(
        stats.epochs_destroyed, 0,
        "epoch 2 destruction must fail deterministically instead of succeeding: {stats:?}"
    );

    // Confirm durable state: epoch 1 stayed `retired`, epoch 2 stopped in `destroying`, and
    // epoch 2's key file was NOT deleted.
    let state_json: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(keyring_dir.join("state.json")).expect("read state.json"),
    )
    .expect("parse state.json");
    assert_eq!(
        state_json["epochs"][format!("pg/{}/1", schema.as_str())]["state"],
        json!("retired"),
        "epoch 1 must remain retired after EpochInUse"
    );
    assert_eq!(
        state_json["epochs"][format!("pg/{}/2", schema.as_str())]["state"],
        json!("destroying"),
        "epoch 2 must remain in durable `destroying` state after unlinkat failure"
    );
    assert!(
        leaf_epochs_dir.join("epoch-2.key").exists(),
        "epoch 2 key file must still exist after failed unlinkat"
    );
}

#[test]
fn scheduler_rotates_and_destroys_shared_state_and_gates_on_serving_admission() {
    run_with_isolated_softhsm(
        "keyring_ops_scheduler::scheduler_rotates_and_destroys_shared_state_and_gates_on_serving_admission",
        |hsm| {
            let content = PgCluster::start().expect("start shared content/state cluster");
            let kr_cluster = PgCluster::start().expect("start keyring cluster");
            const SHARED_AUTH_TOML: &str = r#"
[principal]
local_id = "corp/ops"

[http]
bind = "127.0.0.1:0"
public_url = "https://umbel.example.com/mcp"
allowed_hosts = ["umbel.example.com"]

[auth]
mode = "oauth"

[auth.namespaces.corp]

[auth.issuers.corp-idp]
issuer = "https://idp.example.com"
access_tokens = true
namespace = "corp"
"#;
            let toml_cfg = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&kr_cluster, &hsm)),
                deletion_delay_days: 0,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: Some("pg"),
                extra_toml: SHARED_AUTH_TOML,
            })
            .replace("[deployment]\n", "[deployment]\ninstances = \"shared\"\n")
            .replace(
                "[spaces.local]\ntitle = \"Local embedded space\"\n",
                "[spaces.local]\nbackend = \"pg\"\ntitle = \"Local shared space\"\n",
            );
            let ws = write_workspace(&toml_cfg);
            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );

            let t0_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("wall clock")
                .as_millis() as i64;
            seed_signed_certification(&content, &kr_cluster, &hsm, CertificationScope::Full, t0_ms);

            let content_pool = runtime_pool(&content);
            let kr_pool = runtime_pool(&kr_cluster);
            let ks = Arc::new(
                Pkcs11KeyService::open(Pkcs11Config {
                    module_path: hsm.module_path.clone(),
                    token_label: hsm.token_label.clone(),
                    pin: Zeroizing::new(hsm.pin.clone()),
                    deletion_delay_days: 0,
                })
                .expect("open pkcs11"),
            );
            let pg_kr = Arc::new(PostgresKeyring::new(kr_pool, ks));
            let kr = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
            let naming_key = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
            let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);

            // Seed a `@state` cursor row on epoch 1.
            let state_ctx = PgStateContext::new(
                content_pool.clone(),
                Arc::clone(&kr),
                "pg".to_owned(),
                state_schema.clone(),
                24,
            );
            let cursors = PgCursorStore::new(state_ctx);
            let cursor_rec = CursorRecord {
                version: umbel::CURSOR_FILE_VERSION,
                actor: CursorActor {
                    kind: "service".to_owned(),
                    id: "sched-test".to_owned(),
                },
                consumer: "sched-consumer".to_owned(),
                cursor: "v2:main:42".to_owned(),
                updated_at: "2026-12-03T00:00:00Z".to_owned(),
            };
            let cursor_key = "a".repeat(64);
            cursors
                .write("main", &cursor_key, &cursor_rec)
                .expect("seed @state cursor on epoch 1");

            // Calling `start_rotation_scheduler` outside a Tokio runtime returns an explicit
            // error rather than panicking.
            let host_no_rt = HostBuilder::open(ws.path())
                .expect("open host")
                .seal()
                .expect("seal host");
            let no_rt_err = host_no_rt
                .start_rotation_scheduler(None)
                .expect_err("starting scheduler outside Tokio runtime must return HostError");
            assert!(
                no_rt_err.message().contains("Tokio runtime"),
                "unexpected error: {no_rt_err:?}"
            );
            drop(host_no_rt);

            // Advance TestClock past `rotate_hours = 24`: scheduler must rotate `@state` from
            // epoch 1 -> epoch 2, rewrap the seeded cursor row, and then destroy epoch 1 once
            // `recovery_days = 30` elapses.
            let test_clock = Arc::new(TestClock::new(t0_ms + 25 * MS_PER_HOUR));
            let clock_dyn: Arc<dyn PgClock> = Arc::clone(&test_clock) as Arc<dyn PgClock>;

            let host = HostBuilder::open(ws.path())
                .expect("open shared host")
                .seal()
                .expect("seal shared host");
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .expect("tokio runtime");

            rt.block_on(async {
                let handle = host
                    .start_rotation_scheduler_with(
                        None,
                        RotationSchedulerConfig {
                            poll_interval: Duration::from_millis(25),
                            max_batches_per_tick: 4,
                            batch_pause: Duration::from_millis(2),
                            clock: Some(Arc::clone(&clock_dyn)),
                        },
                    )
                    .expect("certified shared host starts scheduler")
                    .expect("scheduler handle present");

                // 1. `@state` rotates to epoch 2 and drains epoch 1.
                let rot_deadline = Instant::now() + Duration::from_secs(15);
                loop {
                    let row = content
                        .run_sql_socket(
                            content.superuser(),
                            content.database(),
                            &format!(
                                "SELECT current_epoch, array_length(live_epochs, 1) FROM {}.head WHERE id = 1",
                                state_schema.as_str()
                            ),
                        )
                        .expect("read @state head");
                    if row.trim() == "2|1" {
                        break;
                    }
                    assert!(
                        Instant::now() < rot_deadline,
                        "timed out waiting for scheduler to rotate @state to epoch 2 (got {row:?})"
                    );
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }

                // 2. While this host holds its active serving lease (recovery_days = 30), a second
                //    host configured with an incompatible `recovery_days = 1` must be refused
                //    admission and run ZERO ticks (never destroying epoch 1 early!).
                let bad_toml = render_pg_toml(&PgTomlOptions {
                    content: &content,
                    pg_keyring: Some((&kr_cluster, &hsm)),
                    deletion_delay_days: 0,
                    rotate_hours: Some(24),
                    recovery_days: Some(1),
                    deployment_state: Some("pg"),
                    extra_toml: SHARED_AUTH_TOML,
                })
                .replace("[deployment]\n", "[deployment]\ninstances = \"shared\"\n")
                .replace(
                    "[spaces.local]\ntitle = \"Local embedded space\"\n",
                    "[spaces.local]\nbackend = \"pg\"\ntitle = \"Local shared space\"\n",
                );
                let bad_ws = write_workspace(&bad_toml);
                let bad_host = HostBuilder::open(bad_ws.path())
                    .expect("open mismatched peer")
                    .seal()
                    .expect("seal mismatched peer");
                let peer_err = bad_host
                    .start_rotation_scheduler_with(
                        None,
                        RotationSchedulerConfig {
                            poll_interval: Duration::from_millis(20),
                            max_batches_per_tick: 2,
                            batch_pause: Duration::from_millis(2),
                            clock: Some(Arc::new(TestClock::new(t0_ms + 3 * MS_PER_DAY))),
                        },
                    )
                    .expect_err("incompatible peer must be refused before running any tick");
                assert!(
                    !peer_err.message().is_empty(),
                    "peer refusal must explain mismatch"
                );
                let ep1_after_refusal = content
                    .run_sql_socket(
                        content.superuser(),
                        content.database(),
                        &format!(
                            "SELECT state FROM umbel_meta.epochs WHERE schema_name = '{}' AND epoch = 1",
                            state_schema.as_str()
                        ),
                    )
                    .expect("read @state epoch 1");
                assert_eq!(
                    ep1_after_refusal.trim(),
                    "retired",
                    "incompatible peer must NOT have destroyed @state epoch 1"
                );

                wait_for_keyring_retired(&kr, &state_schema, 1).await;

                // 3. Advance the admitted host's clock past `recovery_days = 30`: `@state` epoch 1
                //    is destroyed cleanly!
                test_clock.advance_days(31);
                let destroy_deadline = Instant::now() + Duration::from_secs(15);
                loop {
                    let st = content
                        .run_sql_socket(
                            content.superuser(),
                            content.database(),
                            &format!(
                                "SELECT state FROM umbel_meta.epochs WHERE schema_name = '{}' AND epoch = 1",
                                state_schema.as_str()
                            ),
                        )
                        .expect("read @state epoch 1 state");
                    if st.trim() == "destroyed" {
                        break;
                    }
                    assert!(
                        Instant::now() < destroy_deadline,
                        "timed out waiting for scheduler to destroy @state epoch 1 (got {st:?})"
                    );
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }

                let stats = tokio::time::timeout(Duration::from_secs(5), handle.stop_and_wait())
                    .await
                    .expect("shared scheduler shuts down within timeout")
                    .expect("shared scheduler joins cleanly");
                assert!(
                    stats.rotations_started >= 1 && stats.epochs_destroyed >= 1,
                    "expected @state rotation and destruction counted: {stats:?}"
                );
            });

            // Seeded `@state` cursor remains readable on epoch 2 after epoch 1 destruction!
            let reopened_cursor = cursors
                .read("main", &cursor_key, &[])
                .expect("read cursor on epoch 2")
                .expect("cursor present");
            assert_eq!(reopened_cursor.record.cursor, "v2:main:42");
        },
    );
}
