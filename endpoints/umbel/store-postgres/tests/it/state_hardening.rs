//! Focused regression tests for `@state` tamper-evidence, rotation-safety, linearizability,
//! and batching invariants:
//! - Tamper evidence: `PgLimitStore::{hit, bytes_admit}` and bounded `SKIP LOCKED` purges fail
//!   closed (`Corrupt`) when the runtime role (or superuser) backdates `at_ms` outside the window,
//!   tampers `expires_ms` on a live charge, or corrupts `sealed_mirror` on EITHER the warm writing
//!   instance or a cold peer instance.
//! - Rotation consistency: two independent `PgStateContext`s with separate warm `KeyringCache`s
//!   agree across `rotate_state_lookup_key` for `PgLimitStore::{hit, bytes_add, bytes_admit}` and
//!   `PgUsageStore::append` (never over-admitting or duplicating usage events).
//! - Linearizability: `PgLimitStore::bytes_admit` 2-phase coalescing in `StateClockMode::Database`
//!   never returns stale `Allowed` after a peer `bytes_add` commits.
//! - Nonce & person hardening: `PgNonceStore::consume` and `PgPersonStore::start_login`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier, mpsc};
use std::time::Duration;

use serde_json::{Map, json};
use umbel_store::ActorKind;
use umbel_store::conformance::suite_projection;
use umbel_store::state::{
    Admission, LimitStore, LoginStart, NewDecision, NewLogin, NonceStore, PersonActorRef,
    PersonChainEntry, PersonDecisionFor, PersonStore, StateError, UsageStore,
};
use umbel_store_postgres::{
    DEFAULT_GENERATION_CHECK_INTERVAL, DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, KeyringKind,
    PgAdminConnection, PgStateContext, PgStateStores, PostgresKeyring, STATE_SPACE_NAME,
    SchemaName, StateClockMode, TestKeyService, certify_keyring_fingerprint,
    ensure_certify_scratch_table, list_certify_scratch, migrate_keyring, migrate_meta,
    migrate_state, record_certify_scratch,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use crate::state_hardening_expiry::expiry_overlap_never_admits;
use crate::support::open_runtime_and_admin;

pub(crate) fn setup_hardening_env() -> (
    PgCluster,
    PgCluster,
    PgAdminConnection,
    PgAdminConnection,
    Arc<PostgresKeyring>,
    PgStateContext,
    PgStateStores,
) {
    setup_hardening_env_inner(DEFAULT_GENERATION_CHECK_INTERVAL, false)
}

/// [`setup_hardening_env`] with durable PostgreSQL defaults (`fsync = on`,
/// `synchronous_commit = on`, `full_page_writes = on`), for tests that assert server durability
/// settings.
pub(crate) fn setup_hardening_env_durable() -> (
    PgCluster,
    PgCluster,
    PgAdminConnection,
    PgAdminConnection,
    Arc<PostgresKeyring>,
    PgStateContext,
    PgStateStores,
) {
    setup_hardening_env_inner(DEFAULT_GENERATION_CHECK_INTERVAL, true)
}

/// [`setup_hardening_env`] with an explicit keyring cache `reload_interval`, for tests that
/// check what happens at the periodic live-set reconciliation.
pub(crate) fn setup_hardening_env_with_reload(
    reload_interval: Duration,
) -> (
    PgCluster,
    PgCluster,
    PgAdminConnection,
    PgAdminConnection,
    Arc<PostgresKeyring>,
    PgStateContext,
    PgStateStores,
) {
    setup_hardening_env_inner(reload_interval, false)
}

fn setup_hardening_env_inner(
    reload_interval: Duration,
    durable: bool,
) -> (
    PgCluster,
    PgCluster,
    PgAdminConnection,
    PgAdminConnection,
    Arc<PostgresKeyring>,
    PgStateContext,
    PgStateStores,
) {
    let [content_cluster, keyring_cluster] = PgCluster::start_many_with([
        PgClusterOptions::new().with_durable(durable),
        PgClusterOptions::new().with_durable(durable),
    ])
    .expect("content and keyring clusters");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

    let ks = Arc::new(TestKeyService::new());
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
    );
    pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap core keyring keys");
    let keyring = Arc::new(Keyring::with_reload_interval(
        Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>,
        reload_interval,
    ));
    let naming_key = keyring
        .long_lived_key(umbel_store_postgres::NAMING_KEY)
        .expect("naming key");
    let schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
    migrate_state(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-hardening-test",
    )
    .expect("migrate_state");

    let ctx = PgStateContext::new(
        content_pool,
        keyring,
        "pg".to_owned(),
        schema,
        DEFAULT_ROTATE_HOURS,
    )
    .with_clock_mode(StateClockMode::Caller);
    ctx.key_admin()
        .initialize_epoch()
        .expect("initialize @state epoch 1");
    let stores = PgStateStores::new(ctx.clone(), suite_projection());
    (
        content_cluster,
        keyring_cluster,
        content_admin,
        keyring_admin,
        pg_kr,
        ctx,
        stores,
    )
}

fn sample_decision(id: &str, now_ms: i64) -> NewDecision {
    NewDecision {
        id: id.to_owned(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Agent,
                id: Some("corp/bot".to_owned()),
                on_behalf_of: Some("corp/ada".to_owned()),
            },
            client_id: Some("cli-1".to_owned()),
            issuer: Some("issuer".to_owned()),
            namespace: "corp".to_owned(),
            subject: "ada".to_owned(),
        },
        command: "doc-delete".to_owned(),
        input_digest: "sha256:hardening-test".to_owned(),
        properties: Map::new(),
        spaces: vec!["main".to_owned()],
        chain: vec![PersonChainEntry {
            kind: ActorKind::Service,
            id: "corp/gw".to_owned(),
        }],
        trace_id: Some("tr-hardening".to_owned()),
        created_ms: now_ms,
        expires_ms: now_ms + 600_000,
        binding: Some("bind-1".to_owned()),
    }
}

fn sample_login(id: &str, decision: &str, now_ms: i64) -> NewLogin {
    NewLogin {
        id: id.to_owned(),
        decision: decision.to_owned(),
        verifier: format!("pkce-verifier-{id}"),
        nonce: format!("oidc-nonce-{id}"),
        browser_hash: "browser-cookie-hash-1".to_owned(),
        created_ms: now_ms,
        expires_ms: now_ms + 600_000,
    }
}

