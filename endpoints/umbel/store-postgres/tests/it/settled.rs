//! The host-state rows of the store backends review's section 4 settled so far (#4539), run on
//! PostgreSQL through `umbel_store::conformance::run_settled` as the embedded backend runs them:
//! each fresh directory gets its own `@state` schema on one content and keyring cluster pair.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use umbel_store::conformance::{StateStores, run_settled};
use umbel_store::state::{Projection, StateError};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, PgStateContext, PgStateStores, PostgresKeyring,
    SchemaName, StateClockMode, TestKeyService, migrate_keyring, migrate_meta, migrate_state,
};
use umbel_testkit_pg::PgCluster;

use crate::support::open_runtime_and_admin;

#[test]
fn the_settled_backend_rows_hold_on_the_postgres_backend() {
    let content_cluster = PgCluster::start().expect("content cluster");
    let keyring_cluster = PgCluster::start().expect("keyring cluster");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);
    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");
    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(
            &content_pool,
            keyring_pool,
            Arc::new(TestKeyService::new()),
        )
        .expect("open keyring"),
    );
    pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap core keyring keys");
    let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
    let naming_key = keyring
        .long_lived_key(umbel_store_postgres::NAMING_KEY)
        .expect("naming key");
    let runtime_user = content_cluster.runtime().user().to_owned();

    // One `@state` schema per directory, made the first time the directory is opened.
    let contexts: Mutex<HashMap<PathBuf, PgStateContext>> = Mutex::new(HashMap::new());
    let factory =
        |dir: &Path, projection: Arc<dyn Projection>| -> Result<StateStores, StateError> {
            let mut contexts = contexts.lock().expect("contexts");
            let n = contexts.len();
            let ctx = match contexts.get(dir) {
                Some(ctx) => ctx.clone(),
                None => {
                    let name = format!("state-settled-{n}");
                    let schema = SchemaName::for_space(&naming_key, &name);
                    migrate_state(
                        &content_admin,
                        &schema,
                        &runtime_user,
                        &format!("st-{name}"),
                    )
                    .map_err(StateError::from)?;
                    let ctx = PgStateContext::new(
                        content_pool.clone(),
                        Arc::clone(&keyring),
                        "main".to_owned(),
                        schema,
                        DEFAULT_ROTATE_HOURS,
                    )
                    .with_clock_mode(StateClockMode::Caller)
                    .with_key_namespace(&name);
                    ctx.key_admin()
                        .initialize_epoch()
                        .map_err(StateError::from)?;
                    contexts.insert(dir.to_path_buf(), ctx.clone());
                    ctx
                }
            };
            let pg = PgStateStores::new(ctx, projection);
            Ok(StateStores {
                nonces: pg.nonces,
                limits: pg.limits,
                person: pg.person,
                events: pg.events,
                cursors: pg.cursors,
                tasks: pg.tasks,
                usage: pg.usage,
                keys: pg.keys,
            })
        };

    let report = run_settled(&factory);
    println!("{report}");
    report.assert_passed();
    assert!(
        report.skipped().is_empty(),
        "skipped: {:?}",
        report.skipped()
    );
}
