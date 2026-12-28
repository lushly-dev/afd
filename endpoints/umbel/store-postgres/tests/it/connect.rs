//! Connection, TLS (`verify-full`), SCRAM channel binding, Unix socket, session settings,
//! blocking guard, role privilege, server version and `backends.pooling` tests (sections 4.1, 4.2).

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Arc;
use std::thread;

use umbel_store::StoreError;
use umbel_store_postgres::{
    PgAdminConnection, PgConnectConfig, PgEndpoint, PgPool, PgRoleCredentials, TxAccess,
    begin_read_tx, check_pooling_roundtrip, check_server_support, migrate_meta, migrate_space,
    today_utc,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions, ServerCertMode, TcpAuthMethod};

use crate::support::{admin_tcp_config, open_runtime_and_admin, runtime_tcp_config, test_schema};

#[test]
fn tcp_tls_verify_full_accepts_ip_and_localhost_with_ca_file() {
    let cluster = PgCluster::start().expect("start cluster");
    for host in ["127.0.0.1", "localhost"] {
        let cfg = PgConnectConfig::runtime(
            PgEndpoint::Tcp {
                host: host.to_owned(),
                port: cluster.port(),
            },
            cluster.database(),
            PgRoleCredentials::with_password(
                cluster.runtime().user(),
                cluster.runtime().password(),
            ),
        )
        .with_ca_file(cluster.tls().ca_file());
        let pool = PgPool::connect_runtime(cfg).unwrap_or_else(|e| panic!("connect {host}: {e}"));
        let inner = pool.inner().clone();
        let (ssl, version) = pool
            .runtime()
            .block_on(async move {
                let client = inner.get().await.expect("pool client");
                let row = client
                    .query_one(
                        "SELECT ssl, version FROM pg_catalog.pg_stat_ssl \
                         WHERE pid = pg_catalog.pg_backend_pid()",
                        &[],
                    )
                    .await
                    .expect("pg_stat_ssl");
                Ok((row.get::<_, bool>(0), row.get::<_, String>(1)))
            })
            .expect("query ssl");
        assert!(ssl, "{host} must negotiate TLS");
        assert!(
            version == "TLSv1.3" || version == "TLSv1.2",
            "unexpected TLS version for {host}: {version}"
        );
    }
}

#[test]
fn tcp_tls_rejects_wrong_host_and_untrusted_ca() {
    // Wrong-host certificate (`wrong-host.invalid` signed by trusted CA): `verify-full` refuses.
    let wrong_host_cluster = PgCluster::start_with(
        PgClusterOptions::new().with_server_cert_mode(ServerCertMode::WrongHost),
    )
    .expect("start wrong-host cluster");
    let wrong_host_err = PgPool::connect_runtime(runtime_tcp_config(&wrong_host_cluster))
        .expect_err("wrong-host cert must be rejected");
    assert_eq!(wrong_host_err, StoreError::Unavailable { retryable: true });
    drop(wrong_host_cluster);

    // Valid server certificate, but client trusts an unrelated CA: `verify-full` refuses.
    let valid_cluster = PgCluster::start().expect("start valid cluster");
    let untrusted_cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: valid_cluster.host().to_owned(),
            port: valid_cluster.port(),
        },
        valid_cluster.database(),
        PgRoleCredentials::with_password(
            valid_cluster.runtime().user(),
            valid_cluster.runtime().password(),
        ),
    )
    .with_ca_file(valid_cluster.tls().untrusted_ca_file());
    let untrusted_err =
        PgPool::connect_runtime(untrusted_cfg).expect_err("untrusted CA must be rejected");
    assert_eq!(untrusted_err, StoreError::Unavailable { retryable: true });
}

