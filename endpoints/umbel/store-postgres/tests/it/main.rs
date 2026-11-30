//! Single integration test binary for `umbel-store-postgres` (#1774, phase 6 step 4a):
//! - `connect`: sections 4.1 and 4.2 (TLS `verify-full`, SCRAM channel binding, Unix socket,
//!   session settings, blocking guard, role privileges, `backends.pooling`, pool/connection errors)
//! - `migrate`: sections 4.3, 4.4 and 4.10 (admin-only idempotent migrations, schema version
//!   mismatches, `pg_temp` table shadowing, `head`-row serialisation)
//! - `rls`: section 4.5 (deliberately unfiltered `SELECT` on every table under each conformance
//!   reader, undeclared mode, privileged modes, and forced RLS on table owner)

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod connect;
mod migrate;
mod rls;

pub(crate) mod support {
    use hmac::{Hmac, KeyInit, Mac};
    use sha2::Sha256;
    use umbel_store_postgres::{
        PgAdminConnection, PgConnectConfig, PgEndpoint, PgPool, PgRoleCredentials, SchemaName,
    };
    use umbel_testkit_pg::PgCluster;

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
}
