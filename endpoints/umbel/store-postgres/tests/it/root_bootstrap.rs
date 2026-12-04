//! #3940: the first root key is created behind a durable `'root_alloc'` intent, so a crash or a
//! failed publish after `ks.create` leaves a row `resume_pending_destructions` cleans up, and an
//! ambiguous publish commit that did land never destroys the published root.

use std::sync::{Arc, Barrier, Mutex};

use umbel_store::StoreError;
use umbel_store_postgres::{
    CommitFault, Destroyed, KeyHandle, KeyService, KeyServiceDescriptor, KeyServiceError, KeyState,
    KeyringBackend, PgClock, PgPool, PostgresKeyring, TestClock, TestKeyService, TxMode,
    begin_write_tx, migrate_keyring,
};
use umbel_testkit_pg::PgCluster;

use crate::support::open_runtime_and_admin;

const T0_MS: i64 = 1_770_000_000_000;

struct Fixture {
    cluster: PgCluster,
    pool: PgPool,
    ks: Arc<TestKeyService>,
    kr: Arc<PostgresKeyring>,
}

fn fixture() -> Fixture {
    fixture_with(|ks| ks)
}

/// A migrated keyring whose `PostgresKeyring` reaches the test key service through `wrap`.
fn fixture_with(wrap: impl FnOnce(Arc<dyn KeyService>) -> Arc<dyn KeyService>) -> Fixture {
    let cluster = PgCluster::start().expect("keyring cluster");
    let (pool, admin) = open_runtime_and_admin(&cluster);
    migrate_keyring(&admin, cluster.runtime().user()).expect("migrate keyring");
    let clock: Arc<dyn PgClock> = Arc::new(TestClock::new(T0_MS));
    let ks = Arc::new(TestKeyService::with_clock_and_delay(Arc::clone(&clock), 0));
    let ks_dyn: Arc<dyn KeyService> = wrap(ks.clone());
    let kr = Arc::new(PostgresKeyring::new(pool.clone(), ks_dyn).with_clock(clock));
    Fixture {
        cluster,
        pool,
        ks,
        kr,
    }
}

type CreateHook = Arc<dyn Fn(&str) + Send + Sync>;

/// Runs a hook after each root key is created, while `bootstrap_root_key` still holds the
/// allocation lock and before it publishes.
struct HookedKeyService {
    inner: Arc<dyn KeyService>,
    after_root_create: Arc<Mutex<Option<CreateHook>>>,
}

impl KeyService for HookedKeyService {
    fn descriptor(&self) -> KeyServiceDescriptor {
        self.inner.descriptor()
    }
    fn create(&self, label: &str) -> Result<KeyHandle, KeyServiceError> {
        let handle = self.inner.create(label)?;
        let hook = self.after_root_create.lock().unwrap().clone();
        if label.starts_with("umbel-root-")
            && let Some(hook) = hook
        {
            hook(label);
        }
        Ok(handle)
    }
    fn wrap(
        &self,
        key: &KeyHandle,
        secret: &[u8; 32],
        aad: &[u8],
    ) -> Result<Vec<u8>, KeyServiceError> {
        self.inner.wrap(key, secret, aad)
    }
    fn unwrap(
        &self,
        key: &KeyHandle,
        wrapped: &[u8],
        aad: &[u8],
    ) -> Result<zeroize::Zeroizing<[u8; 32]>, KeyServiceError> {
        self.inner.unwrap(key, wrapped, aad)
    }
    fn destroy(&self, key: &KeyHandle) -> Result<Destroyed, KeyServiceError> {
        self.inner.destroy(key)
    }
    fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError> {
        self.inner.state(key)
    }
}

fn hooked_fixture() -> (Fixture, Arc<Mutex<Option<CreateHook>>>) {
    let slot: Arc<Mutex<Option<CreateHook>>> = Arc::new(Mutex::new(None));
    let hook_slot = Arc::clone(&slot);
    let f = fixture_with(move |inner| {
        Arc::new(HookedKeyService {
            inner,
            after_root_create: hook_slot,
        })
    });
    (f, slot)
}

