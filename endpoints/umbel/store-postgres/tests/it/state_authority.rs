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

    // Verify effective runtime privileges on upgraded `umbel_keyring.state_binding`: SELECT,
    // INSERT, UPDATE on `(fence_seq, fence_nonce, bound_at)` ONLY; NO UPDATE on immutable
    // primary-identity columns and NO DELETE.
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
        "t|t|f|t|f|f",
        "runtime grants on umbel_keyring.state_binding must exclude DELETE and identity UPDATE"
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
