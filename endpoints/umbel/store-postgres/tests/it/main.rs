//! Single integration test binary for `umbel-store-postgres` (#1774, phase 6 steps 4a–4f):
//! - `connect`: sections 4.1 and 4.2 (TLS `verify-full`, SCRAM channel binding, Unix socket,
//!   session settings, blocking guard, role privileges, `backends.pooling`, pool/connection errors)
//! - `migrate`: sections 4.3, 4.4 and 4.10 (admin-only idempotent migrations, schema version
//!   mismatches, `pg_temp` table shadowing, `head`-row serialisation)
//! - `rls`: section 4.5 (deliberately unfiltered `SELECT` on every table under each conformance
//!   reader, undeclared mode, privileged modes, and forced RLS on table owner)
//! - `keyring`: section 4.7 (`KeyService` via SoftHSM `cryptoki` and `TestKeyService`,
//!   `PostgresKeyring` + `FilesKeyring`, `pg_control_system()` separation under runtime role,
//!   generation reload & zeroization, root-key rotation, period-key destruction)
//! - `tamper`: section 4.6 (widened access, revived expiry/invalidation, changed owner, moved row,
//!   swapped keys, wrong space/revision, swapped columns, bad padding, memory D82 v1/v2 AAD)
//! - `conformance`: section 3.3 & 4.3–4.9 (full certification on suite version 5 via `run_suite` +
//!   `assert_certified` across all 38 conformance groups — 30 space + 8 state, 268 cases,
//!   0 failures, 0 skips, including `concurrency`, `durability`, `instances`, `crash`, `rotation`,
//!   `exactness`, `memory_exactness`, `memory_erase`, the four record-lane groups, and all eight
//!   `state_*` groups — against PostgreSQL + SoftHSM as the runtime role)
//! - `differential`: section 3.3 (seeded 2,000-document / 5,000-memory differential corpus with
//!   non-ASCII, CJK, combining sequences, mixed-case ids, and >32-token FTS5 snippet texts;
//!   5,000 knowledge queries on all four passes plus memory recalls across five readers — clean
//!   and split-memory: 100 seeded + 3 targeted by default or 5,000 seeded + 3 targeted on
//!   scheduled/manual release runs; split-docs: 7 seeded + 3 targeted; cold split-index: 3
//!   targeted — plus equal `knowledge-eval` reports cleanly, mid-rotation, and after a
//!   mid-rotation `knowledge-index` rebuild)
//! - `cache`: section 4.8 (`PgDirectory`, 1 MiB sealed chunks, CAS generation, `INDEX_WRITER_LOCK`,
//!   deferred deletion + idle purge, tamper refusal, mid-rotation reads, retired/unregistered cache
//!   cleanup, orphan reconciliation, and prefix-timing measurement against `TantivyIndex`)
//! - `memory_lookup`: section 4.9 & 8.2 (partition-keyed memory lookup disjointness, AD v1/v2
//!   restore compatibility, >512 partition chunked recall, and exit-scale recall measurement)
//! - `canary`: section 8.2 (canary-absent scan across `PGDATA`, `pg_wal`, and `pg_dump`, including
//!   lexical index and memory scope/tag/subject/text/invalidation/forgotten/erased canaries)
//! - `rotation`: section 4.7 (`index_*` and `memory_*` table rewrapping, `RotationLease`
//!   contention, `EpochInUse` across auxiliary tables, and RLS/replay fail-closed checks)

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod archive_copy_parity;
mod archive_keys;
mod archive_memory_agent;
mod archive_memory_confirmation;
mod archive_memory_enums;
mod archive_seal_parity;
mod archive_standing;
mod archive_streaming;
mod cache;
mod cache_hardening;
mod canary;
mod capability_register;
mod conformance;
mod connect;
mod differential;
mod differential_archive;
mod differential_state;
mod erasure_horizon;
// Its commit-drop proxy and every test in it use Unix sockets.
#[cfg(unix)]
mod erasure_horizon_commit;
mod erasure_horizon_ops;
mod erasure_horizon_recovery;
mod event_batching;
mod import_keys;
mod keyring;
mod keyring_privileges;
mod keyring_rotate_destroy;
mod keyring_round15;
mod keyring_round2;
mod keyring_round5;
mod keyring_round9;
mod lane;
mod lane_matching_ranking;
mod lane_regressions;
mod limits_async_commit;
mod limits_window;
mod memory_lookup;
mod memory_ranking_formats;
mod migrate;
mod move_core_guards;
mod move_pass18;
mod move_stream_guards;
mod pair;
mod person_decision;
mod rls;
mod root_bootstrap;
mod rotation;
mod state;
mod state_authority;
mod state_authority_fence;
mod state_hardening;
mod state_hardening_expiry;
mod state_move;
mod tamper;
mod verify_backup;

pub(crate) mod support {
    use std::path::PathBuf;
    use std::process::Command;

