//! Both backends side by side, for the tests that compare them: the differential tests and the
//! capability register's (#4542, #4547). A PostgreSQL space or state store on throwaway clusters,
//! and the embedded backend's stores in a directory.

use std::path::Path;
use std::sync::Arc;

use umbel_store::conformance::suite_projection;
use umbel_store_embedded::state::{
    SqliteLimits, SqliteNonces, SqlitePerson, SqliteTasks, SqliteUsage,
};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgAdminConnection, PgPool, PgSpaceContext,
    PgStateContext, PgStateStores, PostgresKeyring, STATE_SPACE_NAME, SchemaName, StateClockMode,
    TestKeyService, fill_random, migrate_keyring, migrate_meta, migrate_space, migrate_state,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use crate::support::open_runtime_and_admin;

/// A content cluster and a keyring cluster, migrated, for PostgreSQL spaces.
pub(crate) struct PgTestEnv {
    pub(crate) content_cluster: PgCluster,
    _keyring_cluster: PgCluster,
    pub(crate) content_pool: PgPool,
    pub(crate) content_admin: PgAdminConnection,
    pub(crate) keyring: Arc<Keyring>,
}

impl PgTestEnv {
    pub(crate) fn start() -> Self {
        Self::start_inner(false)
    }

    /// Like [`Self::start`], exempt from the concurrent cluster limit for tests that already hold
    /// another cluster pair (such as [`PgStateEnv`]).
    pub(crate) fn start_exempt() -> Self {
        Self::start_inner(true)
    }

    fn start_inner(exempt: bool) -> Self {
        let [content_cluster, keyring_cluster] = PgCluster::start_many_with([
            PgClusterOptions::new().with_concurrency_exempt(exempt),
            PgClusterOptions::new().with_concurrency_exempt(exempt),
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
        let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
        Self {
            content_cluster,
            _keyring_cluster: keyring_cluster,
            content_pool,
            content_admin,
            keyring,
        }
    }

    /// Migrate and open the space `space_id`, its index cache under `cache_root`, at epoch 1.
    pub(crate) fn provision_space(&self, space_id: &str, cache_root: &Path) -> PgSpaceContext {
        self.provision_space_as(space_id, &format!("st-{space_id}"), cache_root)
    }

    /// [`Self::provision_space`] with the store id `store_id`, for a second schema of one space.
    pub(crate) fn provision_space_as(
        &self,
        space_id: &str,
        store_id: &str,
        cache_root: &Path,
    ) -> PgSpaceContext {
        let mut naming_key = [0u8; 32];
        fill_random(&mut naming_key).expect("random naming key");
        let schema = SchemaName::for_space(&naming_key, space_id);
        migrate_space(
            &self.content_admin,
            &schema,
            self.content_cluster.runtime().user(),
            store_id,
        )
        .expect("migrate_space");
        let ctx = PgSpaceContext::new(
            self.content_pool.clone(),
            Arc::clone(&self.keyring),
            "main",
            space_id,
            schema,
            DEFAULT_ROTATE_HOURS,
        )
        .with_index_cache_root(cache_root);
        ctx.key_admin().initialize_epoch().expect("init epoch 1");
        ctx
    }
}

/// PostgreSQL's host-state stores on their own clusters, with what made them.
pub(crate) struct PgStateEnv {
    pub(crate) content_cluster: PgCluster,
    pub(crate) keyring_cluster: PgCluster,
    pub(crate) content_admin: PgAdminConnection,
    pub(crate) keyring_admin: PgAdminConnection,
    pub(crate) keyring: Arc<PostgresKeyring>,
    pub(crate) ctx: PgStateContext,
    pub(crate) stores: PgStateStores,
}

impl PgStateEnv {
    pub(crate) fn start(clock_mode: StateClockMode) -> Self {
        let [content_cluster, keyring_cluster] =
            PgCluster::start_many().expect("content and keyring clusters");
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
            "st-state-test",
        )
        .expect("migrate_state");

        let ctx = PgStateContext::new(
            content_pool,
            keyring,
            "main".to_owned(),
            schema,
            DEFAULT_ROTATE_HOURS,
        )
        .with_clock_mode(clock_mode);
        ctx.key_admin()
            .initialize_epoch()
            .expect("init state epoch 1");
        let stores = PgStateStores::new(ctx.clone(), suite_projection());
        Self {
            content_cluster,
            keyring_cluster,
            content_admin,
            keyring_admin,
            keyring: pg_kr,
            ctx,
            stores,
        }
    }
}

/// The embedded backend's host-state stores, one file each under a directory.
pub(crate) struct EmbeddedState {
    pub(crate) nonces: SqliteNonces,
    pub(crate) limits: SqliteLimits,
    pub(crate) person: SqlitePerson,
    pub(crate) usage: SqliteUsage,
    pub(crate) tasks: SqliteTasks,
}

impl EmbeddedState {
    pub(crate) fn open(dir: &Path) -> Self {
        let timeout_ms = 5_000;
        Self {
            nonces: SqliteNonces::new(&dir.join("nonces.sqlite3"), timeout_ms),
            limits: SqliteLimits::open(&dir.join("limits.sqlite3"), timeout_ms).expect("limits"),
            person: SqlitePerson::new(&dir.join("person.sqlite3"), timeout_ms),
            usage: SqliteUsage::new(&dir.join("usage.sqlite3"), timeout_ms),
            tasks: SqliteTasks::new(&dir.join("tasks.sqlite3"), timeout_ms),
        }
    }
}
