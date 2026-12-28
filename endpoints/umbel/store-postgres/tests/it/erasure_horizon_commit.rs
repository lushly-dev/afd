//! Recovery and partial-failure integration tests for Phase 6 step 8 keyring operations
//! (commit-drop proxy reconciliation for committed vs unknown root-rotation outcomes).

use std::fs;
use std::sync::Arc;
use std::time::Duration;

use umbel_store_postgres::{
    ATTEST_KEY, KeyService, KeyState, Keyring, KeyringBackend, NAMING_KEY, PgAdminConnection,
    PgClock, PgConnectConfig, PgEndpoint, PgKeyAdmin, PgPool, PgRoleCredentials, PostgresKeyring,
    STATE_LOOKUP_KEY, SchemaName, TestClock, TestKeyService, host_key_name, migrate_keyring,
    migrate_meta, migrate_space,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use crate::support::{KEYRING_RELOAD, open_runtime_and_admin};

const T0_MS: i64 = 1_770_000_000_000;
const ROTATE_HOURS: u64 = 24;
const RECOVERY_DAYS: u64 = 30;

/// Deterministic Unix-socket proxy that intercepts PostgreSQL `COMMIT` SimpleQuery (`'Q'`),
/// forwards it to PostgreSQL, waits for PostgreSQL's `'Z'` (`ReadyForQuery`, proving commit
/// durability), and then severs the client connection without delivering the acknowledgement.
#[cfg(unix)]
struct CommitDropProxy {
    dir: tempfile::TempDir,
    port: u16,
    arm_drop: Arc<std::sync::atomic::AtomicBool>,
    arm_abort: Arc<std::sync::atomic::AtomicBool>,
    arm_only_after_epoch_insert: Arc<std::sync::atomic::AtomicBool>,
    arm_only_after_state_update: Arc<std::sync::atomic::AtomicBool>,
    drop_on_xact_status: Arc<std::sync::atomic::AtomicBool>,
    reject_all: Arc<std::sync::atomic::AtomicBool>,
    stop: Arc<std::sync::atomic::AtomicBool>,
    active_sockets: Arc<std::sync::Mutex<Vec<std::os::unix::net::UnixStream>>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

#[cfg(unix)]
impl CommitDropProxy {
    fn start(target_socket_dir: &std::path::Path, port: u16) -> Self {
        use std::io::{Read, Write};
        use std::net::Shutdown;
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::{UnixListener, UnixStream};
        use std::sync::atomic::{AtomicBool, Ordering};

        let dir = tempfile::tempdir().expect("proxy socket dir");
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).expect("chmod 0700");
        let listen_path = dir.path().join(format!(".s.PGSQL.{port}"));
        let upstream_path = target_socket_dir.join(format!(".s.PGSQL.{port}"));
        let listener = UnixListener::bind(&listen_path).expect("bind proxy socket");
        listener
            .set_nonblocking(true)
            .expect("nonblocking proxy listener");

        let arm_drop = Arc::new(AtomicBool::new(false));
        let arm_abort = Arc::new(AtomicBool::new(false));
        let arm_only_after_epoch_insert = Arc::new(AtomicBool::new(false));
        let arm_only_after_state_update = Arc::new(AtomicBool::new(false));
        let drop_on_xact_status = Arc::new(AtomicBool::new(false));
        let reject_all = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let active_sockets: Arc<std::sync::Mutex<Vec<UnixStream>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));

        let arm_c = Arc::clone(&arm_drop);
        let arm_ab_c = Arc::clone(&arm_abort);
        let arm_ep_c = Arc::clone(&arm_only_after_epoch_insert);
        let arm_st_c = Arc::clone(&arm_only_after_state_update);
        let drop_xact_c = Arc::clone(&drop_on_xact_status);
        let rej_c = Arc::clone(&reject_all);
        let stop_c = Arc::clone(&stop);
        let socks_c = Arc::clone(&active_sockets);

        let handle = std::thread::spawn(move || {
            let mut workers = Vec::new();
            while !stop_c.load(Ordering::Acquire) {
                let (mut client, _) = match listener.accept() {
                    Ok(pair) => pair,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(_) => break,
                };
                if rej_c.load(Ordering::Acquire) {
                    let _ = client.shutdown(Shutdown::Both);
                    continue;
                }
                let Ok(mut upstream) = UnixStream::connect(&upstream_path) else {
                    let _ = client.shutdown(Shutdown::Both);
                    continue;
                };
                let _ = client.set_nonblocking(false);
                let _ = upstream.set_nonblocking(false);

                if let (Ok(c_clone), Ok(u_clone)) = (client.try_clone(), upstream.try_clone()) {
                    let mut guard = socks_c
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    guard.push(c_clone);
                    guard.push(u_clone);
                }

                let arm_conn = Arc::clone(&arm_c);
                let arm_ab_conn = Arc::clone(&arm_ab_c);
                let arm_ep_conn = Arc::clone(&arm_ep_c);
                let arm_st_conn = Arc::clone(&arm_st_c);
                let drop_xact_conn = Arc::clone(&drop_xact_c);
                let worker = std::thread::spawn(move || {
                    let drop_reply = Arc::new(AtomicBool::new(false));
                    let drop_reply_s2c = Arc::clone(&drop_reply);
                    let mut saw_epoch_insert = false;
                    let mut saw_state_update = false;

                    let Ok(mut client_w) = client.try_clone() else {
                        return;
                    };
                    let Ok(mut upstream_r) = upstream.try_clone() else {
                        return;
                    };

                    let s2c = std::thread::spawn(move || {
                        let mut hdr = [0u8; 5];
                        let mut saw_tx_end = false;
                        while upstream_r.read_exact(&mut hdr).is_ok() {
                            let tag = hdr[0];
                            let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
                            if len < 4 {
                                break;
                            }
                            let mut body = vec![0u8; len - 4];
                            if upstream_r.read_exact(&mut body).is_err() {
                                break;
                            }
                            if drop_reply_s2c.load(Ordering::Acquire) {
                                if (tag == b'C'
                                    && (body.as_slice() == b"COMMIT\0"
                                        || body.as_slice() == b"ROLLBACK\0"))
                                    || tag == b'E'
                                {
                                    saw_tx_end = true;
                                }
                                if saw_tx_end && tag == b'Z' && body.as_slice() == b"I" {
                                    // PostgreSQL finished COMMIT/ROLLBACK and sent idle
                                    // ReadyForQuery('I'); drop the client without delivering the
                                    // acknowledgement (never drop early on a pipelined Close/Sync
                                    // ReadyForQuery('T') while COMMIT is still in flight).
                                    let _ = client_w.shutdown(Shutdown::Both);
                                    break;
                                }
                                continue;
                            }
                            if client_w.write_all(&hdr).is_err()
                                || client_w.write_all(&body).is_err()
                            {
                                break;
                            }
                        }
                    });

                    // First message from client is PostgreSQL StartupMessage (4-byte length, no tag).
                    let mut len_buf = [0u8; 4];
                    if client.read_exact(&mut len_buf).is_ok() {
                        let startup_len = u32::from_be_bytes(len_buf) as usize;
                        if startup_len >= 4 {
                            let mut rest = vec![0u8; startup_len - 4];
                            if client.read_exact(&mut rest).is_ok()
                                && upstream.write_all(&len_buf).is_ok()
                                && upstream.write_all(&rest).is_ok()
                            {
                                let mut hdr = [0u8; 5];
                                while client.read_exact(&mut hdr).is_ok() {
                                    let tag = hdr[0];
                                    let len = u32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]])
                                        as usize;
                                    if len < 4 {
                                        break;
                                    }
                                    let mut body = vec![0u8; len - 4];
                                    if client.read_exact(&mut body).is_err() {
                                        break;
                                    }
                                    if tag == b'P' {
                                        let sql = String::from_utf8_lossy(&body);
                                        if drop_xact_conn.load(Ordering::Acquire)
                                            && sql.contains("pg_xact_status")
                                        {
                                            let _ = client.shutdown(Shutdown::Both);
                                            break;
                                        }
                                        if sql.contains("INSERT INTO umbel_keyring.epoch_keys")
                                            || sql.contains("umbel_keyring.epoch_create(")
                                            || sql.contains(
                                                "umbel_keyring.period_activate_and_create_epoch(",
                                            )
                                        {
                                            saw_epoch_insert = true;
                                        }
                                        if sql.contains("UPDATE umbel_keyring.state")
                                            || sql.contains("umbel_keyring.epoch_create(")
                                            || sql.contains(
                                                "umbel_keyring.period_activate_and_create_epoch(",
                                            )
                                            || sql.contains("umbel_keyring.epoch_destroy(")
                                            || sql.contains(
                                                "umbel_keyring.state_record_backup_verified(",
                                            )
                                        {
                                            saw_state_update = true;
                                        }
                                    }
                                    if tag == b'Q' {
                                        let q = String::from_utf8_lossy(&body)
                                            .trim_end_matches('\0')
                                            .trim()
                                            .to_ascii_uppercase();
                                        let gate_ok = (!arm_ep_conn.load(Ordering::Acquire)
                                            || saw_epoch_insert)
                                            && (!arm_st_conn.load(Ordering::Acquire)
                                                || saw_state_update);
                                        if q == "COMMIT" && gate_ok {
                                            if arm_ab_conn.swap(false, Ordering::AcqRel) {
                                                // Replace `COMMIT` with `ROLLBACK` upstream and
                                                // drop the client after PostgreSQL finishes
                                                // aborting, so `pg_xact_status(xid8)` is
                                                // deterministically `'aborted'`.
                                                drop_reply.store(true, Ordering::Release);
                                                let rb = b"ROLLBACK\0";
                                                let mut rb_hdr = [0u8; 5];
                                                rb_hdr[0] = b'Q';
                                                rb_hdr[1..5].copy_from_slice(
                                                    &((rb.len() + 4) as u32).to_be_bytes(),
                                                );
                                                let _ = upstream.write_all(&rb_hdr);
                                                let _ = upstream.write_all(rb);
                                                continue;
                                            }
                                            if arm_conn.swap(false, Ordering::AcqRel) {
                                                drop_reply.store(true, Ordering::Release);
                                            }
                                        }
                                    }
                                    if upstream.write_all(&hdr).is_err()
                                        || upstream.write_all(&body).is_err()
                                    {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    let _ = upstream.shutdown(Shutdown::Both);
                    let _ = client.shutdown(Shutdown::Both);
                    let _ = s2c.join();
                });
                workers.push(worker);
            }
            for w in workers {
                let _ = w.join();
            }
        });

        Self {
            dir,
            port,
            arm_drop,
            arm_abort,
            arm_only_after_epoch_insert,
            arm_only_after_state_update,
            drop_on_xact_status,
            reject_all,
            stop,
            active_sockets,
            handle: Some(handle),
        }
    }

    fn arm_state_update_commit_drop(&self) {
        self.arm_only_after_epoch_insert
            .store(false, std::sync::atomic::Ordering::Release);
        self.arm_only_after_state_update
            .store(true, std::sync::atomic::Ordering::Release);
        self.arm_abort
            .store(false, std::sync::atomic::Ordering::Release);
        self.arm_drop
            .store(true, std::sync::atomic::Ordering::Release);
    }

    fn arm_state_update_commit_abort(&self) {
        self.arm_only_after_epoch_insert
            .store(false, std::sync::atomic::Ordering::Release);
        self.arm_only_after_state_update
            .store(true, std::sync::atomic::Ordering::Release);
        self.arm_drop
            .store(false, std::sync::atomic::Ordering::Release);
        self.arm_abort
            .store(true, std::sync::atomic::Ordering::Release);
    }

    fn arm_epoch_insert_commit_drop(&self) {
        self.arm_only_after_state_update
            .store(false, std::sync::atomic::Ordering::Release);
        self.arm_only_after_epoch_insert
            .store(true, std::sync::atomic::Ordering::Release);
        self.arm_abort
            .store(false, std::sync::atomic::Ordering::Release);
        self.arm_drop
            .store(true, std::sync::atomic::Ordering::Release);
    }

    fn endpoint(&self) -> PgEndpoint {
        PgEndpoint::Socket {
            dir: self.dir.path().to_path_buf(),
            port: Some(self.port),
        }
    }
}

#[cfg(unix)]
impl Drop for CommitDropProxy {
    fn drop(&mut self) {
        use std::net::Shutdown;
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        let sockets = {
            let mut guard = self
                .active_sockets
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            std::mem::take(&mut *guard)
        };
        for s in sockets {
            let _ = s.shutdown(Shutdown::Both);
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

/// Deterministic lost-`COMMIT`-acknowledgement tests exercising BOTH `PgXactOutcome::Committed`
/// and `PgXactOutcome::Unknown` across `rotate_root_key_with_partial`,
/// `rotate_host_keys_with_partial`, and `ensure_epoch_key`, proving newly created active keys are
/// never destroyed on lost acknowledgement or unknown outcome.
#[cfg(unix)]
#[test]
fn lost_commit_ack_reconciles_committed_and_unknown_without_destroying_live_keys() {
    let keyring_pg = PgCluster::start().expect("start keyring cluster");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (direct_pool, direct_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&direct_admin, keyring_pg.runtime().user()).expect("migrate keyring");
    let ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        0,
    ));
    let ks_dyn: Arc<dyn KeyService> = ks.clone();
    let direct_kr = Arc::new(
        PostgresKeyring::new(direct_pool.clone(), Arc::clone(&ks_dyn))
            .with_clock(Arc::clone(&clock_dyn)),
    );
    let naming = direct_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let _ = direct_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let _ = direct_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");
    let _ = direct_kr
        .get_or_create_long_lived(&host_key_name("approval"))
        .expect("host:approval");
    let schema = SchemaName::for_space(&naming, "alpha");

    let proxy = CommitDropProxy::start(keyring_pg.socket_dir(), keyring_pg.port());
    let proxy_admin_cfg = || {
        PgConnectConfig::admin(
            proxy.endpoint(),
            keyring_pg.database(),
            PgRoleCredentials::with_password(
                keyring_pg.admin().user(),
                keyring_pg.admin().password(),
            ),
        )
    };
    let proxy_runtime_cfg = || {
        PgConnectConfig::runtime(
            proxy.endpoint(),
            keyring_pg.database(),
            PgRoleCredentials::with_password(
                keyring_pg.runtime().user(),
                keyring_pg.runtime().password(),
            ),
        )
        .with_pool_size(1)
    };

    // --- 1. `PgXactOutcome::Committed` on `rotate_root_key_with_partial` ---
    let proxy_admin = PgAdminConnection::connect(proxy_admin_cfg()).expect("proxy admin");
    let root_before = direct_kr
        .root_key_info()
        .expect("root before")
        .handle
        .expect("handle");
    proxy.arm_state_update_commit_drop();
    let root_err = direct_kr
        .rotate_root_key_with_partial(&proxy_admin)
        .expect_err("dropped COMMIT ack must fail");
    assert!(
        !root_err.commit_unknown,
        "pg_xact_status='committed' must set commit_unknown=false: {root_err:?}"
    );
    let committed = root_err
        .committed
        .expect("committed RootRotateReport must be returned on lost COMMIT ack");
    assert_eq!(committed.previous_handle, root_before);
    assert_eq!(
        ks.state(&committed.new_handle).expect("ks state"),
        KeyState::Active,
        "committed new root handle MUST remain Active and never be destroyed"
    );
    assert_eq!(
        direct_kr.root_key_info().expect("root after").handle,
        Some(committed.new_handle)
    );

    // --- 2. `PgXactOutcome::Committed` on `rotate_host_keys_with_partial` ---
    let proxy_admin2 = PgAdminConnection::connect(proxy_admin_cfg()).expect("proxy admin 2");
    proxy.arm_state_update_commit_drop();
    let host_err = direct_kr
        .rotate_host_keys_with_partial(&proxy_admin2)
        .expect_err("dropped COMMIT ack must fail host rotation");
    assert!(
        host_err.committed && !host_err.commit_unknown,
        "pg_xact_status='committed' must classify host-key lost COMMIT ack as committed: {host_err:?}"
    );
    assert_eq!(host_err.affected_keys, vec!["host:approval".to_owned()]);

    // --- 3. `PgXactOutcome::Committed` on `ensure_epoch_key` (new period allocation) ---
    let proxy_pool = PgPool::connect_runtime(proxy_runtime_cfg()).expect("proxy pool");
    let proxy_kr =
        PostgresKeyring::new(proxy_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn));
    proxy.arm_epoch_insert_commit_drop();
    let _ep1 = proxy_kr
        .ensure_epoch_key("main", schema.as_str(), 1, 10)
        .expect("ensure_epoch_key must recover cleanly via pg_xact_status='committed'");
    let p10_handle = keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            "SELECT key_handle FROM umbel_keyring.period_keys WHERE backend_id = 'main' AND period_id = 10;",
        )
        .expect("query period 10 handle");
    let p10_h = umbel_store_postgres::KeyHandle::parse(p10_handle.trim()).expect("parse handle");
    assert_eq!(
        ks.state(&p10_h).expect("p10 state"),
        KeyState::Active,
        "committed period key MUST remain Active after lost COMMIT ack"
    );

    // --- 3b. `PgXactOutcome::Aborted` on root + host rotation via proxy-injected abort ---
    let root_before_abort = direct_kr
        .root_key_info()
        .expect("root before abort")
        .handle
        .expect("root handle");
    let proxy_admin_ab1 = PgAdminConnection::connect(proxy_admin_cfg()).expect("proxy admin ab1");
    proxy.arm_state_update_commit_abort();
    let root_aborted = direct_kr
        .rotate_root_key_with_partial(&proxy_admin_ab1)
        .expect_err("proxy-aborted COMMIT must fail root rotation");
    assert!(
        root_aborted.committed.is_none() && !root_aborted.commit_unknown,
        "pg_xact_status='aborted' must classify proxy-aborted COMMIT as clean rollback: {root_aborted:?}"
    );
    assert!(
        root_aborted.attempted_new_handle.is_none(),
        "definitively aborted root rotation must destroy unused new root handle"
    );
    assert_eq!(
        direct_kr.root_key_info().expect("root after abort").handle,
        Some(root_before_abort)
    );

    let proxy_admin_ab2 = PgAdminConnection::connect(proxy_admin_cfg()).expect("proxy admin ab2");
    proxy.arm_state_update_commit_abort();
    let host_aborted = direct_kr
        .rotate_host_keys_with_partial(&proxy_admin_ab2)
        .expect_err("proxy-aborted COMMIT must fail host rotation");
    assert!(
        !host_aborted.committed
            && !host_aborted.commit_unknown
            && host_aborted.affected_keys.is_empty(),
        "pg_xact_status='aborted' must classify proxy-aborted host rotation as clean rollback: {host_aborted:?}"
    );

    // --- 4. `PgXactOutcome::Unknown` (unreachable pool during reconciliation) ---
    let dead_proxy = CommitDropProxy::start(keyring_pg.socket_dir(), keyring_pg.port());
    dead_proxy
        .drop_on_xact_status
        .store(true, std::sync::atomic::Ordering::Release);
    let dead_pool = PgPool::connect_runtime(
        PgConnectConfig::runtime(
            dead_proxy.endpoint(),
            keyring_pg.database(),
            PgRoleCredentials::with_password(
                keyring_pg.runtime().user(),
                keyring_pg.runtime().password(),
            ),
        )
        .with_pool_size(1),
    )
    .expect("connect dead_pool with pg_xact_status drop enabled");
    let blind_kr =
        PostgresKeyring::new(dead_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn));

    // (a) `rotate_root_key_with_partial` -> `commit_unknown == true`, new handle preserved Active!
    let proxy_admin3 = PgAdminConnection::connect(proxy_admin_cfg()).expect("proxy admin 3");
    proxy.arm_state_update_commit_drop();
    let unk_root = blind_kr
        .rotate_root_key_with_partial(&proxy_admin3)
        .expect_err("lost COMMIT ack with unreachable reconciliation must fail");
    assert!(
        unk_root.committed.is_none() && unk_root.commit_unknown,
        "unreachable reconciliation must classify as commit_unknown=true: {unk_root:?}"
    );
    let preserved_root = unk_root
        .attempted_new_handle
        .expect("attempted_new_handle must be preserved on Unknown");
    assert_eq!(
        ks.state(&preserved_root).expect("preserved root state"),
        KeyState::Active,
        "new root handle MUST NOT be destroyed when COMMIT outcome is Unknown"
    );

    // (b) `rotate_host_keys_with_partial` -> `commit_unknown == true`, `affected_keys` preserved!
    let proxy_admin4 = PgAdminConnection::connect(proxy_admin_cfg()).expect("proxy admin 4");
    proxy.arm_state_update_commit_drop();
    let unk_host = blind_kr
        .rotate_host_keys_with_partial(&proxy_admin4)
        .expect_err("host lost COMMIT ack with unreachable reconciliation must fail");
    assert!(
        !unk_host.committed && unk_host.commit_unknown,
        "unreachable host reconciliation must classify as commit_unknown=true: {unk_host:?}"
    );
    assert_eq!(unk_host.affected_keys, vec!["host:approval".to_owned()]);

    // (c) `ensure_epoch_key` with a proxy that drops COMMIT AND refuses reconnect -> Unknown!
    let one_shot_proxy = CommitDropProxy::start(keyring_pg.socket_dir(), keyring_pg.port());
    let one_shot_pool = PgPool::connect_runtime(
        PgConnectConfig::runtime(
            one_shot_proxy.endpoint(),
            keyring_pg.database(),
            PgRoleCredentials::with_password(
                keyring_pg.runtime().user(),
                keyring_pg.runtime().password(),
            ),
        )
        .with_pool_size(1),
    )
    .expect("one_shot_pool");
    let one_shot_kr =
        PostgresKeyring::new(one_shot_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn));
    // Reject all subsequent reconnects while allowing the already-open pooled connection to run
    // the transaction and drop its COMMIT reply!
    one_shot_proxy
        .reject_all
        .store(true, std::sync::atomic::Ordering::Release);
    one_shot_proxy.arm_epoch_insert_commit_drop();
    let unk_ep = one_shot_kr
        .ensure_epoch_key("main", schema.as_str(), 2, 20)
        .expect_err("ensure_epoch_key with unreachable reconciliation must fail closed");
    assert!(
        unk_ep.to_string().contains("COMMIT outcome unknown"),
        "expected Unknown COMMIT error, got: {unk_ep}"
    );
    let p20_handle = keyring_pg
        .run_sql_socket(
            keyring_pg.superuser(),
            keyring_pg.database(),
            "SELECT key_handle FROM umbel_keyring.period_keys WHERE backend_id = 'main' AND period_id = 20;",
        )
        .expect("query period 20 handle");
    let p20_h = umbel_store_postgres::KeyHandle::parse(p20_handle.trim()).expect("parse p20");
    assert_eq!(
        ks.state(&p20_h).expect("p20 state"),
        KeyState::Active,
        "newly allocated period key MUST remain Active when COMMIT outcome is Unknown"
    );

    // (d) End-to-end `PgKeyAdmin::rekey_on_demand` propagates `commit_unknown == true` when
    //     period/epoch allocation hits an unknown COMMIT outcome!
    let content_pg = PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
        .expect("start content cluster for unknown rekey");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_pg);
    migrate_meta(&content_admin, content_pg.runtime().user()).expect("migrate meta");
    let schema_rekey = SchemaName::for_space(&naming, "beta");
    migrate_space(
        &content_admin,
        &schema_rekey,
        content_pg.runtime().user(),
        "st-beta",
    )
    .expect("migrate space");
    // Provision epoch 1 cleanly on the direct keyring first.
    let direct_keyring = Arc::new(Keyring::with_reload_interval(
        direct_kr.clone() as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));
    let init_admin = PgKeyAdmin::new(
        content_pool.clone(),
        direct_keyring,
        "main",
        "beta",
        schema_rekey.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(init_admin.initialize_epoch().expect("init ep1"), 1);

    // Now run `rekey_on_demand(true)` backed by a fresh `CommitDropProxy` that drops COMMIT and
    // rejects reconnects so period allocation for epoch 2 returns `EpochAllocError { commit_unknown: true }`.
    let rekey_proxy = CommitDropProxy::start(keyring_pg.socket_dir(), keyring_pg.port());
    let rekey_pool = PgPool::connect_runtime(
        PgConnectConfig::runtime(
            rekey_proxy.endpoint(),
            keyring_pg.database(),
            PgRoleCredentials::with_password(
                keyring_pg.runtime().user(),
                keyring_pg.runtime().password(),
            ),
        )
        .with_pool_size(1),
    )
    .expect("rekey_pool");
    let rekey_kr = Arc::new(
        PostgresKeyring::new(rekey_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn)),
    );
    let rekey_keyring = Arc::new(Keyring::with_reload_interval(
        rekey_kr as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));
    // Refresh cache BEFORE cutting reconnects so `force_refresh()` / `resume_pending_destructions`
    // run cleanly and ONLY the `ensure_epoch_key_in_allocation_detailed` COMMIT drops!
    let _ = rekey_keyring.force_refresh().expect("warm cache");
    let rekey_admin = PgKeyAdmin::new(
        content_pool,
        rekey_keyring,
        "main",
        "beta",
        schema_rekey,
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    // Arm drop for the `ensure_epoch_key` COMMIT while letting pre-allocation read queries run on
    // the single pooled connection; block reconnects right before calling `rekey_on_demand`.
    rekey_proxy
        .reject_all
        .store(true, std::sync::atomic::Ordering::Release);
    rekey_proxy.arm_epoch_insert_commit_drop();
    let rekey_err = rekey_admin
        .rekey_on_demand(true, RECOVERY_DAYS, None)
        .expect_err("unknown COMMIT during rekey period allocation must fail closed");
    assert!(
        rekey_err.partial.commit_unknown,
        "rekey_on_demand must propagate commit_unknown=true from ensure_epoch_key_in_allocation_detailed: {rekey_err:?}"
    );
}