#[test]
fn tcp_tls_rejects_server_that_refuses_ssl() {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind dummy tcp");
    let port = listener.local_addr().expect("local addr").port();
    let handle = thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut req = [0u8; 8];
            let _ = stream.read_exact(&mut req);
            // PostgreSQL SSLRequest reply `'N'` = server refuses TLS.
            let _ = stream.write_all(b"N");
        }
    });

    let cluster = PgCluster::start().expect("ca source");
    let cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: "127.0.0.1".to_owned(),
            port,
        },
        "umbel",
        PgRoleCredentials::with_password("umbel_runtime", "pw"),
    )
    .with_ca_file(cluster.tls().ca_file());
    let err = PgPool::connect_runtime(cfg).expect_err("server refusing TLS must be rejected");
    assert_eq!(err, StoreError::Unavailable { retryable: true });
    let _ = handle.join();
}

#[test]
fn tcp_scram_channel_binding_refuses_trust_password_and_md5() {
    for method in [
        TcpAuthMethod::Trust,
        TcpAuthMethod::Password,
        TcpAuthMethod::Md5,
    ] {
        let cluster =
            PgCluster::start_with(PgClusterOptions::new().with_tcp_auth(method)).expect("cluster");
        let err = PgPool::connect_runtime(runtime_tcp_config(&cluster))
            .expect_err("client must refuse non-SCRAM TCP auth");
        assert_eq!(
            err,
            StoreError::Unavailable { retryable: true },
            "client must refuse TCP auth method {method:?}"
        );
    }
}

#[test]
fn unix_socket_connects_as_runtime_and_admin() {
    let cluster = PgCluster::start().expect("start cluster");
    let socket_runtime = PgConnectConfig::runtime(
        PgEndpoint::Socket {
            dir: cluster.socket_dir().to_path_buf(),
            port: Some(cluster.port()),
        },
        cluster.database(),
        PgRoleCredentials::with_password(cluster.runtime().user(), cluster.runtime().password()),
    );
    let pool = PgPool::connect_runtime(socket_runtime).expect("socket runtime pool");
    let info = pool.probe_server_info().expect("server info over socket");
    assert_eq!(info.product, "PostgreSQL");
    assert_eq!(info.major, cluster.server_major());

    let socket_admin = PgConnectConfig::admin(
        PgEndpoint::Socket {
            dir: cluster.socket_dir().to_path_buf(),
            port: Some(cluster.port()),
        },
        cluster.database(),
        PgRoleCredentials::with_password(cluster.admin().user(), cluster.admin().password()),
    );
    let admin = PgAdminConnection::connect(socket_admin).expect("socket admin");
    assert_eq!(admin.user(), cluster.admin().user());
}

