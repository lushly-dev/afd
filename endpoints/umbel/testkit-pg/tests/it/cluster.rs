//! Throwaway PostgreSQL cluster tests: TLS `verify-full`, SCRAM-SHA-256 with channel binding,
//! non-TLS rejection, wrong-host and untrusted-CA rejection, runtime/admin role boundaries,
//! cluster identity separation, fail-closed binary discovery, and drop cleanup.

use std::fs;
#[cfg(not(unix))]
use std::process::Command;
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use umbel_testkit_pg::{
    PgBinaries, PgCluster, PgClusterOptions, ServerCertMode, TcpAuthMethod, WRONG_HOST_NAME,
};

#[test]
fn missing_binaries_fail_closed_and_name_the_missing_tool() {
    let empty = tempfile::tempdir().expect("tempdir");
    let err = PgBinaries::from_dir(empty.path()).expect_err("empty dir must fail closed");
    let msg = err.to_string();
    assert!(
        msg.contains("initdb") && msg.contains("SETUP.md"),
        "expected missing binary and SETUP.md pointer, got: {msg}"
    );
}

#[test]
fn cluster_serves_verify_full_tls_with_scram_channel_binding_and_role_boundaries() {
    let cluster = PgCluster::start().expect("start throwaway PostgreSQL cluster");
    assert!(
        cluster.server_major() >= 16,
        "expected PostgreSQL 16+, got {}",
        cluster.server_version()
    );

    // Runtime role connects over TCP with verify-full TLS + SCRAM-SHA-256 channel binding.
    let one = cluster
        .run_sql_tcp(cluster.runtime(), "SELECT 1;")
        .expect("runtime TCP TLS + SCRAM query");
    assert_eq!(one, "1");

    // Admin role connects the same way and owns the database.
    let who = cluster
        .run_sql_tcp(cluster.admin(), "SELECT current_user;")
        .expect("admin TCP TLS + SCRAM query");
    assert_eq!(who, cluster.admin().user());

    // Verify password files match role passwords.
    assert_eq!(
        fs::read_to_string(cluster.runtime().password_file()).expect("runtime pass file"),
        cluster.runtime().password()
    );
    assert_eq!(
        fs::read_to_string(cluster.admin().password_file()).expect("admin pass file"),
        cluster.admin().password()
    );

    // Non-TLS TCP connection must be rejected by pg_hba.conf (`hostnossl ... reject`).
    let nossl = cluster
        .psql_tcp_command(cluster.runtime())
        .env("PGSSLMODE", "disable")
        .env_remove("PGSSLROOTCERT")
        .env_remove("PGCHANNELBINDING")
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        !nossl.status.success(),
        "non-TLS TCP connection must be rejected"
    );

    // Untrusted CA must fail verify-full.
    let untrusted = cluster
        .psql_tcp_command(cluster.runtime())
        .env("PGSSLROOTCERT", cluster.tls().untrusted_ca_file())
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        !untrusted.status.success(),
        "verify-full with an unrelated CA must fail"
    );

    // Wrong password must fail SCRAM authentication.
    let bad_pass = cluster
        .psql_tcp_command(cluster.runtime())
        .env("PGPASSWORD", "wrong-password-for-scram-test")
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        !bad_pass.status.success(),
        "wrong password must fail SCRAM auth"
    );

    // Runtime role privileges match phase 6 sections 4.2 and 7.2 (`backends.roles`):
    // not superuser, no BYPASSRLS, no CREATEROLE, no CREATEDB, cannot CREATE in public,
    // and can read pg_control_system() (section 4.7 `keyring.separate`).
    let flags = cluster
        .run_sql_tcp(
            cluster.runtime(),
            "SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user;",
        )
        .expect("query runtime role flags");
    assert_eq!(flags, "f|f|f|f", "runtime role must be least-privilege");

    let create_denied =
        cluster.run_sql_tcp(cluster.runtime(), "CREATE TABLE public.denied (x int);");
    assert!(
        create_denied.is_err(),
        "runtime role must not be able to CREATE in public"
    );

    let sys_id = cluster
        .system_identifier(cluster.runtime())
        .expect("runtime role must be able to call pg_control_system()");
    assert!(!sys_id.is_empty() && sys_id.chars().all(|c| c.is_ascii_digit()));

    // Admin role is non-superuser / NOBYPASSRLS, owns the database, can create schemas and tables,
    // and can grant access to the runtime role.
    let admin_flags = cluster
        .run_sql_tcp(
            cluster.admin(),
            "SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user;",
        )
        .expect("query admin role flags");
    assert_eq!(admin_flags, "f|f|f|f");

    cluster
        .run_sql_tcp(
            cluster.admin(),
            "CREATE SCHEMA us_test; CREATE TABLE us_test.items (id int); \
             GRANT USAGE ON SCHEMA us_test TO umbel_runtime; \
             GRANT SELECT, INSERT ON us_test.items TO umbel_runtime;",
        )
        .expect("admin role creates schema and grants to runtime");
    cluster
        .run_sql_tcp(
            cluster.runtime(),
            "INSERT INTO us_test.items VALUES (42); SELECT id FROM us_test.items;",
        )
        .expect("runtime role uses granted table");
}