#[test]
fn limit_stores_fail_closed_when_plaintext_at_ms_or_seal_or_expiry_is_tampered() {
    let (content, _kr, _admin, _kr_admin, _pg_kr, ctx, stores) = setup_hardening_env();
    let s = ctx.schema().as_str();
    let now = 1_750_000_000_000_i64;
    let peer_limits = umbel_store_postgres::PgLimitStore::new(ctx.clone());

    // 1. Seed a hit filling the cap (`1` in 60s window). As the RUNTIME role (inside D238's
    //    integrity boundary), backdate `limit_hits.at_ms` outside the window: BOTH the warm
    //    writing instance AND a cold peer MUST fail closed (`Corrupt`) on `hit()`.
    assert_eq!(
        stores
            .limits
            .hit("k-hit", 1, 60_000, now)
            .expect("first hit"),
        Admission::Allowed
    );
    let updated = content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_hits SET at_ms = {} RETURNING id; COMMIT;",
                now - 120_000
            ),
        )
        .expect("runtime backdate limit_hits.at_ms");
    assert!(
        !updated.trim().is_empty(),
        "runtime UPDATE must touch 1 row"
    );
    for (label, store) in [
        ("warm writer", stores.limits.as_ref()),
        ("cold peer", &peer_limits),
    ] {
        let err = store
            .hit("k-hit", 1, 60_000, now + 1_000)
            .expect_err("backdated limit_hits.at_ms must fail closed as Corrupt");
        assert!(
            matches!(err, StateError::Corrupt { .. }),
            "{label}: expected StateError::Corrupt on backdated limit_hits.at_ms, got {err:?}"
        );
    }

    // 2. Restore `at_ms`, tamper `limit_hits.expires_ms` to look expired as the runtime role ->
    //    an unrelated write's bounded `SKIP LOCKED` purge MUST fail closed (`Corrupt`) instead of
    //    silently deleting the live hit!
    let updated = content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_hits SET at_ms = {now}, expires_ms = {} RETURNING id; COMMIT;",
                now - 1
            ),
        )
        .expect("runtime tamper limit_hits.expires_ms");
    assert!(
        !updated.trim().is_empty(),
        "runtime UPDATE must touch 1 row"
    );
    let purge_hit_err = stores
        .limits
        .hit("k-other", 10, 60_000, now + 1_000)
        .expect_err("purge of tampered limit_hits.expires_ms must fail closed as Corrupt");
    assert!(
        matches!(purge_hit_err, StateError::Corrupt { .. }),
        "expected StateError::Corrupt on tampered limit_hits purge, got {purge_hit_err:?}"
    );
    // Restore `limit_hits.expires_ms` so subsequent sections test `limit_bytes` cleanly.
    content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_hits SET expires_ms = {}; COMMIT;",
                now + 60_000
            ),
        )
        .expect("restore limit_hits.expires_ms");

    // 3. Seed a live byte charge (`100` in 60s window). Backdating `limit_bytes.at_ms` OUTSIDE
    //    the window as the runtime role MUST fail closed (`Corrupt`) on BOTH warm writer and peer!
    stores
        .limits
        .bytes_add("k-bytes", 100, 60_000, now)
        .expect("first bytes");
    let updated = content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_bytes SET at_ms = {} RETURNING id; COMMIT;",
                now - 120_000
            ),
        )
        .expect("runtime backdate limit_bytes.at_ms");
    assert!(
        !updated.trim().is_empty(),
        "runtime UPDATE must touch 1 row"
    );
    for (label, store) in [
        ("warm writer", stores.limits.as_ref()),
        ("cold peer", &peer_limits),
    ] {
        let err = store
            .bytes_admit("k-bytes", 100, 60_000, now + 1_000)
            .expect_err("backdated limit_bytes.at_ms must fail closed as Corrupt");
        assert!(
            matches!(err, StateError::Corrupt { .. }),
            "{label}: expected StateError::Corrupt on backdated limit_bytes.at_ms, got {err:?}"
        );
    }

    // 4. Restore `at_ms` and corrupt `limit_bytes.sealed_mirror`: BOTH the warm writing instance
    //    (which cached the row immediately after `bytes_add`) AND a cold peer MUST detect the
    //    updated row via `write_xid` / `limit_delete_gen` and fail closed (`Corrupt`)!
    let updated = content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_bytes SET at_ms = {now}, \
                 sealed_mirror = set_byte(sealed_mirror, 0, (get_byte(sealed_mirror, 0) # 255)) \
                 RETURNING id; COMMIT;"
            ),
        )
        .expect("corrupt limit_bytes.sealed_mirror");
    assert!(
        !updated.trim().is_empty(),
        "runtime UPDATE must touch 1 row"
    );
    for (label, store) in [
        ("warm writer", stores.limits.as_ref()),
        ("cold peer", &peer_limits),
    ] {
        let err = store
            .bytes_admit("k-bytes", 100, 60_000, now + 1_000)
            .expect_err("corrupted limit_bytes.sealed_mirror must fail closed as Corrupt");
        assert!(
            matches!(err, StateError::Corrupt { .. }),
            "{label}: expected StateError::Corrupt on limit_bytes sealed_mirror tamper, got {err:?}"
        );
    }

    // 5. Tamper `limit_bytes.expires_ms` to look expired on a fresh row -> unrelated `bytes_add`
    //    purge MUST fail closed (`Corrupt`) instead of discarding the live charge.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("DELETE FROM {s}.limit_bytes"),
        )
        .expect("clear limit_bytes");
    stores
        .limits
        .bytes_add("k-live-bytes", 500, 60_000, now)
        .expect("seed live byte charge");
    let updated = content
        .run_sql_tcp(
            content.runtime(),
            &format!(
                "BEGIN; SET LOCAL umbel.mode = 'admin'; \
                 UPDATE {s}.limit_bytes SET expires_ms = {} RETURNING id; COMMIT;",
                now - 1
            ),
        )
        .expect("runtime tamper limit_bytes.expires_ms");
    assert!(
        !updated.trim().is_empty(),
        "runtime UPDATE must touch 1 row"
    );
    let purge_bytes_err = stores
        .limits
        .bytes_add("k-other-bytes", 10, 60_000, now + 1_000)
        .expect_err("purge of tampered limit_bytes.expires_ms must fail closed as Corrupt");
    assert!(
        matches!(purge_bytes_err, StateError::Corrupt { .. }),
        "expected StateError::Corrupt on tampered limit_bytes purge, got {purge_bytes_err:?}"
    );
}

#[test]
fn nonce_consume_fails_closed_on_tampered_sealed_payload_on_conflict_and_prev_key_paths() {
    let (content, _kr, _admin, kr_admin, pg_kr, ctx, stores) = setup_hardening_env();
    let s = ctx.schema().as_str();
    let now = 1_750_000_000_000_i64;

    // 1. Spend `nonce-cur`, corrupt its `sealed_payload`, then re-consume under the current key
    //    (hits `ON CONFLICT DO NOTHING` path): MUST fail closed with `Corrupt`.
    assert!(
        stores
            .nonces
            .consume("nonce-cur", now + 60_000, now)
            .expect("first spend")
    );
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!(
                "UPDATE {s}.nonces SET sealed_payload = set_byte(sealed_payload, 0, \
                 (get_byte(sealed_payload, 0) # 255));"
            ),
        )
        .expect("corrupt nonce sealed_payload");
    let conflict_err = stores
        .nonces
        .consume("nonce-cur", now + 60_000, now + 1_000)
        .expect_err("corrupted sealed_payload on conflict path must fail closed");
    assert!(
        matches!(conflict_err, StateError::Corrupt { .. }),
        "expected StateError::Corrupt on conflict path, got {conflict_err:?}"
    );

    // 2. Rotate `state_lookup` so `nonce-cur` now lives under `state_lookup_prev`, then re-consume
    //    (hits previous-key lookup path): MUST ALSO fail closed with `Corrupt`.
    pg_kr
        .rotate_state_lookup_key(&kr_admin)
        .expect("rotate state_lookup");
    ctx.keyring().force_refresh().expect("refresh keyring");
    let prev_err = stores
        .nonces
        .consume("nonce-cur", now + 60_000, now + 2_000)
        .expect_err("corrupted sealed_payload on state_lookup_prev path must fail closed");
    assert!(
        matches!(prev_err, StateError::Corrupt { .. }),
        "expected StateError::Corrupt on prev-key path, got {prev_err:?}"
    );
}