#[cfg(unix)]
#[test]
fn unix_socket_auth_guard_refuses_trust_password_and_md5_without_sending_secret() {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;
    use std::time::Duration;

    // Helper: fake PostgreSQL Unix-socket server replying with one disallowed `'R'` auth frame
    // and asserting the client rejects immediately (well before handshake timeout) without ever
    // transmitting a password or query message.
    // For `trust`, also append ReadyForQuery (`Z`) so a client lacking the guard would finish
    // connecting and transmit `SELECT 1`, proving the guard actively rejected `R/0`.
    let scram_cases: &[(&str, &[u8])] = &[
        // AuthenticationOk (trust) + ReadyForQuery('I')
        (
            "scram-rejects-trust",
            &[b'R', 0, 0, 0, 8, 0, 0, 0, 0, b'Z', 0, 0, 0, 5, b'I'],
        ),
        // AuthenticationCleartextPassword: type 'R', len 8, code 3
        ("scram-rejects-password", &[b'R', 0, 0, 0, 8, 0, 0, 0, 3]),
        // AuthenticationMD5Password: type 'R', len 12, code 5, 4-byte salt
        (
            "scram-rejects-md5",
            &[b'R', 0, 0, 0, 12, 0, 0, 0, 5, 1, 2, 3, 4],
        ),
    ];
    let peer_cases: &[(&str, &[u8])] = &[
        ("peer-rejects-password", &[b'R', 0, 0, 0, 8, 0, 0, 0, 3]),
        (
            "peer-rejects-md5",
            &[b'R', 0, 0, 0, 12, 0, 0, 0, 5, 1, 2, 3, 4],
        ),
        // AuthenticationSASL (code 10) offering SCRAM-SHA-256
        (
            "peer-rejects-sasl",
            &[
                b'R', 0, 0, 0, 23, 0, 0, 0, 10, b'S', b'C', b'R', b'A', b'M', b'-', b'S', b'H',
                b'A', b'-', b'2', b'5', b'6', 0, 0,
            ],
        ),
    ];

    for (with_password, cases) in [(true, scram_cases), (false, peer_cases)] {
        for (label, auth_frame) in cases {
            let dir = tempfile::Builder::new()
                .prefix("upgs-")
                .tempdir()
                .expect("temp socket dir");
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
                .expect("chmod 0700");
            let port: u16 = 5439;
            let sock_path = dir.path().join(format!(".s.PGSQL.{port}"));
            let listener = UnixListener::bind(&sock_path).expect("bind unix socket");
            let frame = (*auth_frame).to_vec();
            let case_label = (*label).to_owned();

            let server = thread::spawn(move || -> Result<(), String> {
                // Handle 2 connections: one for PgPool::connect_runtime, one for PgAdminConnection.
                for conn_idx in 0..2 {
                    let (mut stream, _) = listener
                        .accept()
                        .map_err(|e| format!("{case_label} conn {conn_idx} accept: {e}"))?;
                    // Timeout stays shorter than client's 5s handshake deadline; if the client
                    // fails to disconnect immediately, `read` returns TimedOut and fails this test.
                    stream
                        .set_read_timeout(Some(Duration::from_millis(2_000)))
                        .map_err(|e| format!("{case_label} set_read_timeout: {e}"))?;
                    // Read PostgreSQL StartupMessage: 4-byte total length + body.
                    let mut len_buf = [0u8; 4];
                    stream
                        .read_exact(&mut len_buf)
                        .map_err(|e| format!("{case_label} conn {conn_idx} startup len: {e}"))?;
                    let total_len = u32::from_be_bytes(len_buf) as usize;
                    let mut startup_body = vec![0u8; total_len.saturating_sub(4)];
                    stream
                        .read_exact(&mut startup_body)
                        .map_err(|e| format!("{case_label} conn {conn_idx} startup body: {e}"))?;
                    stream
                        .write_all(&frame)
                        .and_then(|()| stream.flush())
                        .map_err(|e| format!("{case_label} conn {conn_idx} write frame: {e}"))?;
                    // Client must actively close the socket (EOF = 0 bytes) without sending any
                    // password or query frame and without waiting for the server to drop it.
                    let mut extra = [0u8; 16];
                    match stream.read(&mut extra) {
                        Ok(0) => {}
                        Ok(n) => {
                            return Err(format!(
                                "{case_label} conn {conn_idx}: client transmitted {n} unexpected bytes after disallowed auth frame"
                            ));
                        }
                        Err(e) => {
                            return Err(format!(
                                "{case_label} conn {conn_idx}: client did not disconnect cleanly within 2s: {e}"
                            ));
                        }
                    }
                }
                Ok(())
            });

            let rt_creds = if with_password {
                PgRoleCredentials::with_password("umbel_runtime", "secret-never-sent")
            } else {
                PgRoleCredentials::peer("umbel_runtime")
            };
            let runtime_cfg = PgConnectConfig::runtime(
                PgEndpoint::Socket {
                    dir: dir.path().to_path_buf(),
                    port: Some(port),
                },
                "umbel",
                rt_creds,
            )
            .with_lock_timeout_ms(5_000);
            let t0 = std::time::Instant::now();
            assert_eq!(
                PgPool::connect_runtime(runtime_cfg).expect_err(label),
                StoreError::Unavailable { retryable: true },
                "pooled socket must refuse {label}"
            );
            assert!(
                t0.elapsed() < Duration::from_millis(2_500),
                "pooled socket {label} must fail immediately, not via 5s handshake timeout"
            );

            let admin_creds = if with_password {
                PgRoleCredentials::with_password("umbel_admin", "secret-never-sent")
            } else {
                PgRoleCredentials::peer("umbel_admin")
            };
            let admin_cfg = PgConnectConfig::admin(
                PgEndpoint::Socket {
                    dir: dir.path().to_path_buf(),
                    port: Some(port),
                },
                "umbel",
                admin_creds,
            )
            .with_lock_timeout_ms(5_000);
            let t1 = std::time::Instant::now();
            assert_eq!(
                PgAdminConnection::connect(admin_cfg).expect_err(label),
                StoreError::Unavailable { retryable: true },
                "dedicated socket must refuse {label}"
            );
            assert!(
                t1.elapsed() < Duration::from_millis(2_500),
                "dedicated socket {label} must fail immediately, not via 5s handshake timeout"
            );

            server
                .join()
                .expect("fake socket server thread panicked")
                .expect("fake socket server must observe clean client EOF with zero extra bytes");
        }
    }

    // World-writable socket directory without sticky bit is refused at pool creation AND on
    // subsequent pooled physical opens if permissions weaken later.
    let bad_dir = tempfile::Builder::new()
        .prefix("upgw-")
        .tempdir()
        .expect("temp dir");
    std::fs::set_permissions(bad_dir.path(), std::fs::Permissions::from_mode(0o777))
        .expect("chmod 0777");
    let bad_cfg = PgConnectConfig::runtime(
        PgEndpoint::Socket {
            dir: bad_dir.path().to_path_buf(),
            port: Some(5432),
        },
        "umbel",
        PgRoleCredentials::peer("umbel_runtime"),
    );
    assert!(
        matches!(
            PgPool::connect_runtime(bad_cfg),
            Err(StoreError::Invalid(_))
        ),
        "world-writable non-sticky socket directory must be refused"
    );

    // Re-check on pooled reconnect: open a pool of size 2 against a real cluster's socket dir,
    // weaken the dir to 0o777, hold the first connection, and verify opening the second fails.
    let cluster = PgCluster::start().expect("start socket reconnect cluster");
    let sock_cfg = PgConnectConfig::runtime(
        PgEndpoint::Socket {
            dir: cluster.socket_dir().to_path_buf(),
            port: Some(cluster.port()),
        },
        cluster.database(),
        PgRoleCredentials::with_password(cluster.runtime().user(), cluster.runtime().password()),
    )
    .with_pool_size(2);
    let sock_pool = PgPool::connect_runtime(sock_cfg).expect("socket pool");
    let orig_mode = std::fs::metadata(cluster.socket_dir())
        .expect("socket dir metadata")
        .permissions()
        .mode();
    std::fs::set_permissions(cluster.socket_dir(), std::fs::Permissions::from_mode(0o777))
        .expect("weaken socket dir to 0777");
    let inner = sock_pool.inner().clone();
    let second_open = sock_pool.runtime().block_on(async move {
        let _first = inner.get().await.expect("reuse first pooled conn");
        match inner.get().await {
            Ok(_) => Ok(()),
            Err(_) => Err(StoreError::Unavailable { retryable: true }),
        }
    });
    let _ = std::fs::set_permissions(
        cluster.socket_dir(),
        std::fs::Permissions::from_mode(orig_mode),
    );
    assert_eq!(
        second_open,
        Err(StoreError::Unavailable { retryable: true }),
        "pooled socket reconnect must refuse a directory weakened to 0o777"
    );
}

