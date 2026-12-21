//! Focused integration tests for PR 2 shared-deployment authority, serving leases,
//! `KEYRING_SCHEMA_VERSION = 2` (`state_binding`), `store-rebind`, per-physical-connection
//! authority checks (Astra #1), and pinned consistency verification (Opus #1).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Arc;

use serde_json::json;
use umbel_store::StoreError;
use umbel_store::conformance::suite_projection;
use umbel_store::state::{EventLog, JournalAppend, StateError};
use umbel_store_postgres::{
    DEFAULT_INSTANCE_LIVE_TTL_MS, DEFAULT_ROTATE_HOURS, KEYRING_SCHEMA_VERSION, Keyring,
    KeyringBackend, NAMING_KEY, PgAdminConnection, PgPool, PgStateContext, PgStateStores,
    PostgresKeyring, STATE_SPACE_NAME, SchemaName, TestKeyService, migrate_keyring, migrate_meta,
    migrate_state, versions_compatible,
};
use umbel_testkit_pg::PgCluster;

use crate::support::{open_runtime_and_admin, runtime_tcp_config};

fn test_journal_entry(payload: &str) -> JournalAppend {
    let payload = payload.to_owned();
    JournalAppend::new(
        move |seq| {
            json!({
                "seq": seq,
                "at": "2026-12-01T12:00:00.000Z",
                "traceId": format!("tr-{seq}"),
                "payload": payload,
                "space": "main",
                "access": ["human:ada"],
            })
            .to_string()
        },
        Some("main".to_owned()),
    )
}

#[allow(clippy::type_complexity)]
fn setup_two_content_clusters() -> (
    PgCluster,
    PgCluster,
    PgCluster,
    PgPool,
    PgAdminConnection,
    PgAdminConnection,
    PgAdminConnection,
    Arc<PostgresKeyring>,
    PgStateContext,
    PgStateContext,
) {
    let c1 = PgCluster::start().expect("content cluster 1");
    let c2 = PgCluster::start().expect("content cluster 2");
    let kr_cluster = PgCluster::start().expect("keyring cluster");

    let (p1, a1) = open_runtime_and_admin(&c1);
    let (p2, a2) = open_runtime_and_admin(&c2);
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);

    migrate_meta(&a1, c1.runtime().user()).expect("migrate_meta c1");
    migrate_meta(&a2, c2.runtime().user()).expect("migrate_meta c2");
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate_keyring");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&p1, kr_pool.clone(), ks)
            .expect("open verified PostgresKeyring"),
    );
    pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap core keys");
    let keyring = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
    let naming_key = keyring.long_lived_key(NAMING_KEY).expect("naming key");
    let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);

    migrate_state(&a1, &schema, c1.runtime().user(), "st-auth-c1").expect("migrate_state c1");
    migrate_state(&a2, &schema, c2.runtime().user(), "st-auth-c2").expect("migrate_state c2");

    let ctx1 = PgStateContext::new(
        p1,
        Arc::clone(&keyring),
        "pg-main".to_owned(),
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let ctx2 = PgStateContext::new(
        p2,
        keyring,
        "pg-main".to_owned(),
        schema,
        DEFAULT_ROTATE_HOURS,
    );

    (
        c1, c2, kr_cluster, kr_pool, a1, a2, kr_admin, pg_kr, ctx1, ctx2,
    )
}

#[test]
fn deployment_registry_guards_config_digest_version_skew_and_v1_to_v2_upgrade() {
    let (_c1, _c2, kr_cluster, _kr_pool, _a1, _a2, kr_admin, pg_kr, ctx1, _ctx2) =
        setup_two_content_clusters();

    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize @state epoch 1");
    let reg = ctx1.deployment_registry();
    let digest_a = "sha256:aaaa1111";
    let digest_b = "sha256:bbbb2222";

    assert!(versions_compatible("0.5.0", "0.5.3"));
    assert!(versions_compatible("0.5.0", "0.6.0"));
    assert!(!versions_compatible("0.5.0", "0.7.0"));
    assert!(!versions_compatible("0.5.0", "1.5.0"));

    // First instance registers cleanly.
    let peers = reg
        .register_instance("inst-a", "0.5.0", digest_a, DEFAULT_INSTANCE_LIVE_TTL_MS)
        .expect("register inst-a");
    assert!(peers.is_empty());

    // Second instance with matching digest and +1 minor version succeeds.
    let peers = reg
        .register_instance("inst-b", "0.6.2", digest_a, DEFAULT_INSTANCE_LIVE_TTL_MS)
        .expect("register inst-b");
    assert_eq!(peers.len(), 1);
    assert_eq!(peers[0].instance_id, "inst-a");

    // Different config digest is refused fail-closed.
    let err = reg
        .register_instance("inst-c", "0.5.1", digest_b, DEFAULT_INSTANCE_LIVE_TTL_MS)
        .expect_err("digest mismatch must fail");
    assert!(matches!(err, StoreError::Invalid(_)), "got {err:?}");

    // +2 minor release from inst-a (`0.5.0` vs `0.7.0`) is refused fail-closed.
    let err = reg
        .register_instance("inst-d", "0.7.0", digest_a, DEFAULT_INSTANCE_LIVE_TTL_MS)
        .expect_err("minor skew > 1 must fail");
    assert!(matches!(err, StoreError::Invalid(_)), "got {err:?}");

    // Heartbeat, live list, clock skew, and deregister work cleanly.
    reg.heartbeat_instance("inst-a", "0.5.0", digest_a, DEFAULT_INSTANCE_LIVE_TTL_MS)
        .expect("heartbeat inst-a");
    let live = reg
        .list_live_instances(DEFAULT_INSTANCE_LIVE_TTL_MS)
        .expect("list live");
    assert_eq!(live.len(), 2);
    let (_local, db_ms, _skew) = reg.clock_skew_ms().expect("clock_skew_ms");
    assert!(db_ms > 0);

    reg.deregister_instance("inst-b")
        .expect("deregister inst-b");
    reg.deregister_instance("inst-a")
        .expect("deregister inst-a");

    // Late heartbeat for a deregistered instance MUST fail as lease loss and NEVER recreate the row.
    let err = reg
        .heartbeat_instance("inst-a", "0.5.0", digest_a, DEFAULT_INSTANCE_LIVE_TTL_MS)
        .expect_err("deregistered heartbeat must fail");
    assert!(matches!(err, StoreError::Invalid(_)), "got {err:?}");
    assert!(
        reg.list_live_instances(DEFAULT_INSTANCE_LIVE_TTL_MS)
            .expect("list live")
            .is_empty()
    );

    // Keyring schema v1 -> v2 upgrade: drop `state_binding` and set `version = 1`, verify
    // `PostgresKeyring::open_verified` refuses with `SchemaMismatch`, then `migrate_keyring`
    // upgrades to v2 and restores `state_binding` with forced RLS and column-restricted runtime
    // grants.
    kr_cluster
        .run_sql_socket(
            kr_cluster.admin(),
            kr_cluster.database(),
            "BEGIN; \
             SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
             DROP TABLE umbel_keyring.state_binding; \
             UPDATE umbel_keyring.schema_version SET version = 1 WHERE id = 1; \
             COMMIT;",
        )
        .expect("downgrade keyring to v1");
    let ver_err = pg_kr
        .check_schema_version()
        .expect_err("v1 keyring must fail version check");
    assert!(
        matches!(ver_err, StoreError::SchemaMismatch { .. }),
        "expected SchemaMismatch, got {ver_err:?}"
    );

    let report = migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("upgrade v1 -> v2");
    assert_eq!(report.version, KEYRING_SCHEMA_VERSION);

    // Verify effective runtime privileges on upgraded `umbel_keyring.state_binding`: SELECT ONLY
    // (schema v4, #4010); NO direct INSERT, UPDATE on any column, or DELETE.
    let rt_user = kr_cluster.runtime().user();
    let priv_out = kr_cluster
        .run_sql_socket(
            kr_cluster.admin(),
            kr_cluster.database(),
            &format!(
                "SELECT \
                    pg_catalog.has_table_privilege('{rt_user}', 'umbel_keyring.state_binding', 'SELECT'), \
                    pg_catalog.has_table_privilege('{rt_user}', 'umbel_keyring.state_binding', 'INSERT'), \
                    pg_catalog.has_table_privilege('{rt_user}', 'umbel_keyring.state_binding', 'DELETE'), \
                    pg_catalog.has_column_privilege('{rt_user}', 'umbel_keyring.state_binding', 'fence_seq', 'UPDATE'), \
                    pg_catalog.has_column_privilege('{rt_user}', 'umbel_keyring.state_binding', 'state_system_identifier', 'UPDATE'), \
                    pg_catalog.has_column_privilege('{rt_user}', 'umbel_keyring.state_binding', 'state_endpoint', 'UPDATE');"
            ),
        )
        .expect("inspect state_binding grants");
    assert_eq!(
        priv_out.trim(),
        "t|f|f|f|f|f",
        "runtime grants on umbel_keyring.state_binding must be SELECT only (v4, #4010)"
    );

    // Re-bind `state_binding` cleanly via admin failover helper after v1->v2 upgrade.
    let rebind = ctx1
        .key_admin()
        .bind_state_database_admin_report(&kr_admin)
        .expect("admin rebind after v1->v2 upgrade");
    assert!(!rebind.system_identifier.is_empty());
    assert!(rebind.fence_seq >= 1);
    ctx1.key_admin()
        .verify_authoritative_state_database()
        .expect("rebound c1 is authoritative");
}