/// Regression test for PR 5 focused verification Item 2:
/// `PgStateKeyAdmin::retire_prev_state_lookup_key_detailed_unchecked` reconciles a lost `COMMIT`
/// ack on `DELETE FROM umbel_keyring.long_lived_keys` (`state_lookup_prev`) via `pg_xact_status`:
/// 1. When `pg_xact_status` resolves `'committed'`, it returns `Ok(true)`.
/// 2. When `pg_xact_status` is unreachable (`Unknown`), it returns `Err(StateLookupRetireError { commit_unknown: true })`.
#[cfg(unix)]
#[test]
fn state_lookup_prev_retirement_reconciles_lost_commit_ack_committed_and_unknown() {
    let [keyring_pg, state_pg] = PgCluster::start_many().expect("start PostgreSQL clusters");
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();

    let (direct_kr_pool, direct_kr_admin) = open_runtime_and_admin(&keyring_pg);
    migrate_keyring(&direct_kr_admin, keyring_pg.runtime().user()).expect("migrate keyring");
    let ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        0,
    ));
    let ks_dyn: Arc<dyn KeyService> = ks.clone();
    let direct_pg_kr = Arc::new(
        PostgresKeyring::new(direct_kr_pool, Arc::clone(&ks_dyn))
            .with_clock(Arc::clone(&clock_dyn)),
    );
    let naming = direct_pg_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let _ = direct_pg_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest");
    let _ = direct_pg_kr
        .get_or_create_long_lived(STATE_LOOKUP_KEY)
        .expect("state_lookup");

    let (state_pool, state_admin_conn) = open_runtime_and_admin(&state_pg);
    migrate_meta(&state_admin_conn, state_pg.runtime().user()).expect("migrate meta");
    let state_schema = SchemaName::for_space(&naming, umbel_store_postgres::STATE_SPACE_NAME);
    umbel_store_postgres::migrate_state(
        &state_admin_conn,
        &state_schema,
        state_pg.runtime().user(),
        "st-state",
    )
    .expect("migrate @state");

    let admin_proxy = CommitDropProxy::start(keyring_pg.socket_dir(), keyring_pg.port());
    let proxy_admin_cfg = || {
        PgConnectConfig::admin(
            admin_proxy.endpoint(),
            keyring_pg.database(),
            PgRoleCredentials::with_password(
                keyring_pg.admin().user(),
                keyring_pg.admin().password(),
            ),
        )
    };

    // --- 1. Lost COMMIT ack reconciled via `pg_xact_status == 'committed'` -> `Ok(true)` ---
    let direct_keyring = Arc::new(Keyring::with_reload_interval(
        direct_pg_kr.clone() as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));
    let state_ctx = umbel_store_postgres::PgStateContext::new(
        state_pool.clone(),
        direct_keyring,
        "main".to_owned(),
        state_schema.clone(),
        ROTATE_HOURS,
    );
    let state_key_admin = umbel_store_postgres::PgStateKeyAdmin::new(state_ctx);
    let _ = state_key_admin.initialize_epoch().expect("init @state ep1");
    let _ = direct_pg_kr
        .rotate_state_lookup_key(&direct_kr_admin)
        .expect("rotate state_lookup -> state_lookup_prev #1");

    let proxy_admin1 = PgAdminConnection::connect(proxy_admin_cfg()).expect("proxy admin 1");
    admin_proxy.arm_state_update_commit_drop();
    let retired = state_key_admin
        .retire_prev_state_lookup_key_detailed_unchecked(&proxy_admin1, 0)
        .expect("lost COMMIT ack reconciled as committed must return Ok(true)");
    assert!(retired, "reconciled retirement must report retired=true");
    assert!(
        direct_pg_kr
            .load_long_lived(umbel_store_postgres::STATE_LOOKUP_PREV_KEY)
            .expect("load prev after")
            .is_none(),
        "state_lookup_prev must be deleted after committed retirement"
    );

    // --- 2. Lost COMMIT ack with unreachable `pg_xact_status` -> `commit_unknown == true` ---
    let _ = direct_pg_kr
        .rotate_state_lookup_key(&direct_kr_admin)
        .expect("rotate state_lookup -> state_lookup_prev #2");
    let dead_proxy = CommitDropProxy::start(keyring_pg.socket_dir(), keyring_pg.port());
    dead_proxy
        .drop_on_xact_status
        .store(true, std::sync::atomic::Ordering::Release);
    let dead_pool = PgPool::connect_runtime(
        PgConnectConfig::runtime(
            dead_proxy.endpoint(),
            keyring_pg.database(),
            PgRoleCredentials::with_password(
                keyring_pg.runtime().user(),
                keyring_pg.runtime().password(),
            ),
        )
        .with_pool_size(1),
    )
    .expect("connect dead_pool");
    let blind_pg_kr = Arc::new(
        PostgresKeyring::new(dead_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn)),
    );
    let blind_keyring = Arc::new(Keyring::with_reload_interval(
        blind_pg_kr as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));
    let blind_state_ctx = umbel_store_postgres::PgStateContext::new(
        state_pool,
        blind_keyring,
        "main".to_owned(),
        state_schema,
        ROTATE_HOURS,
    );
    let blind_state_admin = umbel_store_postgres::PgStateKeyAdmin::new(blind_state_ctx);
    let proxy_admin2 = PgAdminConnection::connect(proxy_admin_cfg()).expect("proxy admin 2");
    admin_proxy.arm_state_update_commit_drop();
    let err = blind_state_admin
        .retire_prev_state_lookup_key_detailed_unchecked(&proxy_admin2, 0)
        .expect_err("unreachable pg_xact_status must return StateLookupRetireError");
    assert!(
        err.commit_unknown,
        "unreachable retirement COMMIT reconciliation must set commit_unknown=true: {err:?}"
    );
}