#[test]
fn person_start_login_serializes_same_login_id_across_decisions_and_lookup_rotation() {
    let (_content, _kr, _admin, kr_admin, pg_kr, ctx, stores) = setup_hardening_env();
    let now = 1_750_000_000_000_i64;

    stores
        .person
        .create(&sample_decision("dec-a", now), now)
        .expect("create dec-a");
    stores
        .person
        .create(&sample_decision("dec-b", now), now)
        .expect("create dec-b");

    // Start login `log-shared` on `dec-a`.
    assert_eq!(
        stores
            .person
            .start_login(&sample_login("log-shared", "dec-a", now), now)
            .expect("start_login on dec-a"),
        LoginStart::Started
    );

    // Concurrent `start_login` on `dec-a` and `dec-b` with a fresh shared login id `log-race`
    // racing a LIVE `state_lookup` rotation via a 3-party barrier must admit at most one row.
    let barrier = Arc::new(Barrier::new(3));
    let person_a = stores.person.clone();
    let person_b = stores.person.clone();
    let b1 = Arc::clone(&barrier);
    let b2 = Arc::clone(&barrier);
    let t1 = std::thread::spawn(move || {
        b1.wait();
        person_a.start_login(&sample_login("log-race", "dec-a", now + 2_000), now + 2_000)
    });
    let t2 = std::thread::spawn(move || {
        b2.wait();
        person_b.start_login(&sample_login("log-race", "dec-b", now + 2_000), now + 2_000)
    });
    barrier.wait();
    pg_kr
        .rotate_state_lookup_key(&kr_admin)
        .expect("rotate state_lookup during concurrent start_login");
    ctx.keyring().force_refresh().expect("refresh keyring");
    let r1 = t1.join().expect("thread 1");
    let r2 = t2.join().expect("thread 2");
    let started = [
        matches!(r1, Ok(LoginStart::Started)),
        matches!(r2, Ok(LoginStart::Started)),
    ]
    .into_iter()
    .filter(|&b| b)
    .count();
    assert_eq!(
        started, 1,
        "exactly one concurrent start_login must win across live rotation: r1={r1:?}, r2={r2:?}"
    );

    // Attempting to start `log-shared` against `dec-b` after rotation must also conflict.
    let err = stores
        .person
        .start_login(
            &sample_login("log-shared", "dec-b", now + 3_000),
            now + 3_000,
        )
        .expect_err("duplicate login id across different decision + rotation must conflict");
    assert!(
        matches!(err, StateError::Conflict { .. }),
        "expected StateError::Conflict, got {err:?}"
    );
}

#[test]
fn certify_keyring_fingerprint_distinguishes_copied_pg_keyrings() {
    let (content, _kr1, content_admin, _kr1_admin, _pg_kr1, ctx1, _stores) = setup_hardening_env();

    // Start a second PG keyring cluster with the EXACT SAME `naming` key bytes (simulating a
    // logical copy/dump+restore of the keyring onto another cluster): their certify fingerprints
    // MUST differ so the copy cannot clear the original keyring's `certify_scratch` rows.
    let kr2_cluster = PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
        .expect("second keyring cluster");
    let (kr2_pool, kr2_admin) = open_runtime_and_admin(&kr2_cluster);
    migrate_keyring(&kr2_admin, kr2_cluster.runtime().user()).expect("migrate second keyring");
    let ks2 = Arc::new(TestKeyService::new());
    let pg_kr2 = Arc::new(
        PostgresKeyring::open_verified(ctx1.pool(), kr2_pool, ks2).expect("open second keyring"),
    );
    pg_kr2
        .bootstrap_root_and_core_keys()
        .expect("bootstrap second keyring");
    let kr2 = Keyring::new(Arc::clone(&pg_kr2) as Arc<dyn KeyringBackend>);

    let naming_key = ctx1
        .keyring()
        .long_lived_key(umbel_store_postgres::NAMING_KEY)
        .expect("load naming key");
    let id1 = ctx1
        .keyring()
        .pg_naming_key_fingerprint()
        .expect("id1")
        .expect("pg identity 1");
    let id2 = kr2
        .pg_naming_key_fingerprint()
        .expect("id2")
        .expect("pg identity 2");
    assert_ne!(id1, id2);

    let fp1 =
        certify_keyring_fingerprint(KeyringKind::Postgres, &naming_key, Some(&id1)).expect("fp1");
    let fp2 =
        certify_keyring_fingerprint(KeyringKind::Postgres, &naming_key, Some(&id2)).expect("fp2");
    assert_ne!(
        fp1, fp2,
        "identical naming key on a different PG keyring cluster must yield a distinct fingerprint"
    );
    assert!(
        certify_keyring_fingerprint(KeyringKind::Postgres, &naming_key, None).is_err(),
        "Postgres fingerprint without PgKeyringIdentity must be refused"
    );

    // Verify `record_certify_scratch` upgrades an empty-identity legacy row (`('', '')`) in place
    // so persisted ownership survives mid-cleanup crashes, while refusing a mismatched keyring.
    ensure_certify_scratch_table(&content_admin, content.runtime().user())
        .expect("ensure certify_scratch");
    let legacy_schema =
        SchemaName::parse("us_ffffffffffffffffffffffffff").expect("parse legacy schema");
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!(
                "INSERT INTO umbel_meta.certify_scratch \
                   (schema_name, is_state, backend_id, keyring_fingerprint, created_at) \
                 VALUES ('{}', true, '', '', 1);",
                legacy_schema.as_str()
            ),
        )
        .expect("seed legacy row");
    record_certify_scratch(&content_admin, &legacy_schema, true, "old-alias", &fp1)
        .expect("persist discovered alias and fingerprint onto legacy row");
    let rows = list_certify_scratch(&content_admin).expect("list scratch");
    let persisted = rows
        .iter()
        .find(|r| r.schema_name == legacy_schema)
        .expect("legacy row still tracked");
    assert_eq!(persisted.backend_id, "old-alias");
    assert_eq!(persisted.keyring_fingerprint, fp1);
    assert!(
        record_certify_scratch(&content_admin, &legacy_schema, true, "old-alias", &fp2).is_err(),
        "mismatched keyring fingerprint must not overwrite persisted ownership"
    );
}

#[test]
fn stale_keyring_cache_sees_peer_writes_across_state_lookup_rotation() {
    let (content, keyring_cluster, _c_admin, kr_admin, pg_kr_a, ctx_a, stores_a) =
        setup_hardening_env();
    // Create a second independent `PgStateContext` with its OWN separate 30s `KeyringCache`
    // pointing at the same content and keyring clusters.
    let (content_pool_b, _) = open_runtime_and_admin(&content);
    let (keyring_pool_b, _) = open_runtime_and_admin(&keyring_cluster);
    let pg_kr_b = Arc::new(
        PostgresKeyring::open_verified(
            &content_pool_b,
            keyring_pool_b,
            pg_kr_a.key_service().clone(),
        )
        .expect("open peer keyring B"),
    );
    let keyring_b = Arc::new(Keyring::new(Arc::clone(&pg_kr_b) as Arc<dyn KeyringBackend>));
    let ctx_b = PgStateContext::new(
        content_pool_b,
        keyring_b,
        "pg".to_owned(),
        ctx_a.schema().clone(),
        DEFAULT_ROTATE_HOURS,
    )
    .with_clock_mode(StateClockMode::Caller);
    let stores_b = PgStateStores::new(ctx_b, suite_projection());
    let now = 1_750_000_000_000_i64;

    // Warm BOTH caches (including negative-caching `state_lookup_prev` as absent) BEFORE rotation.
    assert_eq!(
        stores_a.limits.hit("k-warm", 10, 60_000, now).unwrap(),
        Admission::Allowed
    );
    assert_eq!(
        stores_b.limits.hit("k-warm", 10, 60_000, now).unwrap(),
        Admission::Allowed
    );
    assert!(
        ctx_a
            .keyring()
            .has_cached_absent_long_lived("state_lookup_prev")
    );
    assert!(
        stores_b
            .limits
            .bytes_admit("b-warm", 1000, 60_000, now)
            .is_ok()
    );

    // Rotate `state_lookup` on cluster A (B's 30-second cache is NOT manually refreshed!).
    pg_kr_a
        .rotate_state_lookup_key(&kr_admin)
        .expect("rotate state_lookup");

    // 1. Hit cap = 1: Peer A writes under NEW `state_lookup`; stale Peer B MUST see it and refuse.
    assert_eq!(
        stores_a.limits.hit("k-rot", 1, 60_000, now).expect("A hit"),
        Admission::Allowed
    );
    assert!(
        matches!(
            stores_b
                .limits
                .hit("k-rot", 1, 60_000, now + 1)
                .expect("B hit"),
            Admission::Refused { .. }
        ),
        "stale Peer B must refresh state_lookup and refuse past cap=1"
    );

    // 2. Byte cap = 100: Peer A charges 100 bytes under NEW `state_lookup`; stale Peer B MUST refuse.
    stores_a
        .limits
        .bytes_add("b-rot", 100, 60_000, now)
        .expect("A bytes_add");
    assert!(
        matches!(
            stores_b
                .limits
                .bytes_admit("b-rot", 100, 60_000, now + 1)
                .expect("B bytes_admit"),
            Admission::Refused { .. }
        ),
        "stale Peer B must see Peer A's post-rotation byte charge"
    );

    // 3. Usage deduplication: Peer A appends event `u-rot-1` under NEW `state_lookup`; stale Peer B
    //    retries the same logical event ID -> MUST leave exactly ONE row in `usage_events`.
    let event = json!({
        "id": "u-rot-1",
        "at": "2026-12-01T12:00:00.000Z",
        "method": "tools/call",
        "command": "sources-sync",
        "space": "main",
        "task": "t-rot-1",
        "principal": "human:ada",
        "actor": "agent:corp/bot",
        "outcome": "ok",
    });
    stores_a
        .usage
        .append(std::slice::from_ref(&event), 0, now, now - 60_000)
        .expect("A usage append");
    stores_b
        .usage
        .append(std::slice::from_ref(&event), 0, now, now - 60_000)
        .expect("B usage retry");
    let s = ctx_a.schema().as_str();
    let count = content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("SELECT count(*) FROM {s}.usage_events"),
        )
        .expect("count usage_events");
    assert_eq!(
        count.trim(),
        "1",
        "stale peer retry across state_lookup rotation must deduplicate to 1 usage row"
    );
}