#[test]
fn authority_verified_pool_rejects_unbound_rebound_and_closed_primary_on_journal_writes() {
    let (_c1, _c2, _kr_cluster, _kr_pool, _a1, _a2, kr_admin, _pg_kr, ctx1, ctx2) =
        setup_two_content_clusters();

    // Initialize c1 as the authoritative primary (`authority:fence` seq=1).
    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize c1 epoch 1");

    // 1. Astra #1: An unbound primary (`c2`, sharing the same keyring and `@state` schema name
    //    but NOT bound in `umbel_keyring.state_binding`) MUST fail closed when constructing an
    //    authority-verified pool — before any store or journal write can run!
    let unbound_err = ctx2
        .clone()
        .with_authority_verified_pool()
        .expect_err("unbound secondary primary must fail authority-verified pool construction");
    assert!(
        matches!(
            unbound_err,
            StoreError::Conflict { .. } | StoreError::Invalid(_)
        ),
        "expected Conflict/Invalid on unbound primary, got {unbound_err:?}"
    );

    // 2. Authoritative primary (`c1`) builds an authority-verified pool and writes a journal row.
    let ctx1_verified = ctx1
        .clone()
        .with_authority_verified_pool()
        .expect("verified pool on authoritative c1");
    let stores1 = PgStateStores::new(ctx1_verified.clone(), suite_projection());
    let seq1 = stores1
        .events
        .append(test_journal_entry("authoritative-write-1"))
        .expect("append on authoritative c1");
    assert_eq!(seq1, 1);

    // 3. Opus #1: `events.verify_consistency_snapshot()` on a `with_pinned_connection` context
    //    reuses the pinned connection cleanly and verifies consistency with zero mismatches.
    let pinned1 = ctx1
        .key_admin()
        .pin_authority_connection()
        .expect("pin authority connection on c1");
    assert!(
        pinned1.peer_ip().is_some(),
        "TCP loopback connection must capture peer IP"
    );
    let pinned_ctx1 = ctx1.clone().with_pinned_connection(pinned1);
    let pinned_stores1 = PgStateStores::new(pinned_ctx1, suite_projection());
    let report = pinned_stores1
        .events
        .verify_consistency_snapshot(None, |_| Ok(()))
        .expect("verify_consistency_snapshot on pinned connection");
    assert!(
        report.journal_error.is_none()
            && report.events_error.is_none()
            && report.journal_entries == 1,
        "expected consistent log: {report:?}"
    );

    // Register a serving instance on `c1` before failover rebind.
    let reg1 = ctx1_verified.deployment_registry();
    reg1.register_instance(
        "inst-c1",
        "0.5.0",
        "sha256:cfg1",
        DEFAULT_INSTANCE_LIVE_TTL_MS,
    )
    .expect("register inst-c1");

    // 4. Administratively failover/rebind `umbel_keyring.state_binding` from `c1` to `c2`.
    let rebind = ctx2
        .key_admin()
        .bind_state_database_admin_report(&kr_admin)
        .expect("rebind authority to c2");
    assert!(rebind.fence_seq >= 2);

    // 5. Heartbeat on superseded `c1` MUST return `StoreError::Invalid` (immediate lease loss).
    let hb_err = reg1
        .heartbeat_instance(
            "inst-c1",
            "0.5.0",
            "sha256:cfg1",
            DEFAULT_INSTANCE_LIVE_TTL_MS,
        )
        .expect_err("heartbeat on superseded c1 must fail");
    assert!(
        matches!(hb_err, StoreError::Invalid(_)),
        "heartbeat authority loss must map to StoreError::Invalid, got {hb_err:?}"
    );

    // 6. Astra #1: When `c1`'s verified pool creates a new physical connection (e.g., after idle
    //    eviction / reconnect), `PgConnectionManager::create` runs `verify_readonly_on_client`
    //    BEFORE first use, so `events.append` MUST fail closed with `Conflict` and NEVER advance
    //    `c1`'s journal sequence!
    ctx1_verified.pool().evict_idle();
    let stale_write_err = stores1
        .events
        .append(test_journal_entry("split-brain-write-must-fail"))
        .expect_err("reconnected physical connection to superseded c1 must fail journal append");
    assert!(
        matches!(stale_write_err, StateError::Conflict(_)),
        "expected StateError::Conflict on superseded primary reconnect, got {stale_write_err:?}"
    );
    // Confirm on unverified read that `c1`'s journal did NOT advance past seq 1.
    let raw_stores1 = PgStateStores::new(ctx1.clone(), suite_projection());
    let mut seen_seqs = Vec::new();
    let _scan = raw_stores1
        .events
        .read_journal(0, &mut |entry| {
            seen_seqs.push(entry.seq());
            Ok(())
        })
        .expect("read c1 journal");
    assert_eq!(
        seen_seqs,
        vec![1],
        "superseded primary must not have acknowledged any write after rebind"
    );

    // 7. Superseded `c1` is also refused by `verify_authoritative_state_database`, epoch rotation,
    //    and `register_instance`.
    assert!(matches!(
        ctx1.key_admin().verify_authoritative_state_database(),
        Err(StoreError::Conflict { .. })
    ));
    assert!(matches!(
        ctx1.key_admin().begin_epoch_now(),
        Err(StoreError::Conflict { .. })
    ));
    assert!(matches!(
        ctx1.deployment_registry().register_instance(
            "inst-c1-new",
            "0.5.0",
            "sha256:cfg1",
            DEFAULT_INSTANCE_LIVE_TTL_MS,
        ),
        Err(StoreError::Conflict { .. })
    ));

    // 8. Newly authoritative `c2` writes cleanly via an authority-verified pool, AND calling
    //    `pool.close()` (simulating heartbeat lease revocation) immediately rejects subsequent
    //    writes even on an already-warm pool!
    let ctx2_verified = ctx2
        .clone()
        .with_authority_verified_pool()
        .expect("verified pool on newly bound c2");
    let stores2 = PgStateStores::new(ctx2_verified.clone(), suite_projection());
    let seq2 = stores2
        .events
        .append(test_journal_entry("new-primary-write-1"))
        .expect("append on newly bound c2");
    assert_eq!(seq2, 1);

    ctx2_verified.pool().close();
    let closed_err = stores2
        .events
        .append(test_journal_entry("post-close-write-must-fail"))
        .expect_err("closed pool must reject writes immediately");
    assert!(
        matches!(
            closed_err,
            StateError::Unavailable { .. } | StateError::Conflict(_)
        ),
        "expected Unavailable/Conflict after pool.close(), got {closed_err:?}"
    );
}

