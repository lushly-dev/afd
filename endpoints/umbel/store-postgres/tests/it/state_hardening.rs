//! Focused regression tests for `@state` tamper-evidence and rotation-safety invariants
//! (PR 1 review blockers 4, 5, and 6):
//! - Blocker 4: `PgLimitStore::{hit_batch, bytes_check}` fail closed (`Corrupt`) if plaintext
//!   `at_ms` on a retained row is rewritten earlier than the active window (`at_ms <= since`).
//! - Blocker 5: `PgNonceStore::consume` fails closed (`Corrupt`) if `sealed_payload` on an
//!   existing spent row is tampered, on BOTH the `ON CONFLICT` path and the `state_lookup_prev`
//!   rotation-fallback path.
//! - Blocker 6: `PgPersonStore::start_login` across different decisions with the same login id
//!   (and `start_list_login` across `state_lookup` rotation) serializes on `log:<id>` and refuses
//!   duplicate login rows.

use std::sync::{Arc, Barrier};

use serde_json::Map;
use umbel_store::ActorKind;
use umbel_store::conformance::suite_projection;
use umbel_store::state::{
    Admission, LimitStore, LoginStart, NewDecision, NewLogin, NonceStore, PersonActorRef,
    PersonChainEntry, PersonDecisionFor, PersonStore, StateError,
};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, KeyringKind, PgAdminConnection, PgStateContext,
    PgStateStores, PostgresKeyring, STATE_SPACE_NAME, SchemaName, StateClockMode, TestKeyService,
    certify_keyring_fingerprint, ensure_certify_scratch_table, list_certify_scratch,
    migrate_keyring, migrate_meta, migrate_state, record_certify_scratch,
};
use umbel_testkit_pg::PgCluster;

use crate::support::open_runtime_and_admin;

fn setup_hardening_env() -> (
    PgCluster,
    PgCluster,
    PgAdminConnection,
    PgAdminConnection,
    Arc<PostgresKeyring>,
    PgStateContext,
    PgStateStores,
) {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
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
    let keyring = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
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
fn limit_stores_fail_closed_when_plaintext_at_ms_is_backdated_outside_window() {
    let (content, _kr, _admin, _kr_admin, _pg_kr, ctx, stores) = setup_hardening_env();
    let s = ctx.schema().as_str();
    let now = 1_750_000_000_000_i64;

    // 1. Seed a hit that fills the cap (`1` in 60s window).
    assert_eq!(
        stores
            .limits
            .hit("k-hit", 1, 60_000, now)
            .expect("first hit"),
        Admission::Allowed
    );
    // Backdate plaintext `at_ms` before `since = now - 60_000`: must fail closed (`Corrupt`)
    // instead of being filtered out by SQL and admitting a second hit.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("UPDATE {s}.limit_hits SET at_ms = {}", now - 120_000),
        )
        .expect("backdate limit_hits.at_ms");
    let hit_err = stores
        .limits
        .hit("k-hit", 1, 60_000, now + 1_000)
        .expect_err("backdated limit_hits row must fail closed as Corrupt");
    assert!(
        matches!(hit_err, StateError::Corrupt { .. }),
        "expected StateError::Corrupt on limit_hits backdate, got {hit_err:?}"
    );

    // 2. Seed a byte-quota row that fills the cap (`100` in 60s window).
    stores
        .limits
        .bytes_add("k-bytes", 100, 60_000, now)
        .expect("first bytes");
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            &format!("UPDATE {s}.limit_bytes SET at_ms = {}", now - 120_000),
        )
        .expect("backdate limit_bytes.at_ms");
    let bytes_err = stores
        .limits
        .bytes_admit("k-bytes", 100, 60_000, now + 1_000)
        .expect_err("backdated limit_bytes row must fail closed as Corrupt");
    assert!(
        matches!(bytes_err, StateError::Corrupt { .. }),
        "expected StateError::Corrupt on limit_bytes backdate, got {bytes_err:?}"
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
    let kr2_cluster = PgCluster::start().expect("second keyring cluster");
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
