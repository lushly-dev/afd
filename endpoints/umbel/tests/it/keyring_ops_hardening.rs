//! Hardening regression tests for `store-rekey` and live HTTP bearer token pinning:
//! - Scoped PG destruction recovery and stale `@state` authority refusal,
//! - `@state` partial batch commit accounting on post-commit keyring retire failure,
//! - Backend certification enforcement (`Space` vs `Full`, tampered MAC),
//! - CLI FIFO / symlinked `state/keys` refusal and pinned `Bearer` directory handle.

use std::collections::HashSet;
use std::fs;
use std::sync::Arc;

use serde_json::json;
#[cfg(unix)]
use umbel::HostBuilder;
use umbel_store::StoreError;
use umbel_store::conformance::CertificationScope;
use umbel_store::state::{CursorActor, CursorRecord, CursorStore};
use umbel_store_postgres::keyring::PeriodAllocation;
use umbel_store_postgres::seal::EpochKey;
use umbel_store_postgres::{
    ATTEST_KEY, EpochAllocError, EpochAllocOutcome, EpochEntryMeta, FilesKeyring, Keyring,
    KeyringBackend, NAMING_KEY, PgCursorStore, PgKeyringIdentity, PgPool, PgStateContext,
    PgStateKeyAdmin, Pkcs11Config, Pkcs11KeyService, PostgresKeyring, RootKeyInfo,
    STATE_SPACE_NAME, SchemaName, StateAuthorityProof,
};
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use crate::backends_pg::{
    PgTomlOptions, render_pg_toml, run_umbel_json, run_with_isolated_softhsm, runtime_pool,
    write_workspace,
};
use crate::keyring_ops::{cli_at, seed_certification};