#[test]
fn authority_endpoint_locality_and_phase3_strict_cas_guards() {
    let (c1, _c2, _kr_cluster, _kr_pool, _a1, _a2, _kr_admin, _pg_kr, ctx1, _ctx2) =
        setup_two_content_clusters();

    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize c1 epoch 1");

    // 1. Strict-CAS Phase-3 guard refuses mismatched `(expected_cur_seq, expected_cur_nonce)`.
    let cas_err = ctx1
        .key_admin()
        .advance_phase3_for_test(999, "wrong-nonce", 1000, "next-nonce")
        .expect_err("mismatched Phase-3 CAS must fail");
    assert!(
        matches!(cas_err, StoreError::Conflict { .. }),
        "expected Conflict on mismatched Phase-3 CAS, got {cas_err:?}"
    );

    // 2. Endpoint locality distinguishes remote session pooler (non-loopback peer IP) from direct
    //    loopback aliases (`127.0.0.1` and IPv4-mapped `::ffff:127.0.0.1`).
    let base_cfg = runtime_tcp_config(&c1);

    let cfg_remote_pooler = base_cfg
        .clone()
        .with_host_identity_override("host-a")
        .with_endpoint_identity_override(
            "pooler.internal",
            Some(IpAddr::V4(Ipv4Addr::new(10, 0, 1, 5))),
        );
    let cfg_loopback_v4 = base_cfg
        .clone()
        .with_host_identity_override("host-a")
        .with_endpoint_identity_override("db-alias.local", Some(IpAddr::V4(Ipv4Addr::LOCALHOST)));
    let cfg_loopback_v6_mapped = base_cfg
        .clone()
        .with_host_identity_override("host-a")
        .with_endpoint_identity_override(
            "db-alias.local",
            Some(IpAddr::V6(Ipv6Addr::new(0, 0, 0, 0, 0, 0xffff, 0x7f00, 1))),
        );
    let cfg_host_b_loopback = base_cfg
        .with_host_identity_override("host-b")
        .with_endpoint_identity_override("db-alias.local", Some(IpAddr::V4(Ipv4Addr::LOCALHOST)));

    let p_remote = PgPool::connect_runtime(cfg_remote_pooler).expect("connect remote override");
    let p_v4 = PgPool::connect_runtime(cfg_loopback_v4).expect("connect v4 override");
    let p_v6m =
        PgPool::connect_runtime(cfg_loopback_v6_mapped).expect("connect v6-mapped override");
    let p_host_b = PgPool::connect_runtime(cfg_host_b_loopback).expect("connect host-b override");

    let k_remote = p_remote
        .canonical_endpoint()
        .expect("remote canonical endpoint");
    let k_v4 = p_v4
        .canonical_endpoint()
        .expect("v4 loopback canonical endpoint");
    let k_v6m = p_v6m
        .canonical_endpoint()
        .expect("v6-mapped loopback canonical endpoint");
    let k_host_b = p_host_b
        .canonical_endpoint()
        .expect("host-b loopback canonical endpoint");

    assert_ne!(
        k_remote, k_v4,
        "remote pooler must differ from host-local loopback"
    );
    assert_eq!(
        k_v4, k_v6m,
        "IPv4 loopback and IPv4-mapped IPv6 loopback on same host must canonicalize identically"
    );
    assert_ne!(
        k_v4, k_host_b,
        "loopback on different hosts must canonicalize differently"
    );
}