#[test]
fn wrong_host_certificate_fixture_fails_verify_full_even_with_trusted_ca() {
    let cluster = PgCluster::start_with(
        PgClusterOptions::new().with_server_cert_mode(ServerCertMode::WrongHost),
    )
    .expect("start cluster with wrong-host certificate");

    // Socket connection still works (cluster is healthy and provisioned).
    let ok_socket = cluster
        .run_sql_socket(cluster.runtime(), cluster.database(), "SELECT 1;")
        .expect("socket connection works even with wrong-host TLS cert");
    assert_eq!(ok_socket, "1");

    // verify-ca trusts the CA (cert really is signed by cluster.tls().ca_file()), while
    // verify-full rejects the hostname mismatch against `wrong-host.invalid`.
    let verify_ca = cluster
        .psql_tcp_command(cluster.runtime())
        .env("PGSSLMODE", "verify-ca")
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        verify_ca.status.success(),
        "verify-ca must accept wrong-host cert signed by the trusted CA: {}",
        String::from_utf8_lossy(&verify_ca.stderr)
    );

    let verify_full = cluster
        .psql_tcp_command(cluster.runtime())
        .env("PGSSLMODE", "verify-full")
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        !verify_full.status.success(),
        "verify-full must reject `{WRONG_HOST_NAME}` when connecting to 127.0.0.1"
    );
    let stderr = String::from_utf8_lossy(&verify_full.stderr);
    assert!(
        stderr.contains(WRONG_HOST_NAME) || stderr.to_ascii_lowercase().contains("host"),
        "expected hostname mismatch error, got: {stderr}"
    );
}

#[test]
fn two_clusters_have_distinct_system_identifiers_and_clean_up_on_drop() {
    let [content, keyring] = PgCluster::start_many().expect("start content and keyring clusters");

    let content_id = content
        .system_identifier(content.runtime())
        .expect("content system_identifier");
    let keyring_id = keyring
        .system_identifier(keyring.runtime())
        .expect("keyring system_identifier");
    assert_ne!(
        content_id, keyring_id,
        "two throwaway clusters must have distinct system_identifiers for keyring.separate"
    );

    assert!(
        content.pid().is_some(),
        "running postmaster must report a PID"
    );
    #[cfg(unix)]
    let pid = content.pid().expect("running postmaster PID");
    let data_dir = content.data_dir().to_path_buf();
    let socket_dir = content.socket_dir().to_path_buf();
    let ca_file = content.tls().ca_file().to_path_buf();
    assert!(data_dir.is_dir());
    assert!(socket_dir.is_dir());
    assert!(ca_file.is_file());

    drop(content);

    assert!(
        !data_dir.exists(),
        "data_dir {} must be removed on drop",
        data_dir.display()
    );
    assert!(
        !socket_dir.exists(),
        "socket_dir {} must be removed on drop",
        socket_dir.display()
    );
    assert!(
        !ca_file.exists(),
        "ca_file {} must be removed on drop",
        ca_file.display()
    );

    #[cfg(unix)]
    {
        let alive = Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("spawn kill -0")
            .success();
        assert!(
            !alive,
            "postgres PID {pid} must be stopped and reaped on drop"
        );
    }

    drop(keyring);
}