/// Regression test for Blockers 4 & 5:
/// - Scoped PG `resume_pending_destructions_detailed(Some((backend, schema)))` does NOT destroy
///   pending period keys on other backends or pending root destructions,
/// - Stale/mismatched `@state` authority (`state_binding.fence_nonce` mismatch) blocks BOTH
///   `list_retired_before` and `rekey_on_demand` BEFORE any pending keyring destruction runs,
/// - `@state` batch commit followed by a keyring `mark_epoch_retired` failure preserves
///   `partial.batches_run >= 1` and `partial.rotated_rows >= 1` (so `store-rekey` sets
///   `retryable = false`).
#[test]
fn store_rekey_blocks_stale_state_authority_scopes_pg_recovery_and_tracks_partial_state_commit() {
    struct FailRetireKeyring(Arc<PostgresKeyring>);

    impl KeyringBackend for FailRetireKeyring {
        fn kind(&self) -> umbel_store_postgres::KeyringKind {
            self.0.kind()
        }
        fn generation(&self) -> Result<u64, StoreError> {
            self.0.generation()
        }
        fn key_service_delay_days(&self) -> Option<u64> {
            self.0.key_service_delay_days()
        }
        fn ensure_epoch_key_in_allocation(
            &self,
            backend_id: &str,
            schema_name: &str,
            epoch: u64,
            allocation: PeriodAllocation,
        ) -> Result<(EpochKey, u64), StoreError> {
            self.0
                .ensure_epoch_key_in_allocation(backend_id, schema_name, epoch, allocation)
        }
        fn ensure_epoch_key_in_allocation_detailed(
            &self,
            backend_id: &str,
            schema_name: &str,
            epoch: u64,
            allocation: PeriodAllocation,
        ) -> Result<EpochAllocOutcome, EpochAllocError> {
            self.0.ensure_epoch_key_in_allocation_detailed(
                backend_id,
                schema_name,
                epoch,
                allocation,
            )
        }
        fn ensure_epoch_key_in_allocation_bound_detailed(
            &self,
            backend_id: &str,
            schema_name: &str,
            epoch: u64,
            allocation: PeriodAllocation,
            authority: &StateAuthorityProof,
        ) -> Result<EpochAllocOutcome, EpochAllocError> {
            self.0.ensure_epoch_key_in_allocation_bound_detailed(
                backend_id,
                schema_name,
                epoch,
                allocation,
                authority,
            )
        }
        fn ensure_epoch_key(
            &self,
            backend_id: &str,
            schema_name: &str,
            epoch: u64,
            period_id: u64,
        ) -> Result<EpochKey, StoreError> {
            self.0
                .ensure_epoch_key(backend_id, schema_name, epoch, period_id)
        }
        fn load_epoch_key(
            &self,
            backend_id: &str,
            schema_name: &str,
            epoch: u64,
        ) -> Result<EpochKey, StoreError> {
            self.0.load_epoch_key(backend_id, schema_name, epoch)
        }
        fn mark_epoch_current(
            &self,
            backend_id: &str,
            schema_name: &str,
            epoch: u64,
        ) -> Result<(), StoreError> {
            self.0.mark_epoch_current(backend_id, schema_name, epoch)
        }
        fn mark_epoch_current_bound(
            &self,
            backend_id: &str,
            schema_name: &str,
            epoch: u64,
            authority: &StateAuthorityProof,
        ) -> Result<(), StoreError> {
            self.0
                .mark_epoch_current_bound(backend_id, schema_name, epoch, authority)
        }
        fn mark_epoch_retired(
            &self,
            _backend_id: &str,
            _schema_name: &str,
            _epoch: u64,
        ) -> Result<(), StoreError> {
            Err(StoreError::Unavailable { retryable: true })
        }
        fn mark_epoch_retired_bound(
            &self,
            _backend_id: &str,
            _schema_name: &str,
            _epoch: u64,
            _authority: &StateAuthorityProof,
        ) -> Result<(), StoreError> {
            Err(StoreError::Unavailable { retryable: true })
        }
        fn destroy_epoch_key(
            &self,
            backend_id: &str,
            schema_name: &str,
            epoch: u64,
        ) -> Result<u64, StoreError> {
            self.0.destroy_epoch_key(backend_id, schema_name, epoch)
        }
        fn resume_pending_destructions(&self) -> Result<usize, StoreError> {
            self.0.resume_pending_destructions()
        }
        fn resume_pending_destructions_bound_detailed(
            &self,
            scope: Option<(&str, &str)>,
            authority: &StateAuthorityProof,
        ) -> Result<
            Vec<(String, String, u64)>,
            umbel_store_postgres::keyring::ResumeDestructionsError,
        > {
            self.0
                .resume_pending_destructions_bound_detailed(scope, authority)
        }
        fn list_epochs(
            &self,
            backend_id: &str,
            schema_name: &str,
        ) -> Result<Vec<EpochEntryMeta>, StoreError> {
            self.0.list_epochs(backend_id, schema_name)
        }
        fn list_all_live_epoch_keys(&self) -> Result<HashSet<(String, String, u64)>, StoreError> {
            self.0.list_all_live_epoch_keys()
        }
        fn max_period_id(&self, backend_id: &str) -> Result<u64, StoreError> {
            self.0.max_period_id(backend_id)
        }
        fn get_or_create_long_lived(&self, name: &str) -> Result<Zeroizing<[u8; 32]>, StoreError> {
            self.0.get_or_create_long_lived(name)
        }
        fn load_long_lived(&self, name: &str) -> Result<Option<Zeroizing<[u8; 32]>>, StoreError> {
            self.0.load_long_lived(name)
        }
        fn import_long_lived(&self, name: &str, key: &[u8; 32]) -> Result<(), StoreError> {
            self.0.import_long_lived(name, key)
        }
        fn import_extended_long_lived(
            &self,
            name: &str,
            bytes: &[u8],
            required_move: Option<(
                &str,
                &str,
                Option<&umbel_store_postgres::StateAuthorityProof>,
            )>,
        ) -> Result<(), StoreError> {
            self.0
                .import_extended_long_lived(name, bytes, required_move)
        }
        fn get_or_create_extended_long_lived(
            &self,
            name: &str,
        ) -> Result<Zeroizing<Vec<u8>>, StoreError> {
            self.0.get_or_create_extended_long_lived(name)
        }
        fn load_extended_long_lived(
            &self,
            name: &str,
        ) -> Result<Option<Zeroizing<Vec<u8>>>, StoreError> {
            self.0.load_extended_long_lived(name)
        }
        fn root_key_info(&self) -> Result<RootKeyInfo, StoreError> {
            self.0.root_key_info()
        }
        fn record_backup_verified(&self, verified_at_ms: i64) -> Result<(), StoreError> {
            self.0.record_backup_verified(verified_at_ms)
        }
        fn copy_epoch_keys(
            &self,
            backend_id: &str,
            from_schema: &str,
            to_schema: &str,
            epochs: &[u64],
        ) -> Result<(), StoreError> {
            self.0
                .copy_epoch_keys(backend_id, from_schema, to_schema, epochs)
        }
        fn pg_naming_key_fingerprint(&self) -> Result<Option<PgKeyringIdentity>, StoreError> {
            self.0.pg_naming_key_fingerprint()
        }
        fn pg_pool(&self) -> Option<&PgPool> {
            self.0.pg_pool()
        }
        fn claim_state_binding(
            &self,
            primary: &umbel_store_postgres::StatePrimaryIdentity,
            initial_nonce: &str,
        ) -> Result<(), StoreError> {
            self.0.claim_state_binding(primary, initial_nonce)
        }
        fn advance_state_authority_fence(
            &self,
            primary: &umbel_store_postgres::StatePrimaryIdentity,
            cur_seq: u64,
            cur_nonce: &str,
            pending_nonce: &str,
        ) -> Result<StateAuthorityProof, StoreError> {
            self.0
                .advance_state_authority_fence(primary, cur_seq, cur_nonce, pending_nonce)
        }
        fn verify_state_authority_fence(
            &self,
            primary: &umbel_store_postgres::StatePrimaryIdentity,
            cur_seq: u64,
            cur_nonce: &str,
            pending_nonce: Option<&str>,
        ) -> Result<StateAuthorityProof, StoreError> {
            self.0
                .verify_state_authority_fence(primary, cur_seq, cur_nonce, pending_nonce)
        }
    }

    run_with_isolated_softhsm(
        "keyring_ops_hardening::store_rekey_blocks_stale_state_authority_scopes_pg_recovery_and_tracks_partial_state_commit",
        |hsm| {
            let content = PgCluster::start().expect("start content cluster");
            let kr_cluster = PgCluster::start().expect("start keyring cluster");
            let toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&kr_cluster, &hsm)),
                deletion_delay_days: 0,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: Some("pg"),
                extra_toml: "",
            });
            let ws = write_workspace(&toml);
            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: code={} message={}",
                init_json["error"]["code"],
                init_json["error"]["message"]
            );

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
            let kr = Arc::new(Keyring::new(Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>));
            let naming_key = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
            let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);
            let state_ctx = PgStateContext::new(
                content_pool.clone(),
                Arc::clone(&kr),
                "pg".to_owned(),
                state_schema.clone(),
                24,
            );
            let cursor_store = PgCursorStore::new(state_ctx.clone());
            cursor_store
                .write(
                    "main",
                    &"b".repeat(64),
                    &CursorRecord {
                        version: umbel::CURSOR_FILE_VERSION,
                        actor: CursorActor {
                            kind: "service".to_owned(),
                            id: "b4-b5".to_owned(),
                        },
                        consumer: "b4-b5".to_owned(),
                        cursor: "v2:main:1".to_owned(),
                        updated_at: "2026-12-03T00:00:00Z".to_owned(),
                    },
                )
                .expect("seed cursor row");
            let state_admin = PgStateKeyAdmin::new(state_ctx);

            // 0. Unsealed empty (0-of-6) AND partial (1-of-6) shared host-key bootstrap MUST be
            //    refused by `store-rekey hostKeys=true` (and an empty single-instance PG keyring
            //    with `deployment.state` must return `keyringRotated: []` cleanly without running
            //    unmanaged rotation).
            let attest_key = kr.load_long_lived_key(ATTEST_KEY).expect("attest key");
            seed_certification(
                &content_pool,
                &attest_key,
                CertificationScope::Full,
                1_766_500_000_000,
            );
            let empty_single_json = cli_at(
                ws.path(),
                1_766_500_000_500,
                &["call", "store-rekey", "hostKeys=true"],
            )
            .json();
            assert_eq!(
                empty_single_json["success"],
                json!(true),
                "single-instance empty PG keyring hostKeys=true should succeed: code={} message={}",
                empty_single_json["error"]["code"],
                empty_single_json["error"]["message"]
            );
            assert_eq!(
                empty_single_json["data"]["hostKeys"]["keyringRotated"],
                json!([])
            );
            // Switch workspace to shared mode (0 of 6 host keys present): MUST refuse with Conflict!
            let orig_toml = fs::read_to_string(ws.path().join("umbel.toml")).expect("read toml");
            let shared_toml = format!(
                "{}\n[principal]\nlocal_id = \"corp/ops\"\n[http]\nbind = \"127.0.0.1:0\"\npublic_url = \"https://umbel.example.com/mcp\"\nallowed_hosts = [\"umbel.example.com\"]\n[auth]\nmode = \"oauth\"\n[auth.namespaces.corp]\n[auth.issuers.corp-idp]\nissuer = \"https://idp.example.com\"\naccess_tokens = true\nnamespace = \"corp\"\n",
                orig_toml
                    .replace("[deployment]\n", "[deployment]\ninstances = \"shared\"\n")
                    .replace(
                        "[spaces.local]\ntitle = \"Local embedded space\"\n",
                        "[spaces.local]\nbackend = \"pg\"\ntitle = \"Local shared space\"\n",
                    ),
            );
            fs::write(ws.path().join("umbel.toml"), &shared_toml).expect("write shared toml");
            let empty_shared_json = cli_at(
                ws.path(),
                1_766_500_000_700,
                &["call", "store-rekey", "hostKeys=true"],
            )
            .json();
            assert_eq!(
                empty_shared_json["success"],
                json!(false),
                "shared mode with 0-of-6 host keys must refuse: code={}",
                empty_shared_json["error"]["code"]
            );
            assert!(
                empty_shared_json["error"]["message"]
                    .as_str()
                    .is_some_and(|m| m.contains("incomplete")),
                "expected incomplete bootstrap conflict on 0-of-6 shared keys, got code={} message={}",
                empty_shared_json["error"]["code"],
                empty_shared_json["error"]["message"]
            );
            fs::write(ws.path().join("umbel.toml"), &orig_toml).expect("restore orig toml");

            pg_kr
                .import_long_lived("host:approval", &[0x11u8; 32])
                .expect("seed partial host:approval without remaining 5 keys");
            let partial_boot_json = cli_at(
                ws.path(),
                1_766_500_001_000,
                &["call", "store-rekey", "hostKeys=true"],
            )
            .json();
            assert_eq!(
                partial_boot_json["success"],
                json!(false),
                "store-rekey hostKeys=true must refuse incomplete host-key bootstrap: code={}",
                partial_boot_json["error"]["code"]
            );
            assert!(
                partial_boot_json["error"]["message"]
                    .as_str()
                    .is_some_and(|m| m.contains("incomplete")),
                "expected incomplete bootstrap conflict, got code={} message={}",
                partial_boot_json["error"]["code"],
                partial_boot_json["error"]["message"]
            );
            kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "DELETE FROM umbel_keyring.long_lived_keys WHERE name = 'host:approval'",
                )
                .expect("clean up partial host:approval");

            // 1. Scoped PG `resume_pending_destructions_detailed` must NOT touch unrelated
            //    backends or pending root destructions (Blocker 5A).
            kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "INSERT INTO umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at) \
                     VALUES ('other-backend', 99, 'umbel-p-other-99', 'destroying', 100); \
                     INSERT INTO umbel_keyring.pending_key_destructions (key_handle, kind, created_at, destroyed_at) \
                     VALUES ('umbel-r-pending-99', 'root_retire', 100, NULL);",
                )
                .expect("seed unrelated pending destructions");
            let finished = pg_kr
                .resume_pending_destructions_detailed(Some(("pg", state_schema.as_str())))
                .expect("scoped resume should succeed without touching unrelated rows");
            assert!(finished.is_empty());
            let other_state = kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "SELECT state FROM umbel_keyring.period_keys WHERE backend_id = 'other-backend' AND period_id = 99",
                )
                .expect("query other-backend period");
            assert_eq!(other_state.trim(), "destroying");
            let root_pending = kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "SELECT count(*) FROM umbel_keyring.pending_key_destructions WHERE key_handle = 'umbel-r-pending-99' AND destroyed_at IS NULL",
                )
                .expect("query pending root destruction");
            assert_eq!(root_pending.trim(), "1");
            kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "DELETE FROM umbel_keyring.period_keys WHERE backend_id = 'other-backend' AND period_id = 99; \
                     DELETE FROM umbel_keyring.pending_key_destructions WHERE key_handle = 'umbel-r-pending-99';",
                )
                .expect("cleanup unrelated pending rows");

            // 2. Stale `@state` authority MUST block BOTH `list_retired_before` AND
            //    `rekey_on_demand` BEFORE any pending keyring destruction on `"pg"` runs (Blocker 5B).
            let orig_nonce = kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "SELECT fence_nonce FROM umbel_keyring.state_binding WHERE id = 1",
                )
                .expect("read original fence_nonce")
                .trim()
                .to_owned();
            kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "INSERT INTO umbel_keyring.period_keys (backend_id, period_id, key_handle, state, created_at) \
                     VALUES ('pg', 999, 'umbel-p-pg-stale-999', 'destroying', 100); \
                     UPDATE umbel_keyring.state_binding SET fence_nonce = 'stale-fenced-nonce' WHERE id = 1;",
                )
                .expect("seed pg destroying period and tamper state_binding");
            assert!(
                state_admin.list_retired_before(i64::MAX).is_err(),
                "list_retired_before must fail closed on stale @state authority"
            );
            assert!(
                state_admin.rekey_on_demand(true, 30, None).is_err(),
                "rekey_on_demand must fail closed on stale @state authority"
            );
            let pg_pending_after = kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    "SELECT state FROM umbel_keyring.period_keys WHERE backend_id = 'pg' AND period_id = 999",
                )
                .expect("query pg pending period");
            assert_eq!(
                pg_pending_after.trim(),
                "destroying",
                "stale @state authority must NOT resume or destroy pending keyring keys"
            );
            kr_cluster
                .run_sql_socket(
                    kr_cluster.superuser(),
                    kr_cluster.database(),
                    &format!(
                        "DELETE FROM umbel_keyring.period_keys WHERE backend_id = 'pg' AND period_id = 999; \
                         UPDATE umbel_keyring.state_binding SET fence_nonce = '{}' WHERE id = 1;",
                        orig_nonce.replace('\'', "''")
                    ),
                )
                .expect("restore original fence_nonce");

            // 3. `@state` PG batch commit followed by keyring `mark_epoch_retired` failure MUST
            //    preserve committed batch/row counters so callers mark the failure non-retryable
            //    (Blocker 4).
            let fail_kr = Arc::new(Keyring::new(
                Arc::new(FailRetireKeyring(Arc::clone(&pg_kr))) as Arc<dyn KeyringBackend>,
            ));
            let fail_ctx =
                PgStateContext::new(content_pool, fail_kr, "pg".to_owned(), state_schema, 24);
            let fail_admin = PgStateKeyAdmin::new(fail_ctx);
            let err = fail_admin
                .rekey_on_demand(true, 30, None)
                .expect_err("mark_epoch_retired failure must surface error");
            assert!(
                err.partial.batches_run >= 1,
                "committed @state batch must be preserved on post-commit keyring retire failure: {err:?}"
            );
            assert!(
                err.partial.rotated_rows >= 1,
                "committed @state rotated_rows must be preserved on post-commit keyring retire failure: {err:?}"
            );
            assert!(
                !err.partial.commit_unknown,
                "known-committed batch followed by keyring retire failure should not set commit_unknown"
            );
        },
    );
}