#[test]
fn failover_heartbeat_bootstrap_lock_and_pinned_append_enforce_primary_binding() {
    use std::collections::BTreeMap;

    let (_c1, _c2, _kr_cluster, _kr_pool, _a1, _a2, kr_admin, _pg_kr, ctx1, ctx2) =
        setup_two_content_clusters();

    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize c1 epoch 1");

    // Bind a serving pool to c1 and capture its exact primary identity P1.
    let ctx1_verified = ctx1
        .clone()
        .with_authority_verified_pool()
        .expect("verified pool on c1");
    let primary_c1 = ctx1_verified
        .bound_primary_for_test()
        .expect("verified pool must capture bound primary identity");

    // Rebind authority from c1 -> c2 (simulating HA failover to a promoted replica c2).
    ctx2.key_admin()
        .bind_state_database_admin_report(&kr_admin)
        .expect("rebind authority to c2");

    // Seed the live instance row on promoted c2 (as streaming replication would have replicated
    // `inst-a` from c1 onto c2 before promotion).
    ctx2.deployment_registry()
        .register_instance(
            "inst-failover",
            "0.5.0",
            "sha256:cfg-failover",
            DEFAULT_INSTANCE_LIVE_TTL_MS,
        )
        .expect("register replicated inst-failover on c2");

    // 1. Astra PR 2 Blocker #1: A host whose write pool is still bound to former primary P1 now
    //    reaches promoted c2 on its fresh heartbeat connection. Even though c2 IS authoritative in
    //    `state_binding` and holds the live `inst-failover` row, `heartbeat_instance` MUST detect
    //    `primary (c2) != bound_primary (c1)` and fail closed with `StoreError::Invalid` (causing
    //    `build_heartbeat_future` to revoke the lease and call `pool.close()` on the warm P1 pool).
    let ctx2_from_c1_host = ctx2.clone().with_bound_primary_for_test(primary_c1);
    let hb_err = ctx2_from_c1_host
        .deployment_registry()
        .heartbeat_instance(
            "inst-failover",
            "0.5.0",
            "sha256:cfg-failover",
            DEFAULT_INSTANCE_LIVE_TTL_MS,
        )
        .expect_err("heartbeat reaching promoted replica with mismatched bound_primary must fail");
    assert!(
        matches!(hb_err, StoreError::Invalid(_)),
        "primary-identity change on heartbeat must map to StoreError::Invalid for immediate pool.close(), got {hb_err:?}"
    );
    let reg_err = ctx2_from_c1_host
        .deployment_registry()
        .register_instance(
            "inst-new",
            "0.5.0",
            "sha256:cfg-failover",
            DEFAULT_INSTANCE_LIVE_TTL_MS,
        )
        .expect_err("register_instance with mismatched bound_primary must fail");
    assert!(
        matches!(reg_err, StoreError::Conflict { .. }),
        "expected Conflict on register_instance bound_primary mismatch, got {reg_err:?}"
    );

    // 2. Astra PR 2 Blocker #2: `HostKeyBootstrapLock` and `StartupKeyLoadFence` MUST verify
    //    authority directly on their lock-owning dedicated connections:
    //    - Acquiring either on non-authoritative c1 fails closed with `Conflict`.
    assert!(matches!(
        ctx1.deployment_registry().acquire_host_key_bootstrap_lock(),
        Err(StoreError::Conflict { .. })
    ));
    assert!(matches!(
        ctx1.deployment_registry().acquire_startup_key_fence(),
        Err(StoreError::Conflict { .. })
    ));
    //    - Acquiring `HostKeyBootstrapLock` on authoritative c2 succeeds, verifies anchors on the
    //      lock-owning connection, and if authority is rebound away from c2 to c1 before
    //      `record_sealed_keys_and_release`, committing `host-keys:sealed` on c2 MUST fail closed
    //      with `Conflict` and write ZERO anchor row on c2.
    let boot_lock = ctx2
        .deployment_registry()
        .acquire_host_key_bootstrap_lock()
        .expect("bootstrap lock on authoritative c2");
    boot_lock
        .verify_all_move_receipt_keys(&ctx2)
        .expect("verify anchors on lock-owning connection");
    ctx1.key_admin()
        .bind_state_database_admin_report(&kr_admin)
        .expect("rebind authority back to c1 while c2 holds bootstrap lock");
    let mut digests = BTreeMap::new();
    digests.insert("approval".to_owned(), "sha256:1111".to_owned());
    let anchor_err = boot_lock
        .record_sealed_keys_and_release(&ctx2, &digests)
        .expect_err("committing host-keys:sealed on superseded c2 must fail closed");
    assert!(
        matches!(anchor_err, StoreError::Conflict { .. }),
        "expected Conflict committing anchor on superseded c2, got {anchor_err:?}"
    );
    assert!(
        !ctx2
            .deployment_registry()
            .has_sealed_keys_anchor()
            .expect("check anchor on c2"),
        "superseded c2 must NOT hold host-keys:sealed after rejected commit"
    );

    // 3. Astra PR 2 Blocker #3: Distinguish pool (`ctx2`, pointing at c2) from pin (`pinned_c1`,
    //    pointing at authoritative c1). BOTH `events.append` AND `events.verify_consistency_snapshot`
    //    on `ctx2.with_pinned_connection(pinned_c1)` MUST run strictly on pinned c1 and leave c2
    //    completely untouched!
    let pinned_c1 = ctx1
        .key_admin()
        .pin_authority_connection()
        .expect("pin authority connection on c1");
    let mixed_ctx = ctx2.clone().with_pinned_connection(pinned_c1);
    let mixed_stores = PgStateStores::new(mixed_ctx, suite_projection());
    let seq_pinned = mixed_stores
        .events
        .append(test_journal_entry("pinned-only-append"))
        .expect("append through pinned c1");
    assert_eq!(seq_pinned, 1);
    let snap = mixed_stores
        .events
        .verify_consistency_snapshot(None, |_| Ok(()))
        .expect("verify_consistency_snapshot through pinned c1");
    assert!(snap.journal_error.is_none() && snap.events_error.is_none());
    assert_eq!(snap.journal_entries, 1);

    // Verify c1 has the 1 appended journal row and c2 (the unpinned pool target) has 0!
    let mut c1_seqs = Vec::new();
    PgStateStores::new(ctx1.clone(), suite_projection())
        .events
        .read_journal(0, &mut |e| {
            c1_seqs.push(e.seq());
            Ok(())
        })
        .expect("read c1 journal");
    let mut c2_seqs = Vec::new();
    PgStateStores::new(ctx2.clone(), suite_projection())
        .events
        .read_journal(0, &mut |e| {
            c2_seqs.push(e.seq());
            Ok(())
        })
        .expect("read c2 journal");
    assert_eq!(c1_seqs, vec![1], "pinned append must have committed on c1");
    assert!(
        c2_seqs.is_empty(),
        "pinned append must NOT have touched underlying pool c2: {c2_seqs:?}"
    );
}

#[allow(clippy::type_complexity)]
fn setup_single_content_cluster() -> (
    PgCluster,
    PgCluster,
    PgPool,
    PgAdminConnection,
    PgAdminConnection,
    Arc<TestKeyService>,
    Arc<PostgresKeyring>,
    PgStateContext,
) {
    let c1 = PgCluster::start().expect("content cluster");
    let kr_cluster = PgCluster::start().expect("keyring cluster");

    let (p1, a1) = open_runtime_and_admin(&c1);
    let (kr_pool, kr_admin) = open_runtime_and_admin(&kr_cluster);

    migrate_meta(&a1, c1.runtime().user()).expect("migrate_meta");
    migrate_keyring(&kr_admin, kr_cluster.runtime().user()).expect("migrate_keyring");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(
            &p1,
            kr_pool.clone(),
            Arc::clone(&ks) as Arc<dyn umbel_store_postgres::KeyService>,
        )
        .expect("open verified PostgresKeyring"),
    );
    pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap core keys");
    let keyring = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
    let naming_key = keyring.long_lived_key(NAMING_KEY).expect("naming key");
    let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);

    migrate_state(&a1, &schema, c1.runtime().user(), "st-auth-c1").expect("migrate_state");

    let ctx1 = PgStateContext::new(
        p1,
        keyring,
        "pg-main".to_owned(),
        schema,
        DEFAULT_ROTATE_HOURS,
    );

    (c1, kr_cluster, kr_pool, a1, kr_admin, ks, pg_kr, ctx1)
}

fn read_keyring_state_binding_seq(kr_cluster: &PgCluster) -> (i64, String) {
    let raw = kr_cluster
        .run_sql_socket(
            kr_cluster.admin(),
            kr_cluster.database(),
            "BEGIN; \
             SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
             SELECT fence_seq, fence_nonce FROM umbel_keyring.state_binding WHERE id = 1; \
             COMMIT;",
        )
        .expect("read umbel_keyring.state_binding");
    let (seq_str, nonce) = raw
        .lines()
        .rfind(|l| l.contains('|'))
        .expect("find fence_seq|fence_nonce row")
        .split_once('|')
        .expect("parse fence_seq|fence_nonce");
    (seq_str.parse().expect("parse fence_seq"), nonce.to_owned())
}