#[test]
fn bytes_admit_database_clock_coalescing_is_linearizable_with_peer_adds() {
    let (_content, _keyring, _content_admin, _keyring_admin, _pg_kr, caller_ctx, _stores) =
        setup_hardening_env();
    // Switch to production `StateClockMode::Database` so 2-phase coalescing is active.
    let db_ctx = caller_ctx.with_clock_mode(StateClockMode::Database);
    let limits_a = Arc::new(umbel_store_postgres::PgLimitStore::new(db_ctx.clone()));
    let limits_b = Arc::new(umbel_store_postgres::PgLimitStore::new(db_ctx));

    // Repeatedly interleave concurrent `bytes_admit` calls on `limits_a` with a peer `bytes_add`
    // on `limits_b` that fills the quota, verifying that every `bytes_admit` started AFTER
    // `bytes_add` returned `Ok(())` observes `Admission::Refused` (never a stale earlier snapshot).
    for round in 0..8 {
        let key = format!("k-db-lin-{round}");
        let stop = Arc::new(AtomicBool::new(false));
        let mut readers = Vec::new();
        for _ in 0..8 {
            let l = Arc::clone(&limits_a);
            let k = key.clone();
            let s = Arc::clone(&stop);
            readers.push(std::thread::spawn(move || {
                while !s.load(Ordering::Relaxed) {
                    let _ = l.bytes_admit(&k, 100, 60_000, 0).expect("bg admit");
                }
            }));
        }
        // Let background readers saturate the coalescer on `limits_a`.
        std::thread::sleep(Duration::from_millis(15));
        // Peer B commits 100 bytes (fills cap = 100).
        limits_b
            .bytes_add(&key, 100, 60_000, 0)
            .expect("peer bytes_add");
        // Every `bytes_admit` started AFTER `bytes_add` returned MUST observe `Refused`!
        for _ in 0..4 {
            let adm = limits_a
                .bytes_admit(&key, 100, 60_000, 0)
                .expect("post-add bytes_admit");
            assert!(
                matches!(adm, Admission::Refused { .. }),
                "round {round}: post-commit bytes_admit must never return stale Allowed: {adm:?}"
            );
        }
        stop.store(true, Ordering::Relaxed);
        for r in readers {
            r.join().expect("reader thread");
        }
    }
}

#[test]
fn concurrent_limit_store_sql_window_and_bytes_batching_are_exact() {
    let (_content, _keyring, _content_admin, _keyring_admin, _pg_kr, ctx, stores) =
        setup_hardening_env();
    let limits = Arc::new(stores.limits);
    let t0 = 1_796_083_200_000_i64;
    let threads = 16_usize;
    let barrier = Arc::new(Barrier::new(threads));

    // 1. Concurrent `hit_all`: exactly 10 of 16 callers admitted under SQL window computation.
    let mut handles = Vec::with_capacity(threads);
    for _ in 0..threads {
        let limits = Arc::clone(&limits);
        let barrier = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            barrier.wait();
            limits
                .hit_all(&[("k-concurrent", t0)], 10, 60_000)
                .into_iter()
                .next()
                .expect("one hit result")
                .expect("hit_all")
        }));
    }
    let mut admitted = 0_usize;
    let mut refused = 0_usize;
    for h in handles {
        match h.join().expect("hit worker") {
            Admission::Allowed => admitted += 1,
            Admission::Refused { .. } => refused += 1,
        }
    }
    assert_eq!(admitted, 10, "expected exactly 10 admitted");
    assert_eq!(refused, 6, "expected exactly 6 refused");

    // 2. Concurrent `bytes_add`: 16 threads adding 100 bytes each via `BytesAddQueue` batching
    //    must total exactly 1,600 bytes on both the local instance and a fresh peer instance.
    let barrier2 = Arc::new(Barrier::new(threads));
    let mut b_handles = Vec::with_capacity(threads);
    for _ in 0..threads {
        let limits = Arc::clone(&limits);
        let barrier = Arc::clone(&barrier2);
        b_handles.push(std::thread::spawn(move || {
            barrier.wait();
            limits
                .bytes_add("b-concurrent", 100, 60_000, t0)
                .expect("bytes_add");
        }));
    }
    for h in b_handles {
        h.join().expect("bytes_add worker");
    }

    let peer_stores = PgStateStores::new(ctx, suite_projection());
    for (label, store) in [("local", limits.as_ref()), ("peer", &peer_stores.limits)] {
        assert!(
            format!("{store:?}").contains("PgLimitStore"),
            "{label}: PgLimitStore must preserve fmt::Debug"
        );
        assert_eq!(
            store
                .bytes_admit("b-concurrent", 1_601, 60_000, t0 + 1)
                .expect("bytes_admit above sum"),
            Admission::Allowed,
            "{label}: 1,600 bytes must be allowed below 1,601-byte cap"
        );
        assert!(
            matches!(
                store
                    .bytes_admit("b-concurrent", 1_600, 60_000, t0 + 1)
                    .expect("bytes_admit at exact sum"),
                Admission::Refused { .. }
            ),
            "{label}: 1,600 bytes must be refused once sum reaches 1,600-byte cap"
        );
    }

    // 3. `u64::MAX` byte-charge / `u64::MAX` byte-limit SQLite parity: clamping both charge and
    //    limit to `i64::MAX` must refuse subsequent `bytes_admit(..., u64::MAX)`.
    limits
        .bytes_add("b-u64-max", u64::MAX, 60_000, t0)
        .expect("u64::MAX bytes_add");
    for (label, store) in [("local", limits.as_ref()), ("peer", &peer_stores.limits)] {
        assert!(
            matches!(
                store
                    .bytes_admit("b-u64-max", u64::MAX, 60_000, t0 + 1)
                    .expect("bytes_admit u64::MAX"),
                Admission::Refused { .. }
            ),
            "{label}: u64::MAX charge must refuse u64::MAX limit (SQLite parity)"
        );
        assert!(
            matches!(
                store
                    .bytes_admit("b-u64-max", i64::MAX as u64, 60_000, t0 + 1)
                    .expect("bytes_admit i64::MAX"),
                Admission::Refused { .. }
            ),
            "{label}: u64::MAX charge must refuse i64::MAX limit"
        );
    }
}