#[test]
fn session_settings_are_applied_on_pooled_and_dedicated_connections() {
    let cluster = PgCluster::start().expect("start cluster");
    let cfg = runtime_tcp_config(&cluster)
        .with_statement_timeout_ms(12_000)
        .with_lock_timeout_ms(3_000)
        .with_idle_in_transaction_session_timeout_ms(25_000);
    let pool = PgPool::connect_runtime(cfg).expect("runtime pool");

    let check_settings = |rows: Vec<String>, label: &str| {
        assert_eq!(rows[0], "umbel", "{label}: application_name");
        assert_eq!(rows[1], "12s", "{label}: statement_timeout");
        assert_eq!(rows[2], "3s", "{label}: lock_timeout");
        assert_eq!(
            rows[3], "25s",
            "{label}: idle_in_transaction_session_timeout"
        );
        assert_eq!(rows[4], "force_generic_plan", "{label}: plan_cache_mode");
        assert_eq!(rows[5], "pg_catalog, pg_temp", "{label}: search_path");
    };

    let sql = "SELECT pg_catalog.current_setting('application_name'), \
                      pg_catalog.current_setting('statement_timeout'), \
                      pg_catalog.current_setting('lock_timeout'), \
                      pg_catalog.current_setting('idle_in_transaction_session_timeout'), \
                      pg_catalog.current_setting('plan_cache_mode'), \
                      pg_catalog.current_setting('search_path')";

    let inner = pool.inner().clone();
    let pooled_vals = pool
        .runtime()
        .block_on(async move {
            let client = inner.get().await.expect("pooled");
            let row = client.query_one(sql, &[]).await.expect("show settings");
            Ok((0..6).map(|i| row.get::<_, String>(i)).collect::<Vec<_>>())
        })
        .expect("pooled settings");
    check_settings(pooled_vals, "pooled");

    let dedicated = pool.connect_dedicated().expect("dedicated");
    let dedicated_vals = dedicated
        .with_client(move |client| async move {
            let guard = client.lock().await;
            let row = guard.query_one(sql, &[]).await.expect("show settings");
            Ok((0..6).map(|i| row.get::<_, String>(i)).collect::<Vec<_>>())
        })
        .expect("dedicated settings");
    check_settings(dedicated_vals, "dedicated");

    // Read transactions enforce `default_transaction_read_only = on` and `search_path`.
    let inner = pool.inner().clone();
    let tx_settings = pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("pooled");
            let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
            let row = tx
                .query_one(
                    "SELECT pg_catalog.current_setting('search_path'), \
                            pg_catalog.current_setting('default_transaction_read_only'), \
                            pg_catalog.current_setting('transaction_read_only')",
                    &[],
                )
                .await
                .expect("tx settings");
            let out = (
                row.get::<_, String>(0),
                row.get::<_, String>(1),
                row.get::<_, String>(2),
            );
            tx.commit().await.expect("commit");
            Ok(out)
        })
        .expect("read tx settings");
    assert_eq!(tx_settings.0, "pg_catalog, pg_temp");
    assert_eq!(tx_settings.1, "on");
    assert_eq!(tx_settings.2, "on");
}