fn wait_for_advisory_waiter(cluster: &PgCluster, k1: i32, k2: i32, label: &str) {
    use std::time::{Duration, Instant};

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let waiting = cluster
            .run_sql_socket(
                cluster.superuser(),
                cluster.database(),
                &format!(
                    "SELECT count(*) FROM pg_catalog.pg_locks \
                     WHERE locktype = 'advisory' \
                       AND classid = {}::oid \
                       AND objid = {}::oid \
                       AND NOT granted",
                    k1 as u32, k2 as u32
                ),
            )
            .expect("query pg_locks");
        if waiting.trim().parse::<u64>().unwrap_or(0) >= 1 {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for backend to block on advisory lock ({label})"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

type KeyringHookFn = Box<dyn Fn() + Send + Sync>;

struct FenceHookKeyring {
    inner: Arc<PostgresKeyring>,
    expose_pg_pool: bool,
    on_advance: std::sync::Mutex<Option<KeyringHookFn>>,
    on_advance_after: std::sync::Mutex<Option<KeyringHookFn>>,
    on_verify: std::sync::Mutex<Option<KeyringHookFn>>,
    on_verify_after: std::sync::Mutex<Option<KeyringHookFn>>,
    advance_calls: std::sync::atomic::AtomicUsize,
    verify_calls: std::sync::atomic::AtomicUsize,
}

impl FenceHookKeyring {
    fn new(inner: Arc<PostgresKeyring>, expose_pg_pool: bool) -> Arc<Self> {
        Arc::new(Self {
            inner,
            expose_pg_pool,
            on_advance: std::sync::Mutex::new(None),
            on_advance_after: std::sync::Mutex::new(None),
            on_verify: std::sync::Mutex::new(None),
            on_verify_after: std::sync::Mutex::new(None),
            advance_calls: std::sync::atomic::AtomicUsize::new(0),
            verify_calls: std::sync::atomic::AtomicUsize::new(0),
        })
    }
}

impl KeyringBackend for FenceHookKeyring {
    fn kind(&self) -> umbel_store_postgres::KeyringKind {
        self.inner.kind()
    }
    fn key_service_delay_days(&self) -> Option<u64> {
        self.inner.key_service_delay_days()
    }
    fn generation(&self) -> Result<u64, StoreError> {
        self.inner.generation()
    }
    fn ensure_epoch_key_in_allocation_detailed(
        &self,
        b: &str,
        s: &str,
        e: u64,
        a: umbel_store_postgres::keyring::PeriodAllocation,
    ) -> Result<umbel_store_postgres::EpochAllocOutcome, umbel_store_postgres::EpochAllocError>
    {
        self.inner
            .ensure_epoch_key_in_allocation_detailed(b, s, e, a)
    }
    fn ensure_epoch_key_in_allocation(
        &self,
        b: &str,
        s: &str,
        e: u64,
        a: umbel_store_postgres::keyring::PeriodAllocation,
    ) -> Result<(umbel_store_postgres::seal::EpochKey, u64), StoreError> {
        self.inner.ensure_epoch_key_in_allocation(b, s, e, a)
    }
    fn ensure_epoch_key(
        &self,
        b: &str,
        s: &str,
        e: u64,
        p: u64,
    ) -> Result<umbel_store_postgres::seal::EpochKey, StoreError> {
        self.inner.ensure_epoch_key(b, s, e, p)
    }
    fn load_epoch_key(
        &self,
        b: &str,
        s: &str,
        e: u64,
    ) -> Result<umbel_store_postgres::seal::EpochKey, StoreError> {
        self.inner.load_epoch_key(b, s, e)
    }
    fn mark_epoch_current(&self, b: &str, s: &str, e: u64) -> Result<(), StoreError> {
        self.inner.mark_epoch_current(b, s, e)
    }
    fn mark_epoch_retired(&self, b: &str, s: &str, e: u64) -> Result<(), StoreError> {
        self.inner.mark_epoch_retired(b, s, e)
    }
    fn destroy_epoch_key(&self, b: &str, s: &str, e: u64) -> Result<u64, StoreError> {
        self.inner.destroy_epoch_key(b, s, e)
    }
    fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
        self.inner.resume_pending_destructions()
    }
    fn list_epochs(
        &self,
        b: &str,
        s: &str,
    ) -> Result<Vec<umbel_store_postgres::EpochEntryMeta>, StoreError> {
        self.inner.list_epochs(b, s)
    }
    fn list_all_live_epoch_keys(
        &self,
    ) -> Result<std::collections::HashSet<(String, String, u64)>, StoreError> {
        self.inner.list_all_live_epoch_keys()
    }
    fn max_period_id(&self, b: &str) -> Result<u64, StoreError> {
        self.inner.max_period_id(b)
    }
    fn get_or_create_long_lived(
        &self,
        n: &str,
    ) -> Result<zeroize::Zeroizing<[u8; 32]>, StoreError> {
        self.inner.get_or_create_long_lived(n)
    }
    fn load_long_lived(&self, n: &str) -> Result<Option<zeroize::Zeroizing<[u8; 32]>>, StoreError> {
        self.inner.load_long_lived(n)
    }
    fn import_long_lived(&self, n: &str, k: &[u8; 32]) -> Result<(), StoreError> {
        self.inner.import_long_lived(n, k)
    }
    fn import_extended_long_lived(
        &self,
        n: &str,
        bytes: &[u8],
        rm: Option<(
            &str,
            &str,
            Option<&umbel_store_postgres::StateAuthorityProof>,
        )>,
    ) -> Result<(), StoreError> {
        self.inner.import_extended_long_lived(n, bytes, rm)
    }
    fn get_or_create_extended_long_lived(
        &self,
        n: &str,
    ) -> Result<zeroize::Zeroizing<Vec<u8>>, StoreError> {
        self.inner.get_or_create_extended_long_lived(n)
    }
    fn load_extended_long_lived(
        &self,
        n: &str,
    ) -> Result<Option<zeroize::Zeroizing<Vec<u8>>>, StoreError> {
        self.inner.load_extended_long_lived(n)
    }
    fn root_key_info(&self) -> Result<umbel_store_postgres::RootKeyInfo, StoreError> {
        self.inner.root_key_info()
    }
    fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
        self.inner.record_backup_verified(verified_at_ms)
    }
    fn copy_epoch_keys(&self, b: &str, f: &str, t: &str, e: &[u64]) -> Result<(), StoreError> {
        self.inner.copy_epoch_keys(b, f, t, e)
    }
    fn pg_naming_key_fingerprint(
        &self,
    ) -> Result<Option<umbel_store_postgres::PgKeyringIdentity>, StoreError> {
        self.inner.pg_naming_key_fingerprint()
    }
    fn pg_pool(&self) -> Option<&PgPool> {
        if self.expose_pg_pool {
            self.inner.pg_pool()
        } else {
            None
        }
    }
    fn claim_state_binding(
        &self,
        p: &umbel_store_postgres::StatePrimaryIdentity,
        n: &str,
    ) -> Result<(), StoreError> {
        self.inner.claim_state_binding(p, n)
    }
    fn advance_state_authority_fence(
        &self,
        p: &umbel_store_postgres::StatePrimaryIdentity,
        cur_seq: u64,
        cur_nonce: &str,
        pending_nonce: &str,
    ) -> Result<umbel_store_postgres::StateAuthorityProof, StoreError> {
        self.advance_calls
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if let Some(cb) = self.on_advance.lock().unwrap().as_ref() {
            cb();
        }
        let res = self
            .inner
            .advance_state_authority_fence(p, cur_seq, cur_nonce, pending_nonce);
        if let Some(cb) = self.on_advance_after.lock().unwrap().as_ref() {
            cb();
        }
        res
    }
    fn verify_state_authority_fence(
        &self,
        p: &umbel_store_postgres::StatePrimaryIdentity,
        cur_seq: u64,
        cur_nonce: &str,
        pending_nonce: Option<&str>,
    ) -> Result<umbel_store_postgres::StateAuthorityProof, StoreError> {
        self.verify_calls
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if let Some(cb) = self.on_verify.lock().unwrap().as_ref() {
            cb();
        }
        let res = self
            .inner
            .verify_state_authority_fence(p, cur_seq, cur_nonce, pending_nonce);
        if let Some(cb) = self.on_verify_after.lock().unwrap().as_ref() {
            cb();
        }
        res
    }
}