    use hmac::{Hmac, KeyInit, Mac};
    use sha2::Sha256;
    use umbel_store_postgres::{
        PgAdminConnection, PgConnectConfig, PgEndpoint, PgPool, PgRoleCredentials, Pkcs11Config,
        Pkcs11KeyService, SchemaName,
    };
    use umbel_testkit_pg::{PgCluster, SoftHsmToken};

    pub(crate) const ENV_SOFTHSM_CHILD: &str = "UMBEL_IT_SOFTHSM_CHILD";
    pub(crate) const ENV_SOFTHSM_MODULE: &str = "UMBEL_IT_SOFTHSM_MODULE";
    pub(crate) const ENV_SOFTHSM_LABEL: &str = "UMBEL_IT_SOFTHSM_LABEL";
    pub(crate) const ENV_SOFTHSM_PIN_FILE: &str = "UMBEL_IT_SOFTHSM_PIN_FILE";

    /// The keyring cache's reload interval for tests that do not check the cache's timing
    /// (#4474). The cache's idle reaper evicts its keys once this passes, and a key load that
    /// evictions keep overlapping answers `Busy` after three attempts. At 10 ms a rekey failed
    /// with `Busy` on slow runners, and at 1 ms in every run (#4455). `keyring.rs` keeps its own
    /// intervals.
    pub(crate) const KEYRING_RELOAD: std::time::Duration = std::time::Duration::from_secs(5);

    pub(crate) fn runtime_tcp_config(cluster: &PgCluster) -> PgConnectConfig {
        PgConnectConfig::runtime(
            PgEndpoint::Tcp {
                host: cluster.host().to_owned(),
                port: cluster.port(),
            },
            cluster.database(),
            PgRoleCredentials::with_password(
                cluster.runtime().user(),
                cluster.runtime().password(),
            ),
        )
        .with_ca_file(cluster.tls().ca_file())
    }

    pub(crate) fn admin_tcp_config(cluster: &PgCluster) -> PgConnectConfig {
        PgConnectConfig::admin(
            PgEndpoint::Tcp {
                host: cluster.host().to_owned(),
                port: cluster.port(),
            },
            cluster.database(),
            PgRoleCredentials::with_password(cluster.admin().user(), cluster.admin().password()),
        )
        .with_ca_file(cluster.tls().ca_file())
    }

    pub(crate) fn open_runtime_and_admin(cluster: &PgCluster) -> (PgPool, PgAdminConnection) {
        let pool = PgPool::connect_runtime(runtime_tcp_config(cluster)).expect("runtime pool");
        let admin = PgAdminConnection::connect_with(
            admin_tcp_config(cluster),
            std::sync::Arc::clone(pool.runtime()),
        )
        .expect("admin connection");
        (pool, admin)
    }

    pub(crate) fn test_schema(space_id: &str) -> SchemaName {
        SchemaName::for_space(&[0x42u8; 32], space_id)
    }

    /// Deterministic HMAC-SHA256 lookup token for RLS tests.
    pub(crate) fn token_lookup(token: &str) -> Vec<u8> {
        type HmacSha256 = Hmac<Sha256>;
        let mut mac = HmacSha256::new_from_slice(&[0x99u8; 32]).expect("hmac key");
        mac.update(token.as_bytes());
        mac.finalize().into_bytes().to_vec()
    }

    /// Run `body` inside a fresh child copy of this test binary with `SOFTHSM2_CONF` set to a
    /// throwaway [`SoftHsmToken`] (zero `unsafe` `set_var`, full per-test token isolation).
    pub(crate) fn run_with_isolated_softhsm(
        test_exact_name: &str,
        body: impl FnOnce(Pkcs11KeyService),
    ) {
        if std::env::var_os(ENV_SOFTHSM_CHILD).is_some() {
            let module_path =
                PathBuf::from(std::env::var_os(ENV_SOFTHSM_MODULE).expect("module env"));
            let token_label = std::env::var(ENV_SOFTHSM_LABEL).expect("label env");
            let pin_file =
                PathBuf::from(std::env::var_os(ENV_SOFTHSM_PIN_FILE).expect("pin file env"));
            let cfg = Pkcs11Config::from_pin_file(module_path, token_label, &pin_file, 0)
                .expect("pkcs11 config");
            let svc = Pkcs11KeyService::open(cfg).expect("open SoftHSM Pkcs11KeyService");
            body(svc);
            return;
        }

        let token = SoftHsmToken::new().expect("init isolated SoftHSM token");
        let exe = std::env::current_exe().expect("current_exe");
        let output = Command::new(exe)
            .args(["--exact", test_exact_name, "--nocapture"])
            .env("SOFTHSM2_CONF", token.config_path())
            .env(ENV_SOFTHSM_CHILD, "1")
            .env(ENV_SOFTHSM_MODULE, token.module_path())
            .env(ENV_SOFTHSM_LABEL, token.label())
            .env(ENV_SOFTHSM_PIN_FILE, token.pin_file())
            .output()
            .expect("spawn SoftHSM child test");
        assert!(
            output.status.success(),
            "SoftHSM child test `{test_exact_name}` failed ({}):\nstdout:\n{}\nstderr:\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        print!("{}", String::from_utf8_lossy(&output.stdout));
    }
}