#[test]
fn blocking_guard_refuses_async_and_admits_guarded_spawn_blocking() {
    let cluster = PgCluster::start().expect("start cluster");
    let pool = Arc::new(PgPool::connect_runtime(runtime_tcp_config(&cluster)).expect("pool"));

    // Plain OS thread succeeds.
    assert!(pool.probe_server_info().is_ok());

    for (label, rt) in [
        (
            "current_thread",
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("current_thread rt"),
        ),
        (
            "multi_thread",
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .expect("multi_thread rt"),
        ),
    ] {
        // Direct constructor calls from an async task fail closed without panicking on drop.
        let rt_cfg = runtime_tcp_config(&cluster);
        let ad_cfg = admin_tcp_config(&cluster);
        let direct_connect = rt.block_on(async move { PgPool::connect_runtime(rt_cfg) });
        assert_eq!(
            direct_connect.expect_err("async connect_runtime"),
            StoreError::Invalid(umbel_store::blocking::ASYNC_CALL_ERROR.to_owned()),
            "{label}: connect_runtime from async task must fail closed"
        );
        let direct_admin = rt.block_on(async move { PgAdminConnection::connect(ad_cfg) });
        assert_eq!(
            direct_admin.expect_err("async admin connect"),
            StoreError::Invalid(umbel_store::blocking::ASYNC_CALL_ERROR.to_owned()),
            "{label}: PgAdminConnection::connect from async task must fail closed"
        );

        // Dropping the last owner of an established PgPool and PgAdminConnection inside an async
        // worker must never panic (shutdown_background path).
        let owned_pool = PgPool::connect_runtime(runtime_tcp_config(&cluster)).expect("owned pool");
        let owned_admin =
            PgAdminConnection::connect(admin_tcp_config(&cluster)).expect("owned admin");
        rt.block_on(async move {
            drop(owned_pool);
            drop(owned_admin);
        });

        // Direct call from async task fails closed without stalling or panicking.
        let p = Arc::clone(&pool);
        let direct = rt.block_on(async move { p.probe_server_info() });
        assert_eq!(
            direct,
            Err(StoreError::Invalid(
                umbel_store::blocking::ASYNC_CALL_ERROR.to_owned()
            )),
            "{label}: direct async call must fail closed"
        );

        // Unguarded `spawn_blocking` also fails closed.
        let p = Arc::clone(&pool);
        let unguarded = rt
            .block_on(
                async move { tokio::task::spawn_blocking(move || p.probe_server_info()).await },
            )
            .expect("join");
        assert_eq!(
            unguarded,
            Err(StoreError::Invalid(
                umbel_store::blocking::ASYNC_CALL_ERROR.to_owned()
            )),
            "{label}: unguarded spawn_blocking must fail closed"
        );

        // Guarded `spawn_blocking` with `in_blocking` succeeds without nested-block_on panic.
        let p = Arc::clone(&pool);
        let guarded = rt
            .block_on(async move {
                tokio::task::spawn_blocking(move || {
                    umbel_store::blocking::in_blocking(|| p.probe_server_info())
                })
                .await
            })
            .expect("join");
        assert!(
            guarded.is_ok(),
            "{label}: guarded spawn_blocking must succeed: {guarded:?}"
        );
    }
}