/// Deterministic baseline regression test for #4101 (fails on `main` with `keyring fence_seq=2 vs
/// content fence_seq=1`): runs full Phase 1+2+3 first (from clean settled seq 1 -> 2), then
/// in-flight Phase 1+2 (from clean settled seq 2 -> 3), plus `inspect_state_move_ownership`.
#[test]
fn startup_key_load_fence_succeeds_when_peer_advances_fence_after_begin_tx() {
    use umbel_store_postgres::tx::{AdvisoryNamespace, advisory_lock_key};

    let (c1, kr_cluster, _kr_pool, _a1, _kr_admin, _ks, _pg_kr, ctx1) =
        setup_single_content_cluster();
    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize c1 epoch 1");

    let (k1, k2) = advisory_lock_key(
        AdvisoryNamespace::StateOp,
        &format!("{}:deployment-instances", ctx1.schema().as_str()),
    );

    // Run full Phase 1+2+3 FIRST from a clean settled fence (seq 1 -> 2), then in-flight
    // Phase 1+2 from the clean settled seq 2 -> 3, verifying the keyring seq advances each time.
    for complete_phase3 in [true, false] {
        let (seq_before, _) = read_keyring_state_binding_seq(&kr_cluster);
        let adv_conn = ctx1
            .pool()
            .connect_dedicated()
            .expect("dedicated advancer connection");
        adv_conn
            .with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                client
                    .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&k1, &k2])
                    .await
                    .expect("acquire session advisory lock");
                Ok::<_, StoreError>(())
            })
            .expect("lock deployment-instances");

        let ctx_opener = ctx1.clone();
        let opener = std::thread::spawn(move || {
            ctx_opener.deployment_registry().acquire_startup_key_fence()
        });

        wait_for_advisory_waiter(
            &c1,
            k1,
            k2,
            &format!("startup complete_phase3={complete_phase3}"),
        );

        if complete_phase3 {
            ctx1.key_admin()
                .advance_authority_fence_on_for_test(&adv_conn)
                .expect("full 3-phase fence advance on adv_conn");
        } else {
            ctx1.key_admin()
                .advance_fence_through_phase2_on_for_test(&adv_conn)
                .expect("Phase 1+2 in-flight fence advance on adv_conn");
        }
        let (seq_after, _) = read_keyring_state_binding_seq(&kr_cluster);
        assert_eq!(
            seq_after,
            seq_before + 1,
            "peer advance must increment keyring fence_seq from settled state (complete_phase3={complete_phase3})"
        );

        adv_conn
            .with_client(move |client_mutex| async move {
                let client = client_mutex.lock().await;
                client
                    .query_one("SELECT pg_catalog.pg_advisory_unlock($1, $2)", &[&k1, &k2])
                    .await
                    .expect("release session advisory lock");
                Ok::<_, StoreError>(())
            })
            .expect("unlock deployment-instances");

        let fence = opener
            .join()
            .expect("join opener thread")
            .unwrap_or_else(|err| {
                panic!(
                    "StartupKeyLoadFence::acquire must tolerate concurrent fence advance \
                     (complete_phase3={complete_phase3}), got: {err:?}"
                )
            });
        fence.release();
    }

    // With Phase 1+2 still in-flight (seq 3 in keyring, pending_fence_nonce in @state),
    // `inspect_state_move_ownership` must also read live state cleanly under READ COMMITTED.
    let ownership = ctx1
        .key_admin()
        .inspect_state_move_ownership("no-such-move")
        .expect("inspect_state_move_ownership succeeds during in-flight Phase 1+2 advance");
    assert!(!ownership.state_reserved_by_us && !ownership.keyring_reserved_by_us);
}

#[test]
fn opener_rereads_content_fence_on_concurrent_advance_and_refuses_real_stale_restore() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let (_c1, kr_cluster, _kr_pool, _a1, _kr_admin, _ks, pg_kr, ctx1) =
        setup_single_content_cluster();
    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize c1 epoch 1");

    let peer_conn = Arc::new(
        ctx1.pool()
            .connect_dedicated()
            .expect("peer dedicated connection"),
    );
    let hook = FenceHookKeyring::new(Arc::clone(&pg_kr), false);
    let opener_ctx = PgStateContext::new(
        ctx1.pool().clone(),
        Arc::new(Keyring::new(Arc::clone(&hook) as Arc<dyn KeyringBackend>)),
        ctx1.backend_id().to_owned(),
        ctx1.schema().clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let opener_conn = opener_ctx
        .pool()
        .connect_dedicated()
        .expect("opener dedicated connection");

    // 1. Concurrent full + in-flight Phase 1+2 advance between Phase 1 and Phase 2:
    //    Phase 2 sees keyring ahead by 2, re-reads @state, retries, and succeeds in 2 calls.
    hook.advance_calls.store(0, Ordering::Release);
    let fired = Arc::new(AtomicBool::new(false));
    {
        let peer_ctx = ctx1.clone();
        let peer_conn_cb = Arc::clone(&peer_conn);
        let fired_cb = Arc::clone(&fired);
        *hook.on_advance.lock().unwrap() = Some(Box::new(move || {
            if !fired_cb.swap(true, Ordering::AcqRel) {
                peer_ctx
                    .key_admin()
                    .advance_authority_fence_on_for_test(&peer_conn_cb)
                    .expect("peer full advance");
                peer_ctx
                    .key_admin()
                    .advance_fence_through_phase2_on_for_test(&peer_conn_cb)
                    .expect("peer in-flight Phase 1+2 advance");
            }
        }));
    }
    opener_ctx
        .key_admin()
        .advance_authority_fence_on_for_test(&opener_conn)
        .expect("advance_and_verify retries on concurrent Phase 1+2 advance");
    *hook.on_advance.lock().unwrap() = None;
    assert_eq!(hook.advance_calls.load(Ordering::Acquire), 2);

    // 2. Concurrent just-finished full advances between Phase 1 and Phase 2: retries and succeeds.
    hook.advance_calls.store(0, Ordering::Release);
    let fired2 = Arc::new(AtomicBool::new(false));
    {
        let peer_ctx = ctx1.clone();
        let peer_conn_cb = Arc::clone(&peer_conn);
        let fired_cb = Arc::clone(&fired2);
        *hook.on_advance.lock().unwrap() = Some(Box::new(move || {
            if !fired_cb.swap(true, Ordering::AcqRel) {
                peer_ctx
                    .key_admin()
                    .advance_authority_fence_on_for_test(&peer_conn_cb)
                    .expect("peer full advance 1");
                peer_ctx
                    .key_admin()
                    .advance_authority_fence_on_for_test(&peer_conn_cb)
                    .expect("peer full advance 2");
            }
        }));
    }
    opener_ctx
        .key_admin()
        .advance_authority_fence_on_for_test(&opener_conn)
        .expect("advance_and_verify retries on concurrent finished advances");
    *hook.on_advance.lock().unwrap() = None;
    assert_eq!(hook.advance_calls.load(Ordering::Acquire), 2);

    // 3. Sustained concurrent advances on every call: bounded retries stop with retryable `Busy`.
    hook.advance_calls.store(0, Ordering::Release);
    {
        let peer_ctx = ctx1.clone();
        let peer_conn_cb = Arc::clone(&peer_conn);
        *hook.on_advance.lock().unwrap() = Some(Box::new(move || {
            peer_ctx
                .key_admin()
                .advance_authority_fence_on_for_test(&peer_conn_cb)
                .expect("peer sustained advance 1");
            peer_ctx
                .key_admin()
                .advance_authority_fence_on_for_test(&peer_conn_cb)
                .expect("peer sustained advance 2");
        }));
    }
    let busy_err = opener_ctx
        .key_admin()
        .advance_authority_fence_on_for_test(&opener_conn)
        .expect_err("sustained concurrent advances must stop with bounded Busy");
    *hook.on_advance.lock().unwrap() = None;
    assert_eq!(busy_err, StoreError::Busy);
    let busy_calls = hook.advance_calls.load(Ordering::Acquire);
    assert!(
        (1..=8).contains(&busy_calls),
        "expected bounded retry attempts in 1..=8, got {busy_calls}"
    );

    // 4. Read-only opener (`with_authority_verified_pool`) succeeds during an in-flight advance.
    ctx1.key_admin()
        .advance_fence_through_phase2_on_for_test(&peer_conn)
        .expect("leave in-flight Phase 1+2 advance");
    let verified_ctx = opener_ctx
        .clone()
        .with_authority_verified_pool()
        .expect("with_authority_verified_pool succeeds with in-flight pending advance");
    drop(verified_ctx);
    ctx1.key_admin()
        .advance_authority_fence_on_for_test(&peer_conn)
        .expect("settle fence");

    let (saved_seq, saved_nonce) = read_keyring_state_binding_seq(&kr_cluster);
    assert!(saved_seq >= 2, "expected fence_seq >= 2, got {saved_seq}");

    let set_binding = |seq: i64, nonce: &str| {
        kr_cluster
            .run_sql_socket(
                kr_cluster.admin(),
                kr_cluster.database(),
                &format!(
                    "BEGIN; SELECT pg_catalog.set_config('umbel.mode', 'admin', true); \
                     UPDATE umbel_keyring.state_binding SET fence_seq = {seq}, fence_nonce = '{nonce}' WHERE id = 1; \
                     COMMIT;"
                ),
            )
            .expect("update umbel_keyring.state_binding");
    };

    // 5a. Real stale physical restore (keyring ahead with no content advance) -> immediate Conflict.
    set_binding(saved_seq + 1, "stale-kr");
    hook.verify_calls.store(0, Ordering::Release);
    let stale_err = opener_ctx
        .key_admin()
        .verify_authoritative_state_database()
        .expect_err("real stale physical restore must be refused");
    assert_eq!(hook.verify_calls.load(Ordering::Acquire), 1);
    match &stale_err {
        StoreError::Conflict { current: Some(msg) } => assert!(
            msg.contains("authoritative @state writer fence mismatch")
                && msg.contains("umbel store rebind --state"),
            "unexpected stale restore message: {msg}"
        ),
        other => panic!("expected Conflict with stale-restore message, got {other:?}"),
    }

    // 5b. Same seq, wrong nonce -> immediate Conflict.
    set_binding(saved_seq, "wrong-n");
    hook.verify_calls.store(0, Ordering::Release);
    let nonce_err = opener_ctx
        .key_admin()
        .verify_authoritative_state_database()
        .expect_err("same-seq wrong-nonce must be refused");
    assert_eq!(hook.verify_calls.load(Ordering::Acquire), 1);
    assert!(matches!(nonce_err, StoreError::Conflict { .. }));

    // 5c. Content ahead of keyring -> immediate Conflict.
    set_binding(saved_seq - 1, "old-kr");
    hook.verify_calls.store(0, Ordering::Release);
    let ahead_err = opener_ctx
        .key_admin()
        .verify_authoritative_state_database()
        .expect_err("content ahead of keyring must be refused");
    assert_eq!(hook.verify_calls.load(Ordering::Acquire), 1);
    assert!(matches!(ahead_err, StoreError::Conflict { .. }));

    // Restore healthy binding and verify opener succeeds again.
    set_binding(saved_seq, &saved_nonce);
    opener_ctx
        .key_admin()
        .verify_authoritative_state_database()
        .expect("opener succeeds once healthy binding is restored");
}