#[test]
fn bytes_admit_database_clock_holds_across_replacement_at_expiry_and_lookup_retirement() {
    let (_content, _keyring, _content_admin, kr_admin, pg_kr, caller_ctx, _stores) =
        setup_hardening_env();
    let db_ctx = caller_ctx.with_clock_mode(StateClockMode::Database);
    let limits_a = Arc::new(umbel_store_postgres::PgLimitStore::new(db_ctx.clone()));
    let limits_b = Arc::new(umbel_store_postgres::PgLimitStore::new(db_ctx.clone()));

    // 1. Replacement charge at expiry: seed a short-window charge filling cap=100, and keep
    //    refreshing with overlapping replacement charges while concurrent coalesced readers hammer
    //    `bytes_admit`, past the first charge's expiry. Because `bytes_admit` brackets the
    //    `REPEATABLE READ` snapshot with `[statement_timestamp(), clock_timestamp()]` in a single
    //    simple query and requires full `Admission` equality at both endpoints, no reader may ever
    //    see `Allowed` or a hybrid `retry_after_ms` while the quota stays continuously full.
    //
    //    The quota is only provably full while each replacement lands inside the previous charge's
    //    window. Each charge's database stamp lies inside its `bytes_add` call, so a charge started
    //    at `s` covers at least `[s, s + window)`, and the next one is in force by the time its call
    //    returns. A loaded runner can stall a replacement past the window, and then `Allowed` is the
    //    right answer (#4269). So each attempt measures its gaps and, when one is too long, runs
    //    again; it only judges reads whose call ended inside proven coverage.
    expiry_overlap_never_admits(&limits_a, &limits_b);

    // 2. Lookup-key retirement concurrency: seed a continuously live charge (60s window), rotate
    //    `state_lookup`, then concurrently reindex + retire `state_lookup_prev` while readers
    //    continuously call `bytes_admit`. Bracketing the REPEATABLE READ snapshot with
    //    `gen_before == gen_after` prevents an older snapshot from being queried with only the
    //    post-retirement lookup key.
    let key_retire = "k-db-retire-live";
    limits_b
        .bytes_add(key_retire, 100, 60_000, 0)
        .expect("seed live charge before rotation");
    pg_kr
        .rotate_state_lookup_key(&kr_admin)
        .expect("rotate state_lookup");

    let stop_ret = Arc::new(AtomicBool::new(false));
    let saw_allowed_ret = Arc::new(AtomicBool::new(false));
    let mut ret_readers = Vec::new();
    for _ in 0..6 {
        let l = Arc::clone(&limits_a);
        let s = Arc::clone(&stop_ret);
        let saw = Arc::clone(&saw_allowed_ret);
        ret_readers.push(std::thread::spawn(move || {
            while !s.load(Ordering::Relaxed) {
                match l.bytes_admit(key_retire, 100, 60_000, 0) {
                    Ok(Admission::Allowed) => saw.store(true, Ordering::Release),
                    Ok(Admission::Refused { .. }) => {}
                    Err(StateError::Unavailable {
                        retryable: true, ..
                    }) => {}
                    Err(err) => panic!("unexpected bytes_admit error during retirement: {err:?}"),
                }
            }
        }));
    }
    std::thread::sleep(Duration::from_millis(20));
    let retired = db_ctx
        .key_admin()
        .retire_prev_state_lookup_key_unchecked(&kr_admin, 0)
        .expect("retire state_lookup_prev");
    assert!(retired, "expected state_lookup_prev retirement to succeed");
    std::thread::sleep(Duration::from_millis(20));
    stop_ret.store(true, Ordering::Relaxed);
    for r in ret_readers {
        r.join().expect("retirement reader");
    }
    assert!(
        !saw_allowed_ret.load(Ordering::Acquire),
        "live byte charge must never vanish during concurrent state_lookup_prev retirement"
    );

    // 3. Database-clock `BytesAddQueue` 16-thread batching: concurrent writers coalesce into
    //    shared transactions without losing any bytes on either local or peer views.
    let q_barrier = Arc::new(Barrier::new(16));
    let mut q_handles = Vec::new();
    for _ in 0..16 {
        let l = Arc::clone(&limits_a);
        let b = Arc::clone(&q_barrier);
        q_handles.push(std::thread::spawn(move || {
            b.wait();
            l.bytes_add("k-db-queue-16", 25, 60_000, 0)
                .expect("db-clock bytes_add");
        }));
    }
    for h in q_handles {
        h.join().expect("db-clock bytes_add worker");
    }
    for (label, store) in [("local", limits_a.as_ref()), ("peer", limits_b.as_ref())] {
        assert_eq!(
            store
                .bytes_admit("k-db-queue-16", 401, 60_000, 0)
                .expect("admit 401"),
            Admission::Allowed,
            "{label}: 16*25=400 bytes must be allowed below 401"
        );
        assert!(
            matches!(
                store
                    .bytes_admit("k-db-queue-16", 400, 60_000, 0)
                    .expect("admit 400"),
                Admission::Refused { .. }
            ),
            "{label}: 16*25=400 bytes must be refused at exact 400 cap"
        );
    }
}