#[test]
fn role_separation_and_backends_roles_detect_excess_privileges() {
    let cluster = PgCluster::start().expect("start cluster");

    // Pool refuses Admin config; Admin connection refuses Runtime config.
    assert!(matches!(
        PgPool::connect_runtime(admin_tcp_config(&cluster)),
        Err(StoreError::Invalid(_))
    ));
    assert!(matches!(
        PgAdminConnection::connect(runtime_tcp_config(&cluster)),
        Err(StoreError::Invalid(_))
    ));

    let (pool, admin) = open_runtime_and_admin(&cluster);
    let schema = test_schema("alpha");
    migrate_meta(&admin, cluster.runtime().user()).expect("migrate meta");
    migrate_space(&admin, &schema, cluster.runtime().user(), "store-alpha").expect("migrate space");

    // Clean runtime role passes every check.
    let report = pool.check_runtime_role().expect("check runtime role");
    assert!(
        report.is_ok(),
        "unexpected violations: {:?}",
        report.violations()
    );

    // Admin role fails because it owns Umbel schemas and tables.
    let admin_as_runtime_cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: cluster.host().to_owned(),
            port: cluster.port(),
        },
        cluster.database(),
        PgRoleCredentials::with_password(cluster.admin().user(), cluster.admin().password()),
    )
    .with_ca_file(cluster.tls().ca_file());
    let admin_pool = PgPool::connect_runtime(admin_as_runtime_cfg).expect("admin pool");
    let admin_report = admin_pool.check_runtime_role().expect("check admin role");
    assert!(!admin_report.is_ok());
    assert!(!admin_report.owned_umbel_tables.is_empty());
    assert!(!admin_report.creatable_umbel_schemas.is_empty());

    // Superuser fails `is_superuser`, and granting `BYPASSRLS` or `CREATE` is detected.
    let super_cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: cluster.host().to_owned(),
            port: cluster.port(),
        },
        cluster.database(),
        PgRoleCredentials::with_password(
            cluster.superuser().user(),
            cluster.superuser().password(),
        ),
    )
    .with_ca_file(cluster.tls().ca_file());
    let super_pool = PgPool::connect_runtime(super_cfg).expect("super pool");
    let super_report = super_pool.check_runtime_role().expect("check superuser");
    assert!(super_report.is_superuser);
    assert!(!super_report.is_ok());

    // A membership with `INHERIT TRUE, SET FALSE` in a superuser grants neither `rolsuper` nor
    // implicit `CREATE` (PostgreSQL never inherits superuser), so it must NOT trigger a false
    // positive in `backends.roles` (same for `INHERIT FALSE, SET FALSE`).
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "CREATE ROLE passive_super SUPERUSER NOLOGIN; \
                 GRANT passive_super TO {} WITH INHERIT TRUE, SET FALSE;",
                cluster.runtime().user()
            ),
        )
        .expect("grant inherit-only non-assumable superuser membership");
    let passive_report = pool
        .check_runtime_role()
        .expect("check runtime with inherit-only superuser membership");
    assert!(
        passive_report.is_ok(),
        "INHERIT TRUE, SET FALSE superuser membership must not fail backends.roles: {passive_report:?}"
    );

    // Transitive ownership: an assumable role (`SET TRUE`) that inherits (`USAGE`) the table
    // owner MUST be caught by `owned_umbel_tables`.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "CREATE ROLE mid_owner_bridge NOLOGIN; \
                 GRANT {} TO mid_owner_bridge WITH INHERIT TRUE, SET FALSE; \
                 GRANT mid_owner_bridge TO {} WITH INHERIT FALSE, SET TRUE;",
                cluster.admin().user(),
                cluster.runtime().user()
            ),
        )
        .expect("grant transitive ownership bridge");
    let bridge_report = pool
        .check_runtime_role()
        .expect("check runtime with transitive ownership bridge");
    assert!(
        !bridge_report.owned_umbel_tables.is_empty(),
        "assumable role inheriting table owner must be reported: {bridge_report:?}"
    );
    assert!(!bridge_report.is_ok());

    // A non-owner role granted `CREATE` on an Umbel schema that the runtime role can assume
    // (`INHERIT FALSE, SET TRUE`) MUST be caught by `backends.roles`.
    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "REVOKE mid_owner_bridge FROM {}; \
                 CREATE ROLE creator_role NOLOGIN; \
                 GRANT CREATE ON SCHEMA {} TO creator_role; \
                 GRANT creator_role TO {} WITH INHERIT FALSE, SET TRUE;",
                cluster.runtime().user(),
                schema.as_str(),
                cluster.runtime().user()
            ),
        )
        .expect("grant assumable creator role");
    let assumable_creator = pool
        .check_runtime_role()
        .expect("check runtime with assumable creator role");
    assert!(
        assumable_creator
            .creatable_umbel_schemas
            .contains(&schema.as_str().to_owned()),
        "assumable non-owner role with CREATE must be reported: {assumable_creator:?}"
    );
    assert!(!assumable_creator.is_ok());

    cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "REVOKE creator_role FROM {}; \
                 ALTER ROLE {} BYPASSRLS CREATEDB CREATEROLE; \
                 GRANT CREATE ON SCHEMA {} TO {};",
                cluster.runtime().user(),
                cluster.runtime().user(),
                schema.as_str(),
                cluster.runtime().user()
            ),
        )
        .expect("escalate runtime role");
    let escalated = pool.check_runtime_role().expect("check escalated");
    assert!(escalated.has_bypassrls);
    assert!(escalated.has_createdb);
    assert!(escalated.has_createrole);
    assert!(
        escalated
            .creatable_umbel_schemas
            .contains(&schema.as_str().to_owned())
    );
    assert!(!escalated.is_ok());
}