/// Regression test for Astra B1: a lease commit (`register_instance` / `heartbeat_instance`) on a
/// 1-slot keyring `PgPool` with a cold epoch-key cache must authenticate `authority:fence` BEFORE
/// checking out the guarding keyring slot instead of deadlocking on itself.
#[test]
fn lease_commit_succeeds_with_one_slot_keyring_pool_and_cold_epoch_cache() {
    let (c1, kr_cluster, _kr_pool, _a1, _kr_admin, ks, _pg_kr, ctx1) =
        setup_single_content_cluster();
    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize c1 epoch 1");

    let kr_pool_1slot = PgPool::connect_runtime(
        runtime_tcp_config(&kr_cluster)
            .with_pool_size(1)
            .with_lock_timeout_ms(1_000),
    )
    .expect("1-slot keyring pool");
    let content_pool_fresh =
        PgPool::connect_runtime(runtime_tcp_config(&c1)).expect("content pool");
    let pg_kr_1slot = Arc::new(
        PostgresKeyring::open_verified(&content_pool_fresh, kr_pool_1slot, ks)
            .expect("open 1-slot PostgresKeyring"),
    );
    let ctx_1slot = PgStateContext::new(
        content_pool_fresh,
        Arc::new(Keyring::new(pg_kr_1slot as Arc<dyn KeyringBackend>)),
        ctx1.backend_id().to_owned(),
        ctx1.schema().clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let reg = ctx_1slot.deployment_registry();
    reg.register_instance(
        "inst-1slot",
        "0.2.0",
        "cfg-digest-1slot",
        DEFAULT_INSTANCE_LIVE_TTL_MS,
    )
    .expect("register_instance must succeed with 1-slot keyring pool and cold epoch cache");
    reg.heartbeat_instance(
        "inst-1slot",
        "0.2.0",
        "cfg-digest-1slot",
        DEFAULT_INSTANCE_LIVE_TTL_MS,
    )
    .expect("heartbeat_instance must succeed with 1-slot keyring pool");
}

/// Regression test for Astra B2: when a retry re-read blocks on `{s}:deployment-instances` held
/// past the 2-second retry budget under the default 5-second `lock_timeout_ms`, the retry MUST
/// return `StoreError::Busy` at the 2-second budget instead of waiting 4-5 seconds.
#[test]
fn fence_retry_bounds_lock_wait_to_verify_deadline() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    use umbel_store_postgres::tx::{AdvisoryNamespace, advisory_lock_key};

    let (_c1, _kr_cluster, _kr_pool, _a1, _kr_admin, _ks, pg_kr, ctx1) =
        setup_single_content_cluster();
    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize c1 epoch 1");

    let (k1, k2) = advisory_lock_key(
        AdvisoryNamespace::StateOp,
        &format!("{}:deployment-instances", ctx1.schema().as_str()),
    );
    let hook = FenceHookKeyring::new(Arc::clone(&pg_kr), true);
    let opener_ctx = PgStateContext::new(
        ctx1.pool().clone(),
        Arc::new(Keyring::new(Arc::clone(&hook) as Arc<dyn KeyringBackend>)),
        ctx1.backend_id().to_owned(),
        ctx1.schema().clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let opener_conn = opener_ctx
        .pool()
        .connect_dedicated()
        .expect("opener dedicated conn");

    let locker_handle: Arc<std::sync::Mutex<Option<std::thread::JoinHandle<()>>>> =
        Arc::new(std::sync::Mutex::new(None));
    let fired_before = Arc::new(AtomicBool::new(false));
    let fired_after = Arc::new(AtomicBool::new(false));
    // The 2s retry deadline starts only after the initial Phase 2 keyring call returns the
    // keyring-ahead mismatch, so measure from the end of `on_advance_after` rather than before
    // the call (which includes initial Phase 1, peer setup advances, dedicated connections and
    // lock acquisition — sibling of #4647 / #4751).
    let retry_window_start: Arc<std::sync::Mutex<Option<Instant>>> =
        Arc::new(std::sync::Mutex::new(None));
    {
        let peer_ctx = ctx1.clone();
        let fired_cb = Arc::clone(&fired_before);
        *hook.on_advance.lock().unwrap() = Some(Box::new(move || {
            if !fired_cb.swap(true, Ordering::AcqRel) {
                let peer_conn = peer_ctx
                    .pool()
                    .connect_dedicated()
                    .expect("peer dedicated conn");
                peer_ctx
                    .key_admin()
                    .advance_authority_fence_on_for_test(&peer_conn)
                    .expect("peer advance 1");
                peer_ctx
                    .key_admin()
                    .advance_authority_fence_on_for_test(&peer_conn)
                    .expect("peer advance 2");
            }
        }));
    }
    {
        let lock_pool_outer = ctx1.pool().clone();
        let fired_cb = Arc::clone(&fired_after);
        let handle_slot = Arc::clone(&locker_handle);
        let window_start_cb = Arc::clone(&retry_window_start);
        *hook.on_advance_after.lock().unwrap() = Some(Box::new(move || {
            if !fired_cb.swap(true, Ordering::AcqRel) {
                let (tx, rx) = mpsc::channel();
                let (go_tx, go_rx) = mpsc::channel::<()>();
                let lock_pool = lock_pool_outer.clone();
                let jh = std::thread::spawn(move || {
                    let hold_conn = lock_pool.connect_dedicated().expect("hold lock conn");
                    hold_conn
                        .with_client(move |cm| async move {
                            let client = cm.lock().await;
                            client
                                .query_one(
                                    "SELECT pg_catalog.pg_advisory_lock($1, $2)",
                                    &[&k1, &k2],
                                )
                                .await
                                .expect("hold deployment-instances EXCLUSIVE");
                            let _ = tx.send(());
                            // Count the 4s hold from the same mark `elapsed` measures from so an
                            // early release under load cannot let an unbounded wait pass.
                            if tokio::task::spawn_blocking(move || go_rx.recv())
                                .await
                                .is_ok_and(|res| res.is_ok())
                            {
                                tokio::time::sleep(Duration::from_secs(4)).await;
                            }
                            let _ = client
                                .query_one(
                                    "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                                    &[&k1, &k2],
                                )
                                .await;
                            Ok::<_, StoreError>(())
                        })
                        .expect("hold lock task");
                });
                rx.recv_timeout(Duration::from_secs(5))
                    .expect("wait for holder to acquire EXCLUSIVE lock");
                *handle_slot.lock().unwrap() = Some(jh);
                *window_start_cb.lock().unwrap() = Some(Instant::now());
                go_tx.send(()).expect("start the 4s lock hold");
            }
        }));
    }

    let res = opener_ctx
        .key_admin()
        .advance_authority_fence_on_for_test(&opener_conn);
    let elapsed = retry_window_start.lock().unwrap().map(|s| s.elapsed());
    *hook.on_advance.lock().unwrap() = None;
    *hook.on_advance_after.lock().unwrap() = None;
    if let Some(jh) = locker_handle.lock().unwrap().take() {
        jh.join().expect("join lock holder");
    }

    assert_eq!(
        res,
        Err(StoreError::Busy),
        "retry blocked on lock past 2s deadline must return Busy, got {res:?} in {elapsed:?}"
    );
    let elapsed = elapsed.expect("the contention hook ran");
    assert!(
        elapsed < Duration::from_millis(3_300),
        "retry lock wait must be bounded by 2s verify deadline, not 4-5s lock_timeout (elapsed={elapsed:?})"
    );
}

/// Regression test for Astra B3: when a peer advances `@state`'s fence right before the held
/// keyring guard transaction verifies a move-bound write, the move guard must retry and fail
/// closed with superseded-move `Conflict` (never transient `Timeout`/`Busy`).
#[test]
fn move_bound_write_returns_conflict_not_busy_when_fence_advances_before_keyring_tx() {
    use umbel_store_postgres::tx::{AdvisoryNamespace, advisory_lock_key};

    let (_c1, kr_cluster, kr_pool, _a1, _kr_admin, _ks, pg_kr, ctx1) =
        setup_single_content_cluster();
    ctx1.key_admin()
        .initialize_epoch()
        .expect("initialize c1 epoch 1");

    let move_id = "move-astra-b3";
    let (resumed, tok) = ctx1
        .key_admin()
        .reserve_for_state_move(move_id)
        .expect("reserve state move");
    assert!(!resumed);

    let hook = FenceHookKeyring::new(Arc::clone(&pg_kr), true);
    let move_ctx = PgStateContext::new(
        ctx1.pool().clone(),
        Arc::new(Keyring::new(Arc::clone(&hook) as Arc<dyn KeyringBackend>)),
        ctx1.backend_id().to_owned(),
        ctx1.schema().clone(),
        DEFAULT_ROTATE_HOURS,
    );
    let pinned = move_ctx
        .key_admin()
        .pin_authority_connection()
        .expect("pin authority connection");

    let (rk1, rk2) = advisory_lock_key(
        AdvisoryNamespace::Migration,
        "umbel_keyring:authority-rebind",
    );
    let kr_lock_conn = Arc::new(kr_pool.connect_dedicated().expect("keyring lock conn"));
    kr_lock_conn
        .with_client(move |cm| async move {
            let client = cm.lock().await;
            client
                .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&rk1, &rk2])
                .await
                .expect("lock authority-rebind EXCLUSIVE");
            Ok::<_, StoreError>(())
        })
        .expect("lock authority-rebind");

    // If an older build runs a pre-check via `verify_state_authority_fence` before opening `kr_tx`,
    // temporarily release the lock for that pre-check and re-acquire it so `kr_tx` itself blocks.
    {
        let lc1 = Arc::clone(&kr_lock_conn);
        *hook.on_verify.lock().unwrap() = Some(Box::new(move || {
            lc1.with_client(move |cm| async move {
                let client = cm.lock().await;
                let _ = client
                    .query_one(
                        "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                        &[&rk1, &rk2],
                    )
                    .await;
                Ok::<_, StoreError>(())
            })
            .expect("unlock for pre-check");
        }));
        let lc2 = Arc::clone(&kr_lock_conn);
        *hook.on_verify_after.lock().unwrap() = Some(Box::new(move || {
            lc2.with_client(move |cm| async move {
                let client = cm.lock().await;
                client
                    .query_one("SELECT pg_catalog.pg_advisory_lock($1, $2)", &[&rk1, &rk2])
                    .await
                    .expect("relock before kr_tx");
                Ok::<_, StoreError>(())
            })
            .expect("relock after pre-check");
        }));
    }

    let writer = std::thread::spawn(move || {
        use umbel_store::state::{CursorActor, CursorRecord, CursorStore as _};

        let stores = pinned.state_stores(move_id, &tok, suite_projection());
        stores.cursors.write(
            "main",
            &"a".repeat(64),
            &CursorRecord {
                version: 0,
                actor: CursorActor {
                    kind: "human".to_owned(),
                    id: "ada".to_owned(),
                },
                consumer: "sync".to_owned(),
                cursor: "v0:main:1".to_owned(),
                updated_at: "2026-12-04T12:00:00.000Z".to_owned(),
            },
        )
    });

    wait_for_advisory_waiter(&kr_cluster, rk1, rk2, "move kr_tx authority-rebind");

    let peer_conn = ctx1.pool().connect_dedicated().expect("peer advance conn");
    ctx1.key_admin()
        .advance_authority_fence_on_for_test(&peer_conn)
        .expect("advance fence while move kr_tx waits on authority-rebind");

    kr_lock_conn
        .with_client(move |cm| async move {
            let client = cm.lock().await;
            client
                .query_one(
                    "SELECT pg_catalog.pg_advisory_unlock($1, $2)",
                    &[&rk1, &rk2],
                )
                .await
                .expect("unlock authority-rebind");
            Ok::<_, StoreError>(())
        })
        .expect("unlock authority-rebind");

    let res = writer.join().expect("join move writer thread");
    match res {
        Err(StateError::Conflict(msg)) => {
            assert!(
                msg.contains("advanced during move-bound write"),
                "expected superseded-move conflict message, got: {msg}"
            );
        }
        other => panic!("expected superseded-move StateError::Conflict, got {other:?}"),
    }
}