#[test]
fn limits_purge_snapshot_clock_overflow_sqlite_parity_and_epoch_loss_fail_closed() {
    let (_content, keyring_cluster, _content_admin, kr_admin, pg_kr, caller_ctx, stores) =
        setup_hardening_env();

    // 0. `import_hit`, `import_bytes`, and `replace_all_for_import` MUST select the current
    //    `state_lookup` key inside the write transaction after `share_state_head`: reserve on the
    //    empty `@state`, rotate `state_lookup`, import rows, retire `state_lookup_prev`, and
    //    confirm imported rows remain readable under the post-rotation lookup key.
    let move_id = "move-limits-lookup-rot";
    let (resumed, tok) = caller_ctx
        .key_admin()
        .reserve_for_state_move(move_id)
        .expect("reserve state move");
    assert!(!resumed);
    pg_kr
        .rotate_state_lookup_key(&kr_admin)
        .expect("rotate state_lookup before import");
    let pinned = caller_ctx
        .key_admin()
        .pin_authority_connection()
        .expect("pin authority");
    let move_stores = pinned.state_stores(move_id, &tok, suite_projection());
    move_stores
        .limits
        .replace_all_for_import(
            &[("k-imp-rep".to_owned(), 400, 60_400)],
            &[("b-imp-rep".to_owned(), 400, 50, 60_400)],
        )
        .expect("replace_all_for_import post-rotation");
    move_stores
        .limits
        .import_hit("k-imp-one", 400, 60_400)
        .expect("import_hit post-rotation");
    move_stores
        .limits
        .import_bytes("b-imp-one", 400, 50, 60_400)
        .expect("import_bytes post-rotation");
    // Inspect stored `key_lookup` digests BEFORE `retire_prev_state_lookup_key_unchecked` runs,
    // because retirement reindexes both limit tables and would mask a stale-key import.
    let post_rot_raw = caller_ctx
        .keyring()
        .long_lived_key(umbel_store_postgres::STATE_LOOKUP_KEY)
        .expect("post-rotation state_lookup key");
    let post_rot_lk = umbel_store_postgres::LookupKey::from_zeroizing(post_rot_raw);
    let expected_hit_lookups: std::collections::BTreeSet<Vec<u8>> = ["k-imp-rep", "k-imp-one"]
        .iter()
        .map(|k| {
            umbel_store_postgres::lookup_value(
                &post_rot_lk,
                umbel_store_postgres::LookupDomain::LimitKey,
                k.as_bytes(),
            )
        })
        .collect();
    let expected_byte_lookups: std::collections::BTreeSet<Vec<u8>> = ["b-imp-rep", "b-imp-one"]
        .iter()
        .map(|k| {
            umbel_store_postgres::lookup_value(
                &post_rot_lk,
                umbel_store_postgres::LookupDomain::LimitKey,
                k.as_bytes(),
            )
        })
        .collect();
    let (stored_hit_lookups, stored_byte_lookups) = {
        let pool_inner = caller_ctx.pool().inner().clone();
        let s_name = caller_ctx.schema().as_str().to_owned();
        caller_ctx
            .pool()
            .runtime()
            .block_on(async move {
                let mut client = pool_inner.get().await.expect("pool client");
                let tx = umbel_store_postgres::begin_read_tx(
                    &mut client,
                    &umbel_store_postgres::TxAccess::Admin,
                    true,
                )
                .await?;
                let h_rows = tx
                    .query(&format!("SELECT key_lookup FROM {s_name}.limit_hits"), &[])
                    .await
                    .expect("select hit lookups");
                let b_rows = tx
                    .query(&format!("SELECT key_lookup FROM {s_name}.limit_bytes"), &[])
                    .await
                    .expect("select byte lookups");
                tx.commit().await.expect("commit");
                let hs: std::collections::BTreeSet<Vec<u8>> =
                    h_rows.into_iter().map(|r| r.get(0)).collect();
                let bs: std::collections::BTreeSet<Vec<u8>> =
                    b_rows.into_iter().map(|r| r.get(0)).collect();
                Ok((hs, bs))
            })
            .expect("inspect imported lookups")
    };
    assert_eq!(
        stored_hit_lookups, expected_hit_lookups,
        "imported limit_hits rows must carry the post-rotation key_lookup before retirement"
    );
    assert_eq!(
        stored_byte_lookups, expected_byte_lookups,
        "imported limit_bytes rows must carry the post-rotation key_lookup before retirement"
    );
    assert!(
        caller_ctx
            .key_admin()
            .retire_prev_state_lookup_key_unchecked(&kr_admin, 0)
            .expect("retire prev lookup"),
        "expected prev lookup retirement"
    );
    assert!(
        matches!(
            stores.limits.hit("k-imp-rep", 1, 60_000, 405).unwrap(),
            Admission::Refused { .. }
        ),
        "replace_all_for_import hit must be keyed under post-rotation state_lookup"
    );
    assert!(
        matches!(
            stores.limits.hit("k-imp-one", 1, 60_000, 405).unwrap(),
            Admission::Refused { .. }
        ),
        "import_hit must be keyed under post-rotation state_lookup"
    );
    assert!(
        matches!(
            stores
                .limits
                .bytes_admit("b-imp-rep", 50, 60_000, 405)
                .unwrap(),
            Admission::Refused { .. }
        ),
        "replace_all_for_import bytes must be keyed under post-rotation state_lookup"
    );
    assert!(
        matches!(
            stores
                .limits
                .bytes_admit("b-imp-one", 50, 60_000, 405)
                .unwrap(),
            Admission::Refused { .. }
        ),
        "import_bytes must be keyed under post-rotation state_lookup"
    );
    caller_ctx
        .key_admin()
        .abort_state_move_reservation(move_id, None)
        .expect("abort test move");

    let sqlite_dir = tempfile::tempdir().expect("sqlite tempdir");
    let sqlite = umbel_store_embedded::state::SqliteLimits::open(
        &sqlite_dir.path().join("limits.sqlite3"),
        5_000,
    )
    .expect("open sqlite limits");

    // 1. Newly inserted already-expired samples MUST be purged during the write itself (matching
    //    SQLite): `bytes_add` with `window_ms = 0`, and positive-window `hit_all` where an earlier
    //    sample in the same batch has already expired by `newest`.
    stores
        .limits
        .bytes_add("k-zero-win", 1, 0, 100)
        .expect("pg zero-window bytes_add");
    sqlite
        .bytes_add("k-zero-win", 1, 0, 100)
        .expect("sqlite zero-window bytes_add");
    assert_eq!(
        stores
            .limits
            .bytes_admit("k-zero-win", 1, 10, 100)
            .expect("pg admit zero-window"),
        Admission::Allowed
    );
    assert_eq!(
        stores
            .limits
            .bytes_admit("k-zero-win", 1, 10, 100)
            .expect("pg admit"),
        sqlite
            .bytes_admit("k-zero-win", 1, 10, 100)
            .expect("sqlite admit")
    );
    let (_, byte_snap) = stores
        .limits
        .snapshot_rows()
        .expect("snapshot after zero-win");
    assert!(
        !byte_snap.iter().any(|(k, _, _, _)| k == "k-zero-win"),
        "zero-window byte sample must be purged during write: {byte_snap:?}"
    );

    let hit_res = stores
        .limits
        .hit_all(&[("k-pos-batch", 100), ("k-pos-batch", 250)], 5, 50);
    assert!(hit_res.iter().all(|r| matches!(r, Ok(Admission::Allowed))));
    let (hit_snap, _) = stores
        .limits
        .snapshot_rows()
        .expect("snapshot after hit_all");
    let batch_hits: Vec<i64> = hit_snap
        .iter()
        .filter(|(k, _, _)| k == "k-pos-batch")
        .map(|(_, at, _)| *at)
        .collect();
    assert_eq!(
        batch_hits,
        vec![250],
        "earlier hit expired by newest=250 must be purged during the same write"
    );

    // 2. Exact SQLite `Admission` parity (including `retry_after_ms`) for saturating `i64`
    //    overflow sums and zero limits on an empty store.
    for (at_ms, amount) in [(100_i64, i64::MAX as u64), (101, i64::MAX as u64)] {
        stores
            .limits
            .bytes_add("k-ovf-retry", amount, 10, at_ms)
            .expect("pg ovf bytes_add");
        sqlite
            .bytes_add("k-ovf-retry", amount, 10, at_ms)
            .expect("sqlite ovf bytes_add");
    }
    let pg_ovf = stores
        .limits
        .bytes_admit("k-ovf-retry", u64::MAX, 10, 102)
        .expect("pg ovf admit");
    let sq_ovf = sqlite
        .bytes_admit("k-ovf-retry", u64::MAX, 10, 102)
        .expect("sqlite ovf admit");
    assert_eq!(pg_ovf, sq_ovf, "overflow retry_after_ms must match SQLite");
    assert_eq!(pg_ovf, Admission::Refused { retry_after_ms: 8 });

    let pg_zero_hit = stores.limits.hit("k-zero-empty", 0, 5_000, 100).unwrap();
    let sq_zero_hit = sqlite.hit("k-zero-empty", 0, 5_000, 100).unwrap();
    assert_eq!(pg_zero_hit, sq_zero_hit);
    assert_eq!(
        pg_zero_hit,
        Admission::Refused {
            retry_after_ms: 5_000
        }
    );

    let pg_zero_bytes = stores
        .limits
        .bytes_admit("b-zero-empty", 0, 5_000, 100)
        .unwrap();
    let sq_zero_bytes = sqlite.bytes_admit("b-zero-empty", 0, 5_000, 100).unwrap();
    assert_eq!(pg_zero_bytes, sq_zero_bytes);
    assert_eq!(
        pg_zero_bytes,
        Admission::Refused {
            retry_after_ms: 5_000
        }
    );

    // 3. `[statement_timestamp(), clock_timestamp()]` snapshot clock bracket:
    //    (a) Seed a long-retained 1-byte sample, start `bytes_admit` (window=200ms, limit=2),
    //        pause between `BEGIN` and the snapshot-establishing `simple_query` until past the
    //        200ms window while a peer commits a second 1-byte sample. Both rows enter the
    //        snapshot, yet they were never active together, so the bracket returns `Allowed`.
    //    (b) Directly verify `begin_read_tx_with_tx_clock_ms` freezes the `REPEATABLE READ`
    //        snapshot BEFORE returning `clock_after_ms`: a peer write committed after it returns
    //        is invisible to that snapshot (`clock_before_ms <= T_snap <= clock_after_ms`).
    let db_ctx = caller_ctx.clone().with_clock_mode(StateClockMode::Database);
    let peer_db_limits = umbel_store_postgres::PgLimitStore::new(db_ctx.clone());
    let (after_begin_tx, after_begin_rx) = mpsc::sync_channel::<()>(1);
    let (resume_snap_tx, resume_snap_rx) = mpsc::sync_channel::<()>(1);
    let resume_rx = Arc::new(std::sync::Mutex::new(resume_snap_rx));
    let paused_once = Arc::new(AtomicBool::new(false));
    let hooked_db_limits = umbel_store_postgres::PgLimitStore::new(db_ctx.clone())
        .with_read_tx_after_begin_hook(Arc::new(move || {
            if !paused_once.swap(true, Ordering::SeqCst) {
                let _ = after_begin_tx.send(());
                let _ = resume_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
            }
        }));
    let t_seed = std::time::Instant::now();
    peer_db_limits
        .bytes_add("k-snap-delay", 1, 60_000, 0)
        .expect("seed first long-retention byte sample");
    let admit_thread =
        std::thread::spawn(move || hooked_db_limits.bytes_admit("k-snap-delay", 2, 200, 0));
    after_begin_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("read tx did not hit after-begin hook");
    // Wait past the 200ms admission window for sample 1, then commit sample 2 BEFORE releasing
    // the snapshot-establishing `simple_query`.
    let wait_until = t_seed + Duration::from_millis(240);
    if let Some(rem) = wait_until.checked_duration_since(std::time::Instant::now()) {
        std::thread::sleep(rem);
    }
    peer_db_limits
        .bytes_add("k-snap-delay", 1, 60_000, 0)
        .expect("seed second byte sample after first window elapsed");
    let _ = resume_snap_tx.send(());
    let delayed_adm = admit_thread
        .join()
        .expect("admit thread")
        .expect("delayed bytes_admit");
    assert_eq!(
        delayed_adm,
        Admission::Allowed,
        "bracketed snapshot clock must align admission cutoff with the snapshot rather than BEGIN"
    );
    // (b) Confirm `begin_read_tx_with_tx_clock_ms` itself freezes `REPEATABLE READ` before
    // returning `clock_after_ms`: commit a peer write for a fresh key BEFORE running any query on
    // `tx` and assert `tx` sees 0 rows for that key while a fresh reader sees it.
    let freeze_lk = umbel_store_postgres::LookupKey::from_zeroizing(
        db_ctx
            .keyring()
            .long_lived_key(umbel_store_postgres::STATE_LOOKUP_KEY)
            .expect("state_lookup key"),
    );
    let freeze_lookup = umbel_store_postgres::lookup_value(
        &freeze_lk,
        umbel_store_postgres::LookupDomain::LimitKey,
        b"k-snap-freeze-peer",
    );
    let seen_in_frozen_tx: i64 = {
        let pool_inner = db_ctx.pool().inner().clone();
        let s_name = db_ctx.schema().as_str().to_owned();
        let peer_ref = peer_db_limits.clone();
        db_ctx
            .pool()
            .runtime()
            .block_on(async move {
                let mut client = pool_inner.get().await.expect("pool client");
                let (tx, clock_before, clock_after) =
                    umbel_store_postgres::begin_read_tx_with_tx_clock_ms(
                        &mut client,
                        &umbel_store_postgres::TxAccess::Admin,
                        true,
                    )
                    .await?;
                assert!(clock_before <= clock_after);
                std::thread::spawn(move || {
                    peer_ref
                        .bytes_add("k-snap-freeze-peer", 1, 60_000, 0)
                        .expect("peer write after snapshot");
                })
                .join()
                .expect("peer join");
                let count: i64 = tx
                    .query_one(
                        &format!("SELECT count(*) FROM {s_name}.limit_bytes WHERE key_lookup = $1"),
                        &[&freeze_lookup],
                    )
                    .await
                    .expect("count in frozen tx")
                    .get(0);
                tx.commit().await.expect("commit");
                Ok(count)
            })
            .expect("verify snapshot freeze")
    };
    assert_eq!(
        seen_in_frozen_tx, 0,
        "simple_query setup must freeze the REPEATABLE READ snapshot before returning clock_after_ms"
    );
    assert!(
        matches!(
            peer_db_limits
                .bytes_admit("k-snap-freeze-peer", 1, 60_000, 0)
                .unwrap(),
            Admission::Refused { .. }
        ),
        "peer write committed after snapshot freeze must be visible to fresh reads"
    );

    // 4. Database-clock `bytes_add` coalescing overflow preservation: concurrent charges of
    //    `i64::MAX` and `1` must preserve BOTH rows in `snapshot_rows()`.
    let barrier = Arc::new(Barrier::new(2));
    let db_arc = Arc::new(peer_db_limits);
    let l1 = Arc::clone(&db_arc);
    let b1 = Arc::clone(&barrier);
    let h1 = std::thread::spawn(move || {
        b1.wait();
        l1.bytes_add("k-db-ovf", i64::MAX as u64, 60_000, 0)
            .expect("i64::MAX add");
    });
    let l2 = Arc::clone(&db_arc);
    let b2 = Arc::clone(&barrier);
    let h2 = std::thread::spawn(move || {
        b2.wait();
        l2.bytes_add("k-db-ovf", 1, 60_000, 0).expect("1-byte add");
    });
    h1.join().expect("h1");
    h2.join().expect("h2");
    let (_, db_snap) = db_arc.snapshot_rows().expect("snapshot after db ovf");
    let ovf_sum: u128 = db_snap
        .iter()
        .filter(|(k, _, _, _)| k == "k-db-ovf")
        .map(|(_, _, amt, _)| u128::try_from(*amt).expect("non-negative amount"))
        .sum();
    assert_eq!(
        ovf_sum,
        u128::try_from(i64::MAX).unwrap() + 1,
        "Database-clock coalescing must preserve both i64::MAX and 1 bytes: {db_snap:?}"
    );

    // 4b. Warm `write_xid`/snapshot fast-path proof: warm `hit` and warm `bytes_admit` MUST hit
    //     the O(log n + delta) fast path with ZERO reconciliation fallbacks and ZERO AEAD opens,
    //     and a peer delta row MUST hit the fast path with ZERO reconciliation fallbacks and
    //     exactly 1 delta AEAD open.
    let warm_store = umbel_store_postgres::PgLimitStore::new(caller_ctx.clone());
    let peer_delta = umbel_store_postgres::PgLimitStore::new(caller_ctx.clone());
    for i in 0..3_i64 {
        assert_eq!(
            warm_store.hit("k-warm-fast", 10, 60_000, 200 + i).unwrap(),
            Admission::Allowed
        );
        warm_store
            .bytes_add("b-warm-fast", 10, 60_000, 200 + i)
            .unwrap();
    }
    // Warm reads after local writes must hit the ordered-digest fast path with 0 reconciliations
    // and 0 AEAD opens.
    let (v_before, fast_before, rec_before) = warm_store.window_cache_stats();
    assert_eq!(
        warm_store.hit("k-warm-fast", 10, 60_000, 205).unwrap(),
        Admission::Allowed
    );
    assert_eq!(
        warm_store
            .bytes_admit("b-warm-fast", 100, 60_000, 205)
            .unwrap(),
        Admission::Allowed
    );
    assert_eq!(
        warm_store.window_cache_stats(),
        (v_before, fast_before + 2, rec_before),
        "warm hit and warm bytes_admit must take the ordered-digest fast path with 0 reconciliations and 0 AEAD opens"
    );
    // Peer appends 1 new byte row: warm_store must take the fast path (0 reconciliations) and
    // verify ONLY the 1 delta row (not all 4).
    peer_delta
        .bytes_add("b-warm-fast", 15, 60_000, 206)
        .unwrap();
    assert_eq!(
        warm_store
            .bytes_admit("b-warm-fast", 45, 60_000, 207)
            .unwrap(),
        Admission::Refused {
            retry_after_ms: 59_993
        }
    );
    assert_eq!(
        warm_store.window_cache_stats(),
        (v_before + 1, fast_before + 3, rec_before),
        "peer delta row must hit the digest fast path with 0 reconciliations and 1 delta AEAD open"
    );
    // Subsequent warm read with the peer row now cached must again do 0 reconciliations and 0 opens.
    assert_eq!(
        warm_store
            .bytes_admit("b-warm-fast", 100, 60_000, 208)
            .unwrap(),
        Admission::Allowed
    );
    assert_eq!(
        warm_store.window_cache_stats(),
        (v_before + 1, fast_before + 4, rec_before)
    );

    // 4c. Caller-clock `bytes_add` per-call purge cutoff & 64-row budget parity with SQLite:
    //     seed 128 rows expiring at t=50, then issue Caller-clock writes at t=10 and t=100; the
    //     t=10 call must purge 0 rows and the t=100 call must purge at most 64 rows (never 128).
    let fresh_caller_dir = tempfile::tempdir().expect("caller parity sqlite dir");
    let sqlite_p = umbel_store_embedded::state::SqliteLimits::open(
        &fresh_caller_dir.path().join("parity.sqlite3"),
        5_000,
    )
    .expect("open parity sqlite");
    for _ in 0..128 {
        stores.limits.bytes_add("k-purge-cap", 1, 50, 0).unwrap();
        sqlite_p.bytes_add("k-purge-cap", 1, 50, 0).unwrap();
    }
    let pg_c = Arc::new(umbel_store_postgres::PgLimitStore::new(caller_ctx.clone()));
    let p_bar = Arc::new(Barrier::new(2));
    let p1 = Arc::clone(&pg_c);
    let b1 = Arc::clone(&p_bar);
    let t_early = std::thread::spawn(move || {
        b1.wait();
        p1.bytes_add("k-purge-early", 1, 50, 10).unwrap();
    });
    let p2 = Arc::clone(&pg_c);
    let b2 = Arc::clone(&p_bar);
    let t_late = std::thread::spawn(move || {
        b2.wait();
        p2.bytes_add("k-purge-late", 1, 50, 100).unwrap();
    });
    t_early.join().unwrap();
    t_late.join().unwrap();
    sqlite_p.bytes_add("k-purge-early", 1, 50, 10).unwrap();
    sqlite_p.bytes_add("k-purge-late", 1, 50, 100).unwrap();
    let (_, pg_after_cap) = stores.limits.snapshot_rows().unwrap();
    let pg_remaining_cap = pg_after_cap
        .iter()
        .filter(|(k, _, _, _)| k == "k-purge-cap")
        .count();
    assert_eq!(
        pg_remaining_cap, 64,
        "Caller-clock bytes_add at t=100 must purge at most 64 expired rows (not 128)"
    );
    // Directly compare surviving byte count against SQLite using wide-window admission at cap 64 vs 65.
    assert_eq!(
        stores
            .limits
            .bytes_admit("k-purge-cap", 64, 200, 100)
            .unwrap(),
        sqlite_p.bytes_admit("k-purge-cap", 64, 200, 100).unwrap(),
        "PostgreSQL and SQLite must both refuse at cap 64 (exact 64-survivor parity)"
    );
    assert_eq!(
        stores
            .limits
            .bytes_admit("k-purge-cap", 65, 200, 100)
            .unwrap(),
        sqlite_p.bytes_admit("k-purge-cap", 65, 200, 100).unwrap(),
        "PostgreSQL and SQLite must both allow at cap 65 (exact 64-survivor parity)"
    );
    assert_eq!(
        sqlite_p.bytes_admit("k-purge-cap", 65, 200, 100).unwrap(),
        Admission::Allowed
    );

    // 5. Warm window caches MUST fail closed when the epoch key needed to verify cached rows is
    //    lost in the keyring (matching a cold peer instead of serving warm cached plaintext).
    //    Begin epoch 2 before deleting epoch 1 so `decide()`'s current-epoch lookup succeeds and
    //    the test specifically proves `hits_cache` and `bytes_cache` invalidate on epoch 1 loss.
    assert_eq!(
        stores.limits.hit("k-epoch-loss", 10, 60_000, 500).unwrap(),
        Admission::Allowed
    );
    stores
        .limits
        .bytes_add("b-epoch-loss", 10, 60_000, 500)
        .unwrap();
    assert_eq!(
        stores
            .limits
            .bytes_admit("b-epoch-loss", 100, 60_000, 501)
            .unwrap(),
        Admission::Allowed
    );
    // Warm both caches once more on epoch 1, then advance `@state` to epoch 2 so epoch 2 stays live.
    assert_eq!(
        stores.limits.hit("k-epoch-loss", 10, 60_000, 501).unwrap(),
        Admission::Allowed
    );
    let new_epoch = caller_ctx
        .key_admin()
        .begin_epoch_now()
        .expect("begin epoch 2");
    assert!(new_epoch >= 2);

    // Simulate out-of-band destruction of epoch 1 on a peer (deletes epoch 1 + bumps generation).
    keyring_cluster
        .run_sql_socket(
            keyring_cluster.superuser(),
            keyring_cluster.database(),
            "DELETE FROM umbel_keyring.epoch_keys WHERE epoch = 1; \
             UPDATE umbel_keyring.state SET generation = generation + 1 WHERE id = 1;",
        )
        .expect("delete epoch 1 key and bump keyring generation");

    let cold_peer = PgStateStores::new(caller_ctx, suite_projection());
    let warm_hit_err = stores
        .limits
        .hit("k-epoch-loss", 10, 60_000, 502)
        .expect_err("warm hits_cache must fail closed when epoch key is lost");
    let cold_hit_err = cold_peer
        .limits
        .hit("k-epoch-loss", 10, 60_000, 502)
        .expect_err("cold peer hit must fail closed");
    assert_eq!(
        std::mem::discriminant(&warm_hit_err),
        std::mem::discriminant(&cold_hit_err),
        "warm ({warm_hit_err:?}) and cold ({cold_hit_err:?}) hit errors must match"
    );

    let warm_bytes_err = stores
        .limits
        .bytes_admit("b-epoch-loss", 100, 60_000, 502)
        .expect_err("warm bytes_cache must fail closed when epoch key is lost");
    let cold_bytes_err = cold_peer
        .limits
        .bytes_admit("b-epoch-loss", 100, 60_000, 502)
        .expect_err("cold peer bytes_admit must fail closed");
    assert_eq!(
        std::mem::discriminant(&warm_bytes_err),
        std::mem::discriminant(&cold_bytes_err),
        "warm ({warm_bytes_err:?}) and cold ({cold_bytes_err:?}) bytes_admit errors must match"
    );
}