/// Regression test for Blocker 8: `store-rekey` enforces `CertificationScope::Space` for spaces,
/// `CertificationScope::Full` for `@state`, and rejects tampered certification MACs, while still
/// permitting single-instance `hostKeys=true` when no epoch targets are requested.
#[test]
fn store_rekey_requires_backend_certification() {
    let content = PgCluster::start().expect("start content cluster");
    let toml = render_pg_toml(&PgTomlOptions {
        content: &content,
        pg_keyring: None,
        deletion_delay_days: 0,
        rotate_hours: Some(24),
        recovery_days: Some(30),
        deployment_state: Some("pg"),
        extra_toml: "",
    });
    let ws = write_workspace(&toml);
    let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
    assert!(init_out.status.success() && init_json["success"] == json!(true));

    let t0_ms = 1_767_000_000_000i64;
    let space_refusal = cli_at(
        ws.path(),
        t0_ms,
        &["call", "store-rekey", "space=main", "now=true"],
    )
    .json();
    assert_eq!(space_refusal["success"], json!(false));
    assert_eq!(
        space_refusal["error"]["code"],
        json!("STORE_BACKEND_UNCERTIFIED"),
        "uncertified space must be refused: code={} message={}",
        space_refusal["error"]["code"],
        space_refusal["error"]["message"]
    );

    let state_refusal = cli_at(
        ws.path(),
        t0_ms,
        &["call", "store-rekey", "state=true", "now=true"],
    )
    .json();
    assert_eq!(state_refusal["success"], json!(false));
    assert_eq!(
        state_refusal["error"]["code"],
        json!("STORE_BACKEND_UNCERTIFIED"),
        "uncertified @state must be refused: code={} message={}",
        state_refusal["error"]["code"],
        state_refusal["error"]["message"]
    );

    // Local single-instance `hostKeys=true` (Files keyring, no epoch targets) still works.
    let hk_ok = cli_at(ws.path(), t0_ms, &["call", "store-rekey", "hostKeys=true"]).json();
    assert_eq!(
        hk_ok["success"],
        json!(true),
        "single-instance hostKeys=true without epoch targets must succeed: code={} message={}",
        hk_ok["error"]["code"],
        hk_ok["error"]["message"]
    );

    // Space-scope certification allows `space=main`, but STILL refuses `state=true`.
    let pool = runtime_pool(&content);
    let live_kr_dir = ws.path().join("state").join("keys").join("keyring");
    let files_kr = Arc::new(FilesKeyring::open(&live_kr_dir).expect("open files keyring"));
    let attest_key = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest key");
    seed_certification(&pool, &attest_key, CertificationScope::Space, t0_ms);

    let space_ok = cli_at(
        ws.path(),
        t0_ms + 1000,
        &["call", "store-rekey", "space=main", "now=true"],
    )
    .json();
    assert_eq!(
        space_ok["success"],
        json!(true),
        "space=main failed: code={} message={}",
        space_ok["error"]["code"],
        space_ok["error"]["message"]
    );

    let state_scope_refusal = cli_at(
        ws.path(),
        t0_ms + 2000,
        &["call", "store-rekey", "state=true", "now=true"],
    )
    .json();
    assert_eq!(state_scope_refusal["success"], json!(false));
    assert_eq!(
        state_scope_refusal["error"]["code"],
        json!("STORE_BACKEND_UNCERTIFIED"),
        "Space-only certification must not satisfy @state Full scope: code={} message={}",
        state_scope_refusal["error"]["code"],
        state_scope_refusal["error"]["message"]
    );

    // Tampered certification MAC must fail closed with STORE_CORRUPT.
    content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            "UPDATE umbel_meta.certifications SET mac = decode(repeat('00', 32), 'hex')",
        )
        .expect("tamper certification MAC");
    let tampered = cli_at(
        ws.path(),
        t0_ms + 3000,
        &["call", "store-rekey", "space=main", "now=true"],
    )
    .json();
    assert_eq!(tampered["success"], json!(false));
    assert_eq!(
        tampered["error"]["code"],
        json!("STORE_CORRUPT"),
        "tampered certification MAC must fail with STORE_CORRUPT: code={} message={}",
        tampered["error"]["code"],
        tampered["error"]["message"]
    );
}