#[test]
fn tcp_auth_method_overrides_negotiate_expected_methods_and_keep_superuser_on_scram() {
    // 1. Cleartext password fixture: runtime negotiates `password`, channel binding fails.
    let pw_cluster =
        PgCluster::start_with(PgClusterOptions::new().with_tcp_auth(TcpAuthMethod::Password))
            .expect("start cluster with cleartext password auth");
    let pw_cb = pw_cluster
        .psql_tcp_command(pw_cluster.runtime())
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        !pw_cb.status.success(),
        "channel_binding=require must fail against cleartext password auth"
    );
    let pw_ok = pw_cluster
        .psql_tcp_command(pw_cluster.runtime())
        .env("PGCHANNELBINDING", "disable")
        .env("PGREQUIREAUTH", "password")
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        pw_ok.status.success(),
        "expected cleartext password auth for runtime: {}",
        String::from_utf8_lossy(&pw_ok.stderr)
    );
    drop(pw_cluster);

    // 2. MD5 fixture: runtime actually receives an MD5 challenge (not upgraded to SCRAM), while
    // privileged roles stay on SCRAM-SHA-256.
    let md5_cluster =
        PgCluster::start_with(PgClusterOptions::new().with_tcp_auth(TcpAuthMethod::Md5))
            .expect("start cluster with MD5 auth");
    let md5_cb = md5_cluster
        .psql_tcp_command(md5_cluster.runtime())
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        !md5_cb.status.success(),
        "channel_binding=require must fail against MD5 auth (must not auto-upgrade to SCRAM)"
    );
    let md5_ok = md5_cluster
        .psql_tcp_command(md5_cluster.runtime())
        .env("PGCHANNELBINDING", "disable")
        .env("PGREQUIREAUTH", "md5")
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        md5_ok.status.success(),
        "expected genuine MD5 challenge for runtime: {}",
        String::from_utf8_lossy(&md5_ok.stderr)
    );
    let admin_scram = md5_cluster
        .psql_tcp_command(md5_cluster.admin())
        .env("PGREQUIREAUTH", "scram-sha-256")
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        admin_scram.status.success(),
        "admin role must stay on SCRAM-SHA-256 in MD5 fixture: {}",
        String::from_utf8_lossy(&admin_scram.stderr)
    );
    drop(md5_cluster);

    // 3. Trust fixture: applies ONLY to runtime on the fixture DB, never to superuser/admin.
    let trust_cluster =
        PgCluster::start_with(PgClusterOptions::new().with_tcp_auth(TcpAuthMethod::Trust))
            .expect("start cluster with trust auth");
    let trust_runtime = trust_cluster
        .psql_tcp_command(trust_cluster.runtime())
        .env_remove("PGPASSWORD")
        .env("PGCHANNELBINDING", "disable")
        .env("PGREQUIREAUTH", "none")
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        trust_runtime.status.success(),
        "trust fixture must allow passwordless runtime connection: {}",
        String::from_utf8_lossy(&trust_runtime.stderr)
    );
    let trust_super = trust_cluster
        .psql_tcp_command(trust_cluster.superuser())
        .env_remove("PGPASSWORD")
        .env("PGCHANNELBINDING", "disable")
        .args(["-c", "SELECT 1;"])
        .output()
        .expect("spawn psql");
    assert!(
        !trust_super.status.success(),
        "trust fixture must NEVER allow passwordless superuser login"
    );
}