#[test]
fn backends_pooling_passes_direct_and_fails_behind_transaction_pooling() {
    let cluster = PgCluster::start().expect("start cluster");
    let pool = PgPool::connect_runtime(runtime_tcp_config(&cluster)).expect("pool");

    // Direct PostgreSQL connection passes `backends.pooling`.
    pool.check_pooling()
        .expect("direct connection passes pooling probe");

    // Simulated transaction-pooling proxy: Tx 1 runs on session A, Tx 2 runs on session B.
    let inner = pool.inner().clone();
    let simulated_proxy = pool.runtime().block_on(async move {
        let tx1 = inner.get().await.expect("tx1");
        let tx2 = inner.get().await.expect("tx2");
        let obs = inner.get().await.expect("obs");
        check_pooling_roundtrip(&tx1, &tx2, &obs).await
    });
    assert!(
        matches!(simulated_proxy, Err(StoreError::Invalid(ref msg)) if msg.contains("backends.pooling")),
        "expected backends.pooling failure for transaction-pooling split, got {simulated_proxy:?}"
    );
}

#[test]
fn server_info_pool_timeout_and_lost_connection_map_correctly() {
    let cluster = PgCluster::start().expect("start cluster");
    // The store's default `lock_timeout_ms` (5 s), not a short one (#4733): it is also the pool's
    // create timeout and the bound on the whole TCP, TLS and SCRAM handshake (floored at 2 s). The
    // same handshake failed #4652's move tests at 200 ms and at 2 s on an 8-core host at a load of
    // 24 to 57, and held at 5 s. The cost is the `Busy` check below, which waits out the same 5 s.
    let cfg = runtime_tcp_config(&cluster).with_pool_size(1);
    let pool = PgPool::connect_runtime(cfg).expect("pool");

    let info = pool.probe_server_info().expect("server info");
    assert_eq!(info.product, "PostgreSQL");
    assert_eq!(info.major, cluster.server_major());
    assert!(!info.system_identifier.is_empty());
    check_server_support(&info, today_utc()).expect("running cluster major is supported");

    // Holding the sole pooled connection forces `pool.ping()` to hit the real wait timeout and
    // map through `map_pool_error` to `StoreError::Busy`.
    let inner = pool.inner().clone();
    let rt = pool.runtime().clone();
    let (held_tx, held_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let holder = std::thread::spawn(move || {
        rt.block_on(async move {
            let _held = inner.get().await.expect("first conn");
            let _ = held_tx.send(());
            let _ = tokio::task::spawn_blocking(move || {
                let _ = release_rx.recv();
            })
            .await;
            Ok(())
        })
        .expect("holder block_on");
    });
    held_rx.recv().expect("holder acquired connection");
    assert_eq!(pool.ping(), Err(StoreError::Busy));
    let _ = release_tx.send(());
    holder.join().expect("join holder");

    // Stopping the server causes subsequent queries to fail closed with `Unavailable`.
    drop(cluster);
    let unavailable = pool.probe_server_info();
    assert_eq!(
        unavailable,
        Err(StoreError::Unavailable { retryable: true })
    );

    // A stalled TCP handshake (server accepts socket and never responds) must bound both
    // `PgPool::connect_runtime` and `PgAdminConnection::connect` to `handshake_timeout` and
    // return `StoreError::Unavailable { retryable: true }`.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind stalled listener");
    let port = listener.local_addr().expect("local addr").port();
    let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
    let stall_thread = std::thread::spawn(move || {
        let mut accepted = Vec::new();
        let _ = listener.set_nonblocking(true);
        while stop_rx.try_recv().is_err() {
            if let Ok((stream, _)) = listener.accept() {
                accepted.push(stream);
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        drop(accepted);
    });

    let stalled_rt_cfg = PgConnectConfig::runtime(
        PgEndpoint::Tcp {
            host: "127.0.0.1".to_owned(),
            port,
        },
        "umbel",
        PgRoleCredentials::with_password("umbel_rt", "secret"),
    )
    .with_lock_timeout_ms(200);
    let rt_start = std::time::Instant::now();
    let rt_err = PgPool::connect_runtime(stalled_rt_cfg);
    assert_eq!(
        rt_err.err(),
        Some(StoreError::Unavailable { retryable: true })
    );
    // The bound is the 2 s handshake floor; 10 s leaves a loaded runner room (#4733)
    assert!(
        rt_start.elapsed() < std::time::Duration::from_secs(10),
        "runtime stalled handshake must respect bounded timeout"
    );

    let stalled_admin_cfg = PgConnectConfig::admin(
        PgEndpoint::Tcp {
            host: "127.0.0.1".to_owned(),
            port,
        },
        "umbel",
        PgRoleCredentials::with_password("umbel_admin", "secret"),
    )
    .with_lock_timeout_ms(200);
    let admin_start = std::time::Instant::now();
    let admin_err = PgAdminConnection::connect(stalled_admin_cfg);
    assert_eq!(
        admin_err.err(),
        Some(StoreError::Unavailable { retryable: true })
    );
    assert!(
        admin_start.elapsed() < std::time::Duration::from_secs(10),
        "admin stalled handshake must respect bounded timeout"
    );

    let _ = stop_tx.send(());
    let _ = stall_thread.join();
}