impl Fixture {
    fn sql(&self, sql: &str) -> String {
        self.cluster
            .run_sql_socket(self.cluster.superuser(), self.cluster.database(), sql)
            .expect("superuser sql")
            .trim()
            .to_owned()
    }

    /// The handles of in-flight `'root_alloc'` intents (`destroyed_at < 0`).
    fn inflight_root_allocs(&self) -> Vec<KeyHandle> {
        self.sql(
            "SELECT key_handle FROM umbel_keyring.pending_key_destructions \
             WHERE kind = 'root_alloc' AND destroyed_at < 0 ORDER BY key_handle;",
        )
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(|l| KeyHandle::parse(l).expect("handle"))
        .collect()
    }

    fn published_root(&self) -> Option<KeyHandle> {
        let raw = self.sql("SELECT root_key_handle FROM umbel_keyring.state WHERE id = 1;");
        (!raw.is_empty()).then(|| KeyHandle::parse(raw).expect("root handle"))
    }
}

#[test]
fn failed_publish_after_create_leaves_an_intent_resume_destroys() {
    let f = fixture();
    // The publish transaction rolls back after `ks.create`, and the key service is down for the
    // immediate cleanup, as if the process had crashed before it.
    f.kr.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    let ks_down = Arc::clone(&f.ks);
    f.kr.set_next_before_abort_cleanup(move || ks_down.set_unavailable(true));
    assert!(f.kr.bootstrap_root_and_core_keys().is_err());
    assert_eq!(f.published_root(), None);
    let orphans = f.inflight_root_allocs();
    assert_eq!(
        orphans.len(),
        1,
        "the intent must survive the failed publish"
    );
    f.ks.set_unavailable(false);
    assert_eq!(f.ks.state(&orphans[0]).expect("state"), KeyState::Active);

    assert!(f.kr.resume_pending_destructions().expect("resume") >= 1);
    assert_eq!(
        f.ks.state(&orphans[0]).expect("state"),
        KeyState::Destroyed,
        "resume must destroy the orphaned bootstrap root"
    );
    assert!(f.inflight_root_allocs().is_empty());

    let root =
        f.kr.bootstrap_root_and_core_keys()
            .expect("bootstrap again");
    assert_ne!(root, orphans[0]);
    assert_eq!(f.published_root(), Some(root.clone()));
    assert_eq!(f.ks.state(&root).expect("state"), KeyState::Active);
    assert!(f.inflight_root_allocs().is_empty());
}

#[test]
fn failed_publish_is_cleaned_up_at_once_when_the_key_service_is_up() {
    let f = fixture();
    f.kr.inject_next_commit_fault(CommitFault::LostAckAfterAbort);
    assert!(f.kr.bootstrap_root_and_core_keys().is_err());
    let orphan = f.sql(
        "SELECT key_handle FROM umbel_keyring.pending_key_destructions WHERE kind = 'root_alloc';",
    );
    let orphan = KeyHandle::parse(orphan).expect("orphan handle");
    assert_eq!(f.ks.state(&orphan).expect("state"), KeyState::Destroyed);
    assert!(f.inflight_root_allocs().is_empty());
    assert!(f.kr.bootstrap_root_and_core_keys().is_ok());
}

#[test]
fn ambiguous_publish_commit_that_landed_keeps_the_published_root() {
    let f = fixture();
    f.kr.inject_next_commit_fault(CommitFault::LostAckAfterCommit);
    assert!(f.kr.bootstrap_root_and_core_keys().is_err());
    let root = f.published_root().expect("the publish committed");
    assert!(f.inflight_root_allocs().is_empty());
    assert_eq!(
        f.ks.state(&root).expect("state"),
        KeyState::Active,
        "cleanup must never destroy a root the publish committed"
    );
    assert_eq!(
        f.kr.bootstrap_root_and_core_keys().expect("reopen"),
        root,
        "the next open finds the published root"
    );
}