#[test]
fn show_fsync_is_off_by_default_and_on_with_durable_option() {
    let fast = PgCluster::start().expect("start default non-durable cluster");
    assert_eq!(
        fast.run_sql_tcp(fast.runtime(), "SHOW fsync;")
            .expect("SHOW fsync"),
        "off"
    );
    assert_eq!(
        fast.run_sql_tcp(fast.runtime(), "SHOW synchronous_commit;")
            .expect("SHOW synchronous_commit"),
        "off"
    );
    assert_eq!(
        fast.run_sql_tcp(fast.runtime(), "SHOW full_page_writes;")
            .expect("SHOW full_page_writes"),
        "off"
    );
    drop(fast);

    let durable = PgCluster::start_with(PgClusterOptions::new().with_durable(true))
        .expect("start durable cluster");
    assert_eq!(
        durable
            .run_sql_tcp(durable.runtime(), "SHOW fsync;")
            .expect("SHOW fsync"),
        "on"
    );
    assert_eq!(
        durable
            .run_sql_tcp(durable.runtime(), "SHOW synchronous_commit;")
            .expect("SHOW synchronous_commit"),
        "on"
    );
    assert_eq!(
        durable
            .run_sql_tcp(durable.runtime(), "SHOW full_page_writes;")
            .expect("SHOW full_page_writes"),
        "on"
    );
}

#[test]
fn data_dir_uses_shm_on_linux_and_honors_umbel_pg_tmpdir() {
    const CHILD_MODE: &str = "UMBEL_TESTKIT_PG_TMPDIR_CHILD";
    if let Ok(mode) = std::env::var(CHILD_MODE) {
        match mode.as_str() {
            "override" => {
                let expected = std::env::var_os("UMBEL_PG_TMPDIR").expect("UMBEL_PG_TMPDIR set");
                let cluster = PgCluster::start().expect("start cluster under UMBEL_PG_TMPDIR");
                assert!(
                    cluster.data_dir().starts_with(&expected),
                    "expected data_dir under {:?}, got {}",
                    expected,
                    cluster.data_dir().display()
                );
            }
            "default" => {
                let cluster = PgCluster::start().expect("start default cluster");
                #[cfg(target_os = "linux")]
                {
                    let shm = std::path::Path::new("/dev/shm");
                    let shm_ready = shm.is_dir()
                        && rustix::fs::access(
                            shm,
                            rustix::fs::Access::WRITE_OK | rustix::fs::Access::EXEC_OK,
                        )
                        .is_ok()
                        && rustix::fs::statvfs(shm).is_ok_and(|st| {
                            let block = if st.f_frsize > 0 {
                                st.f_frsize
                            } else {
                                st.f_bsize
                            };
                            st.f_bavail.saturating_mul(block) >= 4 * 1024 * 1024 * 1024
                        });
                    if shm_ready {
                        assert!(
                            cluster.data_dir().starts_with(shm),
                            "expected default Linux data_dir under /dev/shm, got {}",
                            cluster.data_dir().display()
                        );
                    } else {
                        let normal = std::env::temp_dir();
                        assert!(
                            cluster.data_dir().starts_with(&normal),
                            "expected fallback Linux data_dir under {}, got {}",
                            normal.display(),
                            cluster.data_dir().display()
                        );
                    }
                }
                #[cfg(not(target_os = "linux"))]
                {
                    let normal = std::env::temp_dir();
                    assert!(
                        cluster.data_dir().starts_with(&normal),
                        "expected default non-Linux data_dir under {}, got {}",
                        normal.display(),
                        cluster.data_dir().display()
                    );
                }
                drop(cluster);

                let durable = PgCluster::start_with(PgClusterOptions::new().with_durable(true))
                    .expect("start durable cluster");
                let normal = std::env::temp_dir();
                assert!(
                    durable.data_dir().starts_with(&normal),
                    "expected durable data_dir under {}, got {}",
                    normal.display(),
                    durable.data_dir().display()
                );
            }
            other => panic!("unexpected child mode: {other}"),
        }
        return;
    }

    let exe = std::env::current_exe().expect("current_exe");

    // 1. Default placement (UMBEL_PG_TMPDIR unset): `/dev/shm` on Linux, normal temp dir on
    //    macOS/Windows, and normal temp dir for durable clusters.
    let default_out = Command::new(&exe)
        .args([
            "--exact",
            "cluster::data_dir_uses_shm_on_linux_and_honors_umbel_pg_tmpdir",
            "--nocapture",
        ])
        .env(CHILD_MODE, "default")
        .env_remove("UMBEL_PG_TMPDIR")
        .output()
        .expect("spawn default tmpdir child");
    assert!(
        default_out.status.success(),
        "default tmpdir child failed ({}):\nstdout:\n{}\nstderr:\n{}",
        default_out.status,
        String::from_utf8_lossy(&default_out.stdout),
        String::from_utf8_lossy(&default_out.stderr),
    );

    // 2. UMBEL_PG_TMPDIR override wins over both `/dev/shm` and the normal temporary folder.
    let custom_dir = tempfile::tempdir().expect("custom tmpdir");
    let override_out = Command::new(&exe)
        .args([
            "--exact",
            "cluster::data_dir_uses_shm_on_linux_and_honors_umbel_pg_tmpdir",
            "--nocapture",
        ])
        .env(CHILD_MODE, "override")
        .env("UMBEL_PG_TMPDIR", custom_dir.path())
        .output()
        .expect("spawn override tmpdir child");
    assert!(
        override_out.status.success(),
        "override tmpdir child failed ({}):\nstdout:\n{}\nstderr:\n{}",
        override_out.status,
        String::from_utf8_lossy(&override_out.stdout),
        String::from_utf8_lossy(&override_out.stderr),
    );
}