/// Regression test for Blockers 6 & 9:
/// - CLI `store-rekey hostKeys=true` refuses a FIFO at `state/keys/approval.key` without blocking
///   and refuses a symlinked `state/keys` directory without touching the target directory,
/// - Running HTTP `Bearer` pins the serving workspace's `state/keys` directory handle so
///   repointing a workspace-root symlink cannot make the listener adopt another workspace's
///   rotated `(http.token, http.token.generation)` pair.
#[cfg(unix)]
#[test]
fn store_rekey_cli_refuses_fifo_symlinked_keys_dir_and_pins_bearer_dir() {
    use axum::body::Body;
    use axum::http::{Request, StatusCode, header};
    use tower::ServiceExt as _;

    let embedded_toml = "config_version = 10\n\n[spaces.main]\ntitle = \"Main\"\n";
    let ws_fifo = write_workspace(embedded_toml);
    let keys_dir = ws_fifo.path().join("state").join("keys");
    fs::create_dir_all(&keys_dir).expect("create keys dir");
    let fifo_path = keys_dir.join("approval.key");
    let mkfifo_status = std::process::Command::new("mkfifo")
        .arg(&fifo_path)
        .status()
        .expect("spawn mkfifo");
    assert!(mkfifo_status.success(), "mkfifo failed");
    let (fifo_out, fifo_json) =
        run_umbel_json(ws_fifo.path(), &["call", "store-rekey", "hostKeys=true"]);
    assert!(
        !fifo_out.status.success() && fifo_json["success"] == json!(false),
        "CLI store-rekey must refuse FIFO approval.key without stalling: code={}",
        fifo_json["error"]["code"]
    );

    // Symlinked `state/keys` directory must be refused without modifying the outside target.
    let ws_sym = write_workspace(embedded_toml);
    let outside = tempfile::tempdir().expect("outside dir");
    let outside_key = outside.path().join("approval.key");
    fs::write(&outside_key, b"outside-original").expect("write outside key");
    fs::create_dir_all(ws_sym.path().join("state")).expect("create state dir");
    std::os::unix::fs::symlink(outside.path(), ws_sym.path().join("state").join("keys"))
        .expect("symlink state/keys");
    let (sym_out, sym_json) =
        run_umbel_json(ws_sym.path(), &["call", "store-rekey", "hostKeys=true"]);
    assert!(
        !sym_out.status.success() && sym_json["success"] == json!(false),
        "CLI store-rekey must refuse symlinked state/keys dir: code={}",
        sym_json["error"]["code"]
    );
    assert_eq!(
        fs::read(&outside_key).expect("read outside key"),
        b"outside-original",
        "outside target must never be modified through symlinked state/keys"
    );
    assert!(
        !outside.path().join("confirmation.key").exists(),
        "CLI must not initialize state/keys files through symlinked state/keys"
    );

    // Blocker 9: Bearer pins the opened `state/keys` directory fd so repointing a workspace
    // symlink to another workspace with a valid rotated token pair cannot switch accepted tokens.
    let ws_a = write_workspace(embedded_toml);
    let ws_b = write_workspace(embedded_toml);
    let link_parent = tempfile::tempdir().expect("link parent");
    let ws_link = link_parent.path().join("active-ws");
    std::os::unix::fs::symlink(ws_a.path(), &ws_link).expect("symlink active-ws -> ws_a");

    let host_a = HostBuilder::open(&ws_link)
        .expect("open ws_a via symlink")
        .seal()
        .expect("seal ws_a");
    let router = host_a.http_router().expect("http router for ws_a");
    let token_a = fs::read_to_string(ws_a.path().join("state").join("keys").join("http.token"))
        .expect("read ws_a token")
        .trim()
        .to_owned();

    // Provision + rotate ws_b so ws_b has a valid `(http.token, http.token.generation)` pair.
    let host_b = HostBuilder::open(ws_b.path())
        .expect("open ws_b")
        .seal()
        .expect("seal ws_b");
    let _ = host_b.http_router().expect("create ws_b http.token");
    drop(host_b);
    let (rot_b_out, rot_b_json) =
        run_umbel_json(ws_b.path(), &["call", "store-rekey", "hostKeys=true"]);
    assert!(
        rot_b_out.status.success() && rot_b_json["success"] == json!(true),
        "ws_b hostKeys rotation failed: code={} message={}",
        rot_b_json["error"]["code"],
        rot_b_json["error"]["message"]
    );
    let token_b = fs::read_to_string(ws_b.path().join("state").join("keys").join("http.token"))
        .expect("read ws_b rotated token")
        .trim()
        .to_owned();
    assert_ne!(token_a, token_b);

    // Repoint `active-ws` symlink from `ws_a` to `ws_b`.
    fs::remove_file(&ws_link).expect("unlink active-ws");
    std::os::unix::fs::symlink(ws_b.path(), &ws_link).expect("repoint active-ws -> ws_b");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio rt");
    let (status_b, status_a) = rt.block_on(async {
        let req_b = Request::builder()
            .uri("/health")
            .header(header::AUTHORIZATION, format!("Bearer {token_b}"))
            .body(Body::empty())
            .expect("req_b");
        let req_a = Request::builder()
            .uri("/health")
            .header(header::AUTHORIZATION, format!("Bearer {token_a}"))
            .body(Body::empty())
            .expect("req_a");
        let sb = router
            .clone()
            .oneshot(req_b)
            .await
            .expect("resp_b")
            .status();
        let sa = router
            .clone()
            .oneshot(req_a)
            .await
            .expect("resp_a")
            .status();
        (sb, sa)
    });
    assert_eq!(
        status_b,
        StatusCode::UNAUTHORIZED,
        "running Bearer must NOT adopt another workspace's rotated token after symlink repoint"
    );
    assert_eq!(
        status_a,
        StatusCode::OK,
        "running Bearer must remain bound to its original workspace's token"
    );
}