#[test]
fn failed_create_keeps_the_intent_until_resume() {
    let f = fixture();
    f.ks.set_unavailable(true);
    assert!(f.kr.bootstrap_root_and_core_keys().is_err());
    assert_eq!(f.published_root(), None);
    assert_eq!(f.inflight_root_allocs().len(), 1);
    f.ks.set_unavailable(false);
    assert!(f.kr.resume_pending_destructions().expect("resume") >= 1);
    assert!(f.inflight_root_allocs().is_empty());
    assert!(f.kr.bootstrap_root_and_core_keys().is_ok());
}

/// Run `sql` as the runtime role in an admin-mode transaction that is rolled back.
fn runtime_call<T>(
    f: &Fixture,
    sql: &'static str,
    params: Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>>,
    read: fn(&tokio_postgres::Row) -> T,
) -> Result<T, String>
where
    T: Send + 'static,
{
    let inner = f.pool.inner().clone();
    f.pool
        .runtime()
        .block_on(async move {
            let mut client = inner.get().await.expect("conn");
            let tx = begin_write_tx(&mut client, TxMode::Admin)
                .await
                .expect("tx");
            let refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                params.iter().map(|p| p.as_ref() as _).collect();
            let row = tx.query_one(sql, &refs).await;
            let _ = tx.rollback().await;
            Ok::<_, StoreError>(row.map(|r| read(&r)).map_err(|e| {
                e.as_db_error()
                    .map_or_else(|| e.to_string(), |d| d.message().to_owned())
            }))
        })
        .expect("runtime")
}

#[test]
fn runtime_role_cannot_choose_or_publish_a_root_label() {
    let f = fixture();
    // No intent exists, so a publish of a label the caller chose is refused.
    let chosen = "umbel-root-0123456789abcdef";
    let refused = runtime_call(
        &f,
        "SELECT umbel_keyring.root_bootstrap_publish($1, $2)",
        vec![Box::new(chosen), Box::new(T0_MS)],
        |r| r.get::<_, bool>(0),
    )
    .expect_err("a label with no intent must never be published");
    assert!(
        refused.contains("no in-flight root_alloc intent"),
        "{refused}"
    );
    let denied = runtime_call(
        &f,
        "INSERT INTO umbel_keyring.state (id) VALUES (1) RETURNING id",
        vec![],
        |r| r.get::<_, i32>(0),
    )
    .expect_err("the runtime role must not insert the root directly");
    assert!(denied.contains("permission denied"), "{denied}");
    assert_eq!(f.published_root(), None);

    let root = f.kr.bootstrap_root_and_core_keys().expect("bootstrap");
    assert_eq!(
        runtime_call(
            &f,
            "SELECT umbel_keyring.root_bootstrap_intent($1)",
            vec![Box::new(T0_MS)],
            |r| r.get::<_, Option<String>>(0),
        ),
        Ok(None),
        "no intent may be recorded once a root exists"
    );
    assert_eq!(
        runtime_call(
            &f,
            "SELECT umbel_keyring.root_bootstrap_publish($1, $2)",
            vec![Box::new(chosen), Box::new(T0_MS)],
            |r| r.get::<_, bool>(0),
        ),
        Ok(false),
        "no root may be published over an existing one"
    );
    assert!(
        runtime_call(
            &f,
            "SELECT umbel_keyring.root_bootstrap_publish($1, $2)",
            vec![Box::new("umbel-p-0123456789abcdef"), Box::new(T0_MS)],
            |r| r.get::<_, bool>(0),
        )
        .is_err(),
        "a non-root handle must be refused"
    );
    assert_eq!(f.published_root(), Some(root));
    assert_eq!(
        f.sql("SELECT count(*) FROM umbel_keyring.pending_key_destructions;"),
        "0"
    );
}