#[test]
fn concurrency_limit_of_two_blocks_third_start_until_one_is_dropped() {
    const CHILD_FLAG: &str = "UMBEL_TESTKIT_PG_LIMIT_CHILD";
    if std::env::var_os(CHILD_FLAG).is_some() {
        let tmp_root =
            std::path::PathBuf::from(std::env::var_os("UMBEL_PG_TMPDIR").expect("UMBEL_PG_TMPDIR"));
        let count_upg_dirs = || -> usize {
            fs::read_dir(&tmp_root)
                .expect("read UMBEL_PG_TMPDIR")
                .filter_map(Result::ok)
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_str()
                        .is_some_and(|name| name.starts_with("upg-"))
                })
                .count()
        };

        let [c1, c2] = PgCluster::start_many().expect("start first two clusters");
        assert_eq!(count_upg_dirs(), 2, "expected two active cluster dirs");

        let (entered_tx, entered_rx) = mpsc::channel();
        let (started_tx, started_rx) = mpsc::channel();
        let third = thread::spawn(move || {
            let _ = entered_tx.send(());
            let c3 = PgCluster::start().expect("start third cluster after drop");
            let one = c3
                .run_sql_tcp(c3.runtime(), "SELECT 1;")
                .expect("query third cluster");
            assert_eq!(one, "1");
            let _ = started_tx.send(());
            drop(c3);
        });

        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("third thread entered");
        // Without a working gate, `create_cluster_dir` runs immediately before `initdb` and creates
        // a 3rd `upg-*` folder within milliseconds even on loaded machines.
        assert!(
            started_rx.recv_timeout(Duration::from_millis(600)).is_err(),
            "third PgCluster::start must wait while two clusters are alive under limit=2"
        );
        assert_eq!(
            count_upg_dirs(),
            2,
            "third PgCluster::start must not even create its cluster folder before one of the first two drops"
        );

        drop(c1);
        started_rx
            .recv_timeout(Duration::from_secs(30))
            .expect("third PgCluster::start must proceed once one cluster is dropped");
        third.join().expect("join third cluster thread");
        drop(c2);
        return;
    }

    let tmp_root = tempfile::tempdir().expect("isolated UMBEL_PG_TMPDIR for limit=2 test");
    let exe = std::env::current_exe().expect("current_exe");
    let out = Command::new(exe)
        .args([
            "--exact",
            "cluster::concurrency_limit_of_two_blocks_third_start_until_one_is_dropped",
            "--nocapture",
        ])
        .env(CHILD_FLAG, "1")
        .env("UMBEL_PG_MAX_CLUSTERS", "2")
        .env("UMBEL_PG_TMPDIR", tmp_root.path())
        .output()
        .expect("spawn limit=2 child");
    assert!(
        out.status.success(),
        "limit=2 child failed ({}):\nstdout:\n{}\nstderr:\n{}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
}