#[test]
fn resume_during_create_leaves_the_held_intent_alone() {
    let (f, slot) = hooked_fixture();
    // A second keyring on the same database, as another process would run.
    let other: Arc<dyn KeyService> = f.ks.clone();
    let other = Arc::new(PostgresKeyring::new(f.pool.clone(), other));
    let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let ks = Arc::clone(&f.ks);
    let seen_in_hook = Arc::clone(&seen);
    let inflight_before: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let inflight_in_hook = Arc::clone(&inflight_before);
    *slot.lock().unwrap() = Some(Arc::new(move |label: &str| {
        seen_in_hook.lock().unwrap().push(label.to_owned());
        // `bootstrap_root_key` runs inside the pool's runtime, so the other keyring runs on a
        // thread of its own.
        let other = Arc::clone(&other);
        let resumed = std::thread::spawn(move || other.resume_pending_destructions())
            .join()
            .expect("resume thread");
        assert!(resumed.is_ok(), "{resumed:?}");
        let handle = KeyHandle::parse(label).expect("label");
        assert_eq!(
            ks.state(&handle).expect("state"),
            KeyState::Active,
            "resume must not destroy a root whose allocation lock is held"
        );
        inflight_in_hook.lock().unwrap().push(label.to_owned());
    }));
    let root = f.kr.bootstrap_root_and_core_keys().expect("bootstrap");
    let seen = seen.lock().unwrap().clone();
    assert_eq!(
        seen,
        vec![root.as_str().to_owned()],
        "one create, then published"
    );
    assert_eq!(inflight_before.lock().unwrap().len(), 1);
    assert_eq!(f.published_root(), Some(root.clone()));
    assert_eq!(f.ks.state(&root).expect("state"), KeyState::Active);
    assert!(f.inflight_root_allocs().is_empty());
}

#[test]
fn concurrent_bootstraps_publish_one_root_and_destroy_the_other() {
    let (f, slot) = hooked_fixture();
    let second: Arc<dyn KeyService> = Arc::new(HookedKeyService {
        inner: f.ks.clone(),
        after_root_create: Arc::clone(&slot),
    });
    let second = Arc::new(PostgresKeyring::new(f.pool.clone(), second));
    let barrier = Arc::new(Barrier::new(2));
    let created: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let (b, c) = (Arc::clone(&barrier), Arc::clone(&created));
    // Both bootstraps have recorded an intent and created a key before either publishes.
    *slot.lock().unwrap() = Some(Arc::new(move |label: &str| {
        c.lock().unwrap().push(label.to_owned());
        b.wait();
    }));
    let first = Arc::clone(&f.kr);
    let a = std::thread::spawn(move || first.bootstrap_root_and_core_keys());
    let bb = std::thread::spawn(move || second.bootstrap_root_and_core_keys());
    let ra = a.join().expect("thread a").expect("bootstrap a");
    let rb = bb.join().expect("thread b").expect("bootstrap b");
    assert_eq!(ra, rb, "both opens must use the one published root");
    assert_eq!(f.published_root(), Some(ra.clone()));
    let created = created.lock().unwrap().clone();
    assert_eq!(created.len(), 2, "{created:?}");
    for label in &created {
        let handle = KeyHandle::parse(label.as_str()).expect("label");
        let want = if handle == ra {
            KeyState::Active
        } else {
            KeyState::Destroyed
        };
        assert_eq!(f.ks.state(&handle).expect("state"), want, "{label}");
    }
    assert!(f.inflight_root_allocs().is_empty());
}

#[test]
fn a_keyring_without_the_bootstrap_functions_asks_for_store_init() {
    let f = fixture();
    f.sql(
        "DROP FUNCTION umbel_keyring.root_bootstrap_intent(bigint); \
         DROP FUNCTION umbel_keyring.root_bootstrap_publish(text, bigint);",
    );
    match f.kr.bootstrap_root_and_core_keys() {
        Err(StoreError::Invalid(msg)) => assert!(msg.contains("store-init"), "{msg}"),
        other => panic!("expected an Invalid error naming store-init, got {other:?}"),
    }
    assert_eq!(f.published_root(), None);
    assert_eq!(
        f.sql("SELECT count(*) FROM umbel_keyring.pending_key_destructions;"),
        "0"
    );
}
